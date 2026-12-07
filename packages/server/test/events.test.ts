/**
 * The structured-events seam: correct shapes on every operator-relevant
 * path, fire-and-forget discipline (a throwing sink never affects
 * processing), and zero-cost silence when no sink is configured.
 */
import { describe, expect, test } from 'bun:test';
import {
  decodeMessage,
  echoDigest,
  encodeMessage,
  PROTOCOL_WIRE_VERSION,
  registrationDigest,
  unitId,
} from '@syncular/core';
import {
  createRealtimeHub,
  handleSegmentDownload,
  handleSyncRequest,
  pruneCommitLog,
  type ServerStorage,
  type SyncularServerEvent,
  type SyncularServerEvents,
  syncError,
} from '@syncular/server';
import {
  expectSyncError,
  makeContext,
  pullHeader,
  pushCommit,
  pushResults,
  requestBytes,
  progressFrame,
  pullFrames,
  seedTask,
  sync,
  TEST_SCHEMA,
  type TestContext,
  TEST_LOG_EPOCH,
  taskRow,
  upsert,
} from './helpers';

interface Capture {
  readonly sink: SyncularServerEvents;
  readonly events: SyncularServerEvent[];
}

function capture(): Capture {
  const events: SyncularServerEvent[] = [];
  return {
    sink: {
      emit(event) {
        events.push(event);
      },
    },
    events,
  };
}

function eventsContext(): TestContext & Capture {
  const cap = capture();
  const t = makeContext({ events: cap.sink });
  return { ...t, ...cap };
}

function ofType<T extends SyncularServerEvent['type']>(
  events: SyncularServerEvent[],
  type: T,
): Extract<SyncularServerEvent, { type: T }>[] {
  return events.filter(
    (e): e is Extract<SyncularServerEvent, { type: T }> => e.type === type,
  );
}

describe('request outcomes', () => {
  test('a round without logEpoch is epoch_acquired; a stale logEpoch is reset', async () => {
    const t = eventsContext();
    await handleSyncRequest(
      encodeMessage({
        wireVersion: PROTOCOL_WIRE_VERSION,
        msgKind: 'request',
        frames: [
          { type: 'REQ_HEADER', clientId: 'client-1', schemaVersion: 1 },
          pullHeader(),
        ],
      }),
      t.ctx,
    );
    await handleSyncRequest(
      requestBytes([pullHeader()], 'client-1', 1, 'stale-epoch'),
      t.ctx,
    );
    expect(ofType(t.events, 'request.handled').map((e) => e.outcome)).toEqual([
      'epoch_acquired',
      'reset',
    ]);
  });

  test('a round without logEpoch and with ADOPT_EPOCH is served under the current epoch', async () => {
    const t = eventsContext();
    await seedTask(t, 'seed', 't1', 'p1', 'hello');
    const unit = { project_id: 'p1' };
    const response = decodeMessage(
      await handleSyncRequest(
        encodeMessage({
          wireVersion: PROTOCOL_WIRE_VERSION,
          msgKind: 'request',
          frames: [
            { type: 'REQ_HEADER', clientId: 'client-2', schemaVersion: 1 },
            { type: 'ADOPT_EPOCH' },
            ...pullFrames([unit]),
          ],
        }),
        t.ctx,
      ),
    );
    expect(response.frames[0]).toMatchObject({
      type: 'RESP_HEADER',
      logEpoch: TEST_LOG_EPOCH,
      resetRequired: false,
    });
    expect(response.frames.map((frame) => frame.type)).toContain('SUB_START');
    expect(response.frames.map((frame) => frame.type)).toContain('LIVE_END');
    expect(ofType(t.events, 'request.handled').at(-1)?.outcome).toBe('ok');
  });

  test('ADOPT_EPOCH next to a logEpoch is an invalid request', async () => {
    const t = eventsContext();
    await expectSyncError(
      handleSyncRequest(
        requestBytes([{ type: 'ADOPT_EPOCH' }, pullHeader()]),
        t.ctx,
      ),
      'sync.invalid_request',
    );
  });
});

describe('push events', () => {
  test('applied commit emits push.applied then request.handled ok', async () => {
    const t = eventsContext();
    const bytes = requestBytes([
      pushCommit('c1', [upsert('tasks', 't1', taskRow('t1', 'p1'))]),
    ]);
    const out = await handleSyncRequest(bytes, t.ctx);

    const applied = ofType(t.events, 'push.applied');
    expect(applied).toHaveLength(1);
    expect(applied[0]).toEqual({
      type: 'push.applied',
      atMs: t.now.ms,
      partition: 'part-1',
      actorId: 'actor-1',
      clientId: 'client-1',
      clientCommitId: 'c1',
      operations: 1,
      commitSeq: 1,
      replay: false,
      requestId: expect.any(String),
    });

    const handled = ofType(t.events, 'request.handled');
    expect(handled).toHaveLength(1);
    expect(handled[0]).toEqual({
      type: 'request.handled',
      kind: 'sync',
      atMs: t.now.ms,
      partition: 'part-1',
      actorId: 'actor-1',
      durationMs: 0,
      bytesIn: bytes.length,
      bytesOut: out.length,
      outcome: 'ok',
      clientId: 'client-1',
      pushCommits: 1,
      pulled: false,
      units: 0,
      requestId: expect.any(String),
    });
    // One request: every event carries the same requestId.
    expect(handled[0]?.requestId).toBe(applied[0]?.requestId ?? 'missing');
    // push.applied precedes request.handled (streaming order).
    expect(t.events.indexOf(applied[0] as SyncularServerEvent)).toBeLessThan(
      t.events.indexOf(handled[0] as SyncularServerEvent),
    );
  });

  test('idempotent replay emits push.applied with replay: true', async () => {
    const t = eventsContext();
    const ops = [upsert('tasks', 't1', taskRow('t1', 'p1'))];
    await sync(t, [pushCommit('c1', ops)]);
    await sync(t, [pushCommit('c1', ops)]);
    const applied = ofType(t.events, 'push.applied');
    expect(applied.map((e) => e.replay)).toEqual([false, true]);
    expect(applied[1]?.commitSeq).toBe(1);
  });

  test('version conflict emits push.conflicted', async () => {
    const t = eventsContext();
    await seedTask(t, 'c1', 't1', 'p1');
    // baseVersion 0 against an existing row: the §6.2 lost insert race.
    await sync(t, [
      pushCommit('c2', [upsert('tasks', 't1', taskRow('t1', 'p1'), 0)]),
    ]);
    const conflicted = ofType(t.events, 'push.conflicted');
    expect(conflicted).toHaveLength(1);
    expect(conflicted[0]?.clientCommitId).toBe('c2');
    expect(conflicted[0]?.opIndex).toBe(0);
    expect(conflicted[0]).toMatchObject({ table: 'tasks', rowId: 't1' });
    expect(conflicted[0]?.replay).toBe(false);
    expect(typeof conflicted[0]?.cacheIdentity).toBe('string');
    expect(ofType(t.events, 'push.rejected')).toHaveLength(0);

    await sync(t, [
      pushCommit('c2', [upsert('tasks', 't1', taskRow('t1', 'p1'), 0)]),
    ]);
    expect(ofType(t.events, 'push.conflicted')[1]).toMatchObject({
      replay: true,
      recordedAtMs: conflicted[0]?.recordedAtMs,
      cacheIdentity: conflicted[0]?.cacheIdentity,
    });
  });

  test('rejection emits push.rejected with the terminating code', async () => {
    const t = eventsContext();
    t.scopes.value = { project_id: ['other'] };
    await sync(t, [
      pushCommit('c1', [upsert('tasks', 't1', taskRow('t1', 'p1'))]),
    ]);
    const rejected = ofType(t.events, 'push.rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.code).toBe('sync.forbidden');
    expect(rejected[0]?.operations).toBe(1);
    expect(rejected[0]?.replay).toBe(false);
    expect(rejected[0]?.recordedAtMs).toBe(t.now.ms);
    expect(typeof rejected[0]?.cacheIdentity).toBe('string');

    await sync(t, [
      pushCommit('c1', [upsert('tasks', 't1', taskRow('t1', 'p1'))]),
    ]);
    const withReplay = ofType(t.events, 'push.rejected');
    expect(withReplay).toHaveLength(2);
    expect(withReplay[1]).toMatchObject({
      code: 'sync.forbidden',
      replay: true,
      recordedAtMs: rejected[0]?.recordedAtMs,
      cacheIdentity: rejected[0]?.cacheIdentity,
    });
  });

  test('resolver failure emits scopes.resolve_failed on the request path', async () => {
    const t = eventsContext();
    t.scopes.error = true;
    await expect(
      sync(t, [pushCommit('c1', [upsert('tasks', 't1', taskRow('t1', 'p1'))])]),
    ).rejects.toThrow('resolver failure');
    const failed = ofType(t.events, 'scopes.resolve_failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      phase: 'request',
      message: 'resolver failure',
      partition: 'part-1',
    });
    expect(ofType(t.events, 'push.rejected')).toEqual([]);
  });
});

describe('pull events', () => {
  const P1 = { project_id: 'p1' };

  test('a combined push and pull exposes the unit and the live section', async () => {
    const t = eventsContext();
    t.scopes.value = { project_id: ['p1', 'p2'] };
    const first = await seedTask(t, 'seed', 't1', 'p1');
    await sync(t, [
      pushCommit('own', [upsert('tasks', 't2', taskRow('t2', 'p1'))]),
      ...pullFrames([P1], { cursor: first, progress: [] }),
    ]);
    const served = ofType(t.events, 'pull.served')[0];
    expect(served).toMatchObject({
      acceptedThrough: 2,
      storageMaxCommitSeq: 2,
      registrationTraveled: true,
      units: [
        {
          id: unitId(P1),
          scopes: P1,
          status: 'active',
          mode: 'live',
          section: true,
          fenced: [],
          fromCursor: 1,
          segments: [],
        },
      ],
      live: {
        status: 'active',
        fromCursor: 1,
        throughSeq: 2,
        commits: 1,
        changes: 1,
        firstCommitSeq: 2,
        lastCommitSeq: 2,
      },
    });
    expect(ofType(t.events, 'push.applied').at(-1)?.commitSeq).toBe(2);
  });

  test('inline bootstrap emits pull.served with segment summaries', async () => {
    const t = eventsContext();
    await seedTask(t, 'c1', 't1', 'p1');
    await sync(t, pullFrames([P1]));
    const served = ofType(t.events, 'pull.served');
    expect(served).toHaveLength(1);
    const unit = served[0]?.units[0];
    expect(unit).toMatchObject({
      status: 'active',
      mode: 'bootstrap',
      section: true,
      fromCursor: -1,
    });
    expect(unit?.segments).toEqual([
      {
        mediaType: 'rows',
        delivery: 'inline',
        origin: 'built',
        bytes: expect.any(Number) as unknown as number,
        rows: 1,
      },
    ]);
    expect(served[0]?.live).toMatchObject({ throughSeq: 1, commits: 0 });
    const handled = ofType(t.events, 'request.handled');
    expect(handled[handled.length - 1]?.pulled).toBe(true);
    expect(handled[handled.length - 1]?.units).toBe(1);
  });

  test('external rows segment reports delivery ref', async () => {
    const cap = capture();
    const t = makeContext({
      events: cap.sink,
      limits: { inlineSegmentMaxBytes: 1 },
    });
    await seedTask(t, 'c1', 't1', 'p1');
    await sync(t, pullFrames([P1]));
    const served = ofType(cap.events, 'pull.served');
    const segment = served[0]?.units[0]?.segments[0];
    expect(segment?.delivery).toBe('ref');
    expect(segment?.origin).toBe('built');
    expect(segment?.mediaType).toBe('rows');
  });

  test('sqlite image lane reports built then reused', async () => {
    const t = eventsContext();
    await seedTask(t, 'c1', 't1', 'p1');
    await seedTask(t, 'c2', 't2', 'p1');
    await seedTask(t, 'c3', 't3', 'p1');
    const frames = pullFrames([P1], { limitSnapshotRows: 1, accept: 0b0111 });
    await sync(t, frames);
    await sync(t, frames, { clientId: 'client-2' });
    const served = ofType(t.events, 'pull.served');
    expect(served).toHaveLength(2);
    const first = served[0]?.units[0]?.segments[0];
    const second = served[1]?.units[0]?.segments[0];
    expect(first).toMatchObject({
      mediaType: 'sqlite',
      delivery: 'ref',
      origin: 'built',
      rows: 3,
    });
    expect(second).toMatchObject({
      mediaType: 'sqlite',
      delivery: 'ref',
      origin: 'reused',
      rows: 3,
    });
  });

  test('a referring pull reports a catching-up unit without a section', async () => {
    const t = eventsContext();
    await sync(t, pullFrames([P1], { progress: [progressFrame(P1, 0)] }));
    const first = await seedTask(t, 'c1', 't1', 'p1');
    await seedTask(t, 'c2', 't2', 'p1');
    const traveled = ofType(t.events, 'pull.served')[0];
    t.events.length = 0;
    await sync(t, [
      pullHeader({
        cursor: -1,
        registrationDigest: registrationDigest([P1]),
        echoDigest: echoDigest([
          { id: unitId(P1), status: 'active', fenced: [] },
        ]),
      }),
      progressFrame(P1, first),
    ]);
    expect(traveled?.registrationTraveled).toBe(true);
    const served = ofType(t.events, 'pull.served')[0];
    expect(served).toMatchObject({
      registrationTraveled: false,
      units: [{ mode: 'catching-up', section: false, fromCursor: first }],
      live: { fromCursor: -1, throughSeq: 2, commits: 1, changes: 1 },
    });
  });

  test('revoked, reset and unregistered answers report their statuses', async () => {
    const t = eventsContext();
    const seq = await seedTask(t, 'c1', 't1', 'p1');
    await seedTask(t, 'c2', 't2', 'p1');
    await t.storage.setHorizonSeq('part-1', seq + 1);
    // A unit cursor behind the horizon ⇒ reset (sync.cursor_expired).
    await sync(t, pullFrames([P1], { progress: [progressFrame(P1, seq)] }));
    t.scopes.value = { project_id: ['p2'] };
    await sync(t, pullFrames([P1]));
    await sync(t, [
      pullHeader({ registrationDigest: registrationDigest([{ x: 'y' }]) }),
    ]);
    const served = ofType(t.events, 'pull.served');
    expect(served[0]?.units[0]).toMatchObject({
      status: 'reset',
      mode: 'none',
      segments: [],
    });
    expect(served[1]?.units[0]).toMatchObject({
      status: 'revoked',
      mode: 'none',
    });
    expect(served[2]).toMatchObject({
      units: [],
      live: { status: 'unregistered', throughSeq: -1 },
    });
  });
});

describe('request lifecycle events', () => {
  test('request validation failure emits request.handled rejected', async () => {
    const t = eventsContext();
    const bytes = requestBytes(pullFrames([{}], { progress: [] }));
    await expectSyncError(
      handleSyncRequest(bytes, t.ctx),
      'sync.invalid_subscription',
    );
    const handled = ofType(t.events, 'request.handled');
    expect(handled).toHaveLength(1);
    expect(handled[0]).toMatchObject({
      outcome: 'rejected',
      errorCode: 'sync.invalid_subscription',
      bytesIn: bytes.length,
      bytesOut: 0,
    });
  });

  test('schema floor emits request.handled schema_floor', async () => {
    const t = eventsContext();
    await sync(t, [pullHeader()], { schemaVersion: 99 });
    const handled = ofType(t.events, 'request.handled');
    expect(handled[0]?.outcome).toBe('schema_floor');
    expect(handled[0]?.bytesOut).toBeGreaterThan(0);
  });

  test('in-band SyncError emits request.handled error with its code', async () => {
    const base = makeContext();
    const cap = capture();
    // Fault only readLiveWindow — pushes seed through the real storage.
    const t = makeContext({
      events: cap.sink,
      storage: wrapStorage(base.storage, () => {
        throw syncError('sync.rate_limited', 'injected');
      }),
    });
    await seedTask(t, 'c1', 't1', 'p1');
    const message = await sync(t, [
      ...pullFrames([{ project_id: 'p1' }], {
        progress: [progressFrame({ project_id: 'p1' }, 1)],
      }),
    ]);
    expect(message.frames.some((f) => f.type === 'ERROR')).toBe(true);
    const handled = ofType(cap.events, 'request.handled');
    const last = handled[handled.length - 1];
    expect(last?.outcome).toBe('error');
    expect(last?.errorCode).toBe('sync.rate_limited');
  });

  test('thrown host failure mid-stream emits request.handled error internal', async () => {
    const base = makeContext();
    const cap = capture();
    const t = makeContext({
      events: cap.sink,
      storage: wrapStorage(base.storage, () => {
        throw new Error('db down');
      }),
    });
    await seedTask(t, 'c1', 't1', 'p1');
    await expect(
      sync(t, [
        ...pullFrames([{ project_id: 'p1' }], {
          progress: [progressFrame({ project_id: 'p1' }, 1)],
        }),
      ]),
    ).rejects.toThrow('db down');
    const handled = ofType(cap.events, 'request.handled');
    const last = handled[handled.length - 1];
    expect(last?.outcome).toBe('error');
    expect(last?.errorCode).toBe('internal');
  });
});

/** Delegating storage with a fault injected into readLiveWindow. */
function wrapStorage(
  storage: ServerStorage,
  onReadLiveWindow: () => never,
): ServerStorage {
  return {
    ensureSchema: (s, d) => storage.ensureSchema(s, d),
    touchPartition: (p, at, epoch) => storage.touchPartition(p, at, epoch),
    rotatePartitionLogEpoch: (p, epoch, at) =>
      storage.rotatePartitionLogEpoch(p, epoch, at),
    listPartitionRegistry: () => storage.listPartitionRegistry(),
    listPartitions: () => storage.listPartitions(),
    begin: (p) => storage.begin(p),
    getMaxCommitSeq: (p) => storage.getMaxCommitSeq(p),
    getHorizonSeq: (p) => storage.getHorizonSeq(p),
    getHorizons: (p) => storage.getHorizons(p),
    readCheckpoints: (p) => storage.readCheckpoints(p),
    declareCheckpoint: (p, n, v, at) => storage.declareCheckpoint(p, n, v, at),
    activateCheckpoint: (p, n, e, w, s, at) =>
      storage.activateCheckpoint(p, n, e, w, s, at),
    claimCheckpoint: (p, n, v, at) => storage.claimCheckpoint(p, n, v, at),
    advanceCheckpoint: (p, n, e, w, r, at) =>
      storage.advanceCheckpoint(p, n, e, w, r, at),
    sourceCoverageSeq: (p, t) => storage.sourceCoverageSeq(p, t),
    hasSourceChangesAbove: (p, t, s) => storage.hasSourceChangesAbove(p, t, s),
    getPartitionLogEpoch: (p) => storage.getPartitionLogEpoch(p),
    setHorizonSeq: (p, s) => storage.setHorizonSeq(p, s),
    pruneCommitsThrough: (p, s) => storage.pruneCommitsThrough(p, s),
    getCommitSeqBefore: (p, m) => storage.getCommitSeqBefore(p, m),
    getRow: (p, t, r) => storage.getRow(p, t, r),
    getPushResult: (p, c, id) => storage.getPushResult(p, c, id),
    readLiveWindow: () => onReadLiveWindow(),
    latestScopedChangeSeq: (p, q) => storage.latestScopedChangeSeq(p, q),
    countScopedRows: (p, q) => storage.countScopedRows(p, q),
    boundScopedRows: (p, q) => storage.boundScopedRows(p, q),
    scanRows: (p, q) => storage.scanRows(p, q),
    getClientRecord: (p, c) => storage.getClientRecord(p, c),
    putClientRecord: (p, r) => storage.putClientRecord(p, r),
    recordClientRoundFailure: (...args) =>
      storage.recordClientRoundFailure(...args),
    advanceClientCursor: (...args) => storage.advanceClientCursor(...args),
    getActiveClientCursorFloor: (p, cutoff) =>
      storage.getActiveClientCursorFloor(p, cutoff),
    listClientCursors: (p) => storage.listClientCursors(p),
    readServeGate: (p, v) => storage.readServeGate(p, v),
  };
}

describe('segment download events', () => {
  test('successful download emits segment.downloaded ok', async () => {
    const cap = capture();
    const t = makeContext({
      events: cap.sink,
      limits: { inlineSegmentMaxBytes: 1 },
    });
    await seedTask(t, 'c1', 't1', 'p1');
    const message = await sync(t, [...pullFrames([{ project_id: 'p1' }])]);
    const ref = message.frames.find((f) => f.type === 'SEGMENT_REF');
    if (ref?.type !== 'SEGMENT_REF') throw new Error('expected SEGMENT_REF');
    const result = await handleSegmentDownload(t.ctx, {
      segmentId: ref.segmentId,
      scopesHeader: JSON.stringify({ project_id: ['p1'] }),
    });
    const downloaded = ofType(cap.events, 'segment.downloaded');
    expect(downloaded).toHaveLength(1);
    expect(downloaded[0]).toMatchObject({
      segmentId: ref.segmentId,
      outcome: 'ok',
      mediaType: 'rows',
      bytes: result.bytes.length,
      durationMs: 0,
    });
  });

  test('failed download emits segment.downloaded error with code', async () => {
    const t = eventsContext();
    await expectSyncError(
      handleSegmentDownload(t.ctx, {
        segmentId: 'sha256:missing',
        scopesHeader: '{}',
      }),
      'sync.forbidden',
    );
    const downloaded = ofType(t.events, 'segment.downloaded');
    expect(downloaded[0]).toMatchObject({
      outcome: 'error',
      errorCode: 'sync.forbidden',
    });
  });

  test('resolver failure emits scopes.resolve_failed for downloads', async () => {
    const cap = capture();
    const t = makeContext({
      events: cap.sink,
      limits: { inlineSegmentMaxBytes: 1 },
    });
    await seedTask(t, 'c1', 't1', 'p1');
    const message = await sync(t, [...pullFrames([{ project_id: 'p1' }])]);
    const ref = message.frames.find((f) => f.type === 'SEGMENT_REF');
    if (ref?.type !== 'SEGMENT_REF') throw new Error('expected SEGMENT_REF');
    t.scopes.error = true;
    await expectSyncError(
      handleSegmentDownload(t.ctx, {
        segmentId: ref.segmentId,
        scopesHeader: JSON.stringify({ project_id: ['p1'] }),
      }),
      'sync.forbidden',
    );
    const failed = ofType(cap.events, 'scopes.resolve_failed');
    expect(failed[0]?.phase).toBe('segment-download');
    await expect(
      handleSegmentDownload(
        {
          ...t.ctx,
          resolveScopes() {
            throw syncError('sync.invalid_request', 'resolver failed');
          },
        },
        {
          segmentId: ref.segmentId,
          scopesHeader: JSON.stringify({ project_id: ['p1'] }),
        },
      ),
    ).rejects.toMatchObject({ code: 'sync.forbidden', httpStatus: 403 });
  });
});

describe('realtime events', () => {
  async function realtimeSetup() {
    const cap = capture();
    const t = makeContext({ events: cap.sink });
    const hub = createRealtimeHub({
      schema: TEST_SCHEMA,
      storage: t.storage,
      segments: t.segments,
      resolveScopes: t.ctx.resolveScopes,
      clock: () => t.now.ms,
      events: cap.sink,
    });
    const ctx = { ...t.ctx, realtime: hub };
    await seedTask({ ...t, ctx }, 'c1', 't1', 'p1');
    await sync({ ...t, ctx }, [...pullFrames([{ project_id: 'p1' }])]);
    const sent: Array<string | Uint8Array> = [];
    const session = await hub.connect({
      partition: 'part-1',
      actorId: 'actor-1',
      clientId: 'client-1',
      send: (data) => {
        sent.push(data);
      },
    });
    return { ...t, ...cap, hub, ctx, session, sent };
  }

  test('session lifecycle emits opened, delta, wake, closed', async () => {
    const s = await realtimeSetup();
    const opened = ofType(s.events, 'realtime.opened');
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({
      partition: 'part-1',
      actorId: 'actor-1',
      clientId: 'client-1',
      sessionId: s.session.sessionId,
      registrations: 1,
      cursor: 1,
      latestSeq: 1,
    });

    // An applied push fans out through the hub → realtime.delta.
    await sync(
      { ...s, ctx: s.ctx },
      [pushCommit('c2', [upsert('tasks', 't2', taskRow('t2', 'p1'))])],
      { clientId: 'client-9' },
    );
    const delta = ofType(s.events, 'realtime.delta');
    expect(delta).toHaveLength(1);
    expect(delta[0]).toMatchObject({
      sessionId: s.session.sessionId,
      commitSeq: 2,
      changes: 1,
    });
    expect(delta[0]?.bytes).toBeGreaterThan(0);

    s.hub.wake('part-1', 'reset-required');
    const wake = ofType(s.events, 'realtime.wake');
    expect(wake).toHaveLength(1);
    expect(wake[0]?.reason).toBe('reset-required');

    s.session.close();
    s.session.close(); // double close: exactly one event
    const closed = ofType(s.events, 'realtime.closed');
    expect(closed).toHaveLength(1);
    expect(closed[0]?.durationMs).toBe(0);
  });

  test('realtime resolver failure emits scopes.resolve_failed', async () => {
    const cap = capture();
    const t = makeContext();
    t.scopes.error = true;
    const hub = createRealtimeHub({
      schema: TEST_SCHEMA,
      storage: t.storage,
      segments: t.segments,
      resolveScopes: t.ctx.resolveScopes,
      clock: () => t.now.ms,
      events: cap.sink,
    });
    await hub.connect({
      partition: 'part-1',
      actorId: 'actor-1',
      clientId: 'client-1',
      send: () => {},
    });
    const failed = ofType(cap.events, 'scopes.resolve_failed');
    expect(failed[0]?.phase).toBe('realtime');
  });
});

describe('prune events', () => {
  test('prune.completed reports horizon movement and removed counts', async () => {
    const cap = capture();
    const t = makeContext({ events: cap.sink });
    await seedTask(t, 'c1', 't1', 'p1');
    await seedTask(t, 'c2', 't2', 'p1');
    const last = await seedTask(t, 'c3', 't3', 'p1');
    await sync(t, [...pullFrames([{ project_id: 'p1' }])]);
    const horizon = await pruneCommitLog({
      storage: t.storage,
      partition: 'part-1',
      nowMs: t.now.ms,
      retention: { minRetainedCommits: 0 },
      events: cap.sink,
    });
    expect(horizon).toBe(last);
    const completed = ofType(cap.events, 'prune.completed');
    expect(completed).toHaveLength(1);
    expect(completed[0]).toEqual({
      type: 'prune.completed',
      atMs: t.now.ms,
      partition: 'part-1',
      previousHorizonSeq: 0,
      horizonSeq: last,
      advanced: true,
      removedCommits: 3,
    });

    // Second pass: nothing to do, still observable.
    await pruneCommitLog({
      storage: t.storage,
      partition: 'part-1',
      nowMs: t.now.ms,
      retention: { minRetainedCommits: 0 },
      events: cap.sink,
    });
    const second = ofType(cap.events, 'prune.completed')[1];
    expect(second).toMatchObject({ advanced: false, removedCommits: 0 });
  });
});

describe('discipline', () => {
  test('a throwing sink never affects request processing', async () => {
    const throwingSink: SyncularServerEvents = {
      emit() {
        throw new Error('sink exploded');
      },
    };
    const t = makeContext({ events: throwingSink });
    const message = await sync(t, [
      pushCommit('c1', [upsert('tasks', 't1', taskRow('t1', 'p1'))]),
      ...pullFrames([{ project_id: 'p1' }]),
    ]);
    expect(pushResults(message)[0]?.status).toBe('applied');
    expect(message.frames.some((f) => f.type === 'ERROR')).toBe(false);
    expect(message.frames.some((f) => f.type === 'SUB_END')).toBe(true);

    // Prune survives the same sink.
    await pruneCommitLog({
      storage: t.storage,
      partition: 'part-1',
      nowMs: t.now.ms,
      events: throwingSink,
    });
  });

  test('no sink configured: everything stays silent and green', async () => {
    const t = makeContext();
    expect(t.ctx.events).toBeUndefined();
    const message = await sync(t, [
      pushCommit('c1', [upsert('tasks', 't1', taskRow('t1', 'p1'))]),
      ...pullFrames([{ project_id: 'p1' }]),
    ]);
    expect(pushResults(message)[0]?.status).toBe('applied');
  });

  test('every emitted event is JSON-able and round-trips', async () => {
    const t = eventsContext();
    await seedTask(t, 'c1', 't1', 'p1');
    await sync(t, [...pullFrames([{ project_id: 'p1' }])]);
    t.scopes.error = true;
    await expect(
      sync(t, [...pullFrames([{ project_id: 'p1' }])]),
    ).rejects.toThrow('resolver failure');
    await pruneCommitLog({
      storage: t.storage,
      partition: 'part-1',
      nowMs: t.now.ms,
      events: t.sink,
    });
    expect(t.events.length).toBeGreaterThan(4);
    for (const event of t.events) {
      const roundTripped = JSON.parse(JSON.stringify(event)) as unknown;
      expect(roundTripped).toEqual(event);
    }
  });
});
