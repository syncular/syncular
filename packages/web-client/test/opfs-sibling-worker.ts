/**
 * RFC 0005 sibling-container scenario, run in a real Web Worker so the OPFS
 * SAH pool exists. The pool util is read from the `__sahPools` slot filled by
 * `opfs-sibling-sqlite.js`, the interposed module that wraps
 * `installOpfsSAHPoolVfs` — the adapter installs its pool through that shim, so
 * this is the adapter's own util with its real `getFileNames()`/`getCapacity()`.
 */
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import type { ClientDatabase, SiblingDatabase } from '../src/database';
import { openPersistentWasmDatabase } from '../src/wasm-database';
import { ClientSyncError } from '../src/errors';
import {
  CRASH_REPLICA,
  FENCE_REPLICA,
  JOURNAL_REPLICA,
  type JournalEvidence,
  OLD_POOL_REPLICA,
  SIBLING_FLOOR,
  SIBLING_FLOOR_NAME,
  SIBLING_NAME,
  SIBLING_REPLICA,
  SIBLING_SECOND,
  siblingDirectory,
  type FenceEvidence,
  type SahPoolProbeGlobal,
  type SiblingEvidence,
} from './opfs-sibling-fixture';

const scope = globalThis as typeof globalThis &
  SahPoolProbeGlobal & {
    postMessage(message: unknown): void;
  };

function poolFor(directory: string) {
  const pool = scope.__sahPools?.get(directory);
  if (pool === undefined)
    throw new Error(
      `the adapter installed no SAH pool for ${JSON.stringify(directory)}`,
    );
  return pool;
}

function tableNames(rows: unknown[]): string[] {
  return rows.map((row) => String((row as { name: unknown }).name));
}

/**
 * The sibling capability is optional on `ClientDatabase`; bind it once so the
 * scenario can use it directly. A persistent wasm database always has it, so a
 * missing capability is a hard failure, not a skipped branch.
 */
function siblingCapability(db: ClientDatabase): {
  siblingExists(name: string): boolean;
  openSibling(name: string): SiblingDatabase;
} {
  const siblingExists = db.siblingExists?.bind(db);
  const openSibling = db.openSibling?.bind(db);
  if (siblingExists === undefined || openSibling === undefined)
    throw new Error(
      'the persistent wasm database offered no sibling capability',
    );
  return {
    siblingExists,
    openSibling: (name) => {
      const handle = openSibling(name);
      if (handle === undefined)
        throw new Error(`no sibling handle for ${name}`);
      return handle;
    },
  };
}

async function runSiblingScenario(): Promise<SiblingEvidence> {
  const directory = siblingDirectory(SIBLING_REPLICA);
  const database = await openPersistentWasmDatabase(SIBLING_REPLICA);
  const pool = poolFor(directory);
  const siblings = siblingCapability(database);

  // A table on the replica makes the sibling itself, not emptiness, the
  // discriminator for the off-connection (D3) assertions below.
  database.exec(
    'CREATE TABLE replica_only (id INTEGER PRIMARY KEY, note TEXT)',
  );
  database.exec("INSERT INTO replica_only VALUES (1, 'replica')");
  const replicaTables = tableNames(
    database.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    ),
  );

  const filesAfterReplicaOpen = pool.getFileNames();
  const fileCountAfterReplicaOpen = pool.getFileCount();

  // 2. The existence probe must answer false AND create nothing: the pool's
  // file list is compared byte-for-byte either side of the probes.
  const existsBeforeCreate = siblings.siblingExists(SIBLING_NAME);
  const existsBeforeSecond = siblings.siblingExists(SIBLING_SECOND);
  const filesAfterProbe = pool.getFileNames();
  const fileCountAfterProbe = pool.getFileCount();

  // 3. Create the sibling on the pool, write, close the handle, reopen.
  const handle = siblings.openSibling(SIBLING_NAME);
  const existsAfterCreate = siblings.siblingExists(SIBLING_NAME);
  handle.database.exec(
    'CREATE TABLE sibling_only (id INTEGER PRIMARY KEY, note TEXT)',
  );
  handle.database.exec("INSERT INTO sibling_only VALUES (1, 'container')");
  const siblingTables = tableNames(
    handle.database.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    ),
  );
  const replicaTablesWhileSiblingOpen = tableNames(
    database.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    ),
  );
  const filesAfterCreate = pool.getFileNames();
  handle.close();
  const existsAfterClose = siblings.siblingExists(SIBLING_NAME);

  const reopened = siblings.openSibling(SIBLING_NAME);
  const row = reopened.database.query(
    'SELECT id, note FROM sibling_only ORDER BY id',
  );
  const siblingVisibleTables = tableNames(
    reopened.database.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    ),
  );

  // 4. Capacity headroom: the replica and the first sibling are both live, so
  // a second sibling file (plus its transient journal) must still fit.
  const capacityWhileTwoSiblings = pool.getCapacity();
  const second = siblings.openSibling(SIBLING_SECOND);
  second.database.exec('CREATE TABLE second_only (id INTEGER PRIMARY KEY)');
  second.database.exec('INSERT INTO second_only VALUES (1)');
  const secondSiblingExists = siblings.siblingExists(SIBLING_SECOND);
  const filesAfterSecondCreate = pool.getFileNames();
  second.close();
  second.removeFile();
  const secondSiblingExistsAfterRemove = siblings.siblingExists(SIBLING_SECOND);
  const filesAfterSecondRemove = pool.getFileNames();

  // 5. Physical removal: unlink (not an OPFS entry removal) drops the file, and
  // reopening after removal yields an empty file, which is what proves the
  // bytes are gone rather than only the name mapping.
  reopened.close();
  reopened.removeFile();
  const existsAfterRemove = siblings.siblingExists(SIBLING_NAME);
  const filesAfterRemove = pool.getFileNames();
  const fresh = siblings.openSibling(SIBLING_NAME);
  const freshTables = tableNames(
    fresh.database.query(
      "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    ),
  );
  fresh.close();
  fresh.removeFile();
  const filesAtEnd = pool.getFileNames();
  const fileCountAtEnd = pool.getFileCount();
  const capacity = pool.getCapacity();
  database.close();
  const pausedAfterClose = pool.isPaused();
  const resumed = await openPersistentWasmDatabase(SIBLING_REPLICA);
  const reopenedRoot = resumed.query('SELECT id, note FROM replica_only');
  resumed.close();

  // 6. The floor: a request below SAH_POOL_MIN_CAPACITY must clamp to 3, and 3
  // slots must actually carry the replica plus a writable sibling.
  const floor = await openPersistentWasmDatabase(SIBLING_FLOOR, {
    initialCapacity: 1,
  });
  const floorPool = poolFor(siblingDirectory(SIBLING_FLOOR));
  const floorCapacity = floorPool.getCapacity();
  const floorSibling = siblingCapability(floor).openSibling(SIBLING_FLOOR_NAME);
  floorSibling.database.exec(
    'CREATE TABLE floor_only (id INTEGER PRIMARY KEY)',
  );
  floorSibling.database.exec('INSERT INTO floor_only VALUES (1)');
  const floorRowCount = Number(
    floorSibling.database.query('SELECT count(*) AS n FROM floor_only')[0]?.n,
  );
  floorSibling.close();
  floorSibling.removeFile();
  const floorFilesAtEnd = floorPool.getFileNames();
  floor.close();

  return {
    capacity,
    pausedAfterClose,
    reopenedRoot,
    filesAfterReplicaOpen,
    fileCountAfterReplicaOpen,
    replicaTables,
    existsBeforeCreate,
    existsBeforeSecond,
    filesAfterProbe,
    fileCountAfterProbe,
    existsAfterCreate,
    existsAfterClose,
    filesAfterCreate,
    siblingTables,
    siblingVisibleTables,
    row,
    replicaTablesWhileSiblingOpen,
    capacityWhileTwoSiblings,
    secondSiblingExists,
    filesAfterSecondCreate,
    filesAfterSecondRemove,
    secondSiblingExistsAfterRemove,
    existsAfterRemove,
    filesAfterRemove,
    freshTables,
    filesAtEnd,
    fileCountAtEnd,
    floorCapacity,
    floorRowCount,
    floorFilesAtEnd,
  };
}

/** The fence scenario's state in this worker: one role per worker. */
let fenced: { replica: ClientDatabase; sibling: SiblingDatabase } | undefined;

const rowsOf = (database: ClientDatabase): string[] =>
  database
    .query('SELECT note FROM fenced ORDER BY id')
    .map((row) => String((row as { note: unknown }).note));

const codeOf = (write: () => void): string => {
  try {
    write();
    return 'written';
  } catch (error) {
    return error instanceof ClientSyncError ? error.code : String(error);
  }
};

/** Holder: open the replica and a sibling, write, and keep both open. */
async function holdFenceReplica(): Promise<void> {
  const replica = await openPersistentWasmDatabase(FENCE_REPLICA);
  replica.exec('CREATE TABLE fenced (id INTEGER PRIMARY KEY, note TEXT)');
  replica.exec("INSERT INTO fenced (note) VALUES ('before')");
  const sibling = siblingCapability(replica).openSibling(SIBLING_NAME);
  sibling.database.exec('CREATE TABLE IF NOT EXISTS side (note TEXT)');
  fenced = { replica, sibling };
}

/** Taker: steal the storage lock and retry the open while the SAHs drain. */
async function takeFenceReplica(): Promise<
  Pick<FenceEvidence, 'rowsAtTakeover' | 'integrity'>
> {
  const replica = await openWhenDrained(FENCE_REPLICA, { takeOver: true });
  const rowsAtTakeover = rowsOf(replica);
  const integrity = integrityOf(replica);
  replica.exec("INSERT INTO fenced (note) VALUES ('after')");
  fenced = {
    replica,
    sibling: siblingCapability(replica).openSibling(SIBLING_NAME),
  };
  return { rowsAtTakeover, integrity };
}

const countOf = (database: ClientDatabase, table: string): number =>
  Number(database.query(`SELECT count(*) AS n FROM ${table}`)[0]?.n);

const integrityOf = (database: ClientDatabase): string =>
  String(database.query('PRAGMA integrity_check')[0]?.integrity_check);

const journalModeOf = (database: ClientDatabase): string =>
  String(database.query('PRAGMA journal_mode')[0]?.journal_mode);

/**
 * Open a replica another worker held: a fenced or terminated worker's SAHs
 * drain late, and the open fails with a retryable `client.storage_busy` until
 * then.
 */
async function openWhenDrained(
  name: string,
  options?: { takeOver?: boolean },
): Promise<ClientDatabase> {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      return await openPersistentWasmDatabase(name, options);
    } catch (error) {
      if (
        !(error instanceof ClientSyncError) ||
        error.code !== 'client.storage_busy'
      )
        throw error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error(`${name} never opened after its holder`);
}

/** §5.3: one commit's flushes, reopen over the journal, the old pool floor. */
async function runJournalScenario(): Promise<Omit<JournalEvidence, 'crash'>> {
  const directory = siblingDirectory(JOURNAL_REPLICA);
  const journal = `/${JOURNAL_REPLICA}.db-journal`;
  let database = await openPersistentWasmDatabase(JOURNAL_REPLICA);
  const pool = poolFor(directory);
  database.exec('CREATE TABLE j (id INTEGER PRIMARY KEY, note TEXT)');
  database.exec("INSERT INTO j (note) VALUES ('first')");
  const before = scope.__sahFlushes ?? 0;
  database.exec("INSERT INTO j (note) VALUES ('second')");
  const commitFlushes = (scope.__sahFlushes ?? 0) - before;
  const journalMode = journalModeOf(database);
  const filesAfterCommit = pool.getFileNames();
  const journalBytesAfterCommit = filesAfterCommit.includes(journal)
    ? (await pool.exportFile(journal)).byteLength
    : -1;
  database.close();
  database = await openPersistentWasmDatabase(JOURNAL_REPLICA);
  const rowsAfterReopen = countOf(database, 'j');
  const integrityAfterReopen = integrityOf(database);
  database.exec('PRAGMA journal_mode=DELETE');
  database.exec("INSERT INTO j (note) VALUES ('delete mode')");
  const filesAfterDeleteMode = pool.getFileNames();
  database.close();

  // The floor before §5.3's truncated journal: a pool of three slots.
  const sqlite3 = await sqlite3InitModule();
  const old = await sqlite3.installOpfsSAHPoolVfs({
    name: 'opfs-old-floor',
    directory: siblingDirectory(OLD_POOL_REPLICA),
    initialCapacity: 3,
  });
  const oldPoolCapacity = old.getCapacity();
  old.pauseVfs();
  const reopened = await openPersistentWasmDatabase(OLD_POOL_REPLICA, {
    initialCapacity: 1,
  });
  const capacityAfterReopen = poolFor(
    siblingDirectory(OLD_POOL_REPLICA),
  ).getCapacity();
  reopened.exec('CREATE TABLE r (id INTEGER PRIMARY KEY)');
  reopened.exec('INSERT INTO r VALUES (1)');
  const sibling = siblingCapability(reopened).openSibling(SIBLING_NAME);
  sibling.database.exec('CREATE TABLE s (id INTEGER PRIMARY KEY)');
  sibling.database.exec('INSERT INTO s VALUES (1)');
  const oldPoolSiblingRows = countOf(sibling.database, 's');
  sibling.close();
  reopened.close();
  return {
    journalMode,
    commitFlushes,
    filesAfterCommit,
    journalBytesAfterCommit,
    rowsAfterReopen,
    integrityAfterReopen,
    filesAfterDeleteMode,
    oldPoolCapacity,
    capacityAfterReopen,
    oldPoolSiblingRows,
  };
}

/**
 * A client that journals in DELETE mode, as earlier releases did, left inside
 * a transaction for the page to terminate.
 */
async function holdCrashTransaction(): Promise<
  Pick<
    JournalEvidence['crash'],
    'filesInTransaction' | 'dbBytesCommitted' | 'dbBytesInTransaction'
  >
> {
  const database = await openPersistentWasmDatabase(CRASH_REPLICA);
  const pool = poolFor(siblingDirectory(CRASH_REPLICA));
  const file = `/${CRASH_REPLICA}.db`;
  database.exec('PRAGMA journal_mode=DELETE');
  database.exec('CREATE TABLE c (id INTEGER PRIMARY KEY, note BLOB)');
  for (let row = 0; row < 3; row++)
    database.exec('INSERT INTO c (note) VALUES (randomblob(100))');
  const dbBytesCommitted = (await pool.exportFile(file)).byteLength;
  // A small cache spills changed pages into the database file before COMMIT.
  database.exec('PRAGMA cache_size=10');
  database.exec('BEGIN');
  database.exec(
    'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400) INSERT INTO c (note) SELECT randomblob(20000) FROM n',
  );
  return {
    filesInTransaction: pool.getFileNames(),
    dbBytesCommitted,
    dbBytesInTransaction: (await pool.exportFile(file)).byteLength,
  };
}

async function recoverCrashTransaction(): Promise<
  Pick<JournalEvidence['crash'], 'rowsRecovered' | 'integrity' | 'journalMode'>
> {
  const database = await openWhenDrained(CRASH_REPLICA);
  try {
    return {
      rowsRecovered: countOf(database, 'c'),
      integrity: integrityOf(database),
      journalMode: journalModeOf(database),
    };
  } finally {
    database.close();
  }
}

scope.addEventListener('message', (event: MessageEvent) => {
  const t = (event.data as { t?: string } | null)?.t;
  const reply = (work: () => Promise<unknown>) =>
    work().then(
      (value) => scope.postMessage({ t: 'report', value }),
      (error: unknown) =>
        scope.postMessage({
          t: 'error',
          message: error instanceof Error ? error.message : String(error),
        }),
    );
  if (t === 'fence-hold') void reply(holdFenceReplica);
  if (t === 'fence-take') void reply(takeFenceReplica);
  if (t === 'fence-write')
    void reply(async () => ({
      replica: codeOf(() =>
        fenced?.replica.exec("INSERT INTO fenced (note) VALUES ('stale')"),
      ),
      sibling: codeOf(() =>
        fenced?.sibling.database.exec("INSERT INTO side VALUES ('stale')"),
      ),
    }));
  if (t === 'journal') void reply(runJournalScenario);
  if (t === 'crash-hold') void reply(holdCrashTransaction);
  if (t === 'crash-recover') void reply(recoverCrashTransaction);
  if (t === 'fence-rows')
    void reply(async () =>
      fenced === undefined ? [] : rowsOf(fenced.replica),
    );
});

scope.addEventListener('message', (event: MessageEvent) => {
  if ((event.data as { t?: string } | null)?.t !== 'run') return;
  runSiblingScenario().then(
    (evidence) => scope.postMessage({ t: 'report', evidence }),
    (error: unknown) =>
      scope.postMessage({
        t: 'error',
        message: error instanceof Error ? error.message : String(error),
      }),
  );
});
