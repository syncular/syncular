/**
 * Driver interfaces: the implementation-agnostic seam between
 * the scenario catalog and any (client, server) pairing.
 *
 * Design rule: NOTHING TypeScript-specific crosses a driver boundary.
 * Every argument and return value is a primitive, a JSON-able value, or
 * raw bytes (`Uint8Array`). All methods are async. A future Rust core
 * implements these behind a subprocess or FFI shim by serializing exactly
 * these shapes; the only inversion is the client's transport endpoints
 * (bytes-in/bytes-out callbacks), which a shim proxies back over its pipe.
 */

// ---------------------------------------------------------------------------
// JSON-able values
// ---------------------------------------------------------------------------

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

/**
 * A row value crossing the driver boundary. Bytes-typed columns travel as
 * `{ "$bytes": "<lowercase hex>" }`; every other column type is its
 * natural JSON form (`json`-typed columns stay raw strings, §2.4).
 */
export type DriverRowValue =
  | string
  | number
  | boolean
  | null
  | { readonly $bytes: string };

export type DriverRow = Readonly<Record<string, DriverRowValue>>;

/** Scope map (§3.2): variable → list of values. Always lists (§0). */
export type DriverScopeMap = Readonly<Record<string, readonly string[]>>;

/** §4.1 unit: one value per requested variable. Its id is derived. */
export type DriverUnitScopes = Readonly<Record<string, string>>;

// ---------------------------------------------------------------------------
// Schema IR (JSON-able, mirrors the §2.4 schema IR)
// ---------------------------------------------------------------------------

export type DriverColumnType =
  | 'string'
  | 'integer'
  | 'float'
  | 'boolean'
  | 'json'
  | 'bytes'
  | 'blob_ref'
  | 'crdt';

export interface DriverColumn {
  readonly name: string;
  readonly type: DriverColumnType;
  readonly nullable: boolean;
  /** §5.10.1: the merger name for a `crdt` column (default `yjs-doc`). */
  readonly crdtType?: string;
  /** §5.11: this column is encrypted; `type` is `bytes` and `declaredType`
   * is the app-side type. */
  readonly encrypted?: boolean;
  readonly declaredType?: DriverColumnType;
  /** §6.7: the server sets this column; a client never authors it. */
  readonly serverOwned?: boolean;
}

/** `'prefix:{variable}'`; `column` defaults to the variable name (§3.1). */
export interface DriverScopePattern {
  readonly pattern: string;
  readonly column?: string;
}

interface DriverLocalProjection {
  readonly name: string;
  readonly generation: string;
  readonly columns: readonly {
    readonly name: string;
    readonly declaredType: 'string' | 'integer' | 'real' | 'boolean' | 'json';
    /** SPEC built-in FTS5 projections: the source column it copies. */
    readonly source?: string;
  }[];
  readonly fts?: {
    readonly tokenize: string;
    readonly columns: readonly string[];
  };
  readonly dependencies?: readonly {
    readonly table: string;
    readonly column: string;
    readonly sourceColumn: string;
  }[];
}

export interface DriverProjectionInput {
  readonly sourceId: string;
  readonly token: number;
  readonly values: Record<string, JsonValue> | null;
}

export interface DriverProjectionPending {
  readonly epoch: number;
  readonly entries: readonly {
    readonly sourceId: string;
    readonly token: number;
  }[];
}

export interface DriverProjectionWriteResult {
  readonly written: readonly string[];
  readonly stale: readonly string[];
}

export interface DriverTable {
  readonly name: string;
  /** §7.4.3 table generation; a bump keeps the table while it is equal. */
  readonly generation?: string;
  /** §7.4.3: earlier generations of an equal table a bump also keeps. */
  readonly equivalentGenerations?: readonly string[];
  readonly columns: readonly DriverColumn[];
  readonly primaryKey: string;
  readonly scopes: readonly DriverScopePattern[];
  readonly writeScopeVariables?:
    | readonly string[]
    | readonly (readonly string[])[];
  readonly indexes?: readonly {
    readonly name: string;
    readonly columns: readonly string[];
    readonly unique: boolean;
  }[];
  /** §6.11 declared references. The server enforces them; a client core
   * ignores them (the local replica DDL omits the clause). */
  readonly references?: readonly {
    readonly column: string;
    readonly parentTable: string;
    readonly onDelete?: 'RESTRICT' | 'CASCADE' | 'SET NULL';
  }[];
  readonly localProjections?: readonly DriverLocalProjection[];
}

export interface DriverSchema {
  readonly version: number;
  readonly tables: readonly DriverTable[];
}

// ---------------------------------------------------------------------------
// Shared result shapes
// ---------------------------------------------------------------------------

/** §10.1 error shape as JSON (categories fixed by the catalog). */
export interface DriverError {
  readonly code: string;
  readonly message: string;
  readonly details?: unknown;
  readonly category?: string;
  readonly retryable?: boolean;
  readonly recommendedAction?: string;
}

export type BytesResult =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly error: DriverError };

/**
 * §5.9.5 blob download result at the driver seam: inline bytes, OR (presign
 * configured, always-issue) a signed `url` the client fetches directly.
 */
export type BlobDownloadResult =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | {
      readonly ok: true;
      readonly url: string;
      readonly urlExpiresAtMs?: number;
    }
  | { readonly ok: false; readonly error: DriverError };

/** §5.9.3 presigned-upload grant at the driver seam. */
export type BlobUploadGrantResult =
  | {
      readonly ok: true;
      readonly grant:
        | {
            readonly kind: 'url';
            readonly url: string;
            readonly urlExpiresAtMs?: number;
          }
        | { readonly kind: 'present' }
        | { readonly kind: 'none' };
    }
  | { readonly ok: false; readonly error: DriverError };

// ---------------------------------------------------------------------------
// ServerDriver
// ---------------------------------------------------------------------------

export interface ServerLimitsOptions {
  readonly maxOperationsPerRequest?: number;
  readonly inlineSegmentMaxBytes?: number;
  /** §6.11 declared-reference cascade cap per commit (reference default 1,000). */
  readonly maxCascadeOperationsPerCommit?: number;
  /** §1.7 `UNIT` frames per request (reference default 500). */
  readonly maxSubscriptionsPerRequest?: number;
  /** §4.6 live-section byte budget (reference default 16 MiB). */
  readonly maxLiveSectionBytes?: number;
  /** §5.3 bound on one sqlite image (reference default 32 MiB). */
  readonly maxImageSegmentBytes?: number;
  readonly maxDeltaBytes?: number;
  readonly segmentTtlMs?: number;
  /** §8.6.2 presence document size cap (bytes). */
  readonly maxPresenceBytes?: number;
  /** §5.9.3 blob upload size cap (bytes); a larger body is `blob.too_large`. */
  readonly maxBlobBytes?: number;
}

/** §5.4 signed-URL issuance (native HMAC scheme) for the server under
 * test. The TTL is mutable at runtime via `setSignedUrlTtlSeconds`. */
export interface ServerSignedUrlOptions {
  readonly ttlSeconds?: number;
}

/** §7.3 auth-lease feature for the server under test. */
export interface ServerLeaseOptions {
  /** Lease TTL in ms — the sliding window width (§7.3.3). */
  readonly ttlMs: number;
}

export interface ServerCreateOptions {
  readonly schema: DriverSchema;
  readonly schemaWindow?: readonly DriverSchema[];
  readonly partition: string;
  /** Virtual clock start, epoch ms. The clock only moves via advanceClock. */
  readonly nowMs: number;
  readonly limits?: ServerLimitsOptions;
  readonly signedUrls?: ServerSignedUrlOptions;
  /** §7.3: enable auth leases with this TTL (absent ⇒ feature off). */
  readonly leases?: ServerLeaseOptions;
}

export interface RetentionOptions {
  readonly activeWindowMs?: number;
  readonly ageForceMs?: number;
  readonly minRetainedCommits?: number;
}

/** Server-side row state for convergence assertions. */
export interface ServerRowState {
  readonly rowId: string;
  /** `server_version` (§2.2). */
  readonly version: number;
  readonly values: DriverRow;
  /** Stored scopes (§3.1): variable → single value. */
  readonly scopes: Readonly<Record<string, string>>;
}

/** One known client's §4.5 record, as the admin `listClients` view shows it. */
export interface DriverAdminClient {
  readonly clientId: string;
  readonly actorId: string;
  /** The record cursor (§4.5). */
  readonly cursor: number;
  /** The stored registration list; `catchingUpCursor` absent for a live unit. */
  readonly units: readonly {
    readonly id: string;
    readonly scopes: DriverUnitScopes;
    readonly catchingUpCursor?: number;
  }[];
  /** When its last sync round finished, successfully or not. */
  readonly lastRoundAtMs?: number;
  /** Code of its last round; present only while that round failed. */
  readonly lastErrorCode?: string;
  /** Rounds failed in a row since its last success; absent at zero. */
  readonly consecutiveFailures?: number;
}

/** The two socket directions, bytes/strings only (§8.1/§8.7). Binary
 * payloads are channel-tagged (§8.7): `0x00` = standalone delta message,
 * `0x01` = sync-round byte-stream chunk. */
export interface RealtimeSink {
  onText(text: string): void;
  onBinary(bytes: Uint8Array): void | Promise<void>;
  /** Server-initiated close (§8.7 protocol violations). */
  onClose?(): void;
}

export interface RealtimeConnection {
  /** Client → server JSON control message (acks, §8.2). */
  send(text: string): void;
  /** Client → server tagged binary message (round chunks, §8.7). */
  sendBinary(bytes: Uint8Array): void;
  close(): void;
}

export type RealtimeConnectResult =
  | { readonly ok: true; readonly connection: RealtimeConnection }
  | { readonly ok: false; readonly error: DriverError };

/** Optional server capabilities a scenario may require. */
export type ServerCapability =
  | 'backup-restore'
  | 'idempotency-fault'
  /** §6.3.2 introspection: `idempotencyState`. */
  | 'idempotency-state'
  /** §9: `reopenAsVersion3Database`. The Rust authority lacks it: the
   * harness cannot seed a version 3 store there, and its own test
   * `a_store_from_0_59_migrates_to_the_fresh_schema` covers the migration. */
  | 'version3-database'
  | 'storage-fault'
  | 'concurrent-storage-faults'
  | 'signed-urls'
  | 'blobs'
  | 'blob-presign'
  | 'crdt'
  | 'leases'
  | 'validators'
  | 'commit-validators'
  /** §6.7 validators that set server-owned columns. */
  | 'server-columns'
  | 'backfill-checkpoints'
  | 'erasure'
  | 'local-authority'
  // The server features a §12.2 local authority lacks:
  /** §8 realtime socket: deltas, wake-ups, socket rounds, presence. */
  | 'realtime'
  /** §3.2 grants narrower than every value, revocation, resolver faults. */
  | 'scope-authorization'
  /** §1.5 clientIds bound to distinct authenticated actors. */
  | 'multi-actor'
  /** §5.4/§5.5 external segments (`SEGMENT_REF`, direct download). */
  | 'segment-refs'
  /** §1.6 `KEEPALIVE` frames while a response builds: `holdSegmentPuts`. */
  | 'build-keepalive'
  /** §5.3 SQLite image segments. */
  | 'sqlite-image'
  /** §9 serving more than one schema version at once. */
  | 'schema-window'
  /** Host-configured `ServerLimitsOptions`. */
  | 'server-limits'
  /** §4.6 live byte budget (`maxLiveSectionBytes`); not in the §12 profile. */
  | 'live-byte-budget';

/**
 * §6.7 declarative write-validation rule (JSON-able so it crosses the
 * driver seam). A server driver interprets these into real per-table
 * validators. The rule kinds are the minimum the catalog exercises; a
 * driver that advertises the `validators` capability MUST implement all of
 * them (an unknown kind is a driver bug, thrown loudly).
 */
export type ValidatorRuleSpec =
  | { readonly kind: 'unexpectedError'; readonly message: string }
  | {
      /** Reject when `column`'s string value exceeds `max` chars. */
      readonly kind: 'maxLength';
      readonly column: string;
      readonly max: number;
      /** The host code the rejection carries (§6.7; non-reserved prefix). */
      readonly code: string;
    }
  | {
      /**
       * Reject an UPDATE (a stored row exists) that changes `column` while
       * the STORED row's `guardColumn` equals `guardValue` — a transition
       * rule that must read the stored row (the §6.7 stored-row proof).
       */
      readonly kind: 'immutableWhen';
      readonly column: string;
      readonly guardColumn: string;
      readonly guardValue: DriverRowValue;
      readonly code: string;
    };

/** §6.7: install (or replace) per-table validators for the server under
 * test. One rule per table; an empty map clears all validators. */
export interface ValidatorInstallSpec {
  readonly table: string;
  readonly rule: ValidatorRuleSpec;
}

/**
 * §6.7 declarative server-owned values for one table's validator: `actorLabel` receives
 * `actor:<actorId>` on every accepted upsert, and on an insert `scope.column`
 * receives `scope.prefix` followed by the value of `scope.from`.
 */
export interface ServerColumnsInstallSpec {
  readonly table: string;
  readonly actorLabel: string;
  readonly scope: {
    readonly column: string;
    readonly from: string;
    readonly prefix: string;
  };
}

/**
 * §6.8 declarative whole-commit validation rule. The conformance seam keeps
 * this JSON-able while exercising the same transaction-scoped callback a host
 * installs in production.
 */
export interface CommitValidatorSiblingSpec {
  readonly kind: 'requireSiblingWhen';
  readonly table: string;
  readonly column: string;
  readonly equals: DriverRowValue;
  readonly siblingRowIdSuffix: string;
  readonly code: string;
}

/**
 * The validator reads the commit's row ids plus one untouched stored row and
 * one absent id through `read.getRows`, compares every entry with the
 * same-id `read.getRow` call, and rejects with `code` on any disagreement.
 */
export interface CommitValidatorBatchReadSpec {
  readonly kind: 'rowsMatchSingles';
  readonly table: string;
  readonly extraRowId: string;
  readonly absentRowId: string;
  readonly code: string;
}

/**
 * The validator pages `read.scanRowsByIndex` over one declared index value,
 * scans the same table's delivery scope through `read.scanRows`, and rejects
 * with `code` when the two disagree. It proves the index read sees the final
 * candidate state (staged sibling upserts present, staged deletes absent)
 * and that a bounded page resumes through `afterRowId`.
 */
export interface CommitValidatorIndexScanSpec {
  readonly kind: 'indexScanMatchesScopeScan';
  readonly table: string;
  readonly index: string;
  /** The index column whose exact `value` the page filters on. */
  readonly column: string;
  readonly value: string;
  /** The primary-key column the page keyset resumes on. */
  readonly idColumn: string;
  readonly scopeVariable: string;
  readonly code: string;
}

export type CommitValidatorInstallSpec =
  | CommitValidatorSiblingSpec
  | CommitValidatorBatchReadSpec
  | CommitValidatorIndexScanSpec
  | { readonly kind: 'denyAbsentDeletes' }
  | { readonly kind: 'throwUnexpected'; readonly message: string };

/** A server whose segment puts wait for the scenario (§1.6). */
export interface BuildHold {
  /** Resolves once a segment put waits on the hold. */
  readonly waiting: Promise<void>;
  /** Elapses one 10 s keepalive interval (§1.6) on the hold's fake timers. */
  elapseKeepalive(): void;
  /** Lets every held put complete and ends the hold and its fake timers. */
  release(): void;
}

export interface ServerInstance {
  /**
   * `build-keepalive`: segment puts wait until `release`, and timers are
   * fake until then, so the keepalive interval (§1.6) elapses only on
   * `elapseKeepalive`.
   */
  holdSegmentPuts?(): BuildHold;
  /**
   * §1.1 `<mount>/sync` — request bytes in, response bytes out, on behalf
   * of a host-authenticated actor. Request-level validation failures
   * (§1.7, the HTTP-JSON surface) return `{ ok: false }`.
   */
  handleSyncRequest(actorId: string, request: Uint8Array): Promise<BytesResult>;

  /** §5.5 direct segment download with re-authorization. */
  downloadSegment(
    actorId: string,
    segmentId: string,
    scopesHeaderJson: string,
  ): Promise<BytesResult>;

  /**
   * `blobs`: §5.9.3 upload (host-authenticated, content address verified)
   * and §5.9.5 download (re-authorized against referencing rows). Present
   * only when the server driver advertises the `blobs` capability.
   */
  uploadBlob?(
    actorId: string,
    blobId: string,
    bytes: Uint8Array,
    mediaType?: string,
  ): Promise<
    { readonly ok: true } | { readonly ok: false; readonly error: DriverError }
  >;
  /**
   * §5.9.5 download: bytes inline, OR (presign configured, always-issue) a
   * signed `url` the client fetches directly.
   */
  downloadBlob?(actorId: string, blobId: string): Promise<BlobDownloadResult>;
  /**
   * `blob-presign`: the §5.9.5 CDN role — serve a presigned blob GET url
   * exactly as the object host would (verify the token, no actor identity).
   */
  fetchBlobUrl?(url: string): Promise<BytesResult>;
  /**
   * `blob-presign`: §5.9.3 upload grant — mint a presigned PUT url (or a
   * present marker), host-auth'd + size-capped up front.
   */
  uploadBlobGrant?(
    actorId: string,
    blobId: string,
    byteLength: number,
    mediaType?: string,
  ): Promise<BlobUploadGrantResult>;
  /**
   * `blob-presign`: the §5.9.3 object-store PUT role — accept bytes at a
   * presigned PUT url exactly as the object host would (verify the token, no
   * actor identity), storing them so a later download resolves.
   */
  putBlobUrl?(
    url: string,
    bytes: Uint8Array,
  ): Promise<
    { readonly ok: true } | { readonly ok: false; readonly error: DriverError }
  >;
  /** `blob-presign`: toggle presigned blob download+upload at runtime. */
  setBlobPresign?(enabled: boolean): Promise<void>;

  /**
   * `signed-urls`: the CDN/edge role for the §5.4 native scheme — serve
   * a signed segment URL exactly as the URL host would (verify the `st`
   * token against the stored segment, no actor identity involved).
   */
  fetchSegmentUrl?(url: string): Promise<BytesResult>;

  /** `signed-urls`: change the issuance TTL for subsequently minted URLs
   * (0 ⇒ URLs are born expired — the §5.4 no-fetch-past-expiry probe). */
  setSignedUrlTtlSeconds?(ttlSeconds: number): Promise<void>;

  /** §8.1 realtime attach for (actorId, clientId). */
  connectRealtime(
    actorId: string,
    clientId: string,
    sink: RealtimeSink,
  ): Promise<RealtimeConnectResult>;

  // -- host control ---------------------------------------------------------

  /** Set the actor's allowed scopes (§3.2 step 3). `'*'` = any value. */
  setAllowedScopes(actorId: string, allowed: DriverScopeMap): Promise<void>;

  /** `realtime`: the host scope refresh (§8.7) of this actor's sessions. */
  refreshScopes?(actorId: string): Promise<void>;

  /**
   * `§2.2`: move one stored row to new scope values through a registered
   * command's `rescope` mutation. Present when the server implements the
   * server-emitted scope move.
   */
  rescope?(
    actorId: string,
    table: string,
    values: DriverRow,
  ): Promise<
    { readonly ok: true } | { readonly ok: false; readonly error: DriverError }
  >;

  /**
   * `validators`: install §6.7 per-table write-validation hooks for the
   * server under test (replacing any previously installed). Present only
   * when the server driver advertises the `validators` capability.
   */
  installValidators?(specs: readonly ValidatorInstallSpec[]): Promise<void>;
  /**
   * `commit-validators`: install or clear the §6.8 whole-commit validator.
   * The validator observes all staged operations and candidate-state reads.
   */
  installCommitValidator?(spec?: CommitValidatorInstallSpec): Promise<void>;
  /** `server-columns`: install (or, with an empty list, clear) §6.7 server
   * server-owned values for the server under test. */
  installServerColumns?(
    specs: readonly ServerColumnsInstallSpec[],
  ): Promise<void>;
  /** Make `resolveScopes` throw for every actor (fail-loud paths). */
  setResolverFailing(failing: boolean): Promise<void>;

  /**
   * `backfill-checkpoints`: declare a backfill checkpoint for the scenario
   * partition at the running schema version, so a serve path can be observed
   * refusing while it is incomplete. Present only when the server driver
   * advertises the `backfill-checkpoints` capability.
   */
  declareBackfillCheckpoint?(name: string): Promise<void>;

  /**
   * `leases`: put the resolver into a live-authorization outage (§7.3.3) —
   * `resolveScopes` returns the outage signal so the round authorizes
   * against the stored lease. Distinct from `setResolverFailing` (a throw).
   */
  setResolverOutage?(outage: boolean): Promise<void>;
  /** `leases`: revoke a lease by `leaseId` (§7.3.4). */
  revokeLease?(leaseId: string): Promise<void>;

  advanceClock(ms: number): Promise<void>;
  nowMs(): Promise<number>;

  /** Capture the server database state for a later restore simulation. */
  captureBackup?(): Promise<void>;
  /** Restore the captured state and rotate the partition log epoch. */
  restoreBackup?(): Promise<void>;

  /** Run §4.6 pruning; returns the resulting horizonSeq. */
  prune(retention?: RetentionOptions): Promise<number>;
  /**
   * `erasure`: erase one scope binding (§4.6.1) with `maxRows` rows per
   * erasure commit, calling the step until it reports `done`.
   */
  eraseScopeValue?(
    variable: string,
    value: string,
    maxRows: number,
  ): Promise<void>;

  // -- introspection (assertion surface) -------------------------------------

  getMaxCommitSeq(): Promise<number>;
  getHorizonSeq(): Promise<number>;
  /** All stored rows of a table, ordered by rowId. */
  readRows(table: string): Promise<ServerRowState[]>;
  /**
   * The §4.5 round state of the partition's known clients, as the admin
   * console's `listClients` view reports it.
   */
  listClients(): Promise<readonly DriverAdminClient[]>;

  // -- optional capabilities --------------------------------------------------

  /**
   * `idempotency-fault`: make the next idempotency lookup fail as an
   * unreadable record (§6.3 `sync.idempotency_cache_miss`).
   */
  failNextIdempotencyLookup?(): Promise<void>;

  /**
   * `storage-fault`: the next commit-window read throws a plain exception
   * carrying `STORAGE_FAULT_SECRET`, which reaches the adapter as a
   * non-catalog failure (§10.2 `sync.internal_error`).
   */
  failNextCommitRead?(): Promise<void>;
  /** `storage-fault`: exceptions the server handed to its `onError` hook. */
  reportedErrors?(): Promise<readonly string[]>;

  /** Prune through the pinned window on its next read, after the round's horizon read. */
  pruneDuringNextCommitRead?(): Promise<void>;
  /** Hold two post-commit notifications, then deliver them in reverse sequence. */
  reverseNextCommitNotifications?(): Promise<void>;

  /**
   * `idempotency-state`: the §6.3.2 rows the server stores for the partition:
   * every stored push result with its outbox position, and every watermark.
   */
  idempotencyState?(): Promise<{
    readonly results: readonly {
      readonly clientId: string;
      readonly clientCommitId: string;
      readonly outboxId?: string;
      readonly clientSeq?: number;
    }[];
    readonly watermarks: readonly {
      readonly clientId: string;
      readonly outboxId: string;
      readonly throughSeq: number;
    }[];
  }>;
  /**
   * `version3-database`: rewrite the partition's storage into the layout a
   * wire version 3 server left (delete changes without a row version, no
   * delete floor, client records without a registration list, results
   * without an outbox position, no watermark table), then reopen it so the
   * server's own upgrade runs (§9).
   */
  reopenAsVersion3Database?(): Promise<void>;

  /**
   * A process restart at `schema`: reopen the server over the same database,
   * running the storage's schema upgrade when the version is newer. The
   * restarted server serves `schemaWindow` when given (§9), else only
   * `schema`.
   */
  restart(
    schema: DriverSchema,
    schemaWindow?: readonly DriverSchema[],
  ): Promise<void>;

  close(): Promise<void>;
}

/** The server surface a client's transport seam reaches (§1.1, §5.5, §8). */
export type SyncEndpoint = Pick<
  ServerInstance,
  | 'handleSyncRequest'
  | 'downloadSegment'
  | 'connectRealtime'
  | 'setAllowedScopes'
  | 'uploadBlob'
  | 'downloadBlob'
  | 'fetchBlobUrl'
  | 'uploadBlobGrant'
  | 'putBlobUrl'
  | 'fetchSegmentUrl'
>;

/** §12.3 attach outcome; `code` is `sync.attach_rejected` or a transport code. */
export type AttachResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: string;
      readonly details?: Readonly<Record<string, unknown>>;
    };

/** `local-authority`: a §12 local authority a client reaches as its server. */
export interface LocalAuthorityInstance extends SyncEndpoint {
  state(): Promise<'local' | 'attaching' | 'attached'>;
  readRows(table: string): Promise<ServerRowState[]>;
  /**
   * §12.3: upload every live row to `target` on behalf of `actorId`.
   * `loseResponseOfCommit` drops the response of this call's push request
   * with that 0-based index after `target` processed it.
   */
  attach(
    target: ServerInstance,
    actorId: string,
    faults?: { readonly loseResponseOfCommit?: number },
  ): Promise<AttachResult>;
  /**
   * §12.3: delete the rows `target` applied from this attach, then serve
   * again. `faults` as for `attach`; the settling resend counts as a push.
   */
  abandonAttach(
    target: ServerInstance,
    actorId: string,
    faults?: { readonly loseResponseOfCommit?: number },
  ): Promise<AttachResult>;
  /** A process restart: reopen over the same database at `schema`. */
  restart(schema: DriverSchema): Promise<void>;
  close(): Promise<void>;
}

export interface ServerDriver {
  readonly name: string;
  readonly capabilities: readonly ServerCapability[];
  create(options: ServerCreateOptions): Promise<ServerInstance>;
  /** Present iff `capabilities` includes `local-authority`. */
  createLocalAuthority?(options: {
    readonly schema: DriverSchema;
    readonly nowMs: number;
  }): Promise<LocalAuthorityInstance>;
}

// ---------------------------------------------------------------------------
// ClientDriver
// ---------------------------------------------------------------------------

/**
 * The transport seam handed TO the client by the harness. Fault injection
 * lives behind these endpoints — the client under test cannot tell a
 * loopback from a network. Bytes and strings only.
 */
export interface ClientEndpoints {
  /** One combined push+pull round trip. Rejects on transport faults and
   * on request-level server errors (§1.1 HTTP-JSON surface). */
  sync(request: Uint8Array): Promise<Uint8Array>;
  /** Direct-endpoint segment fetch (§5.5). The §5.4 resolution — which
   * path a descriptor takes, expiry, no fall-through — is the client's. */
  downloadSegment(request: {
    readonly segmentId: string;
    readonly table: string;
    /** Canonical JSON (§11.2) of the requested scope map (§5.5). */
    readonly requestedScopesJson: string;
  }): Promise<Uint8Array>;
  /**
   * Bare URL fetch (§5.4 signed-URL path) — the harness's CDN hop.
   * Presence is the client's bit-3 capability (negotiation, §4.2):
   * drivers advertise accept bit 3 iff this endpoint exists. Nothing but
   * the URL crosses (the URL is the entire grant).
   */
  fetchSegmentUrl?(url: string): Promise<Uint8Array>;
  /**
   * §5.9 blob transport endpoints handed to the client. Presence means the
   * client can upload/download blobs (the harness bridges to the server's
   * `/blobs` routes and counts calls). Rejects on the server's `blob.*`
   * errors (§5.9.3/§5.9.5).
   */
  uploadBlob?(
    blobId: string,
    bytes: Uint8Array,
    mediaType?: string,
  ): Promise<void>;
  /**
   * §5.9.5 download: bytes inline, OR a presigned `url` the client core
   * fetches via `fetchBlobUrl` (always-issue). Mutually exclusive arms.
   */
  downloadBlob?(blobId: string): Promise<
    | { readonly kind: 'bytes'; readonly bytes: Uint8Array }
    | {
        readonly kind: 'url';
        readonly url: string;
        readonly urlExpiresAtMs?: number;
      }
  >;
  /**
   * §5.9.5 presigned-download fetch — the harness CDN hop (counted). No host
   * auth crosses (the url is the entire grant). Present iff the client can
   * consume urls.
   */
  fetchBlobUrl?(url: string): Promise<Uint8Array>;
  /**
   * §5.9.3 presigned-upload grant — the harness mints (or declines) a PUT url.
   * Present iff the client supports the grant flow.
   */
  uploadBlobGrant?(
    blobId: string,
    byteLength: number,
    mediaType?: string,
  ): Promise<
    | {
        readonly kind: 'url';
        readonly url: string;
        readonly urlExpiresAtMs?: number;
      }
    | { readonly kind: 'present' }
    | { readonly kind: 'none' }
  >;
  /**
   * §5.9.3 direct-to-storage PUT — the harness object-store hop (counted). No
   * host auth crosses (the url is the entire grant).
   */
  putBlobUrl?(
    url: string,
    bytes: Uint8Array,
    mediaType?: string,
  ): Promise<void>;
  /** Realtime attach; the harness observes both directions. */
  connectRealtime(sink: RealtimeSink): Promise<RealtimeConnection>;
}

export type ClientMutation =
  | {
      readonly op: 'upsert' | 'patch';
      readonly table: string;
      /** Full-row values keyed by column name (§6.1). */
      readonly values: DriverRow;
      readonly baseVersion?: number;
    }
  | {
      readonly op: 'delete';
      readonly table: string;
      readonly rowId: string;
      readonly baseVersion?: number;
    };

export interface ClientSyncReport {
  readonly pushed: number;
  readonly applied: readonly string[];
  readonly rejected: readonly string[];
  readonly retryable: readonly string[];
  readonly conflicts: number;
  readonly commitsApplied: number;
  readonly segmentRowsApplied: number;
  readonly bootstrapping: readonly string[];
  readonly resets: readonly string[];
  readonly revoked: readonly string[];
  readonly failed: readonly string[];
  /** §6.1 splitBatch: commits held back from the latest request. */
  readonly deferredCommits?: number;
  readonly schemaFloor?: {
    readonly requiredSchemaVersion?: number;
    readonly latestSchemaVersion?: number;
  };
}

export type ClientSyncResult =
  | {
      readonly ok: true;
      readonly report: ClientSyncReport;
      /** §7.8: true when an explicit round budget ran out before idle. */
      readonly budgetExhausted?: boolean;
    }
  | {
      readonly ok: false;
      readonly errorCode: string;
      readonly message: string;
      readonly details?: Readonly<Record<string, unknown>>;
      /** SPEC §8.8: present on a `sync.realtime_unavailable` refusal. */
      readonly realtimeState?: string;
      readonly realtimeReasonCode?: string;
      readonly retryDelayMs?: number;
    };

/** SPEC §8.8: how a client treats the realtime binding. */
export type DriverRealtimePolicy = 'required' | 'optional' | 'off';

/** SPEC §8.8: the explicit realtime availability evidence. */
export interface DriverRealtimeAvailability {
  readonly realtime: string;
  readonly connectivity?: string;
  readonly realtimePolicy?: string;
  readonly realtimeReasonCode?: string;
  readonly realtimeRetryDelayMs?: number;
}

export interface ClientConflict {
  readonly clientCommitId: string;
  readonly opIndex: number;
  readonly table: string;
  readonly rowId: string;
  readonly code: string;
  readonly serverVersion: number;
  readonly serverRow: DriverRow;
  /** §6.3: the present columns whose column_version exceeded baseVersion. */
  readonly conflictColumns?: readonly string[];
  readonly operation?: {
    /** The sparse operation's presence set, in column declaration order. */
    readonly present?: readonly string[];
  };
}

export interface ClientRejection {
  readonly clientCommitId: string;
  readonly opIndex: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly details?: {
    readonly fieldPaths?: readonly string[];
    readonly reason?: string;
    readonly requiredAction?: string;
    readonly references?: Readonly<Record<string, string>>;
  };
  readonly operation?: {
    /** The sparse operation's presence set, in column declaration order. */
    readonly present?: readonly string[];
  };
}

export interface ClientRowState {
  readonly rowId: string;
  /** Local synced version (`-1` = optimistic, not yet server-versioned). */
  readonly version: number;
  readonly values: DriverRow;
  /** §5.11 `_sync_sealed_key` of a sealed row; absent on an unsealed row. */
  readonly sealedKey?: string;
}

/** §4.1 client state of one registered unit. */
export interface ClientUnitState {
  readonly id: string;
  readonly scopes: DriverUnitScopes;
  /** An explicit `subscribe` holds the unit (window bases hold it too). */
  readonly explicit: boolean;
  readonly status: 'active' | 'revoked' | 'failed';
  /** Absent while the unit is live (§4.5); otherwise `-1`, the pin or `P`. */
  readonly cursor?: number;
  readonly hasResumeToken: boolean;
  /** The echo persisted at the unit's last `SUB_END` (§4.4). */
  readonly echo?: readonly {
    readonly table: string;
    readonly status: 'active' | 'revoked';
    readonly scopes: DriverScopeMap;
  }[];
  readonly reasonCode?: string;
}

/**
 * §7.5 catch-up state as the snapshot reports it. `unknown` means the client
 * does not currently hold the unit (never registered, or removed) and carries
 * no fabricated cursor.
 */
export type DriverUnitCatchup =
  | { readonly state: 'unknown'; readonly id: string }
  | {
      readonly state: 'known';
      readonly id: string;
      readonly status: 'active' | 'revoked' | 'failed';
      readonly live: boolean;
      /** The unit's cursor while it catches up, the replica cursor while live. */
      readonly cursor: number;
      readonly hasResumeToken: boolean;
      readonly bootstrapComplete: boolean;
      readonly knownPendingPages: boolean;
      readonly reasonCode?: string;
    };

/** One persisted outcome result, preserving its conflict or rejection. */
export type DriverDeliveryResult =
  | { readonly status: 'applied'; readonly opIndex: number }
  | { readonly status: 'conflict'; readonly conflict: ClientConflict }
  | { readonly status: 'error'; readonly rejection: ClientRejection };

/** The persisted-journal outcome a `known` delivery carries. The owner-derived
 * `retainedRows` images are absent by contract; the envelope, results, codes,
 * and resolution are preserved. */
export interface DriverCommitOutcome {
  readonly clientCommitId: string;
  readonly status: 'applied' | 'cached' | 'conflict' | 'rejected' | 'replaced';
  readonly resolution: string;
  readonly replacementClientCommitId?: string;
  readonly results: readonly DriverDeliveryResult[];
  readonly operations?: readonly {
    readonly op: string;
    readonly table: string;
    readonly rowId: string;
    readonly baseVersion?: number;
    readonly present: readonly string[];
  }[];
}

/** §7.5 delivery status for one client commit id. */
export type DriverCommitDelivery =
  | { readonly status: 'pending'; readonly clientCommitId: string }
  | {
      readonly status: 'known';
      readonly clientCommitId: string;
      readonly outcome: DriverCommitOutcome;
    }
  | { readonly status: 'unknown'; readonly clientCommitId: string };

/** §7.5 one atomic snapshot read: one revision, every statement's rows, the
 * requested coverage, catch-up states, and deliveries. */
export interface DriverSnapshotRead {
  readonly revision: string;
  readonly queries: readonly (readonly Record<string, DriverRowValue>[])[];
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
  readonly units: readonly DriverUnitCatchup[];
  readonly deliveries: readonly DriverCommitDelivery[];
}

export interface ClientLimitsOptions {
  readonly limitCommits?: number;
  readonly limitSnapshotRows?: number;
  readonly maxSnapshotPages?: number;
  /** §4.2 accept bitmask. */
  readonly accept?: number;
  /** §5.9.7 B1 blob-cache size cap; evicts by creation timestamp, then blob ID. */
  readonly blobCacheMaxBytes?: number;
  /** §7.1: maximum whole commits per push request (default unbounded). */
  readonly maxPushCommitsPerRequest?: number;
  /** §7.1: maximum operations across push commits (default 500, hard). */
  readonly maxPushOperationsPerRequest?: number;
  /** §7.1: maximum bytes of the complete encoded SSP2 request (default unbounded). */
  readonly maxPushRequestBytes?: number;
  /** §7.5: retained commit-outcome cap; older applied/cached/resolved rows prune. */
  readonly outcomeRetentionMaxEntries?: number;
}

/**
 * §5.11 client-side encryption config for a driver client. `keys` maps a
 * key-id to its 32-byte key in the `{ $bytes: hex }` driver form. Both cores
 * install these and encrypt/decrypt columns the schema marks `encrypted`.
 */
export interface DriverEncryptionConfig {
  readonly keys: Readonly<Record<string, { readonly $bytes: string }>>;
  /** §5.11 `keyIdColumns`: table name → non-encrypted selector column. */
  readonly keyIdColumns?: Readonly<Record<string, string>>;
}

/** §1.1 the request a header question serves. */
export interface DriverHeaderContext {
  readonly clientId: string;
  readonly round: number | null;
  readonly target: 'sync' | 'segment' | 'blob' | 'realtime';
}

/**
 * §1.1 "The transport asks, the host answers" for a driver client. The
 * client's transport asks `headers` before each sync request and once more
 * with the refused headers after a refusal; the harness's stand-in for HTTP
 * authentication calls `accepts` with the presented headers (lowercase
 * names) and answers a refused request with HTTP 401 `sync.auth_required`.
 * Throw `HeaderRefusal` from `headers` to test a refusal with a cause code.
 */
export interface DriverAuth {
  headers(
    rejected: Readonly<Record<string, string>> | undefined,
    context: DriverHeaderContext,
  ): Promise<Readonly<Record<string, string>>>;
  accepts(headers: Readonly<Record<string, string>>): boolean;
}

/**
 * RFC 0005 previous-version context config. `enabled` is a feature flag and
 * the only required key; it is NOT a security control. Absent or
 * `enabled: false` means the client behaves as 0.22.0 did apart from the
 * schema-descriptor write and the unconditional orphan sweep, and
 * `previousVersionSnapshot` reports `reason: 'not-configured'`.
 */
export interface ClientPreviousVersionContextOptions {
  readonly enabled: boolean;
  /** Total captured bytes; driver default 8 MiB. */
  readonly maxBytes?: number;
  /** Total captured rows; driver default 20,000. */
  readonly maxRows?: number;
  /** Captured table count; driver default 32. */
  readonly maxTables?: number;
  /** Largest single captured row in bytes; driver default 1 MiB. */
  readonly maxRowBytes?: number;
  /** Aware-binary hygiene TTL; driver default 24h. It does not bound an
   * unaware same-schema rollback, which runs none of the aware code. */
  readonly maxAgeMs?: number;
}

/** RFC 0005 D7: every reason the read surface can name. */
export type DriverPreviousVersionReason =
  | 'not-configured'
  | 'no-previous-descriptor'
  | 'capture-exceeded-budget'
  | 'coverage-complete'
  | 'expired'
  | 'lease-inactive'
  | 'scope-revoked';

/** RFC 0005 D7 read result. `state` is always `'previousVersion'`. */
export interface DriverPreviousVersionSnapshot {
  readonly state: 'previousVersion';
  readonly available: boolean;
  readonly previousVersion?: number;
  readonly currentVersion: number;
  readonly reason?: DriverPreviousVersionReason;
  readonly rows: readonly Record<string, DriverRowValue>[];
  readonly truncated: boolean;
}

/** RFC 0005 D6: one pending commit that cannot re-encode under the new
 * schema. It names a typed reason and the offending column ONLY — never an
 * operation, a row value, or any part of the commit envelope. */
export interface DriverPreviousVersionAuditEntry {
  readonly commitId: string;
  readonly table: string;
  readonly reason:
    | 'unknown-table'
    | 'unknown-column'
    | 'missing-required-column';
  readonly column?: string;
}

/** RFC 0005 D6 pre-reset compatibility audit (advisory; drops nothing). */
export interface DriverPreviousVersionAudit {
  readonly v: 1;
  readonly atMs: number;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly pending: number;
  readonly encodable: number;
  readonly truncated: boolean;
  readonly incompatible: readonly DriverPreviousVersionAuditEntry[];
}

export interface ClientCommitOutcome {
  readonly clientCommitId: string;
  readonly status: string;
  readonly resolution: string;
  readonly replacementClientCommitId?: string;
  readonly retainedRows?: readonly {
    readonly uniqueConflicts?: readonly {
      readonly index: string;
      readonly columns: readonly string[];
      readonly rowId: string;
      readonly serverRow: DriverRow;
      readonly serverVersion: number;
    }[];
    readonly table: string;
    readonly rowId: string;
    readonly localRow: DriverRow | null;
    readonly serverRow: DriverRow | null;
    readonly serverVersion: number | null;
  }[];
}

/** SPEC §5.11: one generated authority query declaration (SYQL.md §13.3). */
export interface DriverAuthorityQuery {
  readonly name: string;
  readonly sql: string;
  readonly bind: readonly string[];
  readonly params: readonly {
    readonly name: string;
    readonly type: 'string' | 'integer' | 'float' | 'boolean' | 'json';
    readonly nullable: boolean;
  }[];
  readonly coverage: readonly {
    readonly table: string;
    readonly variable: string;
    readonly units: readonly string[];
    readonly fixedScopes?: Readonly<Record<string, string>>;
  }[];
  readonly reads: Readonly<Record<string, readonly string[]>>;
  readonly resultColumns: readonly {
    readonly name: string;
    readonly type: DriverColumnType;
    readonly nullable: boolean;
  }[];
}
export interface DriverAuthorityReadResult {
  readonly revision: string;
  readonly results: readonly {
    readonly query: string;
    readonly rows: readonly Record<string, DriverRowValue>[];
    readonly coverage: readonly {
      readonly table: string;
      readonly base: DriverWindowBase;
      readonly unit: string;
      readonly state: 'complete' | 'pending' | 'missing' | 'revoked';
    }[];
    readonly complete: boolean;
    readonly intent: readonly {
      readonly table: string;
      readonly rowId: string;
      readonly kind: 'pending' | 'retained' | 'acknowledged';
    }[];
  }[];
}
/** SPEC §8.8 transport gate states. */
export type DriverTransportGate =
  | 'closed'
  | 'pull'
  | 'open'
  | { readonly through: string };

export interface ClientCreateOptions {
  readonly authorityReads?: readonly DriverAuthorityQuery[];
  /** Harness-only native ceiling (SPEC §5.11); Rust pairing only. */
  readonly authorityColumns?: Readonly<Record<string, readonly string[]>>;
  readonly securityPreflight?: boolean;
  readonly transportGate?: Exclude<DriverTransportGate, object>;
  readonly retainFailedCommits?: boolean;
  readonly clientId: string;
  readonly schema: DriverSchema;
  readonly endpoints: ClientEndpoints;
  readonly limits?: ClientLimitsOptions;
  /**
   * SPEC §8.8 realtime policy; absent ⇒ the core default (`optional`).
   * `required` refuses a sync round while the socket is not connected.
   */
  readonly realtimePolicy?: DriverRealtimePolicy;
  /**
   * Pin the client clock (epoch ms). Scenarios exercising the §5.4
   * `urlExpiresAtMs` check set this to the server's virtual now — a
   * wall-clock client would misjudge virtual-clock expiries.
   */
  readonly nowMs?: number;
  /**
   * Advance the pinned client clock (`nowMs`) by this many ms on every sync
   * request the client sends: each round takes that long on the client clock
   * (§7.8 drive deadline scenarios).
   */
  readonly syncClockStepMs?: number;
  /** §5.11 client-side encryption keys; absent ⇒ E2EE off. */
  readonly encryption?: DriverEncryptionConfig;
  /** RFC 0005 previous-version context; absent ⇒ feature off. */
  readonly previousVersionContext?: ClientPreviousVersionContextOptions;
  /** §1.1 header source and authentication stand-in; absent ⇒ no auth. */
  readonly auth?: DriverAuth;
}

/** §4.8 window base: the variable whose values are the window units, plus
 * one value per other variable shared by every unit. */
export interface DriverWindowBase {
  readonly variable: string;
  readonly fixedScopes?: DriverUnitScopes;
}

/** Exact client-local observation output. Revisions are decimal
 * strings so the same vectors cross JSON/stdin and JavaScript losslessly. */
export interface DriverChangeBatch {
  readonly revision: string;
  readonly tables: readonly {
    readonly table: string;
    readonly scopeKeys?: readonly string[];
  }[];
  readonly windows: readonly {
    readonly baseKey: string;
    readonly units: readonly string[];
  }[];
  readonly status?: {
    readonly currentSchemaVersion: number;
    readonly outbox: number;
    readonly upgrading: boolean;
    readonly syncNeeded: boolean;
  };
  readonly conflictsChanged: boolean;
  readonly rejectionsChanged: boolean;
  readonly outcomesChanged: boolean;
  readonly appliedCommits?: readonly {
    readonly table: string;
    readonly commitSeq: number;
    readonly source: 'delta' | 'pull';
  }[];
}

export type DriverSyncIntent =
  | { readonly kind: 'none' }
  | { readonly kind: 'interactive' }
  | { readonly kind: 'background'; readonly delayMs: number };

export interface DriverQueryFailure {
  readonly id: string;
  readonly tables: readonly string[];
  readonly code:
    | 'client.storage_corrupt'
    | 'client.storage_full'
    | 'client.storage_io'
    | 'client.storage_busy'
    | 'sync.local_corrupt'
    | 'client.query_failed';
  readonly sqliteCode?: number;
  readonly atMs: number;
}

export interface DriverSyncProgress {
  readonly epoch: string;
  readonly attempt: number;
  readonly state: 'running' | 'complete' | 'failed';
  readonly phase: 'request' | 'download' | 'import';
  readonly unitId?: string | undefined;
  readonly bytesReceived: number;
  readonly rowsProcessed: number;
  readonly rowsTotal?: number | undefined;
  readonly unitRowsTotal?: number | undefined;
  readonly unitRowsProcessed?: number | undefined;
  readonly importWriteMs?: number | undefined;
  readonly importCommitMs?: number | undefined;
  readonly downloadMs?: number | undefined;
  readonly errorCode?: string;
  readonly causeKind?: string;
  readonly cause?: string;
  readonly httpStatus?: number;
  readonly retryDelayMs?: number;
}

export interface ClientInstance {
  projectionPending(
    name: string,
    limit: number,
  ): Promise<DriverProjectionPending>;
  writeProjection(
    name: string,
    epoch: number,
    rows: readonly DriverProjectionInput[],
  ): Promise<DriverProjectionWriteResult>;
  invalidateProjection(
    name: string,
    sourceIds?: readonly string[],
  ): Promise<void>;
  drainProjectionPending(): Promise<
    readonly { type: 'projectionPending'; name: string }[]
  >;
  purgeLocalData(
    purgeId: string,
    targets: readonly (
      | { table: string; selectors: Record<string, string[]> }
      | { projection: string }
    )[],
  ): Promise<{
    alreadyApplied: boolean;
    purgedRows: number;
    droppedCommits: number;
  }>;
  rebootstrapLocalData(rebootstrapId: string): Promise<void>;
  authorityRead(
    requests: readonly {
      readonly query: string;
      readonly params: Readonly<
        Record<string, string | number | boolean | null>
      >;
    }[],
  ): Promise<DriverAuthorityReadResult>;
  beginSecurityPreflight(): Promise<void>;
  /** §5.11: `encryption` installs that keyring on activation. */
  activateSecurity(encryption?: DriverEncryptionConfig): Promise<void>;
  /** §5.11: extend the active keyring; reveals the rows sealed under the new keys. */
  addEncryptionKeys(keys: DriverEncryptionConfig['keys']): Promise<void>;
  /**
   * §1.1 FFI hosts: set the pinned client clock (`nowMs`) while a request may
   * wait on the header source, so the 30 s bound runs without a real wait.
   * Absent on hosts without a bounded header wait; scenarios needing it skip.
   */
  setClock?(nowMs: number): Promise<void>;
  /** §4.1: register one unit; returns its derived id. */
  subscribe(scopes: DriverUnitScopes): Promise<string>;
  /** Register several units in one local transaction; returns their ids. */
  subscribeMany(units: readonly DriverUnitScopes[]): Promise<string[]>;
  /** Release the explicit reference to a unit (§4.1). */
  unsubscribe(id: string): Promise<void>;

  /**
   * §4.8 windowed subscriptions: set the live units (scope values) of a
   * window base. Additive — a driver that predates windowing omits it, and
   * scenarios requiring it skip on that driver.
   */
  setWindow?(base: DriverWindowBase, units: readonly string[]): Promise<void>;
  /**
   * §4.8 completeness oracle (I3): the windowed-in units for a base, plus
   * the subset still bootstrap-pending (registered, bootstrap not yet
   * completed — not complete until it lands; zero rows still complete).
   */
  windowState?(base: DriverWindowBase): Promise<{
    readonly units: readonly string[];
    readonly pending: readonly string[];
    readonly revoked: readonly string[];
  }>;
  timeWindowSugar(
    createdAtMs: number,
    count: number,
    unit: 'month',
    nowMs: number,
  ): Promise<{ readonly bucket: string; readonly units: readonly string[] }>;

  /** Revisioned observation/conformance surface. */
  localRevision?(): Promise<string>;
  statusSnapshot?(): Promise<{
    readonly currentSchemaVersion: number;
    readonly outbox: number;
    readonly upgrading: boolean;
    readonly upgradeKeptTables: boolean;
    readonly syncNeeded: boolean;
  }>;
  querySnapshot?(
    sql: string,
    params?: readonly DriverRowValue[],
    coverage?: readonly {
      readonly table: string;
      readonly base: DriverWindowBase;
      readonly units: readonly string[];
    }[],
    owner?: { readonly id: string; readonly tables: readonly string[] },
  ): Promise<{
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
  }>;
  diagnosticsSnapshot?(): Promise<{
    /** §4.5 replica cursor; `-1` while no unit is live. */
    readonly replicaCursor: number;
    /** Units the next registration list carries (§4.1). */
    readonly activeUnits: number;
    /** §7.6 registered units per state; no unit id appears. */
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
  }>;
  /**
   * §7.5: one atomic read over several read-only statements plus window
   * coverage, subscription catch-up states, and commit deliveries, all from
   * one revision and one read transaction. Present iff the client driver
   * exposes the snapshot-read surface.
   */
  snapshotRead?(request: {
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
  }): Promise<DriverSnapshotRead>;
  drainProgress?(): Promise<readonly DriverSyncProgress[]>;
  progressSnapshot?(): Promise<DriverSyncProgress | undefined>;
  drainChangeBatches?(): Promise<readonly DriverChangeBatch[]>;
  drainSyncIntents?(): Promise<readonly DriverSyncIntent[]>;

  /** Record one atomic local commit (§7.1); returns its clientCommitId. */
  mutate(mutations: readonly ClientMutation[]): Promise<string>;
  /** §7.2.3: the page mints `replacementClientCommitId`. */
  replacePendingCommit(
    clientCommitId: string,
    mutations: readonly ClientMutation[],
    replacementClientCommitId: string,
  ): Promise<string>;
  patch(
    table: string,
    rowId: string,
    partial: DriverRow,
    baseVersion?: number,
  ): Promise<string>;

  /** One combined push+pull round (§1.5, §7.2). Never throws: transport
   * and protocol failures come back as `{ ok: false }`. */
  sync(): Promise<ClientSyncResult>;
  /** Pull until quiescent (bootstrap pages, resets, delivered commits).
   * `timeoutMs` is the §7.8 drive deadline; absent ⇒ the core default. */
  syncUntilIdle(
    maxRounds?: number,
    timeoutMs?: number,
  ): Promise<ClientSyncResult>;
  proveCurrentBase(
    clientCommitId: string,
    maxRounds?: number,
  ): Promise<
    | { readonly proven: false; readonly reason: string }
    | {
        readonly proven: true;
        readonly rows: readonly {
          readonly table: string;
          readonly rowId: string;
          readonly serverRow: DriverRow | null;
          readonly serverVersion: number | null;
        }[];
      }
  >;

  /** All local rows of a table, ordered by rowId. */
  readRows(table: string): Promise<ClientRowState[]>;
  commitOutcomes(): Promise<ClientCommitOutcome[]>;
  resolveCommitOutcome(
    clientCommitId: string,
    resolution: 'resolved_keep_server' | 'superseded',
    replacementClientCommitId?: string,
  ): Promise<void>;
  /** §7.2.2: keep the local intent of an active outcome; returns the
   * held replacement's commit id. */
  replaceCommitOutcome(clientCommitId: string): Promise<string>;
  conflicts(): Promise<ClientConflict[]>;
  rejections(): Promise<ClientRejection[]>;
  /** Outbox commit ids still pending, FIFO order (§7.1). */
  pendingCommitIds(): Promise<string[]>;
  /** Pending outbox commits, FIFO order (§7.1), exactly as the core's
   * `pendingCommits` emits them; scenarios compare the raw JSON. */
  pendingCommits(): Promise<readonly unknown[]>;
  /** The §6.1 sparse push payload bytes of every pending upsert operation,
   * FIFO — exactly what the next push round would put on the wire. Used by
   * B.21(h) to pin cross-core byte identity. */
  pendingPayloads?(): Promise<Uint8Array[]>;
  /** §4.1 state of one registered unit; `undefined` when none holds `id`. */
  unitState(id: string): Promise<ClientUnitState | undefined>;
  /** Every registered unit in registration order. */
  units(): Promise<readonly ClientUnitState[]>;
  /** §4.5 replica cursor; `-1` while no unit is live. */
  replicaCursor(): Promise<number>;
  schemaFloor(): Promise<
    | {
        readonly requiredSchemaVersion?: number;
        readonly latestSchemaVersion?: number;
      }
    | undefined
  >;
  /** §7.3.5: the client's opaque auth-lease state, or undefined. */
  leaseState(): Promise<
    | {
        readonly leaseId?: string;
        readonly expiresAtMs?: number;
        readonly errorCode?: string;
      }
    | undefined
  >;
  /** §7.4.5: true while a schema-bump reset + first re-bootstrap is in
   * flight (undefined for a driver that predates the schema-bump rung). */
  upgrading?(): Promise<boolean>;

  /**
   * RFC 0005 D7: read the captured pre-bump rows. Present iff the client
   * driver implements retained previous-version context — a driver that omits
   * it makes a scenario that needs it SKIP (never a silent pass). `state` is
   * always `'previousVersion'`; the container never makes
   * `querySnapshot().coverage` complete.
   */
  previousVersionSnapshot?(spec: {
    readonly table: string;
    readonly rowIds?: readonly string[];
    readonly limit?: number;
  }): Promise<DriverPreviousVersionSnapshot>;
  /** RFC 0005 D6: the advisory pre-reset compatibility audit, or undefined. */
  previousVersionAudit?(): Promise<DriverPreviousVersionAudit | undefined>;
  /** RFC 0005 A2/D9: drop the container and both metadata records. Idempotent
   * — a second call reports `{ present: false, discarded: false }`. */
  previousVersionDiscard?(): Promise<{
    readonly present: boolean;
    readonly discarded: boolean;
  }>;

  /**
   * §7.4.2: the "app ships new code" step — recreate the client core with a
   * NEW generated schema while KEEPING this client's local database
   * (identity, outbox, and existing tables). Models a real upgrade: the
   * boot-time §7.4.1 marker check fires and drives the wipe/re-bootstrap
   * flow. Returns the new instance; the old handle MUST NOT be used after.
   * Present only for client drivers that support keeping the DB (additive).
   */
  recreateWithSchema?(schema: DriverSchema): Promise<ClientInstance>;

  /**
   * §5.9 blob API. `uploadBlob` stages bytes and returns the canonical
   * `blob_ref` string to store in a column (upload flushed before the next
   * push, B4). `fetchBlob` resolves bytes (cache hit or download) as a
   * `{ $bytes }` value. Present iff the client driver supports blobs.
   */
  uploadBlob?(
    bytes: Uint8Array,
    options?: { readonly mediaType?: string; readonly name?: string },
  ): Promise<string>;
  fetchBlob?(blobIdOrRef: string): Promise<{ readonly $bytes: string }>;

  /** Harness-only SQLite fault setup; absent from the shipping command API. */
  executeStorageSql?(sql: string): Promise<void>;
  /** Harness-only request capture barrier, followed by its deferred apply. */
  prepareRound?(): Promise<void>;
  completeRound?(): Promise<ClientSyncResult>;

  setTransportGate(state: DriverTransportGate): Promise<void>;
  transportGate(): Promise<DriverTransportGate>;
  connectRealtime(): Promise<void>;
  disconnectRealtime(): Promise<void>;
  /**
   * SPEC §8.8: the socket dies without a deliberate disconnect (the host's
   * loss notification). A driver that omits it makes a scenario that needs
   * loss SKIP, never silently pass.
   */
  loseRealtime?(): Promise<void>;
  /** §8: a hello/wake-up asked for a pull that has not run yet. */
  syncNeeded(): Promise<boolean>;

  /** §8.6: publish (or clear, `doc: null`) a scope-keyed presence document. */
  setPresence?(
    scopeKey: string,
    doc: Record<string, unknown> | null,
  ): Promise<void>;
  /** §8.6: the peers currently present on a scope key. */
  presence?(scopeKey: string): Promise<readonly ClientPresencePeer[]>;
  /** §8.7: scopes-changed events the client surfaced since creation. */
  scopesChanged?(): Promise<number>;

  /**
   * §5.10.4/§5.10.5 native CRDT convenience: a client that can AUTHOR crdt
   * edits in its own core (the Rust core via its `crdt-yjs` commands, the TS
   * core via `@syncular/crdt-yjs`'s `YjsColumn`). The edit loads the row's
   * current merged `crdt` column bytes, applies the op, and pushes the full
   * state baseVersion-less through `mutate`. Present iff the driver supports
   * native crdt authoring — scenarios requiring it (`requires: ['crdt']` plus
   * a `client.crdtText` presence check) skip on a driver that lacks it. The
   * cross-core proof runs the SAME scenario against the Rust client core and
   * the TS server, and vice versa, asserting byte-identical convergence.
   */
  crdtText?(input: {
    readonly table: string;
    readonly rowId: string;
    readonly column: string;
    readonly name?: string;
  }): Promise<string>;
  crdtInsertText?(input: {
    readonly table: string;
    readonly rowId: string;
    readonly column: string;
    readonly name?: string;
    readonly index: number;
    readonly value: string;
  }): Promise<void>;
  crdtDeleteText?(input: {
    readonly table: string;
    readonly rowId: string;
    readonly column: string;
    readonly name?: string;
    readonly index: number;
    readonly len: number;
  }): Promise<void>;
  crdtApplyUpdate?(input: {
    readonly table: string;
    readonly rowId: string;
    readonly column: string;
    readonly update: Uint8Array;
  }): Promise<void>;

  close(): Promise<void>;
}

/** §8.6 a peer present on a scope key, as the driver surfaces it. */
export interface ClientPresencePeer {
  readonly actorId: string;
  readonly clientId: string;
  readonly doc: Record<string, unknown>;
}

export interface ClientDriver {
  readonly name: string;
  create(options: ClientCreateOptions): Promise<ClientInstance>;
}

// ---------------------------------------------------------------------------
// CodecDriver — the golden-vector conformance stage (Appendix A)
// ---------------------------------------------------------------------------

export type CodecRoundtrip =
  | {
      readonly ok: true;
      /** Byte-exact re-encode of the decoded value. */
      readonly bytes: Uint8Array;
      /** §11 canonical JSON debug rendering, as a JSON string. */
      readonly renderedJson: string;
    }
  | { readonly ok: false; readonly errorCode: string };

export interface CodecDriver {
  readonly name: string;
  /** Decode an SSP2 message, render it (§11), re-encode it (§9). */
  messageRoundtrip(bytes: Uint8Array): Promise<CodecRoundtrip>;
  /** Same for a standalone SSG2 rows segment (§5.2). */
  segmentRoundtrip(bytes: Uint8Array): Promise<CodecRoundtrip>;
  /** §8.1: is this JSON control text a known server event? */
  realtimeKnown(text: string): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Pairing
// ---------------------------------------------------------------------------

export interface Pairing {
  readonly server: ServerDriver;
  readonly client: ClientDriver;
  readonly codec: CodecDriver;
}

/** Marker text inside the `storage-fault` exception; never on the wire. */
export const STORAGE_FAULT_SECRET = 'storage-fault-secret-7f3a';
