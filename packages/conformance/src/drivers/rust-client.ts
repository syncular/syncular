import type {
  DriverQueryFailure,
  DriverRealtimeAvailability,
  DriverSyncProgress,
  DriverTransportGate,
} from '../driver';
/**
 * Rust ClientDriver: spawns the `conformance-shim` binary (the Rust client
 * core on rusqlite, `rust/crates/client`) — one subprocess per
 * `ClientInstance` — and bridges the driver interface over stdio as JSON
 * lines, one request per line, one response per line. Bytes travel as
 * `{ "$bytes": "<lowercase hex>" }`.
 *
 * Transport inversion: the harness owns the sync/downloadSegment/realtime
 * endpoints, so the shim ASKS this bridge for transport (a JSON-line
 * request flowing the other way on the same stdio channel, with its own
 * id space `t<n>`), and realtime traffic flows shim-ward as notifications
 * (no id). Request ids are direction-local, so nested callbacks work.
 *
 * Binary resolution: `SYNCULAR_RUST_CLIENT_BIN` env var, else
 * `rust/target/{debug,release}/conformance-shim`. `ensureRustShim`
 * builds it via cargo when asked to.
 */
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HeaderRefusal } from '@syncular/client';
import {
  MessageStreamScanner,
  REALTIME_TAG_DELTA,
  REALTIME_TAG_ROUND,
  unitId,
} from '@syncular/core';
import { BunSqliteDatabase, SyncError } from '@syncular/server';
import type {
  AttachResult,
  BytesResult,
  ClientCommitOutcome,
  ClientConflict,
  ClientCreateOptions,
  ClientDriver,
  ClientEndpoints,
  ClientInstance,
  ClientMutation,
  ClientPresencePeer,
  ClientRejection,
  ClientRowState,
  ClientUnitState,
  ClientSyncReport,
  ClientSyncResult,
  CodecDriver,
  CodecRoundtrip,
  DriverAdminClient,
  DriverAuth,
  DriverHeaderContext,
  DriverChangeBatch,
  DriverCommitDelivery,
  DriverCommitOutcome,
  DriverEncryptionConfig,
  DriverProjectionInput,
  DriverProjectionPending,
  DriverProjectionWriteResult,
  DriverPreviousVersionAudit,
  DriverPreviousVersionReason,
  DriverPreviousVersionSnapshot,
  DriverRow,
  DriverRowValue,
  DriverSchema,
  DriverSnapshotRead,
  DriverUnitCatchup,
  DriverUnitScopes,
  DriverSyncIntent,
  DriverWindowBase,
  JsonValue,
  LocalAuthorityInstance,
  RealtimeConnectResult,
  RetentionOptions,
  ServerDriver,
  ServerInstance,
  ServerLimitsOptions,
  ServerRowState,
} from '../driver';
import { TransportFault } from '../faults';
import { EndpointError } from '../scenario';
import { bytesToHex, hexToBytes } from '../raw';
import {
  readServerRows,
  remoteTransport,
  toDriverError,
  tsServerDriver,
  withReferenceIndexes,
} from './ts-server';

const RUST_DIR = join(import.meta.dir, '..', '..', '..', '..', 'rust');

/** Resolve the shim binary path (env override, then debug, then release). */
export function rustShimBinaryPath(): string | undefined {
  const fromEnv = process.env.SYNCULAR_RUST_CLIENT_BIN;
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return existsSync(fromEnv) ? fromEnv : undefined;
  }
  for (const profile of ['debug', 'release']) {
    const candidate = join(RUST_DIR, 'target', profile, 'conformance-shim');
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Ensure the shim binary exists; with `build: true`, run
 * `cargo build -p conformance-shim` in `rust` first (one-time cost,
 * gated behind SYNCULAR_RUST_CONFORMANCE=1 in the test wiring).
 */
export function ensureRustShim(options?: { build?: boolean }): string {
  const existing = rustShimBinaryPath();
  if (options?.build !== true) {
    if (existing !== undefined) return existing;
    throw new Error(
      'conformance-shim binary not found — build it with ' +
        '`cargo build -p conformance-shim` in rust or set ' +
        'SYNCULAR_RUST_CLIENT_BIN',
    );
  }
  const result = Bun.spawnSync({
    cmd: ['cargo', 'build', '-p', 'conformance-shim'],
    cwd: RUST_DIR,
    stdout: 'inherit',
    stderr: 'inherit',
  });
  if (result.exitCode !== 0) {
    throw new Error('cargo build -p conformance-shim failed');
  }
  const built = rustShimBinaryPath();
  if (built === undefined) {
    throw new Error('cargo build succeeded but the shim binary is missing');
  }
  return built;
}

// ---------------------------------------------------------------------------
// JSON-lines protocol plumbing
// ---------------------------------------------------------------------------

interface ShimError {
  readonly code?: string;
  readonly message?: string;
  readonly details?: JsonValue;
  readonly retryable?: boolean;
}

interface ShimMessage {
  readonly id?: number | string;
  readonly method?: string;
  readonly params?: Record<string, JsonValue>;
  readonly result?: JsonValue;
  readonly error?: ShimError;
}

const TRACE = process.env.SYNCULAR_SHIM_TRACE === '1';

function errorCodeOf(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return 'transport.failed';
}

function bytesParam(bytes: Uint8Array): JsonValue {
  return { $bytes: bytesToHex(bytes) };
}

function bytesOf(value: JsonValue | undefined, what: string): Uint8Array {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    typeof value.$bytes !== 'string'
  ) {
    throw new Error(`${what}: expected a {"$bytes": hex} value`);
  }
  return hexToBytes(value.$bytes);
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === 'string')
  );
}

function isClientSyncReport(value: unknown): value is ClientSyncReport {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const schemaFloorValid =
    !('schemaFloor' in value) ||
    value.schemaFloor === undefined ||
    (typeof value.schemaFloor === 'object' &&
      value.schemaFloor !== null &&
      !Array.isArray(value.schemaFloor) &&
      (!('requiredSchemaVersion' in value.schemaFloor) ||
        value.schemaFloor.requiredSchemaVersion === undefined ||
        typeof value.schemaFloor.requiredSchemaVersion === 'number') &&
      (!('latestSchemaVersion' in value.schemaFloor) ||
        value.schemaFloor.latestSchemaVersion === undefined ||
        typeof value.schemaFloor.latestSchemaVersion === 'number'));
  const deferredValid =
    !('deferredCommits' in value) ||
    value.deferredCommits === undefined ||
    typeof value.deferredCommits === 'number';
  return (
    deferredValid &&
    'pushed' in value &&
    typeof value.pushed === 'number' &&
    'applied' in value &&
    isStringArray(value.applied) &&
    'rejected' in value &&
    isStringArray(value.rejected) &&
    'retryable' in value &&
    isStringArray(value.retryable) &&
    'conflicts' in value &&
    typeof value.conflicts === 'number' &&
    'commitsApplied' in value &&
    typeof value.commitsApplied === 'number' &&
    'segmentRowsApplied' in value &&
    typeof value.segmentRowsApplied === 'number' &&
    'bootstrapping' in value &&
    isStringArray(value.bootstrapping) &&
    'resets' in value &&
    isStringArray(value.resets) &&
    'revoked' in value &&
    isStringArray(value.revoked) &&
    'failed' in value &&
    isStringArray(value.failed) &&
    schemaFloorValid
  );
}

function parseClientSyncResult(value: JsonValue): ClientSyncResult {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    if (
      'ok' in value &&
      value.ok === true &&
      'report' in value &&
      isClientSyncReport(value.report)
    ) {
      return {
        ok: true,
        report: value.report,
        ...(typeof value.budgetExhausted === 'boolean'
          ? { budgetExhausted: value.budgetExhausted }
          : {}),
      };
    }
    if (
      'ok' in value &&
      value.ok === false &&
      'errorCode' in value &&
      typeof value.errorCode === 'string' &&
      'message' in value &&
      typeof value.message === 'string'
    ) {
      return {
        ok: false,
        errorCode: value.errorCode,
        ...(typeof value.details === 'object' &&
        value.details !== null &&
        !Array.isArray(value.details)
          ? { details: value.details }
          : {}),
        message: value.message,
        ...(typeof value.realtimeState === 'string'
          ? { realtimeState: value.realtimeState }
          : {}),
        ...(typeof value.realtimeReasonCode === 'string'
          ? { realtimeReasonCode: value.realtimeReasonCode }
          : {}),
        ...(typeof value.retryDelayMs === 'number'
          ? { retryDelayMs: value.retryDelayMs }
          : {}),
      };
    }
  }
  throw new Error('sync: malformed conformance-shim result');
}

class ShimProcess {
  readonly #proc: ReturnType<typeof Bun.spawn>;
  readonly #pending = new Map<
    number,
    { resolve: (value: JsonValue) => void; reject: (error: Error) => void }
  >();
  readonly #endpoints: ClientEndpoints | undefined;
  /** §1.1 header source and authentication stand-in of an `auth` client. */
  readonly #auth: DriverAuth | undefined;
  #connection:
    | Awaited<ReturnType<ClientEndpoints['connectRealtime']>>
    | undefined;
  /** §8.7 socket round in flight on the shim's behalf: the host owns
   * the WS-binding seam for the native core (tagging, chunk assembly),
   * mirroring what a native app shell does at its socket layer. */
  #round:
    | {
        readonly scanner: MessageStreamScanner;
        readonly resolve: (bytes: Uint8Array) => void;
        readonly reject: (error: Error) => void;
      }
    | undefined;
  #nextId = 1;
  #buffer = '';
  #closed = false;

  constructor(
    binaryPath: string,
    endpoints?: ClientEndpoints,
    auth?: DriverAuth,
  ) {
    this.#endpoints = endpoints;
    this.#auth = auth;
    this.#proc = Bun.spawn({
      cmd: [binaryPath],
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'inherit',
    });
    void this.#readLoop();
  }

  async #readLoop(): Promise<void> {
    const stdout = this.#proc.stdout;
    if (!(stdout instanceof ReadableStream)) {
      throw new Error('shim stdout is not piped');
    }
    const decoder = new TextDecoder();
    for await (const chunk of stdout as unknown as AsyncIterable<Uint8Array>) {
      this.#buffer += decoder.decode(chunk, { stream: true });
      let index = this.#buffer.indexOf('\n');
      while (index >= 0) {
        const line = this.#buffer.slice(0, index).trim();
        this.#buffer = this.#buffer.slice(index + 1);
        if (line.length > 0) this.#handleLine(line);
        index = this.#buffer.indexOf('\n');
      }
    }
    this.#closed = true;
    for (const [, entry] of this.#pending) {
      entry.reject(new Error('shim process closed its stdout'));
    }
    this.#pending.clear();
  }

  #handleLine(line: string): void {
    if (TRACE) console.error(`shim→host ${line}`);
    let message: ShimMessage;
    try {
      message = JSON.parse(line) as ShimMessage;
    } catch {
      return; // tolerate garbled lines
    }
    if (message.method === 'headersNeeded' && this.#auth !== undefined) {
      // §1.1: the core asks the host's header source; the answer goes back
      // through provideHeaders, which the shim takes off its stdin thread.
      const auth = this.#auth;
      const { requestId, rejected, clientId, round, target } =
        message.params ?? {};
      void Promise.resolve()
        .then(() =>
          auth.headers(
            typeof rejected === 'object' && rejected !== null
              ? (rejected as Record<string, string>)
              : undefined,
            {
              clientId: String(clientId),
              round: typeof round === 'number' ? round : null,
              target: target as DriverHeaderContext['target'],
            },
          ),
        )
        .then(
          (headers) => ({ ...headers }),
          (error: unknown) => {
            const cause = HeaderRefusal.causeOf(error);
            return cause === undefined ? null : { refused: { cause } };
          },
        )
        .then((headers) =>
          this.call('provideHeaders', {
            requestId: requestId ?? null,
            headers,
          }),
        );
      return;
    }
    if (typeof message.method === 'string') {
      // A shim → host transport request (the inversion): answer it.
      void this.#handleShimRequest(
        message.id,
        message.method,
        message.params ?? {},
      );
      return;
    }
    if (typeof message.id === 'number') {
      const entry = this.#pending.get(message.id);
      if (entry === undefined) return;
      this.#pending.delete(message.id);
      if (message.error !== undefined) {
        const error = new Error(message.error.message ?? 'shim error');
        if (message.error.code !== undefined) {
          (error as { code?: string }).code = message.error.code;
        }
        if (message.error.details !== undefined) {
          (error as { details?: JsonValue }).details = message.error.details;
        }
        if (message.error.retryable !== undefined) {
          (error as { retryable?: boolean }).retryable =
            message.error.retryable;
        }
        entry.reject(error);
      } else {
        entry.resolve(message.result ?? null);
      }
    }
  }

  async #handleShimRequest(
    id: number | string | undefined,
    method: string,
    params: Record<string, JsonValue>,
  ): Promise<void> {
    // §1.1 authentication stand-in: a refused header set answers HTTP 401.
    const headers = params.headers;
    if (
      this.#auth !== undefined &&
      typeof headers === 'object' &&
      headers !== null &&
      !Array.isArray(headers) &&
      !this.#auth.accepts(headers as Record<string, string>)
    ) {
      this.#write({
        id,
        error: {
          code: 'sync.auth_required',
          message: 'authentication required',
          details: { httpStatus: 401, retryable: true },
        },
      });
      return;
    }
    try {
      const result = await this.#dispatchEndpoint(method, params);
      this.#write({ id, result });
    } catch (error) {
      this.#write({
        id,
        error: {
          code: errorCodeOf(error),
          message: error instanceof Error ? error.message : String(error),
          // The native HTTP transport folds the server body's `retryable`
          // into the details; a refused blob upload reads it (§5.9.7).
          ...(error instanceof EndpointError
            ? {
                details: {
                  retryable: error.retryable,
                  ...(typeof error.details === 'object' &&
                  error.details !== null
                    ? error.details
                    : {}),
                },
              }
            : {}),
        },
      });
    }
  }

  async #dispatchEndpoint(
    method: string,
    params: Record<string, JsonValue>,
  ): Promise<JsonValue> {
    const endpoints = this.#endpoints;
    if (endpoints === undefined) {
      throw new Error(`no endpoints wired for shim request ${method}`);
    }
    switch (method) {
      case 'sync': {
        const request = bytesOf(params.request, 'sync.request');
        const response = await endpoints.sync(request);
        return { response: bytesParam(response) };
      }
      case 'downloadSegment': {
        const segmentId = params.segmentId;
        const table = params.table;
        const requestedScopesJson = params.requestedScopesJson;
        if (
          typeof segmentId !== 'string' ||
          typeof table !== 'string' ||
          typeof requestedScopesJson !== 'string'
        ) {
          throw new Error('downloadSegment: malformed request');
        }
        const bytes = await endpoints.downloadSegment({
          segmentId,
          table,
          requestedScopesJson,
        });
        return { bytes: bytesParam(bytes) };
      }
      case 'fetchUrl': {
        // §5.4: the URL is the entire grant — nothing else crosses.
        const url = params.url;
        if (typeof url !== 'string') {
          throw new Error('fetchUrl: missing url');
        }
        const fetchSegmentUrl = endpoints.fetchSegmentUrl;
        if (fetchSegmentUrl === undefined) {
          throw new Error('fetchUrl: endpoints have no URL host');
        }
        const bytes = await fetchSegmentUrl(url);
        return { bytes: bytesParam(bytes) };
      }
      case 'blobUpload': {
        const blobId = params.blobId;
        if (typeof blobId !== 'string') {
          throw new Error('blobUpload: missing blobId');
        }
        const bytes = bytesOf(params.bytes, 'blobUpload.bytes');
        const mediaType =
          typeof params.mediaType === 'string' ? params.mediaType : undefined;
        const upload = endpoints.uploadBlob;
        if (upload === undefined) {
          throw new Error('blobUpload: endpoints have no blob upload');
        }
        await upload(blobId, bytes, mediaType);
        return {};
      }
      case 'blobDownload': {
        const blobId = params.blobId;
        if (typeof blobId !== 'string') {
          throw new Error('blobDownload: missing blobId');
        }
        const download = endpoints.downloadBlob;
        if (download === undefined) {
          throw new Error('blobDownload: endpoints have no blob download');
        }
        // §5.9.5 always-issue: inline bytes OR a presigned url arm.
        const result = await download(blobId);
        if (result.kind === 'url') {
          return {
            url: result.url,
            ...(result.urlExpiresAtMs !== undefined
              ? { urlExpiresAtMs: result.urlExpiresAtMs }
              : {}),
          };
        }
        return { bytes: bytesParam(result.bytes) };
      }
      case 'fetchBlobUrl': {
        const url = params.url;
        if (typeof url !== 'string')
          throw new Error('fetchBlobUrl: missing url');
        const fetchUrl = endpoints.fetchBlobUrl;
        if (fetchUrl === undefined) {
          throw new Error('fetchBlobUrl: endpoints have no blob url fetch');
        }
        const bytes = await fetchUrl(url);
        return { bytes: bytesParam(bytes) };
      }
      case 'blobUploadGrant': {
        const blobId = params.blobId;
        if (typeof blobId !== 'string') {
          throw new Error('blobUploadGrant: missing blobId');
        }
        const byteLength = Number(params.byteLength ?? 0);
        const mediaType =
          typeof params.mediaType === 'string' ? params.mediaType : undefined;
        const grantFn = endpoints.uploadBlobGrant;
        if (grantFn === undefined) {
          // No grant capability on the harness ⇒ stream direct (§5.9.3).
          return {};
        }
        const grant = await grantFn(blobId, byteLength, mediaType);
        if (grant.kind === 'url') {
          return {
            url: grant.url,
            ...(grant.urlExpiresAtMs !== undefined
              ? { urlExpiresAtMs: grant.urlExpiresAtMs }
              : {}),
          };
        }
        if (grant.kind === 'present') return { present: true };
        return {};
      }
      case 'blobPutUrl': {
        const url = params.url;
        if (typeof url !== 'string') throw new Error('blobPutUrl: missing url');
        const bytes = bytesOf(params.bytes, 'blobPutUrl.bytes');
        const mediaType =
          typeof params.mediaType === 'string' ? params.mediaType : undefined;
        const put = endpoints.putBlobUrl;
        if (put === undefined) {
          throw new Error('blobPutUrl: endpoints have no blob put url');
        }
        await put(url, bytes, mediaType);
        return {};
      }
      case 'realtimeConnect': {
        this.#connection = await endpoints.connectRealtime({
          onText: (text) => this.#notify('realtimeText', { text }),
          onBinary: (bytes) => this.#routeBinary(bytes),
          onClose: () => this.#failRound('realtime socket closed (§8.7)'),
        });
        return {};
      }
      case 'realtimeSync': {
        // §8.7 socket round for the native core: send the tagged
        // request, assemble the tagged response stream to its END.
        const request = bytesOf(params.request, 'realtimeSync.request');
        const response = await this.#realtimeRound(request);
        return { response: bytesParam(response) };
      }
      case 'realtimeSend': {
        const text = params.text;
        if (typeof text !== 'string') {
          throw new Error('realtimeSend: missing text');
        }
        this.#connection?.send(text);
        return {};
      }
      case 'realtimeClose': {
        this.#connection?.close();
        this.#connection = undefined;
        this.#failRound('realtime disconnected mid-round (§8.7)');
        return {};
      }
      default:
        throw new Error(`unknown shim request method ${method}`);
    }
  }

  /** §8.7 channel-tag routing: round chunks feed the in-flight round's
   * assembler; standalone deltas flow shim-ward untagged (the native
   * core consumes bare SSP2 messages behind its transport seam). */
  #routeBinary(bytes: Uint8Array): void {
    if (bytes.length === 0) return;
    const tag = bytes[0];
    const body = bytes.subarray(1);
    if (tag === REALTIME_TAG_ROUND) {
      const round = this.#round;
      if (round === undefined) return;
      let done: ReturnType<MessageStreamScanner['push']>;
      try {
        done = round.scanner.push(body);
      } catch (error) {
        this.#round = undefined;
        round.reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      if (done === undefined) return;
      this.#round = undefined;
      if (done.excess > 0) {
        round.reject(new Error('response bytes past END (§8.7)'));
        return;
      }
      round.resolve(done.message.slice());
      return;
    }
    if (tag === REALTIME_TAG_DELTA) {
      this.#notify('realtimeBinary', { bytes: bytesParam(body) });
    }
    // Unknown tag: tolerated and ignored (§8.7 closed registry).
  }

  #realtimeRound(request: Uint8Array): Promise<Uint8Array> {
    const connection = this.#connection;
    if (connection === undefined) {
      throw new Error('realtimeSync without a realtime connection');
    }
    return new Promise((resolve, reject) => {
      this.#round = { scanner: new MessageStreamScanner(), resolve, reject };
      const tagged = new Uint8Array(request.length + 1);
      tagged[0] = REALTIME_TAG_ROUND;
      tagged.set(request, 1);
      connection.sendBinary(tagged);
    });
  }

  /**
   * SPEC §8.8 harness-only loss injection: the socket dies underneath the
   * native core. The shim learns about it from the failed next round, which
   * is exactly how a native transport reports a dead socket.
   */
  severRealtime(): void {
    this.#connection?.close();
    this.#connection = undefined;
    this.#failRound('realtime socket lost (§8.7)');
  }

  #failRound(reason: string): void {
    const round = this.#round;
    if (round === undefined) return;
    this.#round = undefined;
    const error = new Error(reason);
    (error as { code?: string }).code = 'sync.transport_failed';
    round.reject(error);
  }

  #notify(method: string, params: Record<string, JsonValue>): void {
    this.#write({ method, params });
  }

  #write(value: unknown): void {
    if (this.#closed) return;
    if (TRACE) console.error(`host→shim ${JSON.stringify(value)}`);
    const stdin = this.#proc.stdin;
    if (typeof stdin === 'object' && stdin !== null && 'write' in stdin) {
      stdin.write(`${JSON.stringify(value)}\n`);
      stdin.flush();
    }
  }

  call(method: string, params: Record<string, JsonValue>): Promise<JsonValue> {
    const id = this.#nextId;
    this.#nextId += 1;
    const promise = new Promise<JsonValue>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
    });
    this.#write({ id, method, params });
    return promise;
  }

  async close(): Promise<void> {
    try {
      await this.call('close', {});
    } catch {
      // the shim may already be gone
    }
    const stdin = this.#proc.stdin;
    if (typeof stdin === 'object' && stdin !== null && 'end' in stdin) {
      stdin.end();
    }
    await this.#proc.exited;
  }
}

// ---------------------------------------------------------------------------
// ClientDriver
// ---------------------------------------------------------------------------

function progressValue(value: JsonValue): DriverSyncProgress {
  const object = asObject(value, 'progress');
  if (
    (object.state !== 'running' &&
      object.state !== 'complete' &&
      object.state !== 'failed') ||
    (object.phase !== 'request' &&
      object.phase !== 'download' &&
      object.phase !== 'import') ||
    typeof object.epoch !== 'string' ||
    typeof object.attempt !== 'number' ||
    typeof object.bytesReceived !== 'number' ||
    typeof object.rowsProcessed !== 'number'
  ) {
    throw new Error('invalid progress snapshot');
  }
  return {
    epoch: object.epoch,
    attempt: object.attempt,
    state: object.state,
    phase: object.phase,
    bytesReceived: object.bytesReceived,
    rowsProcessed: object.rowsProcessed,
    ...(typeof object.unitId === 'string' ? { unitId: object.unitId } : {}),
    ...(typeof object.rowsTotal === 'number'
      ? { rowsTotal: object.rowsTotal }
      : {}),
    ...(typeof object.unitRowsTotal === 'number'
      ? { unitRowsTotal: object.unitRowsTotal }
      : {}),
    ...(typeof object.unitRowsProcessed === 'number'
      ? { unitRowsProcessed: object.unitRowsProcessed }
      : {}),
    ...(typeof object.importWriteMs === 'number'
      ? { importWriteMs: object.importWriteMs }
      : {}),
    ...(typeof object.importCommitMs === 'number'
      ? { importCommitMs: object.importCommitMs }
      : {}),
    ...(typeof object.downloadMs === 'number'
      ? { downloadMs: object.downloadMs }
      : {}),
    ...(typeof object.errorCode === 'string'
      ? { errorCode: object.errorCode }
      : {}),
    ...(typeof object.causeKind === 'string'
      ? { causeKind: object.causeKind }
      : {}),
    ...(typeof object.cause === 'string' ? { cause: object.cause } : {}),
    ...(typeof object.httpStatus === 'number'
      ? { httpStatus: object.httpStatus }
      : {}),
    ...(typeof object.retryDelayMs === 'number'
      ? { retryDelayMs: object.retryDelayMs }
      : {}),
  };
}

function asObject(value: JsonValue, what: string): Record<string, JsonValue> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${what}: expected an object result`);
  }
  return value;
}

/** §7.2.1: a retained sparse operation's presence set is the keys of its
 * `values` map — the only intent metadata that exists. */
function presentKeys(operation: JsonValue): readonly string[] {
  if (
    typeof operation !== 'object' ||
    operation === null ||
    Array.isArray(operation)
  ) {
    return [];
  }
  const values = operation.values;
  if (typeof values !== 'object' || values === null || Array.isArray(values)) {
    return [];
  }
  return Object.keys(values);
}

/** §6.3/§7.5: one durable conflict from the shim's JSON. */
function driverConflictFrom(raw: JsonValue): ClientConflict {
  const conflict = asObject(raw, 'conflict');
  const operation = conflict.operation ?? undefined;
  return {
    clientCommitId: String(conflict.clientCommitId),
    opIndex: Number(conflict.opIndex),
    table: String(conflict.table),
    rowId: String(conflict.rowId),
    code: String(conflict.code),
    serverVersion: Number(conflict.serverVersion),
    serverRow: driverRowOf(conflict.serverRow),
    // §6.3: the rust core serializes the decoded names already.
    conflictColumns: stringListOf(conflict.conflictColumns),
    ...(operation !== undefined
      ? { operation: { present: presentKeys(operation) } }
      : {}),
  };
}

/** §7.5: one durable rejection from the shim's JSON. */
function driverRejectionFrom(raw: JsonValue): ClientRejection {
  const rejection = asObject(raw, 'rejection');
  const operation = rejection.operation ?? undefined;
  return {
    clientCommitId: String(rejection.clientCommitId),
    opIndex: Number(rejection.opIndex),
    code: String(rejection.code),
    retryable: rejection.retryable === true,
    ...(rejection.details !== undefined && rejection.details !== null
      ? { details: detailsOf(rejection.details) }
      : {}),
    ...(operation !== undefined
      ? { operation: { present: presentKeys(operation) } }
      : {}),
  };
}

/** §7.5: the persisted-journal outcome a `known` delivery carries. */
function driverOutcomeFrom(raw: JsonValue): DriverCommitOutcome {
  const outcome = asObject(raw, 'commit outcome');
  const status = outcome.status;
  if (
    status !== 'applied' &&
    status !== 'cached' &&
    status !== 'conflict' &&
    status !== 'rejected' &&
    status !== 'replaced'
  ) {
    throw new Error('snapshotRead: malformed outcome status');
  }
  const results = Array.isArray(outcome.results) ? outcome.results : [];
  const operations = Array.isArray(outcome.operations)
    ? outcome.operations
    : undefined;
  return {
    clientCommitId: String(outcome.clientCommitId),
    status,
    resolution: String(outcome.resolution),
    ...(typeof outcome.replacementClientCommitId === 'string'
      ? { replacementClientCommitId: outcome.replacementClientCommitId }
      : {}),
    results: results.map((rawResult) => {
      const result = asObject(rawResult, 'outcome result');
      if (result.status === 'applied')
        return { status: 'applied' as const, opIndex: Number(result.opIndex) };
      if (result.status === 'conflict')
        return {
          status: 'conflict' as const,
          conflict: driverConflictFrom(result.conflict ?? null),
        };
      return {
        status: 'error' as const,
        rejection: driverRejectionFrom(result.rejection ?? null),
      };
    }),
    ...(operations !== undefined
      ? {
          operations: operations.map((rawOperation) => {
            const operation = asObject(rawOperation, 'outcome operation');
            return {
              op: String(operation.op),
              table: String(operation.table),
              rowId: String(operation.rowId),
              ...(typeof operation.baseVersion === 'number'
                ? { baseVersion: operation.baseVersion }
                : {}),
              present: presentKeys(operation),
            };
          }),
        }
      : {}),
  };
}

/** §7.5: one delivery from the shim's JSON. */
function driverDeliveryFrom(raw: JsonValue): DriverCommitDelivery {
  const delivery = asObject(raw, 'delivery');
  const clientCommitId = String(delivery.clientCommitId);
  if (delivery.status === 'known') {
    return {
      status: 'known',
      clientCommitId,
      outcome: driverOutcomeFrom(delivery.outcome ?? null),
    };
  }
  if (delivery.status === 'pending') {
    return { status: 'pending', clientCommitId };
  }
  return { status: 'unknown', clientCommitId };
}

/** §7.5: one unit catch-up state from the shim's JSON. */
function driverCatchupFrom(raw: JsonValue): DriverUnitCatchup {
  const catchup = asObject(raw, 'unit catchup');
  const id = String(catchup.id);
  if (catchup.state === 'unknown') return { state: 'unknown', id };
  const status = unitStatusOf(catchup.status);
  return {
    state: 'known',
    id,
    status,
    live: catchup.live === true,
    cursor: Number(catchup.cursor),
    hasResumeToken: catchup.hasResumeToken === true,
    bootstrapComplete: catchup.bootstrapComplete === true,
    knownPendingPages: catchup.knownPendingPages === true,
    ...(typeof catchup.reasonCode === 'string'
      ? { reasonCode: catchup.reasonCode }
      : {}),
  };
}

function unitStatusOf(value: JsonValue | undefined): ClientUnitState['status'] {
  if (value !== 'active' && value !== 'revoked' && value !== 'failed')
    throw new Error('malformed unit status');
  return value;
}

function stringMapOf(value: JsonValue | undefined, what: string) {
  return Object.fromEntries(
    Object.entries(asObject(value ?? null, what)).map(([key, entry]) => [
      key,
      String(entry),
    ]),
  );
}

/** §4.1: one `UnitRecord` of the shim (`unit`, `units`). */
function driverUnitFrom(raw: JsonValue): ClientUnitState {
  const unit = asObject(raw, 'unit');
  return {
    id: String(unit.id),
    scopes: stringMapOf(unit.scopes, 'unit scopes'),
    explicit: unit.explicit === true,
    status: unitStatusOf(unit.status),
    ...(typeof unit.cursor === 'number' ? { cursor: unit.cursor } : {}),
    hasResumeToken:
      unit.bootstrapState !== undefined && unit.bootstrapState !== null,
    ...(Array.isArray(unit.echo)
      ? {
          echo: unit.echo.map((entry) => {
            const record = asObject(entry, 'echo record');
            return {
              table: String(record.table),
              status: record.status === 'revoked' ? 'revoked' : 'active',
              scopes: Object.fromEntries(
                Object.entries(
                  asObject(record.scopes ?? null, 'echo scopes'),
                ).map(([key, values]) => [key, stringListOf(values)]),
              ),
            } as const;
          }),
        }
      : {}),
    ...(typeof unit.reasonCode === 'string'
      ? { reasonCode: unit.reasonCode }
      : {}),
  };
}

function stringListOf(value: JsonValue | undefined): readonly string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

const PREVIOUS_VERSION_REASONS: readonly DriverPreviousVersionReason[] = [
  'not-configured',
  'no-previous-descriptor',
  'capture-exceeded-budget',
  'coverage-complete',
  'expired',
  'lease-inactive',
  'scope-revoked',
];

function isPreviousVersionReason(
  value: unknown,
): value is DriverPreviousVersionReason {
  return (
    typeof value === 'string' &&
    (PREVIOUS_VERSION_REASONS as readonly string[]).includes(value)
  );
}

/** Strict decode of the shim's previous-version snapshot — the reply must lie
 * inside the closed shape the core defines (an available read carries a
 * previousVersion and no reason; an unavailable read carries a known reason and
 * no previousVersion). */
function parsePreviousVersionSnapshot(
  value: JsonValue,
): DriverPreviousVersionSnapshot {
  const object = asObject(value, 'previousVersionSnapshot');
  if (
    object.state !== 'previousVersion' ||
    typeof object.available !== 'boolean'
  ) {
    throw new Error('previousVersionSnapshot: malformed state');
  }
  if (typeof object.currentVersion !== 'number') {
    throw new Error('previousVersionSnapshot: malformed currentVersion');
  }
  if (typeof object.truncated !== 'boolean' || !Array.isArray(object.rows)) {
    throw new Error('previousVersionSnapshot: malformed rows');
  }
  if (
    object.previousVersion !== undefined &&
    typeof object.previousVersion !== 'number'
  ) {
    throw new Error('previousVersionSnapshot: malformed previousVersion');
  }
  if (object.reason !== undefined && !isPreviousVersionReason(object.reason)) {
    throw new Error('previousVersionSnapshot: malformed reason');
  }
  if (object.available) {
    if (
      typeof object.previousVersion !== 'number' ||
      object.reason !== undefined
    ) {
      throw new Error(
        'previousVersionSnapshot: available requires previousVersion and no reason',
      );
    }
  } else if (
    object.previousVersion !== undefined ||
    !isPreviousVersionReason(object.reason)
  ) {
    throw new Error(
      'previousVersionSnapshot: unavailable requires a known reason and no previousVersion',
    );
  }
  const rows = object.rows.map((row) => driverRowOf(row));
  return {
    state: 'previousVersion',
    available: object.available,
    ...(typeof object.previousVersion === 'number'
      ? { previousVersion: object.previousVersion }
      : {}),
    currentVersion: object.currentVersion,
    ...(isPreviousVersionReason(object.reason)
      ? { reason: object.reason }
      : {}),
    rows,
    truncated: object.truncated,
  };
}

function parsePreviousVersionAudit(
  value: JsonValue,
): DriverPreviousVersionAudit | undefined {
  if (value === null || value === undefined) return undefined;
  const object = asObject(value, 'previousVersionAudit');
  const incompatible = Array.isArray(object.incompatible)
    ? object.incompatible.map((raw) => {
        const entry = asObject(raw, 'previousVersionAudit.incompatible');
        return {
          commitId: String(entry.commitId),
          table: String(entry.table),
          reason:
            entry.reason === 'unknown-table'
              ? ('unknown-table' as const)
              : entry.reason === 'missing-required-column'
                ? ('missing-required-column' as const)
                : ('unknown-column' as const),
          ...(typeof entry.column === 'string' ? { column: entry.column } : {}),
        };
      })
    : [];
  return {
    v: 1,
    atMs: Number(object.atMs),
    fromVersion: Number(object.fromVersion),
    toVersion: Number(object.toVersion),
    pending: Number(object.pending),
    encodable: Number(object.encodable),
    truncated: object.truncated === true,
    incompatible,
  };
}

function driverRowOf(value: JsonValue | undefined): DriverRow {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return {};
  const out: Record<string, DriverRowValue> = {};
  for (const [key, entry] of Object.entries(value)) {
    out[key] = entry as DriverRowValue;
  }
  return out;
}

/** A statement row must be a JSON object; a malformed reply is rejected, never
 * silently replaced with an empty row. */
function requireDriverRow(value: JsonValue, what: string): DriverRow {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${what}: expected an object row`);
  }
  return driverRowOf(value);
}

/** §4.8: a window base as the shim's JSON. */
function windowBaseJson(base: DriverWindowBase): JsonValue {
  return {
    variable: base.variable,
    ...(base.fixedScopes !== undefined
      ? { fixedScopes: { ...base.fixedScopes } }
      : {}),
  };
}

/** §7.5: parse the response coverage strictly; a malformed descriptor is
 * rejected rather than defaulted. */
function driverCoverageFrom(
  value: JsonValue | undefined,
): DriverSnapshotRead['coverage'] {
  const coverage = asObject(value ?? null, 'snapshotRead coverage');
  const refs = (raw: JsonValue | undefined, what: string) => {
    if (!Array.isArray(raw)) {
      throw new Error(`snapshotRead coverage ${what} is malformed`);
    }
    return raw.map((entry) => {
      const ref = asObject(entry, `coverage ${what} entry`);
      if (typeof ref.baseKey !== 'string' || typeof ref.unit !== 'string') {
        throw new Error(`snapshotRead coverage ${what} entry is malformed`);
      }
      return { baseKey: ref.baseKey, unit: ref.unit };
    });
  };
  if (typeof coverage.complete !== 'boolean') {
    throw new Error('snapshotRead coverage complete is malformed');
  }
  return {
    complete: coverage.complete,
    pending: refs(coverage.pending, 'pending'),
    missing: refs(coverage.missing, 'missing'),
    revoked: refs(coverage.revoked, 'revoked'),
  };
}

/** §6.3.1: the shim already serializes the bounded camelCase detail shape. */
function detailsOf(value: JsonValue): NonNullable<ClientRejection['details']> {
  const raw = asObject(value, 'rejection details');
  const fieldPaths = raw.fieldPaths;
  const references = raw.references;
  return {
    ...(Array.isArray(fieldPaths)
      ? { fieldPaths: fieldPaths.map(String) }
      : {}),
    ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
    ...(typeof raw.requiredAction === 'string'
      ? { requiredAction: raw.requiredAction }
      : {}),
    ...(typeof references === 'object' &&
    references !== null &&
    !Array.isArray(references)
      ? {
          references: Object.fromEntries(
            Object.entries(references).map(([key, entry]) => [
              key,
              String(entry),
            ]),
          ),
        }
      : {}),
  };
}

/** Driver mutations in the command router's JSON form. */
function mutationWire(mutations: readonly ClientMutation[]) {
  return mutations.map((mutation) =>
    mutation.op !== 'delete'
      ? {
          op: mutation.op,
          table: mutation.table,
          values: mutation.values,
          ...(mutation.baseVersion !== undefined
            ? { baseVersion: mutation.baseVersion }
            : {}),
        }
      : {
          op: 'delete',
          table: mutation.table,
          rowId: mutation.rowId,
          ...(mutation.baseVersion !== undefined
            ? { baseVersion: mutation.baseVersion }
            : {}),
        },
  );
}

class RustClientInstance implements ClientInstance {
  readonly #shim: ShimProcess;
  readonly #cleanup: () => void;
  readonly #intents: DriverSyncIntent[] = [];
  #epochEstablished = false;

  constructor(shim: ShimProcess, cleanup: () => void = () => {}) {
    this.#shim = shim;
    this.#cleanup = cleanup;
  }

  async projectionPending(
    name: string,
    limit: number,
  ): Promise<DriverProjectionPending> {
    const result = asObject(
      await this.#shim.call('projectionPending', { name, limit }),
      'projectionPending',
    );
    if (typeof result.epoch !== 'number' || !Array.isArray(result.entries))
      throw new Error('invalid projection pending result');
    return {
      epoch: result.epoch,
      entries: result.entries.map((value) => {
        const { sourceId, token } = asObject(value, 'projection entry');
        if (typeof sourceId !== 'string' || typeof token !== 'number')
          throw new Error('invalid projection entry');
        return { sourceId, token };
      }),
    };
  }

  async writeProjection(
    name: string,
    epoch: number,
    rows: readonly DriverProjectionInput[],
  ): Promise<DriverProjectionWriteResult> {
    const result = asObject(
      await this.#shim.call('writeProjection', {
        name,
        epoch,
        rows: rows.map((row) => ({ ...row })),
      }),
      'writeProjection',
    );
    return {
      written: stringListOf(result.written),
      stale: stringListOf(result.stale),
    };
  }

  async invalidateProjection(
    name: string,
    sourceIds?: readonly string[],
  ): Promise<void> {
    await this.#shim.call('invalidateProjection', {
      name,
      ...(sourceIds === undefined ? {} : { sourceIds: [...sourceIds] }),
    });
  }

  async drainProjectionPending() {
    const { events } = asObject(
      await this.#shim.call('drainProjectionPending', {}),
      'projection events',
    );
    if (!Array.isArray(events)) throw new Error('invalid projection events');
    return events.map((event) => {
      const item = asObject(event, 'projection event');
      if (item.type !== 'projectionPending' || typeof item.name !== 'string')
        throw new Error('invalid projection event');
      return { type: 'projectionPending' as const, name: item.name };
    });
  }

  async purgeLocalData(
    ...[purgeId, targets]: Parameters<ClientInstance['purgeLocalData']>
  ) {
    const { alreadyApplied, purgedRows, droppedCommits } = asObject(
      await this.#shim.call('purgeLocalData', {
        input: { purgeId, targets: [...targets] },
      }),
      'purgeLocalData',
    );
    if (
      typeof alreadyApplied !== 'boolean' ||
      typeof purgedRows !== 'number' ||
      typeof droppedCommits !== 'number'
    )
      throw new Error('invalid local purge result');
    return { alreadyApplied, purgedRows, droppedCommits };
  }

  async rebootstrapLocalData(rebootstrapId: string): Promise<void> {
    await this.#shim.call('rebootstrapLocalData', { input: { rebootstrapId } });
  }

  async subscribe(scopes: DriverUnitScopes): Promise<string> {
    const result = asObject(
      await this.#shim.call('subscribe', { scopes: { ...scopes } }),
      'subscribe',
    );
    return String(result.id);
  }

  async subscribeMany(units: readonly DriverUnitScopes[]): Promise<string[]> {
    const result = asObject(
      await this.#shim.call('subscribeMany', {
        units: units.map((scopes) => ({ ...scopes })),
      }),
      'subscribeMany',
    );
    return stringListOf(result.ids).slice();
  }

  async unsubscribe(id: string): Promise<void> {
    await this.#shim.call('unsubscribe', { id });
  }

  async setWindow(
    base: DriverWindowBase,
    units: readonly string[],
  ): Promise<void> {
    const result = asObject(
      await this.#shim.call('setWindow', {
        base: base as unknown as JsonValue,
        units: units as unknown as JsonValue,
      }),
      'setWindow',
    );
    const intent = (result.effects as { sync?: DriverSyncIntent } | undefined)
      ?.sync;
    if (intent !== undefined) this.#intents.push(intent);
  }

  async windowState(base: DriverWindowBase): Promise<{
    readonly units: readonly string[];
    readonly pending: readonly string[];
    readonly revoked: readonly string[];
  }> {
    const result = await this.#shim.call('windowState', {
      base: base as unknown as JsonValue,
    });
    return result as unknown as {
      readonly units: readonly string[];
      readonly pending: readonly string[];
      readonly revoked: readonly string[];
    };
  }

  async timeWindowSugar(
    createdAtMs: number,
    count: number,
    unit: 'month',
    nowMs: number,
  ): Promise<{ readonly bucket: string; readonly units: readonly string[] }> {
    const result = asObject(
      await this.#shim.call('timeWindowSugar', {
        createdAtMs,
        count,
        unit,
        nowMs,
      }),
      'timeWindowSugar',
    );
    if (typeof result.bucket !== 'string' || !Array.isArray(result.units)) {
      throw new Error('timeWindowSugar: expected bucket and units');
    }
    const units = result.units.map((value) => {
      if (typeof value !== 'string') {
        throw new Error('timeWindowSugar: expected string units');
      }
      return value;
    });
    return { bucket: result.bucket, units };
  }

  async mutate(mutations: readonly ClientMutation[]): Promise<string> {
    const wire = mutationWire(mutations);
    const result = asObject(
      await this.#shim.call('mutate', {
        mutations: wire as JsonValue,
      }),
      'mutate',
    );
    if (typeof result.clientCommitId !== 'string') {
      throw new Error('mutate: shim returned no clientCommitId');
    }
    const intent = (result.effects as { sync?: DriverSyncIntent } | undefined)
      ?.sync;
    if (intent !== undefined) this.#intents.push(intent);
    return result.clientCommitId;
  }

  async replacePendingCommit(
    clientCommitId: string,
    mutations: readonly ClientMutation[],
    replacementClientCommitId: string,
  ): Promise<string> {
    const result = asObject(
      await this.#shim.call('replacePendingCommit', {
        clientCommitId,
        operations: mutationWire(mutations) as JsonValue,
        replacementClientCommitId,
      }),
      'replacePendingCommit',
    );
    return String(result.clientCommitId);
  }

  async patch(
    table: string,
    rowId: string,
    partial: DriverRow,
    baseVersion?: number,
  ): Promise<string> {
    const result = asObject(
      await this.#shim.call('patch', {
        table,
        rowId,
        partial: partial as JsonValue,
        ...(baseVersion !== undefined ? { baseVersion } : {}),
      }),
      'patch',
    );
    if (typeof result.clientCommitId !== 'string') {
      throw new Error('patch: shim returned no clientCommitId');
    }
    const intent = (result.effects as { sync?: DriverSyncIntent } | undefined)
      ?.sync;
    if (intent !== undefined) this.#intents.push(intent);
    return result.clientCommitId;
  }

  async localRevision(): Promise<string> {
    const result = asObject(
      await this.#shim.call('localRevision', {}),
      'localRevision',
    );
    return String(result.revision);
  }

  async statusSnapshot(): Promise<{
    readonly currentSchemaVersion: number;
    readonly outbox: number;
    readonly upgrading: boolean;
    readonly upgradeKeptTables: boolean;
    readonly syncNeeded: boolean;
  }> {
    return (await this.#shim.call('statusSnapshot', {})) as unknown as {
      readonly currentSchemaVersion: number;
      readonly outbox: number;
      readonly upgrading: boolean;
      readonly upgradeKeptTables: boolean;
      readonly syncNeeded: boolean;
    };
  }

  async querySnapshot(
    sql: string,
    params: readonly DriverRowValue[] = [],
    coverage: readonly {
      readonly table: string;
      readonly base: DriverWindowBase;
      readonly units: readonly string[];
    }[] = [],
    owner?: { readonly id: string; readonly tables: readonly string[] },
  ) {
    return (await this.#shim.call('querySnapshot', {
      sql,
      params: params as unknown as JsonValue,
      coverage: coverage as unknown as JsonValue,
      ...(owner !== undefined ? { owner: owner as unknown as JsonValue } : {}),
    })) as unknown as {
      readonly revision: string;
      readonly rows: readonly Record<string, DriverRowValue>[];
      readonly coverage: {
        readonly complete: boolean;
        readonly pending: readonly {
          readonly baseKey: string;
          readonly unit: string;
        }[];
        readonly missing: readonly {
          readonly baseKey: string;
          readonly unit: string;
        }[];
        readonly revoked: readonly {
          readonly baseKey: string;
          readonly unit: string;
        }[];
      };
    };
  }

  async snapshotRead(request: {
    readonly statements: readonly {
      readonly sql: string;
      readonly params?: readonly DriverRowValue[];
    }[];
    readonly coverage?: readonly {
      readonly table: string;
      readonly base: DriverWindowBase;
      readonly units: readonly string[];
    }[];
    readonly units?: readonly string[];
    readonly commitIds?: readonly string[];
    readonly owner?: {
      readonly id: string;
      readonly tables: readonly string[];
    };
  }): Promise<DriverSnapshotRead> {
    const statements: JsonValue[] = request.statements.map((statement) => ({
      sql: statement.sql,
      ...(statement.params !== undefined
        ? { params: [...statement.params] }
        : {}),
    }));
    const coverage: JsonValue[] = (request.coverage ?? []).map((item) => ({
      table: item.table,
      base: windowBaseJson(item.base),
      units: [...item.units],
    }));
    const params: Record<string, JsonValue> = {
      statements,
      coverage,
      units: [...(request.units ?? [])],
      commitIds: [...(request.commitIds ?? [])],
      ...(request.owner !== undefined
        ? {
            owner: {
              id: request.owner.id,
              tables: [...request.owner.tables],
            },
          }
        : {}),
    };
    const result = asObject(
      await this.#shim.call('snapshotRead', params),
      'snapshotRead',
    );
    if (typeof result.revision !== 'string') {
      throw new Error('snapshotRead: malformed revision');
    }
    if (!Array.isArray(result.queries)) {
      throw new Error('snapshotRead: response carries no queries');
    }
    const queries = result.queries.map((rows, index) => {
      if (!Array.isArray(rows)) {
        throw new Error(`snapshotRead: statement ${index} rows are malformed`);
      }
      return rows.map((row) =>
        requireDriverRow(
          Object.fromEntries(
            Object.entries(asObject(row, 'snapshotRead query row')).map(
              ([key, cell]) => [
                key,
                cell !== null &&
                typeof cell === 'object' &&
                !Array.isArray(cell) &&
                typeof cell.$bigint === 'string'
                  ? Number(cell.$bigint)
                  : cell,
              ],
            ),
          ),
          'snapshotRead query row',
        ),
      );
    });
    if (!Array.isArray(result.units)) {
      throw new Error('snapshotRead: response carries no units');
    }
    const units = result.units.map(driverCatchupFrom);
    if (!Array.isArray(result.deliveries)) {
      throw new Error('snapshotRead: response carries no deliveries');
    }
    const deliveries = result.deliveries.map(driverDeliveryFrom);
    return {
      revision: result.revision,
      queries,
      coverage: driverCoverageFrom(result.coverage),
      units,
      deliveries,
    };
  }

  async diagnosticsSnapshot() {
    return (await this.#shim.call('diagnosticsSnapshot', {})) as unknown as {
      readonly replicaCursor: number;
      readonly activeUnits: number;
      readonly units: {
        readonly bootstrapping: number;
        readonly complete: number;
        readonly reset: number;
        readonly revoked: number;
        readonly failed: number;
        readonly reasonCodes: readonly string[];
      };
      readonly queryFailures: readonly DriverQueryFailure[];
      readonly host: DriverRealtimeAvailability;
      readonly lastRound?: {
        readonly status: string;
        readonly epoch: string;
        readonly attempt: number;
        readonly errorCode?: string;
        readonly causeKind?: string;
        readonly cause?: string;
        readonly httpStatus?: number;
      };
    };
  }

  async drainProgress(): Promise<readonly DriverSyncProgress[]> {
    const result = await this.#shim.call('drainProgress', {});
    if (!Array.isArray(result)) throw new Error('invalid progress events');
    return result.map(progressValue);
  }

  async scopesChanged(): Promise<number> {
    const result = await this.#shim.call('scopesChanged', {});
    if (typeof result !== 'number')
      throw new Error('invalid scopesChanged count');
    return result;
  }

  async progressSnapshot(): Promise<DriverSyncProgress | undefined> {
    const result = await this.#shim.call('progressSnapshot', {});
    return result === null ? undefined : progressValue(result);
  }

  async drainChangeBatches(): Promise<readonly DriverChangeBatch[]> {
    const result = asObject(
      await this.#shim.call('drainChangeBatches', {}),
      'drainChangeBatches',
    );
    return (result.batches ?? []) as unknown as DriverChangeBatch[];
  }

  async drainSyncIntents(): Promise<readonly DriverSyncIntent[]> {
    const result = asObject(
      await this.#shim.call('drainSyncIntents', {}),
      'drainSyncIntents',
    );
    return [
      ...this.#intents.splice(0),
      ...((result.intents ?? []) as unknown as DriverSyncIntent[]),
    ];
  }

  async sync(): Promise<ClientSyncResult> {
    const first = parseClientSyncResult(await this.#shim.call('sync', {}));
    if (first.ok && first.report.schemaFloor === undefined) {
      const adopting = !this.#epochEstablished;
      this.#epochEstablished = true;
      // §2.1: the adoption round withholds the outbox; one sync() pushes.
      if (adopting && (first.report.deferredCommits ?? 0) > 0)
        return parseClientSyncResult(await this.#shim.call('sync', {}));
    }
    return first;
  }

  async syncUntilIdle(
    maxRounds?: number,
    timeoutMs?: number,
  ): Promise<ClientSyncResult> {
    const result = await this.#shim.call('syncUntilIdle', {
      ...(maxRounds !== undefined ? { maxRounds } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
    const typed = parseClientSyncResult(result);
    if (typed.ok && typed.report.schemaFloor === undefined) {
      this.#epochEstablished = true;
    }
    return typed;
  }

  async authorityRead(
    requests: Parameters<ClientInstance['authorityRead']>[0],
  ): Promise<import('../driver').DriverAuthorityReadResult> {
    const value = await this.#shim.call('authorityRead', {
      requests: JSON.parse(JSON.stringify(requests)),
    });
    return JSON.parse(JSON.stringify(value));
  }
  async beginSecurityPreflight(): Promise<void> {
    await this.#shim.call('beginSecurityPreflight', {});
  }
  async activateSecurity(encryption?: DriverEncryptionConfig): Promise<void> {
    await this.#shim.call(
      'activateSecurity',
      encryption === undefined
        ? {}
        : {
            encryption: {
              keys: Object.fromEntries(
                Object.entries(encryption.keys).map(([id, key]) => [
                  id,
                  { $bytes: key.$bytes },
                ]),
              ),
              ...(encryption.keyIdColumns !== undefined
                ? { keyIdColumns: { ...encryption.keyIdColumns } }
                : {}),
            },
          },
    );
  }
  async setClock(nowMs: number): Promise<void> {
    await this.#shim.call('setClock', { nowMs });
  }
  async addEncryptionKeys(keys: DriverEncryptionConfig['keys']): Promise<void> {
    await this.#shim.call('addEncryptionKeys', {
      keys: Object.fromEntries(
        Object.entries(keys).map(([id, key]) => [id, { $bytes: key.$bytes }]),
      ),
    });
  }

  async readRows(table: string): Promise<ClientRowState[]> {
    const result = asObject(
      await this.#shim.call('readRows', { table }),
      'readRows',
    );
    return (result.rows ?? []) as unknown as ClientRowState[];
  }

  async commitOutcomes(): Promise<ClientCommitOutcome[]> {
    const result = asObject(
      await this.#shim.call('commitOutcomes', {}),
      'commitOutcomes',
    );
    if (!Array.isArray(result.outcomes))
      throw new Error('sync.invalid_response');
    return result.outcomes.map((raw) => {
      const outcome = asObject(raw, 'commit outcome');
      return {
        clientCommitId: String(outcome.clientCommitId),
        status: String(outcome.status),
        resolution: String(outcome.resolution),
        ...(typeof outcome.replacementClientCommitId === 'string'
          ? { replacementClientCommitId: outcome.replacementClientCommitId }
          : {}),
        ...(Array.isArray(outcome.retainedRows)
          ? {
              retainedRows: outcome.retainedRows.map((raw) => {
                const row = asObject(raw, 'retained row');
                return {
                  table: String(row.table),
                  rowId: String(row.rowId),
                  ...(Array.isArray(row.uniqueConflicts)
                    ? {
                        uniqueConflicts: row.uniqueConflicts.map((raw) => {
                          const conflict = asObject(raw, 'unique conflict');
                          if (!Array.isArray(conflict.columns))
                            throw new Error('sync.invalid_response');
                          return {
                            index: String(conflict.index),
                            columns: conflict.columns.map(String),
                            rowId: String(conflict.rowId),
                            serverRow: driverRowOf(conflict.serverRow),
                            serverVersion: Number(conflict.serverVersion),
                          };
                        }),
                      }
                    : {}),
                  localRow:
                    row.localRow === null ? null : driverRowOf(row.localRow),
                  serverRow:
                    row.serverRow === null ? null : driverRowOf(row.serverRow),
                  serverVersion:
                    row.serverVersion === null
                      ? null
                      : Number(row.serverVersion),
                };
              }),
            }
          : {}),
      };
    });
  }

  async proveCurrentBase(
    clientCommitId: string,
    maxRounds?: number,
  ): ReturnType<ClientInstance['proveCurrentBase']> {
    const delivery = asObject(
      await this.#shim.call('commitDelivery', { clientCommitId }),
      'commitDelivery',
    );
    if (delivery.status !== 'known')
      return { proven: false, reason: 'outcome_unavailable' };
    const outcome = asObject(delivery.outcome ?? null, 'commit outcome');
    const proof = asObject(
      await this.#shim.call('proveCurrentBase', {
        outcome: { clientCommitId, sequence: outcome.sequence ?? null },
        ...(maxRounds === undefined ? {} : { maxRounds }),
      }),
      'proveCurrentBase',
    );
    if (proof.proven !== true)
      return { proven: false, reason: String(proof.reason) };
    if (!Array.isArray(proof.rows)) throw new Error('sync.invalid_response');
    return {
      proven: true,
      rows: proof.rows.map((raw) => {
        const row = asObject(raw, 'retained row');
        return {
          table: String(row.table),
          rowId: String(row.rowId),
          serverRow: row.serverRow === null ? null : driverRowOf(row.serverRow),
          serverVersion:
            row.serverVersion === null ? null : Number(row.serverVersion),
        };
      }),
    };
  }

  async resolveCommitOutcome(
    clientCommitId: string,
    resolution: 'resolved_keep_server' | 'superseded',
    replacementClientCommitId?: string,
  ): Promise<void> {
    await this.#shim.call('resolveCommitOutcome', {
      input: {
        clientCommitId,
        resolution,
        ...(replacementClientCommitId === undefined
          ? {}
          : { replacementClientCommitId }),
      },
    });
  }

  async replaceCommitOutcome(clientCommitId: string): Promise<string> {
    const delivery = asObject(
      await this.#shim.call('commitDelivery', { clientCommitId }),
      'commitDelivery',
    );
    if (delivery.status !== 'known') throw new Error('sync.outcome_not_found');
    const outcome = asObject(delivery.outcome ?? null, 'commit outcome');
    const result = asObject(
      await this.#shim.call('replaceCommitOutcome', {
        clientCommitId,
        sequence: outcome.sequence ?? null,
      }),
      'replaceCommitOutcome',
    );
    return String(result.clientCommitId);
  }

  async conflicts(): Promise<ClientConflict[]> {
    const result = asObject(
      await this.#shim.call('conflicts', {}),
      'conflicts',
    );
    const conflicts = result.conflicts;
    if (!Array.isArray(conflicts)) return [];
    return conflicts.map(driverConflictFrom);
  }

  async rejections(): Promise<ClientRejection[]> {
    const result = asObject(
      await this.#shim.call('rejections', {}),
      'rejections',
    );
    const rejections = result.rejections;
    if (!Array.isArray(rejections)) return [];
    return rejections.map(driverRejectionFrom);
  }

  async pendingCommitIds(): Promise<string[]> {
    const result = asObject(
      await this.#shim.call('pendingCommitIds', {}),
      'pendingCommitIds',
    );
    return (result.ids ?? []) as unknown as string[];
  }

  async pendingCommits(): Promise<readonly unknown[]> {
    const { commits } = asObject(
      await this.#shim.call('pendingCommits', {}),
      'pendingCommits',
    );
    if (!Array.isArray(commits))
      throw new Error('pendingCommits: expected a list');
    return commits;
  }

  async pendingPayloads(): Promise<Uint8Array[]> {
    const result = asObject(
      await this.#shim.call('pendingPayloads', {}),
      'pendingPayloads',
    );
    const payloads = result.payloads;
    if (!Array.isArray(payloads))
      throw new Error('pendingPayloads: expected a list');
    return payloads.map((value) => bytesOf(value, 'pendingPayloads'));
  }

  async unitState(id: string): Promise<ClientUnitState | undefined> {
    const result = asObject(await this.#shim.call('unit', { id }), 'unit');
    return result.unit === null || result.unit === undefined
      ? undefined
      : driverUnitFrom(result.unit);
  }

  async units(): Promise<readonly ClientUnitState[]> {
    const result = asObject(await this.#shim.call('units', {}), 'units');
    if (!Array.isArray(result.units)) throw new Error('units: expected a list');
    return result.units.map(driverUnitFrom);
  }

  async replicaCursor(): Promise<number> {
    const result = asObject(
      await this.#shim.call('diagnosticsSnapshot', {}),
      'diagnosticsSnapshot',
    );
    return Number(result.replicaCursor);
  }

  async schemaFloor(): Promise<ClientSyncReport['schemaFloor'] | undefined> {
    const status = asObject(
      await this.#shim.call('statusSnapshot', {}),
      'statusSnapshot',
    );
    if (status.schemaFloor === null || status.schemaFloor === undefined)
      return undefined;
    const floor = asObject(status.schemaFloor, 'schemaFloor');
    const { requiredSchemaVersion, latestSchemaVersion } = floor;
    if (
      (requiredSchemaVersion !== undefined &&
        typeof requiredSchemaVersion !== 'number') ||
      (latestSchemaVersion !== undefined &&
        typeof latestSchemaVersion !== 'number')
    )
      throw new Error('invalid schema floor snapshot');
    return {
      ...(requiredSchemaVersion === undefined ? {} : { requiredSchemaVersion }),
      ...(latestSchemaVersion === undefined ? {} : { latestSchemaVersion }),
    };
  }

  async leaseState(): Promise<
    | {
        readonly leaseId?: string;
        readonly expiresAtMs?: number;
        readonly errorCode?: string;
      }
    | undefined
  > {
    const status = asObject(
      await this.#shim.call('statusSnapshot', {}),
      'statusSnapshot',
    );
    if (status.leaseState === null || status.leaseState === undefined)
      return undefined;
    const lease = asObject(status.leaseState, 'leaseState');
    const { leaseId, expiresAtMs, errorCode } = lease;
    if (
      (leaseId !== undefined && typeof leaseId !== 'string') ||
      (expiresAtMs !== undefined && typeof expiresAtMs !== 'number') ||
      (errorCode !== undefined && typeof errorCode !== 'string')
    )
      throw new Error('invalid lease snapshot');
    return {
      ...(leaseId === undefined ? {} : { leaseId }),
      ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
      ...(errorCode === undefined ? {} : { errorCode }),
    };
  }

  async setTransportGate(state: DriverTransportGate): Promise<void> {
    await this.#shim.call('setTransportGate', { state });
  }

  async transportGate(): Promise<DriverTransportGate> {
    return (await this.#shim.call('transportGate', {})) as DriverTransportGate;
  }

  async connectRealtime(): Promise<void> {
    await this.#shim.call('connectRealtime', {});
  }

  async disconnectRealtime(): Promise<void> {
    await this.#shim.call('disconnectRealtime', {});
  }

  async loseRealtime(): Promise<void> {
    this.#shim.severRealtime();
  }

  async syncNeeded(): Promise<boolean> {
    return (await this.statusSnapshot()).syncNeeded;
  }

  async setPresence(
    scopeKey: string,
    doc: Record<string, unknown> | null,
  ): Promise<void> {
    await this.#shim.call('setPresence', {
      scopeKey,
      doc: (doc ?? null) as JsonValue,
    });
  }

  async presence(scopeKey: string): Promise<readonly ClientPresencePeer[]> {
    const result = asObject(
      await this.#shim.call('presence', { scopeKey }),
      'presence',
    );
    const peers = Array.isArray(result.peers) ? result.peers : [];
    return peers as unknown as ClientPresencePeer[];
  }

  async upgrading(): Promise<boolean> {
    return (await this.statusSnapshot()).upgrading;
  }

  // -- RFC 0005 previous-version context ------------------------------------

  async previousVersionSnapshot(spec: {
    readonly table: string;
    readonly rowIds?: readonly string[];
    readonly limit?: number;
  }): Promise<DriverPreviousVersionSnapshot> {
    const result = await this.#shim.call('previousVersionSnapshot', {
      table: spec.table,
      ...(spec.rowIds !== undefined
        ? { rowIds: spec.rowIds as unknown as JsonValue }
        : {}),
      ...(spec.limit !== undefined ? { limit: spec.limit } : {}),
    });
    return parsePreviousVersionSnapshot(result);
  }

  async previousVersionAudit(): Promise<
    DriverPreviousVersionAudit | undefined
  > {
    return parsePreviousVersionAudit(
      await this.#shim.call('previousVersionAudit', {}),
    );
  }

  async previousVersionDiscard(): Promise<{
    readonly present: boolean;
    readonly discarded: boolean;
  }> {
    const result = asObject(
      await this.#shim.call('previousVersionDiscard', {}),
      'previousVersionDiscard',
    );
    return {
      present: result.present === true,
      discarded: result.discarded === true,
    };
  }

  /**
   * §7.4.2 "app ships new code": swap the shim's core to a new schema on the
   * SAME in-memory DB (identity, outbox, tables preserved). The §7.4.1
   * marker check drives the wipe/re-bootstrap. Returns `this` — the shim
   * process (and its DB) is unchanged.
   */
  async recreateWithSchema(schema: DriverSchema): Promise<ClientInstance> {
    await this.#shim.call('recreateWithSchema', {
      schema: schema as unknown as JsonValue,
    });
    return this;
  }

  async prepareRound(): Promise<void> {
    await this.#shim.call('prepareRound', {});
  }
  async completeRound(): Promise<ClientSyncResult> {
    return parseClientSyncResult(await this.#shim.call('completeRound', {}));
  }

  async executeStorageSql(sql: string): Promise<void> {
    await this.#shim.call('executeStorageSql', { sql });
  }

  async uploadBlob(
    bytes: Uint8Array,
    options?: { readonly mediaType?: string; readonly name?: string },
  ): Promise<string> {
    const result = asObject(
      await this.#shim.call('uploadBlob', {
        bytes: { $bytes: bytesToHex(bytes) },
        ...(options?.mediaType !== undefined
          ? { mediaType: options.mediaType }
          : {}),
        ...(options?.name !== undefined ? { name: options.name } : {}),
      }),
      'uploadBlob',
    );
    const ref = result.ref as Record<string, JsonValue> | undefined;
    if (
      ref === undefined ||
      ref.blobId === undefined ||
      ref.byteLength === undefined
    ) {
      throw new Error('uploadBlob: shim returned no ref');
    }
    // Canonical BlobRef string (§5.9.1 key order): blobId, byteLength,
    // mediaType?, name?.
    const obj: Record<string, JsonValue> = {
      blobId: ref.blobId,
      byteLength: ref.byteLength,
    };
    if (ref.mediaType !== undefined) obj.mediaType = ref.mediaType;
    if (ref.name !== undefined) obj.name = ref.name;
    return JSON.stringify(obj);
  }

  async fetchBlob(blobIdOrRef: string): Promise<{ $bytes: string }> {
    const result = asObject(
      await this.#shim.call('fetchBlob', { blob: blobIdOrRef }),
      'fetchBlob',
    );
    const blob = result.blob as Record<string, JsonValue> | undefined;
    const bytes = blob?.bytes as { $bytes?: string } | undefined;
    if (bytes?.$bytes === undefined) {
      throw new Error('fetchBlob: shim returned no bytes');
    }
    return { $bytes: bytes.$bytes };
  }

  // §5.10.5 native CRDT: forward to the shim's crdt-yjs commands (the Rust
  // core AUTHORS the edit with yrs and pushes the resulting update). Bytes
  // ride the standard `{"$bytes": hex}` envelope.
  async crdtText(input: {
    readonly table: string;
    readonly rowId: string;
    readonly column: string;
    readonly name?: string;
  }): Promise<string> {
    const result = asObject(
      await this.#shim.call('crdtText', {
        table: input.table,
        rowId: input.rowId,
        column: input.column,
        ...(input.name !== undefined ? { name: input.name } : {}),
      }),
      'crdtText',
    );
    if (typeof result.text !== 'string') {
      throw new Error('crdtText: shim returned no text');
    }
    return result.text;
  }

  async crdtInsertText(input: {
    readonly table: string;
    readonly rowId: string;
    readonly column: string;
    readonly name?: string;
    readonly index: number;
    readonly value: string;
  }): Promise<void> {
    await this.#shim.call('crdtInsertText', {
      table: input.table,
      rowId: input.rowId,
      column: input.column,
      ...(input.name !== undefined ? { name: input.name } : {}),
      index: input.index,
      value: input.value,
    });
  }

  async crdtDeleteText(input: {
    readonly table: string;
    readonly rowId: string;
    readonly column: string;
    readonly name?: string;
    readonly index: number;
    readonly len: number;
  }): Promise<void> {
    await this.#shim.call('crdtDeleteText', {
      table: input.table,
      rowId: input.rowId,
      column: input.column,
      ...(input.name !== undefined ? { name: input.name } : {}),
      index: input.index,
      len: input.len,
    });
  }

  async crdtApplyUpdate(input: {
    readonly table: string;
    readonly rowId: string;
    readonly column: string;
    readonly update: Uint8Array;
  }): Promise<void> {
    await this.#shim.call('crdtApplyUpdate', {
      table: input.table,
      rowId: input.rowId,
      column: input.column,
      update: bytesParam(input.update),
    });
  }

  async close(): Promise<void> {
    await this.#shim.close();
    this.#cleanup();
  }
}

/** Rust client core (rusqlite) behind the stdio shim. */
export const rustClientDriver: ClientDriver = {
  name: 'rust-client(rusqlite)',
  async create(options: ClientCreateOptions): Promise<ClientInstance> {
    const binary = ensureRustShim();
    const shim = new ShimProcess(binary, options.endpoints, options.auth);
    // RFC 0005: retained context lives in a sibling file, so the feature needs
    // a file-backed replica. Only an enabled scenario gets a temp replica; the
    // default stays the shim's in-memory core.
    let dbPath: string | undefined;
    let cleanup: () => void = () => {};
    if (options.previousVersionContext?.enabled === true) {
      const dir = mkdtempSync(join(tmpdir(), 'syncular-conformance-rust-'));
      dbPath = join(dir, 'replica.db');
      cleanup = () => rmSync(dir, { recursive: true, force: true });
    }
    await shim.call('create', {
      clientId: options.clientId,
      ...(options.authorityReads !== undefined
        ? { authorityReads: JSON.parse(JSON.stringify(options.authorityReads)) }
        : {}),
      ...(options.authorityColumns !== undefined
        ? {
            authorityColumns: JSON.parse(
              JSON.stringify(options.authorityColumns),
            ),
          }
        : {}),
      ...(options.securityPreflight !== undefined
        ? { securityPreflight: options.securityPreflight }
        : {}),
      ...(options.transportGate !== undefined
        ? { transportGate: options.transportGate }
        : {}),
      schema: options.schema as unknown as JsonValue,
      ...(options.limits !== undefined
        ? { limits: options.limits as unknown as JsonValue }
        : {}),
      // §5.4: bit-3 capability of the harness endpoint set + the pinned
      // client clock for the urlExpiresAtMs check.
      signedUrls: options.endpoints.fetchSegmentUrl !== undefined,
      ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
      ...(options.auth !== undefined ? { auth: true } : {}),
      ...(options.syncClockStepMs !== undefined
        ? { syncClockStepMs: options.syncClockStepMs }
        : {}),
      // §5.11: forward the encryption keys ({ keys: { keyId: {$bytes} } }).
      ...(options.encryption !== undefined
        ? { encryption: options.encryption as unknown as JsonValue }
        : {}),
      // RFC 0005 D8: the Rust command crate parses this TS-keyed config.
      ...(options.previousVersionContext !== undefined
        ? {
            previousVersionContext:
              options.previousVersionContext as unknown as JsonValue,
          }
        : {}),
      ...(options.retainFailedCommits !== undefined
        ? { retainFailedCommits: options.retainFailedCommits }
        : {}),
      ...(options.realtimePolicy !== undefined
        ? { realtimePolicy: options.realtimePolicy }
        : {}),
      ...(dbPath !== undefined ? { dbPath } : {}),
    });
    return new RustClientInstance(shim, cleanup);
  },
};

// ---------------------------------------------------------------------------
// §12 local authority — the Rust core (`rust/crates/authority`) in the shim
// ---------------------------------------------------------------------------

/**
 * One Rust local authority per shim process over a temp database file.
 * `restart` respawns the shim over the same file, a real process restart.
 * Attach and abandon reach `target` through the shim's `sync` callback.
 * As a `ServerInstance` it is the scenario's server under the §12.2 profile;
 * the harness owns its clock and reads its state from the database file.
 */
class RustLocalAuthorityInstance
  implements LocalAuthorityInstance, ServerInstance
{
  readonly #dir = mkdtempSync(
    join(tmpdir(), 'syncular-conformance-authority-'),
  );
  readonly #path = join(this.#dir, 'authority.db');
  #schema: DriverSchema;
  #nowMs: number;
  readonly #limits: ServerLimitsOptions | undefined;
  #shim: ShimProcess | undefined;
  /** The remote of the attach or abandon in flight. */
  #remote: ((request: Uint8Array) => Promise<Uint8Array>) | undefined;

  constructor(
    schema: DriverSchema,
    nowMs: number,
    limits?: ServerLimitsOptions,
  ) {
    this.#schema = schema;
    this.#nowMs = nowMs;
    this.#limits = limits;
  }

  get #open(): ShimProcess {
    if (this.#shim === undefined) throw new Error('authority not open');
    return this.#shim;
  }

  async restart(schema: DriverSchema): Promise<void> {
    await this.#shim?.close();
    this.#schema = schema;
    const unsupported = async (): Promise<never> => {
      throw new Error('the attach transport is the sync route only (§12.3)');
    };
    this.#shim = new ShimProcess(ensureRustShim(), {
      sync: async (request) => {
        if (this.#remote === undefined) {
          throw new Error('no attach in flight');
        }
        return this.#remote(request);
      },
      downloadSegment: unsupported,
      connectRealtime: unsupported,
    });
    await this.#shim.call('localAuthorityOpen', {
      path: this.#path,
      schema: JSON.parse(JSON.stringify(withReferenceIndexes(schema))),
      nowMs: this.#nowMs,
      limits: JSON.parse(JSON.stringify(this.#limits ?? {})),
    });
  }

  async state(): Promise<'local' | 'attaching' | 'attached'> {
    const state = await this.#open.call('localAuthorityState', {});
    if (state === 'local' || state === 'attaching' || state === 'attached') {
      return state;
    }
    throw new Error('localAuthorityState: malformed conformance-shim result');
  }

  async handleSyncRequest(
    _actorId: string,
    request: Uint8Array,
  ): Promise<BytesResult> {
    try {
      const result = asObject(
        await this.#open.call('localAuthoritySync', {
          request: bytesParam(request),
        }),
        'localAuthoritySync',
      );
      return {
        ok: true,
        bytes: bytesOf(result.response, 'localAuthoritySync'),
      };
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      const details = (error as { details?: JsonValue }).details;
      return {
        ok: false,
        error: {
          ...toDriverError(new SyncError(errorCodeOf(error), error.message)),
          ...(details !== undefined
            ? {
                details:
                  typeof details === 'string' ? JSON.parse(details) : details,
              }
            : {}),
        },
      };
    }
  }

  /** §5.7: the Rust authority serves inline rows segments only. */
  async downloadSegment(): Promise<BytesResult> {
    return {
      ok: false,
      error: toDriverError(
        new SyncError('sync.not_found', 'unknown segment (§5.5)'),
      ),
    };
  }

  async connectRealtime(): Promise<RealtimeConnectResult> {
    throw new Error('a local authority has no realtime channel (§12.2)');
  }

  /** §12.2: every scope value is granted to the one local actor. */
  async setAllowedScopes(): Promise<void> {}

  /** §12.2: the authority resolves every scope with no resolver to fail. */
  async setResolverFailing(): Promise<void> {
    throw new Error('a local authority has no scope resolver (§12.2)');
  }

  async advanceClock(ms: number): Promise<void> {
    this.#nowMs += ms;
    await this.#open.call('localAuthoritySetClock', { nowMs: this.#nowMs });
  }

  async nowMs(): Promise<number> {
    return this.#nowMs;
  }

  async prune(retention?: RetentionOptions): Promise<number> {
    const result = asObject(
      await this.#open.call('localAuthorityPrune', { ...retention }),
      'localAuthorityPrune',
    );
    if (typeof result.horizonSeq !== 'number') {
      throw new Error('localAuthorityPrune: malformed conformance-shim result');
    }
    return result.horizonSeq;
  }

  #read<T>(read: (database: BunSqliteDatabase) => T): T {
    const database = new BunSqliteDatabase(
      new Database(this.#path, { readonly: true }),
    );
    try {
      return read(database);
    } finally {
      database.close();
    }
  }

  async getMaxCommitSeq(): Promise<number> {
    return this.#read(
      (database) =>
        database
          .query<{ seq: number }, []>(
            'SELECT max_commit_seq AS seq FROM sync_log WHERE id=1',
          )
          .all()[0]?.seq ?? 0,
    );
  }

  async getHorizonSeq(): Promise<number> {
    return this.#read(
      (database) =>
        database
          .query<{ seq: number }, []>(
            'SELECT horizon_seq AS seq FROM sync_log WHERE id=1',
          )
          .all()[0]?.seq ?? 0,
    );
  }

  /** §6.3.2 stored results and watermarks; the authority has one partition. */
  async idempotencyState() {
    return this.#read((database) => ({
      results: database
        .query<
          {
            client_id: string;
            client_commit_id: string;
            outbox_id: string | null;
            client_seq: number | null;
          },
          []
        >(
          'SELECT client_id, client_commit_id, outbox_id, client_seq FROM sync_push_results ORDER BY client_id, client_commit_id',
        )
        .all()
        .map((row) => ({
          clientId: row.client_id,
          clientCommitId: row.client_commit_id,
          ...(row.outbox_id !== null ? { outboxId: row.outbox_id } : {}),
          ...(row.client_seq !== null ? { clientSeq: row.client_seq } : {}),
        })),
      watermarks: database
        .query<
          { client_id: string; outbox_id: string; through_seq: number },
          []
        >(
          'SELECT client_id, outbox_id, through_seq FROM sync_push_watermarks ORDER BY client_id, outbox_id',
        )
        .all()
        .map((row) => ({
          clientId: row.client_id,
          outboxId: row.outbox_id,
          throughSeq: row.through_seq,
        })),
    }));
  }

  /** §4.5 client records; every request authenticates as actor `local`. */
  async listClients(): Promise<readonly DriverAdminClient[]> {
    return this.#read((database) =>
      database
        .query<
          {
            client_id: string;
            cursor: number;
            last_round_at_ms: number;
            last_error_code: string | null;
            consecutive_failures: number;
            units: string | null;
            catching_up: string;
          },
          []
        >(
          'SELECT client_id, cursor, last_round_at_ms, last_error_code, consecutive_failures, units, catching_up FROM sync_clients ORDER BY updated_at_ms DESC',
        )
        .all()
        .map((client) => ({
          clientId: client.client_id,
          actorId: 'local',
          cursor: client.cursor,
          units: (
            JSON.parse(client.units ?? '[]') as Record<string, string>[]
          ).map((scopes) => {
            const id = unitId(scopes);
            const catching = (
              JSON.parse(client.catching_up) as { id: string; cursor: number }[]
            ).find((unit) => unit.id === id);
            return {
              id,
              scopes,
              ...(catching !== undefined
                ? { catchingUpCursor: catching.cursor }
                : {}),
            };
          }),
          lastRoundAtMs: client.last_round_at_ms,
          ...(client.last_error_code !== null
            ? { lastErrorCode: client.last_error_code }
            : {}),
          ...(client.consecutive_failures > 0
            ? { consecutiveFailures: client.consecutive_failures }
            : {}),
        })),
    );
  }

  async readRows(table: string): Promise<ServerRowState[]> {
    return this.#read((database) =>
      readServerRows(database, this.#schema, 'local', table),
    );
  }

  async attach(
    target: ServerInstance,
    actorId: string,
    faults?: { readonly loseResponseOfCommit?: number },
  ): Promise<AttachResult> {
    return this.#attachCall(
      'localAuthorityAttach',
      remoteTransport(target, actorId, faults),
    );
  }

  async abandonAttach(
    target: ServerInstance,
    actorId: string,
    faults?: { readonly loseResponseOfCommit?: number },
  ): Promise<AttachResult> {
    return this.#attachCall(
      'localAuthorityAbandonAttach',
      remoteTransport(target, actorId, faults),
    );
  }

  async #attachCall(
    method: 'localAuthorityAttach' | 'localAuthorityAbandonAttach',
    remote: (request: Uint8Array) => Promise<Uint8Array>,
  ): Promise<AttachResult> {
    // A lost response reaches the Rust core as the transport's failure code,
    // the code the TS instance reports for it.
    this.#remote = async (request) => {
      try {
        return await remote(request);
      } catch (error) {
        if (error instanceof TransportFault) {
          throw Object.assign(new Error(error.message), {
            code: 'sync.transport_failed',
          });
        }
        throw error;
      }
    };
    try {
      const result = asObject(await this.#open.call(method, {}), method);
      if (result.ok === true) return { ok: true };
      const details = result.details;
      if (result.ok === false && typeof result.code === 'string') {
        return {
          ok: false,
          code: result.code,
          ...(typeof details === 'object' &&
          details !== null &&
          !Array.isArray(details)
            ? { details }
            : {}),
        };
      }
      throw new Error(`${method}: malformed conformance-shim result`);
    } finally {
      this.#remote = undefined;
    }
  }

  async close(): Promise<void> {
    await this.#shim?.close();
    rmSync(this.#dir, { recursive: true, force: true });
  }
}

/** The TS reference server as the remote, the Rust core as its §12 local authority. */
export const rustAuthorityServerDriver: ServerDriver = {
  ...tsServerDriver,
  name: 'ts-server+rust-authority',
  async createLocalAuthority(options) {
    const instance = new RustLocalAuthorityInstance(
      options.schema,
      options.nowMs,
    );
    await instance.restart(options.schema);
    return instance;
  },
};

/**
 * The Rust authority as the scenario's server under the §12.2 profile: one
 * partition, every scope value granted, inline rows segments only, and no
 * realtime, blobs, validators or leases. A scenario that configures a server
 * option the authority lacks fails here instead of running unconfigured, and
 * the shim refuses a limit the authority cannot honor.
 */
export const rustAuthorityDriver: ServerDriver = {
  name: 'rust-authority',
  capabilities: ['crdt', 'idempotency-state', 'server-limits'],
  async create(options) {
    const unsupported = (
      ['schemaWindow', 'signedUrls', 'leases'] as const
    ).filter((option) => options[option] !== undefined);
    if (unsupported.length > 0) {
      throw new Error(
        `the local authority takes no ${unsupported.join(', ')} (§12.2)`,
      );
    }
    const instance = new RustLocalAuthorityInstance(
      options.schema,
      options.nowMs,
      options.limits,
    );
    await instance.restart(options.schema);
    return instance;
  },
};

// ---------------------------------------------------------------------------
// CodecDriver — the ssp2 codec through the same shim (Appendix A)
// ---------------------------------------------------------------------------

let codecShim: ShimProcess | undefined;

function codecProcess(): ShimProcess {
  if (codecShim === undefined) {
    codecShim = new ShimProcess(ensureRustShim());
  }
  return codecShim;
}

async function roundtrip(
  method: 'messageRoundtrip' | 'segmentRoundtrip',
  bytes: Uint8Array,
): Promise<CodecRoundtrip> {
  const result = asObject(
    await codecProcess().call(method, { bytes: bytesParam(bytes) }),
    method,
  );
  if (result.ok !== true) {
    return {
      ok: false,
      errorCode:
        typeof result.errorCode === 'string'
          ? result.errorCode
          : 'sync.invalid_request',
    };
  }
  if (typeof result.renderedJson !== 'string') {
    throw new Error(`${method}: shim returned no renderedJson`);
  }
  return {
    ok: true,
    bytes: bytesOf(result.bytes, method),
    renderedJson: result.renderedJson,
  };
}

/** Rust ssp2 codec behind the stdio shim. */
export const rustCodecDriver: CodecDriver = {
  name: 'rust-ssp2',
  async messageRoundtrip(bytes: Uint8Array): Promise<CodecRoundtrip> {
    return roundtrip('messageRoundtrip', bytes);
  },
  async segmentRoundtrip(bytes: Uint8Array): Promise<CodecRoundtrip> {
    return roundtrip('segmentRoundtrip', bytes);
  },
  async realtimeKnown(text: string): Promise<boolean> {
    const result = asObject(
      await codecProcess().call('realtimeKnown', { text }),
      'realtimeKnown',
    );
    return result.value === true;
  },
};
