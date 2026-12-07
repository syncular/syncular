use super::authority_reads::validate_authority_reads;
use super::observation::ChangeAccumulator;
use super::outbox::commit_audit_operations;
use super::storage::{quote_ident, replica_cursor, SCHEMA_FLOOR_KEY, TABLE_GENERATIONS_KEY};
use super::windows::{covers, load_units, reset_units};
use super::{open_failure, SyncClient, LOCAL_SCHEMA_VERSION_KEY, LOG_EPOCH_KEY};
use crate::api::{
    ClientError, PreviousVersionStatus, QueryReadFailure, SchemaFloor, SyncIntent, UnitRecord,
    UnitRestriction, UnitStatus,
};
use crate::previous_version::{
    capture_previous_version_from_replica, reconcile_previous_version_at_boot,
    set_local_schema_descriptor, sweep_previous_version_container, PendingCommitAudit,
    PreviousVersionLifecycle, PreviousVersionReadSpec, PreviousVersionSnapshot,
};
use crate::schema::parse_schema_json;
use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

/// §7.4.3: is a `sqlite_master` table name a synced table (visible or base),
/// i.e. NOT one of the durable bookkeeping tables the reset preserves?
fn is_synced_table_name(name: &str) -> bool {
    if name.starts_with("sqlite_") {
        return false;
    }
    if name.starts_with("_syncular_base_") {
        return true; // the base half of a synced table pair
    }
    // Bookkeeping: outbox, units, meta, blob cache/uploads.
    !name.starts_with("_syncular_")
}

// §7.4.2: every open and recreation checks before any persistent writes.
/// A marker read that hit a recognized SQLite storage failure keeps that
/// classification (BUSY/LOCKED stay retryable); only an unclassified read
/// failure is the invalid-marker `sync.local_corrupt`.
pub(super) fn schema_marker_read_failure(error: rusqlite::Error) -> String {
    let failure = QueryReadFailure::from(error);
    if failure.code.is_some() {
        failure.to_string()
    } else {
        "sync.local_corrupt: persisted local schema marker is unreadable or invalid".to_owned()
    }
}

pub(super) fn read_local_schema_version(
    conn: &Connection,
    requested: i32,
) -> Result<Option<i32>, ClientError> {
    let corrupt =
        || "sync.local_corrupt: persisted local schema marker is unreadable or invalid".to_owned();
    let table_type: Option<String> = conn
        .query_row(
            "SELECT type FROM sqlite_master WHERE name = '_syncular_meta'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(schema_marker_read_failure)?;
    let Some(table_type) = table_type else {
        return Ok(None);
    };
    if table_type != "table" {
        return Err(corrupt().into());
    }
    // §7.4.2: a duplicated marker cannot be resolved. `query_row` would take
    // whichever row SQLite returns first, and an older one would drive a
    // destructive reset over a newer replica.
    let mut statement = conn
        .prepare("SELECT value FROM _syncular_meta WHERE key = ?1")
        .map_err(schema_marker_read_failure)?;
    let mut rows = statement
        .query([LOCAL_SCHEMA_VERSION_KEY])
        .map_err(schema_marker_read_failure)?;
    let value: Option<String> = rows
        .next()
        .map_err(schema_marker_read_failure)?
        .map(|row| row.get(0))
        .transpose()
        .map_err(schema_marker_read_failure)?;
    if rows.next().map_err(schema_marker_read_failure)?.is_some() {
        return Err(corrupt().into());
    }
    let Some(value) = value else {
        let has_descriptor = conn
            .query_row(
                "SELECT 1 FROM _syncular_meta WHERE key = ?1 LIMIT 1",
                [crate::previous_version::LOCAL_SCHEMA_DESCRIPTOR_KEY],
                |_| Ok(()),
            )
            .optional()
            .map_err(schema_marker_read_failure)?
            .is_some();
        if has_descriptor {
            return Err(corrupt().into());
        }
        return Ok(None);
    };
    if !matches!(value.as_bytes().first(), Some(b'1'..=b'9'))
        || !value.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(corrupt().into());
    }
    let version = value.parse::<i32>().map_err(|_| corrupt())?;
    if version > requested {
        return Err(ClientError {
            code: "client.schema_downgrade".to_owned(),
            message: "persisted local schema is newer than the requested schema".to_owned(),
            details: Some(json!({ "persistedVersion": version, "requestedVersion": requested })),
            retryable: false,
        });
    }
    Ok(Some(version))
}

impl SyncClient {
    // The caller holds the startup/reset transaction. Either both schema
    // records persist or the enclosing operation fails and rolls back.
    pub(super) fn persist_schema_version(&self) -> Result<(), String> {
        self.conn
            .execute(
                "INSERT OR REPLACE INTO _syncular_meta(key,value) VALUES (?1,?2)",
                rusqlite::params![LOCAL_SCHEMA_VERSION_KEY, self.schema.version.to_string()],
            )
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        set_local_schema_descriptor(&self.conn, &self.schema)
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))
    }

    /// RFC 0005 A2: container presence for a host that must act on it (Diego's
    /// rollback precondition), read without creating the file.
    pub(super) fn previous_version_status(&self) -> PreviousVersionStatus {
        let Some(replica_path) = self.previous_version_replica_path() else {
            return PreviousVersionStatus {
                present: false,
                created_at_ms: None,
            };
        };
        match crate::previous_version::read_previous_version_record(&replica_path) {
            Ok(Some(record)) => PreviousVersionStatus {
                present: true,
                created_at_ms: Some(record.created_at_ms),
            },
            _ => PreviousVersionStatus {
                present: std::path::Path::new(
                    &crate::previous_version::previous_version_container_path(&replica_path),
                )
                .exists(),
                created_at_ms: None,
            },
        }
    }

    /// RFC 0005 D7: read captured rows from the previous local schema. `state`
    /// is always `previousVersion`; the container never makes
    /// `query_snapshot()` coverage complete. Lease stop/expiry, scope
    /// revocation, coverage completion and the TTL DISCARD the container and
    /// close the read with their own reason.
    pub fn previous_version_snapshot(
        &self,
        spec: &PreviousVersionReadSpec,
    ) -> Result<PreviousVersionSnapshot, String> {
        let now_ms = self.clock_now_ms();
        crate::previous_version::previous_version_snapshot(
            &self.conn,
            self.previous_version_replica_path().as_deref(),
            self.previous_version.as_ref(),
            PreviousVersionLifecycle {
                lease_inactive: self.previous_version_lease_inactive(now_ms),
                scope_revoked: self
                    .stored(load_units(&self.conn))?
                    .iter()
                    .any(|unit| unit.status == UnitStatus::Revoked),
                coverage_complete: self.previous_version_coverage_complete()?,
            },
            now_ms,
            self.schema.version,
            spec,
        )
    }

    /// RFC 0005 D6: the advisory pre-reset compatibility audit.
    pub fn previous_version_audit(
        &self,
    ) -> Result<Option<crate::previous_version::PreviousVersionAudit>, String> {
        crate::previous_version::stored_previous_version_audit(&self.conn)
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))
    }

    /// RFC 0005 A2/D9: the executable downgrade step. Drop the container file
    /// and both metadata records, and report whether anything was present.
    /// Idempotent: absence is a successful no-op.
    pub fn previous_version_discard(
        &self,
    ) -> Result<crate::previous_version::PreviousVersionDiscardOutcome, String> {
        self.drop_previous_version()
    }

    pub(super) fn drop_previous_version(
        &self,
    ) -> Result<crate::previous_version::PreviousVersionDiscardOutcome, String> {
        let Some(replica_path) = self.previous_version_replica_path() else {
            return Ok(crate::previous_version::PreviousVersionDiscardOutcome {
                present: false,
                discarded: false,
            });
        };
        crate::previous_version::discard_previous_version(&self.conn, &replica_path)
    }

    /// RFC 0005 D7: `leaseState.errorCode` or an expired lease.
    fn previous_version_lease_inactive(&self, now_ms: i64) -> bool {
        let Some(lease) = &self.lease_state else {
            return false;
        };
        if lease.error_code.is_some() {
            return true;
        }
        lease.expires_at_ms.is_some_and(|expires| expires <= now_ms)
    }

    /// RFC 0005 D7: §7.4.5 replacement coverage — no active unit is
    /// bootstrapping. An empty active set is not completion (mirrors the TS
    /// predicate exactly).
    pub(super) fn previous_version_coverage_complete(&self) -> Result<bool, String> {
        let units = self.stored(load_units(&self.conn))?;
        let mut active = units
            .iter()
            .filter(|unit| unit.status == UnitStatus::Active)
            .peekable();
        Ok(active.peek().is_some() && !active.any(UnitRecord::bootstrapping))
    }

    /// RFC 0005 D7: lifetime triggers evaluated once per sync round, after the
    /// apply. A container that no longer has a reason to exist is discarded so
    /// the rows do not outlive the window they were kept for.
    pub(super) fn previous_version_lifetime_check(&self) {
        let Some(config) = self.previous_version.filter(|config| config.enabled) else {
            return;
        };
        let now_ms = self.clock_now_ms();
        if self.previous_version_lease_inactive(now_ms) {
            let _ = self.drop_previous_version();
            return;
        }
        let Some(replica_path) = self.previous_version_replica_path() else {
            return;
        };
        let Ok(Some(record)) = crate::previous_version::read_previous_version_record(&replica_path)
        else {
            return;
        };
        let Ok(units) = load_units(&self.conn) else {
            return;
        };
        if units.iter().any(|unit| unit.status == UnitStatus::Revoked) {
            let _ = self.drop_previous_version();
            return;
        }
        if now_ms - record.created_at_ms > config.max_age_ms {
            let _ = self.drop_previous_version();
            return;
        }
        if self.previous_version_coverage_complete() == Ok(true) {
            let _ = self.drop_previous_version();
        }
    }

    /// §7.4.5: true while a schema-bump reset + first re-bootstrap runs.
    pub fn upgrading(&self) -> bool {
        self.upgrading
    }

    /// §7.4.2 "app ships new code": swap to a NEW generated schema while
    /// keeping this client's local database (identity, outbox, tables). The
    /// §7.4.1 marker check then fires the wipe/re-bootstrap flow when the
    /// version increases. Recreation runs the same marker guard as opening
    /// a durable replica, holds the guard and every write it authorizes under
    /// one write transaction, and preserves the current client (compiled
    /// schema, outbox, tables) on refusal.
    pub fn recreate_with_schema(&mut self, schema_json: &Value) -> Result<(), ClientError> {
        (|| -> Result<(), ClientError> {
            let new_schema = parse_schema_json(schema_json)?;
            validate_authority_reads(&new_schema, &self.limits.authority_reads)
                .map_err(|error| error.to_string())?;
            // §3.3: a reopened client remembers no re-armed window unit.
            self.window_armed.clear();
            self.conn
                .execute_batch("BEGIN IMMEDIATE")
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            self.opening_replica = true;
            let prior_schema = std::mem::replace(&mut self.schema, new_schema);
            // §7.4.3/§7.4.4: a reset inside this transaction mutates in-memory
            // state (dropped outbox commits, rejections, upgrade and floor flags,
            // overlay dirtiness) and appends change/intent batches. A COMMIT that
            // fails after the reset succeeded rolls the database back, so every
            // one of those fields is captured here and restored with it.
            let rollback = self.capture();
            let guarded = (|| -> Result<(), ClientError> {
                // §7.4.2: the marker is re-read under the write lock the caller
                // holds, so a replica another process upgraded meanwhile refuses
                // this recreation instead of having its marker and tables
                // downgraded.
                let marker = read_local_schema_version(&self.conn, self.schema.version)?;
                self.create_bookkeeping_tables()?;
                match marker {
                    Some(version) if version < self.schema.version => self.run_schema_reset()?,
                    None => {
                        self.detach_projections(None)?;
                        self.create_synced_tables()?;
                        self.persist_schema_version()?;
                    }
                    Some(_) => {
                        self.detach_projections(None)?;
                        self.create_synced_tables()?;
                    }
                }
                // §7.4.2: recreation IS the boot for the in-memory core, so reload the
                // durable outbox the same-version path is about to replay. Only the
                // outbox is reloaded: the recovery below reads it, and the caller's
                // rollback snapshot already covers this field.
                self.outbox = self.load_outbox()?.into();
                // §7.1/§7.4.4: recover intrinsically codec-invalid persisted values at
                // this guarded boundary once the schema and marker agree. A bump went
                // through `run_schema_reset`, which performs the same recovery after
                // it creates the new physical tables and before its final replay.
                self.drop_unencodable_outbox(false, None)?;
                if marker == Some(self.schema.version) {
                    self.rebuild_intent_overlay()?;
                }
                self.prune_unknown_units(false)?;
                self.save_unit_scope_schema()?;
                // The conformance recreate is the in-memory equivalent of reopening
                // a durable client. Apply the same startup catch-up contract even
                // when the schema itself did not change; a client in preflight
                // gets it at activation (§5.11).
                if !self.security_preflight {
                    self.enqueue_startup_sync_if_needed()?;
                }
                self.projection_pending_queue
                    .extend(self.collect_projection_pending()?);
                Ok(())
            })();
            self.opening_replica = false;
            let outcome = match guarded {
                Ok(()) => self
                    .conn
                    .execute_batch("COMMIT")
                    .map_err(|error| Self::sqlite_failure(&self.storage_failure, error).into()),
                Err(error) => Err(error),
            };
            if let Err(error) = outcome {
                if let Err(rollback) = self.conn.execute_batch("ROLLBACK") {
                    // Keep a failed rollback's typed storage classification.
                    let _ = Self::sqlite_failure(&self.storage_failure, rollback);
                }
                self.schema = prior_schema;
                self.restore(rollback);
                // Prepared insert statements were derived from the reverted schema.
                self.insert_sql.borrow_mut().clear();
                return Err(error);
            }
            if !self.security_preflight {
                self.drain_pending_evictions()?;
            }
            Ok(())
        })()
        .map_err(open_failure)
    }

    /// A native client persists schema-floor stops across process restarts.
    /// Once the running app already satisfies that floor, the persisted stop
    /// is only stale evidence from an older server round (for example, the
    /// server was restarted after catching up to an app that was ahead).
    /// Clear it and let the normal startup pull re-negotiate. If the server is
    /// still incompatible it will return the floor again in that first round.
    pub(super) fn clear_satisfied_persisted_schema_floor(&mut self) -> Result<(), String> {
        let satisfied = self
            .schema_floor
            .as_ref()
            .and_then(|floor| floor.required_schema_version)
            .is_some_and(|required| self.schema.version >= required);
        if !satisfied {
            return Ok(());
        }
        self.delete_meta(SCHEMA_FLOOR_KEY)?;
        self.schema_floor = None;
        self.stopped = false;
        Ok(())
    }

    /// RFC 0005 D1: discard an orphan or stale container at boot. The reset
    /// path already swept it; this covers a same-version or fresh-install open,
    /// which runs no reset and therefore no sweep — plus the D7 TTL, which only
    /// an aware binary can apply.
    pub(super) fn reconcile_previous_version_at_boot(&self) -> Result<(), String> {
        let Some(replica_path) = self.previous_version_replica_path() else {
            return Ok(());
        };
        let max_age_ms = self
            .previous_version
            .filter(|config| config.enabled)
            .map(|config| config.max_age_ms);
        reconcile_previous_version_at_boot(
            &self.conn,
            &replica_path,
            self.schema.version,
            max_age_ms,
            self.clock_now_ms(),
        )
    }

    /// RFC 0005 D3: the sibling container path, or `None` when the replica has
    /// no file — an in-memory replica returns an empty path, and a `file:` URI
    /// has no plain sibling path — so the feature resolves as off there.
    pub(super) fn previous_version_replica_path(&self) -> Option<String> {
        let path = self.conn.path()?;
        if path.is_empty() || path.starts_with("file:") {
            return None;
        }
        Some(path.to_owned())
    }

    /// §7.4.3 reset: whole-database local reset EXCEPT the outbox, clientId,
    /// and leaseState. Drops/recreates every synced table from the new
    /// schema, resets unit sync state (keeping registrations), clears
    /// the schema-floor stop state, rewrites the marker, drops outbox commits
    /// that cannot re-encode (§7.4.4), and replays the survivors on top.
    pub(super) fn run_schema_reset(&mut self) -> Result<(), String> {
        self.begin_observation("syncular_schema_reset")?;
        let rollback = self.capture();
        let mut batch = ChangeAccumulator::default();
        let result = self
            .run_schema_reset_observed(&mut batch, true)
            .and_then(|()| self.finish_observation("syncular_schema_reset", batch));
        if let Err(error) = result {
            self.rollback_observation("syncular_schema_reset");
            self.restore(rollback);
            return Err(error);
        }
        // After the commit: a rolled-back reset keeps the in-flight round.
        self.cancel_sync_round();
        Ok(())
    }

    pub(super) fn run_log_epoch_reset(&mut self, log_epoch: &str) -> Result<Vec<String>, String> {
        if self.get_meta(LOG_EPOCH_KEY)?.is_none() {
            self.begin_observation("syncular_epoch_acquisition")?;
            let rollback = self.capture();
            if let Err(error) = self.conn.execute(
                "INSERT OR REPLACE INTO _syncular_meta(key,value) VALUES (?1,?2)",
                rusqlite::params![LOG_EPOCH_KEY, log_epoch],
            ) {
                self.rollback_observation("syncular_epoch_acquisition");
                return Err(Self::sqlite_failure(&self.storage_failure, error));
            }
            self.sync_needed = true;
            let batch = ChangeAccumulator {
                status: true,
                ..ChangeAccumulator::default()
            };
            if let Err(error) = self.finish_observation("syncular_epoch_acquisition", batch) {
                self.rollback_observation("syncular_epoch_acquisition");
                self.restore(rollback);
                return Err(error);
            }
            self.sync_intent_queue.push_back(SyncIntent::Interactive);
            return Ok(Vec::new());
        }
        let resets = self
            .stored(load_units(&self.conn))?
            .into_iter()
            .map(|unit| unit.id)
            .collect();
        self.begin_observation("syncular_log_epoch_reset")?;
        let rollback = self.capture();
        let mut batch = ChangeAccumulator::default();
        let result = self
            .run_schema_reset_observed(&mut batch, false)
            .and_then(|()| {
                self.conn
                    .execute(
                        "INSERT OR REPLACE INTO _syncular_meta(key,value) VALUES (?1,?2)",
                        rusqlite::params![LOG_EPOCH_KEY, log_epoch],
                    )
                    .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
                self.sync_needed = true;
                batch.status = true;
                self.finish_observation("syncular_log_epoch_reset", batch)
            });
        if let Err(error) = result {
            self.rollback_observation("syncular_log_epoch_reset");
            self.restore(rollback);
            return Err(error);
        }
        self.cancel_sync_round();
        self.sync_intent_queue.push_back(SyncIntent::Interactive);
        Ok(resets)
    }

    pub(super) fn run_schema_reset_observed(
        &mut self,
        batch: &mut ChangeAccumulator,
        capture: bool,
    ) -> Result<(), String> {
        // §7.4.2: the reset is the only path that wipes local tables for a
        // version bump, and it rewrites the marker last. Re-read the marker
        // under this reset's transaction: a replica another process upgraded
        // meanwhile refuses here instead of being reset to this client's
        // older schema.
        read_local_schema_version(&self.conn, self.schema.version)
            .map_err(|error| error.to_string())?;
        // §7.4.3: a schema bump keeps every table whose generation or one of
        // its equivalent generations equals the persisted one; the log-epoch
        // reset keeps nothing. The previous
        // declaration evidence decides which units cover only kept tables.
        let mut kept = BTreeSet::new();
        let mut previous_declarations: Option<BTreeMap<String, BTreeMap<String, Value>>> = None;
        if capture {
            let persisted: BTreeMap<String, String> = self
                .get_meta(TABLE_GENERATIONS_KEY)?
                .map(|raw| serde_json::from_str(&raw))
                .transpose()
                .map_err(|_| "sync.local_corrupt: invalid persisted table generations".to_owned())?
                .unwrap_or_default();
            kept = self
                .schema
                .tables
                .iter()
                .filter(|table| {
                    table.generation.is_some()
                        && persisted.get(&table.name).is_some_and(|stored| {
                            table.generation.as_ref() == Some(stored)
                                || table.equivalent_generations.contains(stored)
                        })
                })
                .map(|table| table.name.clone())
                .collect();
            previous_declarations = self
                .get_meta("subscriptionScopeSchema")?
                .map(|raw| serde_json::from_str(&raw))
                .transpose()
                .map_err(|_| "sync.local_corrupt: invalid persisted scope schema".to_owned())?;
        }
        // Kept tables keep both halves and their row-level bookkeeping; the
        // projections of kept tables keep their storage.
        let mut kept_objects = BTreeSet::new();
        for table in self
            .schema
            .tables
            .iter()
            .filter(|table| kept.contains(&table.name))
        {
            kept_objects.insert(table.name.clone());
            kept_objects.insert(format!("_syncular_base_{}", table.name));
        }
        kept_objects.extend(self.detach_projections(Some(&kept))?);
        let kept_json = serde_json::to_string(&kept).expect("table names serialize");
        for sql in [
            "DELETE FROM _syncular_acked_rows WHERE tbl NOT IN (SELECT value FROM json_each(?1))",
            "DELETE FROM _syncular_row_deliveries WHERE tbl NOT IN (SELECT value FROM json_each(?1))",
        ] {
            self.conn
                .execute(sql, [&kept_json])
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        }
        self.upgrading = true;
        self.upgrade_kept_tables = !kept.is_empty();
        batch.status = true;
        // RFC 0005 D6: classify the pending outbox against the NEW compiled
        // schema BEFORE the wipe, and record the advisory audit. This pass
        // drops nothing, so the audit sees the original pending intent; the
        // §7.4.4 send-time drop and the intrinsic value recovery later in this
        // reset are the paths that remove a commit. The classification is
        // shared with the send-time drop so the two cannot disagree about what
        // is incompatible.
        if self.previous_version.is_some_and(|config| config.enabled) {
            let previous_version = self
                .get_meta(LOCAL_SCHEMA_VERSION_KEY)?
                .and_then(|value| value.parse::<i32>().ok())
                .unwrap_or(self.schema.version);
            let pending = self
                .outbox
                .iter()
                .map(|commit| PendingCommitAudit {
                    commit_id: &commit.client_commit_id,
                    operations: commit_audit_operations(commit),
                })
                .collect::<Vec<_>>();
            crate::previous_version::write_previous_version_audit(
                &self.conn,
                &crate::previous_version::build_previous_version_audit(
                    &self.schema,
                    &pending,
                    previous_version,
                    self.schema.version,
                    self.clock_now_ms(),
                ),
            )?;
        }
        // RFC 0005 D5: the container lives in its own FILE, so the reset can
        // never reach it. Sweep first (unconditional — also on the log-epoch
        // reset, which captures nothing), then capture BEFORE the wipe drops
        // any row. A refused capture records its reason and leaves no file.
        if let Some(replica_path) = self.previous_version_replica_path() {
            sweep_previous_version_container(&self.conn, &replica_path)?;
            if capture {
                if let Some(config) = self.previous_version.filter(|config| config.enabled) {
                    let previous_version = self
                        .get_meta(LOCAL_SCHEMA_VERSION_KEY)?
                        .and_then(|value| value.parse::<i32>().ok())
                        .unwrap_or(self.schema.version);
                    capture_previous_version_from_replica(
                        &self.conn,
                        &replica_path,
                        previous_version,
                        self.schema.version,
                        &config,
                        self.clock_now_ms(),
                    )?;
                }
            }
        }
        for table in self
            .schema
            .tables
            .iter()
            .filter(|table| !kept.contains(&table.name))
        {
            batch.table(&table.name);
        }
        for unit in self.stored(load_units(&self.conn))? {
            self.record_unit_windows(batch, &unit)?;
        }
        if capture {
            self.prune_unknown_units(true)?;
        }
        // The per-table insert SQL is derived from the OLD column lists.
        self.insert_sql.borrow_mut().clear();
        // Drop every synced table (base + visible) that currently exists —
        // discovered from sqlite_master so a bump that adds/removes tables is
        // handled. Bookkeeping tables (`_syncular_outbox/_units/_meta`
        // and the blob cache) are preserved; base tables are `_syncular_base_*`
        // so they are matched explicitly, not by the bookkeeping filter.
        // Drop virtual tables first so SQLite removes every FTS shadow table
        // atomically instead of the generic discovery tearing it apart.
        let virtual_tables: Vec<String> = {
            let mut stmt = self
                .conn
                .prepare(
                    "SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%'",
                )
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            let rows = stmt
                .query_map([], |row| row.get::<_, String>(0))
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            rows.filter_map(Result::ok)
                .filter(|name| is_synced_table_name(name) && !kept_objects.contains(name))
                .collect()
        };
        for name in virtual_tables {
            self.conn
                .execute_batch(&format!(
                    "DROP TABLE IF EXISTS {}",
                    quote_ident(&format!("_syncular_fts_{name}"))
                ))
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            self.conn
                .execute(&format!("DROP TABLE IF EXISTS {}", quote_ident(&name)), [])
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        }
        let existing: Vec<String> = {
            let mut stmt = self
                .conn
                .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            let rows = stmt
                .query_map([], |row| row.get::<_, String>(0))
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            rows.filter_map(Result::ok)
                .filter(|name| is_synced_table_name(name) && !kept_objects.contains(name))
                .collect()
        };
        for name in &existing {
            if let Some(table) = name.strip_prefix("_syncular_base_") {
                batch.table(table);
            } else if !name.starts_with("_syncular_") {
                batch.table(name);
            }
        }
        for name in existing {
            self.conn
                .execute(&format!("DROP TABLE IF EXISTS {}", quote_ident(&name)), [])
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        }
        // Recreate the synced tables from the NEW schema.
        self.create_synced_tables()?;
        // Reset the sync state of every unit that covers a table the reset
        // did not keep, under the previous declarations or the new schema,
        // keeping the registration.
        let keep_units = match &previous_declarations {
            Some(previous) if !kept.is_empty() => self
                .stored(load_units(&self.conn))?
                .into_iter()
                .filter(|unit| {
                    previous.iter().all(|(name, old)| {
                        kept.contains(name) || !unit.scopes.keys().all(|v| old.contains_key(v))
                    }) && self
                        .schema
                        .tables
                        .iter()
                        .all(|table| kept.contains(&table.name) || !covers(table, &unit.scopes))
                })
                .map(|unit| unit.id)
                .collect(),
            _ => BTreeSet::new(),
        };
        // §7.4.3 restriction: an active unit that is not kept and whose rows
        // of a kept table are complete through a cursor C (its restriction's,
        // its post-bootstrap P, or the replica cursor it is live under)
        // bootstraps only its other covered tables and joins at C.
        let restrictions = if capture {
            let replica = self.stored(replica_cursor(&self.conn))?;
            let mut restrictions = BTreeMap::new();
            for unit in self.stored(load_units(&self.conn))? {
                if keep_units.contains(&unit.id) || unit.status != UnitStatus::Active {
                    continue;
                }
                let cursor = match (&unit.restriction, unit.cursor) {
                    (Some(restriction), _) => restriction.cursor,
                    (None, Some(cursor)) if cursor >= 0 && unit.bootstrap_state.is_none() => cursor,
                    (None, None) if replica >= 0 => replica,
                    _ => continue,
                };
                let covered: Vec<&String> = self
                    .schema
                    .tables
                    .iter()
                    .filter(|table| covers(table, &unit.scopes))
                    .map(|table| &table.name)
                    .collect();
                let mut tables: Vec<String> = covered
                    .iter()
                    .filter(|name| {
                        !kept.contains(**name)
                            || unit
                                .restriction
                                .as_ref()
                                .is_some_and(|restriction| restriction.tables.contains(name))
                    })
                    .map(|name| (*name).clone())
                    .collect();
                if tables.is_empty() || tables.len() == covered.len() {
                    continue;
                }
                tables.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
                restrictions.insert(unit.id, UnitRestriction { cursor, tables });
            }
            Some(restrictions)
        } else {
            None
        };
        reset_units(&self.conn, &keep_units, restrictions.as_ref())
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        // The stop state is over: this client now ships a servable schema.
        self.stopped = false;
        self.schema_floor = None;
        self.delete_meta(SCHEMA_FLOOR_KEY)?;
        // Rewrite the marker LAST so a crash mid-reset re-runs the reset.
        self.persist_schema_version()?;
        self.save_unit_scope_schema()?;
        // §7.1/§7.4.4: the previous-version capture and audit above saw the
        // original pending intent; the synced tables now carry the new schema, so
        // recover intrinsically codec-invalid persisted values here, before the
        // final replay. A pending upsert that names a column the new schema
        // removed stays pending for the send-time `drop_incompatible_outbox`
        // prepass. The reset wrapper snapshots and restores the outbox,
        // rejections, and change queues, so a failed commit rolls this recovery
        // back with the rest of the reset.
        // §7.4.4: the enclosing reset observation owns the publication, so the
        // recovery contributes its rejection, outcome, and table domains to it.
        self.drop_unencodable_outbox(false, Some(batch))?;
        // A recreated table without intent is empty in both halves, and a
        // kept one without intent already shows its base rows.
        self.rebuild_intent_overlay()
    }

    pub fn schema_floor(&self) -> Option<&SchemaFloor> {
        self.schema_floor.as_ref()
    }

    pub(super) fn set_schema_floor(&mut self, next: Option<SchemaFloor>) -> Result<(), String> {
        if self.schema_floor == next {
            return Ok(());
        }
        self.begin_observation("syncular_schema_floor")?;
        let rollback = self.capture();
        self.stopped = next.is_some();
        self.schema_floor = next;
        let persisted = match &self.schema_floor {
            Some(floor) => serde_json::to_string(floor)
                .map_err(|error| error.to_string())
                .and_then(|json| self.set_meta(SCHEMA_FLOOR_KEY, &json)),
            None => self.delete_meta(SCHEMA_FLOOR_KEY),
        };
        let batch = ChangeAccumulator {
            status: true,
            ..ChangeAccumulator::default()
        };
        if let Err(error) =
            persisted.and_then(|()| self.finish_observation("syncular_schema_floor", batch))
        {
            self.rollback_observation("syncular_schema_floor");
            self.restore(rollback);
            return Err(error);
        }
        Ok(())
    }

    pub(super) fn set_upgrading(&mut self, value: bool) {
        if self.upgrading == value {
            return;
        }
        if self.begin_observation("syncular_upgrading").is_err() {
            return;
        }
        self.upgrading = value;
        self.upgrade_kept_tables &= value;
        let batch = ChangeAccumulator {
            status: true,
            ..ChangeAccumulator::default()
        };
        if self
            .finish_observation("syncular_upgrading", batch)
            .is_err()
        {
            self.rollback_observation("syncular_upgrading");
        }
    }
}
