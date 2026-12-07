import { HOST_COALESCE_MS, HOST_DRIVE, ONE_TRANSACTION } from './host-drive';
import { BLOB_COMMIT_REFS } from './blob';
import type {
  AuthorityReadPolicy,
  AuthorityReadRequest,
  AuthorityReadResult,
} from './authority';
import type { OutboxControl } from './outbox-control';
import { hasUniqueIndex, pkSqlValue } from './schema';
import { OUTCOMES_TABLE } from './outcomes';
import { OUTBOX_TABLE } from './outbox';
import { RETAINED_ROWS } from './failed-overlay';
import {
  dropFailedRows,
  failedOverlayCommits,
  retainFailedRows,
  restoreFailedBases,
  type OverlayScope,
  uniqueConflicts,
} from './failed-overlay';
import {
  ProgressEmitter,
  type SyncProgress,
  type SyncProgressListener,
} from './progress';
/**
 * SyncClient implements the client side of SPEC.md §§3–8.
 *
 * A plain library running on whatever thread it is constructed on
 * Storage is behind `ClientDatabase`, network
 * behind `SyncTransport`/`SegmentDownloader`/`RealtimeConnector`, multi-tab
 * ownership behind `LeaderLock`. One combined push+pull request per
 * `sync()` round (§7.2); local reads go straight to the database.
 */
import {
  type CommitFrame,
  canonicalScopeJson,
  decodeResponse,
  DecodeError,
  decodeRow,
  decodeRowsSegment,
  encodeRequest,
  encodeRow,
  encodeSparseRow,
  encodePresencePublish,
  isRoundFailureCode,
  MessageStreamScanner,
  PROTOCOL_WIRE_VERSION,
  type PresenceErrorCode,
  type PushResultFrame,
  parseJsonDocument,
  parseRealtimeServerEvent,
  type RealtimePresenceEvent,
  REALTIME_TAG_DELTA,
  REALTIME_TAG_ROUND,
  type RejectionDetails,
  type RequestFrame,
  type ResponseMessage,
  type RowColumn,
  type RowValue,
  type LiveStartFrame,
  type PullHeaderFrame,
  registrationDigest,
  type ScopeMap,
  type SegmentRefFrame,
  type SubEndFrame,
  type SubStartFrame,
  unitId,
  type UnitScopes,
  type WakeReason,
  definedObject,
} from '@syncular/core';
import { EncryptError } from '@syncular/core';
import { EncodeError } from '@syncular/core';
import {
  applyCommitFrame,
  type ApplyStep,
  applyRowsSegment,
  applySqliteSegment,
  deleteLocalRow,
  deleteScopedRows,
  dropRetainedThrough,
  localScopePredicate,
  retainsRows,
  ownsLocalRow,
  evictScopedRows,
  yieldToHost,
  upsertLocalRow,
} from './apply';
import {
  type BlobRef,
  type BlobTransport,
  type CachedBlob,
  clearPendingUpload,
  computeBlobId,
  deleteUnreferencedCachedBlobs,
  enforceBlobCacheCap,
  ensureBlobSchema,
  getCachedBlob,
  listPendingUploads,
  parseBlobRef,
  putCachedBlob,
  recordPendingUpload,
  schemaHasBlobs,
  serializeBlobRef,
} from './blob';
import type { ClientDatabase, SqlRow, SqlValue } from './database';
import type { DevtoolsRegistrar } from './devtools';
import {
  CLIENT_DIAGNOSTICS_VERSION,
  ClientDiagnosticsEmitter,
  type ClientDiagnosticsListener,
  type ClientDiagnosticsSnapshot,
  type ClientDiagnosticsStorage,
  type DiagnosticLastChange,
  type DiagnosticLastRound,
  type DiagnosticQueryFailure,
  MAX_DIAGNOSTIC_DOMAINS,
  MAX_DIAGNOSTIC_QUERY_FAILURES,
  type RealtimePolicy,
  type RealtimeState,
} from './diagnostics';
import {
  decryptRowValues,
  type EncryptionKeyringConfig,
  installKeys,
  type Keyring,
} from './encryption';
import {
  ClientSyncError,
  invalidRequest,
  classifySqliteFailure,
  isHeaderRefusalCause,
  isStableCode,
  REALTIME_LOST_CODE,
  RealtimeUnavailableError,
  transportFailed,
  localStateCorrupt,
  projectionUnknown,
} from './errors';
import {
  ChangeAccumulator,
  ChangeEmitter,
  type ClientChangeListener,
  type CommandResult,
  InvalidationEmitter,
  type InvalidationListener,
  invalidationFromChange,
  type LocalRevision,
  type SyncIntent,
  type SyncStatusSnapshot,
} from './invalidation';
import {
  type LeaderLease,
  type LeaderLock,
  singleOwnerLock,
} from './leader-lock';
import {
  type CompiledLocalDataPurge,
  type CompiledLocalDataPurgeTarget,
  compileLocalDataPurge,
  type LocalDataPurgeInput,
  type LocalDataPurgeResult,
  localDataPurgeMetaKey,
  localDataPurgeTargetMatches,
} from './local-purge';
import {
  compileLocalDataRebootstrap,
  type LocalDataRebootstrapInput,
  type LocalDataRebootstrapResult,
  localDataRebootstrapMetaKey,
} from './local-rebootstrap';
import {
  decodeLocalDataRebootstrapReceipt,
  encodeLocalDataRebootstrapReceipt,
} from './local-rebootstrap-receipt';
import {
  appendOutboxCommit,
  chainsOn,
  deleteOutboxCommit,
  encodeOutboxCommit,
  listOutbox,
  iterateOutbox,
  countOutbox,
  listOutboxBeforeImages,
  type OutboxBeforeImage,
  type OutboxCommit,
  OutboxEncodeError,
  type OutboxOperation,
  replaceOutboxBeforeImages,
} from './outbox';
import {
  activeFailureRecords,
  type CommitOperationOutcome,
  type CommitOutcome,
  type CommitOutcomeQuery,
  type ConflictRecord,
  isStoredOperation,
  listCommitOutcomes,
  persistCommitOutcomeResolution,
  persistedCommitOutcome,
  pruneCommitOutcomes,
  type RejectionRecord,
  type RetainedCommitRow,
  type ResolveCommitOutcomeInput,
  commitOutcome as readCommitOutcome,
  type PendingDecision,
  pendingDecisions,
  recordCommitOutcome,
  scrubPurgedOutcomes,
} from './outcomes';
import {
  clearPreviousVersionMeta,
  clearPreviousVersionRefusal,
  dropPreviousVersionContainer,
  PREVIOUS_VERSION_CONTAINER_NAME,
  type PreviousVersionAudit,
  type PreviousVersionContext,
  type PreviousVersionReason,
  type PreviousVersionReadSpec,
  type PreviousVersionRecord,
  type PreviousVersionSnapshot,
  setLocalSchemaDescriptor,
  withPreviousVersionContainer,
} from './previous-version';
import type {
  ProjectionStore,
  ProjectionInput,
  ProjectionPending,
  ProjectionPendingEvent,
  ProjectionWriteResult,
  compileLocalProjections,
} from './projection';
import {
  bytesToHex,
  type ClientSchema,
  type CompiledClientSchema,
  type CompiledClientTable,
  compileClientSchema,
  hexToBytes,
  matchesLocalScopes,
  resetLocalReplica,
  ensureLocalBookkeepingSchema,
  ensureLocalSyncedSchema,
  fromSqlValue,
  coerceSqlRepresentation,
  localColumnType,
  type JsonRowValue,
  jsonToRowValue,
  LOCAL_SCHEMA_VERSION_KEY,
  normalizeRecordKeys,
  OPTIMISTIC_VERSION,
  quoteIdent,
  recordToRowValues,
  rowValueToJson,
  SEALED_COLUMN,
  SEALED_KEY_COLUMN,
  SYNC_VERSION_COLUMN,
  stripSyncColumns,
  toSqlValue,
} from './schema';
import {
  bootstrapping,
  bumpLocalRevision,
  covers,
  coverageCandidates,
  deleteUnit,
  ECHO_DIGEST_KEY,
  getLocalRevision,
  getMeta,
  getUnit,
  loadUnits,
  META_TABLE,
  owning,
  pairScopes,
  pruneUnknownUnits,
  recordAppliedRows,
  REGISTERED_DIGEST_KEY,
  REPLICA_CURSOR_KEY,
  replicaCursor,
  saveUnit,
  saveUnitScopeSchema,
  UNITS_TABLE,
  setMeta,
  type UnitRecord,
  unitOwners,
  unitStateCorrupt,
} from './state';
import type {
  RealtimeConnector,
  RealtimeSocket,
  SegmentDownloader,
  SyncTransport,
  TransportContext,
} from './transport';
import {
  deletePendingEviction,
  loadPendingEvictions,
  loadWindowUnits,
  savePendingEviction,
  type WindowBase,
  windowBaseKey,
  windowRefs,
  WINDOWS_TABLE,
  windowUnitScopes,
} from './window';

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

export type MutationInput =
  | {
      readonly table: string;
      readonly op: 'upsert' | 'patch';
      /** Column-keyed full row for upsert, or primary key plus present columns for patch. */
      readonly values: Readonly<Record<string, unknown>>;
      readonly baseVersion?: number;
    }
  | {
      readonly table: string;
      readonly op: 'delete';
      readonly rowId: string;
      readonly baseVersion?: number;
    };

export type {
  CommitOperationOutcome,
  CommitOutcome,
  CommitOutcomeQuery,
  RetainedCommitRow,
  ConflictRecord,
  RejectionRecord,
  ResolveCommitOutcomeInput,
} from './outcomes';

/** §7.2.2: without `replacement`, the decision keeps the local intent. */
export interface ReplaceCommitOutcomeInput {
  readonly clientCommitId: string;
  readonly sequence: number;
  readonly replacement?: readonly MutationInput[] | undefined;
}

export interface SchemaFloor {
  readonly requiredSchemaVersion?: number;
  readonly latestSchemaVersion?: number;
}

/**
 * §7.3.5: the client's view of its current auth lease — opaque state, the
 * mirror of `schemaFloor`. `leaseId`/`expiresAtMs` come from the last
 * `LEASE` frame; `errorCode` is set (and syncing stops on the lease) when
 * the server rejects a round with a request-level lease code (§7.3.4).
 * The lease is never cryptographically verified by the client (§7.3
 * non-goal 1), and lease errors never purge local data (§7.3.4).
 */
export interface LeaseState {
  readonly leaseId?: string;
  readonly expiresAtMs?: number;
  /** `sync.auth_lease_required` | `sync.auth_lease_revoked` when stopped. */
  readonly errorCode?: string;
}

export interface SyncSummary {
  /** Commits sent in this round's push half. */
  readonly pushed: number;
  /** clientCommitIds drained (`applied` or `cached`, §6.3). */
  readonly applied: readonly string[];
  /** clientCommitIds rejected and dropped from the outbox. */
  readonly rejected: readonly string[];
  /** clientCommitIds kept for retry (`sync.idempotency_cache_miss`). */
  readonly retryable: readonly string[];
  /** New conflict records surfaced this round. */
  readonly conflicts: readonly ConflictRecord[];
  /** `COMMIT` frames applied locally. */
  readonly commitsApplied: number;
  /** Snapshot rows applied from segments. */
  readonly segmentRowsApplied: number;
  /** Ids of the units still catching up after the round (§4.1). */
  readonly bootstrapping: readonly string[];
  /** Units reset via `sync.cursor_expired` (§4.6). */
  readonly resets: readonly string[];
  /** Units revoked this round (§3.3 purge ran). */
  readonly revoked: readonly string[];
  /** Units stopped by a fatal configuration error (§3.3/§5.6 fail-closed:
   * no local scope-column mapping). */
  readonly failed: readonly string[];
  /** Present when the server declared a schema floor — syncing stopped. */
  readonly schemaFloor?: SchemaFloor;
  /** §6.1 splitBatch: outbox commits held back from THIS request because
   * including them would exceed the per-request operation cap. They remain
   * queued; sync-needed stays raised and `syncUntilIdle` keeps going. */
  readonly deferredCommits?: number;
}

/**
 * The result of `syncUntilIdle`. The report aggregates every round that ran;
 * `budgetExhausted` is true when the round budget or the drive deadline ran
 * out with the client not idle. An exhausted run is a partial success, never
 * idle.
 */
export interface SyncIdleResult extends SyncSummary {
  readonly budgetExhausted: boolean;
}

export interface SyncIdleOptions {
  /** §7.8: a strict positive round count. Default: 20. */
  readonly maxRounds?: number | undefined;
  /**
   * Total budget for one drive, across every round, on the client clock. A
   * drive past it after a completed round resolves with `budgetExhausted`.
   * Each round is bounded by it on its own: a round that reaches it rejects
   * the drive with `sync.idle_timeout` and is aborted. Default: 60,000 ms.
   * `Infinity` disables the bound.
   */
  readonly timeoutMs?: number;
  /** §8.4: set by the shipped host loops only; see `HOST_DRIVE`. */
  readonly [HOST_DRIVE]?: true;
}

export type CurrentBaseProof =
  | { readonly proven: true; readonly rows: readonly RetainedCommitRow[] }
  | {
      readonly proven: false;
      readonly reason:
        | 'offline'
        | 'sync_failed'
        | 'schema_floor'
        | 'budget_exhausted'
        | 'snapshot_failed'
        | 'missing_coverage'
        | 'revoked'
        | 'outcome_unavailable';
    };

export interface SyncClientLimits {
  readonly limitCommits?: number;
  readonly limitSnapshotRows?: number;
  readonly maxSnapshotPages?: number;
  /**
   * §4.2 accept bitmask; defaults to inline + external rows (0b0011)
   * plus SQLite images and signed URLs when supported. Both image chunks
   * and rows blocks commit before yielding to local reads (§7.8).
   */
  readonly accept?: number;
  /**
   * Maximum retained durable commit outcomes. Old applied/cached or resolved
   * entries are pruned first; unresolved conflicts/rejections are never
   * deleted to satisfy this cap. Defaults to 1,000.
   */
  readonly outcomeRetentionMaxEntries?: number;
  /** §7.1: maximum whole commits in one push request. Default: unbounded. */
  readonly maxPushCommitsPerRequest?: number;
  /**
   * §7.1: maximum operations across the push commits in one request. Default
   * 500. A first commit that alone exceeds it is a typed
   * `client.push_request_too_large` capacity error and stays queued.
   */
  readonly maxPushOperationsPerRequest?: number;
  /**
   * §7.1: maximum bytes of the complete encoded SSP2 request (8-byte
   * envelope, request header, push commits, pull header, unit and progress
   * frames,
   * framing, and any §5.11 ciphertext). Default: unbounded. A request whose
   * fixed frames alone exceed it, or whose first commit alone does not fit,
   * raises `client.push_request_too_large` and stays queued.
   */
  readonly maxPushRequestBytes?: number;
  /**
   * §5.9.7 B1 blob-cache size cap (bytes). When the sum of cached body sizes
   * exceeds it, unreferenced bodies without pending work are evicted oldest
   * first after each cache write. Referenced bodies stay cached even past the
   * cap. Absent: retain until storage pressure.
   */
  readonly blobCacheMaxBytes?: number;
}

export interface SyncClientConfig {
  /** Explicit development console registry; absent means no registration. */
  readonly devtools?: DevtoolsRegistrar;
  /** SPEC §8.8 transport gate at construction; default `open`. */
  readonly transportGate?: Exclude<TransportGate, object>;
  /** Keep rejected/conflicting local intent visible until explicit resolution. */
  readonly retainFailedCommits?: boolean;
  readonly database: ClientDatabase;
  readonly schema: ClientSchema;
  readonly transport: SyncTransport;
  readonly segments?: SegmentDownloader;
  /** Blob upload/download (§5.9). Required to use `uploadBlob`/`fetchBlob`. */
  readonly blobs?: BlobTransport;
  readonly realtime?: RealtimeConnector;
  /**
   * SPEC §8.8: how sync rounds treat the realtime binding. `optional`
   * (default) rides a connected socket and otherwise uses `POST /sync`.
   * `required` refuses a round with `RealtimeUnavailableError` while the
   * socket is not connected and never falls back to HTTP. `off` never uses
   * realtime; an explicit `connectRealtime` fails with `sync.invalid_request`.
   * `required` without a `realtime` connector is refused at construction.
   */
  readonly realtimePolicy?: RealtimePolicy;
  /**
   * SPEC §8.5: the server's heartbeat interval in ms, default 30,000. The
   * socket's first `heartbeat` event arms a watchdog; once armed, twice the
   * interval without an inbound frame loses the socket with
   * `transport.timeout` (`causeKind` `heartbeat`).
   */
  readonly realtimeHeartbeatMs?: number;
  /** Timer seam for the heartbeat watchdog and the `syncUntilIdle` round
   * bound; defaults to `setTimeout`. */
  readonly schedule?: (callback: () => void, delayMs: number) => () => void;
  /** Stable per-device id (§1.5); defaults to a persisted random UUID. */
  readonly clientId?: string;
  readonly leaderLock?: LeaderLock;
  readonly lockName?: string;
  readonly limits?: SyncClientLimits;
  readonly now?: () => number;
  /** §8: hello `requiresSync` or a wake-up — run a pull soon. */
  readonly onSyncNeeded?: (reason: 'startup' | 'hello' | WakeReason) => void;
  /** Exact core-owned scheduling intent. Hosts consume this to run an
   * event-driven retry deadline without polling or inferring sync state. */
  readonly onSyncIntent?: (intent: SyncIntent) => void;
  readonly onConflict?: (conflict: ConflictRecord) => void;
  /**
   * §7.4.5: the schema-bump `upgrading` state changed. `true` when a reset
   * (wipe + re-bootstrap) began, `false` when the first post-reset
   * bootstrap round reached idle — the app's cue to re-run live queries.
   */
  readonly onUpgrading?: (upgrading: boolean) => void;
  /**
   * §8.6 presence: a scope-mate's presence on a key this client holds
   * changed (join/update/leave). Fired after the local presence map is
   * updated — the app's cue to re-render who's-online. `error` is set when
   * the server refused this client's own publish on `scopeKey` (§8.6.2);
   * the map is unchanged then.
   */
  readonly onPresence?: (scopeKey: string, error?: PresenceErrorCode) => void;
  /**
   * §5.11 client-side encryption: the keyring (`keys`, `keyIdColumns`) for
   * columns the generated schema marks `encrypted`. The constructor validates and
   * installs it; `addEncryptionKeys` extends it later. Absent ⇒ a schema with
   * encrypted columns fails loud on the first encode or apply.
   */
  readonly encryption?: EncryptionKeyringConfig;
  /**
   * Open the local replica in the fail-closed security preflight state.
   *
   * Preflight opens/migrates the database but suppresses every protected read,
   * mutation, subscription, transport, realtime, presence, and blob operation.
   * Only lifecycle/status inspection and `purgeLocalData` remain available.
   * Install the post-authentication keyring and release the gate with
   * `activateSecurity`. This is mutually exclusive with `encryption`: secure
   * hosts must not materialize key bytes before their preflight has passed.
   */
  readonly securityPreflight?: boolean;
  readonly authorityReads?: AuthorityReadPolicy;
  readonly createProjections?: typeof compileLocalProjections;
  /** §7.2.3/§8.8: `defineOutboxControl()` enables `replacePendingCommit`
   * and the `through` transport gate. */
  readonly outboxControl?: OutboxControl;
  /**
   * RFC 0005 previous-version context, from `definePreviousVersionContext()`
   * in `@syncular/client/previous-version`. When absent, a schema bump
   * captures nothing apart from the schema-descriptor write and the
   * unconditional orphan sweep. It is not a security control.
   *
   * When set, the §7.4.3 reset captures a bounded typed copy of the pre-reset
   * rows and `previousVersionSnapshot()` can read it until coverage completes,
   * the lease ends, a scope is revoked, the TTL passes, the data is purged, or
   * the host discards it. Any other value fails construction with
   * `client.previous_version_unconfigured`.
   */
  readonly previousVersionContext?: PreviousVersionContext;
}

/** The fail-closed local-replica security lifecycle shared by every host. */
export type SecurityLifecycle = 'preflight' | 'active';
/** SPEC §8.8: `pull` syncs down and sends no commit; `through` also pushes
 * the outbox up to and including one pending commit. */
export type TransportGate =
  'closed' | 'pull' | 'open' | { readonly through: string };

/** Stable client-local error while protected operations are preflight-gated. */
/** Shared by the direct client and the native bridge. */
export const PREFLIGHT_KEYRING_CONFLICT =
  'securityPreflight and encryption are mutually exclusive';
export const SECURITY_PREFLIGHT_REQUIRED_CODE =
  'client.security_preflight_required';

/** Key material installed atomically when a direct client becomes active. */
export interface SecurityActivation {
  readonly encryption?: EncryptionKeyringConfig;
}

/** §8.6 a peer's ephemeral presence document on a scope key. */
export interface PresencePeer {
  readonly actorId: string;
  readonly clientId: string;
  readonly doc: Record<string, unknown>;
}

/**
 * The live state of a window base (§4.8) — the completeness oracle (I3),
 * as plain serializable data so it crosses the worker/follower boundary
 * unchanged. `units` are the scope values currently windowed-in; a query
 * touching only these is answerable in full locally. Use
 * {@link windowComplete} for the per-value verdict a live query renders
 * "this data may be partial" from.
 */
export interface WindowState {
  /** Windowed-in units for this base, ordered by value. */
  readonly units: readonly string[];
  /**
   * Windowed-in values whose unit is not complete (§4.8): bootstrapping
   * (cursor `-1` or a resume token), revoked or failed. Between `setWindow`
   * and the bootstrap landing, the local replica for a pending value may be
   * empty or partial; it MUST NOT be rendered as complete.
   */
  readonly pending: readonly string[];
  /**
   * The pending values whose unit the server revoked (`sync.scope_revoked`,
   * §3.3): a refusal, not a running bootstrap.
   */
  readonly revoked: readonly string[];
}

/** One generated/raw query's required window units for a table (SPEC §7.5). */
export interface WindowCoverage {
  readonly table: string;
  readonly base: WindowBase;
  readonly units: readonly string[];
}

export interface WindowUnitRef {
  readonly baseKey: string;
  readonly unit: string;
}

export interface CoverageSnapshot {
  readonly complete: boolean;
  readonly pending: readonly WindowUnitRef[];
  readonly missing: readonly WindowUnitRef[];
  /** The pending units whose unit is revoked (`sync.scope_revoked`, §3.3). */
  readonly revoked: readonly WindowUnitRef[];
}

export interface QueryReadSpec {
  readonly sql: string;
  readonly params?: readonly SqlValue[];
  readonly coverage?: readonly WindowCoverage[];
  /**
   * SPEC §7.5: the owning query. A failed owned read is reported in
   * `diagnosticsSnapshot().queryFailures` until the owner reads successfully.
   * The id is application-owned and must never contain PHI.
   */
  readonly owner?: QueryOwner;
}

export interface QueryOwner {
  readonly id: string;
  readonly tables: readonly string[];
}

export interface QuerySnapshot<Row = SqlRow> {
  readonly revision: LocalRevision;
  readonly rows: readonly Row[];
  readonly coverage: CoverageSnapshot;
}

/** §7.5: one read-only statement in an atomic snapshot read. */
export interface SnapshotStatement {
  readonly sql: string;
  readonly params?: readonly SqlValue[];
}

/**
 * §7.5: the catch-up state of one unit as persisted in the snapshot, never
 * the mutable owner cache. `unknown` means the client does not currently hold
 * the unit (never registered, released, or removed).
 */
export type UnitCatchup =
  | { readonly state: 'unknown'; readonly id: string }
  | {
      readonly state: 'known';
      readonly id: string;
      readonly status: 'active' | 'revoked' | 'failed';
      readonly live: boolean;
      /** The unit's cursor while it catches up, the replica cursor while live. */
      readonly cursor: number;
      readonly hasResumeToken: boolean;
      /** True only for an `active` unit that is live or post-bootstrap. */
      readonly bootstrapComplete: boolean;
      /** True only for an `active` unit with cursor `-1` or a resume token. */
      readonly knownPendingPages: boolean;
      readonly reasonCode?: string;
    };

/**
 * §7.5: delivery status for one client commit id. `pending` while the id still
 * has an outbox entry (outbox precedence), otherwise the journal outcome with
 * its `retainedRows`, otherwise an explicit `unknown` (never held, or pruned
 * by retention).
 */
export type CommitDelivery =
  | { readonly status: 'pending'; readonly clientCommitId: string }
  | {
      readonly status: 'known';
      readonly clientCommitId: string;
      readonly outcome: CommitOutcome;
    }
  | { readonly status: 'unknown'; readonly clientCommitId: string };

/** §7.5: one atomic read request over a single SQLite read transaction. */
export interface SnapshotReadRequest {
  readonly statements: readonly SnapshotStatement[];
  readonly coverage?: readonly WindowCoverage[];
  /** Unit ids whose catch-up state the read reports. */
  readonly units?: readonly string[];
  readonly commitIds?: readonly string[];
  /** §7.5 owner: a failed owned read is reported in `queryFailures`. */
  readonly owner?: QueryOwner;
}

/** §7.5: one atomic read result: one revision, every statement's rows, the
 * requested coverage, catch-up states, and deliveries. */
export interface SnapshotRead<Row = SqlRow> {
  readonly revision: LocalRevision;
  readonly queries: readonly (readonly Row[])[];
  readonly coverage: CoverageSnapshot;
  readonly units: readonly UnitCatchup[];
  readonly deliveries: readonly CommitDelivery[];
}

/**
 * True iff `unit` is windowed-in AND its bootstrap completed (§4.8 I3):
 * registered and not pending. A unit with zero server rows still becomes
 * complete once its bootstrap round finishes — emptiness ≠ pendency.
 */
export function windowComplete(state: WindowState, unit: string): boolean {
  return state.units.includes(unit) && !state.pending.includes(unit);
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/** §4.2 accept bits the client cares about. */
const ACCEPT_ROWS_BASELINE = 0b0011;
/** §5.11: the first-open repair's erasure record (`<key>:erased`). */
const PURGE_REPAIR_KEY = 'localPurgeRepair';
const ACCEPT_SQLITE = 1 << 2;
const ACCEPT_SIGNED_URLS = 1 << 3;

/**
 * §7.4.4 client-local code: a pending outbox commit cannot re-encode under
 * the new generated schema after a bump (a referenced column is gone).
 * Never a wire code (§10.3) — surfaced through the rejection channel.
 */
const OUTBOX_INCOMPATIBLE_CODE = 'sync.outbox_incompatible';
const REPLACEMENT_REFUSED_CODE = 'sync.replacement_refused';
/** §7.4.4: static text for a persisted commit the current codec refuses. */
const LEGACY_VALUE_REFUSAL_MESSAGE =
  'the persisted commit carries values the current codec refuses';
/** §7.4.4: bounded reason on every intrinsic value drop. */
const INVALID_STORED_VALUES_REASON = 'invalid_stored_values';

/** §6.1 per-request operation cap (matches the server's shipped default —
 * `sync.too_many_operations` above it). The push half sends whole commits in
 * commit order up to this cap and defers the rest to the next round. */
const MAX_OPS_PER_REQUEST = 500;

const invalidHostResponse = (message: string) =>
  new ClientSyncError('client.invalid_host_response', message);

/** A field of the structured `details` any thrown value carries. */
const errorDetail = (error: unknown, key: string): unknown => {
  const details =
    typeof error === 'object' && error !== null && 'details' in error
      ? error.details
      : undefined;
  return typeof details === 'object' && details !== null
    ? (details as Readonly<Record<string, unknown>>)[key]
    : undefined;
};

/** §4.6: the unit state a reset, revocation or rearm starts over from. */
const UNIT_RESTART = {
  cursor: -1,
  bootstrapState: undefined,
  seeded: [],
  restrict: undefined,
} as const;

/** An overlay row key (`JSON [table,rowId]`). */
const rowKey = (operation: OutboxOperation) =>
  JSON.stringify([operation.table, operation.rowId]);

const unproven = (
  reason: Extract<CurrentBaseProof, { proven: false }>['reason'],
): CurrentBaseProof => ({ proven: false, reason });

const replacementPending = () =>
  new ClientSyncError(
    'client.replacement_pending',
    'the outcome has a pending replacement',
    false,
  );

/** §7.2.1: an active failure with a complete retained aggregate. */
const provable = (
  candidate: CommitOutcome | undefined,
  sequence: number,
): candidate is CommitOutcome & {
  readonly operations: readonly OutboxOperation[];
  readonly retainedRows: readonly RetainedCommitRow[];
} =>
  candidate !== undefined &&
  candidate.sequence === sequence &&
  candidate.resolution === 'active' &&
  (candidate.status === 'conflict' || candidate.status === 'rejected') &&
  candidate.operations !== undefined &&
  candidate.retainedRows !== undefined &&
  candidate.operations.length === candidate.retainedRows.length &&
  candidate.retainedRows.length > 0;

interface DriveStart {
  readonly before: readonly UnitRecord[];
  readonly epoch: number;
  readonly registrationEpoch: number;
  readonly securityEpoch: number;
}

const outcomeNotFound = () =>
  new ClientSyncError(
    'sync.outcome_not_found',
    'no durable outcome exists for the commit',
  );

interface OpenSection {
  readonly start: SubStartFrame;
  readonly unit: UnitRecord;
  /** Tables that received a segment in the current bootstrap (§5.6). */
  readonly seeded: Set<string>;
  /** A unit unregistered in flight or failed closed applies nothing. */
  skip: boolean;
}

/** §8.7 client side: one in-flight socket round's response assembly. */
interface PendingRound {
  readonly scanner: MessageStreamScanner;
  readonly resolve: (bytes: Uint8Array) => void;
  readonly reject: (error: ClientSyncError) => void;
}

interface MutableSummary {
  pushed: number;
  applied: string[];
  rejected: string[];
  retryable: string[];
  conflicts: ConflictRecord[];
  commitsApplied: number;
  segmentRowsApplied: number;
  resets: string[];
  revoked: string[];
  failed: string[];
}

function emptySummary(pushed: number): MutableSummary {
  return {
    pushed,
    applied: [],
    rejected: [],
    retryable: [],
    conflicts: [],
    commitsApplied: 0,
    segmentRowsApplied: 0,
    resets: [],
    revoked: [],
    failed: [],
  };
}

const LOG_EPOCH_META_KEY = 'logEpoch';
/** §5.11: present while the replica is in security preflight. */
const SECURITY_PREFLIGHT_KEY = 'securityPreflightPending';

/** §7.8: one `syncUntilIdle` drive's default total deadline. */
const SYNC_IDLE_TIMEOUT_MS = 60_000;

/** §7.8: an explicit round budget is a strict positive u32 count. */
function requireRoundBudget(maxRounds: number | undefined): void {
  if (
    maxRounds !== undefined &&
    (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 0xffffffff)
  )
    throw invalidRequest('maxRounds must be a positive integer');
}

function isFinalPushResult(frame: PushResultFrame): boolean {
  return (
    frame.status !== 'rejected' ||
    !frame.results.some(
      (result) =>
        result.status === 'error' &&
        result.code === 'sync.idempotency_cache_miss' &&
        result.retryable,
    )
  );
}

const TRANSPORT_GATES = ['closed', 'pull', 'open'] as const;

/** The gate's index in TRANSPORT_GATES: 0 closed, 1 pull, 2 open. */
function transportGate(value: unknown): number {
  const gate = TRANSPORT_GATES.findIndex((name) => name === value);
  if (gate < 0)
    throw invalidRequest('transportGate must be closed, pull or open');
  return gate;
}

/** The stable `code` a thrown value carries, when it has one. */
function thrownCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

/** Canonical client reads, shared by synchronous cores and promise hosts. */
export type ClientSnapshotMethods = Pick<
  SyncClient,
  | 'querySnapshot'
  | 'snapshotRead'
  | 'statusSnapshot'
  | 'diagnosticsSnapshot'
  | 'conflicts'
  | 'rejections'
  | 'commitOutcomes'
  | 'resolveCommitOutcome'
  | 'commitDelivery'
>;

/** Project a method contract across an asynchronous host boundary. */
export type PromiseMethods<Methods> = {
  [Key in keyof Methods]: Methods[Key] extends (
    ...args: infer Args
  ) => infer Result
    ? (...args: Args) => Promise<Awaited<Result>>
    : never;
};

/** A reader can execute locally or cross a worker/native boundary. */
export type ClientSnapshotReader = {
  [Key in keyof ClientSnapshotMethods]: (
    ...args: Parameters<ClientSnapshotMethods[Key]>
  ) =>
    | ReturnType<ClientSnapshotMethods[Key]>
    | Promise<ReturnType<ClientSnapshotMethods[Key]>>;
};

/** Encodes a request in the current wire version. */
function encodeRequestFrames(frames: RequestFrame[]): Uint8Array {
  return encodeRequest({
    wireVersion: PROTOCOL_WIRE_VERSION,
    msgKind: 'request',
    frames,
  });
}

/** §7.7: progress fields of a payload; no payload is current. */
const NO_PAYLOAD: Partial<SyncProgress> = {
  table: undefined,
  segmentId: undefined,
  bytesReceived: 0,
  bytesTotal: undefined,
  rowsProcessed: 0,
  rowsTotal: undefined,
  importWriteMs: undefined,
  importCommitMs: undefined,
  importFile: undefined,
  downloadMs: undefined,
};

export class SyncClient {
  readonly #config: SyncClientConfig;
  readonly #authorityReads: AuthorityReadPolicy | undefined;
  readonly #db: ClientDatabase;
  readonly #schema: CompiledClientSchema;
  /** §5.11 client-side encryption config; undefined ⇒ E2EE off. */
  #encryption: Keyring | undefined;
  /** RFC 0005 previous-version context; undefined ⇒ feature off. */
  readonly #previousVersion: PreviousVersionContext | undefined;
  #securityLifecycle: SecurityLifecycle;
  #securityEpoch = 0;
  /** TRANSPORT_GATES index; 3 is `through` #throughId at outbox seq #through. */
  #gate: number;
  #through = 0;
  #throughId = '';
  #transportEpoch = 0;
  #registrationEpoch = 0;
  /** The units of each window base's latest `setWindow` (§4.8). */
  readonly #windowTargets = new Map<string, ReadonlySet<string>>();
  /** §3.3: units `setWindow` registered or re-armed and no round accepted since. */
  readonly #windowArmed = new Set<string>();
  readonly #now: () => number;
  readonly #outcomeRetentionMaxEntries: number;
  readonly #retainFailedCommits: boolean;
  #started = false;
  #closed = false;
  #lease: LeaderLease | undefined;
  #clientId = '';
  #devtoolsUnregister: (() => void) | undefined;
  #schemaFloor: SchemaFloor | undefined;
  #leaseState: LeaseState | undefined;
  /** §7.4.5: truthy while a schema-bump reset + first bootstrap is in flight;
   * `'kept'` once the reset committed with at least one kept table. */
  #upgrading: boolean | 'kept' = false;
  #conflicts: ConflictRecord[] = [];
  #rejections: RejectionRecord[] = [];
  #socket: RealtimeSocket | undefined;
  /** SPEC §8.8: the explicit realtime availability state and its evidence. */
  readonly #realtimePolicy: RealtimePolicy;
  #realtimeState: RealtimeState;
  #realtimeReasonCode: string | undefined;
  #realtimeRetryDelayMs: number | undefined;
  #realtimeConnectPromise: Promise<void> | undefined;
  #realtimeGeneration = 0;
  readonly #heartbeatMs: number;
  readonly #schedule: NonNullable<SyncClientConfig['schedule']>;
  /** SPEC §8.5: cancels the armed heartbeat watchdog; unset while unarmed. */
  #watchdog: (() => void) | undefined;
  #pendingRound: PendingRound | undefined;
  #needsPull = false;
  readonly #progress = new ProgressEmitter();
  /** §5.3: a table's next image chunk size, carried across its ranges. */
  readonly #chunkRows = new Map<string, number>();
  /** §7.8: restarts the running drive's round bound when rows apply. */
  #roundProgressed: (() => void) | undefined;
  #progressAttempt = 0;
  /** §7.6: scopes `#progressAttempt`; a new core gets a new epoch. */
  readonly #epoch = crypto.randomUUID();
  /**
   * True from the synchronous entry of `sync()` until its serialized round
   * settles — the "one loop owns the database" guard that rejects a
   * concurrent `sync()` before the op chain would queue it.
   */
  #syncOutstanding = false;
  /**
   * Idle drives run one after another (§8.4): `#syncIdleTail` settles when
   * the last scheduled drive settles, and `#syncIdlePending` holds the
   * scheduled drives that have not started, keyed by round budget and
   * deadline, so a caller joins a waiting drive with its budget instead of
   * queueing another.
   */
  #syncIdleTail: Promise<void> | undefined;
  readonly #syncIdlePending = new Map<string, Promise<SyncIdleResult>>();
  /**
   * Bumped by every local projection reset (`rebootstrapLocalData`). A sync
   * round captures this epoch together with its subscription state; a
   * mismatch at SUB_END means a reset landed while the round was in flight,
   * so the captured cursors predate the rewind and persisting them would
   * overwrite it and silently skip the fresh bootstrap. The Rust core is
   * synchronous over `&mut self` and gets this fencing for free; the epoch
   * restores the equivalent semantics across the round's await points.
   */
  #localResetEpoch = 0;
  /** Retry policy belongs to the operation that classified the failure. */
  #retryDelayMs = 250;
  #roundRetryDelayMs: number | undefined;
  /**
   * §1.5: the code of the last round that ended without a complete, decodable
   * response. It rides `ROUND_FAILURE` on every request until a round
   * completes; a newer failure replaces it.
   */
  #roundFailureCode: string | undefined;
  readonly #hasBlobs: boolean;
  /** §8.6 presence: scopeKey → (peerKey `actorId clientId` → peer). */
  readonly #presence = new Map<string, Map<string, PresencePeer>>();
  /** SPEC §7.5: exact core-originated observer transaction batches. */
  readonly #changes = new ChangeEmitter();
  /** Compatibility projection from exact batches; never bridge-inferred. */
  readonly #invalidation = new InvalidationEmitter();
  /** §8.6: subscribable presence-change listeners (twin of onPresence). */
  readonly #presenceListeners = new Set<
    (scopeKey: string, error?: PresenceErrorCode) => void
  >();
  /** §8.7: listeners for the server's `scopes` announcement. */
  readonly #scopesChanged = new ChangeEmitter<void>();
  readonly #syncNeededListeners = new Set<
    (reason: 'startup' | 'hello' | WakeReason) => void
  >();
  readonly #syncIntentListeners = new Set<(intent: SyncIntent) => void>();
  readonly #diagnostics = new ClientDiagnosticsEmitter();
  #diagnosticsDeferralDepth = 0;
  #diagnosticsPending = false;
  #lastRound: DiagnosticLastRound | undefined;
  #lastChange: DiagnosticLastChange | undefined;
  /** SPEC §7.6: owner id -> latest failed owned read, oldest first. */
  readonly #queryFailures = new Map<string, DiagnosticQueryFailure>();
  /** The batch accumulator; non-undefined only inside `#applyBatch`. */
  #batch: ChangeAccumulator | undefined;
  /** §1.4 rule 4: the change batches an open coalesced apply transaction
   * publishes after its COMMIT, in revision order. */
  #held: (() => void)[] | undefined;
  /**
   * Operation-serialization mutex (the core owns one loop). Every
   * transaction-entering ASYNC operation — `sync`, the delta-apply body, and
   * `setWindow` — runs to completion under this chain so no two interleave at
   * an `await` point. This is the single guard that keeps the apply seam
   * atomic: two `#processResponse` runs must never share the `#batch`
   * accumulator or interleave their SQLite transactions (a delta arriving
   * mid-`await this.#downloadSegment` of a pull, or a `setWindow` widen racing
   * a delta). Synchronous ops (`mutate`, schema reset) never join the chain —
   * single-threaded JS cannot interleave them, and because an async op holds
   * no OPEN db transaction (and no installed `#batch`) across its awaits only
   * while it is NOT actively running, a sync op can only land between chained
   * sections, when the seam is quiescent.
   */
  #opChain: Promise<unknown> = Promise.resolve();
  /** Async protected operations outside the SQLite serialization chain
   * (blob I/O and realtime connect). Security preflight waits for this set to
   * drain after synchronously closing the gate. */
  readonly #protectedAsync = new Set<Promise<unknown>>();
  #preflightBarrier: Promise<void> | undefined;

  constructor(config: SyncClientConfig) {
    this.#gate = transportGate(config.transportGate ?? 'open');
    for (const name of [
      'maxPushCommitsPerRequest',
      'maxPushOperationsPerRequest',
      'maxPushRequestBytes',
    ] as const) {
      const value = config.limits?.[name];
      if (
        value !== undefined &&
        (!Number.isInteger(value) || value < 1 || value > 0xffffffff)
      ) {
        throw invalidRequest(
          'limit must be an integer in 1..=4294967295',
          false,
          { limit: name },
        );
      }
    }
    if (config.securityPreflight === true && config.encryption !== undefined) {
      throw invalidRequest(PREFLIGHT_KEYRING_CONFLICT);
    }
    this.#retainFailedCommits = config.retainFailedCommits === true;
    this.#db = config.database;
    this.#schema = compileClientSchema(config.schema, config.createProjections);
    this.#authorityReads = config.authorityReads;
    this.#authorityReads?.validate(this.#schema);
    const realtimePolicy = config.realtimePolicy ?? 'optional';
    if (
      realtimePolicy !== 'required' &&
      realtimePolicy !== 'optional' &&
      realtimePolicy !== 'off'
    ) {
      throw invalidRequest('invalid realtimePolicy');
    }
    if (realtimePolicy === 'required' && config.realtime === undefined) {
      throw invalidRequest(
        "realtimePolicy 'required' needs a realtime connector",
      );
    }
    // Twice the interval must stay within the 2^31 - 1 ms timer range.
    const heartbeatMs = config.realtimeHeartbeatMs ?? 30_000;
    if (
      !Number.isInteger(heartbeatMs) ||
      heartbeatMs < 1 ||
      heartbeatMs > 2 ** 30
    )
      throw invalidRequest(
        'realtimeHeartbeatMs must be an integer in 1..=2^30',
      );
    this.#heartbeatMs = heartbeatMs;
    this.#schedule =
      config.schedule ??
      ((callback, delayMs) => {
        const timer = setTimeout(callback, delayMs);
        return () => clearTimeout(timer);
      });
    this.#config = config;
    this.#realtimePolicy = realtimePolicy;
    this.#realtimeState = this.#idleRealtimeState;
    this.#encryption = config.encryption && installKeys(config.encryption);
    this.#securityLifecycle = config.securityPreflight ? 'preflight' : 'active';
    this.#now = config.now ?? Date.now;
    const outcomeRetentionMaxEntries =
      config.limits?.outcomeRetentionMaxEntries ?? 1_000;
    if (
      !Number.isSafeInteger(outcomeRetentionMaxEntries) ||
      outcomeRetentionMaxEntries < 1
    ) {
      throw invalidRequest(
        'outcomeRetentionMaxEntries must be a positive safe integer',
      );
    }
    this.#outcomeRetentionMaxEntries = outcomeRetentionMaxEntries;
    // RFC 0005: the container needs a sibling database file. A host without
    // that capability (native bridges today) has no storage for it, so the
    // feature resolves as not configured rather than pretending to capture.
    const context = config.previousVersionContext;
    if (
      context !== undefined &&
      typeof context.capturePreviousVersion !== 'function'
    )
      throw new ClientSyncError(
        'client.previous_version_unconfigured',
        'previousVersionContext needs definePreviousVersionContext() from @syncular/client/previous-version',
      );
    this.#previousVersion =
      this.#db.openSibling === undefined ? undefined : context;
    this.#hasBlobs = schemaHasBlobs(this.#schema);
  }

  // -- lifecycle ------------------------------------------------------------

  /** Acquire leadership, create local tables, resolve the clientId. */
  async start(): Promise<void> {
    if (this.#started) return;
    const lock = this.#config.leaderLock ?? singleOwnerLock();
    this.#lease = await lock.acquire(
      this.#config.lockName ?? 'syncular-leader',
    );
    // §7.4.2: the entire synchronous storage phase below (marker guard,
    // identity and bookkeeping writes, schema reset/replay, container
    // reconciliation, subscription pruning) runs as one deferred transaction
    // whose first statement is the marker read. That read pins SQLite's
    // snapshot before any write: a replica another process upgraded after the
    // read can never be written over (its snapshot fails with
    // BUSY/BUSY_SNAPSHOT), and one upgraded before the read refuses with
    // `client.schema_downgrade`. The batch emits its change event only after
    // the commit. The onUpgrading callback still reports reset intent.
    try {
      this.#applyBatch(() => {
        // §7.4.1/§7.4.2: this is the transaction's first read, so it pins the
        // snapshot every write below commits under. `undefined` is an absent
        // marker (fresh/legacy); a non-canonical value, a `_syncular_meta` that
        // is not a table, or a duplicated marker row is unreadable state.
        let marker: number | undefined;
        try {
          const meta = this.#db.query(
            "SELECT type FROM sqlite_master WHERE name = '_syncular_meta'",
          )[0];
          if (meta !== undefined) {
            const rows =
              meta.type === 'table'
                ? this.#db.query(
                    'SELECT value FROM _syncular_meta WHERE key = ?',
                    [LOCAL_SCHEMA_VERSION_KEY],
                  )
                : undefined;
            const value = rows?.[0]?.value;
            const version = Number(value);
            // The catch below turns each refusal into `sync.local_corrupt`.
            if (
              rows === undefined ||
              // A duplicated marker cannot be resolved. Picking one row could
              // select an older version and drive a destructive reset over a
              // newer replica.
              rows.length > 1 ||
              (value === undefined
                ? // A descriptor without its paired marker.
                  this.#db.query(
                    "SELECT 1 FROM _syncular_meta WHERE key = 'localSchemaDescriptor' LIMIT 1",
                  ).length > 0
                : typeof value !== 'string' ||
                  !Number.isInteger(version) ||
                  version < 1 ||
                  version > 2147483647 ||
                  String(version) !== value)
            )
              throw new Error('invalid schema marker');
            if (value !== undefined) marker = version;
          }
        } catch (error) {
          // A recognized SQLite storage failure (including BUSY/LOCKED
          // contention on the marker read) stays classified; only an invalid
          // or otherwise unreadable marker is `sync.local_corrupt`.
          const failure = classifySqliteFailure(error);
          if (failure.code !== undefined) throw failure.error;
          throw localStateCorrupt(
            'persisted local schema marker is unreadable or invalid',
          );
        }
        if (marker !== undefined && marker > this.#schema.version) {
          throw new ClientSyncError(
            'client.schema_downgrade',
            'persisted local schema is newer than the requested schema',
            false,
            {
              persistedVersion: marker,
              requestedVersion: this.#schema.version,
            },
          );
        }
        // New app indexes may reference columns that only exist after the
        // reset.
        ensureLocalBookkeepingSchema(this.#db);
        if (this.#hasBlobs) ensureBlobSchema(this.#db);
        pruneCommitOutcomes(this.#db, this.#outcomeRetentionMaxEntries);
        const activeFailures = activeFailureRecords(
          listCommitOutcomes(this.#db, { activeOnly: true }),
        );
        this.#conflicts = activeFailures.conflicts;
        this.#rejections = activeFailures.rejections;
        const persisted = getMeta(this.#db, 'clientId');
        if (
          persisted !== undefined &&
          this.#config.clientId !== undefined &&
          persisted !== this.#config.clientId
        ) {
          throw new ClientSyncError(
            'client.identity_mismatch',
            `database clientId ${JSON.stringify(persisted)} differs from ${JSON.stringify(this.#config.clientId)}`,
          );
        }
        this.#clientId =
          persisted ?? this.#config.clientId ?? crypto.randomUUID();
        if (persisted === undefined) {
          setMeta(this.#db, 'clientId', this.#clientId);
        }
        // §5.11: a replica left in preflight opens in preflight whatever the
        // configuration says, and a configured keyring waits for activation.
        if (this.#securityLifecycle === 'preflight')
          setMeta(this.#db, SECURITY_PREFLIGHT_KEY, '1');
        else if (getMeta(this.#db, SECURITY_PREFLIGHT_KEY) === '1') {
          this.#securityLifecycle = 'preflight';
          this.#encryption = undefined;
        }
        // §7.3.5: restore the persisted lease so leaseState survives restart.
        const leaseJson = getMeta(this.#db, 'leaseState');
        if (leaseJson !== undefined) {
          this.#leaseState = JSON.parse(leaseJson) as LeaseState;
        }
        // §7.4.2 trigger 1: the persisted local schema version is lower than
        // the generated version this client ships — run the wipe/re-bootstrap
        // reset before the first sync round. A fresh install (no marker) is
        // treated as already at the generated version.
        this.#detectAndResetSchema(marker);
        if (marker === this.#schema.version) {
          this.#replayOutbox(undefined, true, false);
        }
        // RFC 0005 D9: a container with missing/stale metadata, or past its
        // TTL, is discarded at boot before anything can read it; the capture
        // above already ran against this transaction's validated marker. The
        // orphan/stale sweep is unconditional; the TTL is aware-binary hygiene
        // only.
        this.#reconcilePreviousVersionAtBoot();
        // A registration remains app intent only while its table exists in the
        // running schema. Removed-table registrations would poison every pull.
        pruneUnknownUnits(this.#db, this.#schema);
        // §7.3.4: a purge before 0.105.13 left the units over its rows at
        // their cursors. The rows are gone, so once, every unit that covers a
        // recorded target's table catches up from -1, unless a selector on a
        // scope column names none of the unit's effective values.
        if (getMeta(this.#db, `${PURGE_REPAIR_KEY}:refill`) === undefined) {
          const targets = new Map<
            string,
            { table: string; selectors: Map<string, string[]> }
          >();
          for (const row of this.#db.query(
            `SELECT m.key||' '||t.key AS target,json_extract(t.value,'$.table')AS tbl,s.key AS col,v.value FROM ${META_TABLE} m,json_each(m.value) t,json_each(t.value,'$.selectors') s,json_each(s.value) v WHERE m.key LIKE 'localPurge:%' AND json_valid(m.value) AND json_type(m.value)='array' AND json_type(t.value)='object'`,
          )) {
            const target = targets.get(String(row.target)) ?? {
              table: String(row.tbl),
              selectors: new Map(),
            };
            const column = String(row.col);
            target.selectors.set(column, [
              ...(target.selectors.get(column) ?? []),
              String(row.value),
            ]);
            targets.set(String(row.target), target);
          }
          for (const unit of loadUnits(this.#db))
            if (
              unit.status === 'active' &&
              (unit.cursor !== -1 || unit.bootstrapState !== undefined) &&
              [...targets.values()].some(({ table: name, selectors }) => {
                const table = this.#schema.tables.get(name);
                if (table === undefined || !covers(table, unit.scopes))
                  return false;
                const effective = pairScopes(unit.scopes, name, unit.echo);
                return (
                  effective !== undefined &&
                  [...table.scopeColumnByVariable].every(
                    ([variable, column]) => {
                      const values = selectors.get(column);
                      const held = effective[variable];
                      return (
                        values === undefined ||
                        held === undefined ||
                        held.some(
                          (value) => value === '*' || values.includes(value),
                        )
                      );
                    },
                  )
                );
              })
            )
              saveUnit(this.#db, { ...unit, ...UNIT_RESTART });
          setMeta(this.#db, `${PURGE_REPAIR_KEY}:refill`, '1');
        }
      });
      // §5.11: a purge before 0.105.5 left its words in the full-text index;
      // the first open of a replica that applied one erases it before any
      // read. The record follows the erasure, so an interrupted repair runs
      // again at the next open.
      if (
        this.#db.query(
          `SELECT 1 FROM ${META_TABLE} WHERE key LIKE 'localPurge:%' LIMIT 1`,
        ).length > 0
      )
        this.#erasePurgedPages(PURGE_REPAIR_KEY);
      else if (getMeta(this.#db, `${PURGE_REPAIR_KEY}:erased`) === undefined)
        setMeta(this.#db, `${PURGE_REPAIR_KEY}:erased`, '1');
    } catch (error) {
      await this.#lease.release();
      this.#lease = undefined;
      throw classifySqliteFailure(error).error;
    }
    this.#started = true;
    // §4.8: an eviction a crash interrupted finishes before any read, with or
    // without a transport; a preflight replica finishes it at activation.
    if (this.#securityLifecycle === 'active')
      await this.#serialize(() => this.#drainPendingEvictions());
    // A persisted active subscription needs one catch-up round on every open:
    // realtime only covers changes after the socket connects, and an
    // idempotent setWindow/subscribe call correctly creates no new command
    // effect. Pending outbox work has the same restart requirement. Surface
    // this as an exact core-owned intent so hosts never need a startup poll or
    // an application-issued sync() call.
    if (this.#securityLifecycle === 'active' && this.#hasStartupWork()) {
      this.#needsPull = true;
      this.#emitSyncNeeded('startup');
    }
    // Console introspection is a no-op outside a dev page.
    this.#devtoolsUnregister = this.#config.devtools?.({
      kind: 'client',
      ref: this,
      clientId: () => this.#clientId,
      role: () => 'direct',
      outbox: async () => this.pendingCommits().length,
      units: async () => this.units(),
      conflicts: async () => this.conflicts().length,
      rejections: async () => this.rejections().length,
      syncNeeded: async () => this.statusSnapshot().syncNeeded,
      upgrading: async () => this.statusSnapshot().upgrading,
      onInvalidate: (listener) => this.onInvalidate(listener),
    });
    this.#emitDiagnostics();
  }

  /**
   * §7.4.1/§7.4.2: compare the generated schema version to the persisted
   * marker and run the §7.4.3 reset when it increases. Idempotent by the
   * marker — a mid-reset crash re-runs the reset on the next boot.
   *
   * The startup phase's single transaction already pinned and validated the
   * marker, so the shape chosen here commits under that snapshot.
   */
  #detectAndResetSchema(marker: number | undefined): void {
    if (marker !== undefined && marker !== this.#schema.version)
      return this.#runSchemaReset();
    // A fresh install's tables just created match the running code. Same-version
    // opens remain self-healing for absent tables/indexes, and RFC 0005 D1
    // backfills the descriptor for a database first opened by 0.22.0 or
    // earlier WITHOUT a schema bump.
    this.#db.transaction(() => {
      ensureLocalSyncedSchema(this.#db, this.#schema);
      this.#stampSchema(marker === undefined);
    });
  }

  /** Write the schema marker (when `version`), descriptor and unit scopes. */
  #stampSchema(version: boolean): void {
    if (version)
      setMeta(this.#db, LOCAL_SCHEMA_VERSION_KEY, String(this.#schema.version));
    setLocalSchemaDescriptor(this.#db, this.#schema);
    saveUnitScopeSchema(this.#db, this.#schema);
  }

  /**
   * §7.4.3 reset: whole-database local reset EXCEPT the outbox, clientId,
   * leaseState, and the tables and units a bump keeps (equal generations).
   * Drops/recreates every other synced table from the new schema, resets the
   * other units' sync-state (keeping registrations), clears any
   * schema-floor stop state, rewrites the marker, and raises `upgrading`.
   * The bump is idempotent by the marker (rewritten last).
   */
  #runSchemaReset(): void {
    const previousVersion = Number(
      getMeta(this.#db, LOCAL_SCHEMA_VERSION_KEY) ?? this.#schema.version,
    );
    // D5 step 1: the container file is swept FIRST, then captured into its own
    // transaction, then the reset transaction runs with the marker LAST. A
    // crash before the reset commit leaves the OLD marker, so the next boot
    // re-runs the reset and the sweep removes the container: idempotent by the
    // existing marker, with no cross-file transaction.
    this.#sweepPreviousVersionContainer();
    this.#capturePreviousVersion(previousVersion);
    let changed: string[] = [];
    this.#applyBatch((batch) => {
      this.#db.transaction(() => {
        // §4.8: the reset is a transition of every persisted unit.
        for (const unit of loadUnits(this.#db)) this.#unitWindow(unit);
        const context = this.#previousVersion;
        if (context !== undefined) {
          context.writePreviousVersionAudit(
            this.#db,
            context.buildPreviousVersionAudit(
              this.#schema,
              listOutbox(this.#db),
              previousVersion,
              this.#schema.version,
              this.#now(),
            ),
          );
        }
        changed = resetLocalReplica(this.#db, this.#schema, true);
        this.#replayOutbox();
        this.#stampSchema(true);
      });
      this.#upgrading =
        changed.length < this.#schema.tables.size ? 'kept' : true;
      batch.status();
      // Every table the reset dropped changed (I1 eviction-shaped).
      for (const table of changed) batch.table(table);
    });
    this.#config.onUpgrading?.(true);
    // The stop state is over: this client now ships a servable schema.
    // The reset transaction already replayed pending intent before committing
    // its marker and visible rows (§7.4.5).
    this.#setSchemaFloor(undefined);
  }

  /**
   * RFC 0005 D5 steps 2-5: capture the previous-version context into its own
   * database file, in its own transaction, before the wipe. A refused capture
   * stores nothing and records its reason for the read surface.
   */
  #capturePreviousVersion(previousVersion: number): void {
    const context = this.#previousVersion;
    if (context === undefined) return;
    const descriptor = context.loadLocalSchemaDescriptor(this.#db);
    if (descriptor === undefined || descriptor.version !== previousVersion) {
      context.writePreviousVersionRefusal(this.#db, 'no-previous-descriptor', {
        tables: 0,
        rows: 0,
        bytes: 0,
      });
      return;
    }
    const handle = this.#db.openSibling?.(PREVIOUS_VERSION_CONTAINER_NAME);
    if (handle === undefined) return;
    let captured = false;
    try {
      const outcome = context.capturePreviousVersion(
        this.#db,
        handle.database,
        descriptor,
        this.#schema,
        context.capture,
        this.#now(),
      );
      if (outcome.ok) {
        captured = true;
        clearPreviousVersionRefusal(this.#db);
      } else {
        context.writePreviousVersionRefusal(
          this.#db,
          outcome.reason,
          outcome.measurement,
        );
      }
    } finally {
      handle.close();
      // A refused capture must leave no container file at all.
      if (!captured) handle.removeFile();
    }
  }

  /** D5 step 1: unconditional orphan sweep on the container file. */
  #sweepPreviousVersionContainer(): void {
    if (this.#dropPreviousVersionContainerFile()) {
      clearPreviousVersionRefusal(this.#db);
    }
  }

  /**
   * Drop the container file when present and report whether it was. Shared by
   * the orphan sweep and the discard path; the file is gone either way.
   */
  #dropPreviousVersionContainerFile(): boolean {
    return (
      withPreviousVersionContainer(
        this.#db,
        (container) => {
          dropPreviousVersionContainer(container);
          return true;
        },
        true,
      ) === true
    );
  }

  /** §2.1 reset after the server reports a different log continuity. */
  #runLogEpochReset(logEpoch: string): string[] {
    if (getMeta(this.#db, LOG_EPOCH_META_KEY) === undefined) {
      setMeta(this.#db, LOG_EPOCH_META_KEY, logEpoch);
      this.#emitSyncNeeded('startup');
      return [];
    }
    const units = loadUnits(this.#db);
    this.#setUpgrading(true);
    // RFC 0005 D5: the log-epoch reset is not a schema bump. It performs the
    // orphan sweep but captures no new shadow.
    this.#sweepPreviousVersionContainer();
    const priorRejections = [...this.#rejections];
    this.#applyBatch(
      (batch) => {
        this.#db.transaction(() => {
          resetLocalReplica(this.#db, this.#schema);
          setMeta(this.#db, LOG_EPOCH_META_KEY, logEpoch);
          // §7.1/§7.4.4: recover codec-invalid persisted values in this reset
          // transaction before they replay, so the reset boundary never fails on
          // a commit an earlier version accepted.
          this.#dropUnencodableOutbox();
          for (const commit of listOutbox(this.#db)) {
            this.#applyOperationsLocally(commit.operations, batch);
          }
        });
        for (const table of this.#schema.tables.keys()) batch.table(table);
      },
      undefined,
      (error) => {
        // A failure after the recovery drop, including the reset's revision or
        // COMMIT, rolls the database back: mirror that for the in-memory
        // rejection cache so no dropped commit is published.
        this.#rejections = priorRejections;
        throw error;
      },
    );
    this.#localResetEpoch += 1;
    this.#emitSyncNeeded('startup');
    return units.map((unit) => unit.id);
  }

  #setUpgrading(upgrading: boolean): void {
    if (this.#upgrading === upgrading) return;
    this.#applyBatch((batch) => {
      this.#upgrading = upgrading;
      batch.status();
    });
    this.#config.onUpgrading?.(upgrading);
  }

  #setSyncNeeded(syncNeeded: boolean): void {
    if (this.#needsPull === syncNeeded) return;
    this.#applyBatch((batch) => {
      this.#needsPull = syncNeeded;
      batch.status();
    });
  }

  #setSchemaFloor(schemaFloor: SchemaFloor | undefined): void {
    const current = JSON.stringify(this.#schemaFloor);
    if (current === JSON.stringify(schemaFloor)) return;
    this.#applyBatch((batch) => {
      this.#schemaFloor = schemaFloor;
      batch.status();
    });
  }

  async close(): Promise<void> {
    this.#started = false;
    this.#closed = true;
    this.#emitSyncIntent({ kind: 'none' });
    this.#devtoolsUnregister?.();
    this.#devtoolsUnregister = undefined;
    this.disconnectRealtime();
    this.#abortPendingRound('client closed mid-round');
    await this.#lease?.release();
    this.#lease = undefined;
    this.#progress.clear();
    this.#syncNeededListeners.clear();
    this.#syncIntentListeners.clear();
  }

  /** Mark a pull as needed and tell the host; a startup wake also asks for
   * an interactive round. */
  #emitSyncNeeded(reason: 'startup' | 'hello' | WakeReason): void {
    this.#setSyncNeeded(true);
    if (!this.#gate) return;
    for (const listener of [
      this.#config.onSyncNeeded,
      ...this.#syncNeededListeners,
    ]) {
      try {
        listener?.(reason);
      } catch {
        // An observer cannot alter sync correctness.
      }
    }
    if (reason === 'startup') this.#emitSyncIntent({ kind: 'interactive' });
  }

  #emitSyncIntent(intent: SyncIntent): void {
    if (!this.#gate && intent.kind !== 'none') return;
    for (const listener of [
      this.#config.onSyncIntent,
      ...this.#syncIntentListeners,
    ]) {
      try {
        listener?.(intent);
      } catch {
        // An observer cannot alter sync correctness.
      }
    }
  }

  /** Host-owned transport policy (§8.8); the local replica remains available. */
  setTransportGate(state: TransportGate): void {
    this.#requireStarted();
    const from = this.#gate;
    const through = this.#throughId;
    // §8.8: the outbox control validates `through` and owns its fallback.
    if (typeof state === 'object' && state !== null)
      this.#outboxControl().through(this, state.through, (seq) => {
        this.#gate = 3;
        this.#through = seq;
        this.#throughId = state.through;
      });
    else this.#gate = transportGate(state);
    const to = this.#gate;
    if (from === to && through === this.#throughId) return;
    this.#transportEpoch += 1;
    this.#disarm();
    if (!to && !this.#syncOutstanding) this.disconnectRealtime();
    this.#emitSyncIntent(
      to && (!from || to > 1) && this.#securityLifecycle === 'active'
        ? { kind: 'interactive' }
        : { kind: 'none' },
    );
    this.#emitDiagnostics();
  }

  transportGate(): TransportGate {
    return this.#gate > 2
      ? { through: this.#throughId }
      : TRANSPORT_GATES[this.#gate]!;
  }

  #requireTransport(): void {
    if (!this.#gate)
      throw new ClientSyncError('sync.offline', 'transport gate is closed');
  }

  /** Current fail-closed local-replica security state. */
  securityLifecycle(): SecurityLifecycle {
    return this.#securityLifecycle;
  }

  /**
   * Block new protected operations immediately, then wait for every already
   * serialized database/network operation to settle before releasing key
   * references. Hosts await this barrier before applying a quarantine purge.
   */
  beginSecurityPreflight(): Promise<void> {
    this.#requireStarted();
    if (this.#preflightBarrier !== undefined) return this.#preflightBarrier;
    const entering = this.#securityLifecycle !== 'preflight';
    // The gate closes before the marker write, so a failed write fails closed.
    this.#securityLifecycle = 'preflight';
    this.#applyBatch((batch) => {
      setMeta(this.#db, SECURITY_PREFLIGHT_KEY, '1');
      if (entering) batch.status();
    });
    this.#securityEpoch += 1;
    this.disconnectRealtime();
    const barrier = (async () => {
      await Promise.allSettled([this.#opChain, ...this.#protectedAsync]);
      this.disconnectRealtime();
      this.#encryption = undefined;
      this.#syncOutstanding = false;
    })();
    this.#preflightBarrier = barrier;
    const release = () => {
      if (this.#preflightBarrier === barrier)
        this.#preflightBarrier = undefined;
    };
    void barrier.then(release, release);
    return barrier;
  }

  /**
   * Atomically install the post-authentication keyring and release the gate.
   * Persisted subscriptions/outbox work produces one exact startup intent only
   * after activation, never while the local quarantine decision is pending.
   */
  async activateSecurity(options: SecurityActivation = {}): Promise<void> {
    this.#requireStarted();
    if (this.#securityLifecycle === 'active') {
      throw invalidRequest('activation requires security preflight');
    }
    const encryption = options.encryption && installKeys(options.encryption);
    await (this.#preflightBarrier ?? this.#opChain);
    // §4.8: an interrupted eviction finishes before protected reads open.
    await this.#serialize(() => this.#drainPendingEvictions());
    this.#encryption = encryption;
    this.#applyBatch((batch) => {
      this.#db.exec(`DELETE FROM ${META_TABLE} WHERE key=?`, [
        SECURITY_PREFLIGHT_KEY,
      ]);
      this.#securityLifecycle = 'active';
      batch.status();
    });
    await this.#serialize(() => this.#revealSealed());
    if (this.#hasStartupWork()) {
      this.#emitSyncNeeded('startup');
    }
  }

  /**
   * §5.11: add `keys` to the active keyring and reveal the rows sealed under
   * them, in one step serialized behind every started operation and any
   * preflight barrier. Strictly additive; the lifecycle, the gate and
   * realtime stay as they are.
   */
  async addEncryptionKeys(
    keys: EncryptionKeyringConfig['keys'],
  ): Promise<void> {
    this.#requireActive();
    // Queued now: a preflight that begins later waits for this step, then
    // releases the whole keyring.
    await this.#serialize(async () => {
      this.#encryption = installKeys({ keys }, this.#encryption);
      await this.#revealSealed();
    });
  }

  /** §1.1: the replica and round a request serves; `round` is the
   * `attempt` of the round in flight. */
  get #transportContext(): TransportContext {
    return {
      clientId: this.#clientId,
      round: this.#syncOutstanding ? this.#progressAttempt : null,
    };
  }

  /** Persisted work an opened or activated replica owes one round (§8.4). */
  #hasStartupWork(): boolean {
    return (
      this.#schemaFloor === undefined &&
      (countOutbox(this.#db) > 0 ||
        this.#db.query(
          `SELECT 1 FROM ${RETAINED_ROWS} WHERE commit_seq IS NOT NULL LIMIT 1`,
        ).length > 0 ||
        loadPendingEvictions(this.#db).length > 0 ||
        loadUnits(this.#db).some((unit) => unit.status === 'active'))
    );
  }

  // -- accessors ------------------------------------------------------------

  get clientId(): string {
    return this.#clientId;
  }

  /**
   * Rotate the caller's client id (§1.5). Use it after a
   * `sync.invalid_client_id` refusal (`recommendedAction: resetClientId`):
   * the next round carries the new id. The local replica and its outbox stay
   * in place; wipe them yourself when the stored data belongs to the account
   * that signed out.
   */
  resetClientId(): string {
    this.#requireStarted();
    this.disconnectRealtime();
    const clientId = crypto.randomUUID();
    setMeta(this.#db, 'clientId', clientId);
    this.#clientId = clientId;
    return clientId;
  }

  /** The underlying database: raw SQL is the local query API. */
  get database(): ClientDatabase {
    this.#requireActive();
    return this.#db;
  }

  /**
   * The raw-SQL read tier. Guarded (query-guard.ts): a single statement
   * SQLite reports read-only — writes must go through `mutate()` so they hit the
   * outbox (SPEC §7.1). Reserved `_sync_*` columns are stripped from the
   * result, so a `SELECT *` row is safe to feed back into `mutate()`
   * values; alias explicitly (`_sync_version AS v`) to read one. Engine
   * internals read `this.#db` directly and skip this method by design.
   */
  query(sql: string, params?: readonly SqlValue[]): SqlRow[] {
    this.#requireActive();
    // RFC 0005's container lives in a separate database file, so this
    // connection cannot see it and there is no table-access guard to run.
    try {
      return stripSyncColumns(this.#db.queryReadOnly(sql, params));
    } catch (error) {
      throw classifySqliteFailure(error).error;
    }
  }

  /** Current durable local observer revision (SPEC §7.5). */
  get localRevision(): LocalRevision {
    this.#requireStarted();
    return getLocalRevision(this.#db);
  }

  /** §5.11: run declared authority queries, including preflight. */
  authorityRead(
    requests: readonly AuthorityReadRequest[],
  ): AuthorityReadResult {
    this.#requireStarted();
    if (!this.#authorityReads || arguments.length !== 1)
      throw new ClientSyncError(
        'client.authority_read_forbidden',
        'authority read denied',
      );
    return this.#authorityReads.read(
      this.#db,
      this.#schema,
      requests,
      this.#securityLifecycle === 'active',
    );
  }

  /**
   * Read rows, window answerability, and revision from one SQLite snapshot.
   * Reactive integrations use this instead of composing `query()` and
   * `windowState()` across separate worker/IPC calls.
   */
  querySnapshot<Row = SqlRow>(spec: QueryReadSpec): QuerySnapshot<Row>;
  querySnapshot(spec: QueryReadSpec): QuerySnapshot {
    // A statement reads only `sql` and `params`; one statement yields one
    // result.
    const read = this.#readSnapshot(
      definedObject({
        statements: [spec],
        coverage: spec.coverage,
        owner: spec.owner,
      }),
    );
    return {
      revision: read.revision,
      rows: read.queries[0]!,
      coverage: read.coverage,
    };
  }

  /**
   * §7.5: resolve several read-only statements, window coverage, unit
   * catch-up states, and commit deliveries from one SQLite read transaction
   * and one revision. A host that needs those together reads them together;
   * every statement passes the read-only guard and any failure rolls the whole
   * read back.
   */
  snapshotRead<Row = SqlRow>(spec: SnapshotReadRequest): SnapshotRead<Row>;
  snapshotRead(spec: SnapshotReadRequest): SnapshotRead {
    return this.#readSnapshot(spec);
  }

  /** §7.5: one unit's persisted catch-up state (never the owner cache). */
  unitCatchup(id: string): UnitCatchup {
    return this.#readSnapshot({ statements: [], units: [id] }).units[0]!;
  }

  /** §7.5: one client commit's delivery status: pending, its retained outcome,
   * or an explicit unknown (never held, or pruned by retention). */
  commitDelivery(id: string): CommitDelivery {
    return this.#readSnapshot({ statements: [], commitIds: [id] })
      .deliveries[0]!;
  }

  /**
   * §7.5: the one atomic read primitive. Every public read (`querySnapshot`,
   * `snapshotRead`, `unitCatchup`, `commitDelivery`) enters here, so
   * the read-only guard, transaction, revision, coverage, catch-up, delivery,
   * and owner-failure observation exist once.
   */
  #readSnapshot(request: SnapshotReadRequest): SnapshotRead {
    this.#requireActive();
    const owner = request.owner;
    const catchupOf = (id: string): UnitCatchup => {
      const unit = getUnit(this.#db, id);
      if (unit === undefined) return { state: 'unknown', id };
      const cursor = unit.cursor ?? replicaCursor(this.#db);
      if (!Number.isSafeInteger(cursor)) throw unitStateCorrupt();
      const active = unit.status === 'active';
      const pending = bootstrapping(unit);
      return definedObject({
        state: 'known',
        id,
        status: unit.status,
        live: unit.cursor === undefined,
        cursor,
        hasResumeToken: unit.bootstrapState !== undefined,
        bootstrapComplete: active && !pending,
        knownPendingPages: active && pending,
        reasonCode: unit.reasonCode,
      });
    };
    const deliveryOf = (id: string): CommitDelivery => {
      if (this.#outboxCommitExists(id))
        return { status: 'pending', clientCommitId: id };
      const outcome = persistedCommitOutcome(this.#db, id);
      return outcome === undefined
        ? { status: 'unknown', clientCommitId: id }
        : { status: 'known', clientCommitId: id, outcome };
    };
    let read: SnapshotRead;
    try {
      read = this.#db.transaction(() => {
        const revision = getLocalRevision(this.#db);
        const queries = request.statements.map((statement) =>
          stripSyncColumns(
            this.#db.queryReadOnly(statement.sql, statement.params),
          ),
        );
        const pending: WindowUnitRef[] = [];
        const missing: WindowUnitRef[] = [];
        const revoked: WindowUnitRef[] = [];
        const add = (list: WindowUnitRef[], ref: WindowUnitRef) =>
          list.some(
            (held) => held.baseKey === ref.baseKey && held.unit === ref.unit,
          ) || list.push(ref);
        for (const { table, base, units: values } of request.coverage ?? []) {
          const scoped = this.#table(table);
          // Read per entry: a request without coverage reads no units.
          const units = loadUnits(this.#db);
          for (const unit of values) {
            const found = coverageCandidates(units, scoped, base, unit);
            if (found === true) continue;
            const ref = { baseKey: windowBaseKey(base), unit };
            add(found.length ? pending : missing, ref);
            if (found.some((held) => held.status === 'revoked'))
              add(revoked, ref);
          }
        }
        return {
          revision,
          queries,
          coverage: {
            complete: pending.length === 0 && missing.length === 0,
            pending,
            missing,
            revoked,
          },
          units: (request.units ?? []).map(catchupOf),
          deliveries: (request.commitIds ?? []).map(deliveryOf),
        };
      });
    } catch (error) {
      const failure = classifySqliteFailure(error);
      if (owner !== undefined) {
        const code: DiagnosticQueryFailure['code'] =
          failure.code ??
          (error instanceof ClientSyncError &&
          error.code === 'sync.local_corrupt'
            ? 'sync.local_corrupt'
            : 'client.query_failed');
        const sqliteCode = failure.sqliteCode;
        const tables = [...new Set(owner.tables)].sort();
        const previous = this.#queryFailures.get(owner.id);
        if (
          previous === undefined ||
          previous.code !== code ||
          previous.sqliteCode !== sqliteCode ||
          previous.tables.join('\0') !== tables.join('\0')
        ) {
          this.#queryFailures.delete(owner.id);
          this.#queryFailures.set(
            owner.id,
            definedObject({
              id: owner.id,
              tables,
              code,
              sqliteCode,
              atMs: this.#now(),
            }),
          );
          for (const id of this.#queryFailures.keys()) {
            if (this.#queryFailures.size <= MAX_DIAGNOSTIC_QUERY_FAILURES)
              break;
            this.#queryFailures.delete(id);
          }
          this.#emitDiagnostics();
        }
      }
      throw failure.error;
    }
    if (owner !== undefined && this.#queryFailures.delete(owner.id)) {
      this.#emitDiagnostics();
    }
    return read;
  }

  // -- previous-version context (RFC 0005) ----------------------------------

  /**
   * RFC 0005 D7: read captured rows from the previous local schema. `state` is
   * always `'previousVersion'`; the container never makes `querySnapshot()`
   * coverage complete.
   */
  previousVersionSnapshot(
    spec: PreviousVersionReadSpec,
  ): PreviousVersionSnapshot {
    this.#requireActive();
    const currentVersion = this.#schema.version;
    const context = this.#previousVersion;
    if (context === undefined) {
      return this.#previousVersionUnavailable(currentVersion, 'not-configured');
    }
    const record = this.#readPreviousVersionRecord();
    // Coverage completion is a live predicate: the container is normally
    // dropped by the sync path first, so a read can be the first observer.
    const nowMs = this.#now();
    const ended = this.#previousVersionLeaseInactive(nowMs)
      ? 'lease-inactive'
      : loadUnits(this.#db).some((unit) => unit.status === 'revoked')
        ? 'scope-revoked'
        : this.#previousVersionCoverageComplete()
          ? 'coverage-complete'
          : record === undefined
            ? undefined
            : record.currentVersion !== currentVersion
              ? 'no-previous-descriptor'
              : this.#previousVersionExpired(record, nowMs)
                ? 'expired'
                : undefined;
    if (ended !== undefined) {
      this.#discardPreviousVersion();
      return this.#previousVersionUnavailable(currentVersion, ended);
    }
    if (record === undefined)
      return this.#previousVersionUnavailable(
        currentVersion,
        context.storedPreviousVersionRefusal(this.#db)?.reason ??
          'no-previous-descriptor',
      );
    const table = record.tables.find((entry) => entry.name === spec.table);
    if (table === undefined) {
      throw invalidRequest(
        `unknown previous table ${JSON.stringify(spec.table)}`,
      );
    }
    const read = withPreviousVersionContainer(this.#db, (container) =>
      context.readPreviousVersionRows(
        container,
        table,
        spec.rowIds?.map(String) ?? [],
        spec.limit,
      ),
    );
    if (read === undefined) {
      return this.#previousVersionUnavailable(
        currentVersion,
        'no-previous-descriptor',
      );
    }
    return {
      state: 'previousVersion',
      available: true,
      previousVersion: record.previousVersion,
      currentVersion,
      rows: read.rows,
      truncated: read.truncated,
    };
  }

  /** RFC 0005 D6: the pre-reset compatibility audit, advisory only. */
  previousVersionAudit(): PreviousVersionAudit | undefined {
    this.#requireActive();
    return this.#previousVersion?.storedPreviousVersionAudit(this.#db);
  }

  /**
   * RFC 0005 A2/D9: the executable downgrade step. Drop the container file and
   * both metadata records, and report whether anything was present.
   *
   * Authorized cleanup, so it is gated only on `start()` like
   * `purgeLocalData`, NOT on `active`: RFC 0006 runs the discard consumer
   * inside the quiesced security-preflight window, after the barrier and
   * before reactivation. Reads and the audit stay active-gated.
   */
  previousVersionDiscard(): { present: boolean; discarded: boolean } {
    this.#requireStarted();
    const present = this.#dropPreviousVersion();
    return { present, discarded: present };
  }

  #previousVersionUnavailable(
    currentVersion: number,
    reason: PreviousVersionReason,
  ): PreviousVersionSnapshot {
    return {
      state: 'previousVersion',
      available: false,
      currentVersion,
      reason,
      rows: [],
      truncated: false,
    };
  }

  #previousVersionExists(): boolean {
    return this.#db.siblingExists?.(PREVIOUS_VERSION_CONTAINER_NAME) === true;
  }

  /** Read the container's own metadata; opens the file for that window only. */
  #readPreviousVersionRecord(): PreviousVersionRecord | undefined {
    const context = this.#previousVersion;
    return context
      ? withPreviousVersionContainer(
          this.#db,
          context.readPreviousVersionContainer,
        )
      : undefined;
  }

  #previousVersionLeaseInactive(nowMs: number): boolean {
    const lease = this.#leaseState;
    return (
      lease?.errorCode !== undefined ||
      (lease?.expiresAtMs ?? Infinity) <= nowMs
    );
  }

  /**
   * RFC 0005 D7: the §7.4.5 replacement-coverage predicate: no active unit
   * is bootstrapping. Window units are units, so their pendency is included.
   * An empty active set is not completion.
   */
  #previousVersionCoverageComplete(): boolean {
    const active = loadUnits(this.#db).filter(
      (unit) => unit.status === 'active',
    );
    return active.length > 0 && !active.some(bootstrapping);
  }

  /**
   * Remove the container file and both metadata records. Returns whether
   * anything was present. No status notification — callers that change client
   * state wrap it with {@link #discardPreviousVersion}.
   */
  #dropPreviousVersion(): boolean {
    const dropped = this.#dropPreviousVersionContainerFile();
    return (
      this.#db.transaction(() => clearPreviousVersionMeta(this.#db)) || dropped
    );
  }

  #discardPreviousVersion(): boolean {
    const present = this.#dropPreviousVersion();
    if (present) this.#applyBatch((batch) => batch.status());
    return present;
  }

  /** RFC 0005 D7: lifetime triggers evaluated after a sync round. */
  #previousVersionLifetimeCheck(): void {
    if (this.#previousVersion === undefined) return;
    const nowMs = this.#now();
    if (this.#previousVersionLeaseInactive(nowMs)) {
      this.#discardPreviousVersion();
      return;
    }
    const record = this.#readPreviousVersionRecord();
    if (
      record !== undefined &&
      (loadUnits(this.#db).some((unit) => unit.status === 'revoked') ||
        this.#previousVersionExpired(record, nowMs) ||
        this.#previousVersionCoverageComplete())
    )
      this.#discardPreviousVersion();
  }

  /** RFC 0005 D7: the container outlived `previousVersionContext.maxAgeMs`. */
  #previousVersionExpired(
    record: PreviousVersionRecord,
    nowMs = this.#now(),
  ): boolean {
    return nowMs - record.createdAtMs > (this.#previousVersion?.maxAgeMs ?? 0);
  }

  /**
   * RFC 0005 D9 boot hygiene: an orphan/stale container is discarded before any
   * read. The TTL runs only for an aware binary; it makes no claim about an
   * unaware same-schema rollback, which executes none of this code.
   */
  #reconcilePreviousVersionAtBoot(): void {
    if (!this.#previousVersionExists()) return;
    const record = this.#readPreviousVersionRecord();
    if (
      record === undefined ||
      record.currentVersion !== this.#schema.version ||
      this.#previousVersionExpired(record)
    )
      this.#dropPreviousVersion();
  }

  // -- live-query invalidation ----------------------------------------------

  /**
   * Subscribe to fine-grained invalidation. The callback fires ONCE per
   * apply batch (never per row, I1) with the `{tables, scopeKeys}` touched
   * this batch (§3.1 vocabulary, I2). Returns an unsubscribe function.
   *
   * Every local mutation flows through the same choke point: `COMMIT`
   * apply, segment apply, the optimistic overlay rebuild, the §3.3 purge,
   * the §7.4.3 schema-bump reset, and local `mutate`. `tables` is the
   * reliable floor; `scopeKeys` refines it wherever the source carried
   * per-row scopes (COMMIT changes) or a scope map (segments/purge).
   */
  onInvalidate(listener: InvalidationListener): () => void {
    return this.#invalidation.on(listener);
  }

  /** Subscribe to exact revisioned observer transactions (SPEC §7.5). */
  onProgress(listener: SyncProgressListener): () => void {
    return this.#progress.on(listener);
  }

  progressSnapshot(): SyncProgress | undefined {
    return this.#progress.snapshot();
  }

  onChange(listener: ClientChangeListener): () => void {
    return this.#changes.on(listener);
  }

  /** Subscribe to host wake signals raised by startup and realtime. */
  onSyncNeeded(
    listener: (reason: 'startup' | 'hello' | WakeReason) => void,
  ): () => void {
    this.#syncNeededListeners.add(listener);
    return () => {
      this.#syncNeededListeners.delete(listener);
    };
  }

  /** Subscribe to exact core-owned scheduling instructions. */
  onSyncIntent(listener: (intent: SyncIntent) => void): () => void {
    this.#syncIntentListeners.add(listener);
    return () => {
      this.#syncIntentListeners.delete(listener);
    };
  }

  /** Subscribe to complete, privacy-safe diagnostic snapshots. */
  onDiagnostics(listener: ClientDiagnosticsListener): () => void {
    return this.#diagnostics.on(listener);
  }

  /**
   * One atomic support/product-health view. It never returns scope values,
   * rows, SQL, paths, auth material, lease ids, keys, or mutation bodies.
   */
  diagnosticsSnapshot(): ClientDiagnosticsSnapshot {
    this.#requireActive();
    const registered = loadUnits(this.#db);
    const units = {
      bootstrapping: 0,
      complete: 0,
      reset: 0,
      revoked: 0,
      failed: 0,
    };
    for (const unit of registered) {
      units[
        unit.status !== 'active'
          ? unit.status
          : !bootstrapping(unit)
            ? 'complete'
            : unit.reasonCode === 'sync.cursor_expired'
              ? 'reset'
              : 'bootstrapping'
      ] += 1;
    }
    const capturedAtMs = this.#now();
    const leaseState = this.#diagnosticLease(capturedAtMs);
    const round = this.#lastRound;
    const connectivity = !this.#gate
      ? 'offline'
      : round?.status === 'succeeded'
        ? 'online'
        : round?.status !== 'failed'
          ? 'unknown'
          : round.causeKind === 'network' || round.causeKind === 'connect'
            ? 'offline'
            : round.httpStatus !== undefined
              ? 'online'
              : 'unknown';
    return definedObject({
      version: CLIENT_DIAGNOSTICS_VERSION,
      capturedAtMs,
      host: definedObject({
        kind: 'direct',
        role: 'single',
        connectivity,
        realtime: this.#realtimeState,
        realtimePolicy: this.#realtimePolicy,
        realtimeReasonCode: this.#realtimeReasonCode,
        realtimeRetryDelayMs: this.#realtimeRetryDelayMs,
      }),
      securityLifecycle: this.#securityLifecycle,
      schema: definedObject({
        currentVersion: this.#schema.version,
        upgrading: !!this.#upgrading,
        requiredVersion: this.#schemaFloor?.requiredSchemaVersion,
        latestVersion: this.#schemaFloor?.latestSchemaVersion,
      }),
      replica: {
        localRevision: getLocalRevision(this.#db).toString(),
        syncNeeded: this.#needsPull,
        pendingOutbox: countOutbox(this.#db),
      },
      lease: leaseState,
      units: {
        ...units,
        reasonCodes: [
          ...new Set(
            registered.flatMap((unit) =>
              unit.reasonCode === undefined
                ? []
                : [this.#diagnosticCode(unit.reasonCode)],
            ),
          ),
        ].sort(),
      },
      activeUnits: registered.length - units.revoked - units.failed,
      replicaCursor: replicaCursor(this.#db),
      lastRound: this.#lastRound,
      lastChange: this.#lastChange,
      storage: this.#diagnosticStorage(),
      queryFailures: [...this.#queryFailures.values()],
    });
  }

  #diagnosticLease(nowMs: number): ClientDiagnosticsSnapshot['lease'] {
    const lease = this.#leaseState;
    if (lease?.errorCode !== undefined) {
      return definedObject({
        state: 'stopped',
        errorCode: this.#diagnosticCode(lease.errorCode),
        expiresAtMs: lease.expiresAtMs,
      });
    }
    if (lease?.expiresAtMs === undefined) return { state: 'none' };
    return {
      state: lease.expiresAtMs <= nowMs ? 'expired' : 'active',
      expiresAtMs: lease.expiresAtMs,
    };
  }

  #diagnosticStorage(): ClientDiagnosticsStorage {
    try {
      const size = (value: unknown) => Math.max(0, Number(value ?? 0));
      const pragma = (name: string) =>
        size(this.#db.query(`PRAGMA ${name}`)[0]?.[name]);
      // One statement for the outbox and outcome-journal sums keeps the
      // snapshot at its pre-version-4 statement count.
      const sums = this.#db.query(
        `SELECT (SELECT COALESCE(SUM(LENGTH(operations)),0) FROM ${OUTBOX_TABLE})AS outbox,COUNT(*)AS entries,COALESCE(SUM(LENGTH(results)+ COALESCE(LENGTH(operations),0)),0)AS bytes FROM ${OUTCOMES_TABLE}`,
      )[0];
      const blobBytes = this.#hasBlobs
        ? size(
            this.#db.query(
              'SELECT COALESCE(SUM(byte_length),0)AS bytes FROM _syncular_blobs',
            )[0]?.bytes,
          )
        : 0;
      const pressure =
        blobBytes > (this.#config.limits?.blobCacheMaxBytes ?? Infinity);
      return {
        status: pressure ? 'pressure' : 'healthy',
        databaseBytesApprox: pragma('page_count') * pragma('page_size'),
        pendingOutboxBytesApprox: size(sums?.outbox),
        retainedOutcomeBytesApprox: size(sums?.bytes),
        retainedOutcomeEntries: size(sums?.entries),
        blobCacheBytesApprox: blobBytes,
        ...(pressure
          ? { pressureReasonCode: 'client.blob_cache_over_limit' as const }
          : {}),
      };
    } catch {
      return { status: 'unreadable' };
    }
  }

  #emitDiagnostics(): void {
    if (
      !this.#started ||
      this.#securityLifecycle !== 'active' ||
      !this.#diagnostics.observed
    ) {
      return;
    }
    if (this.#diagnosticsDeferralDepth > 0) {
      this.#diagnosticsPending = true;
      return;
    }
    this.#diagnostics.emit(this.diagnosticsSnapshot());
  }

  #beginDiagnosticsDeferral(): void {
    this.#diagnosticsDeferralDepth += 1;
  }

  #endDiagnosticsDeferral(): void {
    if (this.#diagnosticsDeferralDepth === 0) return;
    this.#diagnosticsDeferralDepth -= 1;
    if (this.#diagnosticsDeferralDepth === 0 && this.#diagnosticsPending) {
      this.#diagnosticsPending = false;
      this.#emitDiagnostics();
    }
  }

  /** One call for the complete status domain used by reactive hosts. */
  statusSnapshot(): SyncStatusSnapshot {
    this.#requireStarted();
    return this.#statusSnapshot();
  }

  #statusSnapshot(outboxCount?: number): SyncStatusSnapshot {
    // RFC 0005 A2: previous-version presence, without creating the file.
    const record = this.#readPreviousVersionRecord();
    return {
      currentSchemaVersion: this.#schema.version,
      outbox: outboxCount ?? countOutbox(this.#db),
      upgrading: !!this.#upgrading,
      upgradeKeptTables: this.#upgrading === 'kept',
      leaseState: this.#leaseState,
      schemaFloor: this.#schemaFloor,
      syncNeeded: this.#needsPull,
      previousVersionContext:
        record === undefined
          ? { present: this.#previousVersionExists() }
          : { present: true, createdAtMs: record.createdAtMs },
      securityLifecycle: this.#securityLifecycle,
    };
  }

  /**
   * Run `fn` as one apply batch: install a fresh accumulator, collect every
   * touched key, then emit exactly one coalesced event if anything changed.
   * Re-entrant calls share the outer batch so a nested apply never
   * double-emits (e.g. purge → blob reconcile → replay inside one round).
   */
  #applyBatch<T>(
    fn: (batch: ChangeAccumulator) => T,
    statusSnapshotOverride?: () => SyncStatusSnapshot,
    onRollback?: (error: unknown) => never,
  ): T {
    if (this.#batch !== undefined) return fn(this.#batch);
    const batch = new ChangeAccumulator();
    let revision: LocalRevision | undefined;
    let status: SyncStatusSnapshot | undefined;
    let result!: T;
    try {
      this.#observedTransaction(() => {
        this.#batch = batch;
        try {
          result = fn(batch);
          this.#schema.projections?.changes(batch);
          if (
            this.#db
              .query(
                `SELECT DISTINCT tbl FROM ${RETAINED_ROWS} WHERE commit_seq IS NULL`,
              )
              .some((row) => batch.hasTable(String(row.tbl)))
          )
            batch.outcomes();
          if (batch.touched) {
            revision = bumpLocalRevision(this.#db);
            if (batch.statusChanged) {
              status = statusSnapshotOverride?.() ?? this.#statusSnapshot();
            }
          }
        } finally {
          this.#batch = undefined;
        }
      }, this.#held !== undefined);
    } catch (error) {
      this.#batch = undefined;
      onRollback?.(error);
      throw error;
    }
    const publish = () => {
      const event = batch.finish(revision!, status);
      const tables = event.tables.map((entry) => entry.table);
      const windows = [
        ...new Set(event.windows.map((entry) => entry.baseKey.split('\0')[0]!)),
      ];
      this.#lastChange = {
        revision: revision!.toString(),
        recordedAtMs: this.#now(),
        tables: tables.slice(0, MAX_DIAGNOSTIC_DOMAINS),
        windows: windows.slice(0, MAX_DIAGNOSTIC_DOMAINS),
        domainsTruncated:
          tables.length > MAX_DIAGNOSTIC_DOMAINS ||
          windows.length > MAX_DIAGNOSTIC_DOMAINS,
        statusChanged: event.status !== undefined,
        conflictsChanged: event.conflictsChanged,
        rejectionsChanged: event.rejectionsChanged,
        outcomesChanged: event.outcomesChanged,
      };
      this.#changes.emit(event);
      const legacy = invalidationFromChange(event);
      if (legacy !== undefined) this.#invalidation.emit(legacy);
      this.#emitDiagnostics();
    };
    if (revision !== undefined)
      if (this.#held) this.#held.push(publish);
      else publish();
    return result;
  }

  #observedTransaction<T>(fn: () => T, held = false): T {
    let pending: (() => void) | undefined;
    const result = this.#db.transaction(() => {
      const value = fn();
      if (!held) pending = this.#schema.projections?.pendingEvents(this.#db);
      return value;
    });
    pending?.();
    return result;
  }

  /**
   * Run `fn` as the next link in the operation-serialization chain
   * ({@link #opChain}): it starts only after every previously-serialized
   * operation has fully settled, so transaction-entering async operations
   * never interleave at an await point. Both chain branches settle to
   * `undefined` so one operation's rejection never poisons the next
   * (mirrors the worker host's `serializedSync`). NOT re-entrant: a
   * serialized operation must not call another serialized operation, or it
   * would deadlock waiting on itself.
   */
  #serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#opChain.then(fn, fn);
    this.#opChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  #runProtectedAsync<T>(fn: () => Promise<T>): Promise<T> {
    this.#requireActive();
    const task = Promise.resolve().then(fn);
    this.#protectedAsync.add(task);
    const settled = () => {
      this.#protectedAsync.delete(task);
      if (this.#realtimeConnectPromise === task)
        this.#realtimeConnectPromise = undefined;
    };
    void task.then(settled, settled);
    return task;
  }

  // -- blobs (§5.9) ---------------------------------------------------------

  /**
   * Stage a blob for attachment (§5.9.7): hash the bytes into the content
   * address, cache them locally, and queue the upload (flushed before the
   * next push — B4). Returns the canonical `BlobRef` **string** to store in
   * a `blob_ref` column of a mutation. The referencing row MUST be written
   * (via `mutate`) after this call so upload-before-push holds (§5.9.3).
   */
  uploadBlob(
    bytes: Uint8Array,
    options?: { readonly mediaType?: string; readonly name?: string },
  ): Promise<BlobRef> {
    const owned = bytes.slice();
    return this.#runProtectedAsync(async () => {
      this.#blobTransport();
      const blobId = await computeBlobId(owned);
      const nowMs = this.#now();
      this.#db.transaction(() => {
        putCachedBlob(this.#db, blobId, owned, nowMs, options?.mediaType);
        recordPendingUpload(this.#db, blobId, nowMs, options?.mediaType);
      });
      this.#enforceBlobCacheCap();
      return definedObject({
        blobId,
        byteLength: owned.length,
        mediaType: options?.mediaType,
        name: options?.name,
      });
    });
  }

  /** Serialize a BlobRef to the canonical string a `blob_ref` column holds. */
  blobRefString(ref: BlobRef): string {
    return serializeBlobRef(ref);
  }

  /**
   * Resolve blob bytes for a `blobId` (§5.9.7): a content-addressed cache
   * hit serves without a network fetch (B1); a miss downloads via the blob
   * transport (§5.9.5), verifies the content address, caches, and returns.
   * Accepts a raw `blob_ref` column string or a bare `blobId`.
   */
  fetchBlob(blobIdOrRef: string): Promise<CachedBlob> {
    return this.#runProtectedAsync(async () => {
      // A BlobRef declares the size that caps the download (§5.9.5); a bare
      // blobId declares none.
      const ref = blobIdOrRef.startsWith('sha256:')
        ? undefined
        : parseBlobRef(blobIdOrRef);
      const blobId = ref?.blobId ?? blobIdOrRef;
      const cached = getCachedBlob(this.#db, blobId);
      if (cached !== undefined) return cached;
      const transport = this.#blobTransport();
      // §5.9.5: the authorized endpoint serves bytes inline OR (always-issue,
      // presign configured) a signed url the client fetches directly. On a url
      // arm the client MUST NOT attach host auth and MUST NOT fall through:
      // failure => re-request, the caller's next fetchBlob mints a fresh url.
      this.#requireTransport();
      const response = await transport.download(
        blobId,
        ref?.byteLength,
        this.#transportContext,
      );
      let bytes: Uint8Array;
      if (response.kind === 'url') {
        if (transport.fetchUrl === undefined) {
          throw invalidRequest('blob transport has no URL fetcher');
        }
        // §5.9.5: re-requesting the URL recovers.
        this.#refuseExpired(
          response.urlExpiresAtMs,
          'blob url expired before fetch',
        );
        bytes = await transport.fetchUrl(response.url, ref?.byteLength);
      } else {
        bytes = response.bytes;
      }
      // §5.9.5 inherits §5.1: the declared size caps the body and the content
      // address must match. On the url path either failure invalidates the
      // fetch (no fall-through); the next fetchBlob re-requests the endpoint.
      if (bytes.byteLength > (ref?.byteLength ?? bytes.byteLength)) {
        throw invalidRequest('blob exceeds its byteLength');
      }
      if ((await computeBlobId(bytes)) !== blobId) {
        throw invalidRequest('blob content address mismatch');
      }
      putCachedBlob(this.#db, blobId, bytes, this.#now());
      this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      this.#enforceBlobCacheCap();
      const stored = getCachedBlob(this.#db, blobId);
      if (stored === undefined) {
        throw invalidRequest('blob cache write failed');
      }
      return stored;
    });
  }

  #blobTransport(): NonNullable<SyncClientConfig['blobs']> {
    const transport = this.#config.blobs;
    if (!transport) throw invalidRequest('blob transport required');
    return transport;
  }

  /** §5.9.7 B1: trim the blob cache to the configured cap (no-op if unset). */
  #enforceBlobCacheCap(): void {
    const cap = this.#config.limits?.blobCacheMaxBytes;
    if (cap === undefined) return;
    enforceBlobCacheCap(this.#db, this.#schema, cap);
  }

  /**
   * Flush any queued blob uploads (§5.9.7 B4); safe to call standalone. It
   * runs on the round's operation chain because a refused upload drops
   * outbox commits a round may have captured. The transport gate bounds it
   * as it bounds a round (§8.8).
   */
  flushBlobUploads(): Promise<void> {
    this.#requireTransport();
    return this.#runProtectedAsync(async () => {
      await this.#serialize(
        async () =>
          this.#gate > 1 &&
          this.#flushBlobUploads(
            undefined,
            this.#gate > 2 ? this.#through : undefined,
          ),
      );
    });
  }

  /** Returns the ids of the commits a refused upload dropped (§5.9.7). */
  async #flushBlobUploads(
    signal: AbortSignal | undefined,
    prefix?: number,
  ): Promise<ReadonlySet<string>> {
    const refused = new Set<string>();
    const transport = this.#config.blobs;
    if (transport === undefined || !this.#hasBlobs) return refused;
    // §8.8: a `through` round uploads only the blobs its prefix references.
    const only =
      prefix !== undefined &&
      this.#config.outboxControl!.blobs(this.#db, prefix);
    for (const pending of listPendingUploads(this.#db)) {
      if (only && !only.has(pending.blobId)) continue;
      const cached = getCachedBlob(this.#db, pending.blobId);
      if (
        cached === undefined ||
        !(cached.bytes instanceof Uint8Array) ||
        !Number.isSafeInteger(cached.byteLength) ||
        cached.byteLength !== cached.bytes.byteLength ||
        (await computeBlobId(cached.bytes)) !== pending.blobId
      ) {
        throw localStateCorrupt(
          'Pending blob upload body is missing or corrupt',
        );
      }
      try {
        await this.#uploadOne(
          transport,
          pending.blobId,
          cached.bytes,
          pending.mediaType,
          signal,
        );
      } catch (error) {
        // §5.9.7: a non-retryable server refusal is this body's final
        // outcome. Retryable refusals and transport failures fail the round.
        // A failure without a server code (`sync.transport_failed`: no
        // response, or a response without a JSON error body) is not one.
        if (
          !(error instanceof Error) ||
          !('code' in error) ||
          typeof error.code !== 'string' ||
          error.code === 'sync.transport_failed' ||
          !('retryable' in error) ||
          error.retryable !== false
        )
          throw error;
        const referencing = new Set(
          this.#db
            .query(
              `SELECT commit_id FROM ${BLOB_COMMIT_REFS} WHERE blob_id=?`,
              [pending.blobId],
            )
            .map((row) => row.commit_id),
        );
        // §8.8: only a commit the gate lets this round push takes the
        // refusal. A held commit keeps the body queued and meets the
        // refusal when a round pushes it.
        let held = false;
        for (const commit of listOutbox(this.#db)) {
          if (!referencing.has(commit.clientCommitId)) continue;
          if (prefix !== undefined && commit.seq > prefix) held = true;
          else {
            this.#dropIncompatibleCommit(commit, error.message, error.code);
            refused.add(commit.clientCommitId);
          }
        }
        if (!held) clearPendingUpload(this.#db, pending.blobId);
        continue;
      }
      clearPendingUpload(this.#db, pending.blobId);
    }
    return refused;
  }

  /**
   * §5.9.3: upload one blob, preferring the presigned direct-to-storage grant
   * when the transport supports it, else streaming through the direct endpoint
   * (capability, not fallback). A `url` grant PUTs direct with no host auth; on
   * a grant PUT failure the client streams through the direct endpoint — a
   * *different, host-authenticated capability*, not a fall-through of the
   * grant's authority (the direct endpoint was always the other path, B4).
   */
  async #uploadOne(
    transport: BlobTransport,
    blobId: string,
    bytes: Uint8Array,
    mediaType: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (
      transport.uploadGrant !== undefined &&
      transport.uploadToUrl !== undefined
    ) {
      const grant = await transport.uploadGrant(
        blobId,
        bytes.length,
        mediaType,
        signal,
        this.#transportContext,
      );
      if (grant.kind === 'present') return; // idempotent §5.9.3 — no PUT needed
      if (grant.kind === 'url') {
        if (
          grant.urlExpiresAtMs === undefined ||
          grant.urlExpiresAtMs > this.#now()
        ) {
          try {
            await transport.uploadToUrl(
              blobId,
              grant.url,
              bytes,
              mediaType,
              signal,
            );
            return;
          } catch {
            // Grant PUT failed — stream through the direct endpoint below.
          }
        }
      }
      // grant.kind === 'none' (no presign store) or a failed/expired grant:
      // stream through the direct host-authenticated endpoint.
    }
    await transport.upload(
      blobId,
      bytes,
      mediaType,
      signal,
      this.#transportContext,
    );
  }

  conflicts(): readonly ConflictRecord[] {
    this.#requireActive();
    return this.#conflicts;
  }

  rejections(): readonly RejectionRecord[] {
    this.#requireActive();
    return this.#rejections;
  }

  /** Prove all retained bases against a completed post-rejection pull (§7.2.1). */
  async proveCurrentBase(
    outcome: Pick<CommitOutcome, 'clientCommitId' | 'sequence'>,
    maxRounds?: number,
  ): Promise<CurrentBaseProof> {
    this.#requireActive();
    requireRoundBudget(maxRounds);
    let initial: CommitOutcome | undefined;
    try {
      initial = readCommitOutcome(this.#db, outcome.clientCommitId);
    } catch {
      return unproven('snapshot_failed');
    }
    if (!provable(initial, outcome.sequence))
      return unproven('outcome_unavailable');
    if (!this.#gate) return unproven('offline');
    await this.#opChain;
    if (!this.#gate) return unproven('offline');
    let start: DriveStart;
    try {
      start = this.#driveStart();
    } catch {
      return unproven('snapshot_failed');
    }
    let report: SyncIdleResult;
    try {
      report = await this.syncUntilIdle(maxRounds);
    } catch {
      return unproven(
        !this.#gate || start.epoch !== this.#transportEpoch
          ? 'offline'
          : start.registrationEpoch !== this.#registrationEpoch
            ? 'missing_coverage'
            : 'sync_failed',
      );
    }
    return this.#provenBase(outcome, start, report);
  }

  /** The drive state a §7.2.1 proof compares against after the drive. */
  #driveStart(): DriveStart {
    return {
      before: loadUnits(this.#db),
      epoch: this.#transportEpoch,
      registrationEpoch: this.#registrationEpoch,
      securityEpoch: this.#securityEpoch,
    };
  }

  /** §7.2.1: the proof after a completed drive that began at `start`. */
  #provenBase(
    {
      clientCommitId,
      sequence,
    }: Pick<CommitOutcome, 'clientCommitId' | 'sequence'>,
    { before, epoch, registrationEpoch, securityEpoch }: DriveStart,
    report: SyncIdleResult,
  ): CurrentBaseProof {
    if (!this.#gate || epoch !== this.#transportEpoch)
      return unproven('offline');
    if (registrationEpoch !== this.#registrationEpoch)
      return unproven('missing_coverage');
    if (
      this.#securityLifecycle !== 'active' ||
      securityEpoch !== this.#securityEpoch
    )
      return unproven('sync_failed');
    if (report.schemaFloor !== undefined) return unproven('schema_floor');
    if (report.budgetExhausted) return unproven('budget_exhausted');
    try {
      return this.#db.transaction(() => {
        const snapshot = this.#readSnapshot({
          statements: [],
          units: before.map((unit) => unit.id),
          commitIds: [clientCommitId],
        });
        const delivery = snapshot.deliveries[0];
        const current = readCommitOutcome(this.#db, clientCommitId);
        if (delivery?.status !== 'known' || !provable(current, sequence))
          return unproven(
            report.revoked.length > 0 ? 'revoked' : 'outcome_unavailable',
          );
        const after = new Map(
          loadUnits(this.#db).map((unit) => [unit.id, unit]),
        );
        const complete = new Set(
          snapshot.units.flatMap((state) =>
            state.state === 'known' && state.bootstrapComplete
              ? [state.id]
              : [],
          ),
        );
        // A unit id names one scope map (§4.1), so the same id before and
        // after the drive is the same registration.
        const candidates = before.flatMap((previous) => {
          const unit = after.get(previous.id);
          return unit !== undefined && complete.has(unit.id) ? [unit] : [];
        });
        const covered = (
          tableName: string,
          row: Readonly<Record<string, RowValue>> | null,
        ): boolean => {
          const table = this.#schema.tables.get(tableName);
          if (table === undefined || row === null) return false;
          const values = Object.fromEntries(
            Object.entries(row).map(([key, value]) => [
              key,
              rowValueToJson(value),
            ]),
          );
          return candidates.some((unit) => {
            const scopes = covers(table, unit.scopes)
              ? pairScopes(unit.scopes, tableName, unit.echo)
              : undefined;
            return (
              scopes !== undefined &&
              Object.keys(scopes).every((variable) => {
                const column = table.scopeColumnByVariable.get(variable);
                const value = column === undefined ? undefined : row[column];
                return (
                  (typeof value === 'string' && value.length > 0) ||
                  typeof value === 'number' ||
                  typeof value === 'boolean'
                );
              }) &&
              matchesLocalScopes(table, scopes, values)
            );
          });
        };
        for (const row of current.retainedRows) {
          if (
            !covered(row.table, row.serverRow ?? row.localRow) ||
            row.uniqueConflicts?.some(
              (conflict) => !covered(row.table, conflict.serverRow),
            )
          ) {
            return unproven(
              report.revoked.length > 0 ? 'revoked' : 'missing_coverage',
            );
          }
        }
        return { proven: true, rows: current.retainedRows };
      });
    } catch {
      return unproven('snapshot_failed');
    }
  }

  /** Newest-first durable outcome journal. */
  commitOutcomes(query: CommitOutcomeQuery = {}): readonly CommitOutcome[] {
    this.#requireActive();
    return listCommitOutcomes(this.#db, query);
  }

  /**
   * Mark a durable failure handled without deleting its evidence. Conflicts
   * may keep the server row or link to a replacement commit; rejections may
   * also keep the server row or link to a named replacement. Applied/cached history may be
   * dismissed. The transition is one-way and survives restart.
   */
  resolveCommitOutcome(input: ResolveCommitOutcomeInput): CommitOutcome {
    this.#requireActive();
    const current = readCommitOutcome(this.#db, input.clientCommitId);
    if (current === undefined) {
      throw outcomeNotFound();
    }
    if (current.resolution !== 'active') return current;
    if (current.replacementClientCommitId !== undefined)
      throw replacementPending();
    const replacement = input.replacementClientCommitId;
    if (input.resolution === 'superseded') {
      if (
        replacement === undefined ||
        replacement.length === 0 ||
        replacement === input.clientCommitId
      ) {
        throw invalidRequest(
          'supersession requires a distinct replacement commit',
        );
      }
    } else if (replacement !== undefined) {
      throw invalidRequest('only supersession takes a replacement commit');
    }
    const allowed =
      ((current.status === 'conflict' || current.status === 'rejected') &&
        (input.resolution === 'resolved_keep_server' ||
          input.resolution === 'superseded')) ||
      ((current.status === 'applied' || current.status === 'cached') &&
        input.resolution === 'dismissed');
    if (!allowed) {
      throw invalidRequest(
        `resolution ${input.resolution} is invalid for ${current.status} outcome`,
      );
    }

    return this.#resolveOutcome(input, current);
  }

  /**
   * §7.2.2: record a decision against an active failure as a held
   * replacement commit, written once a later drive proves its base.
   */
  replaceCommitOutcome(input: ReplaceCommitOutcomeInput): string {
    this.#requireActive();
    const current = readCommitOutcome(this.#db, input.clientCommitId);
    if (current === undefined) throw outcomeNotFound();
    if (
      current.resolution === 'active' &&
      current.replacementClientCommitId !== undefined
    )
      throw replacementPending();
    if (!provable(current, input.sequence))
      throw invalidRequest('the retained outcome is incomplete');
    // Envelope operation i belongs to retained row i, so keep mine finds
    // every operation's row; a payload names no version for one.
    const operations = (
      input.replacement === undefined
        ? current.operations
        : this.#outboxOperations(input.replacement)
    ).map((operation) => {
      const row = current.retainedRows.find(
        (candidate) =>
          candidate.table === operation.table &&
          candidate.rowId === operation.rowId,
      );
      if (row === undefined) return operation;
      if (
        input.replacement !== undefined &&
        operation.baseVersion !== undefined
      )
        throw invalidRequest(
          'a replacement takes the base version of a retained row',
        );
      return { ...operation, baseVersion: row.serverVersion ?? 0 };
    });
    const clientCommitId = crypto.randomUUID();
    this.#appendCommit(clientCommitId, operations, (batch) => {
      this.#db.exec(
        `UPDATE ${OUTCOMES_TABLE} SET replacement_client_commit_id=? WHERE client_commit_id=? AND resolution='active'`,
        [clientCommitId, input.clientCommitId],
      );
      batch.outcomes();
    });
    return clientCommitId;
  }

  /**
   * §7.2.2: at the idle point of a drive, write or refuse each decision that
   * was pending when the drive began. True when a replacement was written.
   */
  #settleDecisions(
    decisions: readonly PendingDecision[],
    start: DriveStart,
    report: SyncIdleResult,
  ): boolean {
    // A registration change during the drive says nothing about the base;
    // the decisions wait for the next drive.
    if (start.registrationEpoch !== this.#registrationEpoch) return false;
    let written = false;
    for (const decision of decisions) {
      const current = readCommitOutcome(this.#db, decision.clientCommitId);
      if (
        current?.resolution !== 'active' ||
        current.replacementClientCommitId !== decision.replacementClientCommitId
      )
        continue;
      // A replacement that already left the outbox has its own outcome.
      const commit = listOutbox(this.#db).find(
        (candidate) =>
          candidate.clientCommitId === decision.replacementClientCommitId,
      );
      const proof = commit && this.#provenBase(decision, start, report);
      const reason = !proof
        ? undefined
        : !proof.proven
          ? proof.reason
          : commit.operations.every((operation) => {
                const row = proof.rows.find(
                  (candidate) =>
                    candidate.table === operation.table &&
                    candidate.rowId === operation.rowId,
                );
                return (
                  row === undefined ||
                  operation.baseVersion === (row.serverVersion ?? 0)
                );
              })
            ? undefined
            : 'base_moved';
      // These proof failures say nothing about the base; the next drive retries.
      if (
        /^(offline|sync_failed|budget_exhausted|snapshot_failed)$/.test(reason!)
      )
        continue;
      written ||= reason === undefined && commit !== undefined;
      this.#resolveOutcome(
        {
          clientCommitId: decision.clientCommitId,
          resolution: 'superseded',
          replacementClientCommitId: decision.replacementClientCommitId,
        },
        current,
        () =>
          reason !== undefined &&
          this.#dropIncompatibleCommit(
            commit!,
            'the replacement could not be written on a proven base',
            REPLACEMENT_REFUSED_CODE,
            true,
            reason,
          ),
      );
    }
    return written;
  }

  #resolveOutcome(
    input: ResolveCommitOutcomeInput,
    current: CommitOutcome,
    within?: () => void,
  ): CommitOutcome {
    const priorConflicts = this.#conflicts;
    const priorRejections = this.#rejections;
    return this.#applyBatch(
      (batch) => {
        // Restore the server base under the retained rows, then replay what
        // stays and re-take later commits' before-images over that base, so
        // a later rollback cannot bring the released intent back.
        const scope = [
          ...new Set(
            this.#db
              .query(`SELECT tbl,id FROM ${RETAINED_ROWS} WHERE commit_id=?`, [
                input.clientCommitId,
              ])
              .flatMap((row) => {
                const table = this.#schema.tables.get(String(row.tbl));
                return [
                  ...(table !== undefined && hasUniqueIndex(table)
                    ? [JSON.stringify([row.tbl])]
                    : []),
                  JSON.stringify([row.tbl, row.id]),
                ];
              }),
          ),
        ];
        restoreFailedBases(this.#db, this.#schema, scope);
        this.#db.exec(`DELETE FROM ${RETAINED_ROWS} WHERE commit_id=?`, [
          input.clientCommitId,
        ]);
        const resolved = persistCommitOutcomeResolution(
          this.#db,
          input,
          this.#now(),
        );
        if (resolved === undefined) {
          throw outcomeNotFound();
        }
        const kept = (record: { readonly clientCommitId: string }) =>
          record.clientCommitId !== input.clientCommitId;
        this.#conflicts = this.#conflicts.filter(kept);
        this.#rejections = this.#rejections.filter(kept);
        pruneCommitOutcomes(this.#db, this.#outcomeRetentionMaxEntries);
        this.#replayOutbox(scope, false);
        for (const operation of current.operations ?? [])
          batch.table(operation.table);
        batch.outcomes();
        if (current.status === 'conflict') batch.conflicts();
        if (current.status === 'rejected') batch.rejections();
        within?.();
        return resolved;
      },
      undefined,
      (error) => {
        this.#conflicts = priorConflicts;
        this.#rejections = priorRejections;
        throw error;
      },
    );
  }

  /** True when syncing is stopped pending a client upgrade. */
  get stopped(): boolean {
    return this.#schemaFloor !== undefined;
  }

  /**
   * §8.6 presence on a scope key: the current peers present there (a map
   * of `actorId clientId` → peer). Empty for a key with no present peers.
   * Ephemeral — reflects only what the socket has delivered.
   */
  presence(scopeKey: string): readonly PresencePeer[] {
    this.#requireActive();
    const peers = this.#presence.get(scopeKey);
    return peers === undefined ? [] : [...peers.values()];
  }

  /** Every scope key this client currently has presence state for. */
  presenceKeys(): string[] {
    this.#requireActive();
    return [...this.#presence.keys()];
  }

  /**
   * §8.6: subscribe to presence changes (join/update/leave on any held key)
   * and to the server's refusal of this client's own publish (`error`,
   * §8.6.2). The subscribable twin of the `onPresence` config callback —
   * React's `usePresence` targets this so many components can watch one
   * client.
   * Returns an unsubscribe function.
   */
  onPresence(
    listener: (scopeKey: string, error?: PresenceErrorCode) => void,
  ): () => void {
    this.#presenceListeners.add(listener);
    return () => {
      this.#presenceListeners.delete(listener);
    };
  }

  /**
   * §8.7: subscribe to the server's announcement that the grants of this
   * client's actor changed. The event carries no scope values and starts no round: the
   * app runs its own discovery and subscribes the units it did not know.
   * Returns an unsubscribe function.
   */
  onScopesChanged(listener: () => void): () => void {
    return this.#scopesChanged.on(listener);
  }

  /**
   * §8.6.2 publish (or clear, `doc: null`) this client's presence document
   * for `scopeKey`. Requires a live socket; the document is ephemeral and
   * lost on disconnect (the server emits leave). Authorization is the
   * connection's registration (§8.6.3) — an unheld key is rejected loudly
   * by the server with `presence.forbidden`.
   */
  setPresence(scopeKey: string, doc: Record<string, unknown> | null): void {
    this.#requireActive();
    this.#requireTransport();
    const socket = this.#socket;
    if (socket === undefined) {
      throw invalidRequest(
        'setPresence requires a connected realtime socket (§8.6)',
      );
    }
    socket.send(encodePresencePublish(scopeKey, doc));
  }

  /** Advertise supported segment formats; all imports yield between commits. */
  #acceptMask(): number {
    const configured = this.#config.limits?.accept;
    if (configured !== undefined) return configured;
    const segments = this.#config.segments;
    const urlCapable = typeof segments?.fetchUrl === 'function';
    return (
      ACCEPT_ROWS_BASELINE |
      (typeof this.#db.withSqliteImage === 'function' && segments !== undefined
        ? ACCEPT_SQLITE
        : 0) |
      (urlCapable ? ACCEPT_SIGNED_URLS : 0)
    );
  }

  /** Every unit in registration order (§4.1), including revoked and failed. */
  units(): UnitRecord[] {
    this.#requireActive();
    return loadUnits(this.#db);
  }

  unit(id: string): UnitRecord | undefined {
    this.#requireActive();
    return getUnit(this.#db, id);
  }

  pendingCommits(): OutboxCommit[] {
    this.#requireActive();
    return listOutbox(this.#db);
  }

  // -- units (§4.1) -----------------------------------------------------------

  /** Register one unit (§4.1) and return its id. */
  subscribe(scopes: UnitScopes): string {
    return this.subscribeMany([scopes])[0]!;
  }

  /**
   * Register several units in one local transaction and return their ids:
   * one commit for all of them (on OPFS a commit costs milliseconds, so a
   * cold start with hundreds of units pays it once). An error rolls back every
   * registration of the call. Registering an active unit again changes
   * nothing; a revoked unit re-arms (§3.3).
   */
  subscribeMany(units: readonly UnitScopes[]): string[] {
    this.#requireActive();
    let registered = false;
    const ids = this.#applyBatch(() =>
      units.map((scopes) => {
        const { id, changed } = this.#holdUnit(scopes, true);
        registered ||= changed;
        return id;
      }),
    );
    if (registered) {
      this.#registrationEpoch += 1;
      this.#registrationChanged();
    }
    return ids;
  }

  /**
   * Release the explicit reference to a unit. The unit leaves the
   * registration list when no window base holds it (§4.1); its rows stay.
   */
  unsubscribe(id: string): void {
    this.#requireActive();
    const unit = getUnit(this.#db, id);
    if (unit === undefined || !unit.explicit) return;
    if (windowRefs(this.#db, id).length > 0) {
      saveUnit(this.#db, { ...unit, explicit: false });
      return;
    }
    this.#applyBatch(() => {
      deleteUnit(this.#db, id);
      this.#unitWindow(unit);
    });
    this.#registrationEpoch += 1;
    if (unit.status === 'active') this.#registrationChanged();
  }

  /** A registration change owes an interactive pull. */
  #registrationChanged(): void {
    this.#setSyncNeeded(true);
    this.#emitSyncIntent({ kind: 'interactive' });
    this.#emitDiagnostics();
  }

  /**
   * Take one reference on a unit (§4.1): validate the scope map, register
   * a new unit catching up with cursor `-1`, re-arm a revoked one (§3.3).
   * `changed` reports whether the registration list changed.
   */
  #holdUnit(
    scopes: UnitScopes,
    explicit: boolean,
  ): { id: string; changed: boolean } {
    const entries = Object.entries(scopes ?? {});
    if (
      entries.length === 0 ||
      entries.some(([, value]) => typeof value !== 'string' || value === '*') ||
      ![...this.#schema.tables.values()].some((table) => covers(table, scopes))
    )
      throw new ClientSyncError(
        'sync.invalid_subscription',
        'a unit needs values and a covered table',
      );
    const id = unitId(scopes);
    const existing = getUnit(this.#db, id);
    if (existing !== undefined && existing.status !== 'revoked') {
      if (explicit && !existing.explicit)
        saveUnit(this.#db, { ...existing, explicit });
      return { id, changed: false };
    }
    deletePendingEviction(this.#db, id);
    const unit: UnitRecord = {
      id,
      scopes: Object.fromEntries(entries),
      explicit: explicit || existing?.explicit === true,
      status: 'active',
      cursor: -1,
      seeded: [],
    };
    saveUnit(this.#db, unit);
    // A window registration emits once its window row exists (setWindow).
    if (explicit) this.#unitWindow(unit);
    return { id, changed: true };
  }

  /**
   * §4.8: a unit transition is a window change of every window value that
   * references the unit, or else of the base its scope map derives (the
   * first variable in code-point order, the others fixed).
   */
  #unitWindow(unit: Pick<UnitRecord, 'id' | 'scopes'>): void {
    this.#applyBatch((batch) => {
      const refs = windowRefs(this.#db, unit.id);
      const [variable] = Object.keys(unit.scopes).sort();
      const { [variable!]: value, ...fixedScopes } = unit.scopes;
      if (!refs.length)
        refs.push({
          baseKey: windowBaseKey({ variable: variable!, fixedScopes }),
          value: value!,
        });
      for (const ref of refs) batch.window(ref.baseKey, ref.value);
    });
  }

  // -- windows (§4.8) ---------------------------------------------------------

  /**
   * Set the windowed-in values of a base (§4.8): one unit per value. Added
   * values take a reference on their unit (a new unit bootstraps on the next
   * sync); removed values release theirs, and a unit no reference holds leaves
   * the registration list fused with its first eviction chunk (E1–E4).
   * Idempotent; re-entry cancels a deferred eviction and fresh-bootstraps.
   * The change reaches the server with the next round's list (§8.7).
   */
  async setWindow(base: WindowBase, units: readonly string[]): Promise<void> {
    await this.setWindowCommand(base, units);
  }

  /** §4.8: see {@link ONE_TRANSACTION}. */
  [ONE_TRANSACTION]<T>(fn: () => T): T {
    const held: (() => void)[] = (this.#held = []);
    let result: T;
    try {
      result = this.#observedTransaction(fn);
    } finally {
      this.#held = undefined;
    }
    for (const publish of held) publish();
    return result;
  }

  /** Exact core command result consumed by automatic host loops (§7.5). */
  async setWindowCommand(
    base: WindowBase,
    units: readonly string[],
  ): Promise<CommandResult<void>> {
    this.#requireActive();
    let changed = false;
    const baseKey = windowBaseKey(base);
    const wanted = new Set(units);
    const live = loadWindowUnits(this.#db, baseKey);
    // §7.8: a widen registers its values like `subscribeMany`, in one
    // transaction, and never waits for a running round.
    // §3.3: a held value whose unit is revoked re-arms once per open client.
    const added = [...wanted].filter((value) => {
      const entry = live.find((held) => held.value === value);
      return (
        entry === undefined ||
        (!this.#windowArmed.has(entry.unitId) &&
          getUnit(this.#db, entry.unitId)?.status === 'revoked')
      );
    });
    if (added.length > 0) {
      this.#applyBatch((batch) => {
        for (const value of added) {
          const scopes = windowUnitScopes(base, value);
          const { id, changed: registered } = this.#holdUnit(scopes, false);
          this.#db.exec(
            `INSERT OR REPLACE INTO ${WINDOWS_TABLE}(base,unit,sub_id)VALUES(?,?,?)`,
            [baseKey, value, id],
          );
          this.#needsPull ||= registered;
          if (registered) this.#windowArmed.add(id);
          this.#unitWindow({ id, scopes });
        }
        batch.status();
      });
      changed = true;
      this.#registrationEpoch += 1;
    }
    this.#windowTargets.set(baseKey, wanted);
    // A shrink yields between eviction chunks, so it runs on the chain; a
    // later change of the base supersedes a release that has not run.
    const leaving = live.filter((entry) => !wanted.has(entry.value));
    if (leaving.length > 0)
      await this.#serialize(async () => {
        for (const { value, unitId: id } of leaving) {
          if (this.#windowTargets.get(baseKey) !== wanted) return;
          await this.#releaseWindowUnit(baseKey, value, id);
          changed = true;
          this.#registrationEpoch += 1;
        }
      });
    const sync: SyncIntent = {
      kind: this.#gate && changed ? 'interactive' : 'none',
    };
    if (sync.kind !== 'none') this.#emitSyncIntent(sync);
    return { value: undefined, effects: { sync } };
  }

  /**
   * The completeness oracle (§4.8): which values of a base are windowed-in
   * and which of those are pending. A value is complete once its unit is
   * active and no longer bootstrapping; registration alone is not
   * completeness.
   */
  windowState(base: WindowBase): WindowState {
    this.#requireActive();
    const live = loadWindowUnits(this.#db, windowBaseKey(base));
    const pending: string[] = [];
    const revoked: string[] = [];
    for (const { value, unitId: id } of live) {
      const unit = getUnit(this.#db, id);
      if (unit?.status === 'revoked') revoked.push(value);
      if (unit === undefined || unit.status !== 'active' || bootstrapping(unit))
        pending.push(value);
    }
    return { units: live.map((entry) => entry.value), pending, revoked };
  }

  /**
   * §4.8: release a window value's reference. When no reference holds the
   * unit, unregister it fused with its first eviction chunk (E3): delete the
   * rows of every covered table matching the persisted echo, except rows
   * pinned by the outbox (E1) or owned by another unit (§3.3), and park the
   * per-table scopes of what remains in the pending-eviction registry. Fails
   * closed without a local scope-column mapping.
   */
  async #releaseWindowUnit(
    baseKey: string,
    value: string,
    id: string,
  ): Promise<void> {
    let remaining = false;
    this.#applyBatch((batch) => {
      this.#db.exec(`DELETE FROM ${WINDOWS_TABLE} WHERE base=? AND unit=?`, [
        baseKey,
        value,
      ]);
      this.#windowArmed.delete(id);
      batch.window(baseKey, value);
      batch.status();
      const unit = getUnit(this.#db, id);
      if (
        unit === undefined ||
        unit.explicit ||
        windowRefs(this.#db, id).length > 0
      )
        return;
      const units = loadUnits(this.#db);
      deleteUnit(this.#db, id);
      this.#needsPull = true;
      for (const table of this.#schema.tables.values()) {
        const effective = covers(table, unit.scopes)
          ? pairScopes(unit.scopes, table.name, unit.echo)
          : undefined;
        if (unit.echo === undefined || effective === undefined) continue;
        const result = evictScopedRows(
          this.#db,
          table,
          effective,
          unitOwners(units, table, id),
          this.#pinnedRowIds(table.name),
        );
        remaining ||= result.remaining;
        if (result.deferred)
          savePendingEviction(this.#db, {
            unitId: id,
            table: table.name,
            effective,
          });
        batch.scopeMap(table, effective);
      }
    });
    if (remaining) {
      await yieldToHost();
      await this.#drainPendingEvictions();
    }
  }

  /**
   * §4.8 E1: continue deferred evictions after the outbox drains or between
   * chunks. A unit that re-entered the window has no pending entry left.
   */
  async #drainPendingEvictions(): Promise<void> {
    for (const entry of loadPendingEvictions(this.#db)) {
      const table = this.#schema.tables.get(entry.table);
      if (table === undefined) {
        deletePendingEviction(this.#db, entry.unitId, entry.table);
        continue;
      }
      let remaining: boolean;
      do {
        if (
          !loadPendingEvictions(this.#db).some(
            (item) =>
              item.unitId === entry.unitId && item.table === entry.table,
          )
        )
          break;
        // Local writes may add pins while the host yields between chunks.
        const pinned = this.#pinnedRowIds(entry.table);
        remaining = false;
        this.#applyBatch((batch) => {
          const result = evictScopedRows(
            this.#db,
            table,
            entry.effective,
            unitOwners(loadUnits(this.#db), table, entry.unitId),
            pinned,
          );
          remaining = result.remaining;
          if (!result.deferred)
            deletePendingEviction(this.#db, entry.unitId, entry.table);
          batch.scopeMap(table, entry.effective);
        });
        if (remaining) await yieldToHost();
      } while (remaining);
    }
  }

  /**
   * §4.8 E1: primary keys of `table` referenced by any still-pending outbox
   * commit — rows that MUST NOT be evicted until the commit drains.
   */
  #pinnedRowIds(table: string): Set<string> {
    const pinned = new Set<string>();
    for (const commit of [
      ...failedOverlayCommits(this.#db),
      ...listOutbox(this.#db),
    ]) {
      for (const op of commit.operations) {
        if (op.table === table) pinned.add(op.rowId);
      }
    }
    return pinned;
  }

  // -- local mutations --------------------------------------------------------

  /**
   * Record one atomic local commit (§7.1): appended to the outbox in
   * schema-agnostic form and applied optimistically to the local mirror.
   * Returns the generated `clientCommitId`.
   */
  mutate(mutations: readonly MutationInput[]): string {
    return this.mutateCommand(mutations).value;
  }

  /** §7.1: validate local mutations into their stored outbox operations. */
  #outboxOperations(mutations: readonly MutationInput[]): OutboxOperation[] {
    // §7.1: a patch reads the row as the commit's earlier operations leave
    // it. Keyed by `table rowId` (a table name holds no space): the JSON
    // values an earlier upsert wrote, or null after an earlier delete. A
    // patch changes neither presence nor a scope column, so it records
    // nothing.
    const staged = new Map<string, Record<string, JsonRowValue> | null>();
    const operations: OutboxOperation[] = mutations.map((mutation) => {
      const table = this.#table(mutation.table);
      if (mutation.op === 'delete') {
        // §2.4: the server rejects a rowId holding U+0000.
        if (mutation.rowId.includes('\u0000'))
          throw invalidRequest('rowId contains U+0000');
        staged.set(`${table.name} ${mutation.rowId}`, null);
        return definedObject({
          table: mutation.table,
          rowId: mutation.rowId,
          op: 'delete',
          baseVersion: mutation.baseVersion,
        });
      }
      const json: Record<string, JsonRowValue> = {};
      if (mutation.op === 'patch') {
        // §6.7 patch: the values map IS the presence set — the primary key
        // plus the supplied non-scope columns. Absent columns keep their
        // stored value; the overlay and the server both apply only the
        // present ones.
        const normalized = normalizeRecordKeys(table, mutation.values);
        const scopeColumns = new Set(table.scopeColumnByVariable.values());
        const pkColumn = table.columns[table.primaryKeyIndex] as RowColumn;
        const pkValue = requireRowId(normalized.get(pkColumn.name));
        // The base: an earlier operation's JSON values, else the stored row.
        const key = `${table.name} ${pkValue}`;
        const base = staged.get(key);
        const stored = staged.has(key)
          ? undefined
          : this.#rowById(table, pkValue);
        if (!base && !stored)
          throw new ClientSyncError(
            'sync.row_missing',
            'a sparse patch requires a local row',
          );
        for (const column of table.columns) {
          if (!normalized.has(column.name)) continue;
          const at = { table: table.name, column: column.name };
          // §3.4 rule 5 / §6.2: scope columns are immutable on update. The
          // server accepts a present scope column whose value equals the
          // stored row and applies it as a no-op, so a decoded envelope
          // round-trips. The local row, as the commit's earlier operations
          // leave it, is the only value the client can
          // prove equality against; when the row is absent locally the
          // client cannot prove equality against the server's stored row
          // and fails closed. A primary key that is also a scope column
          // needs no stored-row read: the primary key in a sparse payload is
          // by construction the row id being patched (§6.1), so its value is
          // proven equal already.
          if (scopeColumns.has(column.name) && column.name !== pkColumn.name) {
            if (
              !Object.is(
                stored
                  ? rowValueToJson(
                      fromSqlValue(column, stored[column.name] ?? null),
                    )
                  : base?.[column.name],
                rowValueToJson(
                  coerceSqlRepresentation(
                    column,
                    normalized.get(column.name),
                  ) as RowValue,
                ),
              )
            ) {
              throw invalidRequest(
                'patch cannot write a scope column (§3.4)',
                false,
                at,
              );
            }
            continue;
          }
          const value = normalized.get(column.name);
          if (value === undefined || value === null) {
            if (!column.nullable) {
              throw invalidRequest(
                'a non-nullable column is null (§6.1)',
                false,
                at,
              );
            }
            json[column.name] = null;
            continue;
          }
          json[column.name] = rowValueToJson(
            coerceSqlRepresentation(column, value) as RowValue,
          );
        }
      } else {
        const values = recordToRowValues(table, mutation.values);
        table.columns.forEach((column, index) => {
          json[column.name] = rowValueToJson(values[index] ?? null);
        });
      }
      const pkValue = requireRowId(json[table.primaryKey]);
      // §7.1: declared-type validation runs before the commit is recorded, so a
      // refused value leaves no outbox entry, no optimistic row, no revision
      // and no observation event.
      const refusal = this.#operationValuesError(table, json);
      if (refusal !== undefined)
        // §7.5: the same structured shape the native authoring APIs return — a
        // static message, and the dynamic cause in `details.legacyCause`.
        throw invalidRequest('the authoring request is invalid', false, {
          legacyCause: `sync.invalid_request: table ${table.name}: ${refusal}`,
        });
      // §7.1 insert intent: a full-row write of a row the replica does not
      // show replays and encodes as a full row under every later schema.
      if (mutation.op !== 'patch') staged.set(`${table.name} ${pkValue}`, json);
      const insert =
        mutation.op !== 'patch' && !this.#rowById(table, pkValue, '1');
      return definedObject({
        table: mutation.table,
        rowId: pkValue,
        op: 'upsert',
        baseVersion: mutation.baseVersion,
        values: json,
        insert: insert ? true : undefined,
      });
    });
    return operations;
  }

  /**
   * Append one local commit and apply it optimistically; `within` adds its
   * own writes to the same transaction and change batch. §7.2.3: `replacing`
   * rolls that commit back and records this one in its outbox position.
   */
  #appendCommit(
    clientCommitId: string,
    operations: readonly OutboxOperation[],
    within?: (batch: ChangeAccumulator) => void,
    replacing?: OutboxCommit,
  ): void {
    // §5.11: a sealed row is read-only; a write could send NULL over
    // ciphertext this device cannot see.
    for (const operation of operations) {
      const table = this.#table(operation.table);
      if (!table.hasEncryptedColumns) continue;
      const keyId = this.#rowById(
        table,
        operation.rowId,
        `${quoteIdent(SEALED_KEY_COLUMN)} AS k`,
      )?.k;
      if (typeof keyId === 'string')
        throw new ClientSyncError(
          'client.encryption_key_missing',
          'the row is sealed under a key this device does not hold',
          false,
          { table: table.name, keyId },
        );
    }
    this.#applyBatch((batch) => {
      this.#db.transaction(() => {
        const append = () => {
          appendOutboxCommit(
            this.#db,
            clientCommitId,
            operations,
            replacing?.createdAtMs ?? this.#now(),
            this.#captureBeforeImages(operations),
            replacing?.seq,
          );
          for (const operation of operations) {
            if (operation.op !== 'upsert') continue;
            for (const column of this.#table(operation.table).columns) {
              if (column.type !== 'blob_ref') continue;
              const raw = operation.values?.[column.name];
              if (typeof raw !== 'string') continue;
              let blobId: string;
              try {
                blobId = parseBlobRef(raw).blobId;
              } catch {
                continue;
              }
              this.#db.exec(
                `INSERT OR IGNORE INTO ${BLOB_COMMIT_REFS}(commit_id,blob_id)SELECT ?,? WHERE EXISTS(SELECT 1 FROM _syncular_blobs WHERE blob_id=?)`,
                [clientCommitId, blobId, blobId],
              );
            }
          }
          try {
            this.#applyOperationsLocally(operations, batch);
          } catch (error) {
            if (
              error instanceof Error &&
              error.message.includes('UNIQUE constraint failed:') &&
              (('errno' in error && error.errno === 2067) ||
                ('errcode' in error && error.errcode === 2067) ||
                ('resultCode' in error &&
                  (error.resultCode === 19 || error.resultCode === 2067)))
            ) {
              throw new ClientSyncError(
                'sync.constraint_violation',
                'local write violates a unique constraint',
              );
            }
            throw error;
          }
        };
        if (replacing)
          this.#rollbackFailedCommit(
            replacing,
            batch,
            undefined,
            operations,
            append,
          );
        else append();
        within?.(batch);
        batch.status();
      });
      this.#needsPull = true;
    });
    this.#emitSyncIntent({ kind: 'interactive' });
  }

  /**
   * §7.2.3: replace the operations of a pending commit in its outbox
   * position; resolves to the replacement's client commit id.
   */
  replacePendingCommit(
    clientCommitId: string,
    operations: readonly MutationInput[],
    replacementClientCommitId: string = crypto.randomUUID(),
  ): Promise<string> {
    const control = this.#outboxControl();
    return this.#serialize(() =>
      control.replace(
        this,
        this.#now,
        (request) => this.#roundTrip(request),
        (message, commit) =>
          this.#processResponse(message, [commit], undefined, 'delta'),
        (id, mutations, within, replacing) =>
          this.#appendCommit(
            id,
            this.#outboxOperations(mutations),
            within,
            replacing,
          ),
        clientCommitId,
        operations,
        replacementClientCommitId,
      ),
    );
  }

  #outboxControl(): OutboxControl {
    const control = this.#config.outboxControl;
    if (!control)
      throw new ClientSyncError(
        'client.outbox_control_unconfigured',
        'outbox control is not configured',
      );
    return control;
  }

  /**
   * Host-facing mutation result with explicit network work intent (§7.5).
   * The worker handle passes the `clientCommitId` it minted before the call
   * (§7.1), so a lost reply leaves the ID known to the page.
   */
  mutateCommand(
    mutations: readonly MutationInput[],
    clientCommitId: string = crypto.randomUUID(),
  ): CommandResult<string> {
    this.#requireActive();
    this.#appendCommit(clientCommitId, this.#outboxOperations(mutations));
    return this.#commandResult(clientCommitId);
  }

  /**
   * Partial update over the §6.1 sparse wire: record one upsert whose
   * presence set is the primary key plus the supplied non-scope columns.
   * `partial` keys follow the same two-casing rule as mutation values
   * (snake_case or camelCase). Absent columns keep their stored value on
   * the server and in the local overlay; when the local row is absent the
   * overlay leaves it absent (§7.1) and the server answers per §5.2.
   */
  patch(
    table: string,
    rowId: string,
    partial: Readonly<Record<string, unknown>>,
    options?: { readonly baseVersion?: number },
  ): string {
    this.#requireActive();
    const compiled = this.#table(table);
    const pkColumn = compiled.columns[compiled.primaryKeyIndex] as RowColumn;
    const normalized = normalizeRecordKeys(compiled, partial);
    const pkOverride = normalized.get(pkColumn.name);
    if (pkOverride !== undefined && String(pkOverride) !== rowId) {
      throw invalidRequest('patch cannot change the primary key', false, {
        table,
      });
    }
    const pkType = localColumnType(pkColumn);
    const typedPk =
      pkType === 'integer' &&
      Number.isSafeInteger(Number(rowId)) &&
      String(Number(rowId)) === rowId
        ? Number(rowId)
        : pkType === 'boolean' && (rowId === 'true' || rowId === 'false')
          ? rowId === 'true'
          : rowId;
    return this.mutate([
      definedObject({
        table,
        op: 'patch',
        values: {
          ...Object.fromEntries(normalized),
          [pkColumn.name]: typedPk,
        },
        baseVersion: options?.baseVersion,
      }),
    ]);
  }

  onProjectionPending(
    listener: (event: ProjectionPendingEvent) => void,
  ): () => void {
    return this.#schema.projections?.onPending(listener) ?? (() => {});
  }

  #projections(name: string): ProjectionStore {
    this.#requireActive();
    return this.#schema.projections ?? projectionUnknown(name);
  }

  projectionPending(name: string, limit: number): ProjectionPending {
    return this.#projections(name).pending(this.#db, name, limit);
  }

  writeProjection(
    name: string,
    epoch: number,
    rows: readonly ProjectionInput[],
  ): ProjectionWriteResult {
    const projections = this.#projections(name);
    return this.#applyBatch((batch) => {
      const result = projections.write(this.#db, name, epoch, rows);
      if (result.written.length) batch.table(name);
      return result;
    });
  }

  invalidateProjection(name: string, sourceIds?: readonly string[]): void {
    const projections = this.#projections(name);
    this.#applyBatch((batch) => {
      projections.invalidate(this.#db, name, sourceIds);
      batch.table(name);
    });
  }

  /**
   * Apply one host-authorized local security purge. The host must stop/gate
   * protected subscriptions before calling this method; this operation owns
   * local SQLite cleanup only and intentionally cannot revoke server access.
   *
   * Selector columns are validated as bounded plaintext strings. Targets are
   * OR-combined and each target's selectors are AND-combined. `purgeId` is
   * persisted with the canonical plan, making exact retries no-ops while a
   * reused id with different selectors fails closed.
   */
  purgeLocalData(input: LocalDataPurgeInput): LocalDataPurgeResult {
    this.#requireStarted();
    const purge = compileLocalDataPurge(this.#schema, input);
    const metaKey = localDataPurgeMetaKey(purge.purgeId);
    const appliedPlan = getMeta(this.#db, metaKey);
    if (appliedPlan !== undefined) {
      if (appliedPlan !== purge.canonicalPlan) {
        throw invalidRequest(
          `local purge id ${JSON.stringify(purge.purgeId)} was already used with a different plan`,
        );
      }
      // A retry after an unfinished rewrite finishes it.
      this.#requirePreviousVersionGone();
      this.#erasePurgedPages(metaKey);
      return { alreadyApplied: true, purgedRows: 0, droppedCommits: 0 };
    }
    // RFC 0005 D7: the container file cannot be a purge target (its name is not
    // in the running schema), so purge drops it as a fixed step, before any
    // mirror row is touched and unconditionally.
    this.#dropPreviousVersion();

    const priorRejections = [...this.#rejections];
    const priorConflicts = [...this.#conflicts];
    let result: LocalDataPurgeResult;
    try {
      result = this.#applyBatch((batch) => {
        let purgedRows = 0;
        for (const name of purge.projections) {
          purgedRows += this.#schema.projections!.invalidate(this.#db, name);
          batch.table(name);
        }
        let droppedCommits = 0;
        if (purge.targets.length) {
          const targetsByTable = new Map<
            string,
            CompiledLocalDataPurgeTarget[]
          >();
          for (const target of purge.targets)
            targetsByTable.set(target.table.name, [
              ...(targetsByTable.get(target.table.name) ?? []),
              target,
            ]);
          restoreFailedBases(this.#db, this.#schema);
          this.#dropRetainedRows(batch, (table, values) =>
            (targetsByTable.get(table) ?? []).some((target) =>
              target.selectors.every((selector) =>
                selector.values.includes(String(values[selector.column])),
              ),
            ),
          );
          // Doomed detection runs to fixpoint, matching the Rust core's rule:
          // a commit is doomed when any of its ops touches a base-matching
          // row. Base values only become visible here as rollbacks restore
          // before-images and rebase later commits' images onto them (a
          // stacked edit over a moved row initially shows the moved values),
          // so each pass rolls back what it caught — newest-first, so an
          // older doomed write never reappears — and re-scans until the
          // outbox is stable.
          const doomed: OutboxCommit[] = [];
          let rowIds = this.#localPurgeRowIds(purge);
          for (;;) {
            const caught = listOutbox(this.#db)
              .filter((commit) => {
                const images = listOutboxBeforeImages(
                  this.#db,
                  commit.clientCommitId,
                );
                return commit.operations.some((operation, opIndex) => {
                  const targets = targetsByTable.get(operation.table);
                  if (targets === undefined) return false;
                  if (
                    rowIds.get(operation.table)?.has(operation.rowId) === true
                  ) {
                    return true;
                  }
                  if (
                    operation.values !== undefined &&
                    targets.some((target) =>
                      localDataPurgeTargetMatches(
                        target,
                        operation.values ?? {},
                      ),
                    )
                  ) {
                    return true;
                  }
                  const beforeValues = images.get(opIndex)?.values;
                  return (
                    beforeValues !== undefined &&
                    targets.some((target) =>
                      localDataPurgeTargetMatches(target, beforeValues),
                    )
                  );
                });
              })
              .sort((a, b) => b.seq - a.seq);
            if (caught.length === 0) break;
            for (const commit of caught) {
              this.#rollbackFailedCommit(commit, batch);
            }
            doomed.push(...caught);
            // Rollback may reveal a target row hidden by an optimistic delete
            // or move; the re-selected set drives both the next scan and the
            // final row deletion below.
            rowIds = this.#localPurgeRowIds(purge);
          }

          // §7.3.4: a unit whose cursor claims a purged row catches up from
          // -1, the §3.3 rule for rows a purge removed (§4.5 C1).
          for (const unit of loadUnits(this.#db)) {
            if (
              unit.status !== 'active' ||
              (unit.cursor === -1 && unit.bootstrapState === undefined) ||
              !purge.targets.some(({ table, selectors }) => {
                const effective = covers(table, unit.scopes)
                  ? pairScopes(unit.scopes, table.name, unit.echo)
                  : undefined;
                if (effective === undefined) return false;
                const scope = localScopePredicate(table, effective, []);
                return (
                  scope !== undefined &&
                  this.#db.query(
                    `SELECT 1 FROM ${quoteIdent(table.name)} WHERE ${selectors.map(({ column }) => `${quoteIdent(column)} IN(SELECT value FROM json_each(?))`).join(' AND ')} AND ${scope.sql} LIMIT 1`,
                    [
                      ...selectors.map(({ values }) => JSON.stringify(values)),
                      ...scope.params,
                    ],
                  ).length > 0
                );
              })
            )
              continue;
            saveUnit(this.#db, { ...unit, ...UNIT_RESTART });
            this.#unitWindow(unit);
            batch.status();
          }

          for (const [tableName, ids] of rowIds) {
            if (ids.size === 0) continue;
            const table = this.#table(tableName);
            const values = [...ids];
            purgedRows += values.length;
            batch.table(tableName);
            for (let offset = 0; offset < values.length; offset += 400) {
              const chunk = values.slice(offset, offset + 400);
              this.#db.exec(
                `DELETE FROM ${quoteIdent(tableName)} WHERE ${quoteIdent(table.primaryKey)} IN(${chunk.map(() => '?').join(', ')})`,
                chunk,
              );
            }
          }
          if (
            scrubPurgedOutcomes(this.#db, (table, rowId, values) =>
              (targetsByTable.get(table) ?? []).some(
                (target) =>
                  rowIds.get(table)?.has(rowId) === true ||
                  (values !== undefined &&
                    localDataPurgeTargetMatches(target, values)),
              ),
            )
          )
            batch.outcomes();

          // §5.11 purge erasure: the journal keeps a dropped commit's identity and codes,
          // never its operations, so no purged value survives in it.
          for (const { clientCommitId, operations } of doomed)
            this.#journalDrop(
              batch,
              clientCommitId,
              operations.map((_operation, opIndex) => ({
                clientCommitId,
                opIndex,
                code: 'client.local_data_purged',
                message: 'local purge dropped the commit',
                retryable: false,
              })),
            );
          this.#replayOutbox();
          this.#deleteUnreferencedBlobs();
          droppedCommits = doomed.length;
        }
        setMeta(this.#db, metaKey, purge.canonicalPlan);
        return {
          alreadyApplied: false,
          purgedRows,
          droppedCommits,
        };
      });
    } catch (error) {
      // SQLite rolls back through #applyBatch; mirror that rollback for the
      // in-memory rejection cache before surfacing the storage failure.
      this.#rejections = priorRejections;
      this.#conflicts = priorConflicts;
      throw error;
    }
    this.#requirePreviousVersionGone();
    this.#erasePurgedPages(metaKey);
    return result;
  }

  /** §5.11: the previous-version container is a copy of earlier rows; its
   * removal is best-effort elsewhere, so a container that survived the purge
   * fails it before the erasure is recorded. */
  #requirePreviousVersionGone(): void {
    this.#dropPreviousVersionContainerFile();
    if (this.#db.siblingExists?.(PREVIOUS_VERSION_CONTAINER_NAME) === true)
      throw new ClientSyncError(
        'client.storage_failure',
        'the previous-version container survived the purge',
        true,
      );
  }

  /**
   * §5.11 purge erasure: SQLite leaves a deleted value in the freed pages of
   * the database file, FTS5 keeps a deleted document's tokens in its index
   * segments, and a file replica's WAL keeps the frames written before the
   * purge, until each is rewritten. The FTS5 merge drops the deleted tokens,
   * VACUUM rebuilds the file from the remaining rows, and the checkpoint
   * truncates the WAL. The plan's completion marker follows the checkpoint,
   * so only a finished rewrite lets a retry skip it.
   */
  #erasePurgedPages(metaKey: string): void {
    const erased = `${metaKey}:erased`;
    if (getMeta(this.#db, erased) !== undefined) return;
    this.#db.exec('PRAGMA secure_delete = ON');
    try {
      for (const { name } of this.#db.query(
        "SELECT name FROM sqlite_master WHERE type='table' AND sql LIKE 'CREATE VIRTUAL TABLE%USING fts5%'",
      ))
        this.#db.exec(
          `INSERT INTO ${quoteIdent(String(name))}(${quoteIdent(String(name))}) VALUES('optimize')`,
        );
      this.#db.exec('VACUUM');
      if (this.#db.query('PRAGMA wal_checkpoint(TRUNCATE)')[0]?.busy)
        throw new ClientSyncError(
          'client.storage_busy',
          'WAL checkpoint is busy',
          true,
        );
    } finally {
      this.#db.exec('PRAGMA secure_delete = OFF');
    }
    setMeta(this.#db, erased, '1');
  }

  /**
   * Rebuild the server-derived local projection without sacrificing offline
   * work or device identity. The reset, subscription rewind, durable
   * idempotency marker, and optimistic outbox replay are one SQLite
   * transaction, so an interruption cannot expose a half-repaired replica.
   *
   * This is an application-authorized repair primitive, not a security purge.
   * It is unavailable during security preflight and while a schema-floor stop
   * is active: neither condition can be repaired by redownloading data.
   */
  rebootstrapLocalData(
    input: LocalDataRebootstrapInput,
  ): LocalDataRebootstrapResult {
    this.#requireActive();
    const rebootstrapId = compileLocalDataRebootstrap(input);
    const metaKey = localDataRebootstrapMetaKey(rebootstrapId);
    const persistedReceipt = getMeta(this.#db, metaKey);
    if (persistedReceipt !== undefined) {
      const receipt = decodeLocalDataRebootstrapReceipt(persistedReceipt);
      return {
        alreadyApplied: true,
        retainedCommits: receipt.retainedCommits,
        resetSubscriptions: receipt.resetSubscriptions,
      };
    }
    if (this.#schemaFloor !== undefined) {
      throw invalidRequest('rebootstrap requires the current schema');
    }

    const pending = listOutbox(this.#db);
    const resetSubscriptions = loadUnits(this.#db).length;
    const priorUpgrading = this.#upgrading;
    const priorNeedsPull = this.#needsPull;
    try {
      this.#applyBatch((batch) => {
        this.#upgrading = true;
        this.#needsPull = true;
        batch.status();
        for (const table of resetLocalReplica(this.#db, this.#schema))
          batch.table(table);
        for (const commit of pending) {
          this.#applyOperationsLocally(commit.operations, batch);
        }
        setMeta(
          this.#db,
          metaKey,
          encodeLocalDataRebootstrapReceipt({
            retainedCommits: pending.length,
            resetSubscriptions,
          }),
        );
      });
    } catch (error) {
      this.#upgrading = priorUpgrading;
      this.#needsPull = priorNeedsPull;
      throw error;
    }
    // Fence any in-flight sync round: its captured subscription state now
    // predates the rewind, so its SUB_END cursors must stay unpersisted.
    this.#localResetEpoch += 1;

    if (!priorUpgrading) this.#config.onUpgrading?.(true);
    this.#emitSyncNeeded('startup');
    return {
      alreadyApplied: false,
      retainedCommits: pending.length,
      resetSubscriptions,
    };
  }

  #localPurgeRowIds(purge: CompiledLocalDataPurge): Map<string, Set<string>> {
    const byTable = new Map<string, Set<string>>();
    for (const target of purge.targets) {
      const ids = byTable.get(target.table.name) ?? new Set<string>();
      const clauses: string[] = [];
      const params: string[] = [];
      for (const selector of target.selectors) {
        clauses.push(
          `${quoteIdent(selector.column)} IN (${selector.values.map(() => '?').join(', ')})`,
        );
        params.push(...selector.values);
      }
      for (const row of this.#db.query(
        `SELECT CAST(${quoteIdent(target.table.primaryKey)} AS TEXT)AS id FROM ${quoteIdent(target.table.name)} WHERE ${clauses.join(' AND ')}`,
        params,
      )) {
        if (typeof row.id === 'string') ids.add(row.id);
      }
      byTable.set(target.table.name, ids);
    }
    return byTable;
  }

  /** Host-facing patch result with explicit network work intent (§7.5). */
  patchCommand(
    table: string,
    rowId: string,
    partial: Readonly<Record<string, unknown>>,
    options?: { readonly baseVersion?: number },
  ): CommandResult<string> {
    return this.#commandResult(this.patch(table, rowId, partial, options));
  }

  /** A local write's result; an open transport gate owes interactive sync,
   * and a `pull` gate owes none (§8.8). */
  #commandResult<T>(value: T): CommandResult<T> {
    return {
      value,
      effects: {
        sync: {
          kind: this.#gate === 2 ? 'interactive' : 'none',
        },
      },
    };
  }

  // -- lease state (§7.3.5) ---------------------------------------------------

  /** Merge and persist the lease state (opaque, §7.3.5). */
  #setLeaseState(next: LeaseState): void {
    this.#applyBatch((batch) => {
      this.#leaseState = next;
      setMeta(this.#db, 'leaseState', JSON.stringify(next));
      batch.status();
    });
    // RFC 0005 D7: a lease stop state ends the previous-version context.
    if (next.errorCode !== undefined) this.#discardPreviousVersion();
  }

  /**
   * §7.4.4: encode every pending outbox commit with the current codec. A
   * commit that cannot re-encode under the new schema (an
   * `OutboxEncodeError` — a referenced column/table the bump removed) is
   * dropped from the outbox and surfaced as a rejection (`sync.outbox_
   * incompatible`); its purely-optimistic rows are undone (§7.2). Returns
   * the encoded push frames index-aligned with the surviving `outbox`.
   */
  async #encodeOutboxForPush(
    header: RequestFrame,
    pull: RequestFrame,
    byteCap?: number,
  ): Promise<{
    pushFrames: RequestFrame[];
    outbox: OutboxCommit[];
    frameBytes: number[];
    deferred: number;
  }> {
    // Pin before the first encryption await: mutations can append while a
    // round is encoding, and belong to the next request.
    // §8.8: a `through` gate bounds the push at its commit.
    const bounds = this.#db.query(
      `SELECT COUNT(*)AS count,MAX(seq)AS last_seq FROM ${OUTBOX_TABLE} WHERE seq<=?`,
      [this.#gate > 2 ? this.#through : 1e16],
    )[0]!;
    const pendingCount = bounds.count as number;
    const throughSeq = (bounds.last_seq as number | null) ?? 0;
    const maxCommits = this.#config.limits?.maxPushCommitsPerRequest;
    const maxOps =
      this.#config.limits?.maxPushOperationsPerRequest ?? MAX_OPS_PER_REQUEST;
    // A request must start with REQ_HEADER and carry PULL_HEADER; those two
    // frames make a valid probe whose encoded size cancels out of the
    // per-commit delta measured against the canonical encoder.
    const baseBytes =
      byteCap === undefined ? 0 : encodeRequestFrames([header, pull]).length;
    const pushFrames: RequestFrame[] = [];
    const outbox: OutboxCommit[] = [];
    const frameBytes: number[] = [];
    let deferred = 0;
    let ops = 0;
    let bytes = 0;
    let processed = 0;
    // §7.2.2: a pending replacement holds itself and every later commit.
    const held = new Set(
      pendingDecisions(this.#db).map(
        (decision) => decision.replacementClientCommitId,
      ),
    );
    for (const commit of iterateOutbox(this.#db, throughSeq)) {
      if (held.has(commit.clientCommitId)) break;
      // §6.1/§7.1: the commit-count and operation caps are hard. A first
      // commit that alone exceeds the operation cap is a typed capacity error
      // and stays queued; a later one defers with the complete suffix.
      // §7.1 chained base: a commit chained on an earlier commit of this
      // request waits for that commit's change, which supplies its version.
      if (
        (maxCommits !== undefined && pushFrames.length >= maxCommits) ||
        outbox.some((earlier) =>
          earlier.operations.some((prior) =>
            commit.operations.some((operation) => chainsOn(prior, operation)),
          ),
        )
      ) {
        deferred = pendingCount - processed;
        break;
      }
      let pushFrame: RequestFrame;
      try {
        pushFrame =
          // §5.11: encrypted columns are encrypted at this encode-at-send
          // seam before the row codec serializes them. The stored local row
          // supplies an ABSENT key-id selector (§6.1 presence set first,
          // stored row second); an unresolvable key becomes a durable
          // rejection for that commit, never a sync() throw.
          await encodeOutboxCommit(
            this.#schema,
            commit,
            this.#encryption,
            (table, rowId) => {
              const selector = this.#encryption?.keyIdColumns?.[table.name];
              if (selector === undefined) return undefined;
              const row = this.#rowById(
                table,
                rowId,
                `${quoteIdent(selector)} AS value`,
              );
              const value = row?.value;
              return typeof value === 'string' && value.length > 0
                ? value
                : undefined;
            },
          );
      } catch (error) {
        if (
          error instanceof OutboxEncodeError ||
          error instanceof EncryptError
        ) {
          this.#dropIncompatibleCommit(commit, error.message, error.code);
          processed += 1;
          continue;
        }
        // §7.1/§7.4.4: a persisted value the current codec refuses (an earlier
        // version accepted it) is an incompatible commit, never a wedged queue.
        if (
          error instanceof EncodeError ||
          (error instanceof ClientSyncError &&
            error.code === 'sync.invalid_request')
        ) {
          this.#dropIncompatibleCommit(
            commit,
            LEGACY_VALUE_REFUSAL_MESSAGE,
            OUTBOX_INCOMPATIBLE_CODE,
            true,
            INVALID_STORED_VALUES_REASON,
          );
          processed += 1;
          continue;
        }
        throw error;
      }
      // The operation cap is checked after the encode/drop so an unencodable
      // head is dropped as a durable rejection first, matching the native
      // prepass priority.
      if (ops + commit.operations.length > maxOps) {
        if (pushFrames.length === 0) {
          throw this.#pushCapacityError(
            'operations',
            maxOps,
            commit.operations.length,
            commit.clientCommitId,
          );
        }
        deferred = pendingCount - processed;
        break;
      }
      const frame =
        byteCap === undefined
          ? 0
          : encodeRequestFrames([header, pushFrame, pull]).length - baseBytes;
      // The head is always encoded so the caller can report the full
      // projected request size with the final header and subscription bytes;
      // a later commit defers once it no longer fits.
      if (
        byteCap !== undefined &&
        pushFrames.length > 0 &&
        bytes + frame > byteCap
      ) {
        deferred = pendingCount - processed;
        break;
      }
      pushFrames.push(pushFrame);
      outbox.push(commit);
      frameBytes.push(frame);
      ops += commit.operations.length;
      bytes += frame;
      processed += 1;
    }
    return { pushFrames, outbox, frameBytes, deferred };
  }

  /** §7.1: a configured push capacity limit cannot carry this request. */
  #pushCapacityError(
    kind: 'operations' | 'bytes',
    limit: number,
    size: number,
    clientCommitId?: string,
  ): ClientSyncError {
    return new ClientSyncError(
      'client.push_request_too_large',
      'the push request exceeds a configured capacity limit',
      false,
      definedObject({
        kind,
        limit,
        size,
        clientCommitId,
      }),
    );
  }

  /**
   * §7.4.4: drop a commit that cannot re-encode after a bump, mirroring the
   * §7.2 `rejected` surface — the commit leaves the outbox, its
   * purely-optimistic rows are undone, and a rejection record is raised.
   * §5.11: the same drop carries an encode-seam `client.encrypt_failed`.
   */
  #dropIncompatibleCommit(
    commit: OutboxCommit,
    message: string,
    code: string = OUTBOX_INCOMPATIBLE_CODE,
    replay = true,
    reason?: string,
    classifiedFailures?: ReadonlySet<string>,
  ): void {
    const priorRejections = [...this.#rejections];
    this.#applyBatch(
      (batch) => {
        if (
          this.#retainFailedCommits &&
          (code === 'client.encrypt_failed' ||
            code === REPLACEMENT_REFUSED_CODE)
        )
          retainFailedRows(this.#db, commit);
        this.#rollbackFailedCommit(commit, batch, classifiedFailures);
        if (replay) this.#replayOutbox();
        // §7.2/§7.4.4: the journal holds the operation envelope only when its
        // stored shape is representable. A dropped legacy commit whose envelope
        // the journal cannot carry keeps its durable commitId, code and a bounded
        // `details.reason` instead of an opaque rewritten value.
        const representable = commit.operations.every(isStoredOperation);
        this.#journalDrop(
          batch,
          commit.clientCommitId,
          [
            definedObject({
              clientCommitId: commit.clientCommitId,
              opIndex: 0,
              code,
              message,
              retryable: false,
              operation: representable ? commit.operations[0] : undefined,
              details: reason === undefined ? undefined : { reason },
            }),
          ],
          representable ? commit.operations : undefined,
        );
      },
      undefined,
      (error) => {
        // The drop's own outcome write or publication failed: mirror the
        // rollback so no rejection the journal did not keep stays in memory.
        this.#rejections = priorRejections;
        throw error;
      },
    );
  }

  /** §7.2: journal a dropped commit as rejected with these rejections. */
  #journalDrop(
    batch: ChangeAccumulator,
    clientCommitId: string,
    rejections: readonly RejectionRecord[],
    operations?: readonly OutboxOperation[],
  ): void {
    this.#rejections.push(...rejections);
    recordCommitOutcome(
      this.#db,
      definedObject({
        clientCommitId,
        status: 'rejected',
        recordedAtMs: this.#now(),
        results: rejections.map((rejection) => ({
          status: 'error' as const,
          rejection,
        })),
        operations,
      }),
    );
    pruneCommitOutcomes(this.#db, this.#outcomeRetentionMaxEntries);
    batch.status();
    batch.rejections();
    batch.outcomes();
  }

  // -- sync -------------------------------------------------------------------

  /**
   * One combined push+pull round (§1.5, §7.2). The core owns one loop: a
   * concurrent `sync()` while one is already outstanding is rejected loudly
   * (the app must coalesce its own wake-ups, §8.4) — this check is
   * SYNCHRONOUS so the second caller sees the first still in flight before
   * the op chain would otherwise queue it. The round then runs serialized on
   * the operation chain so it never interleaves with a delta apply or a
   * `setWindow` at an await point.
   */
  sync(): Promise<SyncSummary> {
    return this.#sync();
  }

  /**
   * §5.11 reveal: decrypt every sealed row whose
   * envelope keys the keyring now holds and clear its reserved columns, one
   * revision per table.
   */
  async #revealSealed(): Promise<void> {
    if (this.#encryption === undefined) return;
    for (const table of this.#schema.tables.values()) {
      if (!table.hasEncryptedColumns) continue;
      const encrypted = table.columns.filter((column) => column.encrypted);
      const open = (envelopes: unknown) => {
        const stored: Record<string, number[]> = JSON.parse(String(envelopes));
        return decryptRowValues(
          this.#encryption,
          table,
          table.columns.map((column) =>
            stored[column.name] ? new Uint8Array(stored[column.name]!) : null,
          ),
        ).catch((error: { code?: string }) => {
          if (error.code !== 'client.encryption_key_missing') throw error;
        });
      };
      const revealed: SqlValue[][] = [];
      for (const row of this.#db.query(
        `SELECT ${quoteIdent(table.primaryKey)} AS id,${quoteIdent(SYNC_VERSION_COLUMN)} AS v,${quoteIdent(SEALED_COLUMN)} AS e FROM ${quoteIdent(table.name)} WHERE ${quoteIdent(SEALED_KEY_COLUMN)} IS NOT NULL`,
      )) {
        const values = await open(row.e);
        if (values)
          revealed.push([
            ...table.columns.flatMap((column, i) =>
              column.encrypted ? [toSqlValue(values[i] ?? null)] : [],
            ),
            row.id ?? null,
            row.v ?? null,
          ]);
      }
      // A retained base sealed under a key now held opens the same way.
      const bases: SqlValue[][] = [];
      for (const row of this.#db.query(
        `SELECT rowid AS r,base,sealed FROM ${RETAINED_ROWS} WHERE tbl=? AND sealed IS NOT NULL`,
        [table.name],
      )) {
        const values = await open(JSON.parse(String(row.sealed)).envelopes);
        if (values)
          bases.push([
            JSON.stringify({
              ...JSON.parse(String(row.base)),
              ...Object.fromEntries(
                encrypted.map((column) => [
                  column.name,
                  rowValueToJson(values[table.columns.indexOf(column)] ?? null),
                ]),
              ),
            }),
            row.r ?? null,
            row.sealed ?? null,
          ]);
      }
      if (revealed.length + bases.length > 0)
        this.#applyBatch((batch) => {
          // A delivery since the read replaced the sealed state.
          for (const params of revealed)
            this.#db.exec(
              `UPDATE ${quoteIdent(table.name)} SET ${encrypted.map((column) => `${quoteIdent(column.name)}=?,`).join('')}${quoteIdent(SEALED_KEY_COLUMN)}=NULL,${quoteIdent(SEALED_COLUMN)}=NULL WHERE ${quoteIdent(table.primaryKey)}=? AND ${quoteIdent(SYNC_VERSION_COLUMN)}=? AND ${quoteIdent(SEALED_KEY_COLUMN)} IS NOT NULL`,
              params,
            );
          for (const params of bases)
            this.#db.exec(
              `UPDATE ${RETAINED_ROWS} SET base=?,sealed=NULL WHERE rowid=? AND sealed=?`,
              params,
            );
          batch.table(table.name);
        });
    }
  }

  /** `signal` is the `syncUntilIdle` deadline (§7.8); `sync()` has none. */
  #sync(signal?: AbortSignal): Promise<SyncSummary> {
    this.#requireActive();
    if (this.#syncOutstanding) {
      return Promise.reject(
        invalidRequest('sync() is already running; coalesce wake-ups'),
      );
    }
    this.#syncOutstanding = true;
    this.#beginDiagnosticsDeferral();
    const startedAtMs = this.#now();
    // `#syncOutstanding` keeps this the attempt `#runSync` starts (§7.6).
    const attempt = this.#progressAttempt + 1;
    const round = () => {
      const completedAtMs = this.#now();
      return {
        epoch: this.#epoch,
        attempt,
        startedAtMs,
        completedAtMs,
        durationMs: Math.max(0, completedAtMs - startedAtMs),
      };
    };
    return this.#serialize(() => this.#runSync(signal))
      .then(
        (summary) => {
          this.#lastRound = {
            status: 'succeeded',
            ...round(),
            counters: {
              pushed: summary.pushed,
              applied: summary.applied.length,
              rejected: summary.rejected.length,
              retryable: summary.retryable.length,
              conflicts: summary.conflicts.length,
              commitsApplied: summary.commitsApplied,
              segmentRowsApplied: summary.segmentRowsApplied,
              bootstrapping: summary.bootstrapping.length,
              resets: summary.resets.length,
              revoked: summary.revoked.length,
              failed: summary.failed.length,
              deferredCommits: summary.deferredCommits ?? 0,
            },
          };
          this.#emitDiagnostics();
          return summary;
        },
        (caught: unknown) => {
          const error = classifySqliteFailure(caught).error;
          // A gate refusal starts no attempt and records no round.
          if (this.#progressAttempt !== attempt) throw error;
          const code = (error as { code?: unknown }).code;
          const errorCode =
            typeof code === 'string'
              ? this.#diagnosticCode(code)
              : 'client.unknown_failure';
          const rawCause = errorDetail(error, 'causeKind');
          const causeKind = (
            [
              'network',
              'connect',
              'tls',
              'io',
              'request',
              'protocol',
              'timeout',
              'round_deadline',
              'aborted',
              'body',
              'status',
              'redirect',
              'header_source',
              'unknown',
            ] as const
          ).find((kind) => kind === rawCause);
          const rawHeaderCause = errorDetail(error, 'cause');
          const cause =
            code === 'sync.auth_required' &&
            causeKind === 'header_source' &&
            isHeaderRefusalCause(rawHeaderCause)
              ? rawHeaderCause
              : undefined;
          const rawStatus = errorDetail(error, 'httpStatus');
          const httpStatus =
            (causeKind === 'status' ||
              causeKind === 'body' ||
              causeKind === 'redirect') &&
            typeof rawStatus === 'number' &&
            Number.isInteger(rawStatus) &&
            rawStatus >= 100 &&
            rawStatus <= 599
              ? rawStatus
              : undefined;
          this.#progress.update(
            definedObject({
              state: 'failed',
              errorCode,
              retryDelayMs: this.#roundRetryDelayMs,
              causeKind,
              cause,
              httpStatus,
            }),
          );
          this.#lastRound = definedObject({
            status: 'failed',
            ...round(),
            errorCode,
            causeKind,
            cause,
            httpStatus,
          });
          this.#emitDiagnostics();
          throw error;
        },
      )
      .finally(() => {
        this.#syncOutstanding = false;
        if (!this.#gate) this.disconnectRealtime();
        this.#endDiagnosticsDeferral();
      });
  }

  /** §7.6: only a code of a protocol family (§6.7, §10.3) is published. A
   * server or host transport may answer any code-like text, which can carry
   * application data. */
  #diagnosticCode(code: string): string {
    return isStableCode(code) &&
      /^(sync|blob|client|operation|presence|realtime|transport|storage)\./.test(
        code,
      )
      ? code
      : 'client.unknown_failure';
  }

  async #runSync(signal: AbortSignal | undefined): Promise<SyncSummary> {
    this.#requireTransport();
    this.#roundRetryDelayMs = undefined;
    this.#progress.emit({
      epoch: this.#epoch,
      attempt: ++this.#progressAttempt,
      state: 'running',
      phase: 'request',
      bytesReceived: 0,
      rowsProcessed: 0,
    });
    if (this.#schemaFloor !== undefined) {
      this.#progress.update({ state: 'complete' });
      return {
        ...emptySummary(0),
        bootstrapping: [],
        schemaFloor: this.#schemaFloor,
      };
    }
    // A wake-up that lands during the round must survive it (§8.4).
    this.#setSyncNeeded(false);
    // §8.8: a `pull` round sends no commit and uploads no blob; a gate change
    // applies from the next round.
    const pushes = this.#gate > 1;
    const prefix = this.#gate > 2 ? this.#through : undefined;
    try {
      await this.#drainPendingEvictions();
      await this.#revealSealed();
      const logEpoch = getMeta(this.#db, LOG_EPOCH_META_KEY);
      // §7.4.4: encode the outbox with the CURRENT codec; a commit that
      // cannot express itself under the new schema (a dropped column/table)
      // is removed from the push and surfaced as a rejection, never wedging
      // the queue. `pushFrames` and `outbox` stay index-aligned for result
      // mapping.
      const limits = this.#config.limits;
      const byteCap = limits?.maxPushRequestBytes;
      const header: RequestFrame = definedObject({
        type: 'REQ_HEADER',
        clientId: this.#clientId,
        schemaVersion: this.#schema.version,
        logEpoch: logEpoch,
        outboxId: getMeta(this.#db, 'outboxId'),
      });
      // The registration fields are set after encoding (below).
      const pull: PullHeaderFrame = {
        type: 'PULL_HEADER',
        limitCommits: limits?.limitCommits ?? 0,
        limitSnapshotRows: limits?.limitSnapshotRows ?? 0,
        maxSnapshotPages: limits?.maxSnapshotPages ?? 0,
        accept: this.#acceptMask(),
        cursor: -1,
        registrationDigest: registrationDigest([]),
        echoDigest: new Uint8Array(),
      };
      const {
        pushFrames,
        outbox,
        frameBytes,
        deferred: encodedDeferred,
      } = logEpoch === undefined || !pushes
        ? {
            pushFrames: [],
            outbox: [],
            frameBytes: [],
            // §2.1: the outbox waits for the next, epoch-bound request.
            deferred: pushes ? countOutbox(this.#db) : 0,
          }
        : await this.#encodeOutboxForPush(header, pull, byteCap);
      // §5.9.7 B4: upload pending blobs BEFORE pushing rows that reference
      // them, so the server-side existence check (§6.6) passes.
      if (
        logEpoch !== undefined &&
        pushes &&
        this.#hasBlobs &&
        this.#config.blobs !== undefined
      ) {
        const refused = await this.#flushBlobUploads(signal, prefix);
        // §5.9.7: a commit whose blob the server refused left the outbox.
        for (let index = outbox.length - 1; index >= 0; index--) {
          if (!refused.has(outbox[index]!.clientCommitId)) continue;
          outbox.splice(index, 1);
          pushFrames.splice(index, 1);
          frameBytes.splice(index, 1);
        }
      }
      // Captured after encoding: a subscribe/unsubscribe during the
      // encryption await must not make the final request exceed the byte
      // budget, and the reset epoch must be the one the response apply checks.
      const resetEpoch = this.#localResetEpoch;
      const registered = loadUnits(this.#db).filter(
        (unit) => unit.status === 'active',
      );
      pull.cursor = replicaCursor(this.#db);
      pull.registrationDigest = registrationDigest(
        registered.map((unit) => unit.scopes),
      );
      pull.echoDigest = hexToBytes(getMeta(this.#db, ECHO_DIGEST_KEY) ?? '');
      // §4.1: the list travels when it changed since the server stored it,
      // after `unregistered` and after a reset (both clear the stored digest).
      const travels =
        getMeta(this.#db, REGISTERED_DIGEST_KEY) !==
        bytesToHex(pull.registrationDigest);
      // §1.5: a kept round-failure code rides every request until a round
      // completes, immediately after REQ_HEADER.
      const report = this.#roundFailureCode;
      const fixedFrames: RequestFrame[] = [
        header,
        ...(report !== undefined
          ? [{ type: 'ROUND_FAILURE' as const, code: report }]
          : []),
        // §2.1: a replica without an epoch holds nothing bound to one.
        ...(logEpoch === undefined ? [{ type: 'ADOPT_EPOCH' as const }] : []),
        pull,
        ...(travels
          ? registered.map((unit): RequestFrame => ({
              type: 'UNIT',
              scopes: unit.scopes,
            }))
          : []),
        // §4.3: one PROGRESS per catching-up unit, in registration order.
        ...registered.flatMap((unit): RequestFrame[] =>
          unit.cursor === undefined
            ? []
            : [
                definedObject({
                  type: 'PROGRESS',
                  id: unit.id,
                  cursor: unit.cursor,
                  bootstrapState: unit.bootstrapState,
                }),
                ...(unit.restrict === undefined
                  ? []
                  : [{ type: 'RESTRICT' as const, ...unit.restrict }]),
              ],
        ),
      ];
      // The header [+ the report frame] lead the request; PUSH_COMMIT frames
      // sit between them and the pull/unit/progress tail (§1.5 ordering).
      const lead = fixedFrames.slice(0, report !== undefined ? 2 : 1);
      let admitted = pushFrames.length;
      let deferred = encodedDeferred;
      if (byteCap !== undefined) {
        // The fixed frames encode as envelope + fixed frames + END; each
        // admitted push frame adds its own (5 + payload). Trimming the tail
        // re-fits the request to the final registration state.
        const fixedBytes = encodeRequestFrames(fixedFrames).length;
        if (fixedBytes > byteCap)
          throw this.#pushCapacityError('bytes', byteCap, fixedBytes);
        let admittedBytes = 0;
        for (const size of frameBytes) admittedBytes += size;
        while (admitted > 0 && fixedBytes + admittedBytes > byteCap) {
          admitted -= 1;
          admittedBytes -= frameBytes[admitted]!;
          deferred += 1;
        }
        if (admitted === 0 && pushFrames.length > 0) {
          throw this.#pushCapacityError(
            'bytes',
            byteCap,
            fixedBytes + frameBytes[0]!,
            outbox[0]!.clientCommitId,
          );
        }
        pushFrames.length = admitted;
        outbox.length = admitted;
      }
      const frames: RequestFrame[] = [
        ...lead,
        ...pushFrames,
        ...fixedFrames.slice(lead.length),
      ];
      const requestBytes = encodeRequestFrames(frames);
      // §7.1 send attempts: committed before any byte of the request leaves.
      if (outbox[0])
        this.#db.exec(
          `UPDATE ${OUTBOX_TABLE} SET attempted=1 WHERE seq IN(${outbox.map((commit) => commit.seq)})`,
        );
      const message = decodeResponse(
        await this.#roundTrip(requestBytes, signal),
      );
      // §1.5: a complete, decodable response ends the report obligation.
      this.#roundFailureCode = undefined;
      const summary = await this.#processResponse(
        message,
        outbox,
        bytesToHex(pull.registrationDigest),
        'pull',
        resetEpoch,
        signal,
      );
      // §4.8 E1: the push half may have drained commits that pinned rows of
      // a shrunk window unit — retry any deferred evictions now.
      await this.#drainPendingEvictions();
      this.#progress.update(
        summary.failed.length > 0
          ? { state: 'failed', errorCode: 'sync.scope_revoked' }
          : { state: 'complete' },
      );
      this.#retryDelayMs = 250;
      // §7.1: a unit still catching up needs another round, also when the
      // drive that started its bootstrap ends early.
      if (summary.bootstrapping.length > 0) this.#setSyncNeeded(true);
      if (deferred > 0) {
        // §6.1 splitBatch remainder: more queued commits than this request
        // could carry — keep the sync-needed signal raised for the host.
        this.#setSyncNeeded(true);
        return { ...summary, deferredCommits: deferred };
      }
      return summary;
    } catch (caught) {
      // §1.5: a round that ended without a complete, decodable response is a
      // failure the server could not see — keep its code for the next request.
      // An undecodable/truncated body, a rejected fetch, a failed body read,
      // or a socket round lost mid-flight; an HTTP-status rejection and an
      // in-band `ERROR` frame were recorded by the server and stay
      // unreported. The frame carries only codes matching its grammar; a
      // code that does not match would turn the whole request into a decode
      // error.
      if (
        (caught instanceof DecodeError ||
          (caught instanceof ClientSyncError &&
            caught.code === 'sync.transport_failed' &&
            caught.details?.['causeKind'] !== 'status')) &&
        isRoundFailureCode(caught.code)
      )
        this.#roundFailureCode = caught.code;
      // §7.8: a round the drive deadline aborted ends with the deadline's
      // error, whichever transport call observed the abort.
      const error: unknown = signal?.aborted ? signal.reason : caught;
      // §7.3.5: a request-level lease code stops-and-surfaces — record it
      // in leaseState (no local-data purge, §7.3.4) and re-throw. Not a
      // silent retry: the app drives recovery to a live resolver. The
      // error may arrive as a ClientSyncError or as a transport error
      // carrying the server's `.code` (HTTP-JSON / loopback surface, §1.1).
      // The request-level lease error codes (§7.3.4).
      const code = (error as { code?: unknown }).code;
      if (
        code === 'sync.auth_lease_required' ||
        code === 'sync.auth_lease_revoked'
      ) {
        this.#setLeaseState({
          ...(this.#leaseState ?? {}),
          errorCode: code,
        });
      }
      const explicitlyRetryable = (error as { retryable?: unknown }).retryable;
      const retryable =
        explicitlyRetryable === true ||
        (explicitlyRetryable === undefined && typeof code !== 'string');
      // §1.8: a refused or unreachable endpoint (`connect` from the native
      // transport, `network` from a browser fetch) is not a round worth
      // backing off for. Stop without scheduling an intent or growing the
      // delay; the host's own connectivity signal re-arms the drive.
      const causeKind = errorDetail(error, 'causeKind');
      const unreachable = causeKind === 'connect' || causeKind === 'network';
      // The round's work is still owed; the host's connectivity resume runs it.
      if (unreachable) this.#setSyncNeeded(true);
      if (retryable && !unreachable) {
        const realtimeUnavailable = error instanceof RealtimeUnavailableError;
        const delay = realtimeUnavailable
          ? error.retryDelayMs
          : this.#retryDelayMs;
        if (
          realtimeUnavailable ||
          this.#realtimeState === 'lost' ||
          this.#realtimeState === 'refused'
        ) {
          this.#realtimeRetryDelayMs = delay;
        }
        const intent: SyncIntent = {
          kind: 'background',
          delayMs: delay,
        };
        this.#retryDelayMs = Math.min(this.#retryDelayMs * 2, 30_000);
        this.#roundRetryDelayMs = delay;
        this.#emitSyncIntent(intent);
      }
      throw error;
    }
  }

  /**
   * Pull repeatedly until quiescent: no commits delivered, no bootstrap
   * pages pending, no resets to recover (§4.5 "pull again" SHOULD).
   *
   * §8.4: every host trigger drives this same client — the scheduler, the
   * realtime supervisor's connect-time catch-up, and app code — so a call
   * that arrives while a drive is in flight waits for that drive and then
   * runs one follow-up drive. The follow-up is required, not defensive: the
   * caller may have mutated the outbox after the in-flight drive captured it.
   * Callers that arrive during the same drive with the same budget share that
   * single follow-up. `sync()` keeps rejecting a concurrent `sync()`.
   *
   * §7.8: one drive has a total deadline (`timeoutMs`, default 60 s), checked
   * between rounds: a drive past it after a completed round resolves with
   * `budgetExhausted`. Each round is bounded by `timeoutMs` on its own; a
   * round that reaches it rejects the drive with `sync.idle_timeout` and
   * aborts the round, so a transport that never answers cannot hang the caller.
   */
  async syncUntilIdle(
    options?: number | SyncIdleOptions,
  ): Promise<SyncIdleResult> {
    const maxRounds =
      typeof options === 'number' ? options : options?.maxRounds;
    const timeoutMs =
      typeof options === 'number'
        ? SYNC_IDLE_TIMEOUT_MS
        : (options?.timeoutMs ?? SYNC_IDLE_TIMEOUT_MS);
    // §7.8: an explicit budget is a strict positive round count. Zero,
    // fractional, and out-of-range values are caller errors.
    requireRoundBudget(maxRounds);
    if (
      timeoutMs !== Number.POSITIVE_INFINITY &&
      !(Number.isFinite(timeoutMs) && timeoutMs > 0)
    )
      throw invalidRequest('timeoutMs must be a positive number or Infinity');
    const host = typeof options === 'object' && options[HOST_DRIVE] === true;
    const key = `${maxRounds ?? 'default'}:${timeoutMs}:${host}`;
    const pending = this.#syncIdlePending.get(key);
    if (pending !== undefined) return pending;
    const previous = this.#syncIdleTail;
    let drive: Promise<SyncIdleResult>;
    if (previous === undefined) {
      drive = this.#syncIdleRounds(maxRounds, timeoutMs, host);
    } else {
      drive = previous.then(() => {
        this.#syncIdlePending.delete(key);
        return this.#syncIdleRounds(maxRounds, timeoutMs, host);
      });
      this.#syncIdlePending.set(key, drive);
    }
    const tail = drive.then(
      () => undefined,
      () => undefined,
    );
    this.#syncIdleTail = tail;
    void tail.then(() => {
      if (this.#syncIdleTail === tail) this.#syncIdleTail = undefined;
    });
    return drive;
  }

  /** The rounds loop of one idle drive; `syncUntilIdle` owns coalescing. */
  async #syncIdleRounds(
    maxRounds: number | undefined,
    timeoutMs: number,
    host: boolean,
  ): Promise<SyncIdleResult> {
    const budget = maxRounds ?? 20;
    const aggregate = {
      ...emptySummary(0),
      bootstrapping: [] as string[],
      deferredCommits: 0,
      schemaFloor: undefined as SchemaFloor | undefined,
    };
    const result = (budgetExhausted: boolean): SyncIdleResult => {
      const { deferredCommits, schemaFloor, ...summary } = aggregate;
      return {
        ...summary,
        ...(deferredCommits > 0 ? { deferredCommits } : {}),
        ...definedObject({ schemaFloor }),
        budgetExhausted,
      };
    };
    // §8.4: a replica without units, outbox work, or a server-side unit list
    // to clear has nothing to exchange; a host drive ends without a round.
    this.#requireActive();
    if (
      host &&
      this.#schemaFloor === undefined &&
      !this.#hasStartupWork() &&
      loadUnits(this.#db).length === 0 &&
      (getMeta(this.#db, LOG_EPOCH_META_KEY) === undefined ||
        getMeta(this.#db, REGISTERED_DIGEST_KEY) ===
          bytesToHex(registrationDigest([])))
    ) {
      this.#setSyncNeeded(false);
      return result(false);
    }
    // §7.2.2: decisions pending when the drive began are settled at its end.
    const decisions = pendingDecisions(this.#db);
    const start = decisions.length > 0 ? this.#driveStart() : undefined;
    const states = () =>
      JSON.stringify(
        loadUnits(this.#db).map((unit) => [unit.id, unit.bootstrapState]),
      );
    const startedAtMs = this.#now();
    let completed = false;
    for (let round = 0; round < budget; round++) {
      // §7.8: a deadline that elapsed across completed rounds ends the drive
      // like an exhausted round budget; the next drive resumes.
      if (completed && this.#now() - startedAtMs >= timeoutMs)
        return result(true);
      const before = states();
      // Each round is bounded by `timeoutMs` from its start or its last
      // applied rows. One signal reaches every transport call of the round.
      const controller = new AbortController();
      let cancel: (() => void) | undefined;
      const roundStartedAtMs = this.#now();
      const sync = this.#sync(controller.signal);
      const last = await (
        timeoutMs === Number.POSITIVE_INFINITY
          ? sync
          : Promise.race([
              sync,
              new Promise<never>((_, reject) => {
                this.#roundProgressed = () => {
                  cancel?.();
                  cancel = this.#schedule(() => {
                    const error = new ClientSyncError(
                      'sync.idle_timeout',
                      'syncUntilIdle exceeded its deadline',
                      true,
                      {
                        timeoutMs,
                        rounds: round,
                        elapsedMs: this.#now() - roundStartedAtMs,
                      },
                    );
                    // The transport may never answer; release the round so the
                    // client can run another one after the caller sees the error.
                    controller.abort(error);
                    this.#abortPendingRound(error);
                    reject(error);
                  }, timeoutMs);
                };
                this.#roundProgressed();
              }),
            ])
      ).finally(() => {
        cancel?.();
        this.#roundProgressed = undefined;
      });
      completed = true;
      // Historical counters accumulate; current readiness (`bootstrapping`,
      // `deferredCommits`, `schemaFloor`) describes the latest round.
      for (const key of [
        'pushed',
        'commitsApplied',
        'segmentRowsApplied',
      ] as const)
        aggregate[key] += last[key];
      for (const key of [
        'applied',
        'rejected',
        'retryable',
        'resets',
        'revoked',
        'failed',
      ] as const)
        aggregate[key].push(...last[key]);
      aggregate.conflicts.push(...last.conflicts);
      aggregate.bootstrapping = [...last.bootstrapping];
      aggregate.deferredCommits = last.deferredCommits ?? 0;
      aggregate.schemaFloor = last.schemaFloor;
      // A closed transport or a schema floor ends the loop, not the budget.
      if (!this.#gate || aggregate.schemaFloor) {
        if (start !== undefined)
          this.#settleDecisions(decisions, start, result(false));
        return result(false);
      }
      if (
        maxRounds === undefined &&
        last.segmentRowsApplied > 0 &&
        last.bootstrapping.length > 0 &&
        before !== states()
      )
        round = -1;
      if (
        last.commitsApplied === 0 &&
        last.segmentRowsApplied === 0 &&
        last.bootstrapping.length === 0 &&
        last.resets.length === 0 &&
        !aggregate.deferredCommits &&
        !this.#needsPull
      ) {
        if (
          start !== undefined &&
          this.#settleDecisions(decisions, start, result(false))
        )
          continue;
        return result(false);
      }
      // §8.4: the next round only confirms idle; in a host drive, claims and
      // writes made in reaction to the data this round applied join it.
      if (
        host &&
        round + 1 < budget &&
        last.bootstrapping.length === 0 &&
        !aggregate.deferredCommits &&
        !this.#needsPull
      )
        await new Promise<void>((resolve) => {
          this.#schedule(resolve, HOST_COALESCE_MS);
        });
    }
    return result(true);
  }

  /**
   * One request/response round trip (§8.7): over the socket whenever it
   * is connected (the socket IS the sync-round
   * transport, not a fallback pair), otherwise through the configured
   * `SyncTransport` seam (loopback/conformance hosts, HTTP-only
   * producers). Under `realtimePolicy: 'required'` an unconnected socket
   * refuses the round with `RealtimeUnavailableError` instead of using the
   * seam (SPEC §8.8).
   */
  #roundTrip(request: Uint8Array, signal?: AbortSignal): Promise<Uint8Array> {
    const socket = this.#socket;
    if (socket !== undefined && this.#realtimePolicy !== 'off') {
      return new Promise<Uint8Array>((resolve, reject) => {
        // sync() already enforces one round in flight (§8.7).
        this.#pendingRound = {
          scanner: new MessageStreamScanner(),
          resolve,
          reject,
        };
        const tagged = new Uint8Array(request.length + 1);
        tagged[0] = REALTIME_TAG_ROUND;
        tagged.set(request, 1);
        try {
          socket.sendBytes(tagged);
        } catch {
          this.#pendingRound = undefined;
          // The socket could not carry the round: record the same loss the
          // Rust core records when its realtime round call fails (§8.8).
          this.#setRealtimeState('lost', 'sync.transport_failed');
          reject(
            transportFailed('socket round send failed', {
              causeKind: 'unknown',
            }),
          );
        }
      });
    }
    if (this.#realtimePolicy === 'required') {
      // §8.8: the designated realtime path is down. Refuse the round; the
      // HTTP binding is not an alternative for a `required` client.
      this.#realtimeRetryDelayMs = this.#retryDelayMs;
      throw new RealtimeUnavailableError(
        this.#realtimeState,
        this.#realtimeReasonCode,
        this.#retryDelayMs,
      );
    }
    return Promise.resolve()
      .then(() =>
        this.#config.transport(request, signal, this.#transportContext),
      )
      .catch((error: unknown) => {
        if (
          error instanceof ClientSyncError ||
          typeof (error as { code?: unknown })?.code === 'string'
        ) {
          throw error;
        }
        throw transportFailed('transport round failed', {
          causeKind: 'unknown',
        });
      });
  }

  /** Abort the in-flight socket round (socket closed or disconnected). */
  #abortPendingRound(reason: string | ClientSyncError): void {
    const round = this.#pendingRound;
    if (round === undefined) return;
    this.#pendingRound = undefined;
    round.reject(typeof reason === 'string' ? transportFailed(reason) : reason);
  }

  // -- realtime (§8 client side) ----------------------------------------------

  /**
   * SPEC §8.8: record an availability transition and the evidence behind it.
   * The reason and retry delay belong to the state that is no longer
   * connected; `connected` and a policy-restricted state clear them.
   */
  #setRealtimeState(state: RealtimeState, reasonCode?: string): void {
    this.#realtimeState = state;
    this.#realtimeReasonCode =
      reasonCode === undefined ? undefined : this.#diagnosticCode(reasonCode);
    if (
      state === 'connected' ||
      state === 'disabled' ||
      state === 'unsupported'
    ) {
      this.#realtimeRetryDelayMs = undefined;
    }
    this.#emitDiagnostics();
  }

  connectRealtime(): Promise<void> {
    this.#requireActive();
    this.#requireTransport();
    if (this.#realtimePolicy === 'off') {
      return Promise.reject(
        invalidRequest("realtimePolicy is 'off'; realtime connect is refused"),
      );
    }
    if (this.#socket !== undefined) return Promise.resolve();
    if (this.#realtimeConnectPromise !== undefined) {
      return this.#realtimeConnectPromise;
    }
    const generation = this.#realtimeGeneration;
    // The attempt is visible synchronously; runners of the task share it.
    this.#setRealtimeState('connecting');
    const task = this.#runProtectedAsync(() =>
      this.#connectRealtime(generation),
    );
    this.#realtimeConnectPromise = task;
    return task;
  }

  async #connectRealtime(generation: number): Promise<void> {
    const connector = this.#config.realtime;
    if (connector === undefined) {
      throw invalidRequest('no realtime connector configured');
    }
    let openedSocket: RealtimeSocket | undefined;
    try {
      const socket = await connector(
        {
          onText: (text) => {
            if (generation !== this.#realtimeGeneration || !this.#started)
              return;
            this.#heard(this.#handleRealtimeText(text));
          },
          onBinary: (bytes) => {
            if (generation !== this.#realtimeGeneration || !this.#started)
              return;
            this.#heard();
            this.#routeRealtimeBinary(bytes);
          },
          onClose: () => {
            if (openedSocket === undefined || this.#socket !== openedSocket)
              return;
            this.#socket = undefined;
            this.#disarm();
            this.#presence.clear(); // §8.6.1: presence is per-connection
            // §8.8: an undesired close is a visible lost state, not a silent
            // downgrade to HTTP rounds.
            this.#setRealtimeState('lost', REALTIME_LOST_CODE);
            this.#abortPendingRound('realtime socket closed mid-round (§8.7)');
            this.#emitDiagnostics();
          },
        },
        this.#clientId,
      );
      openedSocket = socket;
      if (!this.#gate) {
        socket.close();
        this.#requireTransport();
      }
      if (this.#securityLifecycle === 'preflight') {
        socket.close();
        this.#requireActive();
      }
      if (generation !== this.#realtimeGeneration || !this.#started) {
        socket.close();
        throw new ClientSyncError(
          'client.realtime_cancelled',
          'realtime connection was cancelled before activation',
        );
      }
      this.#socket = socket;
      this.#setRealtimeState('connected');
    } catch (error) {
      // A superseded attempt leaves the successor's (or the deliberate
      // disconnect's) state alone.
      if (generation === this.#realtimeGeneration) {
        this.#setRealtimeState('refused', thrownCode(error));
      }
      throw error;
    }
  }

  disconnectRealtime(): void {
    this.#realtimeGeneration += 1;
    this.#realtimeConnectPromise = undefined;
    this.#socket?.close();
    this.#socket = undefined;
    this.#disarm();
    this.#presence.clear(); // §8.6.1: presence is per-connection
    this.#abortPendingRound('realtime socket disconnected mid-round (§8.7)');
    this.#setRealtimeState(this.#idleRealtimeState);
  }

  get #idleRealtimeState(): RealtimeState {
    return this.#realtimePolicy === 'off'
      ? 'disabled'
      : this.#config.realtime === undefined
        ? 'unsupported'
        : 'disconnected';
  }

  /**
   * §8.7: a round that ended without its response `END` leaves the rest of
   * that stream on the socket, and the next round would read it as its own.
   * Close the socket and record the loss; later rounds use the configured
   * transport until the supervisor reconnects.
   */
  #loseSocket(code = REALTIME_LOST_CODE): void {
    const socket = this.#socket;
    this.#socket = undefined;
    this.#disarm();
    this.#presence.clear(); // §8.6.1: presence is per-connection
    this.#setRealtimeState('lost', code);
    socket?.close();
    this.#emitDiagnostics();
  }

  /**
   * SPEC §8.5 watchdog: the connection's first `heartbeat` arms it; once
   * armed, every inbound frame restarts it, and twice the interval of
   * silence loses the socket. A server that sends no heartbeats never arms it.
   */
  #heard(heartbeat?: boolean): void {
    if (
      this.#socket === undefined ||
      !this.#gate ||
      (this.#watchdog === undefined && heartbeat !== true)
    )
      return;
    this.#watchdog?.();
    this.#watchdog = this.#schedule(() => {
      this.#loseSocket('transport.timeout');
      this.#abortPendingRound(
        new ClientSyncError(
          'transport.timeout',
          'realtime heartbeat missed',
          true,
          {
            causeKind: 'heartbeat',
          },
        ),
      );
    }, 2 * this.#heartbeatMs);
  }

  #disarm(): void {
    this.#watchdog?.();
    this.#watchdog = undefined;
  }

  /**
   * §8.7 channel-tag routing (synchronous, so chunk order is preserved):
   * `0x01` chunks feed the in-flight round's assembler; `0x00` messages
   * are standalone deltas; unknown tags are ignored (forward compat).
   */
  #routeRealtimeBinary(bytes: Uint8Array): void {
    if (bytes.length === 0) return;
    const tag = bytes[0];
    const body = bytes.subarray(1);
    if (tag === REALTIME_TAG_ROUND) {
      const round = this.#pendingRound;
      if (round === undefined) return; // stale chunk after an abort
      // §7.8: a received chunk, a KEEPALIVE (§1.6) included, is progress.
      this.#roundProgressed?.();
      let done: ReturnType<MessageStreamScanner['push']>;
      try {
        done = round.scanner.push(body);
      } catch {
        this.#pendingRound = undefined;
        this.#loseSocket();
        round.reject(invalidRequest('malformed round response stream (§8.7)'));
        return;
      }
      if (done === undefined) return;
      this.#pendingRound = undefined;
      if (done.excess > 0) {
        this.#loseSocket();
        round.reject(
          invalidRequest('response bytes past END of the round stream (§8.7)'),
        );
        return;
      }
      round.resolve(done.message.slice());
      return;
    }
    if (tag === REALTIME_TAG_DELTA) {
      void this.#handleRealtimeBinary(body);
    }
    // Unknown tag: tolerated and ignored (§8.7 closed registry).
  }

  /** Returns whether the text was a §8.5 `heartbeat`. */
  #handleRealtimeText(text: string): boolean | undefined {
    let parsed: ReturnType<typeof parseRealtimeServerEvent>;
    try {
      parsed = parseRealtimeServerEvent(text);
    } catch {
      return; // §8.1: tolerate garbled/unknown control messages
    }
    if (!parsed.known) return;
    const event = parsed.event;
    if (event.event === 'hello') {
      if (event.data.requiresSync) {
        this.#emitSyncNeeded('hello');
      }
      return;
    }
    if (event.event === 'sync') {
      // §8.3: any wake-up means "run a pull soon", never data.
      this.#emitSyncNeeded(event.data.reason);
      return;
    }
    if (event.event === 'presence') this.#applyPresence(event.data);
    if (event.event === 'scopes') {
      // §3.3/§8.7: the grants changed, so the next `setWindow` re-arms every
      // revoked value it names.
      this.#windowArmed.clear();
      this.#scopesChanged.emit();
    }
    return event.event === 'heartbeat';
  }

  /**
   * §8.6 apply an inbound presence fanout to the local map, or hand a
   * publisher-directed rejection (§8.6.2) to the listeners unchanged.
   */
  #applyPresence(data: RealtimePresenceEvent['data']): void {
    const { scopeKey, kind, actorId, clientId, doc, error } = data;
    if (error === undefined) {
      // No `kind` is the client→server shape. The parser pins both ids and a
      // join/update doc on a fanout (§8.6.2); these checks narrow types.
      if (kind === undefined || actorId === undefined || clientId === undefined)
        return;
      const peerKey = `${actorId} ${clientId}`;
      let peers = this.#presence.get(scopeKey);
      if (kind === 'leave') {
        peers?.delete(peerKey);
        if (peers?.size === 0) this.#presence.delete(scopeKey);
      } else if (doc) {
        if (peers === undefined) {
          peers = new Map();
          this.#presence.set(scopeKey, peers);
        }
        peers.set(peerKey, { actorId, clientId, doc });
      }
    }
    this.#config.onPresence?.(scopeKey, error);
    for (const listener of this.#presenceListeners) {
      try {
        listener(scopeKey, error);
      } catch {
        // A UI listener must never break presence application.
      }
    }
  }

  async #handleRealtimeBinary(bytes: Uint8Array): Promise<void> {
    if (!this.#gate) return;
    const resetEpoch = this.#localResetEpoch;
    const securityEpoch = this.#securityEpoch;
    const transportEpoch = this.#transportEpoch;
    // Serialize the apply on the operation chain: a delta must never
    // interleave its transactions or share the `#batch` accumulator with a
    // pull round or a `setWindow` at an await point (§8.2).
    await this.#serialize(async () => {
      if (
        !this.#started ||
        !this.#gate ||
        this.#securityLifecycle !== 'active' ||
        securityEpoch !== this.#securityEpoch ||
        transportEpoch !== this.#transportEpoch
      )
        return;
      if (resetEpoch !== this.#localResetEpoch) {
        this.#emitSyncNeeded('catchup-required');
        return;
      }
      try {
        const message = decodeResponse(bytes);
        // §8.2: deltas apply like pull responses; ack after apply.
        await this.#processResponse(message, [], undefined, 'delta');
      } catch {
        // A delta that cannot be applied is recovered by a pull (§8.3).
        this.#emitSyncNeeded('catchup-required');
      }
    });
  }

  #sendAck(cursor: number): void {
    if (this.#gate) this.#socket?.send(JSON.stringify({ type: 'ack', cursor }));
  }

  // -- response processing ------------------------------------------------------

  /**
   * Apply one response (§1.6) or realtime delta (§8.2). `sentDigest` is the
   * hex registration digest of the pull this response answers; the server
   * stores that list once the round completes (§4.1).
   */
  async #processResponse(
    message: ResponseMessage,
    sentCommits: readonly OutboxCommit[],
    sentDigest: string | undefined,
    mode: 'pull' | 'delta',
    resetEpoch: number = this.#localResetEpoch,
    signal?: AbortSignal,
  ): Promise<SyncSummary> {
    const summary = emptySummary(sentCommits.length);
    const commitsById = new Map(
      sentCommits.map((commit) => [commit.clientCommitId, commit]),
    );
    const rejectionDetailsByCommit = new Map<
      string,
      ReadonlyMap<number, RejectionDetails>
    >();
    let lastFinalPushResult: PushResultFrame | undefined;
    for (const frame of message.frames) {
      if (frame.type === 'PUSH_RESULT_DETAILS') {
        rejectionDetailsByCommit.set(
          frame.clientCommitId,
          new Map(frame.entries.map((entry) => [entry.opIndex, entry.details])),
        );
      } else if (
        frame.type === 'PUSH_RESULT' &&
        commitsById.has(frame.clientCommitId) &&
        isFinalPushResult(frame)
      ) {
        lastFinalPushResult = frame;
      }
    }

    const header = message.frames[0];
    if (header?.type !== 'RESP_HEADER') {
      throw invalidRequest('missing RESP_HEADER');
    }
    if (header.requiredSchemaVersion !== undefined) {
      // §1.6 schema floor: nothing else was processed — stop syncing and
      // surface the upgrade requirement. A live-round floor always stops:
      // the generated schema does not match what the server serves (behind,
      // or ahead of a lagging server), and no local reset changes the
      // version this client sends. The §7.4.2 trigger-2 convergence runs
      // when the APP updates (recreating the client with a new generated
      // schema), which fires the boot-time §7.4.1 marker check instead.
      const schemaFloor: SchemaFloor = definedObject({
        requiredSchemaVersion: header.requiredSchemaVersion,
        latestSchemaVersion: header.latestSchemaVersion,
      });
      this.#setSchemaFloor(schemaFloor);
      return {
        ...summary,
        bootstrapping: [],
        schemaFloor,
      };
    }
    const currentLogEpoch = getMeta(this.#db, LOG_EPOCH_META_KEY);
    if (header.resetRequired) {
      if (mode !== 'pull' || message.frames.length !== 1) {
        throw invalidHostResponse(
          'a log-epoch reset response carries frames after RESP_HEADER',
        );
      }
      return {
        ...summary,
        resets: this.#runLogEpochReset(header.logEpoch),
        bootstrapping: [],
      };
    }
    // §2.1 adoption: the epoch is stored before any section applies.
    if (currentLogEpoch === undefined) {
      setMeta(this.#db, LOG_EPOCH_META_KEY, header.logEpoch);
    } else if (currentLogEpoch !== header.logEpoch) {
      throw invalidHostResponse(
        'the server changed logEpoch without requiring a reset',
      );
    }

    let section: OpenSection | undefined;
    let errorFrame: ClientSyncError | undefined;
    let liveStart: LiveStartFrame | undefined;
    let liveEnded = false;
    let deltaCursor = -1;
    let deltaDropped = false;
    // §4.5 client application: the units whose persisted echo a live-section
    // change must match, fixed at LIVE_START after every SUB_END persisted.
    let receivers: UnitRecord[] = [];

    // §5.4/§5.5: queue every segment download of this response, so a paged
    // bootstrap overlaps its page fetches instead of paying one blocking round
    // trip per page. Eight downloads run at once: a cold load brings dozens of
    // rows segments, and eight halve the waves of four that took 3.3 s for
    // eight small segments. The client holds that many bodies, the one being
    // applied and the rest ahead. An image starts only while the client holds
    // fewer than two image bodies, so it holds at most two (§5.3 client
    // memory); rows bodies do not count against that, and later descriptors
    // wait in order. The loop tops the window up when it reaches a
    // descriptor and takes its body out of the map. Eligibility mirrors the loop: a
    // descriptor outside an applied section or from an unconfigured
    // downloader is never queued, and a failure is only observed where the
    // loop awaits it. A promise left over because an earlier frame ended
    // apply is handled at creation, never unhandled.
    let reporting: SegmentRefFrame | undefined;
    const queued: [SegmentRefFrame, UnitScopes][] = [];
    const prefetched = new Map<
      SegmentRefFrame,
      Promise<{ bytes: Uint8Array; downloadMs: number }>
    >();
    const prefetch = () => {
      for (let next; (next = queued[0]); queued.shift()) {
        const held = new Set(prefetched.keys());
        if (reporting !== undefined) held.add(reporting);
        if (
          held.size >= 8 ||
          (next[0].mediaType === 'sqlite' &&
            [...held].filter((frame) => frame.mediaType === 'sqlite').length >
              1)
        )
          return;
        const [frame, scopes] = next;
        const pending = this.#downloadSegment(
          frame,
          scopes,
          (bytes) => {
            // Only the descriptor the loop is applying reports bytes; a
            // sibling still in flight would overwrite its progress.
            if (reporting === frame)
              this.#progress.update({ bytesReceived: bytes });
          },
          signal,
        );
        pending.catch(() => {});
        prefetched.set(frame, pending);
      }
    };
    if (mode === 'pull') {
      let open: UnitRecord | undefined;
      for (const frame of message.frames) {
        if (frame.type === 'SUB_START') {
          const unit = getUnit(this.#db, frame.id);
          open = unit?.status === 'active' ? unit : undefined;
        } else if (frame.type === 'SUB_END' || frame.type === 'LIVE_START') {
          open = undefined;
        } else if (frame.type === 'ERROR') {
          break; // the round fails at this frame: later refs are not fetched
        } else if (
          frame.type === 'SEGMENT_REF' &&
          open !== undefined &&
          this.#config.segments !== undefined &&
          open.applied?.[frame.segmentId] !== frame.rowCount
        ) {
          queued.push([frame, open.scopes]);
        }
      }
      prefetch();
    }

    // §1.4 rule 4: the frames of unit sections run in coalesced apply
    // transactions of at most 1,024 rows, each frame or block in its own
    // savepoint with its own revision, published after the COMMIT; the host
    // yields to local reads after each COMMIT. Every other frame runs outside
    // one, and downloads, decryption, images and COMMIT frames are awaited
    // outside any transaction.
    const steps = function* (
      this: SyncClient,
    ): Generator<ApplyStep, void, unknown> {
      for (let index = 1; index < message.frames.length; index += 1) {
        const frame = message.frames[index];
        if (frame === undefined) break;
        if (!/^(SUB|SEGMENT|UNIT)_/.test(frame.type)) yield -1;
        switch (frame.type) {
          case 'RESP_HEADER':
            break;
          case 'LEASE':
            // §7.3.5: persist the opaque lease and clear any prior lease
            // error — a fresh lease means the outage/revocation is over.
            this.#setLeaseState({
              leaseId: frame.leaseId,
              expiresAtMs: frame.expiresAtMs,
            });
            break;
          case 'PUSH_RESULT': {
            const results: PushResultFrame[] = [frame];
            if (frame.status !== 'rejected') {
              while (index + 1 < message.frames.length) {
                const next = message.frames[index + 1];
                if (next?.type !== 'PUSH_RESULT' || next.status === 'rejected')
                  break;
                results.push(next);
                index += 1;
              }
            }
            const previousNeedsPull = this.#needsPull;
            const conflictCount = this.#conflicts.length;
            const rejectionCount = this.#rejections.length;
            let outboxCount = countOutbox(this.#db);
            this.#applyBatch(
              (batch) => {
                let drained = false;
                for (const result of results) {
                  if (
                    this.#handlePushResult(
                      result,
                      commitsById,
                      summary,
                      batch,
                      rejectionDetailsByCommit.get(result.clientCommitId),
                    )
                  ) {
                    outboxCount -= 1;
                    drained = true;
                  }
                }
                if (
                  drained &&
                  results.some((result) => result === lastFinalPushResult)
                ) {
                  pruneCommitOutcomes(
                    this.#db,
                    this.#outcomeRetentionMaxEntries,
                  );
                }
              },
              () => this.#statusSnapshot(outboxCount),
              (cause) => {
                this.#needsPull = previousNeedsPull;
                this.#conflicts.length = conflictCount;
                this.#rejections.length = rejectionCount;
                const error = new ClientSyncError(
                  'client.outcome_persistence_failed',
                  'outcome persistence failed',
                );
                error.cause = cause;
                throw error;
              },
            );
            for (const conflict of this.#conflicts.slice(conflictCount)) {
              this.#config.onConflict?.(conflict);
            }
            break;
          }
          case 'PUSH_RESULT_DETAILS':
            // Pre-indexed above so companion ordering remains wire-additive.
            break;
          case 'SUB_START': {
            // §4.4: a section of a unit the app released while the round was
            // in flight is skipped; it never re-creates the unit. A delta
            // carries no unit section (§8.2).
            const unit =
              mode === 'pull' ? getUnit(this.#db, frame.id) : undefined;
            section =
              unit?.status === 'active'
                ? {
                    start: frame,
                    unit,
                    seeded: new Set(
                      unit.bootstrapState === undefined ? [] : unit.seeded,
                    ),
                    skip: false,
                  }
                : undefined;
            // §7.7: a section boundary ends the previous payload; the same
            // snapshot takes the section's extent (§4.4).
            const extent = message.frames[index + 1];
            const stated =
              section !== undefined && extent?.type === 'UNIT_EXTENT';
            this.#progress.update({
              ...NO_PAYLOAD,
              phase: 'import',
              unitId: section?.unit.id,
              unitRowsTotal: stated ? extent.rowsTotal : undefined,
              unitRowsProcessed: stated ? extent.rowsDone : undefined,
            });
            break;
          }
          case 'SEGMENT_INLINE':
          case 'SEGMENT_REF': {
            if (section === undefined || section.skip) break;
            const unitId = section.unit.id;
            const image =
              frame.type === 'SEGMENT_REF' && frame.mediaType === 'sqlite'
                ? frame
                : undefined;
            // §4.2, §5.3: an image needs accept bit 2 and carries no cursors.
            if (
              image !== undefined &&
              ((this.#acceptMask() & ACCEPT_SQLITE) === 0 ||
                image.rowCursor !== undefined ||
                image.nextRowCursor !== undefined)
            )
              throw invalidRequest(
                'unadvertised or paged sqlite segment (§4.2, §5.3)',
              );
            let bytes: Uint8Array;
            let downloadMs: number;
            let appliedRows: number | undefined;
            if (frame.type === 'SEGMENT_REF') {
              // §5.6: rows an earlier attempt at this position applied. A
              // partly applied image already ran its table's first-page clear.
              appliedRows = section.unit.applied?.[frame.segmentId];
              if (appliedRows !== undefined) section.seeded.add(frame.table);
              const imported = appliedRows === frame.rowCount;
              this.#progress.update({
                ...NO_PAYLOAD,
                phase: imported ? 'import' : 'download',
                unitId,
                table: frame.table,
                segmentId: frame.segmentId,
                bytesTotal: imported ? undefined : frame.byteLength,
                rowsTotal: frame.rowCount,
              });
              if (imported) {
                // §7.7: an earlier attempt imported this payload.
                this.#progress.update({ rowsProcessed: frame.rowCount });
                break;
              }
              reporting = frame;
              prefetch();
              const pending = prefetched.get(frame);
              prefetched.delete(frame);
              const { scopes } = section.unit;
              try {
                ({ bytes, downloadMs } = (yield () =>
                  pending ??
                  this.#downloadSegment(
                    frame,
                    scopes,
                    (bytesReceived) => this.#progress.update({ bytesReceived }),
                    signal,
                  )) as { bytes: Uint8Array; downloadMs: number });
              } catch (error) {
                // §5.5: access changed since the response. The unit stays
                // catching up with its cursor unpersisted, and the next
                // round's SUB_START settles it (revoked or a new bootstrap).
                // A host downloader may throw any error carrying the code.
                if (thrownCode(error) !== 'sync.forbidden') throw error;
                section.skip = true;
                break;
              }
              this.#progress.update({ phase: 'import', downloadMs });
            } else {
              bytes = frame.payload;
            }
            const segment =
              image === undefined ? decodeRowsSegment(bytes) : undefined;
            if (frame.type === 'SEGMENT_INLINE' && segment !== undefined)
              this.#progress.update({
                ...NO_PAYLOAD,
                phase: 'import',
                unitId,
                table: segment.table,
                bytesReceived: bytes.byteLength,
                bytesTotal: bytes.byteLength,
                rowsTotal: segment.blocks.reduce(
                  (n, block) => n + block.length,
                  0,
                ),
              });
            yield* this.#applySegmentOrFail(
              section,
              summary,
              image?.table ?? segment!.table,
              (table, clearFirst, effective, owners) => {
                const options = this.#segmentApplyOptions(
                  table,
                  clearFirst,
                  effective,
                  owners,
                  image !== undefined
                    ? image.rowCount > 0
                    : segment!.blocks.some((block) => block.length > 0),
                  resetEpoch,
                );
                return image !== undefined
                  ? () =>
                      applySqliteSegment(
                        this.#db,
                        this.#schema,
                        table,
                        bytes,
                        image,
                        {
                          ...options,
                          appliedRows,
                          onChunk: (rows) =>
                            recordAppliedRows(
                              this.#db,
                              unitId,
                              image.segmentId,
                              rows,
                            ),
                        },
                      )
                  : applyRowsSegment(
                      this.#db,
                      this.#schema,
                      table,
                      segment!,
                      options,
                      this.#encryption,
                    );
              },
            );
            if (frame.type === 'SEGMENT_REF' && !section.skip)
              recordAppliedRows(
                this.#db,
                unitId,
                frame.segmentId,
                frame.rowCount,
              );
            break;
          }
          case 'SUB_END': {
            // Reset fence: a rebootstrap that landed mid-round already rewound
            // this unit; the captured SUB_END predates the rewind and stays
            // unpersisted so the next round runs the fresh bootstrap.
            if (
              section !== undefined &&
              !section.skip &&
              this.#localResetEpoch === resetEpoch
            ) {
              this.#finishSection(section, frame, summary);
              // §7.7: a completed bootstrap ends at what it imported.
              const processed = this.#progress.snapshot()?.unitRowsProcessed;
              if (frame.bootstrapState === undefined && processed !== undefined)
                this.#progress.update({ unitRowsTotal: processed });
            }
            section = undefined;
            // The counters stay: `complete` and `failed` report them.
            this.#progress.update({
              unitId: undefined,
              table: undefined,
              segmentId: undefined,
            });
            break;
          }
          case 'LIVE_START': {
            liveStart = frame;
            const cursor = replicaCursor(this.#db);
            if (mode === 'delta') {
              const end = message.frames.find(
                (candidate) => candidate.type === 'LIVE_END',
              );
              // §8.2: a delta while no unit is live is a drop; one at or
              // below the replica cursor is a duplicate and no drop.
              if (frame.status !== 'active' || cursor < 0) {
                deltaDropped = true;
                liveStart = undefined;
              } else if (end?.type === 'LIVE_END' && end.throughSeq <= cursor)
                liveStart = undefined;
            }
            receivers =
              liveStart?.status === 'active'
                ? loadUnits(this.#db).filter(
                    (unit) =>
                      owning(unit) &&
                      (mode === 'pull' || unit.cursor === undefined),
                  )
                : [];
            break;
          }
          case 'COMMIT': {
            if (liveStart?.status !== 'active') break;
            const changes = frame.changes.filter((change) => {
              const table = this.#schema.tables.get(
                frame.tables[change.tableIndex] ?? '',
              );
              // An unknown table fails loud in the apply below.
              return (
                table === undefined ||
                receivers.some((unit) => {
                  const scopes = covers(table, unit.scopes)
                    ? pairScopes(unit.scopes, table.name, unit.echo)
                    : undefined;
                  return (
                    scopes !== undefined &&
                    Object.entries(scopes).every(([variable, values]) =>
                      values.includes(change.scopes[variable] ?? '\0'),
                    )
                  );
                })
              );
            });
            if (changes.length > 0)
              yield () =>
                this.#applyCommit({ ...frame, changes }, summary, mode);
            break;
          }
          case 'LIVE_END': {
            if (mode === 'delta') {
              if (liveStart !== undefined) {
                setMeta(this.#db, REPLICA_CURSOR_KEY, String(frame.throughSeq));
                deltaCursor = frame.throughSeq;
              }
              break;
            }
            if (liveStart === undefined || this.#localResetEpoch !== resetEpoch)
              break;
            liveEnded = true;
            const status = liveStart.status;
            const reasonCode = liveStart.reasonCode;
            const before = replicaCursor(this.#db);
            this.#applyBatch((batch) => {
              let cursor = status === 'unregistered' ? before : -1;
              const joined = Math.max(before, frame.throughSeq);
              for (const unit of loadUnits(this.#db)) {
                if (unit.status !== 'active' || bootstrapping(unit)) continue;
                if (status === 'reset') {
                  // §4.6 replica reset: every live unit bootstraps again;
                  // post-bootstrap units keep their cursors.
                  if (unit.cursor !== undefined) continue;
                  saveUnit(this.#db, {
                    ...unit,
                    reasonCode,
                    cursor: -1,
                    seeded: [],
                  });
                  summary.resets.push(unit.id);
                  this.#unitWindow(unit);
                } else if (status === 'active') {
                  // §4.5 join rule J.
                  const next = Math.max(
                    unit.cursor ?? joined,
                    frame.throughSeq,
                  );
                  if (next >= joined) cursor = joined;
                  if (unit.cursor !== undefined) {
                    saveUnit(this.#db, {
                      ...unit,
                      cursor: next >= joined ? undefined : next,
                    });
                    this.#unitWindow(unit);
                  }
                }
              }
              setMeta(this.#db, REPLICA_CURSOR_KEY, String(cursor));
              setMeta(this.#db, ECHO_DIGEST_KEY, bytesToHex(frame.echoDigest));
              if (status === 'unregistered')
                this.#db.exec(`DELETE FROM ${META_TABLE} WHERE key=?`, [
                  REGISTERED_DIGEST_KEY,
                ]);
              else setMeta(this.#db, REGISTERED_DIGEST_KEY, sentDigest!);
            });
            break;
          }
          case 'ERROR': {
            // §1.4 rule 5 / §1.6: the request failed; the open
            // subscription's SUB_END values are never persisted.
            let details: Readonly<Record<string, unknown>> | undefined;
            if (frame.details !== undefined) {
              try {
                const parsed: unknown = JSON.parse(frame.details);
                if (
                  typeof parsed === 'object' &&
                  parsed !== null &&
                  !Array.isArray(parsed)
                ) {
                  details = parsed as Readonly<Record<string, unknown>>;
                }
              } catch {
                // A malformed details member adds no evidence.
              }
            }
            errorFrame = new ClientSyncError(
              frame.code,
              frame.message,
              frame.retryable,
              details,
              frame.recommendedAction,
            );
            section = undefined;
            break;
          }
          case 'UNKNOWN':
            break; // §1.2 rule 2: skipped, never interpreted
        }
        if (errorFrame !== undefined) break;
      }
    }.call(this);
    this.#beginDiagnosticsDeferral();
    try {
      for (let step = steps.next(); !step.done;) {
        const work = step.value;
        if (typeof work === 'function') {
          try {
            step = steps.next(await work());
          } catch (error) {
            step = steps.throw(error);
          }
        } else if (work < 0) step = steps.next();
        else {
          const held: (() => void)[] = (this.#held = []);
          const rejections = this.#rejections.length;
          let failure: { error: unknown } | undefined;
          try {
            failure = this.#observedTransaction(() => {
              try {
                for (let rows = work; ;) {
                  step = steps.next();
                  const next = step.value;
                  if (
                    typeof next !== 'number' ||
                    next < 0 ||
                    (rows > 0 && rows + next > 1024)
                  )
                    return undefined;
                  rows += next;
                }
              } catch (error) {
                // §1.4 rule 5: the frames before the failing one commit.
                return { error };
              }
            });
          } catch (error) {
            this.#rejections.length = rejections;
            throw error;
          } finally {
            this.#held = undefined;
          }
          for (const publish of held) publish();
          if (failure) throw failure.error;
          await yieldToHost();
        }
      }
    } finally {
      this.#endDiagnosticsDeferral();
    }

    if (errorFrame !== undefined) throw errorFrame;

    if (mode === 'delta') {
      if (deltaCursor >= 0) this.#sendAck(deltaCursor);
      // §8.2: an unapplied delta is a drop; a pull repairs it.
      if (deltaDropped) {
        this.#emitSyncNeeded('catchup-required');
      }
    } else {
      // §8.2: after a pull round, ack the replica cursor while it is `>= 0`.
      const cursor = replicaCursor(this.#db);
      if (this.#socket !== undefined && cursor >= 0) this.#sendAck(cursor);
    }

    const catchingUp = loadUnits(this.#db)
      .filter((unit) => unit.status === 'active' && unit.cursor !== undefined)
      .map((unit) => unit.id);
    // §7.1: a response without LIVE_END, one answered `unregistered` or
    // `reset`, or a unit still catching up leaves sync-needed raised; after
    // `unregistered` the next round starts at once.
    if (
      mode === 'pull' &&
      (!liveEnded || liveStart?.status !== 'active' || catchingUp.length > 0)
    ) {
      this.#setSyncNeeded(true);
      if (liveStart?.status === 'unregistered')
        this.#emitSyncIntent({ kind: 'interactive' });
    }
    // §7.4.5: the reset is over once the first post-reset pull round leaves
    // no unit catching up: the tables are rebuilt and current. The epoch
    // check keeps a round that predates a mid-flight rebootstrap from
    // declaring that reset finished before its bootstrap ran.
    if (
      this.#upgrading &&
      mode === 'pull' &&
      catchingUp.length === 0 &&
      this.#localResetEpoch === resetEpoch
    ) {
      this.#setUpgrading(false);
    }
    // RFC 0005 D7: coverage completion, lease end, scope revocation and TTL are
    // evaluated once per round, after the apply.
    this.#previousVersionLifetimeCheck();
    return { ...summary, bootstrapping: catchingUp };
  }

  #handlePushResult(
    frame: PushResultFrame,
    commitsById: ReadonlyMap<string, OutboxCommit>,
    summary: MutableSummary,
    batch: ChangeAccumulator,
    rejectionDetails: ReadonlyMap<number, RejectionDetails> | undefined,
  ): boolean {
    const commit = commitsById.get(frame.clientCommitId);
    if (commit === undefined) return false;
    // `commitsById` is the round's send-time snapshot. The commit can leave
    // the outbox before this frame is handled — a local purge doomed it while
    // the round was in flight, or an earlier duplicate frame in this response
    // already drained it. Its recorded outcome stands, and skipping keeps the
    // cached outbox count exact (a drain may only be counted once).
    if (!this.#outboxCommitExists(frame.clientCommitId)) return false;
    const rebase = () =>
      this.#db.transaction(() => {
        this.#rollbackFailedCommit(commit, batch);
        // §7.2: rebasing reaches rows the same-row replay inside
        // `#rollbackFailedCommit` cannot: peers of a secondary UNIQUE index
        // (table-wide scope), later commits over legacy before-images, and
        // acknowledged intent on the commit's rows.
        this.#replayOutbox(
          commit.operations.flatMap((operation) => {
            const table = this.#schema.tables.get(operation.table);
            return table === undefined
              ? []
              : [
                  JSON.stringify(
                    hasUniqueIndex(table)
                      ? [operation.table]
                      : [operation.table, operation.rowId],
                  ),
                ];
          }),
        );
      });
    if (frame.status === 'applied' || frame.status === 'cached') {
      // §6.3: applied and cached both drain the outbox — cached means
      // "already applied, you may have missed the ack".
      if (frame.commitSeq === undefined)
        throw invalidHostResponse('ACK lacks a commit sequence');
      const delivered = retainFailedRows(this.#db, commit, frame.commitSeq);
      this.#setSyncNeeded(true);
      recordCommitOutcome(this.#db, {
        clientCommitId: frame.clientCommitId,
        status: frame.status,
        recordedAtMs: this.#now(),
        results: frame.results.map((result) => ({
          status: 'applied' as const,
          opIndex: result.opIndex,
        })),
      });
      // §7.1: a delivery at or after the commit's sequence already holds
      // its effect, so its layer leaves those rows like a rejected one. An
      // ACK with nothing delivered reconciles nothing and stays zero-work.
      if (delivered) rebase();
      else deleteOutboxCommit(this.#db, frame.clientCommitId);
      batch.status();
      batch.outcomes();
      summary.applied.push(frame.clientCommitId);
      return true;
    }
    // rejected
    if (!isFinalPushResult(frame)) {
      // §6.3: a serving failure, not the commit's outcome — keep the
      // commit queued and retry the identical push later.
      summary.retryable.push(frame.clientCommitId);
      return false;
    }
    const outcomeResults: CommitOperationOutcome[] = [];
    for (const result of frame.results) {
      const operation = commit.operations[result.opIndex];
      if (result.status === 'conflict') {
        const columns =
          this.#schema.tables.get(operation?.table ?? '')?.columns ?? [];
        const values =
          columns.length === 0 || result.serverRow.length === 0
            ? []
            : decodeRow(columns, result.serverRow);
        const conflict: ConflictRecord = definedObject({
          clientCommitId: frame.clientCommitId,
          opIndex: result.opIndex,
          table: operation?.table ?? '',
          rowId: operation?.rowId ?? '',
          code: result.code,
          message: result.message,
          serverVersion: result.serverVersion,
          serverRow: Object.fromEntries(
            values.map((value, index) => [columns[index]!.name, value]),
          ),
          // §6.3: the presence-layout bitmap names the present columns whose
          // `column_version` exceeded `baseVersion`; a custom merge
          // recomputes exactly these (§6.5).
          conflictColumns: columns
            .filter(
              (_, index) =>
                ((result.conflictColumns[index >> 3] ?? 0) >> (index & 7)) & 1,
            )
            .map((column) => column.name),
          operation: operation,
        });
        this.#conflicts.push(conflict);
        outcomeResults.push({ status: 'conflict', conflict });
        batch.conflicts();
        summary.conflicts.push(conflict);
      } else if (result.status === 'error') {
        const details = rejectionDetails?.get(result.opIndex);
        const rejection: RejectionRecord = definedObject({
          clientCommitId: frame.clientCommitId,
          opIndex: result.opIndex,
          code: result.code,
          message: result.message,
          retryable: result.retryable,
          details: details,
          operation: operation,
        });
        this.#rejections.push(rejection);
        outcomeResults.push({ status: 'error', rejection });
        batch.rejections();
      } else {
        outcomeResults.push({ status: 'applied', opIndex: result.opIndex });
      }
    }
    recordCommitOutcome(this.#db, {
      clientCommitId: frame.clientCommitId,
      status: outcomeResults.some((result) => result.status === 'conflict')
        ? 'conflict'
        : 'rejected',
      recordedAtMs: this.#now(),
      results: outcomeResults,
      operations: commit.operations,
    });
    batch.outcomes();
    // §7.2: remove the rejected optimistic layer. Before-images restore
    // validator-rejected updates even when the server emitted no new COMMIT;
    // later pending overlays are then replayed with rebased before-images.
    if (this.#retainFailedCommits) retainFailedRows(this.#db, commit);
    rebase();
    batch.status();
    summary.rejected.push(frame.clientCommitId);
    return true;
  }

  #outboxCommitExists(clientCommitId: string): boolean {
    return (
      this.#db.query(
        `SELECT 1 FROM ${OUTBOX_TABLE} WHERE client_commit_id=? LIMIT 1`,
        [clientCommitId],
      ).length > 0
    );
  }

  async #applyCommit(
    frame: CommitFrame,
    summary: MutableSummary,
    source: 'delta' | 'pull',
  ): Promise<void> {
    await applyCommitFrame(
      this.#db,
      this.#schema,
      frame,
      this.#encryption,
      (fn) =>
        this.#applyBatch((batch) => {
          // Record before + after scope keys while the transaction is open.
          for (const change of frame.changes) {
            const tableName = frame.tables[change.tableIndex];
            if (tableName === undefined) continue;
            const table = this.#schema.tables.get(tableName);
            if (table === undefined) continue;
            let precise = this.#recordStoredRowScopes(
              batch,
              table,
              change.rowId,
            );
            for (const variable of Object.keys(change.scopes)) {
              if (table.scopePrefixByVariable.has(variable)) precise = true;
            }
            batch.changeScopes(table, change.scopes);
            if (!precise) batch.table(tableName);
          }
          const result = fn();
          this.#replayOutbox(result, false);
          for (const table of new Set(
            frame.changes.map((change) => frame.tables[change.tableIndex]),
          )) {
            if (table !== undefined)
              batch.appliedCommit({
                table,
                commitSeq: frame.commitSeq,
                source,
              });
          }
          return result;
        }),
    );
    summary.commitsApplied += 1;
  }

  /** Add the currently materialized row's scope keys; returns whether known. */
  #recordStoredRowScopes(
    batch: ChangeAccumulator,
    table: CompiledClientTable,
    rowId: string,
  ): boolean {
    const mappings = [...table.scopeColumnByVariable].filter(([variable]) =>
      table.scopePrefixByVariable.has(variable),
    );
    if (mappings.length === 0) return false;
    const row = this.#rowById(
      table,
      rowId,
      mappings.map(([, column]) => quoteIdent(column)).join(),
    );
    if (row === undefined) return false;
    let recorded = false;
    for (const [variable, column] of mappings) {
      const value = row[column];
      const prefix = table.scopePrefixByVariable.get(variable);
      if (value != null && prefix !== undefined) {
        batch.scope(table.name, `${prefix}:${String(value)}`);
        recorded = true;
      }
    }
    return recorded;
  }

  /** Whether a fresh-bootstrap clear would remove at least one local row. */
  #scopedRowsExist(
    table: CompiledClientTable,
    effective: ScopeMap,
    owners: readonly ScopeMap[],
  ): boolean {
    const scope = localScopePredicate(table, effective, owners);
    return (
      scope !== undefined &&
      this.#db.query(
        `SELECT 1 FROM ${quoteIdent(table.name)} WHERE ${scope.sql} LIMIT 1`,
        scope.params,
      ).length > 0
    );
  }

  /** Shared transaction, reset fence and progress for both segment formats. */
  #segmentApplyOptions(
    table: CompiledClientTable,
    clearFirst: boolean,
    effective: ScopeMap,
    owners: () => readonly ScopeMap[],
    hasRows: boolean,
    resetEpoch: number,
  ): Parameters<typeof applySqliteSegment>[5] {
    // [ms, file ms, file calls] summed over the payload's transactions.
    const write = [0, 0, 0];
    const commit = [0, 0, 0];
    return {
      chunkRows: this.#chunkRows,
      clearFirst,
      effective,
      owners,
      isCurrent: () => this.#localResetEpoch === resetEpoch,
      onProgress: (rowsProcessed) => {
        this.#progress.update({ rowsProcessed });
        this.#roundProgressed?.();
      },
      transaction: (fn) => {
        const io = this.#db.fileIo;
        const at = () => [performance.now(), io?.ms ?? 0, io?.calls ?? 0];
        const started = at();
        let written = started;
        const result = this.#applyBatch((batch) => {
          if (
            hasRows ||
            (clearFirst && this.#scopedRowsExist(table, effective, owners()))
          )
            batch.table(table.name);
          const result = fn();
          this.#replayOutbox(result, false);
          written = at();
          return result;
        });
        // §7.7: a payload reports its import cost and its file share.
        const ended = at();
        for (let i = 0; i < 3; i++) {
          write[i]! += written[i]! - started[i]!;
          commit[i]! += ended[i]! - written[i]!;
        }
        this.#progress.update({
          importWriteMs: Math.round(write[0]!),
          importCommitMs: Math.round(commit[0]!),
          ...(io && {
            importFile: {
              writeMs: Math.round(write[1]!),
              writeCalls: write[2]!,
              commitMs: Math.round(commit[1]!),
              commitCalls: commit[2]!,
            },
          }),
        });
        return result;
      },
    };
  }

  /**
   * Apply a segment (rows or sqlite image) of `tableName` within a unit
   * section: the first segment of the table in the bootstrap clears the
   * pair's scope first (§5.6). A fail-closed error (no local scope-column
   * mapping) marks the unit `failed` without failing the whole response.
   */
  *#applySegmentOrFail(
    section: OpenSection,
    summary: MutableSummary,
    tableName: string,
    apply: (
      table: CompiledClientTable,
      clearFirst: boolean,
      effective: ScopeMap,
      owners: () => readonly ScopeMap[],
    ) => Generator<ApplyStep, number, unknown> | (() => Promise<number>),
  ): Generator<ApplyStep, void, unknown> {
    const { unit } = section;
    const table = this.#table(tableName);
    const effective = covers(table, unit.scopes)
      ? pairScopes(unit.scopes, tableName, section.start.fenced)
      : undefined;
    if (effective === undefined)
      throw invalidRequest('segment has no active unit pair');
    // §3.3 owners matter only for rows the clear would reach, so a pair
    // with no matching local or retained row never reads the unit list.
    let owners: readonly ScopeMap[] | undefined;
    const clearFirst = !section.seeded.has(tableName);
    // §5.6: a first page outside the restriction is a whole bootstrap from a
    // server that predates RESTRICT; the restriction ends before the clear.
    if (clearFirst && unit.restrict?.tables.includes(tableName) === false)
      this.#db.exec(`UPDATE ${UNITS_TABLE} SET restriction=NULL WHERE id=?`, [
        unit.id,
      ]);
    try {
      const work = apply(
        table,
        clearFirst,
        effective,
        () =>
          (owners ??=
            retainsRows(this.#db, table) ||
            this.#scopedRowsExist(table, effective, [])
              ? unitOwners(loadUnits(this.#db), table, unit.id)
              : []),
      );
      summary.segmentRowsApplied +=
        typeof work === 'function' ? ((yield work) as number) : yield* work;
      section.seeded.add(tableName);
    } catch (error) {
      if (
        !(error instanceof ClientSyncError) ||
        error.code !== 'sync.scope_revoked'
      )
        throw error;
      section.skip = true;
      const current = getUnit(this.#db, unit.id);
      if (current === undefined) return;
      this.#applyBatch((batch) => {
        saveUnit(this.#db, {
          ...current,
          status: 'failed',
          reasonCode: 'sync.scope_revoked',
          restrict: undefined,
        });
        this.#unitWindow(unit);
      });
      summary.failed.push(unit.id);
    }
  }

  /** §5.4/§5.9.5: MUST NOT start a fetch at or past a URL's expiry. */
  #refuseExpired(expiresAtMs: number | undefined, message: string): void {
    if (expiresAtMs !== undefined && expiresAtMs <= this.#now())
      throw new ClientSyncError('sync.segment_expired', message, true);
  }

  async #downloadSegment(
    frame: SegmentRefFrame,
    scopes: UnitScopes,
    onProgress: (bytesReceived: number) => void,
    signal: AbortSignal | undefined,
  ): Promise<{ bytes: Uint8Array; downloadMs: number }> {
    const downloader = this.#config.segments;
    if (downloader === undefined) {
      throw invalidRequest(
        'received SEGMENT_REF but no segment downloader is configured',
      );
    }
    let bytes: Uint8Array;
    // §7.8: received segment bytes are progress of the round.
    const received = (bytesReceived: number) => {
      this.#roundProgressed?.();
      onProgress(bytesReceived);
    };
    // §7.7: from the request's start to its last body byte.
    const started = performance.now();
    if (frame.url !== undefined) {
      // §5.4: a url-carrying descriptor MUST be fetched from that URL —
      // no fall-through to the direct endpoint; any failure invalidates
      // the descriptor and re-pulling recovers (§1.4 rule 5 keeps the
      // cursor/resume token unpersisted).
      const fetchUrl = downloader.fetchUrl;
      if (
        fetchUrl === undefined ||
        (this.#acceptMask() & ACCEPT_SIGNED_URLS) === 0
      ) {
        throw invalidRequest('a signed segment URL requires accept bit 3');
      }
      this.#refuseExpired(
        frame.urlExpiresAtMs,
        `segment download grant expired; pull again (§5.4)`,
      );
      bytes = await fetchUrl(frame.url, received, signal, frame.byteLength);
    } else {
      bytes = await downloader({
        segmentId: frame.segmentId,
        table: frame.table,
        // §5.5: the owning unit's scope map, each value a one-element list.
        requestedScopesJson: canonicalScopeJson(
          Object.fromEntries(
            Object.entries(scopes).map(([variable, value]) => [
              variable,
              [value],
            ]),
          ),
        ),
        byteLength: frame.byteLength,
        onProgress: received,
        context: this.#transportContext,
        ...definedObject({ signal }),
      });
    }
    const downloadMs = Math.round(performance.now() - started);
    // §5.4: the descriptor's byteLength caps the body; §5.1: verify the
    // content address before applying. On either failure the segment is
    // discarded and the cursor/resume token stay unpersisted, so the next
    // pull re-delivers.
    if (bytes.byteLength > frame.byteLength) {
      throw invalidRequest('segment exceeds its byteLength', true);
    }
    onProgress(bytes.byteLength);
    if ((await computeBlobId(bytes)) !== frame.segmentId) {
      throw invalidRequest(
        'segment failed content-address verification (§5.1)',
        true,
      );
    }
    return { bytes, downloadMs };
  }

  /** Returns whether SUB_END state was persisted (section applied). */
  /**
   * Persist a unit section at its `SUB_END` (§4.4): the cursor, resume token,
   * seeded tables and echo of an active section; the reset of a `reset`
   * section (§4.6); the purge of every pair the response revokes (§3.3).
   */
  #finishSection(
    section: OpenSection,
    end: SubEndFrame,
    summary: MutableSummary,
  ): void {
    const { start } = section;
    // §4.4: SUB_END writes only into a unit that is still registered. An
    // unsubscribe during this round's awaits removed it.
    const unit = getUnit(this.#db, start.id);
    if (unit?.status !== 'active') return;
    this.#applyBatch((batch) => {
      this.#unitWindow(unit);
      if (start.status === 'reset') {
        // §4.6: discard cursor and resume token; the rows stay until the
        // bootstrap replaces them. Staleness, not a purge.
        saveUnit(this.#db, {
          ...unit,
          reasonCode: start.reasonCode,
          ...UNIT_RESTART,
        });
        summary.resets.push(unit.id);
        return;
      }
      const revoked = start.status === 'revoked';
      let units: UnitRecord[] | undefined;
      let failed = false;
      let rearmed = false;
      for (const table of this.#schema.tables.values()) {
        if (!covers(table, unit.scopes)) continue;
        const last =
          unit.echo === undefined
            ? undefined
            : pairScopes(unit.scopes, table.name, unit.echo);
        const next = revoked
          ? undefined
          : pairScopes(unit.scopes, table.name, start.fenced);
        // §3.3: a revoked fenced record that turns active again re-bootstraps.
        if (unit.echo !== undefined && last === undefined && next !== undefined)
          rearmed = true;
        // §3.3: purge a pair the response revokes, keyed on the echo the
        // client persisted while the pair was active.
        if (last !== undefined && next === undefined)
          failed ||= !this.#purgePair(
            batch,
            table,
            last,
            unitOwners((units ??= loadUnits(this.#db)), table, unit.id),
          );
      }
      if (revoked || failed) {
        saveUnit(this.#db, {
          ...unit,
          status: failed ? 'failed' : 'revoked',
          reasonCode: failed ? 'sync.scope_revoked' : start.reasonCode,
          echo: undefined,
          ...UNIT_RESTART,
        });
        if (revoked) summary.revoked.push(unit.id);
        if (failed) summary.failed.push(unit.id);
        batch.status();
        return;
      }
      // §3.3: the server accepted the unit, so a later refusal re-arms once.
      this.#windowArmed.delete(unit.id);
      const fresh = rearmed || start.bootstrap;
      saveUnit(this.#db, {
        ...unit,
        reasonCode: undefined,
        echo: start.fenced,
        // §7.4.3: a rearm and a completed bootstrap end the restriction.
        ...(rearmed
          ? UNIT_RESTART
          : start.bootstrap
            ? {
                cursor: end.nextCursor,
                bootstrapState: end.bootstrapState,
                seeded:
                  end.bootstrapState === undefined ? [] : [...section.seeded],
                ...(end.bootstrapState === undefined
                  ? { restrict: undefined }
                  : {}),
              }
            : {}),
      });
      if (!fresh || rearmed || end.bootstrapState !== undefined) return;
      // §7.1: a completed bootstrap covers acknowledged intent of its pairs
      // at or below its pin.
      for (const table of this.#schema.tables.values()) {
        const effective = covers(table, unit.scopes)
          ? pairScopes(unit.scopes, table.name, start.fenced)
          : undefined;
        if (effective === undefined) continue;
        const covered = this.#db
          .query(
            `SELECT id,intent,base FROM ${RETAINED_ROWS} WHERE tbl=? AND commit_seq<=?`,
            [table.name, end.nextCursor],
          )
          .filter((row) =>
            [row.intent, row.base].some(
              (json) =>
                json !== null &&
                matchesLocalScopes(table, effective, JSON.parse(String(json))),
            ),
          );
        if (covered.length === 0) continue;
        const scope = covered.map((row) =>
          JSON.stringify([table.name, String(row.id)]),
        );
        restoreFailedBases(this.#db, this.#schema, scope);
        for (const row of covered)
          dropRetainedThrough(
            this.#db,
            table.name,
            String(row.id),
            end.nextCursor,
          );
        batch.table(table.name);
        this.#replayOutbox(scope, false);
      }
    });
  }

  /**
   * §3.3: purge one revoked pair: delete the rows matching its last effective
   * scopes that no owner holds, drop every pending commit that provably
   * writes into them, and rebuild the overlay. Returns false when the table
   * has no local scope-column mapping (fail closed: nothing deleted).
   */
  #purgePair(
    batch: ChangeAccumulator,
    table: CompiledClientTable,
    lastEffective: ScopeMap,
    owners: readonly ScopeMap[],
  ): boolean {
    try {
      const scope = [
        JSON.stringify([table.name]),
        ...this.#dropRetainedRows(
          batch,
          (name, values) =>
            name === table.name &&
            ownsLocalRow(table, lastEffective, owners, values),
        ),
      ];
      deleteScopedRows(this.#db, table, lastEffective, owners);
      batch.scopeMap(table, lastEffective);
      // §3.3: a whole pending commit leaves when one of its upserts
      // provably lands in the revoked scopes and no other owner covers it.
      const doomed = listOutbox(this.#db).filter((commit) =>
        commit.operations.some(
          (op) =>
            op.table === table.name &&
            op.values !== undefined &&
            ownsLocalRow(table, lastEffective, owners, op.values),
        ),
      );
      for (const { clientCommitId, operations } of doomed) {
        deleteOutboxCommit(this.#db, clientCommitId);
        this.#journalDrop(
          batch,
          clientCommitId,
          operations.map((operation, opIndex) => ({
            clientCommitId,
            opIndex,
            code: 'sync.scope_revoked',
            message: 'scope revocation dropped the commit',
            retryable: false,
            operation,
          })),
          operations,
        );
      }
      this.#replayOutbox(scope);
      this.#deleteUnreferencedBlobs();
      return true;
    } catch (error) {
      if (
        error instanceof ClientSyncError &&
        error.code === 'sync.scope_revoked'
      )
        return false;
      throw error;
    }
  }

  // -- optimistic state ----------------------------------------------------------

  #captureBeforeImage(
    operation: OutboxOperation,
    opIndex: number,
  ): OutboxBeforeImage {
    const table = this.#schema.tables.get(operation.table);
    if (table === undefined) return { opIndex, existed: false };
    const columns = [
      ...table.columns.map((column) => quoteIdent(column.name)),
      quoteIdent(SYNC_VERSION_COLUMN),
    ];
    const row = this.#rowById(table, operation.rowId, columns.join());
    if (row === undefined) return { opIndex, existed: false };
    const values: Record<string, ReturnType<typeof rowValueToJson>> = {};
    for (const column of table.columns) {
      values[column.name] = rowValueToJson(
        fromSqlValue(column, row[column.name] ?? null),
      );
    }
    const syncVersion = row[SYNC_VERSION_COLUMN];
    if (typeof syncVersion !== 'number') {
      throw localStateCorrupt(
        `local row ${operation.table}/${operation.rowId} has no sync version`,
      );
    }
    return { opIndex, existed: true, syncVersion, values };
  }

  /** `onlyKeys` holds overlay row keys (`JSON [table,rowId]`). */
  #captureBeforeImages(
    operations: readonly OutboxOperation[],
    onlyKeys?: ReadonlySet<string>,
  ): OutboxBeforeImage[] {
    return operations.flatMap((operation, opIndex) =>
      onlyKeys && !onlyKeys.has(rowKey(operation))
        ? []
        : [this.#captureBeforeImage(operation, opIndex)],
    );
  }

  #restoreBeforeImage(
    operation: OutboxOperation,
    image: OutboxBeforeImage,
    batch: ChangeAccumulator,
  ): void {
    const table = this.#schema.tables.get(operation.table);
    if (table === undefined) return;
    batch.table(table.name);
    if (!image.existed) {
      deleteLocalRow(this.#db, table, operation.rowId);
      return;
    }
    if (image.values === undefined || image.syncVersion === undefined) {
      throw localStateCorrupt(
        `rollback image for ${operation.table}/${operation.rowId} is incomplete`,
      );
    }
    const values = table.columns.map((column) =>
      jsonToRowValue(image.values?.[column.name] ?? null),
    );
    upsertLocalRow(this.#db, table, values, image.syncVersion);
  }

  /**
   * §7.2 rollback; §7.2.3 passes the replacement's operations and `append`,
   * which records the replacement where the commit stood, before later
   * commits re-derive.
   */
  #rollbackFailedCommit(
    commit: OutboxCommit,
    batch: ChangeAccumulator,
    classifiedFailures?: ReadonlySet<string>,
    replacement: readonly OutboxOperation[] = [],
    append?: () => void,
  ): void {
    const imageByIndex = listOutboxBeforeImages(
      this.#db,
      commit.clientCommitId,
    );
    const complete = commit.operations.every((_, index) =>
      imageByIndex.has(index),
    );
    const affectedKeys = new Set(
      [...commit.operations, ...replacement].map(rowKey),
    );
    const later = listOutbox(this.#db, [...affectedKeys]).filter(
      (pending) => pending.seq > commit.seq,
    );
    if (complete) {
      // The first operation on a row holds its pre-commit image; a row only
      // the replacement writes takes the image of the first later commit on it.
      const unrestored = new Set(affectedKeys);
      for (const pending of [commit, ...later]) {
        if (!unrestored.size) break;
        const images =
          pending === commit
            ? imageByIndex
            : listOutboxBeforeImages(this.#db, pending.clientCommitId);
        pending.operations.forEach((operation, index) => {
          const image = images.get(index);
          if (unrestored.delete(rowKey(operation)) && image)
            this.#restoreBeforeImage(operation, image, batch);
        });
      }
    } else {
      // Pending commits written by older clients have no before-images.
      // Preserve the old fail-closed behavior rather than guessing a base.
      for (const operation of commit.operations) {
        if (operation.op !== 'upsert') continue;
        const table = this.#schema.tables.get(operation.table);
        if (
          table !== undefined &&
          this.#rowById(
            table,
            operation.rowId,
            `${quoteIdent(SYNC_VERSION_COLUMN)} AS v`,
          )?.v === OPTIMISTIC_VERSION
        ) {
          batch.table(table.name);
          deleteLocalRow(this.#db, table, operation.rowId);
        }
      }
    }
    deleteOutboxCommit(this.#db, commit.clientCommitId);
    append?.();

    if (!complete) return;
    for (const pending of later) {
      const affectedOperations = pending.operations.filter((operation) =>
        affectedKeys.has(rowKey(operation)),
      );
      if (affectedOperations.length === 0) continue;
      replaceOutboxBeforeImages(
        this.#db,
        pending,
        this.#captureBeforeImages(pending.operations, affectedKeys),
      );
      // §7.4.4: a later commit the recovery already classified refused never
      // replays. Its before-image is still rebased above, so dropping it later
      // restores the same base this rollback just restored.
      if (classifiedFailures?.has(pending.clientCommitId)) continue;
      this.#applyOperationsLocally(affectedOperations, batch);
    }
  }

  #applyOperationsLocally(
    operations: readonly OutboxOperation[],
    batch?: ChangeAccumulator,
    replay = false,
  ): void {
    for (const op of operations) {
      // §7.4.4: the overlay replay is schema-agnostic (§0), so an operation
      // whose table the current schema removed has no local mirror to replay
      // into and is skipped here. A removed-table upsert stays durable for the
      // send-time `sync.outbox_incompatible` classification; a value-free
      // delete carries no values to classify and keeps ordinary server
      // validation. Every other call runs against the live schema and keeps the
      // loud `sync.unknown_table`.
      const table = replay
        ? this.#schema.tables.get(op.table)
        : this.#table(op.table);
      if (table === undefined) continue;
      let precise =
        batch !== undefined &&
        this.#recordStoredRowScopes(batch, table, op.rowId);
      // §7.1 overlay: apply the operation's PRESENT columns over the current
      // local row. A partial operation over an absent local row leaves it
      // absent — the server answers it with sync.row_deleted or
      // sync.row_missing, and the local mirror never invents a base. An
      // insert-intent operation is a full row: a column it lacks is NULL.
      const opValues = op.values ?? {};
      const full =
        op.insert === true ||
        table.columns.every((column) => column.name in opValues);
      const local =
        op.op === 'delete' ? undefined : this.#rowById(table, op.rowId);
      // An insert lacking a non-nullable column cannot encode (§7.4.4); it
      // stays hidden until the send-time drop classifies it.
      if (
        op.op === 'delete' ||
        (op.insert === true &&
          table.columns.some(
            (column) => !column.nullable && opValues[column.name] === undefined,
          )) ||
        (local === undefined && !full)
      ) {
        if (batch !== undefined && !precise) batch.table(op.table);
        if (op.op === 'delete')
          deleteLocalRow(this.#db, table, op.rowId, false);
        continue;
      }
      // §5.11: a row that arrived sealed stays sealed; the replay overlays
      // its non-encrypted columns and its encrypted columns stay NULL.
      const sealed =
        local?.[SEALED_KEY_COLUMN] == null
          ? undefined
          : {
              keyId: String(local[SEALED_KEY_COLUMN]),
              envelopes: String(local[SEALED_COLUMN]),
            };
      const values = table.columns.map((column) => {
        const value = opValues[column.name];
        if (sealed && column.encrypted) return null;
        if (value !== undefined) return jsonToRowValue(value);
        return local === undefined || op.insert === true
          ? null
          : replay
            ? (coerceSqlRepresentation(
                column,
                local[column.name] ?? null,
              ) as RowValue)
            : fromSqlValue(column, local[column.name] ?? null);
      });
      if (replay) {
        try {
          encodeRow(
            table.columns.map((column, index) => ({
              ...column,
              nullable:
                column.nullable ||
                (sealed !== undefined && column.encrypted === true),
              type:
                column.encrypted && values[index] instanceof Uint8Array
                  ? 'bytes'
                  : localColumnType(column),
            })),
            values,
          );
        } catch {
          throw localStateCorrupt('persisted optimistic row value is invalid');
        }
      }
      // Record the row's scope keys from its scope columns (I2 refinement).
      if (batch !== undefined) {
        for (const [variable, column] of table.scopeColumnByVariable) {
          const idx = table.columnIndex.get(column);
          const cell = idx === undefined ? undefined : values[idx];
          const prefix = table.scopePrefixByVariable.get(variable);
          if (prefix !== undefined && cell != null) {
            batch.scope(table.name, `${prefix}:${String(cell)}`);
            precise = true;
          }
        }
        if (!precise) batch.table(table.name);
      }
      const version =
        local === undefined
          ? OPTIMISTIC_VERSION
          : (local[SYNC_VERSION_COLUMN] as number);
      if (
        replay &&
        hasUniqueIndex(table) &&
        uniqueConflicts(
          this.#db,
          table,
          Object.fromEntries(
            table.columns.map((column, index) => [
              column.name,
              values[index] ?? null,
            ]),
          ),
        ).length
      )
        continue;
      upsertLocalRow(this.#db, table, values, version, sealed);
    }
  }

  /** Re-apply every pending outbox commit on top of server state (§7.1). */
  #dropRetainedRows(
    batch: ChangeAccumulator,
    matches: (
      table: string,
      values: Readonly<Record<string, JsonRowValue>>,
    ) => boolean,
  ): string[] {
    const scope: string[] = [];
    for (const commit of dropFailedRows(this.#db, this.#schema, matches)) {
      batch.conflicts();
      batch.rejections();
      batch.outcomes();
      const kept = (record: { readonly clientCommitId: string }) =>
        record.clientCommitId !== commit.clientCommitId;
      this.#conflicts = this.#conflicts.filter(kept);
      this.#rejections = this.#rejections.filter(kept);
      for (const op of commit.operations) {
        batch.table(op.table);
        scope.push(rowKey(op));
      }
    }
    return scope;
  }

  /**
   * §7.1: the operation's values must encode under the current schema. Returns
   * the refusal message, or `undefined` when they encode. Structural failures
   * (a programming error, never caller data) propagate unchanged.
   */
  #operationValuesError(
    table: CompiledClientTable,
    values: Readonly<Record<string, JsonRowValue>>,
  ): string | undefined {
    const declared = table.columns.map((column) => ({
      ...column,
      type: localColumnType(column),
    }));
    const sparse: Array<RowValue | undefined> = [];
    for (const { name, type } of declared) {
      const raw = values[name];
      if (raw === undefined) {
        sparse.push(undefined);
        continue;
      }
      // §2.4/§7.1: authoring refuses the push admission values the server
      // rejects. JSON would also turn NaN and ±Infinity into null, so the
      // outbox never records a different value.
      if (
        (type === 'float' &&
          typeof raw === 'number' &&
          !Number.isFinite(raw)) ||
        (type === 'string' && typeof raw === 'string' && raw.includes('\0'))
      )
        return `column ${name} holds a value push admission rejects`;
      try {
        if (typeof raw === 'string' && type === 'json')
          parseJsonDocument(raw, 'json value');
        if (typeof raw === 'string' && type === 'blob_ref') parseBlobRef(raw);
        sparse.push(jsonToRowValue(raw));
      } catch (error) {
        if (error instanceof ClientSyncError || error instanceof DecodeError)
          return `column ${name}: ${error.message}`;
        throw error;
      }
    }
    try {
      encodeSparseRow(declared, table.primaryKeyIndex, sparse);
      return undefined;
    } catch (error) {
      if (error instanceof EncodeError || error instanceof ClientSyncError)
        return error.message;
      throw error;
    }
  }

  /**
   * §7.4.4: a pending commit whose own values the current codec refuses (an
   * envelope or a type an earlier version accepted) leaves the outbox as
   * `sync.outbox_incompatible` instead of failing every replay and sync. The
   * commit goes through the rejection channel; encryption and storage failures
   * never reach this path.
   */
  #dropUnencodableOutbox(): void {
    const failures: OutboxCommit[] = [];
    for (const commit of listOutbox(this.#db)) {
      const refused = commit.operations.some((op) => {
        if (op.op !== 'upsert' || op.values === undefined) return false;
        const table = this.#schema.tables.get(op.table);
        if (table === undefined) return false;
        return this.#operationValuesError(table, op.values) !== undefined;
      });
      if (refused) failures.push(commit);
    }
    // §7.4.4: every refused commit is classified before the FIFO drop pass, so
    // a rollback never replays a refused successor it has not removed yet.
    const classifiedFailures = new Set(
      failures.map((commit) => commit.clientCommitId),
    );
    for (const commit of failures)
      this.#dropIncompatibleCommit(
        commit,
        LEGACY_VALUE_REFUSAL_MESSAGE,
        OUTBOX_INCOMPATIBLE_CODE,
        false,
        INVALID_STORED_VALUES_REASON,
        classifiedFailures,
      );
  }

  #replayOutbox(
    scope?: OverlayScope,
    restoreBases = true,
    observe = true,
  ): void {
    if (scope?.length === 0) return;
    const replay = (batch?: ChangeAccumulator) => {
      // §7.4.4: classify value-unencodable pending commits inside the
      // reconciliation transaction, so a commit persisted by an earlier version
      // is dropped atomically with the replay it would otherwise fail. A
      // scoped (partial) reconciliation leaves the classification to these full
      // boundaries and to the send-time drop, so a partial rebuild never drops
      // a commit whose other tables are outside the scope.
      if (scope === undefined) this.#dropUnencodableOutbox();
      if (restoreBases) restoreFailedBases(this.#db, this.#schema, scope);
      const acknowledged = failedOverlayCommits(
        this.#db,
        true,
        scope,
        this.#schema,
      );
      const outbox = new Set(listOutbox(this.#db, scope));
      const pending = [
        ...failedOverlayCommits(this.#db, false, scope, this.#schema),
        ...outbox,
      ].sort((a, b) => a.createdAtMs - b.createdAtMs || a.seq - b.seq);
      // §7.2: a caller that restored the bases itself has just written the
      // server base of every exact-key row in scope. Each pending commit's
      // before-image of such a row is re-taken right before the commit
      // replays, so a later rollback restores that base plus earlier intent.
      const rebased =
        restoreBases || scope === undefined ? undefined : new Set(scope);
      for (const commit of [...acknowledged, ...pending]) {
        if (rebased !== undefined && outbox.has(commit))
          replaceOutboxBeforeImages(
            this.#db,
            commit,
            this.#captureBeforeImages(commit.operations, rebased),
          );
        this.#applyOperationsLocally(
          commit.operations.filter(
            (op) =>
              scope === undefined ||
              scope.includes(rowKey(op)) ||
              scope.includes(JSON.stringify([op.table])),
          ),
          batch,
          true,
        );
      }
    };
    const priorRejections = [...this.#rejections];
    try {
      if (observe) this.#applyBatch(replay);
      else this.#db.transaction(() => replay());
    } catch (error) {
      // SQLite rolled the reconciliation back: mirror that rollback for the
      // in-memory rejection cache, so a later failure in the same transaction
      // publishes no drop the durable journal did not keep.
      this.#rejections = priorRejections;
      throw error;
    }
  }

  #deleteUnreferencedBlobs(): void {
    if (!this.#hasBlobs) return;
    deleteUnreferencedCachedBlobs(this.#db, this.#schema);
  }

  // -- helpers -----------------------------------------------------------------

  /** The local row `rowId` of `table`, selecting `columns`. */
  #rowById(
    table: CompiledClientTable,
    rowId: string,
    columns = '*',
  ): SqlRow | undefined {
    return this.#db.query(
      `SELECT ${columns} FROM ${quoteIdent(table.name)} WHERE ${quoteIdent(table.primaryKey)}=?`,
      [pkSqlValue(table, rowId)],
    )[0];
  }

  #table(name: string): CompiledClientTable {
    const table = this.#schema.tables.get(name);
    if (table === undefined) {
      throw new ClientSyncError('sync.unknown_table', `unknown table ${name}`);
    }
    return table;
  }

  #requireStarted(): void {
    if (this.#closed)
      throw new ClientSyncError('client.closed', 'client is closed');
    if (!this.#started) throw invalidRequest('call start() first');
  }

  #requireActive(): void {
    this.#requireStarted();
    if (this.#securityLifecycle === 'preflight') {
      throw new ClientSyncError(
        SECURITY_PREFLIGHT_REQUIRED_CODE,
        'protected reads require activateSecurity',
      );
    }
  }
}

function requireRowId(value: unknown): string {
  if (typeof value === 'string' && value.length > 0) return value;
  if (Number.isSafeInteger(value) || typeof value === 'boolean')
    return String(value);
  throw invalidRequest('mutation requires a primary key');
}
