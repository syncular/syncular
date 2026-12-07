/**
 * `ClientDatabase` on @sqlite.org/sqlite-wasm. Two modes, no ladder between
 * them:
 *
 * - `openPersistentWasmDatabase(name)` — THE reload-persistent browser mode:
 *   OPFS via the `opfs-sahpool` VFS, restricted to Web Worker contexts
 *   because the whole client core runs in a worker by design. SAHPool
 *   needs **no COOP/COEP headers and no SharedArrayBuffer** (it is built
 *   on `FileSystemSyncAccessHandle`, not the Atomics-based `opfs` VFS
 *   proxy — the COOP/COEP requirement documented by sqlite-wasm applies
 *   only to `oo1.OpfsDb`, which this binding no longer uses). Browsers
 *   without OPFS are unsupported (support floor ~2023+): the factory
 *   fails loud. Never IndexedDB, never a silent in-memory fallback. The
 *   browser's separate origin-eviction policy is exposed from the root package
 *   by `checkBrowserStoragePersistence` and
 *   `requestBrowserStoragePersistence`.
 * - `openWasmDatabase()` — EXPLICIT ephemeral: an in-memory database for
 *   tests, demos and SSR. Nothing survives a reload, on purpose.
 *
 * A thin binding over the sqlite3 `oo1` API: opening is async (wasm
 * init), everything after is synchronous like every other
 * `ClientDatabase`. Browser-only — exercised by the demo, never imported
 * by bun tests (subpath export `@syncular/client/wasm`).
 */
import { webLocksLeaderLock, type LeaderLease } from './leader-lock';
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import {
  assertImageAlias,
  type ClientDatabase,
  runTransaction,
  type SiblingDatabase,
  type SqlRow,
  type SqlValue,
} from './database';
import {
  ClientSyncError,
  invalidRequest,
  STORAGE_BUSY_CODE,
  STORAGE_FENCED_CODE,
  STORAGE_UNAVAILABLE_CODE,
} from './errors';
import { prepareReadOnly } from './query-guard';

/** Structural view of the sqlite3 oo1 surface this binding uses. */
interface Oo1Database {
  /** Native db handle, used by `sqlite3_deserialize` (§5.3 image import). */
  readonly pointer?: number;
  exec(
    options: { sql: string } & (
      | { rowMode: 'object'; resultRows: SqlRow[] }
      | { rowMode: 'stmt'; callback: () => void }
    ),
  ): unknown;
  prepare(sql: string): Oo1Statement;
  close(): void;
}

interface Oo1Statement {
  readonly pointer?: number;
  readonly columnCount: number;
  isReadOnly(): boolean;
  finalize(): unknown;
  bind(values: readonly unknown[]): unknown;
  step(): boolean;
  get(target: Record<string, unknown>): Record<string, unknown>;
  reset(clearBindings: boolean): unknown;
}

/** Compiled statements one database keeps before evicting the oldest. */
const STATEMENT_CACHE_LIMIT = 128;

interface SahPoolUtil {
  OpfsSAHPoolDb: new (filename: string) => Oo1Database;
  /** RFC 0005: the runtime exposes naming and removal on the pool util. */
  getFileNames(): string[];
  unlink(filename: string): boolean;
  pauseVfs(): unknown;
  unpauseVfs(): Promise<unknown>;
  reserveMinimumCapacity(min: number): Promise<number>;
}

interface SqliteIoMethods {
  installMethod(
    name: 'xCheckReservedLock',
    callback: (file: number, output: number) => number,
  ): unknown;
}

interface Sqlite3Static {
  oo1: {
    DB: new (filename: string, flags?: string) => Oo1Database;
  };
  capi: {
    SQLITE_DESERIALIZE_FREEONCLOSE: number;
    SQLITE_DESERIALIZE_READONLY: number;
    SQLITE_FCNTL_FILE_POINTER: number;
    sqlite3_sql(statement: number | undefined): string;
    sqlite3_file_control(
      db: number,
      schema: string,
      operation: number,
      output: number,
    ): number;
    sqlite3_file: new (pointer: number) => {
      readonly $pMethods: number;
      dispose(): void;
    };
    sqlite3_io_methods: new (pointer: number) => SqliteIoMethods;
    sqlite3_deserialize(
      db: number,
      schema: string,
      data: number,
      dataLength: number,
      bufferLength: number,
      flags: number,
    ): number;
  };
  wasm: {
    allocFromTypedArray(bytes: Uint8Array): number;
    peekPtr(pointer: number): number;
    poke32(pointer: number, value: number): unknown;
    pstack: {
      readonly pointer: number;
      allocPtr(): number;
      restore(pointer: number): void;
    };
  };
  installOpfsSAHPoolVfs(options: {
    name?: string;
    directory?: string;
    initialCapacity?: number;
    forceReinitIfPreviouslyFailed?: boolean;
  }): Promise<SahPoolUtil>;
}

/**
 * Set when another worker took the pool's storage lock. Shared by a database
 * and its siblings: every one of them refuses statements from then on.
 */
interface StorageFence {
  fenced: boolean;
  readonly siblings: Set<WasmClientDatabase>;
}

class WasmClientDatabase implements ClientDatabase {
  readonly #db: Oo1Database;
  readonly #sqlite3: Sqlite3Static;
  /** RFC 0005: present only for a persistent OPFS database. */
  readonly #sah:
    { readonly util: SahPoolUtil; readonly lease: LeaderLease } | undefined;
  readonly #fence: StorageFence | undefined;
  readonly #statements = new Map<string, Oo1Statement>();
  #closed = false;
  #tx = { depth: 0 };
  readonly fileIo = sahFileIo;

  constructor(
    db: Oo1Database,
    sqlite3: Sqlite3Static,
    sah?: { readonly util: SahPoolUtil; readonly lease: LeaderLease },
    fence?: StorageFence,
  ) {
    this.#db = db;
    this.#sqlite3 = sqlite3;
    this.#sah = sah;
    this.#fence = fence;
    // A takeover stole the storage lock. The new owner cannot open the pool
    // while these SAHs are held, so close them before any further statement:
    // the lost lease runs as its own task, never inside a transaction.
    void sah?.lease.lost?.then(() => {
      if (fence === undefined || this.#closed) return;
      fence.fenced = true;
      for (const sibling of fence.siblings) sibling.close();
      this.close();
    });
  }

  #assertOwned(): void {
    if (this.#fence?.fenced === true) {
      throw new ClientSyncError(
        STORAGE_FENCED_CODE,
        'another tab took over this persistent database',
      );
    }
  }

  exec(sql: string, params: readonly SqlValue[] = []): void {
    this.#run(sql, params);
  }

  query(sql: string, params: readonly SqlValue[] = []): SqlRow[] {
    const rows: SqlRow[] = [];
    this.#run(sql, params, rows);
    return rows;
  }

  /**
   * Parameterized SQL (one statement per call, the `ClientDatabase` contract)
   * runs through a compiled statement cached by its SQL text. SQL without
   * parameters may hold several statements and compiles through `exec`.
   *
   * SPEC §7.5: the sahpool VFS turns every sync access handle exception into
   * plain SQLITE_IOERR. A failed statement carries the name of the
   * DOMException the handle threw during this call as `vfsErrorName`; the
   * slot is cleared first, so an earlier call's exception never names a later
   * failure.
   */
  #run(sql: string, params: readonly SqlValue[], rows?: SqlRow[]): void {
    this.#assertOwned();
    sahErrorName = undefined;
    try {
      if (params.length === 0) {
        // A callback makes oo1 drain the first result set and surface late errors.
        this.#db.exec(
          rows
            ? { sql, rowMode: 'object', resultRows: rows }
            : { sql, rowMode: 'stmt', callback: () => {} },
        );
        return;
      }
      let statement = this.#statements.get(sql);
      if (statement === undefined) {
        statement = this.#db.prepare(sql);
        if (this.#statements.size === STATEMENT_CACHE_LIMIT) {
          const oldest = this.#statements.keys().next().value!;
          this.#statements.get(oldest)!.finalize();
          this.#statements.delete(oldest);
        }
        this.#statements.set(sql, statement);
      }
      try {
        // sqlite-wasm binds booleans as 0 and 1 itself.
        statement.bind(params);
        while (statement.step()) rows?.push(statement.get({}) as SqlRow);
      } finally {
        statement.reset(true);
      }
    } catch (error) {
      if (sahErrorName !== undefined && error instanceof Error)
        Object.assign(error, { vfsErrorName: sahErrorName });
      throw error;
    }
  }

  queryReadOnly(sql: string, params: readonly SqlValue[] = []): SqlRow[] {
    this.#assertOwned();
    const statementSql = prepareReadOnly(sql, (sql) => {
      const statement = this.#db.prepare(sql);
      try {
        return [
          sql,
          this.#sqlite3.capi.sqlite3_sql(statement.pointer),
          statement.isReadOnly() && statement.columnCount > 0,
        ] as const;
      } finally {
        statement.finalize();
      }
    });
    return this.query(statementSql, params);
  }

  transaction<T>(fn: () => T): T {
    this.#assertOwned();
    return runTransaction(this.#tx, (sql) => this.exec(sql), fn);
  }

  /**
   * RFC 0005: a second named file on the same SAH pool directory. The pool
   * forbids two live instances per directory and charges two slots per
   * writable database (`.db` plus its `-journal`), which is why the pool
   * keeps at least four. A sibling keeps `DELETE` journaling, so removing its
   * `.db` leaves no journal behind in the pool. Removal is the pool's `unlink`,
   * never OPFS `removeEntry` (the pool stores an opaque entry).
   */
  openSibling(name: string): SiblingDatabase | undefined {
    const sah = this.#sah;
    if (sah === undefined) return undefined;
    const fileName = `/${name}.db`;
    const db = new sah.util.OpfsSAHPoolDb(fileName);
    try {
      configureSahCrashRecovery(db, this.#sqlite3);
    } catch (error) {
      db.close();
      throw error;
    }
    const database = new WasmClientDatabase(
      db,
      this.#sqlite3,
      undefined,
      this.#fence,
    );
    this.#fence?.siblings.add(database);
    return {
      database,
      close: () => database.close(),
      removeFile: () => {
        sah.util.unlink(fileName);
      },
    };
  }

  siblingExists(name: string): boolean {
    const sah = this.#sah;
    if (sah === undefined) return false;
    return sah.util.getFileNames().includes(`/${name}.db`);
  }

  /**
   * §5.3 image import at near-file-copy speed: attach an empty in-memory
   * schema, then `sqlite3_deserialize` the image bytes into it (the
   * documented sqlite-wasm import path — no OPFS round-trip, no SQL-level
   * row shuttling before the chunked INSERT…SELECT statements the caller runs).
   */
  async withSqliteImage<T>(
    bytes: Uint8Array,
    alias: string,
    fn: () => T | Promise<T>,
  ): Promise<T> {
    assertImageAlias(alias);
    const pointer = this.#db.pointer;
    if (pointer === undefined) {
      throw invalidRequest(
        'sqlite-wasm database exposes no native handle for image import',
      );
    }
    const { capi, wasm } = this.#sqlite3;
    this.exec(`ATTACH ':memory:' AS ${alias}`);
    try {
      const data = wasm.allocFromTypedArray(bytes);
      const rc = capi.sqlite3_deserialize(
        pointer,
        alias,
        data,
        bytes.length,
        bytes.length,
        // FREEONCLOSE: sqlite owns the allocation; READONLY: images are
        // immutable inputs (§5.1).
        capi.SQLITE_DESERIALIZE_FREEONCLOSE | capi.SQLITE_DESERIALIZE_READONLY,
      );
      if (rc !== 0) {
        throw invalidRequest(
          `sqlite3_deserialize failed with code ${rc} (§5.3)`,
        );
      }
      return await fn();
    } finally {
      this.exec(`DETACH ${alias}`);
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#fence?.siblings.delete(this);
    // oo1 DB.close() does not finalize prepared statements, and an open one
    // keeps the database file open, so pauseVfs() below would throw.
    this.#statements.forEach((statement) => statement.finalize());
    this.#db.close();
    // DB.close() leaves the SAH pool live. Close siblings first, then pause the
    // VFS without deleting files, before releasing this worker's physical lock.
    this.#sah?.util.pauseVfs();
    this.#closed = true;
    void this.#sah?.lease.release();
  }
}

let sqlite3Init: Promise<Sqlite3Static> | undefined;

function initSqlite3(): Promise<Sqlite3Static> {
  if (sqlite3Init === undefined) {
    const init = sqlite3InitModule as unknown as (config?: {
      print?: (...args: unknown[]) => void;
      printErr?: (...args: unknown[]) => void;
    }) => Promise<unknown>;
    sqlite3Init = init({
      print: () => {},
      printErr: () => {},
    }) as Promise<Sqlite3Static>;
  }
  return sqlite3Init;
}

/**
 * EXPLICIT ephemeral mode: an in-memory sqlite-wasm database. For tests,
 * demos and SSR only — nothing persists. The persistent mode is
 * `openPersistentWasmDatabase` inside a worker; there is no fallback from
 * one to the other.
 */
export async function openWasmDatabase(): Promise<ClientDatabase> {
  const sqlite3 = await initSqlite3();
  return new WasmClientDatabase(new sqlite3.oo1.DB(':memory:', 'c'), sqlite3);
}

export interface PersistentWasmDatabaseOptions {
  /**
   * OPFS directory holding this database's SAH pool (default
   * `.syncular/<name>`). One pool per concurrent user: the sahpool VFS
   * forbids two live instances on the same directory, so two cores on one
   * origin (e.g. the demo's two panes) need distinct names/directories.
   */
  readonly directory?: string;
  /** Initial SAH pool capacity (default 6). An open grows a pool to 4 slots. */
  readonly initialCapacity?: number;
  /**
   * Take the storage lock from the worker that holds it, which fences that
   * worker's database. Its SAHs stay held until it runs again, so the open
   * fails with a retryable `client.storage_busy` until then.
   */
  readonly takeOver?: boolean;
}

function inWorkerContext(): boolean {
  const scope = globalThis as { WorkerGlobalScope?: unknown };
  return (
    typeof scope.WorkerGlobalScope === 'function' &&
    globalThis instanceof (scope.WorkerGlobalScope as new () => object)
  );
}

/** One registered VFS per pool directory, reused across opens. */
const sahPools = new Map<string, Promise<SahPoolUtil>>();

/**
 * Name of the DOMException a sync access handle `write`, `flush` or
 * `truncate` (never `read`) threw during the current statement. The
 * sahpool VFS keeps the exception in private pool state, and SQLite's own
 * `xGetLastError` call consumes it, so the binding observes the handle
 * methods themselves.
 */
let sahErrorName: string | undefined;
let sahErrorsObserved = false;
/**
 * §7.7: time inside, and count of, the sync access handle `read`, `write`,
 * `flush` and `truncate` calls of every pool in this worker. A synchronous
 * transaction runs no other database's statements, so its delta is its own.
 */
const sahFileIo = { ms: 0, calls: 0 };

// SAH pools share an I/O method table within the WASM runtime. Keep the
// installed callback alive for that runtime, including across database closes.
const sahIoMethods = new Map<number, SqliteIoMethods>();

function opfsSahPoolError(error: unknown, directory: string): ClientSyncError {
  const detail = error instanceof Error ? error.message : String(error);
  const normalized = detail.toLowerCase();
  if (
    normalized.includes('missing required opfs apis') ||
    normalized.includes('opfs api is too old')
  ) {
    return new ClientSyncError(
      STORAGE_UNAVAILABLE_CODE,
      `Persistent OPFS storage is unavailable: ${detail}`,
    );
  }
  return new ClientSyncError(
    STORAGE_BUSY_CODE,
    'Another engine holds the OPFS storage directory, or the browser is still releasing it; retry after it closes',
    true,
    { directory, cause: detail },
  );
}

/**
 * Do this before the first SQL statement, when SQLite checks for a hot
 * journal. The SAH-pool callback in sqlite-wasm 3.53 reports a reserved lock
 * unconditionally, which suppresses crash rollback. The pool already excludes
 * other owners; report no competing writer, as the other OPFS VFS does. Keep
 * FULL and the existing database/journal files. Shared by the replica and
 * every RFC 0005 sibling file.
 */
function configureSahCrashRecovery(
  db: Oo1Database,
  sqlite3: Sqlite3Static,
): void {
  const { capi, wasm } = sqlite3;
  const stack = wasm.pstack.pointer;
  try {
    const output = wasm.pstack.allocPtr();
    const filePointer =
      db.pointer !== undefined &&
      capi.sqlite3_file_control(
        db.pointer,
        'main',
        capi.SQLITE_FCNTL_FILE_POINTER,
        output,
      ) === 0 &&
      wasm.peekPtr(output);
    const file = filePointer ? new capi.sqlite3_file(filePointer) : undefined;
    const methodsPointer = file?.$pMethods;
    file?.dispose(); // Borrowed struct view; SQLite still owns the file.
    if (!methodsPointer) {
      throw new ClientSyncError(
        STORAGE_UNAVAILABLE_CODE,
        'Could not configure OPFS crash recovery',
      );
    }
    if (!sahIoMethods.has(methodsPointer)) {
      const methods = new capi.sqlite3_io_methods(methodsPointer);
      methods.installMethod('xCheckReservedLock', (_file, reserved) => {
        wasm.poke32(reserved, 0);
        return 0;
      });
      sahIoMethods.set(methodsPointer, methods);
    }
  } finally {
    wasm.pstack.restore(stack);
  }
}

/**
 * THE reload-persistent browser mode: a named database on OPFS via the
 * `opfs-sahpool` VFS. Worker-context only — not because SAHPool requires
 * it (it uses `FileSystemSyncAccessHandle`, no `Atomics.wait`, and could
 * technically run on the main thread), but because the persistent mode IS
 * whole-core-in-a-worker and
 * this factory enforces that decision. No COOP/COEP headers required.
 *
 * Support floor: no OPFS → a loud `ClientSyncError`, never a fallback. This
 * factory cannot request eviction-resistant origin storage because that API
 * belongs to the page's Window context.
 */
export async function openPersistentWasmDatabase(
  name: string,
  options?: PersistentWasmDatabaseOptions,
): Promise<ClientDatabase> {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) {
    throw invalidRequest(
      `invalid persistent database name ${JSON.stringify(name)}`,
    );
  }
  if (!inWorkerContext()) {
    throw invalidRequest(
      'openPersistentWasmDatabase() must run inside a Web Worker; use the worker handle on the main thread, or openWasmDatabase() for ephemeral state',
    );
  }
  const storage = (
    globalThis as { navigator?: { storage?: { getDirectory?: unknown } } }
  ).navigator?.storage;
  if (typeof storage?.getDirectory !== 'function') {
    throw new ClientSyncError(
      STORAGE_UNAVAILABLE_CODE,
      'Persistent storage requires OPFS, which this browser lacks',
    );
  }
  if (!navigator.locks) {
    throw new ClientSyncError(
      STORAGE_UNAVAILABLE_CODE,
      'Persistent OPFS storage requires Web Locks',
    );
  }
  const directory = (options?.directory ?? `.syncular/${name}`).replace(
    /^\/+|\/+$/g,
    '',
  );
  // The document's leader lease can end before its worker's SAHs close. This
  // worker-owned lock has exactly the same lifetime as the physical pool.
  const storageLock = webLocksLeaderLock();
  const lockName = `syncular-opfs/${directory}`;
  const lease =
    options?.takeOver === true
      ? await storageLock.steal(lockName)
      : await storageLock.acquire(lockName);
  let util: SahPoolUtil | undefined;
  let db: Oo1Database | undefined;
  try {
    const sqlite3 = await initSqlite3();
    const handle = (
      globalThis as {
        FileSystemSyncAccessHandle?: {
          prototype: Record<
            'read' | 'write' | 'flush' | 'truncate',
            (...args: never[]) => unknown
          >;
        };
      }
    ).FileSystemSyncAccessHandle?.prototype;
    if (!sahErrorsObserved && handle !== undefined) {
      sahErrorsObserved = true;
      for (const method of ['read', 'write', 'flush', 'truncate'] as const) {
        const original = handle[method];
        handle[method] = function (this: object, ...args: never[]) {
          const started = performance.now();
          try {
            return Reflect.apply(original, this, args);
          } catch (error) {
            if (method !== 'read' && error instanceof DOMException)
              sahErrorName = error.name;
            throw error;
          } finally {
            sahFileIo.ms += performance.now() - started;
            sahFileIo.calls++;
          }
        };
      }
    }
    let pool = sahPools.get(directory);
    if (pool === undefined) {
      pool = sqlite3
        .installOpfsSAHPoolVfs({
          name: `syncular-sahpool-${directory.replace(/[^A-Za-z0-9]+/g, '-')}`,
          directory,
          forceReinitIfPreviouslyFailed: true,
          initialCapacity: options?.initialCapacity ?? 6,
        })
        .catch((error: unknown) => {
          sahPools.delete(directory);
          throw opfsSahPoolError(error, directory);
        });
      sahPools.set(directory, pool);
    }
    util = await pool;
    await util.unpauseVfs();
    // RFC 0005: the replica's `.db` and kept `-journal` plus a container's
    // `.db` and transient `-journal` take four slots. Exhaustion is a loud
    // `SQLITE_CANTOPEN` ("SAH pool is full"), so a pool created with fewer
    // slots (an earlier floor was three) grows here.
    await util.reserveMinimumCapacity(4);
    db = new util.OpfsSAHPoolDb(`/${name}.db`);
    configureSahCrashRecovery(db, sqlite3);
    const database = new WasmClientDatabase(
      db,
      sqlite3,
      { util, lease },
      { fenced: false, siblings: new Set() },
    );
    // §5.3: a new replica uses 64 KiB pages, because every sync-access-handle
    // call costs the same whatever its size. A database with tables keeps its
    // page size. The page cache holds 64 MiB: SQLite's 2,000 KiB default is
    // 31 such pages, and a cache miss is a sync-access-handle call. A commit
    // truncates the journal instead of deleting it, which saves the pool's
    // flushes of the journal's slot on create, close and delete: four
    // flushes per commit instead of six.
    database.exec('PRAGMA page_size=65536');
    database.exec('PRAGMA cache_size=-65536');
    database.exec('PRAGMA journal_mode=TRUNCATE');
    return database;
  } catch (error) {
    db?.close();
    util?.pauseVfs();
    await lease.release();
    throw error;
  }
}
