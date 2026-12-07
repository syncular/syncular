import { classifySqliteFailure } from './errors';

/**
 * Storage abstraction: the client core runs on any SQLite that
 * implements this minimal synchronous surface. Tests use bun:sqlite
 * (`./bun-database`); browsers use sqlite-wasm + OPFS (`./wasm-database`).
 * Methods are synchronous because both backends execute synchronously once
 * open — only opening a database is async, which lives in the factories.
 */
export type SqlValue = string | number | bigint | boolean | Uint8Array | null;

/** Bind booleans as integers on the native JavaScript SQLite adapters. */
export function coerceParams(
  params: readonly SqlValue[],
): readonly Exclude<SqlValue, boolean>[] {
  for (let i = 0; i < params.length; i++) {
    if (typeof params[i] === 'boolean')
      return params.map((value) =>
        typeof value === 'boolean' ? Number(value) : value,
      );
  }
  return params as readonly Exclude<SqlValue, boolean>[];
}

export type SqlRow = Record<string, SqlValue>;

/**
 * RFC 0005: a second database file in this database's own storage scope (the
 * same on-disk directory, or the same OPFS SAH pool directory). Used to keep
 * the previous-version container off the connection `query()` and unaware code
 * use. The read guarantee is narrow: an older client's ordinary query
 * connection does not attach this file, so no SQL it runs can reach the
 * container. It is NOT protection against arbitrary same-origin access and NOT
 * protection against native filesystem access.
 */
export interface SiblingDatabase {
  /** The open connection; the caller closes it before removal. */
  readonly database: ClientDatabase;
  /** Close the handle. A live handle blocks physical removal. */
  close(): void;
  /** Best-effort physical removal of the backing file. Close the handle first. */
  removeFile(): void;
}

/**
 * The local SQLite connection the client core runs on. It must be SQLite 3.38
 * or newer: the core reads JSON through the `->>` operator and runs no version
 * check. The shipped bun:sqlite, node:sqlite and sqlite-wasm adapters meet it.
 */
export interface ClientDatabase {
  /** Execute a single statement (no result rows). */
  exec(sql: string, params?: readonly SqlValue[]): void;
  /** Execute a single statement and return its rows as objects. */
  query(sql: string, params?: readonly SqlValue[]): SqlRow[];
  /**
   * The raw-SQL tier behind `client.query()`: prepare `sql` through
   * `prepareReadOnly`, then return the statement's rows.
   */
  queryReadOnly(sql: string, params?: readonly SqlValue[]): SqlRow[];
  /**
   * Run `fn` atomically. Nested calls are savepoints: an inner failure
   * rolls back only the inner scope.
   */
  transaction<T>(fn: () => T): T;
  /**
   * Optional sqlite-image capability (SPEC §5.3): expose `bytes` as an
   * attached read-only database schema named `alias` for the duration of
   * `fn`, awaiting its result before detaching. No transaction spans its awaits.
   * Presence of this method is what makes the client
   * advertise `accept` bit 2 (§4.2). MUST be called outside any open
   * transaction (SQLite cannot ATTACH inside one); `fn` may open its own.
   */
  withSqliteImage?<T>(
    bytes: Uint8Array,
    alias: string,
    fn: () => T | Promise<T>,
  ): Promise<T>;
  /**
   * RFC 0005: open (creating on demand) the named sibling database file.
   * `undefined` means the host provides no sibling capability, which makes the
   * previous-version feature unavailable there. The NAME is code-derived and is
   * not persisted in the replica database (data minimisation; not a security
   * control).
   */
  openSibling?(name: string): SiblingDatabase | undefined;
  /** RFC 0005: non-creating existence probe for {@link openSibling}. */
  siblingExists?(name: string): boolean;
  /**
   * §7.7: running total of milliseconds spent in, and calls made to, the
   * storage file layer. Only the browser binding measures it.
   */
  readonly fileIo?: { readonly ms: number; readonly calls: number };
  close(): void;
}

/** Attach-schema aliases are code-chosen, never user input — enforce it. */
export function assertImageAlias(alias: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) {
    throw new Error(`invalid sqlite-image alias ${JSON.stringify(alias)}`);
  }
}

/**
 * Savepoint-based transaction helper shared by database implementations.
 * `run` executes a parameterless statement.
 */
export function runTransaction<T>(
  depthHolder: { depth: number; aborted?: { error: unknown } },
  run: (sql: string) => void,
  fn: () => T,
): T {
  const depth = depthHolder.depth;
  if (depth === 0) delete depthHolder.aborted;
  else if (depthHolder.aborted) throw depthHolder.aborted.error;
  const savepoint = `syncular_sp_${depth}`;
  if (depth === 0) run('BEGIN');
  else run(`SAVEPOINT ${savepoint}`);
  depthHolder.depth = depth + 1;
  try {
    const result = fn();
    const aborted = depthHolder.aborted as { error: unknown } | undefined;
    if (aborted) throw aborted.error;
    depthHolder.depth = depth;
    if (depth === 0) run('COMMIT');
    else run(`RELEASE ${savepoint}`);
    return result;
  } catch (caught) {
    const aborted = depthHolder.aborted as { error: unknown } | undefined;
    const error = aborted?.error ?? caught;
    depthHolder.depth = depth;
    try {
      if (depth === 0) run('ROLLBACK');
      else {
        run(`ROLLBACK TO ${savepoint}`);
        run(`RELEASE ${savepoint}`);
      }
    } catch (rollbackError) {
      // SQLite can end the whole transaction after SQLITE_FULL or SQLITE_IOERR.
      // Poison remaining nested scopes until the outer owner unwinds.
      depthHolder.aborted = { error };
      if (error instanceof Error && !('rollbackError' in error)) {
        Object.defineProperty(error, 'rollbackError', { value: rollbackError });
      }
    }
    throw classifySqliteFailure(error).error;
  }
}
