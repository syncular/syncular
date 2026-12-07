import { expect, test } from 'bun:test';
import { openWasmDatabase } from '../src/wasm-database';

test('repeated statements bind fresh parameters and return fresh rows', async () => {
  const db = await openWasmDatabase();
  db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT NOT NULL)');
  for (let i = 1; i <= 3; i++) {
    db.exec('INSERT INTO t(id,v) VALUES(?,?)', [i, `v${i}`]);
  }
  for (let i = 1; i <= 3; i++) {
    expect(db.query('SELECT v FROM t WHERE id=?', [i])).toEqual([
      { v: `v${i}` },
    ]);
  }
  expect(db.query('SELECT COUNT(*) AS n FROM t')).toEqual([{ n: 3 }]);
  db.close();
});

test('a failed statement leaves its cached statement reusable', async () => {
  const db = await openWasmDatabase();
  db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT NOT NULL)');
  const insert = 'INSERT INTO t(id,v) VALUES(?,?)';
  expect(() => db.exec(insert, [1, null])).toThrow();
  db.exec(insert, [1, 'ok']);
  expect(db.query('SELECT v FROM t')).toEqual([{ v: 'ok' }]);
  db.close();
});

test('SQL without parameters may hold several statements', async () => {
  const db = await openWasmDatabase();
  db.exec('CREATE TABLE a(x); CREATE TABLE b(y); INSERT INTO b VALUES(2);');
  expect(db.query('SELECT y FROM b')).toEqual([{ y: 2 }]);
  expect(db.query('SELECT name FROM sqlite_master ORDER BY name')).toEqual([
    { name: 'a' },
    { name: 'b' },
  ]);
  db.close();
});

test('exec steps through discarded results and binds boolean parameters', async () => {
  const db = await openWasmDatabase();
  try {
    db.exec('CREATE TABLE t(x INTEGER)');
    db.exec('INSERT INTO t VALUES (?), (?) RETURNING x', [false, true]);
    expect(db.query('SELECT x, typeof(x) AS type FROM t ORDER BY x')).toEqual([
      { x: 0, type: 'integer' },
      { x: 1, type: 'integer' },
    ]);
    const sql =
      'SELECT CASE WHEN x THEN abs(-9223372036854775808) ELSE 0 END FROM t';
    expect(() => db.exec(sql)).toThrow('integer overflow');
    expect(() => db.exec(`${sql} WHERE x >= ?`, [false])).toThrow(
      'integer overflow',
    );
  } finally {
    db.close();
  }
});

test('a read-only query allows leading empty statements', async () => {
  const db = await openWasmDatabase();
  try {
    expect(db.queryReadOnly('; SELECT ? AS n', [1])).toEqual([{ n: 1 }]);
    expect(db.queryReadOnly('; -- comment\nSELECT 2 AS n')).toEqual([{ n: 2 }]);
    expect(() => db.queryReadOnly('; SELECT 1; SELECT 2')).toThrow(
      'one statement per call',
    );
  } finally {
    db.close();
  }
});

test('a full statement cache evicts only the oldest statement', async () => {
  const db = await openWasmDatabase();
  try {
    for (let i = 0; i <= 128; i++) {
      expect(db.query(`SELECT ${i} AS n WHERE ?`, [1])).toEqual([{ n: i }]);
    }
    expect(
      db.query(
        "SELECT count(*) AS n FROM sqlite_stmt WHERE sql LIKE 'SELECT % AS n WHERE ?'",
      ),
    ).toEqual([{ n: 128 }]);
    expect(
      db.query("SELECT sql FROM sqlite_stmt WHERE sql='SELECT 0 AS n WHERE ?'"),
    ).toEqual([]);
    expect(db.query('SELECT 0 AS n WHERE ?', [1])).toEqual([{ n: 0 }]);
  } finally {
    db.close();
  }
});

test('sqlite-wasm meets the SQLite 3.38 floor of the TypeScript core', async () => {
  const db = await openWasmDatabase();
  const [major = 0, minor = 0] = String(
    db.query('SELECT sqlite_version() AS v')[0]?.v,
  )
    .split('.')
    .map(Number);
  expect(major > 3 || (major === 3 && minor >= 38)).toBe(true);
  expect(db.query(`SELECT '["a","b"]'->>1 AS v`)).toEqual([{ v: 'b' }]);
  db.close();
});

test('a memory database spends no time in OPFS file calls (§7.7)', async () => {
  const db = await openWasmDatabase();
  db.exec('CREATE TABLE t(id INTEGER PRIMARY KEY)');
  db.transaction(() => db.exec('INSERT INTO t(id) VALUES(?)', [1]));
  expect(db.fileIo).toEqual({ ms: 0, calls: 0 });
  db.close();
});
