//! The Syncular v2 Rust client core (SPEC.md client-behavior contract):
//! rusqlite local storage, §3.2/§3.3 effective-scope persistence + purge,
//! §4 pull/cursor/bootstrap (§4.7 resume, §5.6 segment application), §6
//! push with outbox order, §7 optimistic apply / rollback / replay-on-top,
//! §2.3 clientCommitId idempotency, §8 realtime client rules, §10 errors.
//!
//! Built from `SPEC.md` and the committed `ssp2` codec alone — no
//! reference to the v1 Rust tree or the v2 TypeScript client.

mod authority_reads;
mod blobs;
mod bootstrap;
#[cfg(feature = "crdt-yjs")]
mod crdt;
mod diagnostics;
mod encryption;
mod local_data;
mod observation;
mod outbox;
mod outcomes;
mod overlay;
mod projection;
mod pull;
mod realtime;
mod schema_reset;
mod snapshots;
mod storage;
mod sync_round;
mod windows;

pub use authority_reads::{authority_read_set, validate_authority_reads};
pub use encryption::SECURITY_PREFLIGHT_REQUIRED_CODE;
pub use outcomes::{CurrentBasePreparation, PreparedFenceRound};
pub use projection::ProjectionInput;
pub use snapshots::{FileQuerySnapshotReader, SnapshotReadRequest, SnapshotStatement};
pub(crate) use storage::{
    meta_delete, meta_get, meta_set, quote_ident, sql_ref_to_json, LOCAL_SCHEMA_VERSION_KEY,
    LOG_EPOCH_KEY,
};
pub(crate) use sync_round::RequestMeta;

use crate::api::{
    ClientChangeBatch, ClientError, ClientLimits, CommitOperationOutcome, CommitOutcomeQuery,
    ConflictRecord, DiagnosticLastChange, DiagnosticLastRound, DiagnosticQueryFailure, LeaseState,
    PresencePeer, QueryReadFailure, RealtimePolicy, RealtimeState, RejectionRecord, SchemaFloor,
    SyncIntent, UnitRecord, UnitStatus,
};
#[cfg(feature = "bench-internals")]
use crate::bench::Recorder;
use crate::previous_version::{set_local_schema_descriptor, PreviousVersionContextConfig};
use crate::schema::{parse_schema_json, ClientSchema};
use crate::transport::Transport;
use crate::ProgressObserver;
use encryption::SECURITY_PREFLIGHT_PENDING_KEY;
use local_data::PURGE_REPAIR_KEY;
use observation::CoalescedApply;
use outbox::{FailedCommit, OutboxCommit};
use overlay::OverlayDirty;
use rusqlite::{Connection, OptionalExtension};
use schema_reset::read_local_schema_version;
use serde_json::Value;
#[cfg(test)]
use std::cell::Cell;
use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::Arc;
use storage::{CLIENT_ID_KEY, LEASE_STATE_KEY, SCHEMA_FLOOR_KEY};
use windows::{covers, load_units, pair_scopes, save_unit};

/// A copy-on-write in-memory mirror: a [`Rollback`] shares it, and the first
/// write after a capture copies it once.
#[derive(Debug, Clone, Default)]
struct Shared<T>(Arc<T>);

impl<T> std::ops::Deref for Shared<T> {
    type Target = T;
    fn deref(&self) -> &T {
        &self.0
    }
}

impl<T: Clone> std::ops::DerefMut for Shared<T> {
    fn deref_mut(&mut self) -> &mut T {
        Arc::make_mut(&mut self.0)
    }
}

impl<T> From<T> for Shared<T> {
    fn from(value: T) -> Self {
        Self(Arc::new(value))
    }
}

pub struct SyncClient {
    #[cfg(feature = "bench-internals")]
    benchmark_phases: Recorder,
    conn: Connection,
    schema: ClientSchema,
    client_id: String,
    limits: ClientLimits,
    outbox: Shared<Vec<Arc<OutboxCommit>>>,
    failed_commits: Shared<Vec<FailedCommit>>,
    retain_failed_commits: bool,
    conflicts: Shared<Vec<ConflictRecord>>,
    rejections: Shared<Vec<RejectionRecord>>,
    schema_floor: Option<SchemaFloor>,
    /// §7.3.5: the opaque auth-lease state (from LEASE frames + lease errors).
    lease_state: Option<LeaseState>,
    /// §1.6: the schema-floor response stops syncing until an upgrade.
    stopped: bool,
    /// §7.4.5: true while a schema-bump reset + first re-bootstrap is in flight.
    upgrading: bool,
    /// §7.4.5: the running reset kept at least one table.
    upgrade_kept_tables: bool,
    /// §8.4 coalesced sync-needed signal.
    sync_needed: bool,
    /// §8.8: how sync rounds treat the realtime binding, and its exact
    /// availability state with the evidence behind a lost or refused one.
    realtime_policy: RealtimePolicy,
    realtime_state: RealtimeState,
    realtime_reason_code: Option<String>,
    realtime_retry_delay_ms: Option<u64>,
    /// §8.6 presence: scopeKey → (`actorId clientId` peer key → peer).
    presence: HashMap<String, HashMap<String, PresencePeer>>,
    /// Client clock (epoch ms) for the §5.4 `urlExpiresAtMs` check and the
    /// §7.8 drive deadline; the host may pin it and move the pinned value
    /// (conformance runs on a virtual clock).
    now_ms: Option<std::sync::Arc<std::sync::atomic::AtomicI64>>,
    /// §5.11 client-side encryption keys (`keyId → key bytes`). Empty ⇒ E2EE
    /// off. The encrypt/decrypt seam (`values.rs`) is compiled only under the
    /// `e2ee` feature; without it, a schema with encrypted columns fails loud.
    encryption: crate::values::EncryptionConfig,
    /// Fail-closed host bootstrap gate. While set, command hosts permit only
    /// status/lifecycle inspection and an exact authorized local purge.
    security_preflight: bool,
    security_epoch: u64,
    transport_gate: crate::TransportGate,
    transport_epoch: u64,
    /// Raised by every registration change; a current-base proof spanning
    /// one reports missing coverage.
    registration_epoch: u64,
    /// RFC 0005 D2/D8: the previous-version capture config. `None` (default)
    /// means the feature is off; the descriptor write and the container orphan
    /// sweep still happen.
    previous_version: Option<PreviousVersionContextConfig>,
    /// Per-table primary-key upsert SQL, built once per (full table name) —
    /// the row write path runs per row during bootstrap (§5.6), so the SQL
    /// string (and, via `prepare_cached`, its compiled statement) is reused
    /// instead of being rebuilt and re-prepared per row. Cleared on a §7.4.3
    /// schema reset (the column lists may have changed).
    insert_sql: RefCell<HashMap<String, String>>,
    /// §7.1: reconcile only tables whose base/outbox changed. Whole-replica
    /// reset and restart explicitly invalidate every table.
    overlay_dirty: OverlayDirty,
    // First SQLite failure of the current operation, before savepoint cleanup.
    storage_failure: RefCell<Option<QueryReadFailure>>,
    /// Test-only structural performance signal: response processing must not
    /// turn a batch of acknowledgements into one full overlay rebuild each.
    #[cfg(test)]
    overlay_rebuild_count: Cell<usize>,
    /// Test-only: every table a rebuild copied from its base half.
    #[cfg(test)]
    overlay_rebuilt_tables: RefCell<Vec<String>>,
    #[cfg(test)]
    acknowledged_replay_count: Cell<usize>,
    /// Test-only structural performance signal: outcome retention is enforced
    /// once per response rather than once per acknowledgement.
    #[cfg(test)]
    outcome_prune_count: Cell<usize>,
    /// Test-only pinned time of every §5.3 image chunk, in ms: fixed write
    /// time, write time per row, and commit time.
    #[cfg(test)]
    image_chunk_ms: Cell<Option<(f64, f64, f64)>>,
    /// Exact observer-transaction output drained by command/FFI hosts.
    progress: ProgressObserver,
    /// §7.6: random per core instance, never persisted or sent.
    epoch: String,
    change_queue: VecDeque<ClientChangeBatch>,
    projection_pending_queue: VecDeque<String>,
    opening_replica: bool,
    sync_intent_queue: VecDeque<SyncIntent>,
    /// §8.7 `scopes` events received since the last drain.
    scopes_changed: usize,
    /// §3.3: units `set_window` registered or re-armed and no round accepted since.
    window_armed: HashSet<String>,
    /// Explicit exponential retry policy for transient transport failures.
    retry_delay_ms: u64,
    /// §7.7: the background retry the current round scheduled, if any.
    round_retry_delay_ms: Option<u64>,
    /// §5.3: a table's next image chunk size, carried from one range image
    /// of the table to the next.
    image_chunk_rows: HashMap<String, u32>,
    /// A round whose response never completed (§1.5): the client keeps its
    /// code and reports it on every following request until a round receives a
    /// complete, decodable response. The server already recorded the round, so
    /// nothing else can tell it the round failed on this side.
    round_failure: Option<String>,
    /// The in-flight round: its id, `started_at_ms` and progress attempt.
    active_round: Option<(uuid::Uuid, i64, u64)>,
    /// The in-flight §6.12 fence round, serialized with sync rounds.
    fence_round: Option<uuid::Uuid>,
    last_round: Option<DiagnosticLastRound>,
    last_change: Option<DiagnosticLastChange>,
    /// §7.6: latest failed owned snapshot read per owner id, oldest first.
    query_failures: Vec<DiagnosticQueryFailure>,
    /// SPEC §1.4 rule 4: the open coalesced apply transaction of a response.
    coalesced: Option<CoalescedApply>,
    /// A coalesced apply transaction of the current response failed; every
    /// later observation of that response fails until it ends.
    coalesced_failure: Option<String>,
}

/// §7.1: reject an invalid configured client limit before any storage is
/// opened or written. Zero would wedge the push queue and an out-of-range
/// value would differ per target; the TS core enforces the same bounds.
fn validate_client_limits(limits: &crate::api::ClientLimits) -> Result<(), String> {
    if limits.outcome_retention_max_entries == Some(0) {
        return Err("sync.invalid_request: outcomeRetentionMaxEntries must be positive".to_owned());
    }
    if [
        limits.max_push_commits_per_request,
        limits.max_push_operations_per_request,
        limits.max_push_request_bytes,
    ]
    .into_iter()
    .flatten()
    .any(|value| value == 0 || value > u32::MAX as usize)
    {
        return Err(
            "sync.invalid_request: push limit must be an integer in 1..=4294967295".to_owned(),
        );
    }
    Ok(())
}

/// The open and recreate constructors' error: a converted core error keeps
/// `retryable` for `client.storage_busy` exactly as the String boundary did.
fn open_failure(mut error: ClientError) -> ClientError {
    error.retryable = error.code == "client.storage_busy";
    error
}

/// Open a replica file. On a browser worker the file must recover a hot
/// journal before any statement reads it: `wasm_vfs` replaces the installed
/// OPFS VFS's reserved lock callback before the connection opens its file. A
/// new browser replica uses 64 KiB pages (§5.3), because every OPFS call costs
/// the same whatever its size; a database with tables keeps its page size. Its
/// page cache holds 64 MiB, because SQLite's 2,000 KiB default is 31 such pages
/// and every cache miss is an OPFS call.
fn open_replica(path: &str) -> Result<Connection, String> {
    let browser = cfg!(all(target_arch = "wasm32", target_os = "unknown"))
        && !path.is_empty()
        && path != ":memory:";
    #[cfg(all(target_arch = "wasm32", target_os = "unknown"))]
    if browser {
        crate::wasm_vfs::disable_foreign_lock_check()?;
    }
    let conn = Connection::open(path).map_err(|e| format!("open db {path:?}: {e}"))?;
    if browser {
        conn.execute_batch("PRAGMA page_size = 65536; PRAGMA cache_size = -65536")
            .map_err(|e| format!("open db {path:?}: {e}"))?;
    }
    Ok(conn)
}

impl SyncClient {
    pub fn new_with_identity(
        client_id: Option<String>,
        schema_json: &Value,
        limits: ClientLimits,
    ) -> Result<Self, String> {
        let resolved = client_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        Self::with_connection(resolved, schema_json, limits, conn)
    }

    pub fn new(
        client_id: String,
        schema_json: &Value,
        limits: ClientLimits,
    ) -> Result<Self, String> {
        let conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
        Self::with_connection(client_id, schema_json, limits, conn)
    }

    /// Build a client backed by an on-disk SQLite database at `path` — the
    /// seam a native host (Tauri plugin, FFI file-DB variant) uses to persist
    /// across process restarts. `create_tables` runs `IF NOT EXISTS`, so
    /// re-opening the same file reuses the persisted rows. Keeps rusqlite out
    /// of the command router's dependency set (the router only holds a path).
    pub fn open_path(
        client_id: String,
        schema_json: &Value,
        limits: ClientLimits,
        path: &str,
    ) -> Result<Self, ClientError> {
        (|| {
            validate_client_limits(&limits)?;
            parse_schema_json(schema_json)?;
            let conn = open_replica(path)?;
            Self::with_connection_identity(Some(client_id), schema_json, limits, conn)
        })()
        .map_err(open_failure)
    }

    /// Open a file replica and resolve its client id. Native targets require
    /// WAL for the independent snapshot reader; `wasm32-unknown-unknown`
    /// accepts the sqlite-wasm worker journal instead. `":memory:"` and `""`
    /// name no file: they open an in-memory replica, which has no WAL and no
    /// snapshot reader.
    pub fn open_path_with_identity(
        client_id: Option<String>,
        schema_json: &Value,
        limits: ClientLimits,
        path: &str,
    ) -> Result<Self, ClientError> {
        Self::open_path_with_identity_journal(
            client_id,
            schema_json,
            limits,
            path,
            !cfg!(all(target_arch = "wasm32", target_os = "unknown"))
                && !path.is_empty()
                && path != ":memory:",
        )
        .map_err(open_failure)
    }

    fn open_path_with_identity_journal(
        client_id: Option<String>,
        schema_json: &Value,
        limits: ClientLimits,
        path: &str,
        require_wal: bool,
    ) -> Result<Self, ClientError> {
        validate_client_limits(&limits)?;
        // §7.4.2: an invalid requested version is refused before the replica is
        // even created, so a rejected constructor leaves no file behind.
        parse_schema_json(schema_json)?;
        let conn = open_replica(path)?;
        // A file-backed native client uses an independent read connection for
        // latency-critical snapshots. WAL is SQLite's intended reader/writer
        // concurrency mode: a view read never holds a rollback-journal lock
        // that delays the client's next commit. The busy timeout must precede
        // this replica's own startup transaction; WAL is applied only after
        // startup succeeded, because a refused open must leave the replica's
        // journal mode and contents untouched (§7.4.2).
        conn.busy_timeout(std::time::Duration::from_millis(250))
            .map_err(|error| format!("configure db {path:?} busy timeout: {error}"))?;
        // Durability is the caller's contract here, not the VFS default: a
        // rollback-journal commit needs FULL before it writes the database
        // pages, or a killed worker can leave a half-written image behind.
        // WAL below inherits the same setting.
        conn.pragma_update(None, "synchronous", "FULL")
            .map_err(|error| format!("configure db {path:?} synchronous: {error}"))?;
        let client = Self::with_connection_identity(client_id, schema_json, limits, conn)?;
        // A browser worker's sqlite-wasm VFS has no WAL mode, and the wasm
        // host has no independent snapshot reader. The WAL requirement exists
        // for native file replicas, where it is the reader/writer boundary.
        if require_wal {
            let journal_mode: String = client
                .conn
                .pragma_update_and_check(None, "journal_mode", "WAL", |row| row.get(0))
                .map_err(|error| Self::sqlite_failure(&client.storage_failure, error))?;
            if journal_mode != "wal" {
                return Err(
                    "sync.invalid_request: file-backed client requires WAL journal mode"
                        .to_owned()
                        .into(),
                );
            }
        }
        Ok(client)
    }

    /// Delete a file replica at `path`, including its `-journal`, `-wal`, and
    /// `-shm` sidecars, through the VFS that owns it. Use this after
    /// `client.storage_corrupt`: an OPFS SAH pool stores those files under
    /// opaque names, so deleting the pool directory behind SQLite bypasses the
    /// pool's slot accounting.
    ///
    /// Close the client and every [`FileQuerySnapshotReader`] on `path` first;
    /// a VFS cannot delete a file another handle still owns. A file that does
    /// not exist counts as deleted, so a cleanly closed replica without
    /// sidecars resets. The next open
    /// creates a fresh replica (new client id) and re-bootstraps from the
    /// server. A memory replica has nothing to delete and fails with
    /// `sync.invalid_request`.
    pub fn reset_replica(path: &str) -> Result<(), String> {
        if path.is_empty() || path == ":memory:" {
            return Err("sync.invalid_request: a memory replica has nothing to reset".to_owned());
        }
        // SAFETY: a null VFS name asks SQLite for its process-wide default VFS,
        // the same one `Connection::open(path)` above selects. `xDelete` is
        // that VFS's own function pointer, and `c_name` outlives the call.
        let vfs = unsafe { rusqlite::ffi::sqlite3_vfs_find(std::ptr::null()) };
        if vfs.is_null() {
            return Err("client.storage_io: no SQLite VFS is registered".to_owned());
        }
        let delete = unsafe { (*vfs).xDelete }
            .ok_or_else(|| "client.storage_io: the SQLite VFS cannot delete files".to_owned())?;
        for suffix in ["-wal", "-shm", "-journal", ""] {
            let file_name = format!("{path}{suffix}");
            let c_name = std::ffi::CString::new(file_name.as_str()).map_err(|_| {
                format!("sync.invalid_request: replica path {file_name:?} contains a NUL byte")
            })?;
            // SAFETY: `vfs` and its `xDelete` pointer come from the live
            // SQLite library; `c_name` is a valid NUL-terminated path.
            let code = unsafe { delete(vfs, c_name.as_ptr(), 1) };
            // A cleanly closed WAL replica has no sidecars; a missing file is
            // already deleted.
            if code != rusqlite::ffi::SQLITE_OK && code != rusqlite::ffi::SQLITE_IOERR_DELETE_NOENT
            {
                return Err(format!(
                    "client.storage_io: deleting replica file {file_name:?} failed with SQLite code {code}"
                ));
            }
        }
        Ok(())
    }

    #[must_use]
    pub fn client_id(&self) -> &str {
        &self.client_id
    }

    /// Rotate the caller's client id (§1.5) and return the new one. Use it
    /// after a `sync.invalid_client_id` refusal (`recommendedAction:
    /// resetClientId`): the next round carries the new id. A live realtime
    /// socket is closed so the next connection registers with the new id.
    /// The replica and its outbox stay in place; wipe them yourself when the
    /// stored data belongs to the account that signed out.
    pub fn reset_client_id(&mut self, transport: &mut dyn Transport) -> Result<String, String> {
        self.disconnect_realtime(transport);
        let client_id = uuid::Uuid::new_v4().to_string();
        self.set_meta(CLIENT_ID_KEY, &client_id)?;
        self.client_id.clone_from(&client_id);
        self.round_failure = None;
        Ok(client_id)
    }

    /// Build a client over a caller-supplied rusqlite connection — the seam a
    /// native host (Tauri plugin, FFI file-DB variant) uses to back the core
    /// with an on-disk database (`Connection::open(path)`) rather than the
    /// default `:memory:`. The connection MUST be fresh (no pre-existing
    /// syncular tables); `create_tables` runs `IF NOT EXISTS`, so re-opening
    /// the same file across process restarts reuses the persisted rows.
    pub fn with_connection(
        client_id: String,
        schema_json: &Value,
        limits: ClientLimits,
        conn: Connection,
    ) -> Result<Self, String> {
        Self::with_connection_identity(Some(client_id), schema_json, limits, conn).map_err(
            |error| match error.details.as_ref().and_then(|d| d.get("legacyCause")) {
                Some(Value::String(cause)) => cause.clone(),
                _ => error.to_string(),
            },
        )
    }

    /// [`Self::with_connection`] for `open_path_with_identity`: no requested id
    /// means a durable replica's persisted `clientId` wins over a fresh one.
    fn with_connection_identity(
        client_id: Option<String>,
        schema_json: &Value,
        limits: ClientLimits,
        conn: Connection,
    ) -> Result<Self, ClientError> {
        validate_client_limits(&limits)?;
        let schema = parse_schema_json(schema_json)?;
        validate_authority_reads(&schema, &limits.authority_reads)
            .map_err(|error| error.to_string())?;
        // RFC 0005 D8: resolve the previous-version config before the opening
        // reset runs — the capture happens inside it. Bad bounds fail loud.
        let previous_version = match limits.previous_version_context {
            Some(config) => {
                config.validate()?;
                Some(config)
            }
            None => None,
        };
        let mut client = SyncClient {
            #[cfg(feature = "bench-internals")]
            benchmark_phases: Recorder::default(),
            conn,
            schema,
            client_id: client_id
                .clone()
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
            limits,
            outbox: Shared::default(),
            failed_commits: Shared::default(),
            retain_failed_commits: false,
            conflicts: Shared::default(),
            rejections: Shared::default(),
            schema_floor: None,
            lease_state: None,
            stopped: false,
            upgrading: false,
            upgrade_kept_tables: false,
            sync_needed: false,
            realtime_policy: RealtimePolicy::Optional,
            realtime_state: RealtimeState::Disconnected,
            realtime_reason_code: None,
            realtime_retry_delay_ms: None,
            presence: HashMap::new(),
            now_ms: None,
            encryption: crate::values::EncryptionConfig::default(),
            security_preflight: false,
            security_epoch: 0,
            transport_gate: crate::TransportGate::Open,
            transport_epoch: 0,
            registration_epoch: 0,
            previous_version,
            insert_sql: RefCell::new(HashMap::new()),
            overlay_dirty: OverlayDirty::clean(),
            storage_failure: RefCell::new(None),
            #[cfg(test)]
            overlay_rebuild_count: Cell::new(0),
            #[cfg(test)]
            overlay_rebuilt_tables: RefCell::new(Vec::new()),
            #[cfg(test)]
            acknowledged_replay_count: Cell::new(0),
            #[cfg(test)]
            outcome_prune_count: Cell::new(0),
            #[cfg(test)]
            image_chunk_ms: Cell::new(None),
            progress: ProgressObserver::default(),
            epoch: uuid::Uuid::new_v4().to_string(),
            change_queue: VecDeque::new(),
            projection_pending_queue: VecDeque::new(),
            opening_replica: true,
            sync_intent_queue: VecDeque::new(),
            scopes_changed: 0,
            window_armed: HashSet::new(),
            retry_delay_ms: 250,
            round_retry_delay_ms: None,
            image_chunk_rows: HashMap::new(),
            round_failure: None,
            active_round: None,
            fence_round: None,
            last_round: None,
            last_change: None,
            query_failures: Vec::new(),
            coalesced: None,
            coalesced_failure: None,
        };
        // The row write path leans on the prepared-statement cache (two
        // insert statements per synced table, plus the bookkeeping
        // statements); size it so a multi-table schema never thrashes.
        client
            .conn
            .set_prepared_statement_cache_capacity(64.max(client.schema.tables.len() * 4));
        // §7.4.2: one write transaction (SQLite `BEGIN IMMEDIATE`, a reserved
        // writer) covers the marker read, the identity check, and every
        // bookkeeping/schema write, so a concurrent open that upgraded the
        // replica cannot interleave between the guard and the writes, and a
        // refusal leaves the replica unchanged.
        client
            .conn
            .execute_batch("BEGIN IMMEDIATE")
            .map_err(|error| Self::sqlite_failure(&client.storage_failure, error))?;
        let startup = (|| -> Result<(), ClientError> {
            // The marker guard runs inside the write transaction, so the version
            // it validates is the version every write below commits under.
            let marker = read_local_schema_version(&client.conn, client.schema.version)?;
            // New app indexes may reference columns that only exist after a
            // version-bump reset.
            client.create_bookkeeping_tables()?;
            match client.get_meta(CLIENT_ID_KEY)? {
                Some(existing) => match client_id {
                    Some(requested) if existing != requested => {
                        return Err(format!(
                            "client.identity_mismatch: this database belongs to {existing:?}; refusing to rebind it to {requested:?}"
                        )
                        .into())
                    }
                    _ => client.client_id = existing,
                },
                None => client.set_meta(CLIENT_ID_KEY, &client.client_id)?,
            }
            client.restore_persisted_state()?;
            client.failed_commits = client.load_failed_commits()?.into();
            match marker {
                None => {
                    client.detach_projections(None)?;
                    client.create_synced_tables()?;
                    client.persist_schema_version()?;
                    client.save_unit_scope_schema()?;
                }
                Some(version) if version == client.schema.version => {
                    client.detach_projections(None)?;
                    client.create_synced_tables()?;
                    // RFC 0005 D1: the same-version open backfills the descriptor
                    // for a database first opened by an unaware binary, so the
                    // NEXT bump can capture without needing a schema bump first.
                    set_local_schema_descriptor(&client.conn, &client.schema)
                        .map_err(|error| Self::sqlite_failure(&client.storage_failure, error))?;
                    client.save_unit_scope_schema()?;
                }
                Some(_) => client.run_schema_reset()?,
            }
            // RFC 0005 D9: the reset sweep cannot see a container whose capture
            // committed in its OWN file while the replica's savepoint never
            // released — a crash at that seam leaves a container beside a matching
            // OLD marker, and the next open at that version runs no reset. Discard
            // it before anything can read it. No-op when no container exists.
            client.reconcile_previous_version_at_boot()?;
            client.clear_satisfied_persisted_schema_floor()?;
            client.prune_unknown_units(false)?;
            // §7.1/§7.4.4: recover intrinsically codec-invalid persisted values at
            // the full startup/reset reconciliation boundary, inside this open
            // transaction and after the schema and identity guards, so a commit
            // an earlier version accepted is dropped with durable rejection
            // evidence before any replay. A table the current schema removed
            // keeps the §7.4.4 send-time classification, and an unresolved
            // encryption key stays with the send seam because hosts configure
            // keys after open.
            client.drop_unencodable_outbox(false, None)?;
            if marker == Some(client.schema.version) {
                client.rebuild_intent_overlay()?;
            }
            // Every persisted active unit needs one catch-up pull on
            // open: realtime only covers changes after connection, while an
            // idempotent setWindow correctly creates no fresh command effect.
            // Pending outbox work has the same restart requirement. The core
            // owns this intent so native hosts never poll or require an
            // application-issued sync().
            client.enqueue_startup_sync_if_needed()?;
            client
                .projection_pending_queue
                .extend(client.collect_projection_pending()?);
            Ok(())
        })();
        match startup {
            Ok(()) => match client.conn.execute_batch("COMMIT") {
                // §4.8: an eviction a crash interrupted finishes before any
                // read, with or without a transport; a replica reopened in
                // preflight finishes it at activation.
                Ok(()) => {
                    client.opening_replica = false;
                    // §5.11: a purge before 0.105.5 left its words in the
                    // full-text index; the first open of a replica that
                    // applied one erases it before any read. The record
                    // follows the erasure, so an interrupted repair runs
                    // again at the next open.
                    let purged = client.stored(
                        client
                            .conn
                            .query_row(
                                "SELECT 1 FROM _syncular_meta WHERE key LIKE 'localPurge:%' LIMIT 1",
                                [],
                                |_| Ok(()),
                            )
                            .optional(),
                    )?;
                    let repaired = format!("{PURGE_REPAIR_KEY}:erased");
                    if purged.is_some() {
                        client.erase_purged_pages(PURGE_REPAIR_KEY)?;
                    } else if client.get_meta(&repaired)?.is_none() {
                        client.set_meta(&repaired, "1")?;
                    }
                    // §7.3.4: a purge before 0.105.13 left the units over its
                    // rows at their cursors. The rows are gone, so once, every
                    // unit that covers a recorded target's table catches up
                    // from -1, unless a selector on a scope column names none
                    // of the unit's effective values.
                    let refill = format!("{PURGE_REPAIR_KEY}:refill");
                    if client.get_meta(&refill)?.is_none() {
                        let rows = client.stored(
                            client
                                .conn
                                .prepare(
                                    "SELECT m.key||' '||t.key, json_extract(t.value,'$.table'), s.key, v.value FROM _syncular_meta m, json_each(m.value) t, json_each(t.value,'$.selectors') s, json_each(s.value) v WHERE m.key LIKE 'localPurge:%' AND json_valid(m.value) AND json_type(m.value)='array' AND json_type(t.value)='object'",
                                )
                                .and_then(|mut statement| {
                                    statement
                                        .query_map([], |row| {
                                            Ok((
                                                row.get::<_, String>(0)?,
                                                row.get::<_, String>(1)?,
                                                row.get::<_, String>(2)?,
                                                row.get::<_, String>(3)?,
                                            ))
                                        })?
                                        .collect::<rusqlite::Result<Vec<_>>>()
                                }),
                        )?;
                        let mut targets: BTreeMap<String, (String, BTreeMap<String, Vec<String>>)> =
                            BTreeMap::new();
                        for (target, table, column, value) in rows {
                            targets
                                .entry(target)
                                .or_insert_with(|| (table, BTreeMap::new()))
                                .1
                                .entry(column)
                                .or_default()
                                .push(value);
                        }
                        for unit in client.stored(load_units(&client.conn))? {
                            if unit.status == UnitStatus::Active
                                && (unit.cursor != Some(-1) || unit.bootstrap_state.is_some())
                                && targets.values().any(|(name, selectors)| {
                                    let Some(table) = client.schema.table(name) else {
                                        return false;
                                    };
                                    let Some(effective) = covers(table, &unit.scopes)
                                        .then(|| {
                                            pair_scopes(&unit.scopes, name, unit.echo.as_deref())
                                        })
                                        .flatten()
                                    else {
                                        return false;
                                    };
                                    table.scope_variables.iter().all(|scope| {
                                        let held = effective
                                            .iter()
                                            .find(|(variable, _)| *variable == scope.variable);
                                        match (selectors.get(&scope.column), held) {
                                            (Some(values), Some((_, held))) => {
                                                held.iter().any(|value| {
                                                    value == "*" || values.contains(value)
                                                })
                                            }
                                            _ => true,
                                        }
                                    })
                                })
                            {
                                client.stored(save_unit(
                                    &client.conn,
                                    &UnitRecord {
                                        cursor: Some(-1),
                                        bootstrap_state: None,
                                        seeded: Vec::new(),
                                        restriction: None,
                                        ..unit
                                    },
                                ))?;
                            }
                        }
                        client.set_meta(&refill, "1")?;
                    }
                    if !client.security_preflight {
                        client.drain_pending_evictions()?;
                    }
                    Ok(client)
                }
                Err(error) => {
                    let failure = Self::sqlite_failure(&client.storage_failure, error);
                    if let Err(rollback) = client.conn.execute_batch("ROLLBACK") {
                        // Keep a failed rollback's typed storage classification.
                        let _ = Self::sqlite_failure(&client.storage_failure, rollback);
                    }
                    Err(failure.into())
                }
            },
            Err(error) => {
                if let Err(rollback) = client.conn.execute_batch("ROLLBACK") {
                    // Keep a failed rollback's typed storage classification.
                    let _ = Self::sqlite_failure(&client.storage_failure, rollback);
                }
                Err(error)
            }
        }
    }

    /// Pin the client clock (epoch ms) — the §5.4 expiry check runs
    /// against this instead of system time (conformance virtual clock).
    pub fn set_now_ms(&mut self, now_ms: i64) {
        self.now_ms = Some(std::sync::Arc::new(now_ms.into()));
    }

    /// The pinned clock, shared: a host that stores into it moves the client
    /// clock while a call runs (a virtual clock that advances per request).
    pub fn pinned_clock(&self) -> Option<std::sync::Arc<std::sync::atomic::AtomicI64>> {
        self.now_ms.clone()
    }

    fn clock_now_ms(&self) -> i64 {
        self.now_ms
            .as_ref()
            .map_or_else(crate::wall_clock_ms, |clock| {
                clock.load(std::sync::atomic::Ordering::Relaxed)
            })
    }

    fn restore_persisted_state(&mut self) -> Result<(), String> {
        self.outbox = self.load_outbox()?.into();

        self.prune_commit_outcomes()?;
        let active = self.commit_outcomes(CommitOutcomeQuery {
            active_only: true,
            ..CommitOutcomeQuery::default()
        })?;
        self.conflicts = active
            .iter()
            .flat_map(|outcome| outcome.results.iter())
            .filter_map(|result| match result {
                CommitOperationOutcome::Conflict { conflict } => Some(conflict.clone()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .into();
        self.rejections = active
            .iter()
            .flat_map(|outcome| outcome.results.iter())
            .filter_map(|result| match result {
                CommitOperationOutcome::Error { rejection } => Some(rejection.clone()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .into();

        self.lease_state = self
            .get_meta(LEASE_STATE_KEY)?
            .map(|raw| serde_json::from_str(&raw))
            .transpose()
            .map_err(|error| format!("invalid persisted lease state: {error}"))?;
        self.schema_floor = self
            .get_meta(SCHEMA_FLOOR_KEY)?
            .map(|raw| serde_json::from_str(&raw))
            .transpose()
            .map_err(|error| format!("invalid persisted schema floor: {error}"))?;
        self.stopped = self.schema_floor.is_some();
        // A replica left in unactivated preflight reopens gated: the quarantine
        // decision persists with the data across handle teardown and restart.
        if self.get_meta(SECURITY_PREFLIGHT_PENDING_KEY)?.as_deref() == Some("1") {
            self.security_preflight = true;
        }
        Ok(())
    }

    fn enqueue_startup_sync_if_needed(&mut self) -> Result<(), String> {
        let startup_work = !self.stopped
            && (!self.outbox.is_empty()
                || self.has_acknowledged_rows()?
                || !self.load_pending_evictions()?.is_empty()
                || self
                    .stored(load_units(&self.conn))?
                    .iter()
                    .any(|unit| unit.status == UnitStatus::Active));
        if startup_work {
            self.sync_needed = true;
            self.sync_intent_queue.push_back(SyncIntent::Interactive);
        }
        Ok(())
    }

    /// Repository benchmark and conformance access, present only with `bench-internals`.
    #[cfg(feature = "bench-internals")]
    #[doc(hidden)]
    pub fn benchmark_connection(&mut self) -> &mut Connection {
        &mut self.conn
    }

    /// Private benchmark intervals; absent from ordinary builds and diagnostics.
    #[cfg(feature = "bench-internals")]
    #[doc(hidden)]
    pub fn benchmark_phases(
        &self,
        enabled: Option<bool>,
        reset: bool,
    ) -> Result<Option<Value>, String> {
        self.benchmark_phases.configure(enabled, reset)?;
        Ok(self.benchmark_phases.snapshot())
    }
}

#[cfg(test)]
mod identity_tests;
#[cfg(test)]
mod insert_intent_tests;
#[cfg(test)]
mod observation_tests;
#[cfg(test)]
mod pending_replacement_tests;
#[cfg(test)]
mod previous_version_wiring_tests;
#[cfg(test)]
mod range_image_tests;
#[cfg(test)]
mod replace_outcome_tests;
#[cfg(test)]
mod robustness_tests;
#[cfg(test)]
mod units_tests;
