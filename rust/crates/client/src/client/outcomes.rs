use super::local_data::MAX_JS_SAFE_INTEGER;
use super::observation::ChangeAccumulator;
use super::outbox::{invalid_authoring, OutboxCommit, OutboxOp};
use super::snapshots::{json_param_to_sql, snapshot_read_connection, SnapshotReadRequest};
use super::storage::{
    base_table, owned_sql_value, quote_ident, sql_ref_to_json, visible_table, RowParam,
    OUTBOX_ID_KEY,
};
use super::windows::{covers, load_units, pair_scopes};
use super::{SyncClient, LOG_EPOCH_KEY};
use crate::api::{
    ClientError, CommitDelivery, CommitOperation, CommitOperationOutcome, CommitOutcome,
    CommitOutcomeQuery, CommitOutcomeResolution, CommitOutcomeStatus, ConflictRecord,
    CurrentBaseProof, CurrentBaseProofReason, Mutation, RealtimePolicy, RealtimeState,
    RejectionDetails, RejectionRecord, ResolveCommitOutcomeInput, RetainedCommitRow,
    RetainedUniqueConflict, SchemaFloor, SyncIntent, SyncOutcome, SyncReport, UnitCatchup,
    UnitRecord, REALTIME_UNAVAILABLE_CODE,
};
use crate::schema::TableSchema;
use crate::transport::{Transport, TransportError};
use crate::values::{
    column_value_to_json, decode_row_bytes, json_to_column_value, render_row_id_json,
};
use rusqlite::OptionalExtension;
use serde_json::{json, Map, Value};
use ssp2::decode::WIRE_VERSION;
use ssp2::model::{Frame, Message, MsgKind, OpResult, PushStatus};
use ssp2::segment::Row;
use ssp2::{decode_message, encode_message};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

pub(super) const REPLACEMENT_PENDING: &str =
    "client.replacement_pending: the outcome has a pending replacement";
/// §7.2.2 client-local code: a pending replacement was not written.
const REPLACEMENT_REFUSED_CODE: &str = "sync.replacement_refused";
/// §7.2.1/§7.2.3 client-local journal result of a replaced commit's operations.
const COMMIT_REPLACED_CODE: &str = "client.commit_replaced";

/// Internal state for hosts that perform network I/O outside the client owner.
#[doc(hidden)]
#[derive(Clone)]
pub struct CurrentBasePreparation {
    client_commit_id: String,
    sequence: i64,
    /// §7.2.2: the pending replacement a drive evaluates; `None` for
    /// `proveCurrentBase`.
    pub(super) replacement: Option<String>,
    units: Vec<UnitRecord>,
    transport_epoch: u64,
    registration_epoch: u64,
    security_epoch: u64,
}

/// A §6.12 fence round that [`SyncClient::prepare_pending_commit_replacement`]
/// prepared on the owner. Send [`PreparedFenceRound::request_bytes`] as a sync
/// request (over the realtime socket when [`PreparedFenceRound::realtime`] is
/// set) and hand the reply to [`SyncClient::apply_fence_round`]; a host with a
/// blocking [`Transport`] calls [`PreparedFenceRound::exchange`].
pub struct PreparedFenceRound {
    id: uuid::Uuid,
    client_commit_id: String,
    replacement_client_commit_id: String,
    operations: Vec<OutboxOp>,
    request: Vec<u8>,
    realtime: bool,
}

impl PreparedFenceRound {
    pub fn request_bytes(&self) -> &[u8] {
        &self.request
    }

    pub fn realtime(&self) -> bool {
        self.realtime
    }

    /// Send the request without accessing client state.
    pub fn exchange(&self, transport: &mut dyn Transport) -> Result<Vec<u8>, TransportError> {
        if self.realtime {
            transport.realtime_sync(&self.request)
        } else {
            transport.sync(&self.request)
        }
    }
}

pub(super) struct StoredCommitOutcomeRow {
    sequence: i64,
    client_commit_id: String,
    status: String,
    recorded_at_ms: i64,
    results_json: String,
    operations_json: Option<String>,
    resolution: String,
    resolved_at_ms: Option<i64>,
    replacement_client_commit_id: Option<String>,
}

impl StoredCommitOutcomeRow {
    pub(super) fn from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            sequence: row.get(0)?,
            client_commit_id: row.get(1)?,
            status: row.get(2)?,
            recorded_at_ms: row.get(3)?,
            results_json: row.get(4)?,
            operations_json: row.get(5)?,
            resolution: row.get(6)?,
            resolved_at_ms: row.get(7)?,
            replacement_client_commit_id: row.get(8)?,
        })
    }
}

pub(super) fn is_local_operation_code_like(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.first().is_some_and(u8::is_ascii_alphanumeric)
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(*byte, b'.' | b'_' | b':' | b'-'))
}

impl SyncClient {
    fn outcome_status_name(status: CommitOutcomeStatus) -> &'static str {
        match status {
            CommitOutcomeStatus::Applied => "applied",
            CommitOutcomeStatus::Cached => "cached",
            CommitOutcomeStatus::Conflict => "conflict",
            // §7.2.1: a replaced commit is stored as a decided rejection.
            CommitOutcomeStatus::Rejected | CommitOutcomeStatus::Replaced => "rejected",
        }
    }

    fn outcome_resolution_name(resolution: CommitOutcomeResolution) -> &'static str {
        match resolution {
            CommitOutcomeResolution::Active => "active",
            CommitOutcomeResolution::ResolvedKeepServer => "resolved_keep_server",
            CommitOutcomeResolution::Superseded => "superseded",
            CommitOutcomeResolution::Dismissed => "dismissed",
        }
    }

    fn parse_outcome_status(value: &str) -> Result<CommitOutcomeStatus, String> {
        match value {
            "applied" => Ok(CommitOutcomeStatus::Applied),
            "cached" => Ok(CommitOutcomeStatus::Cached),
            "conflict" => Ok(CommitOutcomeStatus::Conflict),
            "rejected" => Ok(CommitOutcomeStatus::Rejected),
            _ => Err(format!("invalid persisted commit outcome status {value:?}")),
        }
    }

    fn parse_outcome_resolution(value: &str) -> Result<CommitOutcomeResolution, String> {
        match value {
            "active" => Ok(CommitOutcomeResolution::Active),
            "resolved_keep_server" => Ok(CommitOutcomeResolution::ResolvedKeepServer),
            "superseded" => Ok(CommitOutcomeResolution::Superseded),
            "dismissed" => Ok(CommitOutcomeResolution::Dismissed),
            _ => Err(format!(
                "invalid persisted commit outcome resolution {value:?}"
            )),
        }
    }

    pub(super) fn persist_commit_outcome(
        &self,
        client_commit_id: &str,
        status: CommitOutcomeStatus,
        results: &[CommitOperationOutcome],
        operations: Option<&[OutboxOp]>,
    ) -> Result<(), String> {
        let results_json = serde_json::to_string(results).map_err(|error| error.to_string())?;
        let operations_json = operations
            .map(|items| {
                serde_json::to_string(&items.iter().map(CommitOperation::from).collect::<Vec<_>>())
            })
            .transpose()
            .map_err(|error| error.to_string())?;
        self.conn
            .execute(
                "INSERT INTO _syncular_commit_outcomes (
                   client_commit_id, status, recorded_at_ms, results_json,
                   operations_json, resolution
                 ) VALUES (?1, ?2, ?3, ?4, ?5, 'active')",
                rusqlite::params![
                    client_commit_id,
                    Self::outcome_status_name(status),
                    self.clock_now_ms(),
                    results_json,
                    operations_json
                ],
            )
            .map(|_| ())
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))
    }

    /// §7.2.1: the one predicate for a replaced commit: a rejection whose
    /// every result is `client.commit_replaced` and that names its replacement.
    fn is_replaced(outcome: &CommitOutcome) -> bool {
        outcome.status == CommitOutcomeStatus::Rejected
            && outcome.replacement_client_commit_id.is_some()
            && !outcome.results.is_empty()
            && outcome.results.iter().all(|result| {
                matches!(result, CommitOperationOutcome::Error { rejection }
                    if rejection.code == COMMIT_REPLACED_CODE)
            })
    }

    /// §7.2.1: `commitOutcomes` and `commitDelivery` report a replaced
    /// commit as `replaced`; every other journal surface reads the rejection.
    pub(super) fn reported_outcome(mut outcome: CommitOutcome) -> CommitOutcome {
        if Self::is_replaced(&outcome) {
            outcome.status = CommitOutcomeStatus::Replaced;
        }
        outcome
    }

    pub(super) fn outcome_from_row(row: StoredCommitOutcomeRow) -> Result<CommitOutcome, String> {
        let StoredCommitOutcomeRow {
            sequence,
            client_commit_id,
            status,
            recorded_at_ms,
            results_json,
            operations_json,
            resolution,
            resolved_at_ms,
            replacement_client_commit_id,
        } = row;
        if sequence.unsigned_abs() > MAX_JS_SAFE_INTEGER
            || recorded_at_ms.unsigned_abs() > MAX_JS_SAFE_INTEGER
            || resolved_at_ms.is_some_and(|value| value.unsigned_abs() > MAX_JS_SAFE_INTEGER)
        {
            return Err("sync.local_corrupt: persisted commit outcome is invalid".to_owned());
        }
        let invalid = || "sync.local_corrupt: persisted commit outcome is invalid".to_owned();
        let stored: Vec<Value> = serde_json::from_str(&results_json).map_err(|_| invalid())?;
        for result in &stored {
            let nested = match result.get("status").and_then(Value::as_str) {
                Some("conflict") => result.get("conflict"),
                Some("error") => result.get("rejection"),
                _ => None,
            };
            if nested
                .and_then(|record| record.get("operation"))
                .is_some_and(|op| !Self::stored_operation_is_representable(op))
                || (result.get("status").and_then(Value::as_str) == Some("conflict")
                    && nested
                        .and_then(|record| record.get("serverRow"))
                        .is_some_and(|row| !Self::stored_row_is_representable(row)))
            {
                return Err(invalid());
            }
        }
        let results: Vec<CommitOperationOutcome> =
            serde_json::from_value(Value::Array(stored)).map_err(|_| invalid())?;
        let has_conflict = results
            .iter()
            .any(|result| matches!(result, CommitOperationOutcome::Conflict { .. }));
        let has_error = results
            .iter()
            .any(|result| matches!(result, CommitOperationOutcome::Error { .. }));
        let status = Self::parse_outcome_status(&status).map_err(|_| invalid())?;
        let redacted = results.is_empty() && operations_json.is_none();
        if match status {
            CommitOutcomeStatus::Applied | CommitOutcomeStatus::Cached => has_conflict || has_error,
            CommitOutcomeStatus::Replaced => true,
            CommitOutcomeStatus::Conflict => !(has_conflict || redacted),
            CommitOutcomeStatus::Rejected => has_conflict || !(has_error || redacted),
        } {
            return Err(invalid());
        }
        let operations: Option<Vec<CommitOperation>> = operations_json
            .map(|raw| {
                let stored: Vec<Value> = serde_json::from_str(&raw).map_err(|_| invalid())?;
                if !stored.iter().all(Self::stored_operation_is_representable) {
                    return Err(invalid());
                }
                serde_json::from_value(Value::Array(stored)).map_err(|_| invalid())
            })
            .transpose()?;
        for result in &results {
            match result {
                CommitOperationOutcome::Conflict { conflict }
                    if conflict.server_version.unsigned_abs() > MAX_JS_SAFE_INTEGER =>
                {
                    return Err("sync.local_corrupt: persisted commit outcome is invalid".to_owned())
                }
                CommitOperationOutcome::Error { rejection } => {
                    if let Some(details) = &rejection.details {
                        let encoded = serde_json::to_string(details).map_err(|_| {
                            "sync.local_corrupt: persisted commit outcome is invalid".to_owned()
                        })?;
                        RejectionDetails::parse(&encoded).map_err(|_| {
                            "sync.local_corrupt: persisted commit outcome is invalid".to_owned()
                        })?;
                    }
                }
                _ => {}
            }
        }
        Ok(CommitOutcome {
            sequence,
            client_commit_id,
            status,
            recorded_at_ms,
            results,
            operations,
            retained_rows: None,
            resolution: Self::parse_outcome_resolution(&resolution)?,
            resolved_at_ms,
            replacement_client_commit_id,
        })
    }

    /// Resolve declared unique keys through SQLite, including affinity and NULL semantics.
    pub(super) fn unique_conflicts(
        &self,
        table: &TableSchema,
        values: &Map<String, Value>,
        base: bool,
    ) -> Result<Vec<RetainedUniqueConflict>, String> {
        let source = if base {
            base_table(&table.name)
        } else {
            visible_table(&table.name)
        };
        let mut conflicts = Vec::new();
        for index in table.indexes.iter().filter(|index| index.unique) {
            let mut params = vec![json_param_to_sql(
                values.get(&table.primary_key).ok_or("sync.local_corrupt")?,
            )?];
            for name in &index.columns {
                let column = table
                    .columns
                    .iter()
                    .find(|column| column.name == *name)
                    .ok_or("sync.local_corrupt")?;
                let cell = json_to_column_value(column, values.get(name))?;
                params.push(owned_sql_value(RowParam::Cell(&cell))?);
            }
            let sql = format!(
                "SELECT * FROM {source} WHERE {} != ? AND {}",
                quote_ident(&table.primary_key),
                index
                    .columns
                    .iter()
                    .map(|column| format!("{} = ?", quote_ident(column)))
                    .collect::<Vec<_>>()
                    .join(" AND ")
            );
            let mut statement = self
                .conn
                .prepare_cached(&sql)
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            let records = statement
                .query_map(rusqlite::params_from_iter(params), |record| {
                    let values = table
                        .columns
                        .iter()
                        .enumerate()
                        .map(|(index, column)| {
                            let value = sql_ref_to_json(column, record.get_ref(index)?);
                            json_to_column_value(column, Some(&value)).map_err(|message| {
                                rusqlite::Error::ToSqlConversionFailure(message.into())
                            })
                        })
                        .collect::<Result<Row, _>>()?;
                    Ok((values, record.get::<_, i64>(table.columns.len())?))
                })
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            for record in records {
                let (row, version) =
                    record.map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
                let row_id = render_row_id_json(Some(&column_value_to_json(&row[table.pk_index])))?;
                conflicts.push(RetainedUniqueConflict {
                    index: index.name.clone(),
                    columns: index.columns.clone(),
                    row_id,
                    server_row: table
                        .columns
                        .iter()
                        .zip(&row)
                        .map(|(column, value)| (column.name.clone(), column_value_to_json(value)))
                        .collect(),
                    server_version: version,
                });
            }
        }
        Ok(conflicts)
    }

    pub(super) fn attach_retained_rows(
        &self,
        mut outcome: CommitOutcome,
    ) -> Result<CommitOutcome, String> {
        if let Some((commit, initial)) = self
            .failed_commits
            .iter()
            .find(|(commit, _)| commit.client_commit_id == outcome.client_commit_id)
        {
            let mut rows = Vec::new();
            for operation in &commit.ops {
                // A table the current schema removed has no rows to retain.
                let Some(table) = self.schema.table(&operation.table) else {
                    continue;
                };
                let key =
                    serde_json::to_string(&(operation.table.clone(), operation.row_id.clone()))
                        .map_err(|_| "sync.local_corrupt".to_owned())?;
                let base = self.stored_row(table, &operation.row_id, true)?;
                rows.push(RetainedCommitRow {
                    table: operation.table.clone(),
                    row_id: operation.row_id.clone(),
                    unique_conflicts: if operation.upsert {
                        self.unique_conflicts(
                            table,
                            initial
                                .get(&key)
                                .and_then(Value::as_object)
                                .or(operation.values.as_ref())
                                .ok_or("sync.local_corrupt")?,
                            true,
                        )?
                    } else {
                        Vec::new()
                    },
                    local_row: if operation.upsert {
                        initial
                            .get(&key)
                            .and_then(Value::as_object)
                            .cloned()
                            .or_else(|| operation.values.clone())
                    } else {
                        None
                    },
                    server_row: base.as_ref().map(|(values, _)| {
                        table
                            .columns
                            .iter()
                            .zip(values)
                            .map(|(column, value)| {
                                (column.name.clone(), column_value_to_json(value))
                            })
                            .collect()
                    }),
                    server_version: base.map(|(_, version)| version),
                });
            }
            outcome.retained_rows = Some(rows);
        }
        Ok(outcome)
    }

    pub(super) fn commit_outcome(
        &self,
        client_commit_id: &str,
    ) -> Result<Option<CommitOutcome>, String> {
        let row = self
            .conn
            .query_row(
                "SELECT seq, client_commit_id, status, recorded_at_ms, results_json, operations_json,
                        resolution, resolved_at_ms, replacement_client_commit_id
                   FROM _syncular_commit_outcomes WHERE client_commit_id = ?1",
                rusqlite::params![client_commit_id],
                |row| {
                    Ok(StoredCommitOutcomeRow {
                        sequence: row.get(0)?,
                        client_commit_id: row.get(1)?,
                        status: row.get(2)?,
                        recorded_at_ms: row.get(3)?,
                        results_json: row.get(4)?,
                        operations_json: row.get(5)?,
                        resolution: row.get(6)?,
                        resolved_at_ms: row.get(7)?,
                        replacement_client_commit_id: row.get(8)?,
                    })
                },
            )
            .optional()
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        row.map(|row| self.attach_retained_rows(Self::outcome_from_row(row)?))
            .transpose()
    }

    /// Internal host step. The host must run its idle drive before finishing.
    #[doc(hidden)]
    pub fn prepare_current_base(
        &self,
        client_commit_id: &str,
        sequence: i64,
    ) -> Result<CurrentBasePreparation, CurrentBaseProof> {
        let outcome = self
            .commit_outcome(client_commit_id)
            .map_err(|_| CurrentBaseProof::failure(CurrentBaseProofReason::SnapshotFailed))?;
        let valid = outcome.as_ref().is_some_and(|outcome| {
            outcome.sequence == sequence
                && outcome.resolution == CommitOutcomeResolution::Active
                && matches!(
                    outcome.status,
                    CommitOutcomeStatus::Conflict | CommitOutcomeStatus::Rejected
                )
                && outcome
                    .operations
                    .as_ref()
                    .zip(outcome.retained_rows.as_ref())
                    .is_some_and(|(operations, rows)| {
                        !rows.is_empty() && operations.len() == rows.len()
                    })
        });
        if !valid {
            return Err(CurrentBaseProof::failure(
                CurrentBaseProofReason::OutcomeUnavailable,
            ));
        }
        if self.transport_closed() {
            return Err(CurrentBaseProof::failure(CurrentBaseProofReason::Offline));
        }
        Ok(CurrentBasePreparation {
            client_commit_id: client_commit_id.to_owned(),
            sequence,
            replacement: None,
            units: load_units(&self.conn)
                .map_err(|_| CurrentBaseProof::failure(CurrentBaseProofReason::SnapshotFailed))?,
            transport_epoch: self.transport_epoch,
            registration_epoch: self.registration_epoch,
            security_epoch: self.security_epoch,
        })
    }

    /// Internal host step after the completed post-rejection idle drive.
    #[doc(hidden)]
    pub fn finish_current_base(
        &mut self,
        prepared: CurrentBasePreparation,
        drive: SyncOutcome,
    ) -> CurrentBaseProof {
        if self.transport_closed() || self.transport_epoch != prepared.transport_epoch {
            return CurrentBaseProof::failure(CurrentBaseProofReason::Offline);
        }
        if self.registration_epoch != prepared.registration_epoch {
            return CurrentBaseProof::failure(CurrentBaseProofReason::MissingCoverage);
        }
        if self.security_preflight || self.security_epoch != prepared.security_epoch {
            return CurrentBaseProof::failure(CurrentBaseProofReason::SyncFailed);
        }
        let report = match drive {
            SyncOutcome::Ok(report) => report,
            SyncOutcome::BudgetExhausted(_) => {
                return CurrentBaseProof::failure(CurrentBaseProofReason::BudgetExhausted)
            }
            _ => return CurrentBaseProof::failure(CurrentBaseProofReason::SyncFailed),
        };
        if report.schema_floor.is_some() {
            return CurrentBaseProof::failure(CurrentBaseProofReason::SchemaFloor);
        }
        if self
            .conn
            .execute_batch("SAVEPOINT syncular_base_proof")
            .is_err()
        {
            return CurrentBaseProof::failure(CurrentBaseProofReason::SnapshotFailed);
        }
        let proof = (|| {
            let snapshot = snapshot_read_connection(
                &self.conn,
                Some(&self.schema),
                &SnapshotReadRequest {
                    units: prepared.units.iter().map(|unit| unit.id.clone()).collect(),
                    commit_ids: vec![prepared.client_commit_id.clone()],
                    ..Default::default()
                },
            )
            .map_err(|_| CurrentBaseProofReason::SnapshotFailed)?;
            let current = self
                .commit_outcome(&prepared.client_commit_id)
                .map_err(|_| CurrentBaseProofReason::SnapshotFailed)?;
            let unavailable = if report.revoked.is_empty() {
                CurrentBaseProofReason::OutcomeUnavailable
            } else {
                CurrentBaseProofReason::Revoked
            };
            let Some(outcome) = current else {
                return Err(unavailable);
            };
            if !matches!(
                snapshot.deliveries.first(),
                Some(CommitDelivery::Known { .. })
            ) || outcome.sequence != prepared.sequence
                || outcome.resolution != CommitOutcomeResolution::Active
                || !matches!(
                    outcome.status,
                    CommitOutcomeStatus::Conflict | CommitOutcomeStatus::Rejected
                )
            {
                return Err(unavailable);
            }
            let (Some(operations), Some(rows)) = (outcome.operations, outcome.retained_rows) else {
                return Err(unavailable);
            };
            if rows.is_empty() || operations.len() != rows.len() {
                return Err(unavailable);
            }
            let after =
                load_units(&self.conn).map_err(|_| CurrentBaseProofReason::SnapshotFailed)?;
            let complete: HashSet<&str> = snapshot
                .units
                .iter()
                .filter_map(|unit| match unit {
                    UnitCatchup::Known {
                        id,
                        bootstrap_complete: true,
                        ..
                    } => Some(id.as_str()),
                    _ => None,
                })
                .collect();
            // A unit id names one scope map (§4.1), so the same id before and
            // after the drive is the same registration.
            let candidates: Vec<&UnitRecord> = after
                .iter()
                .filter(|unit| {
                    complete.contains(unit.id.as_str())
                        && prepared.units.iter().any(|before| before.id == unit.id)
                })
                .collect();
            let covered = |table_name: &str, row: &Map<String, Value>| {
                let Some(table) = self.schema.table(table_name) else {
                    return false;
                };
                candidates.iter().any(|unit| {
                    covers(table, &unit.scopes)
                        && pair_scopes(&unit.scopes, table_name, unit.echo.as_deref()).is_some_and(
                            |scopes| {
                                scopes.iter().all(|(variable, allowed)| {
                                    table
                                        .scope_column(variable)
                                        .and_then(|column| match row.get(column) {
                                            Some(Value::String(value)) => Some(value.clone()),
                                            Some(Value::Bool(value)) => Some(value.to_string()),
                                            Some(Value::Number(value)) => {
                                                value.as_f64().map(|number| {
                                                    ryu_js::Buffer::new()
                                                        .format_finite(number)
                                                        .to_owned()
                                                })
                                            }
                                            _ => None,
                                        })
                                        .is_some_and(|value| {
                                            !value.is_empty() && allowed.contains(&value)
                                        })
                                })
                            },
                        )
                })
            };
            for row in &rows {
                let Some(base) = row.server_row.as_ref().or(row.local_row.as_ref()) else {
                    return Err(if report.revoked.is_empty() {
                        CurrentBaseProofReason::MissingCoverage
                    } else {
                        CurrentBaseProofReason::Revoked
                    });
                };
                if !covered(&row.table, base)
                    || row
                        .unique_conflicts
                        .iter()
                        .any(|conflict| !covered(&row.table, &conflict.server_row))
                {
                    return Err(if report.revoked.is_empty() {
                        CurrentBaseProofReason::MissingCoverage
                    } else {
                        CurrentBaseProofReason::Revoked
                    });
                }
            }
            Ok(rows)
        })();
        if self
            .conn
            .execute_batch("RELEASE syncular_base_proof")
            .is_err()
        {
            return CurrentBaseProof::failure(CurrentBaseProofReason::SnapshotFailed);
        }
        match proof {
            Ok(rows) => CurrentBaseProof {
                proven: true,
                rows: Some(rows),
                reason: None,
            },
            Err(reason) => CurrentBaseProof::failure(reason),
        }
    }

    pub fn prove_current_base(
        &mut self,
        transport: &mut dyn Transport,
        client_commit_id: &str,
        sequence: i64,
        max_rounds: Option<u32>,
    ) -> CurrentBaseProof {
        let prepared = match self.prepare_current_base(client_commit_id, sequence) {
            Ok(prepared) => prepared,
            Err(proof) => return proof,
        };
        let drive = self.sync_until_idle(transport, max_rounds);
        self.finish_current_base(prepared, drive)
    }

    pub fn commit_outcomes(&self, query: CommitOutcomeQuery) -> Result<Vec<CommitOutcome>, String> {
        if query.limit == Some(0) {
            return Err("sync.invalid_request: commit outcome limit must be positive".to_owned());
        }
        let mut sql = String::from(
            "SELECT seq, client_commit_id, status, recorded_at_ms, results_json, operations_json,
                    resolution, resolved_at_ms, replacement_client_commit_id
               FROM _syncular_commit_outcomes",
        );
        if query.active_only {
            sql.push_str(" WHERE resolution = 'active' AND status IN ('conflict', 'rejected')");
        }
        sql.push_str(" ORDER BY seq DESC");
        if let Some(limit) = query.limit {
            sql.push_str(&format!(" LIMIT {limit}"));
        }
        let mut stmt = self
            .conn
            .prepare(&sql)
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        let rows = stmt
            .query_map([], |row| {
                Ok(StoredCommitOutcomeRow {
                    sequence: row.get(0)?,
                    client_commit_id: row.get(1)?,
                    status: row.get(2)?,
                    recorded_at_ms: row.get(3)?,
                    results_json: row.get(4)?,
                    operations_json: row.get(5)?,
                    resolution: row.get(6)?,
                    resolved_at_ms: row.get(7)?,
                    replacement_client_commit_id: row.get(8)?,
                })
            })
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        let mut outcomes = Vec::new();
        for row in rows {
            let row = row.map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            outcomes.push(Self::reported_outcome(
                self.attach_retained_rows(Self::outcome_from_row(row)?)?,
            ));
        }
        Ok(outcomes)
    }

    pub(super) fn prune_commit_outcomes(&self) -> Result<(), String> {
        #[cfg(test)]
        self.outcome_prune_count
            .set(self.outcome_prune_count.get() + 1);
        let max_entries = self.limits.outcome_retention_max_entries.unwrap_or(1_000);
        let count = self
            .conn
            .query_row(
                "SELECT COUNT(*) FROM _syncular_commit_outcomes",
                [],
                |row| row.get::<_, i64>(0),
            )
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?
            as usize;
        let excess = count.saturating_sub(max_entries);
        if excess == 0 {
            return Ok(());
        }
        let mut stmt = self
            .conn
            .prepare(
                "SELECT seq FROM _syncular_commit_outcomes
                  WHERE status IN ('applied', 'cached') OR resolution != 'active'
                  ORDER BY seq ASC LIMIT ?1",
            )
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        let rows = stmt
            .query_map(rusqlite::params![excess as i64], |row| row.get::<_, i64>(0))
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        let sequences = rows
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        drop(stmt);
        for sequence in sequences {
            self.conn
                .execute(
                    "DELETE FROM _syncular_commit_outcomes WHERE seq = ?1",
                    rusqlite::params![sequence],
                )
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        }
        Ok(())
    }

    pub fn resolve_commit_outcome(
        &mut self,
        input: ResolveCommitOutcomeInput,
    ) -> Result<CommitOutcome, String> {
        let current = self
            .commit_outcome(&input.client_commit_id)?
            .ok_or_else(|| {
                format!(
                    "sync.outcome_not_found: no durable outcome exists for {:?}",
                    input.client_commit_id
                )
            })?;
        if current.resolution != CommitOutcomeResolution::Active {
            return Ok(current);
        }
        if current.replacement_client_commit_id.is_some() {
            return Err(REPLACEMENT_PENDING.to_owned());
        }
        if input.resolution == CommitOutcomeResolution::Active {
            return Err("sync.invalid_request: resolution must leave active state".to_owned());
        }
        match input.resolution {
            CommitOutcomeResolution::Superseded => {
                let replacement = input
                    .replacement_client_commit_id
                    .as_deref()
                    .filter(|value| !value.is_empty() && *value != input.client_commit_id)
                    .ok_or_else(|| {
                        "sync.invalid_request: superseded outcomes require a distinct replacementClientCommitId"
                            .to_owned()
                    })?;
                let _ = replacement;
            }
            _ if input.replacement_client_commit_id.is_some() => {
                return Err(
                    "sync.invalid_request: replacementClientCommitId is valid only for superseded outcomes"
                        .to_owned(),
                );
            }
            _ => {}
        }
        let allowed = match current.status {
            CommitOutcomeStatus::Conflict => matches!(
                input.resolution,
                CommitOutcomeResolution::ResolvedKeepServer | CommitOutcomeResolution::Superseded
            ),
            CommitOutcomeStatus::Rejected => {
                matches!(
                    input.resolution,
                    CommitOutcomeResolution::Superseded
                        | CommitOutcomeResolution::ResolvedKeepServer
                )
            }
            CommitOutcomeStatus::Applied | CommitOutcomeStatus::Cached => {
                input.resolution == CommitOutcomeResolution::Dismissed
            }
            CommitOutcomeStatus::Replaced => false,
        };
        if !allowed {
            return Err(format!(
                "sync.invalid_request: resolution {:?} is invalid for {:?} outcome",
                input.resolution, current.status
            ));
        }

        let rollback = self.capture();
        self.begin_observation("syncular_outcome_resolution")?;
        let mut batch = ChangeAccumulator::default();
        let result = self
            .release_outcome(
                &current,
                input.resolution,
                input.replacement_client_commit_id.as_deref(),
                &mut batch,
            )
            .and_then(|()| self.rebuild_overlay_if_dirty())
            .and_then(|()| self.finish_observation("syncular_outcome_resolution", batch));
        if let Err(error) = result {
            self.rollback_observation("syncular_outcome_resolution");
            self.restore(rollback);
            return Err(error);
        }
        self.commit_outcome(&current.client_commit_id)?
            .ok_or_else(|| "sync.outcome_not_found: outcome disappeared".to_owned())
    }

    /// §7.2.2: record a decision against an active conflict or rejection as a
    /// held replacement commit and return its client commit id. Without
    /// `replacement` the retained envelope is kept ("keep mine"); every
    /// operation on a retained row takes that row's base version.
    pub fn replace_commit_outcome(
        &mut self,
        client_commit_id: &str,
        sequence: i64,
        replacement: Option<Vec<Mutation>>,
    ) -> Result<String, ClientError> {
        let prior = self.storage_failure.borrow_mut().take();
        let outcome = (|| -> Result<String, ClientError> {
            let Some(current) = self.commit_outcome(client_commit_id)? else {
                return Err(ClientError {
                    code: "sync.outcome_not_found".to_owned(),
                    message: "no durable outcome exists for the commit".to_owned(),
                    details: Some(json!({ "clientCommitId": client_commit_id })),
                    retryable: false,
                });
            };
            if current.resolution == CommitOutcomeResolution::Active
                && current.replacement_client_commit_id.is_some()
            {
                return Err(ClientError {
                    code: "client.replacement_pending".to_owned(),
                    message: "the outcome has a pending replacement".to_owned(),
                    details: Some(json!({ "clientCommitId": client_commit_id })),
                    retryable: false,
                });
            }
            let (Some(envelope), Some(rows)) = (current.operations, current.retained_rows) else {
                return Err(invalid_authoring(
                    "the outcome cannot be replaced",
                    json!({ "clientCommitId": client_commit_id }),
                ));
            };
            if current.sequence != sequence
                || current.resolution != CommitOutcomeResolution::Active
                || !matches!(
                    current.status,
                    CommitOutcomeStatus::Conflict | CommitOutcomeStatus::Rejected
                )
                || rows.is_empty()
                || envelope.len() != rows.len()
            {
                return Err(invalid_authoring(
                    "the outcome cannot be replaced",
                    json!({ "clientCommitId": client_commit_id }),
                ));
            }
            let ops = match replacement {
                None => envelope
                    .into_iter()
                    .zip(&rows)
                    .map(|(operation, row)| OutboxOp {
                        base_version: Some(row.server_version.unwrap_or(0)),
                        ..OutboxOp::from(operation)
                    })
                    .collect(),
                Some(mutations) => {
                    let mut ops = self.prepare_mutations(mutations)?;
                    for op in &mut ops {
                        let Some(row) = rows
                            .iter()
                            .find(|row| row.table == op.table && row.row_id == op.row_id)
                        else {
                            continue;
                        };
                        if op.base_version.is_some() {
                            return Err(invalid_authoring(
                                "an operation on a retained row takes its base version",
                                json!({ "table": op.table }),
                            ));
                        }
                        op.base_version = Some(row.server_version.unwrap_or(0));
                    }
                    ops
                }
            };
            Ok(self.record_outbox_commit(ops, Some(client_commit_id))?)
        })();
        self.finish_authoring(prior, outcome)
    }

    /// §7.2.3: replace the operations of the pending commit `client_commit_id`
    /// and return `replacement_client_commit_id`. An attempted commit is fenced
    /// first (§6.12) over `transport`; a never-attempted one needs none.
    pub fn replace_pending_commit(
        &mut self,
        transport: &mut dyn Transport,
        client_commit_id: &str,
        mutations: Vec<Mutation>,
        replacement_client_commit_id: &str,
    ) -> Result<String, ClientError> {
        match self.prepare_pending_commit_replacement(
            client_commit_id,
            mutations,
            replacement_client_commit_id,
        )? {
            None => Ok(replacement_client_commit_id.to_owned()),
            Some(prepared) => {
                let reply = prepared.exchange(transport);
                self.apply_fence_round(prepared, reply)
            }
        }
    }

    /// The owner half of [`SyncClient::replace_pending_commit`]. `None` means
    /// the replacement is complete (or an earlier call with the same
    /// replacement id completed it); otherwise send the fence round and apply
    /// its reply with [`SyncClient::apply_fence_round`].
    pub fn prepare_pending_commit_replacement(
        &mut self,
        client_commit_id: &str,
        mutations: Vec<Mutation>,
        replacement_client_commit_id: &str,
    ) -> Result<Option<PreparedFenceRound>, ClientError> {
        let prior = self.storage_failure.borrow_mut().take();
        let outcome = (|| -> Result<Option<PreparedFenceRound>, ClientError> {
            let Some(original) = self
                .outbox
                .iter()
                .find(|commit| commit.client_commit_id == client_commit_id)
                .cloned()
            else {
                return match self.commit_outcome(client_commit_id)? {
                    Some(outcome)
                        if Self::is_replaced(&outcome)
                            && outcome.replacement_client_commit_id.as_deref()
                                == Some(replacement_client_commit_id) =>
                    {
                        Ok(None)
                    }
                    _ => Err(ClientError {
                        code: "sync.outcome_not_found".to_owned(),
                        message: "no pending commit exists for the id".to_owned(),
                        details: Some(json!({ "clientCommitId": client_commit_id })),
                        retryable: false,
                    }),
                };
            };
            if replacement_client_commit_id.is_empty()
                || self
                    .outbox
                    .iter()
                    .any(|commit| commit.client_commit_id == replacement_client_commit_id)
                || self.commit_outcome(replacement_client_commit_id)?.is_some()
            {
                return Err(invalid_authoring(
                    "the replacement client commit id must be unused",
                    json!({ "replacementClientCommitId": replacement_client_commit_id }),
                ));
            }
            // §7.2.2: a held replacement waits for its proof under its own id.
            let held: bool = self
                .conn
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM _syncular_commit_outcomes
                      WHERE resolution = 'active' AND replacement_client_commit_id = ?1)",
                    [client_commit_id],
                    |row| row.get(0),
                )
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            if held {
                return Err(REPLACEMENT_PENDING.to_owned().into());
            }
            let full_rows: Vec<bool> = mutations
                .iter()
                .map(|mutation| matches!(mutation, Mutation::Upsert { .. }))
                .collect();
            let mut operations = self.prepare_mutations(mutations)?;
            for (operation, full_row) in operations.iter_mut().zip(full_rows) {
                let touched: Vec<&OutboxOp> = original
                    .ops
                    .iter()
                    .filter(|op| op.table == operation.table && op.row_id == operation.row_id)
                    .collect();
                // §7.1: a full-row upsert of a row the original inserted keeps
                // the insert intent the original recorded.
                operation.insert |= full_row && touched.iter().any(|op| op.insert);
                if let Some(first) = touched.first() {
                    operation.base_version = first.base_version;
                }
            }
            let attempted: bool = self
                .conn
                .query_row(
                    "SELECT attempted FROM _syncular_outbox WHERE commit_id = ?1",
                    [client_commit_id],
                    |row| row.get(0),
                )
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            if !attempted {
                self.replace_outbox_commit(
                    client_commit_id,
                    operations,
                    replacement_client_commit_id,
                )?;
                return Ok(None);
            }
            if self.transport_closed() {
                return Err(ClientError {
                    code: "sync.offline".to_owned(),
                    message: "transport gate is closed".to_owned(),
                    details: None,
                    retryable: false,
                });
            }
            if self.active_round.is_some() || self.fence_round.is_some() {
                return Err(ClientError {
                    code: "client.round_in_progress".to_owned(),
                    message: "a sync round is already in flight".to_owned(),
                    details: None,
                    retryable: false,
                });
            }
            if self.realtime_policy == RealtimePolicy::Required
                && self.realtime_state != RealtimeState::Connected
            {
                return Err(ClientError {
                    code: REALTIME_UNAVAILABLE_CODE.to_owned(),
                    message: "the realtime socket is not connected".to_owned(),
                    details: None,
                    retryable: true,
                });
            }
            let header = Frame::ReqHeader {
                client_id: self.client_id.clone(),
                schema_version: self.schema.version,
                log_epoch: self.get_meta(LOG_EPOCH_KEY)?,
                outbox_id: self.get_meta(OUTBOX_ID_KEY)?,
            };
            let id = uuid::Uuid::new_v4();
            self.fence_round = Some(id);
            Ok(Some(PreparedFenceRound {
                id,
                client_commit_id: client_commit_id.to_owned(),
                replacement_client_commit_id: replacement_client_commit_id.to_owned(),
                operations,
                request: encode_message(&Message {
                    wire_version: WIRE_VERSION,
                    msg_kind: MsgKind::Request,
                    frames: vec![
                        header,
                        Frame::FenceCommit {
                            client_commit_id: client_commit_id.to_owned(),
                        },
                    ],
                }),
                realtime: self.realtime_state == RealtimeState::Connected,
            }))
        })();
        self.finish_authoring(prior, outcome)
    }

    /// Apply the reply of a [`PreparedFenceRound`] on the owner (§6.12,
    /// §7.2.3) and return the replacement's id. No network I/O. A stored
    /// result settles the original through the push-result path and fails
    /// with `client.commit_settled`.
    pub fn apply_fence_round(
        &mut self,
        prepared: PreparedFenceRound,
        reply: Result<Vec<u8>, TransportError>,
    ) -> Result<String, ClientError> {
        if self.fence_round != Some(prepared.id) {
            return Err(ClientError {
                code: "client.round_cancelled".to_owned(),
                message: "fence round belongs to a released client context".to_owned(),
                details: None,
                retryable: false,
            });
        }
        self.fence_round = None;
        let prior = self.storage_failure.borrow_mut().take();
        let outcome = (|| -> Result<String, ClientError> {
            let id = prepared.client_commit_id.as_str();
            let invalid = || ClientError {
                code: "client.invalid_host_response".to_owned(),
                message: "the fence response does not answer the fenced commit".to_owned(),
                details: Some(json!({ "clientCommitId": id })),
                retryable: false,
            };
            let bytes = reply.map_err(|error| ClientError {
                retryable: error
                    .details
                    .as_ref()
                    .and_then(|details| details.get("retryable"))
                    == Some(&Value::Bool(true)),
                code: error.code,
                message: error.message,
                details: error.details,
            })?;
            let response = decode_message(&bytes).map_err(|_| invalid())?;
            if response.msg_kind != MsgKind::Response {
                return Err(invalid());
            }
            let mut frames = response
                .frames
                .into_iter()
                .filter(|frame| !matches!(frame, Frame::Keepalive));
            match frames.next() {
                // §1.6: a schema-floor response; the client stops syncing as
                // a sync round's floor stops it.
                Some(Frame::RespHeader {
                    required_schema_version: Some(required),
                    latest_schema_version,
                    ..
                }) => {
                    self.set_schema_floor(Some(SchemaFloor {
                        required_schema_version: Some(required),
                        latest_schema_version,
                    }))?;
                    return Err(ClientError {
                        code: "sync.schema_mismatch".to_owned(),
                        message: "the server requires a newer schema version".to_owned(),
                        details: Some(json!({ "requiredSchemaVersion": required })),
                        retryable: false,
                    });
                }
                Some(Frame::RespHeader {
                    reset_required: false,
                    ..
                }) => {}
                _ => return Err(invalid()),
            }
            let answer = frames.next();
            let rest: Vec<Frame> = frames.collect();
            match answer {
                // A server that predates the frame refuses the request.
                Some(Frame::Error {
                    code,
                    message,
                    retryable,
                    details,
                    ..
                }) => Err(ClientError {
                    code,
                    message,
                    details: details.and_then(|details| serde_json::from_str(&details.0).ok()),
                    retryable,
                }),
                Some(Frame::CommitFenced { client_commit_id })
                    if client_commit_id == id && rest.is_empty() =>
                {
                    self.replace_outbox_commit(
                        id,
                        prepared.operations,
                        &prepared.replacement_client_commit_id,
                    )?;
                    Ok(prepared.replacement_client_commit_id)
                }
                Some(Frame::PushResult {
                    client_commit_id,
                    status,
                    commit_seq,
                    results,
                }) if client_commit_id == id => {
                    let mut details = HashMap::new();
                    match rest.as_slice() {
                        [] => {}
                        [Frame::PushResultDetails {
                            client_commit_id: owner,
                            entries,
                        }] if owner == id => {
                            let parsed = entries
                                .iter()
                                .map(|entry| -> Result<_, String> {
                                    Ok((entry.op_index, RejectionDetails::parse(&entry.details.0)?))
                                })
                                .collect::<Result<BTreeMap<i32, RejectionDetails>, String>>()
                                .map_err(|_| invalid())?;
                            details.insert(id.to_owned(), parsed);
                        }
                        _ => return Err(invalid()),
                    }
                    let settled = if status == PushStatus::Rejected {
                        "rejected"
                    } else {
                        "applied"
                    };
                    let mut report = SyncReport::default();
                    self.handle_push_results(
                        &[Frame::PushResult {
                            client_commit_id,
                            status,
                            commit_seq,
                            results,
                        }],
                        &HashSet::from([id]),
                        &details,
                        &mut report,
                        Some(id),
                    )
                    .map_err(|_| ClientError {
                        code: "client.outcome_persistence_failed".to_owned(),
                        message: "local commit outcome could not be persisted".to_owned(),
                        details: None,
                        retryable: false,
                    })?;
                    // §6.3: a serving failure is no outcome; the commit stays.
                    if !report.retryable.is_empty() {
                        return Err(ClientError {
                            code: "sync.idempotency_cache_miss".to_owned(),
                            message: "the server could not serve the stored result".to_owned(),
                            details: Some(json!({ "clientCommitId": id })),
                            retryable: true,
                        });
                    }
                    Err(ClientError {
                        code: "client.commit_settled".to_owned(),
                        message: "the commit already has a server outcome".to_owned(),
                        details: Some(json!({ "clientCommitId": id, "status": settled })),
                        retryable: false,
                    })
                }
                _ => Err(invalid()),
            }
        })();
        self.finish_authoring(prior, outcome)
    }

    /// §7.2.3: swap a pending commit's operations and id in place (same
    /// outbox sequence), re-derive the overlay of its rows and every later
    /// commit, and journal the original as `replaced`, in one transaction
    /// with one change batch.
    fn replace_outbox_commit(
        &mut self,
        client_commit_id: &str,
        ops: Vec<OutboxOp>,
        replacement: &str,
    ) -> Result<(), ClientError> {
        let Some(index) = self
            .outbox
            .iter()
            .position(|commit| commit.client_commit_id == client_commit_id)
        else {
            return Err(ClientError {
                code: "sync.outcome_not_found".to_owned(),
                message: "no pending commit exists for the id".to_owned(),
                details: Some(json!({ "clientCommitId": client_commit_id })),
                retryable: false,
            });
        };
        let original = self.outbox[index].clone();
        let commit = OutboxCommit {
            client_commit_id: replacement.to_owned(),
            ops,
        };
        let rollback = self.capture();
        self.begin_observation("syncular_pending_replacement")?;
        let mut batch = ChangeAccumulator::default();
        let replaced = (|| {
            let (seq, created_at_ms): (i64, i64) = self
                .conn
                .query_row(
                    "SELECT seq, created_at_ms FROM _syncular_outbox WHERE commit_id = ?1",
                    [client_commit_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            self.persist_outbox_insert(&commit)?;
            self.leave_through(client_commit_id);
            self.delete_outbox_persisted(client_commit_id)?;
            // §7.2.1: journaled as a purge journals its drops, decided.
            let results = (0..original.ops.len())
                .map(|op_index| CommitOperationOutcome::Error {
                    rejection: RejectionRecord {
                        client_commit_id: client_commit_id.to_owned(),
                        op_index: op_index as i32,
                        code: COMMIT_REPLACED_CODE.to_owned(),
                        message: "the commit was replaced before the server applied it".to_owned(),
                        retryable: false,
                        details: None,
                        operation: None,
                    },
                })
                .collect::<Vec<_>>();
            let results_json =
                serde_json::to_string(&results).map_err(|error| error.to_string())?;
            self.conn
                .execute(
                    "UPDATE _syncular_outbox SET seq = ?1, created_at_ms = ?2 WHERE commit_id = ?3",
                    rusqlite::params![seq, created_at_ms, replacement],
                )
                .and_then(|_| {
                    self.conn.execute(
                        "INSERT INTO _syncular_commit_outcomes (
                           client_commit_id, status, recorded_at_ms, results_json, resolution,
                           resolved_at_ms, replacement_client_commit_id
                         ) VALUES (?1, 'rejected', ?2, ?3, 'superseded', ?2, ?4)",
                        rusqlite::params![
                            client_commit_id,
                            self.clock_now_ms(),
                            results_json,
                            replacement
                        ],
                    )
                })
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            self.prune_commit_outcomes()?;
            for op in original.ops.iter().chain(&commit.ops) {
                self.overlay_dirty.table(&op.table);
                batch.table(&op.table);
            }
            self.outbox[index] = Arc::new(commit);
            batch.status = true;
            batch.outcomes = true;
            self.rebuild_overlay_if_dirty()?;
            self.finish_observation("syncular_pending_replacement", batch)
        })();
        if let Err(error) = replaced {
            self.rollback_observation("syncular_pending_replacement");
            self.restore(rollback);
            return Err(error.into());
        }
        Ok(())
    }

    /// Internal host step at the start of an idle drive (§7.2.2): capture
    /// every pending decision with the units and epochs of this drive.
    #[doc(hidden)]
    pub fn prepare_replacements(&self) -> Result<Vec<CurrentBasePreparation>, String> {
        let mut stmt = self
            .conn
            .prepare_cached(
                "SELECT client_commit_id, seq, replacement_client_commit_id
                   FROM _syncular_commit_outcomes
                  WHERE resolution = 'active' AND replacement_client_commit_id IS NOT NULL
                  ORDER BY seq ASC",
            )
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        let decisions = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .and_then(|rows| rows.collect::<Result<Vec<(String, i64, String)>, _>>())
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        if decisions.is_empty() {
            return Ok(Vec::new());
        }
        let units = self.stored(load_units(&self.conn))?;
        Ok(decisions
            .into_iter()
            .map(
                |(client_commit_id, sequence, replacement)| CurrentBasePreparation {
                    client_commit_id,
                    sequence,
                    replacement: Some(replacement),
                    units: units.clone(),
                    transport_epoch: self.transport_epoch,
                    registration_epoch: self.registration_epoch,
                    security_epoch: self.security_epoch,
                },
            )
            .collect())
    }

    /// Internal host step when an idle drive reaches idle (§7.2.2): write,
    /// refuse, or keep each decision captured at the drive's start. Returns
    /// whether a decision was written, so the drive runs another round.
    #[doc(hidden)]
    pub fn settle_replacements(
        &mut self,
        decisions: &[CurrentBasePreparation],
        drive: &SyncOutcome,
    ) -> Result<bool, String> {
        if self.transport_closed() {
            return Ok(false);
        }
        let mut written = false;
        for decision in decisions {
            // A registration change during the drive says nothing about the
            // base; the decision waits for the next drive.
            if decision.registration_epoch != self.registration_epoch {
                continue;
            }
            let Some(replacement) = decision.replacement.as_deref() else {
                continue;
            };
            let Some(current) =
                self.commit_outcome(&decision.client_commit_id)?
                    .filter(|current| {
                        current.resolution == CommitOutcomeResolution::Active
                            && current.replacement_client_commit_id.as_deref() == Some(replacement)
                    })
            else {
                continue;
            };
            let held = self
                .outbox
                .iter()
                .find(|commit| commit.client_commit_id == replacement)
                .cloned();
            let refused = match &held {
                // A revocation drop (§3.3) or a crash already ended the
                // replacement; its own journal entry records what happened.
                None => None,
                Some(commit) => match self.finish_current_base(decision.clone(), drive.clone()) {
                    CurrentBaseProof {
                        rows: Some(rows), ..
                    } => {
                        let proven = commit.ops.iter().all(|op| {
                            rows.iter()
                                .find(|row| row.table == op.table && row.row_id == op.row_id)
                                .is_none_or(|row| {
                                    op.base_version == Some(row.server_version.unwrap_or(0))
                                })
                        });
                        written |= proven;
                        (!proven).then(|| "base_moved".to_owned())
                    }
                    CurrentBaseProof {
                        reason:
                            Some(
                                reason @ (CurrentBaseProofReason::SchemaFloor
                                | CurrentBaseProofReason::MissingCoverage
                                | CurrentBaseProofReason::Revoked
                                | CurrentBaseProofReason::OutcomeUnavailable),
                            ),
                        ..
                    } => Some(
                        serde_json::to_value(reason)
                            .ok()
                            .and_then(|reason| reason.as_str().map(str::to_owned))
                            .ok_or("sync.local_corrupt")?,
                    ),
                    _ => continue,
                },
            };
            // One transaction: the original outcome is superseded first, so
            // the refused replacement retains its intent over the restored
            // server base.
            let rollback = self.capture();
            self.begin_observation("syncular_replacement")?;
            let mut batch = ChangeAccumulator::default();
            let result = self
                .release_outcome(
                    &current,
                    CommitOutcomeResolution::Superseded,
                    Some(replacement),
                    &mut batch,
                )
                .and_then(|()| self.rebuild_overlay_if_dirty())
                .and_then(|()| match (refused, held) {
                    (Some(reason), Some(commit)) => self.reject_outbox_commits(
                        vec![(
                            commit,
                            "the replacement could not be written on a proven base".to_owned(),
                            REPLACEMENT_REFUSED_CODE,
                            Some(RejectionDetails {
                                field_paths: None,
                                reason: Some(reason),
                                required_action: None,
                                references: None,
                            }),
                        )],
                        Some(&mut batch),
                    ),
                    _ => Ok(()),
                })
                .and_then(|()| self.finish_observation("syncular_replacement", batch));
            if let Err(error) = result {
                self.rollback_observation("syncular_replacement");
                self.restore(rollback);
                return Err(error);
            }
        }
        if written {
            self.set_sync_needed(true, true);
        }
        Ok(written)
    }

    /// §7.2.1 explicit resolution inside the caller's observation: record the
    /// resolution, release the retained aggregate and mark its tables for the
    /// overlay rebuild, which restores the server base and replays what
    /// remains over it.
    fn release_outcome(
        &mut self,
        current: &CommitOutcome,
        resolution: CommitOutcomeResolution,
        replacement: Option<&str>,
        batch: &mut ChangeAccumulator,
    ) -> Result<(), String> {
        self.conn
            .execute(
                "UPDATE _syncular_commit_outcomes
                    SET resolution = ?1, resolved_at_ms = ?2,
                        replacement_client_commit_id = ?3
                  WHERE client_commit_id = ?4 AND resolution = 'active'",
                rusqlite::params![
                    Self::outcome_resolution_name(resolution),
                    self.clock_now_ms(),
                    replacement,
                    current.client_commit_id
                ],
            )
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        self.conn
            .execute(
                "DELETE FROM _syncular_failed_commits WHERE client_commit_id = ?1",
                rusqlite::params![current.client_commit_id],
            )
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        for (commit, _) in self.failed_commits.iter() {
            if commit.client_commit_id == current.client_commit_id {
                for operation in &commit.ops {
                    self.overlay_dirty.table(&operation.table);
                }
            }
        }
        self.failed_commits
            .retain(|(commit, _)| commit.client_commit_id != current.client_commit_id);
        self.prune_commit_outcomes()?;
        self.conflicts
            .retain(|record| record.client_commit_id != current.client_commit_id);
        self.rejections
            .retain(|record| record.client_commit_id != current.client_commit_id);
        batch.conflicts |= current.status == CommitOutcomeStatus::Conflict;
        batch.rejections |= current.status == CommitOutcomeStatus::Rejected;
        batch.outcomes = true;
        for operation in current.operations.iter().flatten() {
            batch.table(&operation.table);
        }
        Ok(())
    }

    // -- push results (§6.3, §7.2) ------------------------------------------------

    pub(super) fn handle_push_results(
        &mut self,
        frames: &[Frame],
        pushed_ids: &HashSet<&str>,
        rejection_details_by_commit: &HashMap<String, BTreeMap<i32, RejectionDetails>>,
        report: &mut SyncReport,
        last_final_push_result_id: Option<&str>,
    ) -> Result<(), String> {
        self.begin_observation("syncular_push_results")?;
        let rollback = self.capture();
        let conflict_count = self.conflicts.len();
        let applied_count = report.applied.len();
        let rejected_count = report.rejected.len();
        let retryable_count = report.retryable.len();
        let mut drained = Vec::new();
        let mut batch = ChangeAccumulator::default();
        let persisted = (|| {
            for frame in frames {
                let Frame::PushResult {
                    client_commit_id,
                    status,
                    results,
                    commit_seq,
                } = frame
                else {
                    return Err("unexpected acknowledgement frame".to_owned());
                };
                if !pushed_ids.contains(client_commit_id.as_str()) {
                    continue;
                }
                let Some(index) = self
                    .outbox
                    .iter()
                    .position(|commit| commit.client_commit_id == *client_commit_id)
                else {
                    continue;
                };
                let status = *status;
                let rejection_details = rejection_details_by_commit.get(client_commit_id);
                let operations = self.outbox[index].ops.clone();
                match status {
                    PushStatus::Applied | PushStatus::Cached => {
                        // §7.2: a lost ack replays as `cached` — proceed as if the
                        // ack had arrived.
                        let sequence =
                            commit_seq.ok_or_else(|| "ACK lacks a commit sequence".to_owned())?;
                        let affected: HashSet<_> = operations
                            .iter()
                            .map(|op| (op.table.as_str(), op.row_id.as_str()))
                            .collect();
                        let prior = self.acknowledged_operations(Some(&affected), None)?;
                        for (op_index, operation) in operations.iter().enumerate() {
                            let delivered: bool = self.conn.query_row("SELECT EXISTS(SELECT 1 FROM _syncular_row_deliveries WHERE tbl=?1 AND id=?2 AND commit_seq>=?3)", rusqlite::params![operation.table, operation.row_id, sequence], |row| row.get(0))
                                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
                            if delivered {
                                continue;
                            }
                            let table = self
                                .schema
                                .table(&operation.table)
                                .ok_or_else(|| "sync.unknown_table".to_owned())?;
                            let mut intended: Map<String, Value> = self
                                .stored_row(table, &operation.row_id, true)?
                                .map(|(row, _)| {
                                    table
                                        .columns
                                        .iter()
                                        .zip(&row)
                                        .map(|(column, value)| {
                                            (column.name.clone(), column_value_to_json(value))
                                        })
                                        .collect()
                                })
                                .unwrap_or_default();
                            let mut scope_image = intended.clone();
                            for op in prior
                                .iter()
                                .chain(
                                    self.failed_commits
                                        .iter()
                                        .flat_map(|(commit, _)| &commit.ops),
                                )
                                .chain(
                                    self.outbox
                                        .iter()
                                        .take(index)
                                        .flat_map(|commit| &commit.ops),
                                )
                                .chain(operations.iter().take(op_index + 1))
                            {
                                if op.table != operation.table || op.row_id != operation.row_id {
                                    continue;
                                }
                                if let Some(values) = &op.values {
                                    intended.extend(values.clone());
                                } else {
                                    scope_image = intended.clone();
                                    intended.clear();
                                }
                            }
                            self.conn.execute("INSERT INTO _syncular_acked_rows(commit_id,idx,tbl,id,commit_seq,op_json,intent_json) VALUES (?1,?2,?3,?4,?5,?6,?7)",
                                rusqlite::params![client_commit_id, op_index as i64, operation.table, operation.row_id, sequence,
                                    serde_json::to_string(&CommitOperation::from(operation)).map_err(|_| "sync.local_corrupt".to_owned())?,
                                    serde_json::to_string(if operation.upsert { &intended } else { &scope_image }).map_err(|_| "sync.local_corrupt".to_owned())?])
                                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
                        }
                        let journal_results = results
                            .iter()
                            .map(|result| {
                                let op_index = match result {
                                    OpResult::Applied { op_index }
                                    | OpResult::Conflict { op_index, .. }
                                    | OpResult::Error { op_index, .. } => *op_index,
                                };
                                CommitOperationOutcome::Applied { op_index }
                            })
                            .collect::<Vec<_>>();
                        let outcome_status = if status == PushStatus::Applied {
                            CommitOutcomeStatus::Applied
                        } else {
                            CommitOutcomeStatus::Cached
                        };
                        let persisted = self
                            .persist_commit_outcome(
                                client_commit_id,
                                outcome_status,
                                &journal_results,
                                None,
                            )
                            .and_then(|()| self.delete_outbox_persisted(client_commit_id));
                        persisted?;
                        self.sync_needed = true;
                        batch.status = true;
                        batch.outcomes = true;
                    }
                    PushStatus::Rejected => {
                        if results.iter().any(|result| {
                            matches!(
                                result,
                                OpResult::Error {
                                    code,
                                    retryable: true,
                                    ..
                                } if code == "sync.idempotency_cache_miss"
                            )
                        }) {
                            // §6.3/§7.2: a serving failure, not an outcome — keep the
                            // exact commit queued for an identical retry.
                            report.retryable.push(client_commit_id.to_owned());
                            continue;
                        }

                        let mut journal_results = Vec::with_capacity(results.len());
                        let mut conflicts = Vec::new();
                        let mut rejections = Vec::new();
                        for result in results {
                            match result {
                                OpResult::Applied { op_index } => {
                                    journal_results.push(CommitOperationOutcome::Applied {
                                        op_index: *op_index,
                                    });
                                }
                                OpResult::Conflict {
                                    op_index,
                                    code,
                                    message,
                                    server_version,
                                    server_row,
                                    conflict_columns: conflict_columns_bitmap,
                                } => {
                                    let operation = operations
                                        .get(*op_index as usize)
                                        .map(CommitOperation::from);
                                    let (table, row_id) = operation
                                        .as_ref()
                                        .map(|op| (op.table.clone(), op.row_id.clone()))
                                        .unwrap_or_default();
                                    let server_row_json = self
                                        .schema
                                        .table(&table)
                                        .filter(|_| !server_row.is_empty())
                                        .and_then(|t| {
                                            decode_row_bytes(t, server_row, &self.encryption)
                                                .ok()
                                                .map(|(row, _)| (t, row))
                                        })
                                        .map(|(t, row)| {
                                            let mut map = Map::new();
                                            for (i, column) in t.columns.iter().enumerate() {
                                                map.insert(
                                                    column.name.clone(),
                                                    column_value_to_json(
                                                        row.get(i).unwrap_or(&None),
                                                    ),
                                                );
                                            }
                                            map
                                        })
                                        .unwrap_or_default();
                                    // §6.3: decode the presence-layout bitmap
                                    // into the marked column names.
                                    let conflict_columns = self
                                        .schema
                                        .table(&table)
                                        .map(|t| {
                                            t.columns
                                                .iter()
                                                .enumerate()
                                                .filter(|(index, _)| {
                                                    conflict_columns_bitmap
                                                        .get(index / 8)
                                                        .is_some_and(|byte| {
                                                            byte & (1 << (index % 8)) != 0
                                                        })
                                                })
                                                .map(|(_, column)| column.name.clone())
                                                .collect::<Vec<_>>()
                                        })
                                        .unwrap_or_default();
                                    let conflict = ConflictRecord {
                                        client_commit_id: client_commit_id.to_owned(),
                                        op_index: *op_index,
                                        table,
                                        row_id,
                                        code: code.clone(),
                                        message: message.clone(),
                                        server_version: *server_version,
                                        server_row: server_row_json,
                                        conflict_columns,
                                        operation,
                                    };
                                    journal_results.push(CommitOperationOutcome::Conflict {
                                        conflict: conflict.clone(),
                                    });
                                    conflicts.push(conflict);
                                }
                                OpResult::Error {
                                    op_index,
                                    code,
                                    message,
                                    retryable,
                                } => {
                                    let rejection = RejectionRecord {
                                        client_commit_id: client_commit_id.to_owned(),
                                        op_index: *op_index,
                                        code: code.clone(),
                                        message: message.clone(),
                                        retryable: *retryable,
                                        details: rejection_details
                                            .and_then(|details| details.get(op_index))
                                            .cloned(),
                                        operation: operations
                                            .get(*op_index as usize)
                                            .map(CommitOperation::from),
                                    };
                                    journal_results.push(CommitOperationOutcome::Error {
                                        rejection: rejection.clone(),
                                    });
                                    rejections.push(rejection);
                                }
                            }
                        }
                        if self.retain_failed_commits {
                            self.retain_failed_commit(client_commit_id, &operations)?;
                        }
                        let outcome_status = if conflicts.is_empty() {
                            CommitOutcomeStatus::Rejected
                        } else {
                            CommitOutcomeStatus::Conflict
                        };
                        self.leave_through(client_commit_id);
                        let persisted = self
                            .persist_commit_outcome(
                                client_commit_id,
                                outcome_status,
                                &journal_results,
                                Some(&operations),
                            )
                            .and_then(|()| self.delete_outbox_persisted(client_commit_id));
                        persisted?;
                        batch.conflicts = !conflicts.is_empty();
                        batch.rejections = !rejections.is_empty();
                        batch.status = true;
                        batch.outcomes = true;
                        self.conflicts.extend(conflicts);
                        self.rejections.extend(rejections);
                    }
                }
                drained.push(self.outbox.remove(index));
                if batch.status {
                    for operation in &operations {
                        if !self.record_row_scopes(
                            &mut batch,
                            &operation.table,
                            &operation.row_id,
                            false,
                        ) {
                            batch.table(&operation.table);
                        }
                    }
                }
                match status {
                    PushStatus::Applied | PushStatus::Cached => {
                        report.applied.push(client_commit_id.to_owned())
                    }
                    PushStatus::Rejected => report.rejected.push(client_commit_id.to_owned()),
                }
            }
            if batch.outcomes && frames.iter().any(|frame| matches!(frame, Frame::PushResult { client_commit_id, .. } if Some(client_commit_id.as_str()) == last_final_push_result_id)) {
                self.prune_commit_outcomes()?;
            }
            self.reconcile_rows(&drained)?;
            self.rebuild_overlay_if_dirty()?;
            self.finish_observation("syncular_push_results", batch)
        })();
        if let Err(error) = persisted {
            self.rollback_observation("syncular_push_results");
            self.restore(rollback);
            report.applied.truncate(applied_count);
            report.rejected.truncate(rejected_count);
            report.retryable.truncate(retryable_count);
            return Err(error);
        }
        if !rollback.sync_needed && self.sync_needed {
            self.sync_intent_queue.push_back(SyncIntent::Interactive);
        }
        report.conflicts += (self.conflicts.len() - conflict_count) as u32;
        Ok(())
    }

    pub(super) fn push_result_is_final(status: PushStatus, results: &[OpResult]) -> bool {
        status != PushStatus::Rejected
            || !results.iter().any(|result| {
                matches!(
                    result,
                    OpResult::Error {
                        code,
                        retryable: true,
                        ..
                    } if code == "sync.idempotency_cache_miss"
                )
            })
    }
}
