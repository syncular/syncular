/**
 * Bridge unit tests with an injected NativeModule + event-emitter double:
 * assert the `SyncClientLike` contract — method → command mapping, the query
 * fast path, exact change fanout, the `{$bytes:hex}`
 * convention, and lifecycle (pause/resume/close driving the native pump). Plus
 * a shape-parity test against the React `SyncClientLike` contract, so a drift in
 * `SyncClientLike` breaks this suite (the bridge is the fifth host of that one
 * interface, after direct / worker / follower / Tauri).
 *
 * No device, no RN runtime — the native module is injected, exactly the
 * hermetic pattern used by the RN JS bridge.
 */
import { describe, expect, test } from 'bun:test';
import {
  HeaderRefusal,
  INVALID_HOST_RESPONSE_CODE,
  installRealtimeSupervisor,
  realtimeSupervisorSnapshot,
  SECURITY_PREFLIGHT_REQUIRED_CODE,
} from '@syncular/client';
import { type SyncClientLike } from '@syncular/react';
import { hostBoolean } from '../../../packages/typegen/test/fixtures/basic/syncular.queries';
import {
  createNativeSyncClient,
  NativeSyncError,
  SYNCULAR_EVENT,
  SYNCULAR_HEADERS,
  type SyncularEvent,
  type SyncularEventEmitter,
  type SyncularNativeModule,
} from '../src/index';

/** A recording NativeModule + emitter double. Commands answer from a table. */
function makeNative(
  responder: (method: string, params: Record<string, unknown>) => unknown,
): {
  nativeModule: SyncularNativeModule;
  eventEmitter: SyncularEventEmitter;
  calls: Array<{ fn: string; arg: unknown }>;
  answers: unknown[];
  emit: (payload: string | SyncularEvent) => void;
  requestHeaders: (payload: string) => void;
  pump: { started: number; stopped: number; closed: number };
} {
  const calls: Array<{ fn: string; arg: unknown }> = [];
  const answers: unknown[] = [];
  const handlers = new Map<
    string,
    Set<(payload: string | SyncularEvent) => void>
  >();
  const pump = { started: 0, stopped: 0, closed: 0 };

  const nativeModule: SyncularNativeModule = {
    create: async (configJson, createJson) => {
      calls.push({ fn: 'create', arg: { configJson, createJson } });
      const params = JSON.parse(createJson) as Record<string, unknown>;
      return JSON.stringify(responder('create', params));
    },
    command: async (commandJson) => {
      const { method, params } = JSON.parse(commandJson) as {
        method: string;
        params: Record<string, unknown>;
      };
      calls.push({ fn: 'command', arg: { method, params } });
      return JSON.stringify(responder(method, params));
    },
    query: async (sql, paramsJson) => {
      calls.push({ fn: 'query', arg: { sql, params: JSON.parse(paramsJson) } });
      return JSON.stringify(responder('query', { sql }));
    },
    close: async () => {
      pump.closed += 1;
    },
    provideHeaders: (requestId, headersJson) => {
      answers.push({ requestId, headers: JSON.parse(headersJson) });
    },
    startEvents: () => {
      pump.started += 1;
    },
    stopEvents: () => {
      pump.stopped += 1;
    },
  };

  const eventEmitter: SyncularEventEmitter = {
    addListener: (event, handler) => {
      const topic = handlers.get(event) ?? new Set();
      handlers.set(event, topic);
      topic.add(handler);
      return { remove: () => topic.delete(handler) };
    },
  };

  const emit = (payload: string | SyncularEvent) => {
    for (const h of handlers.get(SYNCULAR_EVENT) ?? []) h(payload);
  };
  const requestHeaders = (payload: string) => {
    for (const h of handlers.get(SYNCULAR_HEADERS) ?? []) h(payload);
  };
  return {
    nativeModule,
    eventEmitter,
    calls,
    answers,
    emit,
    requestHeaders,
    pump,
  };
}

const OK = (result: unknown) => ({ result });
const PENDING_COMMIT = {
  seq: 1,
  clientCommitId: 'commit-1',
  createdAtMs: 1_700_000_000_000,
  operations: [{ table: 'todo', rowId: 't1', op: 'delete' as const }],
};

async function settle(): Promise<void> {
  for (let turn = 0; turn < 12; turn += 1) await Promise.resolve();
}

const DIAGNOSTICS = {
  version: 2,
  capturedAtMs: 10,
  host: {
    kind: 'direct',
    role: 'single',
    connectivity: 'online',
    realtime: 'connected',
  },
  securityLifecycle: 'active',
  schema: { currentVersion: 1, upgrading: false },
  replica: { localRevision: '7', syncNeeded: false, pendingOutbox: 0 },
  lease: { state: 'none' },
  units: {
    bootstrapping: 0,
    complete: 0,
    reset: 0,
    revoked: 0,
    failed: 0,
    reasonCodes: [],
  },
  activeUnits: 0,
  replicaCursor: -1,
  storage: { status: 'healthy' },
  queryFailures: [],
} as const;

/** A responder answering create + the accessor commands with fixtures. */
function defaultResponder(
  method: string,
  params: Record<string, unknown>,
): unknown {
  switch (method) {
    case 'query':
      if (String(params.sql).includes('SELECT id, done FROM tasks')) {
        return OK({ rows: [{ id: 't1', done: 0 }] });
      }
      return OK({
        rows: [{ id: 't1', title: 'hello', blob: { $bytes: 'deadbeef' } }],
      });
    case 'querySnapshot':
      return OK({
        revision: '7',
        rows: [
          { id: 't1', title: 'hello', count: { $bigint: '9007199254740993' } },
        ],
        coverage: { complete: true, pending: [], missing: [] },
      });
    case 'create':
      return OK({});
    case 'mutate':
    case 'patch':
      return OK({ clientCommitId: 'commit-1' });
    case 'purgeLocalData':
      return OK({
        alreadyApplied: false,
        purgedRows: 2,
        droppedCommits: 1,
      });
    case 'rebootstrapLocalData':
      return OK({
        alreadyApplied: false,
        retainedCommits: 3,
        resetSubscriptions: 4,
      });
    case 'previousVersionSnapshot':
      return OK({
        state: 'previousVersion',
        available: false,
        currentVersion: 1,
        reason: 'not-configured',
        rows: [],
        truncated: false,
      });
    case 'previousVersionAudit':
      return OK(undefined);
    case 'previousVersionDiscard':
      return OK({ present: false, discarded: false });
    case 'statusSnapshot':
      return OK({
        currentSchemaVersion: 1,
        outbox: 1,
        upgrading: false,
        syncNeeded: false,
      });
    case 'diagnosticsSnapshot':
      return OK(DIAGNOSTICS);
    case 'conflicts':
      return OK({ conflicts: [] });
    case 'rejections':
      return OK({ rejections: [] });
    case 'commitDelivery':
      return OK({
        status: 'known',
        clientCommitId: 'commit-1',
        outcome: {
          sequence: 1,
          clientCommitId: 'commit-1',
          status: 'applied',
          recordedAtMs: 1,
          results: [{ status: 'applied', opIndex: 0 }],
          resolution: 'active',
        },
      });
    case 'commitOutcomes':
      return OK({ outcomes: [] });
    case 'resolveCommitOutcome':
      return OK({
        outcome: {
          sequence: 1,
          clientCommitId: 'commit-1',
          status: 'applied',
          recordedAtMs: 1,
          results: [{ status: 'applied', opIndex: 0 }],
          resolution: 'dismissed',
          resolvedAtMs: 2,
        },
      });
    case 'pendingCommits':
      return OK({ commits: [PENDING_COMMIT] });
    case 'presence':
      return OK({ peers: [] });
    default:
      return OK({});
  }
}

async function build() {
  const { nativeModule, eventEmitter, calls, emit, pump } =
    makeNative(defaultResponder);
  const client = await createNativeSyncClient({
    clientId: 'c1',
    schema: { version: 1, tables: [] },
    nativeModule,
    eventEmitter,
  });
  return { client, calls, emit, pump };
}

describe('createNativeSyncClient', () => {
  test('issues create and starts the event pump on construction', async () => {
    const { calls, pump } = await build();
    const create = calls.find((c) => c.fn === 'create');
    expect(create).toBeDefined();
    const createParams = JSON.parse(
      (create?.arg as { createJson: string }).createJson,
    );
    expect(createParams.clientId).toBe('c1');
    expect(pump.started).toBe(1);
  });

  test('a second create on a live native module is refused until the first closes', async () => {
    const { nativeModule, eventEmitter, calls } = makeNative(defaultResponder);
    const config = {
      schema: { version: 1, tables: [] },
      nativeModule,
      eventEmitter,
    };
    const first = await createNativeSyncClient(config);
    await expect(createNativeSyncClient(config)).rejects.toMatchObject({
      code: 'client.native_client_exists',
    });
    expect(calls.filter((call) => call.fn === 'create')).toHaveLength(1);
    await first.close();
    const second = await createNativeSyncClient(config);
    expect(calls.filter((call) => call.fn === 'create')).toHaveLength(2);
    await second.close();
  });

  test('forwards previousVersionContext into the native create envelope', async () => {
    const { nativeModule, eventEmitter, calls } = makeNative(defaultResponder);
    await createNativeSyncClient({
      clientId: 'previous-version',
      schema: { version: 1, tables: [] },
      previousVersionContext: { enabled: true, maxRows: 100 },
      nativeModule,
      eventEmitter,
    });
    const create = calls.find((call) => call.fn === 'create');
    const createParams = JSON.parse(
      (create?.arg as { createJson: string }).createJson,
    );
    expect(createParams.previousVersionContext).toEqual({
      enabled: true,
      maxRows: 100,
    });
  });

  test('forwards localAuthorityPath into the transport config, not the create params', async () => {
    const { nativeModule, eventEmitter, calls } = makeNative(defaultResponder);
    await createNativeSyncClient({
      clientId: 'native-authority',
      schema: { version: 1, tables: [] },
      baseUrl: 'https://api.example.com',
      headers: () => ({}),
      dbPath: '/data/replica.db',
      localAuthorityPath: '/data/authority.db',
      nativeModule,
      eventEmitter,
    });
    const create = calls.find((call) => call.fn === 'create');
    const arg = create?.arg as { configJson: string; createJson: string };
    expect(JSON.parse(arg.configJson)).toMatchObject({
      baseUrl: 'https://api.example.com',
      localAuthorityPath: '/data/authority.db',
    });
    expect(JSON.parse(arg.createJson)).not.toHaveProperty('localAuthorityPath');
  });

  test('local authority calls map to commands and surface error code and details', async () => {
    const { nativeModule, eventEmitter, calls } = makeNative(
      (method, params) => {
        switch (method) {
          case 'localAuthorityState':
            return { result: { state: 'attaching' } };
          case 'attachLocalAuthority':
            return {
              error: {
                code: 'sync.attach_rejected',
                message: 'the server refused an upload commit',
                details: { reason: 'scope_denied' },
              },
            };
          case 'abandonLocalAuthorityAttach':
            return { result: {} };
          default:
            return defaultResponder(method, params);
        }
      },
    );
    const client = await createNativeSyncClient({
      schema: { version: 1, tables: [] },
      nativeModule,
      eventEmitter,
    });
    expect(await client.localAuthorityState()).toBe('attaching');
    let caught: unknown;
    try {
      await client.attachLocalAuthority();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(NativeSyncError);
    expect((caught as NativeSyncError).code).toBe('sync.attach_rejected');
    expect((caught as NativeSyncError).details).toEqual({
      reason: 'scope_denied',
    });
    await client.abandonLocalAuthorityAttach();
    const methods = calls
      .filter((call) => call.fn === 'command')
      .map((call) => (call.arg as { method: string }).method);
    expect(methods).toEqual([
      'localAuthorityState',
      'attachLocalAuthority',
      'abandonLocalAuthorityAttach',
    ]);
    await client.close();
  });

  test('localAuthorityState is null when the core has no local authority', async () => {
    const { nativeModule, eventEmitter } = makeNative((method, params) =>
      method === 'localAuthorityState'
        ? { result: { state: null } }
        : defaultResponder(method, params),
    );
    const client = await createNativeSyncClient({
      schema: { version: 1, tables: [] },
      nativeModule,
      eventEmitter,
    });
    expect(await client.localAuthorityState()).toBeNull();
    await client.close();
  });

  test('localAuthorityState stays callable during security preflight', async () => {
    const { nativeModule, eventEmitter } = makeNative((method, params) =>
      method === 'localAuthorityState'
        ? { result: { state: 'local' } }
        : defaultResponder(method, params),
    );
    const client = await createNativeSyncClient({
      schema: { version: 1, tables: [] },
      securityPreflight: true,
      nativeModule,
      eventEmitter,
    });
    expect(await client.localAuthorityState()).toBe('local');
    await client.close();
  });

  test('forwards the native transport policy into the transport config', async () => {
    const { nativeModule, eventEmitter, calls } = makeNative(defaultResponder);
    await createNativeSyncClient({
      clientId: 'native-policy',
      schema: { version: 1, tables: [] },
      baseUrl: 'https://api.example.com',
      headers: () => ({}),
      requestTimeoutMs: 1000,
      roundDeadlineMs: 2000,
      maxRequestBytes: 1024,
      maxResponseBytes: 2048,
      redirects: 'follow',
      realtimeHeartbeatMs: 5000,
      nativeModule,
      eventEmitter,
    });
    const create = calls.find((call) => call.fn === 'create');
    const config = JSON.parse(
      (create?.arg as { configJson: string }).configJson,
    );
    expect(config).toMatchObject({
      baseUrl: 'https://api.example.com',
      requestTimeoutMs: 1000,
      roundDeadlineMs: 2000,
      maxRequestBytes: 1024,
      maxResponseBytes: 2048,
      redirects: 'follow',
      realtimeHeartbeatMs: 5000,
    });
  });

  test('answers a realtime-wake event with drainRealtime, in preflight too', async () => {
    const { nativeModule, eventEmitter, calls, emit } =
      makeNative(defaultResponder);
    const client = await createNativeSyncClient({
      schema: { version: 1, tables: [] },
      securityPreflight: true,
      nativeModule,
      eventEmitter,
    });
    const drains = () =>
      calls.filter(
        (call) =>
          call.fn === 'command' &&
          (call.arg as { method?: string }).method === 'drainRealtime',
      );
    expect(drains()).toHaveLength(0);
    emit({ type: 'realtime-wake' });
    await settle();
    expect(drains()).toHaveLength(1);
    await client.close();
    emit({ type: 'realtime-wake' });
    await settle();
    expect(drains()).toHaveLength(1);
  });

  test('preflight blocks protected work and installs the portable keyring on activation', async () => {
    const { nativeModule, eventEmitter, calls, emit } =
      makeNative(defaultResponder);
    const client = await createNativeSyncClient({
      schema: { version: 1, tables: [] },
      securityPreflight: true,
      nativeModule,
      eventEmitter,
    });
    const create = calls.find((call) => call.fn === 'create');
    const createParams = JSON.parse(
      (create?.arg as { createJson: string }).createJson,
    );
    expect(createParams.securityPreflight).toBe(true);
    expect(await client.securityLifecycle()).toBe('preflight');
    await expect(client.query('SELECT 1')).rejects.toMatchObject({
      code: SECURITY_PREFLIGHT_REQUIRED_CODE,
    });
    emit({ type: 'sync-intent', intent: { kind: 'interactive' } });
    for (let turn = 0; turn < 3; turn += 1) await Promise.resolve();
    expect(
      calls.some(
        (call) =>
          call.fn === 'command' &&
          (call.arg as { method?: string }).method === 'syncUntilIdle',
      ),
    ).toBe(false);

    await client.purgeLocalData({
      purgeId: 'directive-1',
      targets: [{ table: 'todo', selectors: { list_id: ['list-1'] } }],
    });
    await expect(
      client.rebootstrapLocalData({ rebootstrapId: 'blocked-repair' }),
    ).rejects.toMatchObject({ code: SECURITY_PREFLIGHT_REQUIRED_CODE });
    await expect(
      client.previousVersionSnapshot({ table: 'todo' }),
    ).rejects.toMatchObject({ code: SECURITY_PREFLIGHT_REQUIRED_CODE });
    await expect(client.previousVersionAudit()).rejects.toMatchObject({
      code: SECURITY_PREFLIGHT_REQUIRED_CODE,
    });
    // Authorized cleanup stays possible while quiesced: the RFC 0006 key-loss
    // hook runs the discard inside the preflight window, before activation, so
    // gating it here would turn the physical removal into a skip.
    expect(await client.previousVersionDiscard()).toEqual({
      present: false,
      discarded: false,
    });
    expect(await client.securityLifecycle()).toBe('preflight');
    await client.activateSecurity({
      encryption: {
        keys: { 'practice-v2': new Uint8Array(32).fill(0x3c) },
        keyIdColumns: { patients: 'encryption_key_id' },
      },
    });
    expect(await client.securityLifecycle()).toBe('active');
    const activation = calls.find(
      (call) =>
        call.fn === 'command' &&
        (call.arg as { method?: string }).method === 'activateSecurity',
    );
    expect(
      (
        activation?.arg as {
          params: { encryption: { keys: Record<string, unknown> } };
        }
      ).params.encryption.keys['practice-v2'],
    ).toEqual({ $bytes: '3c'.repeat(32) });
    expect(activation?.arg).not.toHaveProperty('params.headers');
    expect(await client.query('SELECT 1')).toBeInstanceOf(Array);
    await client.addEncryptionKeys({
      'practice-v3': new Uint8Array(32).fill(0x4d),
    });
    const addition = calls.find(
      (call) =>
        call.fn === 'command' &&
        (call.arg as { method?: string }).method === 'addEncryptionKeys',
    );
    expect(addition?.arg).toEqual({
      method: 'addEncryptionKeys',
      params: { keys: { 'practice-v3': { $bytes: '4d'.repeat(32) } } },
    });
    await client.close();
  });

  test('a client with baseUrl requires a headers source', async () => {
    const { nativeModule, eventEmitter, calls } = makeNative(defaultResponder);
    await expect(
      createNativeSyncClient({
        schema: { version: 1, tables: [] },
        baseUrl: 'https://api.example.com',
        nativeModule,
        eventEmitter,
      }),
    ).rejects.toMatchObject({ code: 'client.headers_required' });
    expect(calls).toHaveLength(0);
  });

  test('a header request is answered from the source, ordinary and after a refusal', async () => {
    const { nativeModule, eventEmitter, calls, answers, requestHeaders } =
      makeNative(defaultResponder);
    const asked: unknown[] = [];
    const contexts: unknown[] = [];
    const client = await createNativeSyncClient({
      schema: { version: 1, tables: [] },
      baseUrl: 'https://api.example.com',
      headers: async (rejected, context) => {
        asked.push(rejected);
        contexts.push(context);
        return {
          authorization:
            rejected === undefined ? 'Bearer first' : 'Bearer renewed',
        };
      },
      nativeModule,
      eventEmitter,
    });
    expect(
      JSON.parse(
        (
          calls.find((call) => call.fn === 'create')?.arg as {
            configJson: string;
          }
        ).configJson,
      ),
    ).not.toHaveProperty('headers');
    requestHeaders(
      JSON.stringify({
        requestId: 1,
        rejected: null,
        clientId: 'c1',
        round: 7,
        target: 'sync',
      }),
    );
    await settle();
    requestHeaders(
      JSON.stringify({
        requestId: 2,
        rejected: { authorization: 'Bearer first' },
        clientId: 'c1',
        round: null,
        target: 'realtime',
      }),
    );
    await settle();
    expect(asked).toEqual([undefined, { authorization: 'Bearer first' }]);
    expect(contexts).toEqual([
      { clientId: 'c1', round: 7, target: 'sync' },
      { clientId: 'c1', round: null, target: 'realtime' },
    ]);
    expect(answers).toEqual([
      { requestId: 1, headers: { authorization: 'Bearer first' } },
      { requestId: 2, headers: { authorization: 'Bearer renewed' } },
    ]);
    await client.close();
  });

  test('a throwing or rejecting source answers with the optional refusal cause', async () => {
    const { nativeModule, eventEmitter, answers, requestHeaders } =
      makeNative(defaultResponder);
    let calls = 0;
    const client = await createNativeSyncClient({
      schema: { version: 1, tables: [] },
      baseUrl: 'https://api.example.com',
      headers: () => {
        calls += 1;
        if (calls === 1) throw new Error('signed out');
        if (calls === 2) return Promise.reject(new Error('refresh failed'));
        throw new HeaderRefusal('auth.context_closed');
      },
      nativeModule,
      eventEmitter,
    });
    requestHeaders(JSON.stringify({ requestId: 3, rejected: null }));
    requestHeaders(JSON.stringify({ requestId: 4, rejected: null }));
    await settle();
    requestHeaders(JSON.stringify({ requestId: 5, rejected: null }));
    await settle();
    expect(answers).toEqual([
      { requestId: 3, headers: null },
      { requestId: 4, headers: null },
      { requestId: 5, headers: { refused: { cause: 'auth.context_closed' } } },
    ]);
    await client.close();
  });

  test('events keep flowing while a header source is pending', async () => {
    const { nativeModule, eventEmitter, answers, emit, requestHeaders } =
      makeNative(defaultResponder);
    let release: (headers: Record<string, string>) => void = () => {};
    const client = await createNativeSyncClient({
      schema: { version: 1, tables: [] },
      baseUrl: 'https://api.example.com',
      headers: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
      nativeModule,
      eventEmitter,
    });
    const presence: string[] = [];
    client.onPresence((key) => presence.push(key));
    requestHeaders(JSON.stringify({ requestId: 5, rejected: null }));
    emit({ type: 'presence', scopeKey: 'room:1' });
    await settle();
    expect(presence).toEqual(['room:1']);
    expect(answers).toEqual([]);
    release({ authorization: 'Bearer late' });
    await settle();
    expect(answers).toEqual([
      { requestId: 5, headers: { authorization: 'Bearer late' } },
    ]);
    await client.close();
  });

  test('a native preflight refusal of a plain re-create surfaces through create', async () => {
    // The shared Rust command router refuses a create WITHOUT
    // securityPreflight while a preflight is pending; the bridge must
    // surface that refusal as a construction failure and a preflighted
    // re-create must stay gated.
    const { nativeModule, eventEmitter } = makeNative((method, params) => {
      if (method === 'create' && params.securityPreflight !== true) {
        return {
          error: {
            code: SECURITY_PREFLIGHT_REQUIRED_CODE,
            message:
              'the local replica is in security preflight; a replacement create must itself request securityPreflight, and protected data opens only after activateSecurity',
          },
        };
      }
      return defaultResponder(method, params);
    });
    await expect(
      createNativeSyncClient({
        schema: { version: 1, tables: [] },
        nativeModule,
        eventEmitter,
      }),
    ).rejects.toMatchObject({ code: SECURITY_PREFLIGHT_REQUIRED_CODE });
    const gated = await createNativeSyncClient({
      schema: { version: 1, tables: [] },
      securityPreflight: true,
      nativeModule,
      eventEmitter,
    });
    expect(await gated.securityLifecycle()).toBe('preflight');
    await expect(gated.query('SELECT 1')).rejects.toMatchObject({
      code: SECURITY_PREFLIGHT_REQUIRED_CODE,
    });
    await gated.close();
  });

  test('query uses the query fast path and decodes bytes', async () => {
    const { client, calls } = await build();
    const rows = await client.query('SELECT * FROM todo WHERE id = ?', ['t1']);
    const q = calls.find((c) => c.fn === 'query');
    expect(q).toBeDefined();
    expect((q?.arg as { sql: string }).sql).toBe(
      'SELECT * FROM todo WHERE id = ?',
    );
    expect((q?.arg as { params: unknown[] }).params).toEqual(['t1']);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.blob).toBeInstanceOf(Uint8Array);
    expect(Array.from(rows[0]?.blob as Uint8Array)).toEqual([
      0xde, 0xad, 0xbe, 0xef,
    ]);
    expect(rows[0]?.title).toBe('hello');
  });

  test('generated query decodes SQLite booleans on the native surface', async () => {
    const { client } = await build();
    expect(await hostBoolean(client, { projectId: 'p1' })).toEqual([
      { id: 't1', done: false },
    ]);
  });

  test('query encodes Uint8Array params as {$bytes:hex}', async () => {
    const { client, calls } = await build();
    await client.query('SELECT ?', [new Uint8Array([1, 255])]);
    const q = calls.findLast((c) => c.fn === 'query');
    expect((q?.arg as { params: unknown[] }).params[0]).toEqual({
      $bytes: '01ff',
    });
  });

  test('querySnapshot is one atomic command and decodes bigint rows', async () => {
    const { client, calls } = await build();
    const snapshot = await client.querySnapshot({
      sql: 'SELECT id, count FROM todo',
    });
    const command = calls.find(
      (call) =>
        call.fn === 'command' &&
        (call.arg as { method: string }).method === 'querySnapshot',
    );
    expect(command).toBeDefined();
    expect(snapshot.revision).toBe(7n);
    expect(snapshot.coverage.complete).toBe(true);
    expect(snapshot.rows[0]?.count).toBe(9007199254740993n);
  });

  test('snapshotRead preserves the atomic request, native values and structured failures', async () => {
    let fail = false;
    const outcome = {
      sequence: 1,
      clientCommitId: 'c1',
      status: 'conflict',
      recordedAtMs: 1,
      resolution: 'active',
      results: [
        {
          status: 'conflict',
          conflict: {
            clientCommitId: 'c1',
            opIndex: 0,
            table: 'todo',
            rowId: 't1',
            code: 'sync.conflict',
            message: 'conflict',
            serverVersion: 2,
            conflictColumns: ['blob'],
            serverRow: { blob: { $bytes: 'aabb' } },
          },
        },
      ],
    };
    const { nativeModule, eventEmitter, calls } = makeNative(
      (method, params) => {
        if (method === 'snapshotRead') {
          if (fail)
            return {
              error: {
                code: 'client.storage_busy',
                message: 'local SQLite storage is busy',
                retryable: true,
                details: { sqliteCode: 5, sqliteMessage: 'database is locked' },
              },
            };
          return OK({
            revision: '9007199254740993',
            queries: [
              [{ blob: { $bytes: '0102' } }],
              [{ n: { $bigint: '9007199254740993' } }],
            ],
            coverage: { complete: true, pending: [], missing: [] },
            units: [{ state: 'unknown', id: 'unit-1' }],
            deliveries: [{ status: 'known', clientCommitId: 'c1', outcome }],
          });
        }
        if (method === 'commitDelivery')
          return OK({ status: 'known', clientCommitId: 'c1', outcome });
        if (method === 'resolveCommitOutcome') return OK({ outcome });
        if (method === 'commitOutcomes') return OK({ outcomes: [outcome] });
        return defaultResponder(method, params);
      },
    );
    const client = await createNativeSyncClient({
      schema: {},
      nativeModule,
      eventEmitter,
    });
    const request = {
      statements: [
        { sql: 'SELECT ?', params: [new Uint8Array([1, 2])] },
        { sql: 'SELECT n FROM todo' },
      ],
      units: ['unit-1'],
      commitIds: ['c1'],
      owner: { id: 'queries:todo', tables: ['todo'] },
    };
    const result = await client.snapshotRead(request);
    expect(result.revision).toBe(9007199254740993n);
    expect(result.queries).toEqual([
      [{ blob: new Uint8Array([1, 2]) }],
      [{ n: 9007199254740993n }],
    ]);
    expect(result.units).toEqual([{ state: 'unknown', id: 'unit-1' }]);
    expect(
      calls.filter((call) => call.fn === 'command').map((call) => call.arg),
    ).toContainEqual({
      method: 'snapshotRead',
      params: {
        ...request,
        statements: [
          { sql: 'SELECT ?', params: [{ $bytes: '0102' }] },
          { sql: 'SELECT n FROM todo', params: [] },
        ],
        coverage: [],
      },
    });
    const delivery = result.deliveries[0];
    expect(delivery?.status).toBe('known');
    if (delivery?.status !== 'known') throw new Error('missing known delivery');
    const decoded = delivery.outcome;
    expect(decoded.results[0]).toMatchObject({
      status: 'conflict',
      conflict: { serverRow: { blob: new Uint8Array([170, 187]) } },
    });
    expect(await client.commitDelivery('c1')).toEqual({
      status: 'known',
      clientCommitId: 'c1',
      outcome: decoded,
    });
    expect(await client.commitOutcomes()).toEqual([decoded]);
    expect(
      await client.resolveCommitOutcome({
        clientCommitId: 'c1',
        resolution: 'dismissed',
      }),
    ).toEqual(decoded);
    fail = true;
    await expect(client.snapshotRead(request)).rejects.toMatchObject({
      code: 'client.storage_busy',
      retryable: true,
      details: { sqliteCode: 5, sqliteMessage: 'database is locked' },
    });
    await client.beginSecurityPreflight();
    await expect(client.snapshotRead(request)).rejects.toMatchObject({
      code: SECURITY_PREFLIGHT_REQUIRED_CODE,
    });
    await client.close();
  });

  test('base proof sends only outcome identity and decodes native rows', async () => {
    const { nativeModule, eventEmitter, calls } = makeNative(
      (method, params) => {
        if (method === 'proveCurrentBase')
          return OK({
            proven: true,
            rows: [
              {
                table: 'todo',
                rowId: 't1',
                localRow: null,
                serverRow: { blob: { $bytes: '0102' } },
                serverVersion: 2,
              },
            ],
          });
        return defaultResponder(method, params);
      },
    );
    const client = await createNativeSyncClient({
      schema: {},
      nativeModule,
      eventEmitter,
    });
    const outcome = {
      clientCommitId: 'c1',
      sequence: 3,
      privateData: 'not sent',
    };
    const like: SyncClientLike = client;
    await expect(
      client.proveCurrentBase(outcome, Number.NaN),
    ).rejects.toMatchObject({ code: 'sync.invalid_request' });
    expect(await like.proveCurrentBase(outcome, 2)).toEqual({
      proven: true,
      rows: [
        {
          table: 'todo',
          rowId: 't1',
          localRow: null,
          serverRow: { blob: new Uint8Array([1, 2]) },
          serverVersion: 2,
        },
      ],
    });
    expect(
      calls.filter((call) => call.fn === 'command').map((call) => call.arg),
    ).toContainEqual({
      method: 'proveCurrentBase',
      params: { outcome: { clientCommitId: 'c1', sequence: 3 }, maxRounds: 2 },
    });
    await client.close();
  });

  test('mutate returns the clientCommitId', async () => {
    const { client } = await build();
    const id = await client.mutate([
      { op: 'upsert', table: 'todo', values: { id: 't1', title: 'x' } },
    ]);
    expect(id).toBe('commit-1');
  });

  test('patch forwards a partial update without a full-row spread', async () => {
    const { client, calls } = await build();
    expect(await client.patch('todo', 't1', { done: true })).toBe('commit-1');
    const command = calls.findLast(
      (call) =>
        call.fn === 'command' &&
        (call.arg as { method: string }).method === 'patch',
    );
    expect(command?.arg).toMatchObject({
      method: 'patch',
      params: { table: 'todo', rowId: 't1', partial: { done: true } },
    });
  });

  test('purgeLocalData forwards the exact bounded plan', async () => {
    const { client, calls } = await build();
    const input = {
      purgeId: 'purge-001',
      targets: [
        {
          table: 'patient_notes',
          selectors: { encryption_key_id: ['key-revoked'] },
        },
      ],
    } as const;
    expect(await client.purgeLocalData(input)).toEqual({
      alreadyApplied: false,
      purgedRows: 2,
      droppedCommits: 1,
    });
    const command = calls.findLast(
      (call) =>
        call.fn === 'command' &&
        (call.arg as { method: string }).method === 'purgeLocalData',
    );
    expect(command?.arg).toEqual({
      method: 'purgeLocalData',
      params: { input },
    });
  });

  test('rebootstrapLocalData forwards the exact idempotency key', async () => {
    const { client, calls } = await build();
    const input = { rebootstrapId: 'support-case-001' } as const;
    expect(await client.rebootstrapLocalData(input)).toEqual({
      alreadyApplied: false,
      retainedCommits: 3,
      resetSubscriptions: 4,
    });
    const command = calls.findLast(
      (call) =>
        call.fn === 'command' &&
        (call.arg as { method: string }).method === 'rebootstrapLocalData',
    );
    expect(command?.arg).toEqual({
      method: 'rebootstrapLocalData',
      params: { input },
    });
  });

  test('returns the original native receipt counts after a client recreation', async () => {
    let applied = false;
    const { nativeModule, eventEmitter } = makeNative((method, params) => {
      if (method === 'rebootstrapLocalData') {
        const alreadyApplied = applied;
        applied = true;
        return OK({
          alreadyApplied,
          retainedCommits: 3,
          resetSubscriptions: 4,
        });
      }
      return defaultResponder(method, params);
    });
    const first = await createNativeSyncClient({
      clientId: 'receipt-replay',
      schema: { version: 1, tables: [] },
      nativeModule,
      eventEmitter,
    });
    expect(
      await first.rebootstrapLocalData({ rebootstrapId: 'repair-replay' }),
    ).toEqual({
      alreadyApplied: false,
      retainedCommits: 3,
      resetSubscriptions: 4,
    });
    await first.close();

    const reopened = await createNativeSyncClient({
      clientId: 'receipt-replay',
      schema: { version: 1, tables: [] },
      nativeModule,
      eventEmitter,
    });
    expect(
      await reopened.rebootstrapLocalData({ rebootstrapId: 'repair-replay' }),
    ).toEqual({
      alreadyApplied: true,
      retainedCommits: 3,
      resetSubscriptions: 4,
    });
    await reopened.close();
  });

  test.each([
    {},
    {
      alreadyApplied: false,
      retainedCommits: 1,
      resetSubscriptions: 1,
      extra: 1,
    },
    { alreadyApplied: false, retainedCommits: -1, resetSubscriptions: 1 },
    { alreadyApplied: false, retainedCommits: 1.5, resetSubscriptions: 1 },
    {
      alreadyApplied: false,
      retainedCommits: Number.NaN,
      resetSubscriptions: 1,
    },
    { alreadyApplied: false, retainedCommits: '1', resetSubscriptions: 1 },
    {
      alreadyApplied: false,
      retainedCommits: Number.MAX_SAFE_INTEGER + 1,
      resetSubscriptions: 1,
    },
  ])('rejects a malformed rebootstrap bridge reply %#', async (value) => {
    const { nativeModule, eventEmitter } = makeNative((method, params) => {
      if (method === 'rebootstrapLocalData') return OK(value);
      return defaultResponder(method, params);
    });
    const client = await createNativeSyncClient({
      clientId: 'invalid-rebootstrap-result',
      schema: { version: 1, tables: [] },
      nativeModule,
      eventEmitter,
    });
    await expect(
      client.rebootstrapLocalData({ rebootstrapId: 'support-case-001' }),
    ).rejects.toMatchObject({ code: INVALID_HOST_RESPONSE_CODE });
  });

  test('blob commands encode bytes and decode the fetched envelope', async () => {
    const { nativeModule, eventEmitter, calls } = makeNative(
      (method, params) => {
        if (method === 'uploadBlob')
          return OK({ ref: '{"blobId":"sha256:ab"}' });
        if (method === 'fetchBlob') {
          return OK({
            blob: {
              blobId: 'sha256:ab',
              byteLength: 3,
              bytes: { $bytes: '0102ff' },
              mediaType: 'image/png',
            },
          });
        }
        return defaultResponder(method, params);
      },
    );
    const client = await createNativeSyncClient({
      clientId: 'blob-bridge',
      schema: { version: 1, tables: [] },
      nativeModule,
      eventEmitter,
    });
    const command = (name: string) =>
      calls.findLast(
        (call) =>
          call.fn === 'command' &&
          (call.arg as { method: string }).method === name,
      )?.arg;
    await expect(
      client.uploadBlob(new Uint8Array([1, 2]), {
        mediaType: 'image/png',
        name: 'photo.png',
      }),
    ).resolves.toBe('{"blobId":"sha256:ab"}');
    expect(command('uploadBlob')).toEqual({
      method: 'uploadBlob',
      params: {
        bytes: { $bytes: '0102' },
        mediaType: 'image/png',
        name: 'photo.png',
      },
    });
    await expect(client.fetchBlob('{"blobId":"sha256:ab"}')).resolves.toEqual({
      blobId: 'sha256:ab',
      byteLength: 3,
      bytes: new Uint8Array([1, 2, 0xff]),
      mediaType: 'image/png',
    });
    expect(command('fetchBlob')).toEqual({
      method: 'fetchBlob',
      params: { blob: '{"blobId":"sha256:ab"}' },
    });
  });

  test('previous-version commands forward their exact envelopes and decode replies', async () => {
    const { client, calls } = await build();
    expect(await client.previousVersionSnapshot({ table: 'todo' })).toEqual({
      state: 'previousVersion',
      available: false,
      currentVersion: 1,
      reason: 'not-configured',
      rows: [],
      truncated: false,
    });
    const command = calls.findLast(
      (call) =>
        call.fn === 'command' &&
        (call.arg as { method: string }).method === 'previousVersionSnapshot',
    );
    expect(command?.arg).toEqual({
      method: 'previousVersionSnapshot',
      params: { spec: { table: 'todo' } },
    });
    expect(await client.previousVersionAudit()).toBeUndefined();
    expect(await client.previousVersionDiscard()).toEqual({
      present: false,
      discarded: false,
    });
  });

  test.each([
    {
      state: 'previousVersion',
      available: true,
      currentVersion: 1,
      rows: [],
      truncated: false,
    },
    {
      state: 'previousVersion',
      available: false,
      currentVersion: 1,
      reason: 'purged',
      rows: [],
      truncated: false,
    },
    {
      state: 'previousVersion',
      available: 'true',
      currentVersion: 1,
      reason: 'not-configured',
      rows: [],
      truncated: false,
    },
  ])(
    'rejects a forged previousVersionSnapshot bridge reply %#',
    async (value) => {
      const { nativeModule, eventEmitter } = makeNative((method, params) => {
        if (method === 'previousVersionSnapshot') return OK(value);
        return defaultResponder(method, params);
      });
      const client = await createNativeSyncClient({
        clientId: 'invalid-previous-version-snapshot',
        schema: { version: 1, tables: [] },
        nativeModule,
        eventEmitter,
      });
      await expect(
        client.previousVersionSnapshot({ table: 'todo' }),
      ).rejects.toMatchObject({ code: INVALID_HOST_RESPONSE_CODE });
    },
  );

  test.each([
    { v: 1, atMs: 0, fromVersion: 1, toVersion: 2 },
    {
      v: 1,
      atMs: 0,
      fromVersion: 1,
      toVersion: 2,
      pending: 0,
      encodable: 0,
      truncated: false,
      incompatible: [{ commitId: 'c1', table: 'todo', reason: 'gone' }],
    },
  ])('rejects a forged previousVersionAudit bridge reply %#', async (value) => {
    const { nativeModule, eventEmitter } = makeNative((method, params) => {
      if (method === 'previousVersionAudit') return OK(value);
      return defaultResponder(method, params);
    });
    const client = await createNativeSyncClient({
      clientId: 'invalid-previous-version-audit',
      schema: { version: 1, tables: [] },
      nativeModule,
      eventEmitter,
    });
    await expect(client.previousVersionAudit()).rejects.toMatchObject({
      code: INVALID_HOST_RESPONSE_CODE,
    });
  });

  test('previousVersionSnapshot decodes native cell envelopes in rows', async () => {
    const { nativeModule, eventEmitter } = makeNative((method, params) => {
      if (method === 'previousVersionSnapshot') {
        return OK({
          state: 'previousVersion',
          available: true,
          previousVersion: 1,
          currentVersion: 2,
          rows: [
            {
              id: 'r1',
              blob: { $bytes: '0102' },
              n: { $bigint: '9007199254740993' },
            },
          ],
          truncated: false,
        });
      }
      return defaultResponder(method, params);
    });
    const client = await createNativeSyncClient({
      clientId: 'previous-version-envelopes',
      schema: { version: 1, tables: [] },
      nativeModule,
      eventEmitter,
    });
    expect(await client.previousVersionSnapshot({ table: 'todo' })).toEqual({
      state: 'previousVersion',
      available: true,
      previousVersion: 1,
      currentVersion: 2,
      rows: [{ id: 'r1', blob: new Uint8Array([1, 2]), n: 9007199254740993n }],
      truncated: false,
    });
  });

  test.each([
    { present: true },
    { present: true, discarded: 'yes' },
    { present: false, discarded: false, extra: 1 },
  ])(
    'rejects a forged previousVersionDiscard bridge reply %#',
    async (value) => {
      const { nativeModule, eventEmitter } = makeNative((method, params) => {
        if (method === 'previousVersionDiscard') return OK(value);
        return defaultResponder(method, params);
      });
      const client = await createNativeSyncClient({
        clientId: 'invalid-previous-version-discard',
        schema: { version: 1, tables: [] },
        nativeModule,
        eventEmitter,
      });
      await expect(client.previousVersionDiscard()).rejects.toMatchObject({
        code: INVALID_HOST_RESPONSE_CODE,
      });
    },
  );

  test('accessor methods unwrap their command replies', async () => {
    const { client } = await build();
    expect((await client.statusSnapshot()).syncNeeded).toBe(false);
    expect((await client.statusSnapshot()).upgrading).toBe(false);
    expect(await client.conflicts()).toEqual([]);
    expect(await client.pendingCommits()).toEqual([PENDING_COMMIT]);
    expect((await client.statusSnapshot()).schemaFloor).toBeUndefined();
  });

  test('an {error} reply throws a NativeSyncError with the code', async () => {
    const { nativeModule, eventEmitter } = makeNative((method) => {
      if (method === 'create') return OK({});
      return { error: { code: 'client.failed', message: 'boom' } };
    });
    const client = await createNativeSyncClient({
      clientId: 'c1',
      schema: {},
      nativeModule,
      eventEmitter,
    });
    await expect(client.conflicts()).rejects.toMatchObject({
      code: 'client.failed',
      message: 'boom',
    });
  });

  test('exact change batches fan out and derive legacy invalidations', async () => {
    const { client, emit } = await build();
    const changes: bigint[] = [];
    const seen: Array<{ tables: string[]; scopeKeys: string[] }> = [];
    const applied: unknown[] = [];
    client.onChange((batch) => changes.push(batch.revision));
    client.onChange((batch) => applied.push(batch.appliedCommits));
    client.onInvalidate((event) => {
      seen.push({ tables: [...event.tables], scopeKeys: [...event.scopeKeys] });
    });
    emit({
      type: 'change',
      batch: {
        revision: '8',
        tables: [{ table: 'todo', scopeKeys: ['project:1'] }],
        windows: [],
        conflictsChanged: false,
        rejectionsChanged: false,
        appliedCommits: [
          {
            table: 'todo',
            commitSeq: 17,
            source: 'delta',
          },
        ],
      },
    });
    expect(changes).toEqual([8n]);
    expect(applied).toEqual([
      [
        {
          table: 'todo',
          commitSeq: 17,
          source: 'delta',
        },
      ],
    ]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.tables).toEqual(['todo']);
    expect(seen[0]?.scopeKeys).toEqual(['project:1']);
  });

  test('presence events fan out to onPresence listeners with the publish rejection code', async () => {
    const { client, emit } = await build();
    const heard: Array<[string, string | undefined]> = [];
    client.onPresence((key, error) => heard.push([key, error]));
    emit({ type: 'presence', scopeKey: 'room:42' });
    emit({
      type: 'presence',
      scopeKey: 'room:42',
      error: 'presence.too_large',
    });
    expect(heard).toEqual([
      ['room:42', undefined],
      ['room:42', 'presence.too_large'],
    ]);
  });

  test('scopes-changed events reach onScopesChanged listeners and issue no command', async () => {
    const { client, calls, emit } = await build();
    let heard = 0;
    const unsubscribe = client.onScopesChanged(() => {
      heard += 1;
    });
    const before = calls.length;
    emit({ type: 'scopes-changed' });
    emit({ type: 'scopes-changed' });
    unsubscribe();
    emit({ type: 'scopes-changed' });
    expect(heard).toBe(2);
    expect(calls.length).toBe(before);
  });

  test('native modules deliver events as JSON strings', async () => {
    const { client, emit } = await build();
    const scopeKeys: string[] = [];
    client.onPresence((key) => scopeKeys.push(key));
    emit(JSON.stringify({ type: 'presence', scopeKey: 'room:7' }));
    expect(scopeKeys).toEqual(['room:7']);
  });

  test('diagnostics commands and events preserve evidence and mark the React Native host', async () => {
    const { client, calls, emit } = await build();
    const requested = await client.diagnosticsSnapshot();
    expect(requested.host).toMatchObject({
      kind: 'react-native',
      role: 'single',
    });
    expect(
      (
        calls.findLast(
          (call) =>
            call.fn === 'command' &&
            (call.arg as { method?: string }).method === 'diagnosticsSnapshot',
        )?.arg as { params: unknown }
      ).params,
    ).toEqual({});

    const seen: string[] = [];
    client.onDiagnostics((snapshot) => seen.push(snapshot.host.kind));
    emit({ type: 'diagnostics', snapshot: DIAGNOSTICS });
    expect(seen).toEqual(['react-native']);
  });

  test('progress and diagnostics carry native transport evidence through failure and recovery', async () => {
    const { client, emit } = await build();
    const progress: Array<{ causeKind?: string; httpStatus?: number }> = [];
    const rounds: Array<
      { status: string; causeKind?: string; httpStatus?: number } | undefined
    > = [];
    client.onProgress((value) => progress.push(value));
    client.onDiagnostics((value) => rounds.push(value.lastRound));
    for (const evidence of [
      { causeKind: 'connect' },
      { causeKind: 'status', httpStatus: 500 },
      { causeKind: 'status', httpStatus: 401 },
      { causeKind: 'timeout' },
      { causeKind: 'unknown' },
    ] as const) {
      emit({
        type: 'progress',
        progress: {
          epoch: 'e1',
          attempt: 1,
          state: 'failed',
          phase: 'request',
          bytesReceived: 0,
          rowsProcessed: 0,
          errorCode: 'transport.failed',
          ...evidence,
        },
      });
      emit({
        type: 'diagnostics',
        snapshot: {
          ...DIAGNOSTICS,
          lastRound: {
            status: 'failed',
            epoch: 'e1',
            attempt: 1,
            startedAtMs: 1,
            completedAtMs: 2,
            durationMs: 1,
            errorCode: 'transport.failed',
            ...evidence,
          },
        },
      });
      expect(progress.at(-1)).toMatchObject({
        epoch: 'e1',
        attempt: 1,
        ...evidence,
      });
      expect(rounds.at(-1)).toMatchObject({
        epoch: 'e1',
        attempt: 1,
        ...evidence,
      });
    }
    emit({
      type: 'progress',
      progress: {
        attempt: 2,
        state: 'complete',
        phase: 'request',
        bytesReceived: 0,
        rowsProcessed: 0,
      },
    });
    emit({
      type: 'diagnostics',
      snapshot: {
        ...DIAGNOSTICS,
        lastRound: {
          status: 'succeeded',
          startedAtMs: 2,
          completedAtMs: 3,
          durationMs: 1,
          counters: {},
        },
      },
    });
    expect(progress.at(-1)).not.toHaveProperty('causeKind');
    expect(rounds.at(-1)).not.toHaveProperty('causeKind');
    await client.close();
  });

  test('shared realtime supervisor reconnects through the React Native bridge', async () => {
    const { client: rawClient, calls, emit, pump } = await build();
    const timers: Array<{ callback: () => void; cancelled: boolean }> = [];
    const client = installRealtimeSupervisor(rawClient, {
      schedule: (callback) => {
        const timer = { callback, cancelled: false };
        timers.push(timer);
        return () => {
          timer.cancelled = true;
        };
      },
      random: () => 0,
    });
    await settle();
    expect(realtimeSupervisorSnapshot(client)).toEqual({
      phase: 'connected',
      attempt: 0,
    });

    emit({
      type: 'diagnostics',
      snapshot: {
        ...DIAGNOSTICS,
        host: { ...DIAGNOSTICS.host, realtime: 'disconnected' },
      },
    });
    const retry = timers.find((timer) => !timer.cancelled);
    expect(retry).toBeDefined();
    retry?.callback();
    await settle();
    const methods = calls
      .filter((call) => call.fn === 'command')
      .map((call) => (call.arg as { method: string }).method);
    expect(methods).toContain('connectRealtime');
    expect(methods.filter((method) => method === 'syncUntilIdle')).toHaveLength(
      2,
    );

    await client.close();
    expect(pump.closed).toBe(1);
    expect(realtimeSupervisorSnapshot(client)).toEqual({
      phase: 'stopped',
      attempt: 0,
    });
  });

  test('interactive sync intents coalesce into one immediate native round', async () => {
    const { client, calls, emit } = await build();
    emit({ type: 'sync-intent', intent: { kind: 'interactive' } });
    emit({ type: 'sync-intent', intent: { kind: 'interactive' } });
    for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
    expect(
      calls.filter(
        (call) =>
          call.fn === 'command' &&
          (call.arg as { method: string }).method === 'syncUntilIdle',
      ),
    ).toHaveLength(1);
    await client.close();
  });

  test('auto-sync runs the next drive at once after budget exhaustion', async () => {
    let drives = 0;
    const { nativeModule, eventEmitter, calls, emit } = makeNative(
      (method, params) =>
        method === 'syncUntilIdle'
          ? OK({ ok: true, budgetExhausted: ++drives === 1, report: {} })
          : defaultResponder(method, params),
    );
    const client = await createNativeSyncClient({
      schema: { version: 1, tables: [] },
      nativeModule,
      eventEmitter,
    });
    emit({ type: 'sync-intent', intent: { kind: 'interactive' } });
    await settle();
    expect(
      calls.filter(
        (call) =>
          call.fn === 'command' &&
          (call.arg as { method: string }).method === 'syncUntilIdle',
      ),
    ).toHaveLength(2);
    await client.close();
  });

  test('pause stops the pump; resume restarts it', async () => {
    const { client, pump } = await build();
    expect(pump.started).toBe(1);
    await client.pause();
    expect(pump.stopped).toBe(1);
    await client.resume();
    expect(pump.started).toBe(2);
  });

  test('close stops the pump, detaches the listener, and closes the core', async () => {
    const { client, emit, pump } = await build();
    let count = 0;
    client.onChange(() => {
      count += 1;
    });
    await client.close();
    expect(pump.closed).toBe(1);
    emit({
      type: 'change',
      batch: {
        revision: '9',
        tables: [{ table: 'todo' }],
        windows: [],
        conflictsChanged: false,
        rejectionsChanged: false,
      },
    });
    expect(count).toBe(0);
    // Idempotent.
    await client.close();
    expect(pump.closed).toBe(1);
  });

  for (const outcome of ['success', 'failure'] as const) {
    test(`concurrent and repeated close join one held native close (${outcome})`, async () => {
      const { nativeModule, eventEmitter, pump } = makeNative(defaultResponder);
      let finishClose: (() => void) | undefined;
      nativeModule.close = () => {
        pump.closed += 1;
        return new Promise<void>((resolve, reject) => {
          finishClose = () =>
            outcome === 'success'
              ? resolve()
              : reject(new Error('native close failed'));
        });
      };
      const client = await createNativeSyncClient({
        clientId: 'c1',
        schema: { version: 1, tables: [] },
        nativeModule,
        eventEmitter,
      });
      const settled: string[] = [];
      const track = (label: string, promise: Promise<void>) =>
        promise.then(
          () => settled.push(`${label}:ok`),
          (error: Error) => settled.push(`${label}:${error.message}`),
        );
      const first = track('first', client.close());
      const second = track('second', client.close());
      await settle();
      expect(settled).toEqual([]);
      finishClose?.();
      await Promise.all([first, second]);
      const result = outcome === 'success' ? 'ok' : 'native close failed';
      expect(settled).toEqual([`first:${result}`, `second:${result}`]);
      await track('repeat', client.close());
      expect(settled[2]).toBe(`repeat:${result}`);
      expect(pump.closed).toBe(1);
    });
  }
});

describe('SyncClientLike parity', () => {
  test('the bridge is accepted by the canonical snapshot interface and drives every member', async () => {
    const { client } = await build();
    // Compile-time proof: assigning to SyncClientLike fails to typecheck on any
    // missing/mismatched member. Runtime proof: every snapshot method
    // resolves against the bridge.
    const like: SyncClientLike = client;
    const normalized = like;

    expect(typeof normalized.onChange(() => {})).toBe('function');
    expect(typeof normalized.onInvalidate(() => {})).toBe('function');
    expect(typeof normalized.onPresence(() => {})).toBe('function');
    expect(typeof normalized.onDiagnostics(() => {})).toBe('function');

    expect(await normalized.query('SELECT 1')).toBeInstanceOf(Array);
    expect((await normalized.querySnapshot({ sql: 'SELECT 1' })).revision).toBe(
      7n,
    );
    expect(await normalized.mutate([])).toBe('commit-1');
    expect(await normalized.patch('todo', 't1', { done: true })).toBe(
      'commit-1',
    );
    expect(
      await normalized.purgeLocalData({
        purgeId: 'purge-parity',
        targets: [
          {
            table: 'patient_notes',
            selectors: { encryption_key_id: ['key-revoked'] },
          },
        ],
      }),
    ).toEqual({
      alreadyApplied: false,
      purgedRows: 2,
      droppedCommits: 1,
    });
    expect(await normalized.statusSnapshot()).toMatchObject({
      currentSchemaVersion: 1,
      outbox: 1,
    });
    expect(await normalized.diagnosticsSnapshot()).toMatchObject({
      version: 2,
      host: { kind: 'react-native' },
    });
    expect(await normalized.conflicts()).toEqual([]);
    expect(await normalized.rejections()).toEqual([]);
    expect(await normalized.commitDelivery('commit-1')).toMatchObject({
      status: 'known',
      outcome: { status: 'applied' },
    });
    expect(await normalized.commitOutcomes()).toEqual([]);
    expect(
      await normalized.resolveCommitOutcome({
        clientCommitId: 'commit-1',
        resolution: 'dismissed',
      }),
    ).toMatchObject({ resolution: 'dismissed' });
    expect((await normalized.statusSnapshot()).schemaFloor).toBeUndefined();
    expect((await normalized.statusSnapshot()).leaseState).toBeUndefined();
    expect((await normalized.statusSnapshot()).upgrading).toBe(false);
    expect((await normalized.statusSnapshot()).syncNeeded).toBe(false);
    expect(await normalized.pendingCommits()).toEqual([PENDING_COMMIT]);
    expect(await normalized.presence('room:1')).toEqual([]);
    await normalized.setPresence('room:1', { hi: true });
  });
});

test('progress arrives as an event and listener removal does not issue a command', async () => {
  const { client, emit, calls } = await build();
  const received: number[] = [];
  const before = calls.length;
  const off = client.onProgress((progress) =>
    received.push(progress.rowsProcessed),
  );
  const progress = {
    epoch: 'e1',
    attempt: 1,
    state: 'running',
    phase: 'import',
    bytesReceived: 100,
    rowsProcessed: 1024,
    rowsTotal: 4096,
    unitRowsTotal: 9000,
    unitRowsProcessed: 5120,
  } as const;
  emit({ type: 'progress', progress });
  expect(received).toEqual([1024]);
  expect(client.progressSnapshot()).toEqual(progress);
  off();
  emit({ type: 'progress', progress: { ...progress, rowsProcessed: 2048 } });
  expect(received).toEqual([1024]);
  expect(calls.length).toBe(before);
  await client.close();
});

test('conflicts decode server row bytes and drop reserved columns', async () => {
  const conflict = {
    clientCommitId: 'c1',
    opIndex: 0,
    table: 'todo',
    rowId: 't1',
    code: 'sync.version_conflict',
    message: 'stale',
    serverVersion: 2,
    conflictColumns: ['payload'],
  };
  const { nativeModule, eventEmitter } = makeNative((method, params) =>
    method === 'conflicts'
      ? OK({
          conflicts: [
            {
              ...conflict,
              serverRow: {
                id: 't1',
                payload: { $bytes: '0102' },
                _sync_version: 2,
              },
            },
          ],
        })
      : defaultResponder(method, params),
  );
  const client = await createNativeSyncClient({
    schema: {},
    nativeModule,
    eventEmitter,
  });
  expect(await client.conflicts()).toEqual([
    {
      ...conflict,
      serverRow: { id: 't1', payload: new Uint8Array([1, 2]) },
    },
  ]);
  await client.close();
});

test('a rejected native create releases the event listener and rejects with a typed error', async () => {
  const { nativeModule, eventEmitter, pump } = makeNative(defaultResponder);
  let listening = 0;
  const failure = await createNativeSyncClient({
    schema: {},
    nativeModule: {
      ...nativeModule,
      create: () => Promise.reject(new Error('native module unavailable')),
    },
    eventEmitter: {
      addListener: (event, handler) => {
        listening += 1;
        const subscription = eventEmitter.addListener(event, handler);
        return {
          remove: () => {
            listening -= 1;
            subscription.remove();
          },
        };
      },
    },
  }).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(NativeSyncError);
  expect(failure).toMatchObject({
    code: 'client.failed',
    details: { cause: 'Error: native module unavailable' },
  });
  expect(listening).toBe(0);
  expect(pump.started).toBe(0);
});
