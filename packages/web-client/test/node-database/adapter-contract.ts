/**
 * Runtime-agnostic behavioral contract for a `ClientDatabase` implementation.
 * Deliberately framework-free (plain assertions, no `bun:test`) so the SAME
 * checks run two ways:
 *
 *  - under bun, against the bun:sqlite adapter, from `node-database.test.ts`
 *    (proves the contract itself is correct and that the Node adapter is
 *    asked to satisfy exactly what the reference backend already does), and
 *  - under real Node, against the built-in node:sqlite adapter, from
 *    `verify-node.mjs`.
 *
 * `runAdapterContract` throws on the first mismatch; a clean return is a pass.
 * `node:` builtins import identically under bun and Node ESM.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ClientDatabase } from '../../src/database';

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(`adapter-contract: ${message}`);
}

function eq(actual: unknown, expected: unknown, message: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  assert(a === e, `${message} — expected ${e}, got ${a}`);
}

/** Exercise every branch of the ClientDatabase surface. */
export async function runAdapterContract(
  open: (path?: string) => ClientDatabase,
): Promise<void> {
  const db = open();

  // --- SQLite floor: the TypeScript core reads JSON with `->>` (3.38) ---
  const [major = 0, minor = 0] = String(
    db.query('SELECT sqlite_version() AS v')[0]?.v,
  )
    .split('.')
    .map(Number);
  assert(major > 3 || (major === 3 && minor >= 38), 'SQLite 3.38 or newer');
  eq(db.query(`SELECT '["a","b"]'->>1 AS v`), [{ v: 'b' }], 'the ->> operator');

  // --- exec / query round-trip, params, and result shape ---
  db.exec(
    'CREATE TABLE t (id TEXT PRIMARY KEY, n INTEGER, f REAL, b BLOB, flag INTEGER)',
  );
  db.exec('INSERT INTO t (id, n, f, b, flag) VALUES (?, ?, ?, ?, ?)', [
    'a',
    42,
    1.5,
    new Uint8Array([1, 2, 3]),
    // booleans MUST be accepted and coerced to 0/1 (bun-adapter parity).
    true,
  ]);
  db.exec('INSERT INTO t (id, n, f, b, flag) VALUES (?, ?, ?, ?, ?)', [
    'z',
    null,
    null,
    null,
    false,
  ]);

  const rows = db.query('SELECT * FROM t ORDER BY id');
  eq(rows.length, 2, 'row count');
  eq(rows[0]?.id, 'a', 'text column');
  eq(rows[0]?.n, 42, 'integer column');
  eq(rows[0]?.f, 1.5, 'real column');
  eq(rows[0]?.flag, 1, 'boolean true coerced to 1');
  eq(rows[1]?.flag, 0, 'boolean false coerced to 0');

  // NULLs come back as JS null (not undefined).
  assert(rows[1]?.n === null, 'null integer is JS null');
  assert(rows[1]?.b === null, 'null blob is JS null');

  // BLOB comes back as a plain Uint8Array (not a Node Buffer pool view).
  const blob = rows[0]?.b;
  assert(blob instanceof Uint8Array, 'blob is a Uint8Array');
  assert(
    blob.constructor === Uint8Array,
    'blob is a plain Uint8Array, not a Buffer subclass',
  );
  eq([...blob], [1, 2, 3], 'blob bytes preserved');

  // Parameterized query.
  const one = db.query('SELECT id FROM t WHERE id = ?', ['a']);
  eq(one.length, 1, 'parameterized filter');

  // --- queryReadOnly: one statement SQLite reports read-only, no PRAGMA ---
  eq(
    db.queryReadOnly('SELECT id FROM t WHERE id = ?', ['a']),
    [{ id: 'a' }],
    'read-only query returns rows',
  );
  for (const sql of [
    '  select id from t',
    '; SELECT 1',
    '; -- comment\nSELECT 1',
    'WITH x AS (SELECT 1 AS v) SELECT v FROM x',
    'WITH RECURSIVE c(n) AS (VALUES (1)) SELECT n FROM c',
    'WITH "x$delete" AS (SELECT 1 AS v) SELECT v FROM "x$delete"',
    'EXPLAIN QUERY PLAN SELECT 1',
    "SELECT * FROM pragma_table_info('t')",
    'VALUES (1), (2)',
    '-- leading comment\nSELECT 1',
    '/* block */ SELECT 1',
    "SELECT ';' AS s",
    "SELECT 'it''s; fine' AS s",
    'SELECT "id" FROM t WHERE \';\' <> 1 -- trailing; comment',
    'SELECT /* ; */ 1',
    'SELECT [id] FROM t',
    'SELECT 1;',
    'SELECT 1;  -- done',
    'SELECT 1;;',
  ]) {
    // The second run of a text proven read-only skips `query_only`.
    db.queryReadOnly(sql);
    db.queryReadOnly(sql);
  }
  for (const sql of [
    "INSERT INTO t (id) VALUES ('w')",
    "INSERT INTO t (id) VALUES ('w') RETURNING id",
    "UPDATE t SET n = 1 WHERE id = 'a' RETURNING id",
    'WITH x AS (SELECT 1) DELETE FROM t RETURNING id',
    "UPDATE t SET n = 1 WHERE id = 'a'",
    "DELETE FROM t WHERE id = 'a'",
    "REPLACE INTO t (id) VALUES ('w')",
    'DROP TABLE t',
    'CREATE TABLE evil (id)',
    'ALTER TABLE t ADD COLUMN evil TEXT',
    'BEGIN',
    'VACUUM',
    "ATTACH ':memory:' AS evil",
    'WITH x AS (SELECT 1) DELETE FROM t',
    'WITH x$select AS (SELECT 1) DELETE FROM t',
    "WITH x AS (SELECT 1), y AS (SELECT 2) INSERT INTO t (id) VALUES ('w')",
    'PRAGMA query_only = ON',
    'EXPLAIN PRAGMA query_only = ON',
    'explain /* c */ query plan pragma query_only = ON',
    '; -- c\nPRAGMA query_only = ON',
    'SELECT 1; PRAGMA query_only = ON',
    'PRAGMA table_info(t)',
    '/* c */ pragma table_info(t)',
    'SELECT 1; SELECT 2',
    "SELECT 1; DELETE FROM t WHERE id = 'a'",
  ]) {
    // A refused text is never proven: the repeated call is refused too.
    for (const call of ['first', 'repeated']) {
      let refused: unknown;
      try {
        db.queryReadOnly(sql);
      } catch (error) {
        refused = error;
      }
      assert(
        refused instanceof Error && refused.name === 'RawSqlError',
        `queryReadOnly refuses ${sql} (${call} call)`,
      );
    }
  }
  eq(
    db.query('SELECT count(*) AS n FROM t')[0]?.n,
    2,
    'refusals wrote nothing',
  );
  eq(db.query('PRAGMA query_only')[0]?.query_only, 0, 'query_only untouched');

  // --- transaction: commit path ---
  db.transaction(() => {
    db.exec('INSERT INTO t (id) VALUES (?)', ['tx1']);
  });
  eq(db.query("SELECT id FROM t WHERE id = 'tx1'").length, 1, 'tx commit');

  // --- transaction: rollback on throw ---
  let threw = false;
  try {
    db.transaction(() => {
      db.exec('INSERT INTO t (id) VALUES (?)', ['tx2']);
      throw new Error('boom');
    });
  } catch {
    threw = true;
  }
  assert(threw, 'transaction rethrows');
  eq(db.query("SELECT id FROM t WHERE id = 'tx2'").length, 0, 'tx rollback');

  // --- nested transaction: inner failure rolls back only the inner scope ---
  db.transaction(() => {
    db.exec('INSERT INTO t (id) VALUES (?)', ['outer']);
    try {
      db.transaction(() => {
        db.exec('INSERT INTO t (id) VALUES (?)', ['inner']);
        throw new Error('inner boom');
      });
    } catch {
      /* swallow — outer must survive */
    }
  });
  eq(db.query("SELECT id FROM t WHERE id = 'outer'").length, 1, 'outer kept');
  eq(
    db.query("SELECT id FROM t WHERE id = 'inner'").length,
    0,
    'inner savepoint rolled back',
  );

  // --- withSqliteImage (§5.3): attach a snapshot db, read from it, detach ---
  const withImage = db.withSqliteImage;
  assert(typeof withImage === 'function', 'withSqliteImage present');
  const image = buildImage(open);
  db.exec('CREATE TABLE dest (id TEXT, v TEXT)');
  await withImage.call(db, image, 'img', async () => {
    await Promise.resolve();
    db.exec('INSERT INTO dest (id, v) SELECT id, v FROM img.src');
  });
  const imported = db.query('SELECT id, v FROM dest ORDER BY id');
  eq(imported.length, 2, 'image import row count');
  eq(imported[0]?.v, 'one', 'image import value');
  // The alias is detached afterwards: querying it must fail.
  let detached = false;
  try {
    db.query('SELECT * FROM img.src');
  } catch {
    detached = true;
  }
  assert(detached, 'image alias detached after use');

  // A real SQLITE_FULL during image import auto-rolls back SQLite. Cleanup
  // then reports no active transaction, which must remain secondary.
  const maxPages = db.query('PRAGMA max_page_count')[0]?.max_page_count;
  assert(typeof maxPages === 'number', 'max_page_count is available');
  let full: unknown;
  try {
    await withImage.call(db, image, 'img', () => {
      db.exec('PRAGMA max_page_count = 1');
      return db.transaction(() => {
        db.transaction(() =>
          db.exec(
            'INSERT INTO dest SELECT id, v || hex(zeroblob(65536)) FROM img.src',
          ),
        );
      });
    });
  } catch (error) {
    full = error;
  }
  assert(
    full instanceof Error &&
      'code' in full &&
      full.code === 'client.storage_full',
    'image import reports the original storage-full code',
  );
  assert(
    'details' in full &&
      typeof full.details === 'object' &&
      full.details !== null,
    'structured storage details survive',
  );
  assert(
    'sqliteCode' in full.details && full.details.sqliteCode === 13,
    'SQLITE_FULL numeric code survives',
  );
  db.exec(`PRAGMA max_page_count = ${maxPages}`);
  await withImage.call(db, image, 'img', () =>
    db.transaction(() => {
      db.exec(
        'INSERT INTO dest SELECT id, v || hex(zeroblob(65536)) FROM img.src',
      );
    }),
  );
  eq(
    db.query('SELECT count(*) AS n FROM dest')[0]?.n,
    4,
    'a later image import succeeds after capacity returns',
  );

  db.close();

  // File-backed adapters share Rust's WAL mode without weakening fsync.
  // A reader holding a snapshot must neither block nor observe a later write.
  const directory = mkdtempSync(join(tmpdir(), 'syncular-wal-contract-'));
  const path = join(directory, 'replica.sqlite');
  const writer = open(path);
  let reader: ClientDatabase | undefined;
  let writerOpen = true;
  try {
    eq(
      writer.query('PRAGMA journal_mode')[0]?.journal_mode,
      'wal',
      'persistent WAL mode',
    );
    assert(
      Number(writer.query('PRAGMA synchronous')[0]?.synchronous) >= 2,
      'FULL durability retained',
    );
    writer.exec('CREATE TABLE durable (id INTEGER PRIMARY KEY, value TEXT)');
    writer.transaction(() =>
      writer.exec("INSERT INTO durable VALUES (1, 'before')"),
    );
    reader = open(path);
    reader.transaction(() => {
      eq(
        reader?.query('SELECT value FROM durable')[0]?.value,
        'before',
        'initial reader snapshot',
      );
      writer.transaction(() =>
        writer.exec("UPDATE durable SET value = 'after' WHERE id = 1"),
      );
      eq(
        reader?.query('SELECT value FROM durable')[0]?.value,
        'before',
        'reader snapshot remains atomic',
      );
    });
    eq(
      reader.query('SELECT value FROM durable')[0]?.value,
      'after',
      'reader sees next transaction',
    );
    try {
      writer.transaction(() => {
        writer.exec("UPDATE durable SET value = 'rolled back' WHERE id = 1");
        throw new Error('injected rollback');
      });
    } catch {
      /* Verify the surviving value below. */
    }
    reader.close();
    reader = undefined;
    writer.close();
    writerOpen = false;
    const reopened = open(path);
    try {
      eq(
        reopened.query('SELECT value FROM durable')[0]?.value,
        'after',
        'durable reopen excludes rollback',
      );
    } finally {
      reopened.close();
    }
  } finally {
    reader?.close();
    if (writerOpen) writer.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Serialize a tiny source database to bytes for the image-import test. */
function buildImage(open: (path?: string) => ClientDatabase): Uint8Array {
  const dir = mkdtempSync(join(tmpdir(), 'syncular-contract-'));
  const path = join(dir, 'src.db');
  try {
    const src = open(path);
    src.exec('CREATE TABLE src (id TEXT, v TEXT)');
    src.exec("INSERT INTO src VALUES ('a', 'one'), ('b', 'two')");
    src.close();
    return new Uint8Array(readFileSync(path));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
