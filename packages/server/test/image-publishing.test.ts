/**
 * Offline §5.3 image publishing: a publisher with a SQLite engine stores the
 * image a builder-less serving host (a Worker) finds on its pull, and the
 * image stays current across commits outside its scope (§4.7 scope pin).
 */
import { expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import {
  canonicalScopeJson,
  decodeMessage,
  decodeRowsSegment,
  encodeSparseRow,
  type RequestFrame,
} from '@syncular/core';
import {
  compileSchema,
  handleSyncRequest,
  MemorySegmentStore,
  openSegmentDownload,
  PostgresServerStorage,
  publishSqliteImage,
  type SegmentStore,
  type SyncServerConfig,
} from '@syncular/server';
import { pgliteExecutor } from '@syncular/server/pglite';
import { buildSqliteImage } from '@syncular/server/sqlite';
import {
  docRow,
  progressFrame,
  pullFrames,
  pushCommit,
  requestBytes,
  taskRow,
  TEST_LOG_EPOCH,
  TEST_SCHEMA,
  upsert,
} from './helpers';

const P1 = { project_id: 'p1' };

test('a published image is served by a host without a builder until its scope changes', async () => {
  const db = await PGlite.create();
  const storage = new PostgresServerStorage(pgliteExecutor(db));
  // The publisher's store sets the publication lifetime (§5.1 TTL).
  const segments = new MemorySegmentStore({ ttlMs: 30 * 24 * 60 * 60 * 1000 });
  const base: SyncServerConfig = {
    schema: TEST_SCHEMA,
    storage,
    segments,
    resolveScopes: () => ({
      project_id: ['p1', 'p2'],
      projectId: ['p1'],
      org_id: ['o1'],
    }),
    clock: () => 1_750_000_000_000,
  };
  // The serving host has no SQLite engine: any build attempt fails loudly.
  const host: SyncServerConfig = {
    ...base,
    sqliteImageBuilder: async () => {
      throw new Error('the serving host must not build an image');
    },
  };
  const publisher: SyncServerConfig = {
    ...base,
    sqliteImageBuilder: buildSqliteImage,
  };
  const sync = async (frames: RequestFrame[], clientId = 'client-1') => {
    const message = decodeMessage(
      await handleSyncRequest(requestBytes(frames, clientId), {
        ...host,
        partition: 'part-1',
        actorId: 'actor-1',
      }),
    );
    if (message.msgKind !== 'response') throw new Error('expected a response');
    return message;
  };
  await storage.ensureSchema(compileSchema(TEST_SCHEMA));
  await storage.touchPartition('part-1', 0, TEST_LOG_EPOCH);
  await sync([
    pushCommit('c1', [
      upsert('tasks', 't1', taskRow('t1', 'p1')),
      upsert('tasks', 't2', taskRow('t2', 'p1')),
      upsert('tasks', 't3', taskRow('t3', 'p1')),
    ]),
  ]);

  const publish = () =>
    publishSqliteImage({
      config: publisher,
      partition: 'part-1',
      table: 'tasks',
      scopes: P1,
    });
  const published = await publish();
  expect(published).toMatchObject({
    asOfCommitSeq: 1,
    rowCount: 3,
    origin: 'built',
  });
  expect(await publish()).toEqual({ ...published, origin: 'reused' });

  // Commits outside the scope leave the pin, and so the image, current.
  await sync([
    pushCommit('c2', [upsert('docs', 'd1', docRow('d1', 'o1', 'p1'))]),
    pushCommit('c3', [upsert('tasks', 't9', taskRow('t9', 'p2'))]),
  ]);
  const bootstrap = await sync(
    pullFrames([P1], { accept: 0b0111, limitSnapshotRows: 1 }),
    'client-2',
  );
  const ref = bootstrap.frames.find((frame) => frame.type === 'SEGMENT_REF');
  expect(ref).toMatchObject({
    segmentId: published.segmentIds[0],
    mediaType: 'sqlite',
    asOfCommitSeq: published.asOfCommitSeq,
  });
  expect(await publish()).toEqual({ ...published, origin: 'reused' });

  // The serving host streams the stored bytes (§5.5).
  const download = await openSegmentDownload(
    { ...host, partition: 'part-1', actorId: 'actor-1' },
    {
      segmentId: published.segmentIds[0]!,
      scopesHeader: canonicalScopeJson({ project_id: ['p1'] }),
    },
  );
  const bytes = new Uint8Array(await new Response(download.body).arrayBuffer());
  expect(bytes.length).toBe(published.byteLength);

  // A change inside the scope moves the pin: the next publication builds.
  await sync([pushCommit('c4', [upsert('tasks', 't4', taskRow('t4', 'p1'))])]);
  const republished = await publish();
  expect(republished.origin).toBe('built');
  expect(republished.asOfCommitSeq).toBe(4);
  await db.close();
});

/** Forwards to a real store and counts the §5.3 reuse lookups (`find`). */
function countingSegments(inner: MemorySegmentStore): {
  store: SegmentStore;
  found: () => number;
} {
  const count = { finds: 0 };
  return {
    store: {
      put: (metadata, bytes, nowMs) => inner.put(metadata, bytes, nowMs),
      get: (segmentId) => inner.get(segmentId),
      open: (segmentId) => inner.open(segmentId),
      find: (key, nowMs) => {
        count.finds += 1;
        return inner.find(key, nowMs);
      },
    },
    found: () => count.finds,
  };
}

test('the §5.3 reuse lookup runs only for a snapshot past one rows page', async () => {
  const db = await PGlite.create();
  const storage = new PostgresServerStorage(pgliteExecutor(db));
  const segments = countingSegments(new MemorySegmentStore());
  const config: SyncServerConfig = {
    schema: TEST_SCHEMA,
    storage,
    segments: segments.store,
    resolveScopes: () => ({
      project_id: ['p1', 'p2'],
      projectId: ['p1', 'p2'],
      org_id: ['o1'],
    }),
    clock: () => 1_750_000_000_000,
    sqliteImageBuilder: buildSqliteImage,
  };
  const sync = async (frames: RequestFrame[], clientId: string) => {
    const message = decodeMessage(
      await handleSyncRequest(requestBytes(frames, clientId), {
        ...config,
        partition: 'part-1',
        actorId: 'actor-1',
      }),
    );
    if (message.msgKind !== 'response') throw new Error('expected a response');
    return message;
  };
  await storage.ensureSchema(compileSchema(TEST_SCHEMA));
  await storage.touchPartition('part-1', 0, TEST_LOG_EPOCH);
  await sync(
    [
      pushCommit('c1', [
        upsert('tasks', 't1', taskRow('t1', 'p1')),
        upsert('tasks', 't2', taskRow('t2', 'p1')),
        upsert('tasks', 't3', taskRow('t3', 'p2')),
      ]),
    ],
    'client-1',
  );

  // One row in scope, `limitSnapshotRows` 1: the probe cannot exceed a rows
  // page, so the reuse lookup (an R2 GET on Workers) never happens.
  const small = await sync(
    [
      ...pullFrames([{ project_id: 'p2' }], {
        accept: 0b0111,
        limitSnapshotRows: 1,
      }),
    ],
    'client-2',
  );
  expect(segments.found()).toBe(0);
  expect(small.frames.some((frame) => frame.type === 'SEGMENT_REF')).toBe(
    false,
  );

  // Two rows in scope exceed the page: the lookup runs and, once a
  // publication exists, the stored image is reused instead of rebuilt.
  const published = await publishSqliteImage({
    config,
    partition: 'part-1',
    table: 'tasks',
    scopes: P1,
  });
  expect(published.rowCount).toBe(2);
  const findsBefore = segments.found();
  // The table's bound shows two rows: the stored image answers the start of
  // the table, and no row is read.
  let scans = 0;
  const scanRows = storage.scanRows.bind(storage);
  storage.scanRows = async (partition, query) => {
    scans += 1;
    return scanRows(partition, query);
  };
  const first = await sync(
    pullFrames([P1], { accept: 0b0111, limitSnapshotRows: 1 }),
    'client-3',
  );
  expect(segments.found()).toBe(findsBefore + 1);
  const ref = first.frames.find((frame) => frame.type === 'SEGMENT_REF');
  expect(ref).toMatchObject({ segmentId: published.segmentIds[0] });

  const second = await sync(
    pullFrames([P1], { accept: 0b0111, limitSnapshotRows: 1 }),
    'client-4',
  );
  expect(segments.found()).toBe(findsBefore + 2);
  expect(second.frames.find((frame) => frame.type === 'SEGMENT_REF')).toEqual(
    ref,
  );
  expect(scans).toBe(0);
  await db.close();
});

test('a pull served from published images states its extent without counting the scope index', async () => {
  // The catalogue shape: two tables under three exact variables, one of them
  // selective, several releases in one partition.
  const columns = ['id', 'set_id', 'availability', 'release_id', 'body'].map(
    (name) => ({ name, type: 'string' as const, nullable: false }),
  );
  const scopes = [
    { pattern: 'set:{set}', column: 'set_id' },
    { pattern: 'availability:{availability}', column: 'availability' },
    { pattern: 'release:{release}', column: 'release_id' },
  ];
  const schema = {
    version: 1,
    tables: ['codes', 'relations'].map((name) => ({
      name,
      columns,
      primaryKey: 'id',
      scopes,
    })),
  };
  const db = await PGlite.create();
  const groupBys: string[] = [];
  const executor = pgliteExecutor(db);
  const storage = new PostgresServerStorage({
    query: (text, params) => {
      // The §4.7 count groups the row-scope index by row.
      if (/FROM sync_row_scopes[^]*GROUP BY/.test(text)) groupBys.push(text);
      return executor.query(text, params);
    },
    transaction: (operation) => executor.transaction(operation),
  });
  const base: SyncServerConfig = {
    schema,
    storage,
    segments: new MemorySegmentStore(),
    resolveScopes: () => ({ set: ['s1'], availability: ['*'], release: ['*'] }),
    clock: () => 1_750_000_000_000,
    limits: { maxImageSegmentBytes: 32 * 1024 },
  };
  const ctx = { partition: 'part-1', actorId: 'actor-1' };
  await storage.ensureSchema(compileSchema(schema));
  await storage.touchPartition('part-1', 0, TEST_LOG_EPOCH);
  const row = (
    table: string,
    id: string,
    availability: string,
    release: string,
  ) =>
    upsert(
      table,
      id,
      encodeSparseRow(columns, 0, [
        id,
        's1',
        availability,
        release,
        id.repeat(40),
      ]),
    );
  const pushed = await handleSyncRequest(
    requestBytes([
      pushCommit('c1', [
        ...Array.from({ length: 260 }, (_, i) =>
          row('codes', `c${String(i).padStart(4, '0')}`, 'offered', 'r1'),
        ),
        ...Array.from({ length: 90 }, (_, i) =>
          row('codes', `d${String(i).padStart(4, '0')}`, 'superseded', 'r0'),
        ),
        ...Array.from({ length: 140 }, (_, i) =>
          row('relations', `e${String(i).padStart(4, '0')}`, 'offered', 'r1'),
        ),
      ]),
    ]),
    { ...base, ...ctx, limits: { maxOperationsPerRequest: 1_000 } },
  );
  expect(
    decodeMessage(pushed).frames.find((frame) => frame.type === 'PUSH_RESULT'),
  ).toMatchObject({ status: 'applied' });
  const unit = { set: 's1', availability: 'offered', release: 'r1' };
  for (const table of ['codes', 'relations']) {
    await publishSqliteImage({
      config: { ...base, sqliteImageBuilder: buildSqliteImage },
      partition: 'part-1',
      table,
      scopes: unit,
    });
  }

  // The serving host has no builder and pulls two pages per section.
  const counted: string[] = [];
  const countScopedRows = storage.countScopedRows.bind(storage);
  storage.countScopedRows = async (partition, query) => {
    counted.push(query.table);
    return countScopedRows(partition, query);
  };
  groupBys.length = 0;
  let token: string | undefined;
  let delivered = 0;
  let inline = 0;
  const extents: unknown[] = [];
  do {
    const message = decodeMessage(
      await handleSyncRequest(
        requestBytes(
          pullFrames([unit], {
            accept: 0b0111,
            limitSnapshotRows: 10,
            maxSnapshotPages: 2,
            progress: [
              progressFrame(unit, token === undefined ? -1 : 1, token),
            ],
          }),
          'reader',
        ),
        { ...base, ...ctx },
      ),
    );
    if (message.msgKind !== 'response') throw new Error('expected a response');
    for (const frame of message.frames) {
      if (frame.type === 'UNIT_EXTENT') extents.push(frame);
      if (frame.type === 'SEGMENT_REF') delivered += frame.rowCount;
      if (frame.type === 'SEGMENT_INLINE') {
        inline += 1;
        delivered += decodeRowsSegment(frame.payload).blocks.flat().length;
      }
      if (frame.type === 'SUB_END') token = frame.bootstrapState;
    }
  } while (token !== undefined);
  expect(delivered).toBe(400);
  expect(inline).toBeGreaterThan(0);
  expect(extents.length).toBeGreaterThan(2);
  expect(extents[0]).toEqual({
    type: 'UNIT_EXTENT',
    rowsTotal: delivered,
    rowsDone: 0,
  });
  expect(counted).toEqual([]);
  expect(groupBys).toEqual([]);
  await db.close();
});
