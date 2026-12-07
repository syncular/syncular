use super::diagnostics::MAX_DIAGNOSTIC_DOMAINS;
use super::outbox::{FailedCommit, OutboxCommit};
use super::storage::{
    base_table, quote_ident, row_id_predicate, visible_table, LOCAL_REVISION_KEY,
};
use super::{Shared, SyncClient};
use crate::api::{
    ClientChangeBatch, ConflictRecord, DiagnosticLastChange, LeaseState, QueryReadFailure,
    RejectionRecord, SchemaFloor, TableChange, WindowChange,
};
#[cfg(feature = "bench-internals")]
use crate::bench::Phase;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

#[derive(Default)]
pub(super) struct ChangeAccumulator {
    /// None means table-wide; Some is the exact scoped domain.
    pub(super) tables: BTreeMap<String, Option<BTreeSet<String>>>,
    pub(super) windows: BTreeMap<String, BTreeSet<String>>,
    pub(super) status: bool,
    pub(super) conflicts: bool,
    pub(super) rejections: bool,
    pub(super) outcomes: bool,
}

impl ChangeAccumulator {
    pub(super) fn table(&mut self, table: &str) {
        self.tables.insert(table.to_owned(), None);
    }

    pub(super) fn scope(&mut self, table: &str, key: String) {
        match self.tables.get_mut(table) {
            Some(None) => {}
            Some(Some(keys)) => {
                keys.insert(key);
            }
            None => {
                self.tables
                    .insert(table.to_owned(), Some(BTreeSet::from([key])));
            }
        }
    }

    pub(super) fn window(&mut self, base_key: &str, value: &str) {
        self.windows
            .entry(base_key.to_owned())
            .or_default()
            .insert(value.to_owned());
    }

    fn touched(&self) -> bool {
        !self.tables.is_empty()
            || !self.windows.is_empty()
            || self.status
            || self.conflicts
            || self.rejections
            || self.outcomes
    }
}

/// The in-memory mirrors of durable state, captured before a local
/// transaction and restored when it rolls back. Queues only grow inside a
/// transaction, so their lengths suffice.
#[derive(Debug, Clone)]
pub(super) struct Rollback {
    outbox: Shared<Vec<Arc<OutboxCommit>>>,
    failed_commits: Shared<Vec<FailedCommit>>,
    conflicts: Shared<Vec<ConflictRecord>>,
    rejections: Shared<Vec<RejectionRecord>>,
    schema_floor: Option<SchemaFloor>,
    lease_state: Option<LeaseState>,
    stopped: bool,
    upgrading: bool,
    upgrade_kept_tables: bool,
    pub(super) sync_needed: bool,
    active_round: Option<(uuid::Uuid, i64, u64)>,
    overlay_dirty: Option<BTreeSet<String>>,
    transport_gate: crate::TransportGate,
    transport_epoch: u64,
    change_queue: usize,
    projection_pending_queue: usize,
    sync_intent_queue: usize,
    last_change: Option<DiagnosticLastChange>,
}

/// SPEC §1.4 rule 4: the frames and blocks of one response share one local
/// write transaction of at most `COALESCED_APPLY_ROWS` rows. The in-memory
/// state captured at its `BEGIN` is restored when its `COMMIT` fails.
pub(super) struct CoalescedApply {
    rows: usize,
    rollback: Rollback,
}

const COALESCED_APPLY_ROWS: usize = 1024;

impl SyncClient {
    pub fn drain_change_batches(&mut self) -> Vec<ClientChangeBatch> {
        self.change_queue.drain(..).collect()
    }

    pub(super) fn begin_observation(&self, name: &str) -> Result<(), String> {
        if let Some(failure) = &self.coalesced_failure {
            return Err(failure.clone());
        }
        // SQLite rolls a whole transaction back on some I/O and capacity
        // errors; later frames must not commit on their own after that.
        if self.coalesced.is_some() && self.conn.is_autocommit() {
            return Err("the coalesced apply transaction was rolled back".to_owned());
        }
        self.conn
            .execute_batch(&format!("SAVEPOINT {name}"))
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))
    }

    /// SPEC §1.4 rule 4: open a coalesced apply transaction unless a caller
    /// already owns one.
    pub(super) fn begin_coalesced_apply(&mut self) -> Result<(), String> {
        if self.coalesced.is_some() || !self.conn.is_autocommit() {
            return Ok(());
        }
        self.conn
            .execute_batch("BEGIN")
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        self.coalesced = Some(CoalescedApply {
            rows: 0,
            rollback: self.capture(),
        });
        Ok(())
    }

    pub(super) fn capture(&self) -> Rollback {
        Rollback {
            outbox: self.outbox.clone(),
            failed_commits: self.failed_commits.clone(),
            conflicts: self.conflicts.clone(),
            rejections: self.rejections.clone(),
            schema_floor: self.schema_floor.clone(),
            lease_state: self.lease_state.clone(),
            stopped: self.stopped,
            upgrading: self.upgrading,
            upgrade_kept_tables: self.upgrade_kept_tables,
            sync_needed: self.sync_needed,
            active_round: self.active_round,
            overlay_dirty: self.overlay_dirty.snapshot(),
            transport_gate: self.transport_gate.clone(),
            transport_epoch: self.transport_epoch,
            change_queue: self.change_queue.len(),
            projection_pending_queue: self.projection_pending_queue.len(),
            sync_intent_queue: self.sync_intent_queue.len(),
            last_change: self.last_change.clone(),
        }
    }

    pub(super) fn restore(&mut self, rollback: Rollback) {
        self.outbox = rollback.outbox;
        self.failed_commits = rollback.failed_commits;
        self.conflicts = rollback.conflicts;
        self.rejections = rollback.rejections;
        self.schema_floor = rollback.schema_floor;
        self.lease_state = rollback.lease_state;
        self.stopped = rollback.stopped;
        self.upgrading = rollback.upgrading;
        self.upgrade_kept_tables = rollback.upgrade_kept_tables;
        self.sync_needed = rollback.sync_needed;
        self.active_round = rollback.active_round;
        self.transport_gate = rollback.transport_gate;
        self.transport_epoch = rollback.transport_epoch;
        self.overlay_dirty.restore(rollback.overlay_dirty);
        self.change_queue.truncate(rollback.change_queue);
        self.projection_pending_queue
            .truncate(rollback.projection_pending_queue);
        self.sync_intent_queue.truncate(rollback.sync_intent_queue);
        self.last_change = rollback.last_change;
    }

    /// Account the rows of the next frame or block. A unit that would take the
    /// coalesced transaction past the bound commits the earlier units first.
    pub(super) fn coalesce_unit(&mut self, rows: usize) -> Result<(), String> {
        let Some(open) = &self.coalesced else {
            return Ok(());
        };
        if open.rows > 0 && open.rows + rows > COALESCED_APPLY_ROWS {
            self.commit_coalesced_apply()?;
            self.begin_coalesced_apply()?;
        }
        if let Some(open) = &mut self.coalesced {
            open.rows += rows;
        }
        Ok(())
    }

    /// COMMIT the coalesced transaction. A failed COMMIT rolls every coalesced
    /// frame back, restores the in-memory state of its `BEGIN`, drops the
    /// change batches and sync intents queued since, and fails the rest of the
    /// response.
    pub(super) fn commit_coalesced_apply(&mut self) -> Result<(), String> {
        let Some(open) = self.coalesced.take() else {
            return Ok(());
        };
        let committed = if self.conn.is_autocommit() {
            Err("the coalesced apply transaction was rolled back".to_owned())
        } else {
            self.collect_projection_pending().and_then(|pending| {
                self.stored(self.conn.execute_batch("COMMIT"))?;
                self.projection_pending_queue.extend(pending);
                Ok(())
            })
        };
        let Err(error) = committed else {
            return Ok(());
        };
        if !self.conn.is_autocommit() {
            if let Err(rollback) = self.conn.execute_batch("ROLLBACK") {
                let _ = Self::sqlite_failure(&self.storage_failure, rollback);
            }
        }
        self.restore(open.rollback);
        self.coalesced_failure = Some(error.clone());
        Err(error)
    }

    /// End the response's coalescing: COMMIT what is open and clear a failure.
    pub(super) fn finish_coalesced_apply(&mut self) -> Result<(), String> {
        let committed = self.commit_coalesced_apply();
        match self.coalesced_failure.take() {
            Some(failure) => Err(failure),
            None => committed,
        }
    }

    pub(super) fn rollback_observation(&self, name: &str) {
        if let Err(error) = self
            .conn
            .execute_batch(&format!("ROLLBACK TO {name}; RELEASE {name}"))
        {
            if let Some(failure) = self.storage_failure.borrow_mut().as_mut() {
                if failure.rollback_failure.is_none() {
                    failure.rollback_failure = Some(Box::new(QueryReadFailure::from(error)));
                }
            }
        }
    }

    pub(super) fn finish_observation(
        &mut self,
        name: &str,
        mut batch: ChangeAccumulator,
    ) -> Result<(), String> {
        #[cfg(feature = "bench-internals")]
        let _phase = self.benchmark_phases.start(Phase::ObservationCommit);
        // §8.8: an acknowledged boundary ends a `through` gate.
        if matches!(self.transport_gate, crate::TransportGate::Through(_))
            && self.pushable_commits() == 0
        {
            self.move_transport_gate(crate::TransportGate::Pull);
        }
        for table in &self.schema.tables {
            for projection in &table.local_projections {
                if batch.tables.contains_key(&table.name)
                    || projection
                        .dependencies
                        .iter()
                        .any(|dep| batch.tables.contains_key(&dep.table))
                {
                    batch.table(&projection.name);
                }
            }
        }
        if self.failed_commits.iter().any(|(commit, _)| {
            commit
                .ops
                .iter()
                .any(|operation| batch.tables.contains_key(&operation.table))
        }) {
            batch.outcomes = true;
        }
        let projection_pending = if self.coalesced.is_none() && !self.opening_replica {
            self.collect_projection_pending()?
        } else {
            Vec::new()
        };
        if !batch.touched() {
            self.conn
                .execute_batch(&format!("RELEASE {name}"))
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            self.projection_pending_queue.extend(projection_pending);
            return Ok(());
        }
        let revision = self
            .local_revision()?
            .checked_add(1)
            .ok_or_else(|| "local revision exhausted u64".to_owned())?;
        self.conn
            .execute(
                "INSERT OR REPLACE INTO _syncular_meta(key, value) VALUES (?1, ?2)",
                rusqlite::params![LOCAL_REVISION_KEY, revision.to_string()],
            )
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        let status = batch.status.then(|| self.status_snapshot());
        let event = ClientChangeBatch {
            revision: revision.to_string(),
            tables: batch
                .tables
                .into_iter()
                .map(|(table, scope_keys)| TableChange {
                    table,
                    scope_keys: scope_keys.map(|keys| keys.into_iter().collect()),
                })
                .collect(),
            windows: batch
                .windows
                .into_iter()
                .map(|(base_key, units)| WindowChange {
                    base_key,
                    units: units.into_iter().collect(),
                })
                .collect(),
            status,
            conflicts_changed: batch.conflicts,
            rejections_changed: batch.rejections,
            outcomes_changed: batch.outcomes,
            applied_commits: Vec::new(),
        };
        self.conn
            .execute_batch(&format!("RELEASE {name}"))
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        let mut diagnostic_tables = event
            .tables
            .iter()
            .map(|entry| entry.table.clone())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect::<Vec<_>>();
        // §7.6: the selected variables of the changed window bases.
        let mut diagnostic_windows = event
            .windows
            .iter()
            .map(|entry| {
                entry
                    .base_key
                    .split('\0')
                    .next()
                    .unwrap_or_default()
                    .to_owned()
            })
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect::<Vec<_>>();
        let domains_truncated = diagnostic_tables.len() > MAX_DIAGNOSTIC_DOMAINS
            || diagnostic_windows.len() > MAX_DIAGNOSTIC_DOMAINS;
        diagnostic_tables.truncate(MAX_DIAGNOSTIC_DOMAINS);
        diagnostic_windows.truncate(MAX_DIAGNOSTIC_DOMAINS);
        self.last_change = Some(DiagnosticLastChange {
            revision: event.revision.clone(),
            recorded_at_ms: self.clock_now_ms(),
            tables: diagnostic_tables,
            windows: diagnostic_windows,
            domains_truncated,
            status_changed: event.status.is_some(),
            conflicts_changed: event.conflicts_changed,
            rejections_changed: event.rejections_changed,
            outcomes_changed: event.outcomes_changed,
        });
        self.change_queue.push_back(event);
        self.projection_pending_queue.extend(projection_pending);
        Ok(())
    }

    pub(super) fn record_scope_map(
        &self,
        batch: &mut ChangeAccumulator,
        table_name: &str,
        scopes: &[(String, Vec<String>)],
    ) {
        let Some(table) = self.schema.table(table_name) else {
            return;
        };
        // A bulk scoped delete whose map leaves a declared variable unnamed
        // cannot list the deleted rows' keys for it: the change is table-wide.
        if table.scope_variables.iter().any(|scope| {
            !scopes
                .iter()
                .any(|(variable, _)| *variable == scope.variable)
        }) {
            batch.table(table_name);
            return;
        }
        for (variable, values) in scopes {
            let Some(scope) = table
                .scope_variables
                .iter()
                .find(|scope| &scope.variable == variable)
            else {
                continue;
            };
            for value in values {
                batch.scope(table_name, format!("{}:{value}", scope.prefix));
            }
        }
    }

    /// Record a row's current scope keys from the base or visible table.
    pub(super) fn record_row_scopes(
        &self,
        batch: &mut ChangeAccumulator,
        table_name: &str,
        row_id: &str,
        base: bool,
    ) -> bool {
        let Some(table) = self.schema.table(table_name) else {
            return false;
        };
        if table.scope_variables.is_empty() {
            return false;
        }
        let columns = table
            .scope_variables
            .iter()
            .map(|scope| quote_ident(&scope.column))
            .collect::<Vec<_>>()
            .join(", ");
        let full_table = if base {
            base_table(table_name)
        } else {
            visible_table(table_name)
        };
        let sql = format!(
            "SELECT {columns} FROM {full_table} WHERE {} LIMIT 1",
            row_id_predicate(table)
        );
        let Ok(mut stmt) = self.conn.prepare_cached(&sql) else {
            return false;
        };
        let values = stmt.query_row(rusqlite::params![row_id], |row| {
            let mut values = Vec::with_capacity(table.scope_variables.len());
            for index in 0..table.scope_variables.len() {
                values.push(row.get::<_, Option<String>>(index)?);
            }
            Ok(values)
        });
        let Ok(values) = values else {
            return false;
        };
        let mut recorded = false;
        for (scope, value) in table.scope_variables.iter().zip(values) {
            if let Some(value) = value {
                batch.scope(table_name, format!("{}:{value}", scope.prefix));
                recorded = true;
            }
        }
        recorded
    }
}
