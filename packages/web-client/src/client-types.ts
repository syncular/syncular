import { HOST_DRIVE } from './host-drive';
import type { AuthorityReadPolicy } from './authority';
import type { OutboxControl } from './outbox-control';
import { type PresenceErrorCode, type WakeReason } from '@syncular/core';
import { type BlobTransport } from './blob';
import type { ClientDatabase, SqlRow, SqlValue } from './database';
import type { DevtoolsRegistrar } from './devtools';
import { type RealtimePolicy } from './diagnostics';
import { type EncryptionKeyringConfig } from './encryption';
import { type LocalRevision, type SyncIntent } from './invalidation';
import { type LeaderLock } from './leader-lock';
import {
  type CommitOutcome,
  type ConflictRecord,
  type RetainedCommitRow,
} from './outcomes';
import { type PreviousVersionContext } from './previous-version';
import type { compileLocalProjections } from './projection';
import { type ClientSchema } from './schema';
import type {
  RealtimeConnector,
  SegmentDownloader,
  SyncTransport,
} from './transport';
import { type WindowBase } from './window';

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
