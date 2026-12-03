import { DecryptError, definedObject } from '@syncular/core';
import type { RealtimeState } from './diagnostics';
import { WORKER_FAILED_CODE, type WorkerErrorShape } from './worker-protocol';

/** A persistent local store is temporarily owned by another live engine. */
export const STORAGE_BUSY_CODE = 'client.storage_busy';

/**
 * Another tab took this engine's persistent store with `takeOver()`; the
 * engine closed the store and refuses every further statement.
 */
export const STORAGE_FENCED_CODE = 'client.storage_fenced';

/** The runtime cannot provide the storage APIs Syncular requires. */
export const STORAGE_UNAVAILABLE_CODE = 'client.storage_unavailable';

/** A local read hit SQLITE_CORRUPT or SQLITE_NOTADB (SPEC §7.5). */
export const STORAGE_CORRUPT_CODE = 'client.storage_corrupt';

/** Local SQLite storage has no space for the write. */
export const STORAGE_FULL_CODE = 'client.storage_full';

/** A local read hit SQLITE_IOERR (SPEC §7.5). */
export const STORAGE_IO_CODE = 'client.storage_io';

/** SPEC §8.8: a round under `realtimePolicy: 'required'` found no socket. */
export const REALTIME_UNAVAILABLE_CODE = 'sync.realtime_unavailable';

/** SPEC §8.8: a connected socket ended without a deliberate disconnect. */
export const REALTIME_LOST_CODE = 'client.realtime_lost';

export function isHeaderRefusalCause(code: unknown): code is string {
  return (
    typeof code === 'string' &&
    code.length <= 64 &&
    /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(code)
  );
}

/** Throw from a header source to refuse with an optional fixed cause code. */
export class HeaderRefusal extends Error {
  readonly #code: string | undefined;

  constructor(cause?: string) {
    super('the header source refused the request');
    if (cause !== undefined && !isHeaderRefusalCause(cause))
      throw invalidRequest('invalid header refusal cause code');
    this.#code = cause;
  }

  /** Read the validated cause, if the source threw a header refusal. */
  static causeOf(error: unknown): string | undefined {
    if (typeof error === 'object' && error !== null && #code in error)
      return error.#code;
  }
}

/**
 * Client-side errors. Protocol codes from the SPEC.md §10 catalog are surfaced
 * unchanged. Host/runtime-only conditions may use the separate `client.*`
 * namespace and never travel on the wire.
 */
export class ClientSyncError extends Error {
  override readonly name: string = 'ClientSyncError';
  readonly code: string;
  readonly retryable: boolean;
  readonly details: Readonly<Record<string, unknown>> | undefined;
  /** §10.1 `recommendedAction` from an authenticated HTTP error body. */
  readonly recommendedAction: string | undefined;

  constructor(
    code: string,
    message: string,
    retryable = false,
    details?: Readonly<Record<string, unknown>>,
    recommendedAction?: string,
  ) {
    super(message);
    this.code = code;
    this.retryable = retryable;
    this.details = details;
    this.recommendedAction = recommendedAction;
  }
}

/** `sync.local_corrupt`: persisted local state this client cannot read. */
export function projectionUnknown(name: string): never {
  throw new ClientSyncError(
    'client.projection_unknown',
    'unknown local projection',
    false,
    { name },
  );
}

export function localStateCorrupt(message: string): ClientSyncError {
  return new ClientSyncError('sync.local_corrupt', message);
}

/** Shared invalid-request construction for client validators and transport guards. */
export function invalidRequest(
  message: string,
  retryable = false,
  details?: Readonly<Record<string, unknown>>,
): ClientSyncError {
  return new ClientSyncError(
    'sync.invalid_request',
    message,
    retryable,
    details,
  );
}

/** Shared retryable `sync.transport_failed` construction for client transports. */
export function transportFailed(
  message: string,
  details?: Readonly<Record<string, unknown>>,
): ClientSyncError {
  return new ClientSyncError('sync.transport_failed', message, true, details);
}

/**
 * SPEC §7.5: the latest sync attempt failed while a live query still waited
 * for its required coverage. `code` is the attempt's static progress error
 * code; `attempt` is the progress attempt that failed. `retryable` is true when
 * the client scheduled a background retry for the attempt, and `retryDelayMs`
 * is that retry's delay from the failure; a non-retryable failure has no
 * delay and no automatic next attempt. The query returns to waiting when the
 * next attempt starts.
 */
export class SyncRoundFailedError extends ClientSyncError {
  override readonly name = 'SyncRoundFailedError';
  readonly attempt: number;
  readonly retryDelayMs: number | undefined;

  constructor(code: string, attempt: number, retryDelayMs: number | undefined) {
    super(
      code,
      'the sync round failed before the query coverage completed',
      retryDelayMs !== undefined,
    );
    this.attempt = attempt;
    this.retryDelayMs = retryDelayMs;
  }
}

/**
 * SPEC §8.8: the `required` realtime policy refused a round because the
 * socket is not connected. `state` is the availability state that refused
 * (`connecting`, `lost`, `refused`, or `disconnected`), `reasonCode` is the
 * stable code behind a `lost` or `refused` state, and `retryDelayMs` is the
 * delay of the background retry intent the client scheduled with this throw.
 */
export class RealtimeUnavailableError extends ClientSyncError {
  override readonly name = 'RealtimeUnavailableError';
  readonly state: RealtimeState;
  readonly reasonCode: string | undefined;
  readonly retryDelayMs: number;

  constructor(
    state: RealtimeState,
    reasonCode: string | undefined,
    retryDelayMs: number,
  ) {
    super(
      REALTIME_UNAVAILABLE_CODE,
      'realtime is required and the realtime socket is not connected',
      true,
    );
    this.state = state;
    this.reasonCode = reasonCode;
    this.retryDelayMs = retryDelayMs;
  }
}

function sqliteRollbackFailure(error: unknown) {
  return {
    message: error instanceof Error ? error.message : String(error),
    sqliteCode: classifySqliteFailure(error).sqliteCode,
  };
}

/**
 * SPEC §7.5: classify a local SQLite read failure by the numeric result code
 * the driver exposes (bun:sqlite `errno`, node:sqlite `errcode`, sqlite-wasm
 * `resultCode`), never by message text. `error` is what the read throws: a
 * stable `ClientSyncError` for corruption or I/O failure, otherwise the
 * original value. The OPFS binding sets `vfsErrorName` on a failure whose
 * sync access handle threw a DOMException: `QuotaExceededError` is a full
 * store whatever SQLite code the VFS returned.
 */
export function classifySqliteFailure(error: unknown): {
  readonly sqliteCode: number | undefined;
  readonly code:
    | typeof STORAGE_CORRUPT_CODE
    | typeof STORAGE_FULL_CODE
    | typeof STORAGE_IO_CODE
    | typeof STORAGE_BUSY_CODE
    | undefined;
  readonly error: unknown;
} {
  if (error instanceof ClientSyncError) {
    const sqliteCode = error.details?.sqliteCode;
    let retained = error;
    if (
      'rollbackError' in error &&
      error.details?.rollbackFailure === undefined
    ) {
      const rollback = error.rollbackError;
      retained = new ClientSyncError(
        error.code,
        error.message,
        error.retryable,
        {
          ...error.details,
          rollbackFailure: sqliteRollbackFailure(rollback),
        },
        error.recommendedAction,
      );
      Object.defineProperty(retained, 'cause', { value: error });
    }
    return {
      sqliteCode: typeof sqliteCode === 'number' ? sqliteCode : undefined,
      code:
        error.code === STORAGE_FULL_CODE ||
        error.code === STORAGE_IO_CODE ||
        error.code === STORAGE_CORRUPT_CODE ||
        error.code === STORAGE_BUSY_CODE
          ? error.code
          : undefined,
      error: retained,
    };
  }
  const sqliteCode =
    error instanceof Error
      ? error.name === 'SQLiteError' &&
        'errno' in error &&
        typeof error.errno === 'number'
        ? error.errno
        : 'errcode' in error && typeof error.errcode === 'number'
          ? error.errcode
          : error.name === 'SQLite3Error' &&
              'resultCode' in error &&
              typeof error.resultCode === 'number'
            ? error.resultCode
            : undefined
      : undefined;
  const vfsErrorName =
    error instanceof Error &&
    'vfsErrorName' in error &&
    typeof error.vfsErrorName === 'string'
      ? error.vfsErrorName
      : undefined;
  const primary =
    sqliteCode === undefined
      ? undefined
      : vfsErrorName === 'QuotaExceededError'
        ? 13
        : sqliteCode & 0xff;
  const code =
    primary === 13
      ? STORAGE_FULL_CODE
      : primary === 10
        ? STORAGE_IO_CODE
        : primary === 11 || primary === 26
          ? STORAGE_CORRUPT_CODE
          : primary === 5 || primary === 6
            ? STORAGE_BUSY_CODE
            : undefined;
  if (code === undefined) return { sqliteCode, code, error };
  const rollback =
    error instanceof Error && 'rollbackError' in error
      ? error.rollbackError
      : undefined;
  const failure = new ClientSyncError(
    code,
    primary === 13
      ? 'local SQLite storage is full'
      : primary === 10
        ? 'local SQLite storage I/O failed'
        : code === STORAGE_BUSY_CODE
          ? 'local SQLite storage is busy'
          : 'local SQLite storage is corrupt',
    code === STORAGE_BUSY_CODE,
    {
      sqliteCode,
      sqliteMessage: error instanceof Error ? error.message : String(error),
      ...(vfsErrorName !== undefined ? { vfsErrorName } : {}),
      ...(rollback !== undefined
        ? {
            rollbackFailure: sqliteRollbackFailure(rollback),
          }
        : {}),
    },
  );
  Object.defineProperty(failure, 'cause', { value: error });
  return { sqliteCode, code, error: failure };
}

/** A stable error identity: lowercase dotted segments, at most 96 chars. */
export function isStableCode(code: string): boolean {
  return code.length <= 96 && /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)+$/.test(code);
}

/**
 * The structured-clone form of a failure that crosses a Worker or tab
 * boundary. Any error carrying a stable `code` (a `ClientSyncError` or a
 * `@syncular/core` error such as `DecryptError`) keeps its
 * code, `retryable` and details (SPEC §5.11); only an uncoded failure
 * becomes `client.worker_failed`.
 */
export function toErrorShape(caught: unknown): WorkerErrorShape {
  const error = classifySqliteFailure(caught).error;
  if (
    error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string' &&
    isStableCode(error.code)
  ) {
    const details =
      error instanceof ClientSyncError || error instanceof DecryptError
        ? error.details
        : undefined;
    return definedObject({
      code: error.code,
      message: error.message,
      retryable: 'retryable' in error && error.retryable === true,
      details,
    });
  }
  return {
    code: WORKER_FAILED_CODE,
    message: error instanceof Error ? error.message : String(error),
    retryable: false,
  };
}
