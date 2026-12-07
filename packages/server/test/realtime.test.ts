/**
 * Realtime session (SPEC.md §8): hello, subscription registration from
 * pulls, binary deltas, wake-ups, acks — transport-agnostic callbacks.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import {
  type CommitFrame,
  decodeMessage,
  encodeMessage,
  parseRealtimeServerEvent,
  REALTIME_TAG_ROUND,
  type RequestFrame,
  type ResponseMessage,
  registrationDigest,
  type ScopeMap,
  type UnitScopes,
  unitId,
} from '@syncular/core';
import {
  CommitAuthorizationRejection,
  type CommitValidator,
  createRealtimeHub,
  type RealtimeHub,
  SqliteServerStorage,
  type StoredCommit,
  SyncError,
} from '@syncular/server';
import {
  del,
  makeContext,
  liveChanges,
  progressFrame,
  pullFrames,
  pushCommit,
  pushResults,
  requestBytes,
  sync,
  TASK_COLUMNS,
  TEST_SCHEMA,
  type TestContext,
  taskRow,
  upsert,
} from './helpers';

interface Wire {
  texts: string[];
  binaries: Uint8Array[];
  send: (data: string | Uint8Array) => void;
}

function makeWire(): Wire {
  const texts: string[] = [];
  const binaries: Uint8Array[] = [];
  return {
    texts,
    binaries,
    send: (data) => {
      if (typeof data === 'string') texts.push(data);
      else binaries.push(data);
    },
  };
}

function makeHub(t: TestContext, maxDeltaBytes?: number): RealtimeHub {
  const hub = createRealtimeHub({
    schema: t.ctx.schema,
    storage: t.ctx.storage,
    segments: t.segments,
    resolveScopes: t.ctx.resolveScopes,
    ...(t.ctx.clock !== undefined ? { clock: t.ctx.clock } : {}),
    ...(maxDeltaBytes !== undefined ? { maxDeltaBytes } : {}),
  });
  // Wire the hub into the push path.
  Object.assign(t.ctx, { realtime: hub });
  return hub;
}

describe('handshake (§8.1)', () => {
  test('a client that never pulled gets hello with requiresSync and no deltas', async () => {
    const t = makeContext();
    const hub = makeHub(t);
    const wire = makeWire();
    await hub.connect({
      partition: 'part-1',
      actorId: 'actor-1',
      clientId: 'fresh-client',
      send: wire.send,
    });
    const hello = parseRealtimeServerEvent(wire.texts[0] ?? '');
    if (!hello.known || hello.event.event !== 'hello') {
      throw new Error('expected hello');
    }
    expect(hello.event.data.requiresSync).toBe(true);
    expect(hello.event.data.cursor).toBe(-1);
    await sync(t, [
      pushCommit('c1', [upsert('tasks', 't1', taskRow('t1', 'p1'))]),
    ]);
    expect(wire.binaries).toHaveLength(0); // no registered subscriptions
  });

  test('a caught-up client gets requiresSync false', async () => {
    const t = makeContext();
    const hub = makeHub(t);
    await sync(t, [
      pushCommit('c1', [upsert('tasks', 't1', taskRow('t1', 'p1'))]),
      ...pullFrames([{ project_id: 'p1' }], {
        progress: [progressFrame({ project_id: 'p1' }, 0)],
      }),
    ]);
    const wire = makeWire();
    await hub.connect({
      partition: 'part-1',
      actorId: 'actor-1',
      clientId: 'client-1',
      send: wire.send,
    });
    const hello = parseRealtimeServerEvent(wire.texts[0] ?? '');
    if (!hello.known || hello.event.event !== 'hello') {
      throw new Error('expected hello');
    }
    expect(hello.event.data.requiresSync).toBe(false);
    expect(hello.event.data.cursor).toBe(hello.event.data.latestCursor);
  });

  test('a clientId bound to another actor cannot connect (§1.5)', async () => {
    const t = makeContext();
    const hub = makeHub(t);
    await sync(t, [
      pushCommit('c1', [upsert('tasks', 't1', taskRow('t1', 'p1'))]),
    ]);
    const wire = makeWire();
    await expect(
      hub.connect({
        partition: 'part-1',
        actorId: 'actor-2',
        clientId: 'client-1',
        send: wire.send,
      }),
    ).rejects.toMatchObject({ code: 'sync.invalid_client_id' });
  });

  test('restore reads the partition once and each client record once, and sends no hello', async () => {
    const t = makeContext();
    const hub = makeHub(t);
    for (const clientId of ['client-1', 'client-2', 'client-3']) {
      await sync(t, [...pullFrames([{ project_id: 'p1' }])], {
        clientId,
      });
    }
    const calls = { touch: 0, maxSeq: 0, record: 0 };
    const touch = t.storage.touchPartition.bind(t.storage);
    const maxSeq = t.storage.getMaxCommitSeq.bind(t.storage);
    const record = t.storage.getClientRecord.bind(t.storage);
    t.storage.touchPartition = (...args) => {
      calls.touch += 1;
      return touch(...args);
    };
    t.storage.getMaxCommitSeq = (...args) => {
      calls.maxSeq += 1;
      return maxSeq(...args);
    };
    t.storage.getClientRecord = (...args) => {
      calls.record += 1;
      return record(...args);
    };
    const wires = [makeWire(), makeWire(), makeWire()];
    const restored = await hub.restore(
      wires.map((wire, i) => ({
        partition: 'part-1',
        actorId: 'actor-1',
        clientId: `client-${i + 1}`,
        send: wire.send,
      })),
    );
    expect(restored.map((result) => result.status)).toEqual([
      'fulfilled',
      'fulfilled',
      'fulfilled',
    ]);
    expect(calls).toEqual({ touch: 1, maxSeq: 1, record: 3 });
    expect(wires.flatMap((wire) => wire.texts)).toEqual([]);
    await sync(
      t,
      [pushCommit('c1', [upsert('tasks', 't1', taskRow('t1', 'p1'))])],
      {
        clientId: 'writer',
      },
    );
    expect(wires.map((wire) => wire.binaries.length)).toEqual([1, 1, 1]);
  });
});

describe('delta delivery (§8.2)', () => {
  async function connectedSession(t: TestContext, hub: RealtimeHub) {
    // Register subscriptions via a pull, then connect.
    await sync(t, [...pullFrames([{ project_id: 'p1' }])]);
    const wire = makeWire();
    const session = await hub.connect({
      partition: 'part-1',
      actorId: 'actor-1',
      clientId: 'client-1',
      send: wire.send,
    });
    return { wire, session };
  }

  test('round-time deltas follow END, remain ordered, and trigger a wake on overflow or registration changes', async () => {
    for (const mode of ['normal', 'overflow', 'revoked', 'added'] as const) {
      const t = makeContext();
      if (mode === 'added') t.scopes.value = { project_id: ['p1', 'p2'] };
      const hub = makeHub(t, 1024);
      await sync(t, [...pullFrames([{ project_id: 'p1' }])]);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const sent: (string | Uint8Array)[] = [];
      let held = false;
      const session = await hub.connect({
        partition: 'part-1',
        actorId: 'actor-1',
        clientId: 'client-1',
        send(data) {
          sent.push(data);
          if (
            typeof data !== 'string' &&
            data[0] === REALTIME_TAG_ROUND &&
            !held
          ) {
            held = true;
            entered.resolve();
            return release.promise;
          }
        },
      });
      const request = requestBytes(
        [
          ...(mode === 'added'
            ? pullFrames([{ project_id: 'p1' }, { project_id: 'p2' }], {
                cursor: 0,
                progress: [progressFrame({ project_id: 'p2' }, -1)],
              })
            : pullFrames([{ project_id: 'p1' }], { cursor: 0, progress: [] })),
        ],
        'client-1',
      );
      const tagged = new Uint8Array(request.length + 1);
      tagged[0] = REALTIME_TAG_ROUND;
      tagged.set(request, 1);
      const round = session.handleBinary(tagged);
      await entered.promise;
      for (let i = 0; i < (mode === 'overflow' ? 20 : 2); i += 1) {
        await sync(
          t,
          [
            pushCommit(`c${i}`, [
              upsert(
                'tasks',
                `t${i}`,
                taskRow(`t${i}`, mode === 'added' ? 'p2' : 'p1'),
              ),
            ]),
          ],
          { clientId: 'writer' },
        );
      }
      expect(
        sent.filter((data) => typeof data !== 'string' && data[0] === 0),
      ).toHaveLength(0);
      if (mode === 'revoked') {
        t.scopes.value = { project_id: [] };
        await hub.refreshScopes('part-1', 'actor-1');
      }
      release.resolve();
      await round;
      const deltas = sent.filter(
        (data): data is Uint8Array => typeof data !== 'string' && data[0] === 0,
      );
      const wakes = sent
        .filter((data): data is string => typeof data === 'string')
        .map(parseRealtimeServerEvent)
        .filter((event) => event.known && event.event.event === 'sync');
      if (mode === 'normal') {
        expect(wakes).toHaveLength(0);
        expect(
          deltas.map((data) => {
            const frame = decodeMessage(data.subarray(1)).frames.find(
              (entry) => entry.type === 'COMMIT',
            );
            return frame?.type === 'COMMIT' ? frame.commitSeq : undefined;
          }),
        ).toEqual([1, 2]);
        const lastRound = sent.findLastIndex(
          (data) => typeof data !== 'string' && data[0] === REALTIME_TAG_ROUND,
        );
        expect(
          sent.findIndex((data) => typeof data !== 'string' && data[0] === 0),
        ).toBeGreaterThan(lastRound);
      } else {
        expect(deltas).toHaveLength(0);
        expect(wakes.length).toBeGreaterThan(0);
      }
      session.close();
    }
  });

  test('a matching commit is pushed as a complete SSP2 response', async () => {
    const t = makeContext();
    const hub = makeHub(t);
    const { wire } = await connectedSession(t, hub);
    await sync(t, [
      pushCommit('c1', [upsert('tasks', 't1', taskRow('t1', 'p1', 'live'))]),
    ]);
    expect(wire.binaries).toHaveLength(1);
    const raw = wire.binaries[0] ?? new Uint8Array();
    // §8.7: standalone deltas carry channel tag 0x00 ahead of the SSP2
    // response message.
    expect(raw[0]).toBe(0x00);
    const delta = decodeMessage(raw.subarray(1));
    expect(delta.msgKind).toBe('response');
    // §8.2: one live section holding one COMMIT, no unit section.
    expect(delta.frames.map((f) => f.type)).toEqual([
      'RESP_HEADER',
      'LIVE_START',
      'COMMIT',
      'LIVE_END',
    ]);
    expect(delta.frames[1]).toEqual({
      type: 'LIVE_START',
      status: 'active',
      reasonCode: '',
    });
    const commit = delta.frames.find(
      (f): f is CommitFrame => f.type === 'COMMIT',
    );
    expect(commit?.changes[0]).toMatchObject({ rowId: 't1', rowVersion: 1 });
    expect(delta.frames[3]).toEqual({
      type: 'LIVE_END',
      throughSeq: commit?.commitSeq ?? -1,
      echoDigest: new Uint8Array(),
    });
  });

  test.each([
    ['count', { maxUnackedDeltas: 2 }, 2],
    ['bytes', { maxUnackedDeltaBytes: 1 }, 1],
  ] as const)(
    'unacknowledged deltas past the %s limit become catch-up wakes until the post-pull ack',
    async (_limit, limits, delivered) => {
      const t = makeContext();
      const hub = createRealtimeHub({
        schema: t.ctx.schema,
        storage: t.ctx.storage,
        segments: t.segments,
        resolveScopes: t.ctx.resolveScopes,
        ...limits,
      });
      Object.assign(t.ctx, { realtime: hub });
      const { wire, session } = await connectedSession(t, hub);
      const push = (id: string) =>
        sync(t, [pushCommit(id, [upsert('tasks', id, taskRow(id, 'p1'))])], {
          clientId: 'writer',
        });
      const ack = async () =>
        session.handleMessage(
          JSON.stringify({
            type: 'ack',
            cursor: await t.storage.getMaxCommitSeq('part-1'),
          }),
        );
      // A client that acknowledges each delta never reaches the limit.
      for (const id of ['a1', 'a2', 'a3']) {
        await push(id);
        await ack();
      }
      expect(wire.binaries).toHaveLength(3);
      expect(wire.texts.slice(1)).toEqual([]);
      // A client that stops acknowledging gets wakes past the limit.
      for (const id of ['u1', 'u2', 'u3']) await push(id);
      expect(wire.binaries).toHaveLength(3 + delivered);
      const wakes = wire.texts
        .slice(1)
        .map((text) => parseRealtimeServerEvent(text))
        .map((event) =>
          event.known && event.event.event === 'sync'
            ? event.event.data.reason
            : undefined,
        );
      expect(wakes).toEqual(
        Array.from({ length: 3 - delivered }, () => 'catchup-required'),
      );
      // The acknowledgement after the catch-up pull resumes deltas.
      await ack();
      await push('r1');
      expect(wire.binaries).toHaveLength(4 + delivered);
    },
  );

  test('out-of-order commit notifications wake before sending a gap delta', async () => {
    const t = makeContext();
    await sync(t, [
      pushCommit('c1', [upsert('tasks', 't1', taskRow('t1', 'p1'))]),
      ...pullFrames([{ project_id: 'p1' }], {
        progress: [progressFrame({ project_id: 'p1' }, 0)],
      }),
    ]);
    const hub = makeHub(t);
    const wire = makeWire();
    const session = await hub.connect({
      partition: 'part-1',
      actorId: 'actor-1',
      clientId: 'client-1',
      send: wire.send,
    });
    expect(session.cursor).toBe(1);
    expect(session.lastKnownSeq).toBe(1);

    const captured: StoredCommit[] = [];
    Object.assign(t.ctx, {
      realtime: {
        notifyCommit: (_partition: string, commit: StoredCommit) => {
          captured.push(commit);
        },
      },
    });
    await sync(
      t,
      [pushCommit('c2', [upsert('tasks', 't2', taskRow('t2', 'p1'))])],
      { clientId: 'other-client' },
    );
    await sync(
      t,
      [pushCommit('c3', [upsert('tasks', 't3', taskRow('t3', 'p1'))])],
      { clientId: 'other-client' },
    );
    expect(captured.map((commit) => commit.commitSeq)).toEqual([2, 3]);

    await hub.notifyCommit('part-1', captured[1]!);
    await hub.notifyCommit('part-1', captured[0]!);

    expect(wire.binaries).toHaveLength(0);
    const wakes = wire.texts.slice(1).map((text) => {
      const parsed = parseRealtimeServerEvent(text);
      if (!parsed.known || parsed.event.event !== 'sync') {
        throw new Error('expected catch-up wake');
      }
      return parsed.event.data;
    });
    expect(wakes.map((wake) => wake.reason)).toEqual([
      'catchup-required',
      'catchup-required',
    ]);
    expect(wakes.map((wake) => wake.cursor)).toEqual([3, 3]);
    expect(session.cursor).toBe(1);
    expect(session.lastKnownSeq).toBe(3);
    expect(session.wakePending).toBe(true);
  });

  test('a catch-up ack advances the notification base before deltas resume', async () => {
    const t = makeContext();
    await sync(t, [
      pushCommit('c1', [upsert('tasks', 't1', taskRow('t1', 'p1'))]),
      ...pullFrames([{ project_id: 'p1' }], {
        progress: [progressFrame({ project_id: 'p1' }, 0)],
      }),
    ]);
    const hub = makeHub(t);
    const wire = makeWire();
    const session = await hub.connect({
      partition: 'part-1',
      actorId: 'actor-1',
      clientId: 'client-1',
      send: wire.send,
    });

    const captured: StoredCommit[] = [];
    Object.assign(t.ctx, {
      realtime: {
        notifyCommit: (_partition: string, commit: StoredCommit) => {
          captured.push(commit);
        },
      },
    });
    await sync(
      t,
      [pushCommit('c2', [upsert('tasks', 't2', taskRow('t2', 'p1'))])],
      { clientId: 'other-client' },
    );
    await sync(
      t,
      [pushCommit('c3', [upsert('tasks', 't3', taskRow('t3', 'p1'))])],
      { clientId: 'other-client' },
    );
    expect(captured.map((commit) => commit.commitSeq)).toEqual([2, 3]);

    // The shared client loop caught up through a pull on another binding.
    session.handleMessage(JSON.stringify({ type: 'ack', cursor: 3 }));
    await session.drain();
    expect(session.lastKnownSeq).toBe(3);
    Object.assign(t.ctx, { realtime: hub });

    await sync(
      t,
      [pushCommit('c4', [upsert('tasks', 't4', taskRow('t4', 'p1'))])],
      { clientId: 'other-client' },
    );
    expect(wire.binaries).toHaveLength(1);
    expect(session.cursor).toBe(4);
    expect(session.lastKnownSeq).toBe(4);
  });

  test('duplicate and regressive notifications wake from an unsuppressed session', async () => {
    const t = makeContext();
    await sync(t, [
      pushCommit('c1', [upsert('tasks', 't1', taskRow('t1', 'p1'))]),
      ...pullFrames([{ project_id: 'p1' }], {
        progress: [progressFrame({ project_id: 'p1' }, 0)],
      }),
    ]);
    const hub = makeHub(t);
    const wire = makeWire();
    const session = await hub.connect({
      partition: 'part-1',
      actorId: 'actor-1',
      clientId: 'client-1',
      send: wire.send,
    });

    const captured: StoredCommit[] = [];
    Object.assign(t.ctx, {
      realtime: {
        notifyCommit: (_partition: string, commit: StoredCommit) => {
          captured.push(commit);
        },
      },
    });
    await sync(
      t,
      [pushCommit('c2', [upsert('tasks', 't2', taskRow('t2', 'p1'))])],
      { clientId: 'other-client' },
    );
    await sync(
      t,
      [pushCommit('c3', [upsert('tasks', 't3', taskRow('t3', 'p1'))])],
      { clientId: 'other-client' },
    );
    const second = captured[0]!;
    const third = captured[1]!;

    await hub.notifyCommit('part-1', second);
    expect(wire.binaries).toHaveLength(1);
    session.handleMessage(JSON.stringify({ type: 'ack', cursor: 2 }));
    await hub.notifyCommit('part-1', second);
    expect(wire.binaries).toHaveLength(1);
    const duplicateWake = parseRealtimeServerEvent(wire.texts[1] ?? '');
    if (!duplicateWake.known || duplicateWake.event.event !== 'sync') {
      throw new Error('expected duplicate notification wake');
    }
    expect(duplicateWake.event.data.reason).toBe('catchup-required');
    expect(duplicateWake.event.data.cursor).toBe(2);
    expect(session.lastKnownSeq).toBe(2);
    expect(session.cursor).toBe(2);

    session.handleMessage(JSON.stringify({ type: 'ack', cursor: 2 }));
    await hub.notifyCommit('part-1', third);
    expect(wire.binaries).toHaveLength(2);
    session.handleMessage(JSON.stringify({ type: 'ack', cursor: 3 }));
    await hub.notifyCommit('part-1', second);
    expect(wire.binaries).toHaveLength(2);
    const regressionWake = parseRealtimeServerEvent(wire.texts[2] ?? '');
    if (!regressionWake.known || regressionWake.event.event !== 'sync') {
      throw new Error('expected regressive notification wake');
    }
    expect(regressionWake.event.data.reason).toBe('catchup-required');
    expect(regressionWake.event.data.cursor).toBe(3);
    expect(session.lastKnownSeq).toBe(3);
    expect(session.cursor).toBe(3);
    expect(wire.texts).toHaveLength(3);
  });

  test('a commit outside the registered scopes produces nothing', async () => {
    const t = makeContext();
    t.scopes.value = { project_id: ['p1', 'p2'] };
    const hub = makeHub(t);
    const { wire } = await connectedSession(t, hub);
    await sync(t, [
      pushCommit('c1', [upsert('tasks', 'tx', taskRow('tx', 'p2'))]),
    ]);
    expect(wire.binaries).toHaveLength(0);
    expect(wire.texts).toHaveLength(1); // hello only
  });

  test('an oversized delta degrades to a delta-too-large wake-up (§8.3)', async () => {
    const t = makeContext();
    const hub = makeHub(t, 64); // tiny delta budget
    const { wire } = await connectedSession(t, hub);
    await sync(t, [
      pushCommit('c1', [
        upsert('tasks', 't1', taskRow('t1', 'p1', 'x'.repeat(500))),
      ]),
    ]);
    expect(wire.binaries).toHaveLength(0);
    const wake = parseRealtimeServerEvent(wire.texts[1] ?? '');
    if (!wake.known || wake.event.event !== 'sync')
      throw new Error('expected wake');
    expect(wake.event.data.reason).toBe('delta-too-large');
    expect(wake.event.data.requiresPull).toBe(true);
  });

  test('a behind client gets catchup-required wake-ups, never gap deltas; acks resume deltas', async () => {
    const t = makeContext();
    const hub = makeHub(t);
    await sync(t, [...pullFrames([{ project_id: 'p1' }])]);
    // Advance the log while the client is offline.
    await sync(
      t,
      [pushCommit('c1', [upsert('tasks', 'ta', taskRow('ta', 'p1'))])],
      { clientId: 'other-client' },
    );
    const wire = makeWire();
    const session = await hub.connect({
      partition: 'part-1',
      actorId: 'actor-1',
      clientId: 'client-1',
      send: wire.send,
    });
    // A new matching commit while behind → wake, not delta (§8.2 contiguity).
    await sync(
      t,
      [pushCommit('c2', [upsert('tasks', 'tb', taskRow('tb', 'p1'))])],
      { clientId: 'other-client' },
    );
    expect(wire.binaries).toHaveLength(0);
    const wake = parseRealtimeServerEvent(wire.texts[1] ?? '');
    if (!wake.known || wake.event.event !== 'sync')
      throw new Error('expected wake');
    expect(wake.event.data.reason).toBe('catchup-required');
    // The client pulls + acks the latest cursor; deltas resume.
    const latest = await t.storage.getMaxCommitSeq('part-1');
    session.handleMessage(JSON.stringify({ type: 'ack', cursor: latest }));
    await sync(
      t,
      [pushCommit('c3', [upsert('tasks', 'tc', taskRow('tc', 'p1'))])],
      { clientId: 'other-client' },
    );
    expect(wire.binaries).toHaveLength(1);
  });

  test('acknowledgements persist the delivered cursor', async () => {
    const t = makeContext();
    const hub = makeHub(t);
    const { wire, session } = await connectedSession(t, hub);
    await sync(t, [
      pushCommit('c1', [upsert('tasks', 't1', taskRow('t1', 'p1'))]),
    ]);
    expect(wire.binaries).toHaveLength(1);
    const latest = await t.storage.getMaxCommitSeq('part-1');
    const advance = t.storage.advanceClientCursor.bind(t.storage);
    const pending: Promise<void>[] = [];
    t.storage.advanceClientCursor = (...args) => {
      const task = advance(...args);
      pending.push(task);
      return task;
    };
    session.handleMessage(JSON.stringify({ type: 'ack', cursor: latest }));
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    expect(
      (await t.storage.getClientRecord('part-1', 'client-1'))?.cursor,
    ).toBe(latest);
  });

  test('negative and future acknowledgements leave the session and record alone', async () => {
    const t = makeContext();
    const { session } = await connectedSession(t, makeHub(t));
    const record = await t.storage.getClientRecord('part-1', 'client-1');
    const before = [session.cursor, session.lastKnownSeq, session.wakePending];
    const advance = spyOn(t.storage, 'advanceClientCursor');
    session.handleMessage(JSON.stringify({ type: 'ack', cursor: -1 }));
    session.handleMessage(JSON.stringify({ type: 'ack', cursor: 100 }));
    await session.drain();
    expect([session.cursor, session.lastKnownSeq, session.wakePending]).toEqual(
      before,
    );
    expect(advance).not.toHaveBeenCalled();
    expect(await t.storage.getClientRecord('part-1', 'client-1')).toEqual(
      record,
    );
  });

  test('delayed acknowledgements preserve a newer registration list', async () => {
    const t = makeContext();
    const hub = makeHub(t);
    const { session } = await connectedSession(t, hub);
    const advance = t.storage.advanceClientCursor.bind(t.storage);
    const gate = Promise.withResolvers<void>();
    const pending: Promise<void>[] = [];
    t.storage.advanceClientCursor = (...args) => {
      const task = gate.promise.then(() => advance(...args));
      pending.push(task);
      return task;
    };
    try {
      await sync(
        t,
        [pushCommit('c1', [upsert('tasks', 't1', taskRow('t1', 'p1'))])],
        { clientId: 'writer' },
      );
      session.handleMessage(JSON.stringify({ type: 'ack', cursor: 1 }));
      expect(pending).toHaveLength(1);
      const record = await t.storage.getClientRecord('part-1', 'client-1');
      if (!record) throw new Error('expected registered client');
      const units = [{ project_id: 'p2' }];
      const updated = {
        ...record,
        cursor: 0,
        catchingUp: [{ id: unitId({ project_id: 'p2' }), cursor: 1 }],
        registration: { units, digest: registrationDigest(units) },
      };
      await t.storage.putClientRecord('part-1', updated);
      gate.resolve();
      await Promise.all(pending);
      expect(await t.storage.getClientRecord('part-1', 'client-1')).toEqual({
        ...updated,
        cursor: 1,
      });
    } finally {
      gate.resolve();
      await Promise.all(pending);
      session.close();
    }
  });

  test('an HTTP pull that registers a unit re-registers the live socket', async () => {
    const t = makeContext();
    const hub = makeHub(t);
    const wire = makeWire();
    const session = await hub.connect({
      partition: 'part-1',
      actorId: 'actor-1',
      clientId: 'client-1',
      send: wire.send,
    });
    await sync(t, [...pullFrames([{ project_id: 'p1' }])]);
    session.handleMessage(JSON.stringify({ type: 'ack', cursor: 0 }));
    await sync(
      t,
      [pushCommit('c1', [upsert('tasks', 't1', taskRow('t1', 'p1'))])],
      { clientId: 'client-2' },
    );
    expect(wire.binaries).toHaveLength(1);
    const delta = decodeMessage(
      (wire.binaries[0] ?? new Uint8Array()).subarray(1),
    );
    if (delta.msgKind !== 'response') throw new Error('expected a delta');
    expect(liveChanges(delta)).toEqual(['tasks/t1/upsert']);
  });

  test('a catching-up unit receives no delta; one COMMIT holds every matching change (§8.1, §8.2)', async () => {
    const t = makeContext();
    t.scopes.value = { project_id: ['p1', 'p2', 'p3'] };
    const hub = makeHub(t);
    const units = [
      { project_id: 'p1' },
      { project_id: 'p2' },
      { project_id: 'p3' },
    ];
    await t.storage.putClientRecord('part-1', {
      clientId: 'client-1',
      actorId: 'actor-1',
      wireVersion: 4,
      schemaVersion: 1,
      cursor: 0,
      updatedAtMs: t.now.ms,
      registration: { units, digest: registrationDigest(units) },
      catchingUp: [{ id: unitId({ project_id: 'p3' }), cursor: 0 }],
    });
    const wire = makeWire();
    await hub.connect({
      partition: 'part-1',
      actorId: 'actor-1',
      clientId: 'client-1',
      send: wire.send,
    });
    await sync(
      t,
      [
        pushCommit('c1', [
          upsert('tasks', 'a', taskRow('a', 'p3')),
          upsert('tasks', 'b', taskRow('b', 'p2')),
          upsert('tasks', 'c', taskRow('c', 'p1')),
        ]),
      ],
      { clientId: 'writer' },
    );
    await sync(
      t,
      [pushCommit('c2', [upsert('tasks', 'd', taskRow('d', 'p3'))])],
      { clientId: 'writer' },
    );
    expect(wire.binaries).toHaveLength(1);
    const delta = decodeMessage(
      (wire.binaries[0] ?? new Uint8Array()).subarray(1),
    );
    if (delta.msgKind !== 'response') throw new Error('expected a delta');
    expect(liveChanges(delta)).toEqual(['tasks/b/upsert', 'tasks/c/upsert']);
  });

  test('a record written before wire version 4 registers nothing and requires a sync (§9)', async () => {
    const t = makeContext();
    const hub = makeHub(t);
    await t.storage.putClientRecord('part-1', {
      clientId: 'client-1',
      actorId: 'actor-1',
      wireVersion: 3,
      cursor: 5,
      updatedAtMs: t.now.ms,
      catchingUp: [],
    });
    const wire = makeWire();
    await hub.connect({
      partition: 'part-1',
      actorId: 'actor-1',
      clientId: 'client-1',
      send: wire.send,
    });
    const hello = parseRealtimeServerEvent(wire.texts[0] ?? '');
    if (!hello.known || hello.event.event !== 'hello') {
      throw new Error('expected hello');
    }
    expect(hello.event.data.requiresSync).toBe(true);
    await sync(
      t,
      [pushCommit('c1', [upsert('tasks', 't1', taskRow('t1', 'p1'))])],
      { clientId: 'writer' },
    );
    expect(wire.binaries).toHaveLength(0);
  });

  test('closed sessions receive nothing', async () => {
    const t = makeContext();
    const hub = makeHub(t);
    const { wire, session } = await connectedSession(t, hub);
    session.close();
    expect(hub.sessionCount).toBe(0);
    await sync(t, [
      pushCommit('c1', [upsert('tasks', 't1', taskRow('t1', 'p1'))]),
    ]);
    expect(wire.binaries).toHaveLength(0);
  });
});

describe('control-plane drain (§8.2)', () => {
  async function connected(t: TestContext, hub: RealtimeHub, wire: Wire) {
    await sync(t, [...pullFrames([{ project_id: 'p1' }])]);
    return hub.connect({
      partition: 'part-1',
      actorId: 'actor-1',
      clientId: 'client-1',
      send: wire.send,
    });
  }

  test('drain resolves only after the acked cursor is persisted', async () => {
    const t = makeContext();
    const hub = makeHub(t);
    const wire = makeWire();
    const session = await connected(t, hub, wire);
    const advance = t.storage.advanceClientCursor.bind(t.storage);
    const gate = Promise.withResolvers<void>();
    let persisted = 0;
    t.storage.advanceClientCursor = async (...args) => {
      await gate.promise;
      await advance(...args);
      persisted += 1;
    };

    session.handleMessage(JSON.stringify({ type: 'ack', cursor: 0 }));
    const drained = session.drain();
    // The write is still gated, so nothing has landed yet.
    expect(persisted).toBe(0);
    gate.resolve();
    await drained;
    expect(persisted).toBe(1);
    expect(
      (await t.storage.getClientRecord('part-1', 'client-1'))?.cursor,
    ).toBe(0);
  });

  test('a persistence failure surfaces through drain instead of vanishing', async () => {
    const t = makeContext();
    const hub = makeHub(t);
    const wire = makeWire();
    const session = await connected(t, hub, wire);
    t.storage.advanceClientCursor = async () => {
      throw new Error('storage offline');
    };

    session.handleMessage(JSON.stringify({ type: 'ack', cursor: 0 }));
    await expect(session.drain()).rejects.toThrow('storage offline');
    // A later drain is clean: the failure was reported once.
    await session.drain();
  });
});

describe('host-initiated scope refresh (§8.7)', () => {
  async function connectedClient(
    t: TestContext,
    hub: RealtimeHub,
    actorId: string,
    clientId: string,
  ) {
    // Bind the client record to its own actor so the connection holds a grant.
    const units = [{ project_id: 'p1' }];
    await t.storage.putClientRecord('part-1', {
      clientId,
      actorId,
      wireVersion: 4,
      schemaVersion: 1,
      cursor: 0,
      updatedAtMs: t.now.ms,
      registration: { units, digest: registrationDigest(units) },
      catchingUp: [],
    });
    const wire = makeWire();
    const session = await hub.connect({
      partition: 'part-1',
      actorId,
      clientId,
      send: wire.send,
    });
    return { wire, session };
  }

  function hubWithScopes(
    t: TestContext,
    allowed: Map<string, ScopeMap>,
    failing: Set<string> = new Set(),
  ): RealtimeHub {
    allowed.set('actor-1', { project_id: ['p1'] }); // the pushing actor
    Object.assign(t.ctx, {
      resolveScopes: ({ actorId }: { actorId: string }): ScopeMap => {
        if (failing.has(actorId)) throw new Error('resolver down');
        return allowed.get(actorId) ?? {};
      },
    });
    return makeHub(t);
  }

  test('a revoked actor stops receiving deltas with no sync round in between', async () => {
    const t = makeContext();
    const allowed = new Map<string, ScopeMap>([
      ['actor-a', { project_id: ['p1'] }],
      ['actor-b', { project_id: ['p1'] }],
    ]);
    const hub = hubWithScopes(t, allowed);
    const a = await connectedClient(t, hub, 'actor-a', 'client-a');
    const b = await connectedClient(t, hub, 'actor-b', 'client-b');
    expect(b.session.registrations).toHaveLength(1);

    // Both hold the grant: the first commit reaches both connections.
    await sync(t, [
      pushCommit('c1', [upsert('tasks', 't1', taskRow('t1', 'p1'))]),
    ]);
    expect(a.wire.binaries).toHaveLength(1);
    expect(b.wire.binaries).toHaveLength(1);

    allowed.set('actor-b', {});
    await hub.refreshScopes('part-1', 'actor-b');
    expect(b.session.registrations).toHaveLength(0);
    expect(a.session.registrations).toHaveLength(1);

    // The revoked connection receives nothing; the other still gets the delta.
    await sync(t, [
      pushCommit('c2', [upsert('tasks', 't2', taskRow('t2', 'p1'))]),
    ]);
    expect(a.wire.binaries).toHaveLength(2);
    expect(b.wire.binaries).toHaveLength(1);
  });

  test('a refresh sends one scopes event to the named actor only', async () => {
    const t = makeContext();
    const allowed = new Map<string, ScopeMap>([
      ['actor-a', { project_id: ['p1'] }],
      ['actor-b', { project_id: ['p1'] }],
    ]);
    const hub = hubWithScopes(t, allowed);
    const a = await connectedClient(t, hub, 'actor-a', 'client-a');
    const b = await connectedClient(t, hub, 'actor-b', 'client-b');
    const before = { a: a.wire.texts.length, b: b.wire.texts.length };

    allowed.set('actor-b', { project_id: ['p1', 'p2'] });
    await hub.refreshScopes('part-1', 'actor-b');
    await hub.refreshScopes('part-2');

    expect(a.wire.texts.slice(before.a)).toEqual([]);
    expect(
      b.wire.texts.slice(before.b).map((text) => JSON.parse(text)),
    ).toEqual([{ event: 'scopes', data: { timestamp: t.now.ms } }]);
    // A widened grant changes no registration and wakes nothing: the client's
    // discovery acts on the event.
    expect(b.session.registrations).toHaveLength(1);
    expect(b.session.wakePending).toBe(false);
  });

  test('a refresh that removes a registration wakes only that session', async () => {
    const t = makeContext();
    const allowed = new Map<string, ScopeMap>([
      ['actor-a', { project_id: ['p1', 'p2'] }],
      ['actor-b', { project_id: ['p1', 'p2'] }],
    ]);
    const hub = hubWithScopes(t, allowed);
    const wakes = (wire: Wire) =>
      wire.texts.flatMap((text) => {
        const parsed = parseRealtimeServerEvent(text);
        return parsed.known && parsed.event.event === 'sync'
          ? [parsed.event.data.reason]
          : [];
      });
    const connect = async (actorId: string, clientId: string) => {
      const units = [{ project_id: 'p1' }, { project_id: 'p2' }];
      await t.storage.putClientRecord('part-1', {
        clientId,
        actorId,
        wireVersion: 4,
        schemaVersion: 1,
        cursor: 0,
        updatedAtMs: t.now.ms,
        registration: { units, digest: registrationDigest(units) },
        catchingUp: [],
      });
      const wire = makeWire();
      const session = await hub.connect({
        partition: 'part-1',
        actorId,
        clientId,
        send: wire.send,
      });
      return { wire, session };
    };
    const a = await connect('actor-a', 'client-a');
    const b = await connect('actor-b', 'client-b');
    expect(b.session.registrations).toHaveLength(2);

    // The host drops actor-b's p2 membership and refreshes the partition.
    allowed.set('actor-b', { project_id: ['p1'] });
    await hub.refreshScopes('part-1');
    expect(b.session.registrations).toHaveLength(1);
    expect(a.session.registrations).toHaveLength(2);
    expect(wakes(b.wire)).toEqual(['catchup-required']);
    expect(wakes(a.wire)).toEqual([]);

    // A refresh that changes nothing wakes no one.
    await hub.refreshScopes('part-1');
    expect(wakes(b.wire)).toEqual(['catchup-required']);
    expect(wakes(a.wire)).toEqual([]);
  });

  test('a resolver failure during refresh leaves that session receiving nothing', async () => {
    const t = makeContext();
    const allowed = new Map<string, ScopeMap>([
      ['actor-a', { project_id: ['p1'] }],
      ['actor-b', { project_id: ['p1'] }],
    ]);
    const failing = new Set<string>();
    const hub = hubWithScopes(t, allowed, failing);
    const a = await connectedClient(t, hub, 'actor-a', 'client-a');
    const b = await connectedClient(t, hub, 'actor-b', 'client-b');
    await sync(t, [
      pushCommit('c1', [upsert('tasks', 't1', taskRow('t1', 'p1'))]),
    ]);
    expect(b.wire.binaries).toHaveLength(1);

    failing.add('actor-b');
    await hub.refreshScopes('part-1', 'actor-b');
    expect(b.session.registrations).toHaveLength(0);

    await sync(t, [
      pushCommit('c2', [upsert('tasks', 't2', taskRow('t2', 'p1'))]),
    ]);
    expect(a.wire.binaries).toHaveLength(2);
    expect(b.wire.binaries).toHaveLength(1);
  });

  /** Run a §8.7 round on a connected session (0x01-tagged request bytes). */
  async function runRound(
    session: {
      handleBinary(bytes: Uint8Array): Promise<void> | undefined;
    },
    clientId: string,
  ): Promise<void> {
    const bytes = requestBytes(
      [
        ...pullFrames([{ project_id: 'p1' }], {
          progress: [progressFrame({ project_id: 'p1' }, 0)],
        }),
      ],
      clientId,
    );
    const tagged = new Uint8Array(bytes.length + 1);
    tagged[0] = REALTIME_TAG_ROUND;
    tagged.set(bytes, 1);
    await session.handleBinary(tagged);
  }

  test('a late host refresh does not regrant scopes a round-end reload revoked', async () => {
    const t = makeContext();
    const allowed = new Map<string, ScopeMap>([
      ['actor-b', { project_id: ['p1'] }],
    ]);
    const gate = Promise.withResolvers<void>();
    const hostStarted = Promise.withResolvers<void>();
    let deferHost = false;
    Object.assign(t.ctx, {
      resolveScopes: async ({ actorId }: { actorId: string }) => {
        if (deferHost && actorId === 'actor-b') {
          deferHost = false;
          hostStarted.resolve();
          await gate.promise;
          // The scopes read before the revocation.
          return { project_id: ['p1'] };
        }
        return allowed.get(actorId) ?? {};
      },
    });
    const hub = makeHub(t);
    const b = await connectedClient(t, hub, 'actor-b', 'client-b');
    expect(b.session.registrations).toHaveLength(1);

    // The host revokes actor-b; its resolver call is held open.
    allowed.set('actor-b', {});
    deferHost = true;
    const refresh = hub.refreshScopes('part-1', 'actor-b');
    await hostStarted.promise;

    // The client's next round ends while the revocation resolver is still
    // in flight; the round-end reload sees the revoked record and empties
    // the grants.
    await runRound(b.session, 'client-b');
    expect(b.session.registrations).toHaveLength(0);

    // The stale host load finishes last and must not regrant.
    gate.resolve();
    await refresh;
    expect(b.session.registrations).toHaveLength(0);
  });

  test('a reload that loses a listed unit to authorization wakes the session', async () => {
    const t = makeContext();
    const allowed = new Map<string, ScopeMap>([
      ['actor-b', { project_id: ['p1'] }],
    ]);
    let revokeAfterNext = false;
    Object.assign(t.ctx, {
      resolveScopes: async ({ actorId }: { actorId: string }) => {
        const scopes = allowed.get(actorId) ?? {};
        // The host revokes right after the round resolved its scopes.
        if (revokeAfterNext && actorId === 'actor-b') {
          revokeAfterNext = false;
          allowed.set('actor-b', {});
        }
        return scopes;
      },
    });
    const hub = makeHub(t);
    const wakes = (wire: Wire) =>
      wire.texts.flatMap((text) => {
        const parsed = parseRealtimeServerEvent(text);
        return parsed.known && parsed.event.event === 'sync'
          ? [parsed.event.data.reason]
          : [];
      });

    // Round end: the round answered the unit active; the reload after it
    // finds the grant gone, so the client must pull to learn of it (§8.7).
    const b = await connectedClient(t, hub, 'actor-b', 'client-b');
    revokeAfterNext = true;
    await runRound(b.session, 'client-b');
    expect(b.session.registrations).toHaveLength(0);
    expect(wakes(b.wire)).toEqual(['catchup-required']);

    // After an HTTP pull (notifySubscriptions): the same rule.
    allowed.set('actor-c', { project_id: ['p1'] });
    const c = await connectedClient(t, hub, 'actor-c', 'client-c');
    allowed.set('actor-c', {});
    await hub.notifySubscriptions('part-1', 'client-c');
    expect(c.session.registrations).toHaveLength(0);
    expect(wakes(c.wire)).toEqual(['catchup-required']);

    // A unit the client dropped from its own list wakes no one.
    allowed.set('actor-d', { project_id: ['p1'] });
    const d = await connectedClient(t, hub, 'actor-d', 'client-d');
    await t.storage.putClientRecord('part-1', {
      clientId: 'client-d',
      actorId: 'actor-d',
      wireVersion: 4,
      schemaVersion: 1,
      cursor: 0,
      updatedAtMs: t.now.ms,
      registration: { units: [], digest: registrationDigest([]) },
      catchingUp: [],
    });
    await hub.notifySubscriptions('part-1', 'client-d');
    expect(d.session.registrations).toHaveLength(0);
    expect(wakes(d.wire)).toEqual([]);
  });

  test('a resolver failure on the host refresh fails closed', async () => {
    const t = makeContext();
    const allowed = new Map<string, ScopeMap>([
      ['actor-b', { project_id: ['p1'] }],
    ]);
    let failing = false;
    Object.assign(t.ctx, {
      resolveScopes: ({ actorId }: { actorId: string }) => {
        if (failing && actorId === 'actor-b') throw new Error('resolver down');
        return allowed.get(actorId) ?? {};
      },
    });
    const hub = makeHub(t);
    const b = await connectedClient(t, hub, 'actor-b', 'client-b');
    expect(b.session.registrations).toHaveLength(1);

    failing = true;
    await hub.refreshScopes('part-1', 'actor-b');
    expect(b.session.registrations).toHaveLength(0);
  });
});

describe('control plane (§8.3, §8.5)', () => {
  test('hub.wake broadcasts a reset-required wake-up', async () => {
    const t = makeContext();
    const hub = makeHub(t);
    const wire = makeWire();
    await hub.connect({
      partition: 'part-1',
      actorId: 'actor-1',
      clientId: 'client-1',
      send: wire.send,
    });
    hub.wake('part-1', 'reset-required');
    const wake = parseRealtimeServerEvent(wire.texts[1] ?? '');
    if (!wake.known || wake.event.event !== 'sync')
      throw new Error('expected wake');
    expect(wake.event.data.reason).toBe('reset-required');
  });

  test('hub.wakeAll wakes sessions on every partition', async () => {
    const t = makeContext();
    const hub = makeHub(t);
    const wires = [makeWire(), makeWire()];
    for (const [i, partition] of ['part-1', 'part-2'].entries()) {
      await hub.connect({
        partition,
        actorId: 'actor-1',
        clientId: `client-${i}`,
        send: wires[i]!.send,
      });
    }
    hub.wakeAll('catchup-required');
    for (const wire of wires) {
      const wake = parseRealtimeServerEvent(wire.texts.at(-1) ?? '');
      if (!wake.known || wake.event.event !== 'sync')
        throw new Error('expected wake');
      expect(wake.event.data.reason).toBe('catchup-required');
    }
  });

  test('heartbeats parse as §8.5 events; garbage inbound is tolerated', async () => {
    const t = makeContext();
    const hub = makeHub(t);
    const wire = makeWire();
    const session = await hub.connect({
      partition: 'part-1',
      actorId: 'actor-1',
      clientId: 'client-1',
      send: wire.send,
    });
    session.sendHeartbeat();
    const beat = parseRealtimeServerEvent(wire.texts[1] ?? '');
    if (!beat.known) throw new Error('expected heartbeat');
    expect(beat.event.event).toBe('heartbeat');
    session.handleMessage('not json at all'); // must not throw
    session.handleMessage('{"type":"presence"}'); // unknown → ignored
  });

  test('hub.heartbeat sends a §8.5 heartbeat to every session', async () => {
    const t = makeContext();
    const hub = makeHub(t);
    const wires = [makeWire(), makeWire()];
    for (const [i, partition] of ['part-1', 'part-2'].entries()) {
      await hub.connect({
        partition,
        actorId: 'actor-1',
        clientId: `client-${i}`,
        send: wires[i]!.send,
      });
    }
    hub.heartbeat();
    for (const wire of wires) {
      const beat = parseRealtimeServerEvent(wire.texts.at(-1) ?? '');
      expect(beat.known && beat.event.event).toBe('heartbeat');
    }
  });
});

describe('presence (§8.6)', () => {
  // Presence identity is (actorId, clientId); the test context binds every
  // client record to actor-1, so distinct clientIds are distinct peers.
  async function presentClient(
    t: TestContext,
    hub: RealtimeHub,
    clientId: string,
    units: UnitScopes[] = [{ project_id: 'p1' }],
  ) {
    await sync(t, pullFrames(units), { clientId });
    const wire = makeWire();
    const session = await hub.connect({
      partition: 'part-1',
      actorId: 'actor-1',
      clientId,
      send: wire.send,
    });
    return { wire, session };
  }

  function lastPresence(wire: Wire): Record<string, unknown> | undefined {
    for (let i = wire.texts.length - 1; i >= 0; i--) {
      const parsed = JSON.parse(wire.texts[i] ?? '{}') as {
        event?: string;
        data?: Record<string, unknown>;
      };
      if (parsed.event === 'presence') return parsed.data;
    }
    return undefined;
  }

  function presenceEvents(wire: Wire): Array<Record<string, unknown>> {
    return wire.texts
      .map(
        (t) =>
          JSON.parse(t) as { event?: string; data?: Record<string, unknown> },
      )
      .filter((m) => m.event === 'presence')
      .map((m) => m.data ?? {});
  }

  test('publish → join → update → leave fans out to a scope-mate', async () => {
    const t = makeContext();
    const hub = makeHub(t);
    const a = await presentClient(t, hub, 'client-a');
    const b = await presentClient(t, hub, 'client-b');

    a.session.handleMessage(
      JSON.stringify({
        event: 'presence',
        data: { scopeKey: 'project:p1', doc: { cursor: 1 } },
      }),
    );
    let seen = lastPresence(b.wire);
    expect(seen?.kind).toBe('join');
    expect(seen?.actorId).toBe('actor-1');
    expect(seen?.clientId).toBe('client-a');
    expect(seen?.doc).toEqual({ cursor: 1 });

    a.session.handleMessage(
      JSON.stringify({
        event: 'presence',
        data: { scopeKey: 'project:p1', doc: { cursor: 2 } },
      }),
    );
    seen = lastPresence(b.wire);
    expect(seen?.kind).toBe('update');
    expect(seen?.doc).toEqual({ cursor: 2 });

    a.session.handleMessage(
      JSON.stringify({
        event: 'presence',
        data: { scopeKey: 'project:p1', doc: null },
      }),
    );
    seen = lastPresence(b.wire);
    expect(seen?.kind).toBe('leave');
    expect(seen?.doc).toBe(null);
    // A publisher never receives its own fanout.
    expect(presenceEvents(a.wire)).toHaveLength(0);
  });

  test('disconnect implies leave to remaining peers (§8.6.1)', async () => {
    const t = makeContext();
    const hub = makeHub(t);
    const a = await presentClient(t, hub, 'client-a');
    const b = await presentClient(t, hub, 'client-b');
    a.session.handleMessage(
      JSON.stringify({
        event: 'presence',
        data: { scopeKey: 'project:p1', doc: { x: 1 } },
      }),
    );
    expect(lastPresence(b.wire)?.kind).toBe('join');
    // The final document releases the partition entry in the registry.
    const deleted = spyOn(Map.prototype, 'delete');
    try {
      a.session.close();
      expect(deleted).toHaveBeenCalledWith(a.session.partition);
    } finally {
      deleted.mockRestore();
    }
    expect(lastPresence(b.wire)?.kind).toBe('leave');
  });

  test('a late joiner gets the snapshot join-burst (§8.6.4)', async () => {
    const t = makeContext();
    const hub = makeHub(t);
    const a = await presentClient(t, hub, 'client-a');
    a.session.handleMessage(
      JSON.stringify({
        event: 'presence',
        data: { scopeKey: 'project:p1', doc: { who: 'a' } },
      }),
    );
    const c = await presentClient(t, hub, 'client-c');
    const snapshot = presenceEvents(c.wire);
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0]?.kind).toBe('join');
    expect(snapshot[0]?.clientId).toBe('client-a');
    expect(snapshot[0]?.doc).toEqual({ who: 'a' });
  });

  test('cross-scope isolation — no leakage to non-scope-mates (§8.6.3)', async () => {
    const t = makeContext();
    // The actor is allowed both scopes; the SUBSCRIPTIONS differ, so the
    // registrations (and thus presence grants) are disjoint by key.
    t.scopes.value = { project_id: ['p1', 'p2'] };
    const hub = makeHub(t);
    const a = await presentClient(t, hub, 'client-a');
    // d holds a DIFFERENT scope key.
    const d = await presentClient(t, hub, 'client-d', [{ project_id: 'p2' }]);
    const dWire = d.wire;
    a.session.handleMessage(
      JSON.stringify({
        event: 'presence',
        data: { scopeKey: 'project:p1', doc: { x: 1 } },
      }),
    );
    expect(presenceEvents(dWire)).toHaveLength(0); // no leak to p2
    // d cannot publish onto p1 (unheld key) → presence.forbidden to d.
    d.session.handleMessage(
      JSON.stringify({
        event: 'presence',
        data: { scopeKey: 'project:p1', doc: { evil: true } },
      }),
    );
    expect(lastPresence(dWire)?.error).toBe('presence.forbidden');
    expect(presenceEvents(a.wire)).toHaveLength(0); // a saw nothing from d
  });

  test('an over-cap document is rejected loudly to the publisher (§8.6.2)', async () => {
    const t = makeContext();
    const smallCapHub = createRealtimeHub({
      schema: t.ctx.schema,
      storage: t.ctx.storage,
      segments: t.segments,
      resolveScopes: t.ctx.resolveScopes,
      ...(t.ctx.clock !== undefined ? { clock: t.ctx.clock } : {}),
      maxPresenceBytes: 16,
    });
    Object.assign(t.ctx, { realtime: smallCapHub });
    const a = await presentClient(t, smallCapHub, 'client-a');
    const b = await presentClient(t, smallCapHub, 'client-b');
    a.session.handleMessage(
      JSON.stringify({
        event: 'presence',
        data: { scopeKey: 'project:p1', doc: { big: 'x'.repeat(100) } },
      }),
    );
    expect(lastPresence(a.wire)?.error).toBe('presence.too_large');
    expect(presenceEvents(b.wire)).toHaveLength(0); // never fanned out
  });

  test('the document cap counts UTF-8 bytes (§8.6.2)', async () => {
    const t = makeContext();
    const hub = createRealtimeHub({
      schema: t.ctx.schema,
      storage: t.ctx.storage,
      segments: t.segments,
      resolveScopes: t.ctx.resolveScopes,
      maxPresenceBytes: 64,
    });
    Object.assign(t.ctx, { realtime: hub });
    const a = await presentClient(t, hub, 'client-a');
    const b = await presentClient(t, hub, 'client-b');
    // 48 UTF-16 code units, 88 UTF-8 bytes.
    const publish = (text: string) =>
      a.session.handleMessage(
        JSON.stringify({
          event: 'presence',
          data: { scopeKey: 'project:p1', doc: { s: text } },
        }),
      );
    publish('é'.repeat(40));
    expect(lastPresence(a.wire)?.error).toBe('presence.too_large');
    expect(presenceEvents(b.wire)).toHaveLength(0);
    // 28 UTF-8 bytes fit.
    publish('é'.repeat(10));
    expect(presenceEvents(b.wire).at(-1)?.doc).toEqual({ s: 'é'.repeat(10) });
  });

  test('a reconnected client replaces its stale socket document; the stale close announces nothing (§8.6.1)', async () => {
    const t = makeContext();
    const hub = makeHub(t);
    const stale = await presentClient(t, hub, 'client-a');
    const b = await presentClient(t, hub, 'client-b');
    const publish = (session: typeof stale.session, v: number) =>
      session.handleMessage(
        JSON.stringify({
          event: 'presence',
          data: { scopeKey: 'project:p1', doc: { v } },
        }),
      );
    publish(stale.session, 1);
    const fresh = await presentClient(t, hub, 'client-a');
    publish(fresh.session, 2);
    stale.session.close();
    expect(
      presenceEvents(b.wire).map(({ kind, clientId, doc }) => [
        kind,
        clientId,
        doc,
      ]),
    ).toEqual([
      ['join', 'client-a', { v: 1 }],
      ['update', 'client-a', { v: 2 }],
    ]);
    fresh.session.close();
    expect(lastPresence(b.wire)?.kind).toBe('leave');
  });

  test('the cap counts every key a connection holds (§8.6.2)', async () => {
    const t = makeContext();
    // 'project:pN' is 10 bytes and `{"s":"…15…"}` 23: 33 per key.
    const hub = createRealtimeHub({
      schema: t.ctx.schema,
      storage: t.ctx.storage,
      segments: t.segments,
      resolveScopes: t.ctx.resolveScopes,
      maxPresenceBytes: 60,
    });
    Object.assign(t.ctx, { realtime: hub });
    const both = [{ project_id: 'p1' }, { project_id: 'p2' }];
    t.scopes.value = { project_id: ['p1', 'p2'] };
    const reports: string[][] = [];
    await sync(t, pullFrames(both), { clientId: 'client-a' });
    const aWire = makeWire();
    const a = await hub.connect({
      partition: 'part-1',
      actorId: 'actor-1',
      clientId: 'client-a',
      send: aWire.send,
      onPresence: (presence) => reports.push([...presence.keys()]),
    });
    const b = await presentClient(t, hub, 'client-b', both);
    const publish = (scopeKey: string, doc: Record<string, unknown> | null) =>
      a.handleMessage(
        JSON.stringify({ event: 'presence', data: { scopeKey, doc } }),
      );
    publish('project:p1', { s: 'x'.repeat(15) });
    // A republish on the same key replaces that key's charge.
    publish('project:p1', { s: 'y'.repeat(15) });
    publish('project:p2', { s: 'z'.repeat(15) });
    expect(lastPresence(aWire)).toMatchObject({
      scopeKey: 'project:p2',
      error: 'presence.too_large',
    });
    expect(
      presenceEvents(b.wire).map(({ kind, scopeKey }) => [kind, scopeKey]),
    ).toEqual([
      ['join', 'project:p1'],
      ['update', 'project:p1'],
    ]);
    expect(reports).toEqual([['project:p1'], ['project:p1']]);
    // Leaving a key frees its budget.
    publish('project:p1', null);
    publish('project:p2', { s: 'z'.repeat(15) });
    expect(
      presenceEvents(b.wire).map(({ kind, scopeKey }) => [kind, scopeKey]),
    ).toEqual([
      ['join', 'project:p1'],
      ['update', 'project:p1'],
      ['leave', 'project:p1'],
      ['join', 'project:p2'],
    ]);
    expect(reports.slice(2)).toEqual([[], ['project:p2']]);
    // A closed connection reports nothing more.
    a.close();
    expect(reports).toHaveLength(4);
    expect(lastPresence(b.wire)?.kind).toBe('leave');
  });

  test('restore holds reported presence silently; an uncovered key and a failed socket leave (§8.6.1)', async () => {
    const t = makeContext();
    t.scopes.value = { project_id: ['p1', 'p2'] };
    const hub = makeHub(t);
    const b = await presentClient(t, hub, 'client-b', [
      { project_id: 'p1' },
      { project_id: 'p2' },
    ]);
    // client-a held p1 and p2 before the eviction; its record covers p1 now.
    await sync(t, [...pullFrames([{ project_id: 'p1' }])], {
      clientId: 'client-a',
    });
    const aWire = makeWire();
    const reserved = '["remote-command","x"]';
    const restored = await hub.restore([
      {
        partition: 'part-1',
        actorId: 'actor-1',
        clientId: 'client-a',
        send: aWire.send,
        presence: new Map([
          ['project:p1', '{"v":1}'],
          ['project:p2', '{"v":2}'],
        ]),
      },
      {
        partition: 'part-1',
        actorId: 'actor-1',
        clientId: reserved,
        send: makeWire().send,
        presence: new Map([['project:p1', '{"v":3}']]),
      },
    ]);
    expect(restored.map((result) => result.status)).toEqual([
      'fulfilled',
      'rejected',
    ]);
    expect(
      presenceEvents(b.wire).map(({ kind, clientId, scopeKey }) => [
        kind,
        clientId,
        scopeKey,
      ]),
    ).toEqual([
      ['leave', 'client-a', 'project:p2'],
      ['leave', reserved, 'project:p1'],
    ]);
    // No hello and no snapshot again; only the failed socket's leave.
    expect(aWire.texts).toHaveLength(1);
    expect(presenceEvents(aWire)).toMatchObject([
      { kind: 'leave', clientId: reserved },
    ]);
    // A new registrant receives the restored document in its snapshot.
    const c = await presentClient(t, hub, 'client-c');
    expect(presenceEvents(c.wire)).toMatchObject([
      { kind: 'join', clientId: 'client-a', doc: { v: 1 } },
    ]);
  });

  test('a publish reuses the scope keys computed when registrations were assigned', async () => {
    const t = makeContext();
    const hub = makeHub(t);
    const a = await presentClient(t, hub, 'client-a');
    const b = await presentClient(t, hub, 'client-b');
    const scopeKeysOf = spyOn(hub, 'scopeKeysOf');
    try {
      for (const v of [1, 2, 3]) {
        a.session.handleMessage(
          JSON.stringify({
            event: 'presence',
            data: { scopeKey: 'project:p1', doc: { v } },
          }),
        );
      }
      expect(presenceEvents(b.wire)).toHaveLength(3);
      expect(scopeKeysOf).not.toHaveBeenCalled();
    } finally {
      scopeKeysOf.mockRestore();
    }
  });

  test('a malformed presence publish drops the connection (§8.1)', async () => {
    const t = makeContext();
    const hub = makeHub(t);
    await sync(t, [...pullFrames([{ project_id: 'p1' }])]);
    let closed = 0;
    const session = await hub.connect({
      partition: 'part-1',
      actorId: 'actor-1',
      clientId: 'client-1',
      send: makeWire().send,
      closeSocket: () => {
        closed += 1;
      },
    });
    session.handleMessage(
      JSON.stringify({ event: 'presence', data: { scopeKey: 'project:p1' } }),
    );
    expect(closed).toBe(1);
    expect(hub.sessionCount).toBe(0);
  });
});

describe('whole-commit authority refusal over a socket', () => {
  test('absent and foreign deletes receive the same whole-commit authority refusal', async () => {
    const commitValidator: CommitValidator = ({ operations }) => {
      const absent = operations.find(
        (operation) =>
          operation.op === 'delete' && operation.stored === undefined,
      );
      if (absent !== undefined)
        throw new CommitAuthorizationRejection(
          absent.opIndex,
          'delete denied by scope authorization (§3.4)',
        );
    };
    const t = makeContext({ commitValidator });
    t.scopes.value = { project_id: ['p2'] };
    await sync(t, [
      pushCommit('seed-foreign', [
        upsert('tasks', 'foreign', taskRow('foreign', 'p2')),
      ]),
    ]);
    t.scopes.value = { project_id: ['p1'] };
    const hub = createRealtimeHub({
      schema: t.ctx.schema,
      storage: t.ctx.storage,
      segments: t.segments,
      resolveScopes: t.ctx.resolveScopes,
      commitValidator,
    });
    const wire = makeWire();
    const session = await hub.connect({
      partition: 'part-1',
      actorId: 'actor-1',
      clientId: 'socket-client',
      send: wire.send,
    });
    const send = async (id: string, rowId: string) => {
      wire.binaries.length = 0;
      const request = requestBytes(
        [
          pushCommit(id, [
            upsert('tasks', 'sibling', taskRow('sibling', 'p1')),
            del('tasks', rowId),
          ]),
          ...pullFrames([]),
        ],
        'socket-client',
      );
      const tagged = new Uint8Array(request.length + 1);
      tagged[0] = REALTIME_TAG_ROUND;
      tagged.set(request, 1);
      await session.handleBinary(tagged);
      const chunks = wire.binaries.map((chunk) => chunk.subarray(1));
      const bytes = new Uint8Array(
        chunks.reduce((size, chunk) => size + chunk.length, 0),
      );
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      const response = decodeMessage(bytes);
      if (response.msgKind !== 'response') throw new Error('expected response');
      return pushResults(response)[0]?.results[0];
    };
    const foreign = await send('foreign-delete', 'foreign');
    const absent = await send('absent-delete', 'missing');
    expect(absent).toEqual(foreign);
    expect(absent).toMatchObject({
      opIndex: 1,
      code: 'sync.forbidden',
      message: 'delete denied by scope authorization (§3.4)',
      retryable: false,
    });
    expect(
      await t.storage.getRow('part-1', 'tasks', 'sibling'),
    ).toBeUndefined();
    expect(await t.storage.getRow('part-1', 'tasks', 'foreign')).toBeDefined();
    session.close();
    t.storage.db.close();
  });
});

describe('unexpected exceptions in a socket round (SYNCULAR-ERROR-CLASS-001)', () => {
  test('a storage exception answers an in-band sync.internal_error and reaches onError', async () => {
    const t = makeContext();
    const reported: { error: unknown; route: string }[] = [];
    const hub = createRealtimeHub({
      schema: t.ctx.schema,
      storage: t.ctx.storage,
      segments: t.segments,
      resolveScopes: t.ctx.resolveScopes,
      onError: (error, { route }) => reported.push({ error, route }),
    });
    const wire = makeWire();
    const session = await hub.connect({
      partition: 'part-1',
      actorId: 'actor-1',
      clientId: 'client-1',
      send: wire.send,
    });
    t.storage.scanRows = async () => {
      throw new Error('Network connection lost. secret-7f3a');
    };
    const bytes = requestBytes(
      [...pullFrames([{ project_id: 'p1' }])],
      'client-1',
    );
    const tagged = new Uint8Array(bytes.length + 1);
    tagged[0] = REALTIME_TAG_ROUND;
    tagged.set(bytes, 1);
    await session.handleBinary(tagged);
    expect(wire.binaries).toHaveLength(1);
    const message = decodeMessage(wire.binaries[0]!.subarray(1));
    const error = message.frames.find((frame) => frame.type === 'ERROR');
    expect(error).toMatchObject({
      code: 'sync.internal_error',
      category: 'internal',
      retryable: true,
      recommendedAction: 'retryLater',
    });
    expect(JSON.stringify(message.frames)).not.toContain('secret-7f3a');
    expect(reported).toHaveLength(1);
    expect(reported[0]?.route).toBe('realtime');
    expect((reported[0]?.error as Error).message).toContain('secret-7f3a');
    // The connection survives: the next round is served normally.
    wire.binaries.length = 0;
    t.storage.scanRows = SqliteServerStorage.prototype.scanRows.bind(t.storage);
    await session.handleBinary(tagged);
    const chunks = wire.binaries.map((chunk) => chunk.subarray(1));
    const joined = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
      joined.set(chunk, offset);
      offset += chunk.length;
    }
    const next = decodeMessage(joined);
    expect(next.frames.some((frame) => frame.type === 'ERROR')).toBe(false);
  });

  test('a host mapError answers the mapped catalog error and details on the socket round', async () => {
    const t = makeContext();
    const reported: unknown[] = [];
    const hub = createRealtimeHub({
      schema: t.ctx.schema,
      storage: t.ctx.storage,
      segments: t.segments,
      resolveScopes: t.ctx.resolveScopes,
      onError: (error) => {
        reported.push(error);
      },
      mapError: () =>
        new SyncError(
          'sync.rate_limited',
          'service paused',
          JSON.stringify({ retryAfterMs: 2500 }),
        ),
    });
    const wire = makeWire();
    const session = await hub.connect({
      partition: 'part-1',
      actorId: 'actor-1',
      clientId: 'client-1',
      send: wire.send,
    });
    t.storage.scanRows = async () => {
      throw new Error('Network connection lost. secret-7f3a');
    };
    const bytes = requestBytes(
      [...pullFrames([{ project_id: 'p1' }])],
      'client-1',
    );
    const tagged = new Uint8Array(bytes.length + 1);
    tagged[0] = REALTIME_TAG_ROUND;
    tagged.set(bytes, 1);
    await session.handleBinary(tagged);
    const message = decodeMessage(wire.binaries[0]!.subarray(1));
    const error = message.frames.find((frame) => frame.type === 'ERROR');
    expect(error).toMatchObject({
      code: 'sync.rate_limited',
      category: 'rate-limited',
      retryable: true,
      recommendedAction: 'retryLater',
    });
    expect(error?.details).toBe(JSON.stringify({ retryAfterMs: 2500 }));
    expect(JSON.stringify(message.frames)).not.toContain('secret-7f3a');
    expect(reported).toHaveLength(1);
  });
});

describe('socket round size (§1.7, §8.7)', () => {
  test('a round assembled past maxRequestBytes drops the connection', async () => {
    const t = makeContext();
    const hub = createRealtimeHub({
      schema: t.ctx.schema,
      storage: t.ctx.storage,
      segments: t.segments,
      resolveScopes: t.ctx.resolveScopes,
      limits: { maxRequestBytes: 64 },
    });
    const wire = makeWire();
    let closed = 0;
    const session = await hub.connect({
      partition: 'part-1',
      actorId: 'actor-1',
      clientId: 'client-1',
      send: wire.send,
      closeSocket: () => {
        closed += 1;
      },
    });
    const bytes = requestBytes(
      [...pullFrames([{ project_id: 'p1' }])],
      'client-1',
    );
    expect(bytes.length).toBeGreaterThan(64);
    const chunk = (part: Uint8Array) => {
      const tagged = new Uint8Array(part.length + 1);
      tagged[0] = REALTIME_TAG_ROUND;
      tagged.set(part, 1);
      return tagged;
    };
    // The first chunk fits; the second takes the assembly past the cap.
    expect(session.handleBinary(chunk(bytes.subarray(0, 40)))).toBeUndefined();
    expect(closed).toBe(0);
    expect(session.handleBinary(chunk(bytes.subarray(40)))).toBeUndefined();
    expect(closed).toBe(1);
    expect(hub.sessionCount).toBe(0);
    expect(wire.binaries).toHaveLength(0);
  });
});

describe('a round of an older client (SPEC §1.2 rule 2)', () => {
  /**
   * Frame types 0.83.0 defines: a reader of that release decodes every other
   * type as UNKNOWN and skips it.
   */
  const V083_FRAME_TYPES = new Set([
    'REQ_HEADER',
    'PULL_HEADER',
    'UNIT',
    'PROGRESS',
    'PUSH_COMMIT',
    'RESP_HEADER',
    'PUSH_RESULT',
    'PUSH_RESULT_DETAILS',
    'LEASE',
    'ROUND_FAILURE',
    'SUB_START',
    'SEGMENT_INLINE',
    'SEGMENT_REF',
    'SUB_END',
    'LIVE_START',
    'COMMIT',
    'LIVE_END',
    'ERROR',
  ]);

  /** One socket round: the response is every chunk after the 0x01 tag. */
  async function socketRound(
    session: { handleBinary(bytes: Uint8Array): Promise<void> | undefined },
    wire: Wire,
    frames: RequestFrame[],
  ): Promise<ResponseMessage> {
    const request = requestBytes(frames, 'client-1');
    const tagged = new Uint8Array(request.length + 1);
    tagged[0] = REALTIME_TAG_ROUND;
    tagged.set(request, 1);
    const from = wire.binaries.length;
    await session.handleBinary(tagged);
    const chunks = wire.binaries
      .slice(from)
      .filter((chunk) => chunk[0] === REALTIME_TAG_ROUND)
      .map((chunk) => chunk.subarray(1));
    const message = decodeMessage(Buffer.concat(chunks));
    if (message.msgKind !== 'response') throw new Error('not a response');
    return message;
  }

  test('a 0.83-shaped bootstrap round completes on the socket; dropping the frames 0.83 skips leaves a whole response', async () => {
    // A second covered table, so a RESTRICT round can name one of them.
    const t = makeContext({
      schema: {
        ...TEST_SCHEMA,
        tables: [
          ...TEST_SCHEMA.tables,
          {
            name: 'subtasks',
            columns: TASK_COLUMNS,
            primaryKey: 'id',
            scopes: ['project:{project_id}'],
          },
        ],
      },
    });
    await sync(
      t,
      [pushCommit('c1', [upsert('tasks', 't1', taskRow('t1', 'p1'))])],
      {
        clientId: 'writer',
      },
    );
    const hub = makeHub(t);
    const wire = makeWire();
    let closes = 0;
    const session = await hub.connect({
      partition: 'part-1',
      actorId: 'actor-1',
      clientId: 'client-1',
      send: wire.send,
      closeSocket: () => {
        closes += 1;
      },
    });
    // 0.83 sends only frame types it defines: no RESTRICT.
    const response = await socketRound(
      session,
      wire,
      pullFrames([{ project_id: 'p1' }]),
    );
    const types = response.frames.map((frame) => frame.type);
    expect(types.filter((type) => !V083_FRAME_TYPES.has(type))).toEqual([
      'UNIT_EXTENT',
    ]);
    const asRead = decodeMessage(
      encodeMessage({
        ...response,
        frames: response.frames.filter((frame) =>
          V083_FRAME_TYPES.has(frame.type),
        ),
      }),
    );
    expect(asRead.frames.map((frame) => frame.type)).toEqual([
      'RESP_HEADER',
      'SUB_START',
      // One rows segment per covered table: tasks, then subtasks.
      'SEGMENT_INLINE',
      'SEGMENT_INLINE',
      'SUB_END',
      'LIVE_START',
      'LIVE_END',
    ]);
    // A current client's RESTRICT round on the same socket completes too.
    const restricted = await socketRound(session, wire, [
      ...pullFrames([{ project_id: 'p1' }], { progress: [] }),
      progressFrame({ project_id: 'p1' }, -1),
      { type: 'RESTRICT', cursor: 1, tables: ['subtasks'] },
    ]);
    expect(restricted.frames.at(-1)?.type).toBe('LIVE_END');
    expect(restricted.frames.some((frame) => frame.type === 'ERROR')).toBe(
      false,
    );
    expect(closes).toBe(0);
    session.close();
  });
});
