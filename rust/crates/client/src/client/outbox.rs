use super::local_data::MAX_JS_SAFE_INTEGER;
use super::observation::ChangeAccumulator;
use super::outcomes::REPLACEMENT_PENDING;
use super::storage::{quote_ident, row_id_predicate, sql_ref_to_json, visible_table};
use super::windows::owns_local_row;
use super::SyncClient;
use crate::api::{
    ClientError, CommitOperation, CommitOperationOutcome, CommitOutcomeStatus, ConflictRecord,
    Mutation, PendingCommit, QueryReadFailure, RejectionDetails, RejectionRecord,
};
use crate::previous_version::first_incompatibility;
use crate::schema::TableSchema;
use crate::values::{
    column_value_to_json, encode_sparse_row_json, full_row_values, is_canonical_bytes_envelope,
    json_to_column_value, normalize_values_casing, render_row_id_json,
};
use rusqlite::OptionalExtension;
use serde_json::{json, Map, Value};
use ssp2::segment::{ColumnType, ColumnValue, Row};
use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;

/// §7.4.4 client-local code: a pending outbox commit cannot re-encode under
/// the new schema after a bump. Never a wire code (§10.3).
pub(super) const OUTBOX_INCOMPATIBLE_CODE: &str = "sync.outbox_incompatible";

/// §5.11 client-local code: an encode at the push seam resolved no usable key
/// id or named an unknown key. Never a wire code (§10.3).
const ENCRYPT_FAILED_CODE: &str = "client.encrypt_failed";
const INVALID_REQUEST_CODE: &str = "sync.invalid_request:";
/// §7.4.4: static text for a persisted commit the current codec refuses.
const LEGACY_VALUE_REFUSAL_MESSAGE: &str =
    "the persisted commit carries values the current codec refuses";
/// §7.4.4: bounded reason on every intrinsic value drop.
pub(super) const INVALID_STORED_VALUES_REASON: &str = "invalid_stored_values";
/// §7.2.2: an outcome with a pending decision accepts no other resolution.

#[derive(Debug, Clone)]
pub(super) struct OutboxOp {
    pub(super) upsert: bool,
    pub(super) table: String,
    pub(super) row_id: String,
    pub(super) base_version: Option<i64>,
    /// Schema-agnostic local form (§0): driver JSON values, encoded with
    /// the current codec at send time. A key's presence IS the §6.1 sparse
    /// presence set — both the overlay and the wire payload derive from it.
    pub(super) values: Option<Map<String, Value>>,
    /// §7.1 insert intent: `mutate` recorded this upsert while the row was
    /// absent from the visible replica. Replay and send-time encoding present
    /// every current-schema column; a column `values` lacks is NULL.
    pub(super) insert: bool,
}

impl OutboxOp {
    /// The values this upsert presents under the current `table` (§7.1). An
    /// insert-intent operation presents every column, a missing one as NULL;
    /// `None` when a missing column is non-nullable, which leaves the commit
    /// unencodable (§7.4.4), or when the operation carries no values.
    pub(super) fn presented_values(
        &self,
        table: &TableSchema,
    ) -> Option<Cow<'_, Map<String, Value>>> {
        let values = self.values.as_ref()?;
        if !self.insert || table.columns.iter().all(|c| values.contains_key(&c.name)) {
            return Some(Cow::Borrowed(values));
        }
        full_row_values(table, values.clone()).ok().map(Cow::Owned)
    }
}

impl From<CommitOperation> for OutboxOp {
    fn from(operation: CommitOperation) -> Self {
        Self {
            upsert: operation.op == "upsert",
            table: operation.table,
            row_id: operation.row_id,
            base_version: operation.base_version,
            values: operation.values,
            insert: operation.insert,
        }
    }
}

/// §7.5 static authoring refusal; the table and column travel in details.
pub(super) fn invalid_authoring(message: &str, details: Value) -> ClientError {
    ClientError {
        code: "sync.invalid_request".to_owned(),
        message: message.to_owned(),
        details: Some(details),
        retryable: false,
    }
}

/// §7.1 chained base: `later` repeats `earlier`'s positive base on the same
/// row and presents only columns `earlier` presents.
pub(super) fn chains_on(earlier: &OutboxOp, later: &OutboxOp) -> bool {
    // Only an upsert carries values, and it always carries its primary key.
    earlier.row_id == later.row_id
        && earlier.table == later.table
        && later.base_version.is_some_and(|base| base > 0)
        && earlier.base_version == later.base_version
        && later.values.as_ref().is_some_and(|values| {
            values.keys().all(|column| {
                earlier
                    .values
                    .as_ref()
                    .is_some_and(|earlier| earlier.contains_key(column))
            })
        })
}

impl From<&OutboxOp> for CommitOperation {
    fn from(operation: &OutboxOp) -> Self {
        Self {
            table: operation.table.clone(),
            row_id: operation.row_id.clone(),
            op: if operation.upsert { "upsert" } else { "delete" }.to_owned(),
            base_version: operation.base_version,
            values: operation.values.clone(),
            insert: operation.insert,
        }
    }
}

#[derive(Debug, Clone)]
pub(super) struct OutboxCommit {
    pub(super) client_commit_id: String,
    pub(super) ops: Vec<OutboxOp>,
}

/// One commit's `(table, value keys, insert intent)` per upsert operation — the classification
/// shape the §7.4.4 send-time drop and the RFC 0005 D6 audit share, so the two
/// can never disagree about which commits cannot re-encode.
pub(super) fn commit_audit_operations(commit: &OutboxCommit) -> Vec<(&str, Vec<&str>, bool)> {
    commit
        .ops
        .iter()
        .filter(|operation| operation.upsert)
        .map(|operation| {
            (
                operation.table.as_str(),
                operation
                    .values
                    .as_ref()
                    .map(|values| values.keys().map(String::as_str).collect())
                    .unwrap_or_default(),
                operation.insert,
            )
        })
        .collect()
}

pub(super) type FailedCommit = (OutboxCommit, Map<String, Value>);

impl SyncClient {
    /// §7.1: the durable outbox in FIFO order, in schema-agnostic local form.
    pub(super) fn load_outbox(&self) -> Result<Vec<Arc<OutboxCommit>>, String> {
        let mut stmt = self
            .conn
            .prepare("SELECT commit_id, ops_json FROM _syncular_outbox ORDER BY seq ASC")
            .map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|error| error.to_string())?;
        let mut commits = Vec::new();
        for row in rows {
            let (client_commit_id, raw) = row.map_err(|error| error.to_string())?;
            let entries: Vec<Value> = serde_json::from_str(&raw).map_err(|error| {
                format!("invalid persisted outbox {client_commit_id:?}: {error}")
            })?;
            let mut ops = Vec::with_capacity(entries.len());
            for entry in entries {
                let op = entry.get("op").and_then(Value::as_str).unwrap_or("delete");
                ops.push(OutboxOp {
                    upsert: op == "upsert",
                    table: entry
                        .get("table")
                        .and_then(Value::as_str)
                        .ok_or_else(|| "persisted outbox operation missing table".to_owned())?
                        .to_owned(),
                    row_id: entry
                        .get("rowId")
                        .and_then(Value::as_str)
                        .ok_or_else(|| "persisted outbox operation missing rowId".to_owned())?
                        .to_owned(),
                    base_version: entry.get("baseVersion").and_then(Value::as_i64),
                    // A legacy entry's `changedFields` key is ignored:
                    // the values map is the presence set (§6.1).
                    values: entry.get("values").and_then(Value::as_object).cloned(),
                    insert: entry.get("insert") == Some(&Value::Bool(true)),
                });
            }
            commits.push(Arc::new(OutboxCommit {
                client_commit_id,
                ops,
            }));
        }
        Ok(commits)
    }

    /// §7.4.4 send-time prepass: a persisted upsert whose values reference a
    /// column the current schema lacks (or a removed table) cannot be encoded
    /// (`commit_audit_operations` inspects upserts, so a value-free delete stays
    /// encodable and is validated by the server), nor can an insert-intent
    /// upsert that lacks a non-nullable column (§7.1, the audit's
    /// `missing-required-column`). Drop the commit, undo
    /// its optimistic projection, and raise a client-local
    /// `sync.outbox_incompatible` rejection.
    pub(super) fn drop_incompatible_outbox(&mut self) -> Result<bool, String> {
        // §8.8: only the commits this round pushes; a held commit waits.
        let incompatible = self
            .outbox
            .iter()
            .take(self.pushable_commits())
            .filter(|commit| {
                first_incompatibility(&self.schema, &commit_audit_operations(commit)).is_some()
            })
            .cloned()
            .collect::<Vec<_>>();
        if incompatible.is_empty() {
            return Ok(false);
        }
        self.drop_outbox_commits(
            &incompatible,
            OUTBOX_INCOMPATIBLE_CODE,
            "the persisted commit cannot encode under the current schema",
        )?;
        Ok(true)
    }

    /// §7.4.4 incompatible-commit path, also taken by a refused blob upload
    /// (§5.9.7) with the server's code: reject every operation of `commits`,
    /// remove them from the outbox, and undo their optimistic rows.
    pub(super) fn drop_outbox_commits(
        &mut self,
        incompatible: &[Arc<OutboxCommit>],
        code: &str,
        message: &str,
    ) -> Result<(), String> {
        // §7.4.4: one observation covers the durable outcome writes, the outbox
        // removal, the in-memory drop, and the overlay rebuild, so a storage
        // fault leaves the replica and the client unchanged and publishes no
        // change; a successful drop publishes exactly one batch carrying the
        // rejections, outcomes, status, and the tables whose projection changed.
        let rollback = self.capture();
        let owns_transaction = self.conn.is_autocommit();
        self.begin_observation("syncular_outbox_drop")?;
        let mut batch = ChangeAccumulator::default();
        let dropped = (|| -> Result<(), String> {
            let mut rejections = Vec::new();
            for commit in incompatible {
                let results = commit
                    .ops
                    .iter()
                    .enumerate()
                    .map(|(op_index, operation)| {
                        let rejection = RejectionRecord {
                            client_commit_id: commit.client_commit_id.clone(),
                            op_index: op_index as i32,
                            code: code.to_owned(),
                            message: message.to_owned(),
                            retryable: false,
                            details: None,
                            operation: Some(CommitOperation::from(operation)),
                        };
                        rejections.push(rejection.clone());
                        CommitOperationOutcome::Error { rejection }
                    })
                    .collect::<Vec<_>>();
                self.persist_commit_outcome(
                    &commit.client_commit_id,
                    CommitOutcomeStatus::Rejected,
                    &results,
                    Some(&commit.ops),
                )?;
                self.leave_through(&commit.client_commit_id);
                self.delete_outbox_persisted(&commit.client_commit_id)?;
                // A removed table has no local projection to invalidate; every
                // surviving table the dropped commit touched does.
                for operation in &commit.ops {
                    if self.schema.table(&operation.table).is_some() {
                        batch.table(&operation.table);
                        self.overlay_dirty.table(&operation.table);
                    }
                }
            }
            self.prune_commit_outcomes()?;
            let incompatible_ids = incompatible
                .iter()
                .map(|commit| commit.client_commit_id.as_str())
                .collect::<BTreeSet<_>>();
            self.outbox
                .retain(|commit| !incompatible_ids.contains(commit.client_commit_id.as_str()));
            self.rejections.extend(rejections);
            // The dropped commits' purely-optimistic rows are undone: their
            // tables are re-derived from the surviving base + outbox.
            self.rebuild_overlay_if_dirty()?;
            batch.status = true;
            batch.rejections = true;
            batch.outcomes = true;
            Ok(())
        })();
        let result = dropped.and_then(|()| self.finish_observation("syncular_outbox_drop", batch));
        if let Err(error) = result {
            // An outer RELEASE is the COMMIT. Roll back that transaction
            // directly: retrying RELEASE after ROLLBACK TO still needs the
            // reader's lock. A nested observation only rolls back its savepoint.
            if owns_transaction {
                if let Err(rollback) = self.conn.execute_batch("ROLLBACK") {
                    let mut failure = self.storage_failure.borrow_mut();
                    let failure =
                        failure.get_or_insert_with(|| QueryReadFailure::from(error.clone()));
                    failure.rollback_failure = Some(Box::new(QueryReadFailure::from(rollback)));
                }
            } else {
                self.rollback_observation("syncular_outbox_drop");
            }
            self.restore(rollback);
            return Err(error);
        }
        Ok(())
    }

    // -- persistence write-through --------------------------------------------

    pub(super) fn persist_outbox_insert(&self, commit: &OutboxCommit) -> Result<(), String> {
        let ops: Vec<Value> = commit
            .ops
            .iter()
            .map(|op| {
                let mut entry = serde_json::json!({
                    "op": if op.upsert { "upsert" } else { "delete" },
                    "table": op.table,
                    "rowId": op.row_id,
                    "baseVersion": op.base_version,
                    "values": op.values.clone().map(Value::Object),
                });
                if op.insert {
                    entry["insert"] = Value::Bool(true);
                }
                entry
            })
            .collect();
        let ops_json = Value::Array(ops).to_string();
        let now = self.clock_now_ms();
        self.conn
            .prepare_cached(
                "INSERT OR REPLACE INTO _syncular_outbox (commit_id, ops_json, created_at_ms, attempted) VALUES (?1, ?2, ?3, 0)",
            )
            .and_then(|mut statement| {
                statement.execute(rusqlite::params![commit.client_commit_id, ops_json, now])
            })
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        for operation in &commit.ops {
            let Some(values) = &operation.values else {
                continue;
            };
            let Some(table) = self.schema.table(&operation.table) else {
                continue;
            };
            for column in table
                .columns
                .iter()
                .filter(|column| column.ty == ColumnType::BlobRef)
            {
                let Some(Value::String(raw)) = values.get(&column.name) else {
                    continue;
                };
                let Ok(blob_ref) = serde_json::from_str::<Value>(raw) else {
                    continue;
                };
                let Some(blob_id) = blob_ref.get("blobId").and_then(Value::as_str) else {
                    continue;
                };
                self.conn
                    .execute(
                        "INSERT OR IGNORE INTO _syncular_blob_commit_refs(commit_id, blob_id)
                         SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM _syncular_blobs WHERE blob_id = ?2)",
                        rusqlite::params![commit.client_commit_id, blob_id],
                    )
                    .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            }
        }
        Ok(())
    }

    pub(super) fn delete_outbox_persisted(&self, client_commit_id: &str) -> Result<(), String> {
        self.conn
            .execute(
                "DELETE FROM _syncular_blob_commit_refs WHERE commit_id = ?1",
                rusqlite::params![client_commit_id],
            )
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        self.conn
            .execute(
                "DELETE FROM _syncular_outbox WHERE commit_id = ?1",
                rusqlite::params![client_commit_id],
            )
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        self.conn.execute("DELETE FROM _syncular_row_deliveries WHERE NOT EXISTS(SELECT 1 FROM _syncular_outbox,json_each(ops_json) WHERE json_extract(json_each.value,'$.table')=tbl AND json_extract(json_each.value,'$.rowId')=id)", [])
            .map(|_| ())
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))
    }

    /// §7.2: the journal holds a stored cell only in its canonical shape. A cell
    /// the byte-envelope rule refuses cannot be journaled verbatim.
    fn stored_cell_is_representable(cell: &Value) -> bool {
        cell.is_null()
            || cell.is_string()
            || cell.is_boolean()
            || cell.is_number()
            || is_canonical_bytes_envelope(cell)
    }

    pub(super) fn stored_row_is_representable(value: &Value) -> bool {
        value
            .as_object()
            .is_some_and(|row| row.values().all(Self::stored_cell_is_representable))
    }

    pub(super) fn stored_operation_is_representable(value: &Value) -> bool {
        value.get("table").is_some_and(Value::is_string)
            && value.get("rowId").is_some_and(Value::is_string)
            && value.get("baseVersion").is_none_or(|v| {
                v.as_i64()
                    .is_some_and(|n| n.unsigned_abs() <= MAX_JS_SAFE_INTEGER)
            })
            && match value.get("op").and_then(Value::as_str) {
                Some("upsert") => {
                    value
                        .get("values")
                        .is_some_and(Self::stored_row_is_representable)
                        && value
                            .get("insert")
                            .is_none_or(|insert| *insert == Value::Bool(true))
                }
                Some("delete") => value.get("values").is_none() && value.get("insert").is_none(),
                _ => false,
            }
    }

    /// §7.2/§7.4.4: a dropped commit keeps its operation envelope in the journal
    /// only when the journal reader accepts the serialized operation, which is the
    /// rule `outcome_from_row` applies to this same row later.
    fn outbox_op_is_journalable(operation: &OutboxOp) -> bool {
        serde_json::to_value(CommitOperation::from(operation))
            .is_ok_and(|value| Self::stored_operation_is_representable(&value))
    }

    /// Select failed-intent retention; reload durable retained aggregates.
    pub fn set_retain_failed_commits(&mut self, enabled: bool) -> Result<(), String> {
        self.retain_failed_commits = enabled;
        for (commit, _) in self.failed_commits.iter() {
            for operation in &commit.ops {
                self.overlay_dirty.table(&operation.table);
            }
        }
        self.failed_commits = self.load_failed_commits()?.into();
        for (commit, _) in self.failed_commits.iter() {
            for operation in &commit.ops {
                self.overlay_dirty.table(&operation.table);
            }
        }
        Ok(())
    }

    pub(super) fn load_failed_commits(&self) -> Result<Vec<FailedCommit>, String> {
        let mut statement = self.conn.prepare("SELECT client_commit_id, operations_json, initial_json FROM _syncular_failed_commits ORDER BY seq")
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        rows.map(|row| {
            let (id, operations, initial) =
                row.map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            let operations: Vec<CommitOperation> =
                serde_json::from_str(&operations).map_err(|_| "sync.local_corrupt".to_owned())?;
            let initial =
                serde_json::from_str(&initial).map_err(|_| "sync.local_corrupt".to_owned())?;
            Ok((
                OutboxCommit {
                    client_commit_id: id,
                    ops: operations
                        .into_iter()
                        .map(|op| OutboxOp {
                            upsert: op.op == "upsert",
                            table: op.table,
                            row_id: op.row_id,
                            base_version: op.base_version,
                            values: op.values,
                            insert: op.insert,
                        })
                        .collect(),
                },
                initial,
            ))
        })
        .collect()
    }

    pub(super) fn retain_failed_commit(
        &mut self,
        id: &str,
        operations: &[OutboxOp],
    ) -> Result<(), String> {
        let mut initial = Map::new();
        for operation in operations {
            // A table the current schema removed has no rows to retain.
            let Some(table) = self.schema.table(&operation.table) else {
                continue;
            };
            let initial_row = match self.stored_row(table, &operation.row_id, true)? {
                Some(row) => Some(row),
                None => self.visible_row(table, &operation.row_id)?,
            };
            if let Some((values, _)) = initial_row {
                let mut intended: Map<String, Value> = table
                    .columns
                    .iter()
                    .zip(values.iter())
                    .map(|(column, value)| (column.name.clone(), column_value_to_json(value)))
                    .collect();
                if let Some(patch) = &operation.values {
                    intended.extend(patch.clone());
                }
                initial.insert(
                    serde_json::to_string(&(operation.table.clone(), operation.row_id.clone()))
                        .map_err(|_| "sync.local_corrupt".to_owned())?,
                    Value::Object(intended),
                );
            }
        }
        self.conn.execute("INSERT INTO _syncular_failed_commits(client_commit_id, operations_json, initial_json) VALUES (?1, ?2, ?3)", rusqlite::params![id,
            serde_json::to_string(&operations.iter().map(CommitOperation::from).collect::<Vec<_>>()).map_err(|_| "sync.local_corrupt".to_owned())?,
            serde_json::to_string(&initial).map_err(|_| "sync.local_corrupt".to_owned())?])
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        self.failed_commits.push((
            OutboxCommit {
                client_commit_id: id.to_owned(),
                ops: operations.to_vec(),
            },
            initial,
        ));
        Ok(())
    }

    pub(super) fn drop_failed_commits(
        &mut self,
        matches: impl Fn(&str, &Map<String, Value>) -> bool,
    ) -> Result<Vec<OutboxCommit>, String> {
        let mut doomed = self.drop_acknowledged_rows(&matches)?;
        for (commit, initial) in self.failed_commits.iter() {
            for operation in &commit.ops {
                let key =
                    serde_json::to_string(&(operation.table.clone(), operation.row_id.clone()))
                        .map_err(|_| "sync.local_corrupt".to_owned())?;
                if initial
                    .get(&key)
                    .and_then(Value::as_object)
                    .is_some_and(|values| matches(&operation.table, values))
                {
                    doomed.push(commit.clone());
                    break;
                }
            }
        }
        for commit in &doomed {
            self.conn
                .execute(
                    "DELETE FROM _syncular_failed_commits WHERE client_commit_id = ?1",
                    rusqlite::params![commit.client_commit_id],
                )
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        }
        for commit in &doomed {
            self.conn.execute("UPDATE _syncular_commit_outcomes SET operations_json = NULL, results_json = '[]' WHERE client_commit_id = ?1", rusqlite::params![commit.client_commit_id]).map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        }
        self.conflicts.retain(|record| {
            !doomed
                .iter()
                .any(|commit| commit.client_commit_id == record.client_commit_id)
        });
        self.rejections.retain(|record| {
            !doomed
                .iter()
                .any(|commit| commit.client_commit_id == record.client_commit_id)
        });
        self.failed_commits.retain(|(commit, _)| {
            !doomed
                .iter()
                .any(|dropped| dropped.client_commit_id == commit.client_commit_id)
        });
        for commit in &doomed {
            for operation in &commit.ops {
                self.overlay_dirty.table(&operation.table);
            }
        }
        Ok(doomed)
    }

    /// Record one commit of local mutations. The returned commit ID is the
    /// §2.3 idempotency key. Failures are structured so callers read
    /// `code`/`message`/`details` instead of parsing a string prefix.
    pub fn mutate(&mut self, mutations: Vec<Mutation>) -> Result<String, ClientError> {
        let prior = self.storage_failure.borrow_mut().take();
        let outcome = self
            .prepare_mutations(mutations)
            .and_then(|ops| Ok(self.record_outbox_commit(ops, None)?));
        self.finish_authoring(prior, outcome)
    }

    /// §7.1: validate one commit's mutations into outbox operations.
    pub(super) fn prepare_mutations(
        &self,
        mutations: Vec<Mutation>,
    ) -> Result<Vec<OutboxOp>, ClientError> {
        {
            if mutations.is_empty() {
                return Err(
                    "sync.invalid_request: a commit must contain at least one operation (§6.1)"
                        .to_owned()
                        .into(),
                );
            }
            let mut ops: Vec<OutboxOp> = Vec::with_capacity(mutations.len());
            // §7.1: a patch reads the row as the commit's earlier operations
            // leave it: the values an earlier upsert wrote, or None after an
            // earlier delete. A patch changes neither presence nor a scope
            // column, so it records nothing.
            let tracks_patch_bases = mutations
                .iter()
                .any(|op| matches!(op, Mutation::Patch { .. }));
            let mut staged: HashMap<(String, String), usize> = HashMap::new();
            for mutation in mutations {
                match mutation {
                    Mutation::Patch {
                        table,
                        values,
                        base_version,
                    } => {
                        let schema_table = self
                            .schema
                            .table(&table)
                            .ok_or_else(|| "sync.unknown_table".to_owned())?;
                        let values = normalize_values_casing(schema_table, values)?;
                        let row_id = render_row_id_json(values.get(&schema_table.primary_key))?;
                        let base = staged
                            .get(&(table.clone(), row_id.clone()))
                            .map(|&index| &ops[index].values);
                        ops.push(self.prepare_patch(
                            &table,
                            &row_id,
                            values,
                            base_version,
                            base,
                        )?);
                    }
                    Mutation::Upsert {
                        table,
                        values,
                        base_version,
                    } => {
                        let schema_table = self.schema.table(&table).ok_or_else(|| {
                            format!("sync.unknown_table: unknown table {table:?}")
                        })?;
                        // §5: value keys are accepted in snake_case AND the
                        // generated row types' camelCase; normalize to SQL truth
                        // before the pk lookup / codec see them.
                        let values = normalize_values_casing(schema_table, values)?;
                        let row_id = render_row_id_json(values.get(&schema_table.primary_key))?;
                        // §6.7 `mutate` marks every column present: fill missing
                        // nullable columns with NULL before the payload is built.
                        let values = full_row_values(schema_table, values)?;
                        self.refuse_sealed_row(schema_table, &row_id)?;
                        // §5.11: validate the payload encodes with the current
                        // codec. A key-selection or unknown-key failure is a
                        // durable rejection at the push seam (§10.3), never an
                        // author-time error. Full-row `mutate` presents every
                        // column, so no stored fallback is needed.
                        self.validate_author_encode(schema_table, &row_id, &values)?;
                        // §7.1 insert intent: the row is absent from the
                        // visible replica at call time, before this batch
                        // applies anything.
                        let insert = !self.visible_row_exists(schema_table, &row_id)?;
                        if tracks_patch_bases {
                            staged.insert((table.clone(), row_id.clone()), ops.len());
                        }
                        ops.push(OutboxOp {
                            upsert: true,
                            table,
                            row_id,
                            base_version,
                            values: Some(values),
                            insert,
                        });
                    }
                    Mutation::Delete {
                        table,
                        row_id,
                        base_version,
                    } => {
                        let schema_table = self.schema.table(&table).ok_or_else(|| {
                            format!("sync.unknown_table: unknown table {table:?}")
                        })?;
                        self.refuse_sealed_row(schema_table, &row_id)?;
                        // §2.4: the server rejects a rowId holding U+0000.
                        if row_id.contains('\0') {
                            return Err("sync.invalid_request: rowId holds U+0000 (§2.4)"
                                .to_owned()
                                .into());
                        }
                        if tracks_patch_bases {
                            staged.insert((table.clone(), row_id.clone()), ops.len());
                        }
                        ops.push(OutboxOp {
                            upsert: false,
                            table,
                            row_id,
                            base_version,
                            values: None,
                            insert: false,
                        });
                    }
                }
            }
            Ok(ops)
        }
    }

    /// Scope the retained `storage_failure` diagnostic to this call so an
    /// earlier operation's failure cannot classify a new one, and surface the
    /// call's own classified failure with its details. A fresh classified
    /// failure replaces the retained diagnostic; otherwise the earlier one is
    /// kept for the next sync.
    pub(super) fn finish_authoring<T>(
        &self,
        prior: Option<QueryReadFailure>,
        outcome: Result<T, ClientError>,
    ) -> Result<T, ClientError> {
        let fresh = self.storage_failure.borrow_mut().take();
        *self.storage_failure.borrow_mut() = fresh.clone().or(prior);
        outcome.map_err(|error| fresh.map(ClientError::from).unwrap_or(error))
    }

    /// `decides` names the active outcome this commit replaces (§7.2.2); the
    /// outcome records it as its pending decision in the same transaction.
    pub(super) fn record_outbox_commit(
        &mut self,
        ops: Vec<OutboxOp>,
        decides: Option<&str>,
    ) -> Result<String, String> {
        let commit = OutboxCommit {
            client_commit_id: uuid::Uuid::new_v4().to_string(),
            ops,
        };
        self.begin_observation("syncular_mutation")?;
        let mut batch = ChangeAccumulator::default();
        for op in &commit.ops {
            let mut precise = self.record_row_scopes(&mut batch, &op.table, &op.row_id, false);
            if let Some(values) = &op.values {
                if let Some(table) = self.schema.table(&op.table) {
                    for scope in &table.scope_variables {
                        if let Some(Value::String(value)) = values.get(&scope.column) {
                            batch.scope(&op.table, format!("{}:{value}", scope.prefix));
                            precise = true;
                        }
                    }
                }
            }
            if !precise {
                batch.table(&op.table);
            }
        }
        let persisted = self.persist_outbox_insert(&commit).and_then(|()| {
            let Some(outcome) = decides else {
                return Ok(());
            };
            batch.outcomes = true;
            let updated = self
                .conn
                .execute(
                    "UPDATE _syncular_commit_outcomes SET replacement_client_commit_id = ?1
                      WHERE client_commit_id = ?2 AND resolution = 'active'
                        AND replacement_client_commit_id IS NULL",
                    rusqlite::params![commit.client_commit_id, outcome],
                )
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            if updated == 1 {
                Ok(())
            } else {
                Err(REPLACEMENT_PENDING.to_owned())
            }
        });
        if let Err(error) = persisted {
            self.rollback_observation("syncular_mutation");
            return Err(error);
        }
        // A clean overlay contains the FIFO fold of every previous commit, so
        // the new commit applies over it. §7.1: an operation that does not
        // apply (a secondary unique collision) fails the whole commit; the
        // savepoint rollback removes the outbox entry and every visible write.
        // The append undoes itself: a rollback capture would copy the outbox.
        let was_dirty = self.overlay_dirty.snapshot();
        let id = commit.client_commit_id.clone();
        let appended = self.rebuild_overlay_if_dirty().and_then(|()| {
            commit
                .ops
                .iter()
                .try_for_each(|op| self.apply_outbox_op(op))?;
            self.outbox.push(Arc::new(commit));
            batch.status = true;
            self.finish_observation("syncular_mutation", batch)
                .inspect_err(|_| drop(self.outbox.pop()))
        });
        if let Err(error) = appended {
            self.rollback_observation("syncular_mutation");
            self.overlay_dirty.restore(was_dirty);
            return Err(error);
        }
        Ok(id)
    }

    /// Record one §6.1 sparse upsert: the primary key plus the supplied
    /// non-scope columns are present; every other column is absent and stays
    /// untouched on the server and in the local overlay. An absent local base
    /// refuses the whole batch with sync.row_missing before enqueueing (§7.1).
    /// Failures are structured so callers read `code`/`message`/`details`.
    pub fn patch(
        &mut self,
        table: &str,
        row_id: &str,
        partial: Map<String, Value>,
        base_version: Option<i64>,
    ) -> Result<String, ClientError> {
        let prior = self.storage_failure.borrow_mut().take();
        let outcome = self.perform_patch(table, row_id, partial, base_version);
        self.finish_authoring(prior, outcome)
    }

    /// The unscoped patch body. Public authoring entry points scope
    /// `storage_failure` around the whole operation, including any pre-read.
    pub(super) fn perform_patch(
        &mut self,
        table: &str,
        row_id: &str,
        partial: Map<String, Value>,
        base_version: Option<i64>,
    ) -> Result<String, ClientError> {
        let operation = self.prepare_patch(table, row_id, partial, base_version, None)?;
        Ok(self.record_outbox_commit(vec![operation], None)?)
    }

    /// `staged` is the row as the batch's earlier operations leave it
    /// (`Some(None)` after a delete); `None` reads the visible replica.
    fn prepare_patch(
        &self,
        table: &str,
        row_id: &str,
        partial: Map<String, Value>,
        base_version: Option<i64>,
        staged: Option<&Option<Map<String, Value>>>,
    ) -> Result<OutboxOp, ClientError> {
        let schema_table = self
            .schema
            .table(table)
            .ok_or_else(|| format!("sync.unknown_table: unknown table {table:?}"))?;
        let partial = normalize_values_casing(schema_table, partial)?;
        if let Some(pk) = partial.get(&schema_table.primary_key) {
            if render_row_id_json(Some(pk)).ok().as_deref() != Some(row_id) {
                return Err(invalid_authoring(
                    "patch cannot change the primary key",
                    json!({ "table": table }),
                ));
            }
        }
        let exists = match staged {
            Some(row) => row.is_some(),
            None => self.visible_row_exists(schema_table, row_id)?,
        };
        if !exists {
            return Err("sync.row_missing: a sparse patch requires a local row"
                .to_owned()
                .into());
        }
        self.refuse_sealed_row(schema_table, row_id)?;
        // §3.4 rule 5 / §6.2: scope columns are immutable on update. The
        // server accepts a present scope column whose value equals the
        // stored row and applies it as a no-op, so a decoded envelope
        // round-trips. The local row is the only value the client can prove
        // equality against; when the row is absent locally the client cannot
        // prove equality against the server's stored row and fails closed.
        // A primary key that is also a scope column needs no stored-row
        // read: the primary key in a sparse payload is by construction the
        // row id being patched (§6.1), so its value is proven equal already.
        for scope in &schema_table.scope_variables {
            if !partial.contains_key(&scope.column) || scope.column == schema_table.primary_key {
                continue;
            }
            let Some(column) = schema_table
                .columns
                .iter()
                .find(|column| column.name == scope.column)
            else {
                continue;
            };
            let stored = match staged {
                Some(row) => row.as_ref().and_then(|row| {
                    json_to_column_value(column, row.get(&scope.column))
                        .ok()
                        .map(|value| column_value_to_json(&value))
                }),
                None => self
                    .conn
                    .query_row(
                        &format!(
                            "SELECT {} FROM {} WHERE {}",
                            quote_ident(&scope.column),
                            visible_table(&schema_table.name),
                            row_id_predicate(schema_table)
                        ),
                        rusqlite::params![row_id],
                        |row| Ok(sql_ref_to_json(column, row.get_ref(0)?)),
                    )
                    .optional()
                    .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?,
            };
            // Decode the supplied value through the same column-type path the
            // rest of the patch encoding uses, so a value that only equals
            // the stored one in another number representation still compares
            // equal.
            let incoming = json_to_column_value(column, partial.get(&scope.column))
                .ok()
                .map(|value| column_value_to_json(&value));
            // A stored blob never equals a patch value, matching the server's
            // scope-column comparison (§3.4): bytes are unstorable as scope
            // values.
            let equal = stored.as_ref().is_some_and(|stored| {
                stored.get("$bytes").is_none() && incoming.as_ref() == Some(stored)
            });
            if !equal {
                return Err(invalid_authoring(
                    "patch cannot write a scope column (§3.4)",
                    json!({ "table": table, "column": scope.column }),
                ));
            }
        }
        let mut values = partial;
        // Presence-set semantics: a proven-equal scope column is dropped, so
        // the patch leaves the stored value untouched (§6.2).
        for scope in &schema_table.scope_variables {
            values.remove(&scope.column);
        }
        let pk_value = match schema_table.columns[schema_table.pk_index].ty {
            // §2.4: the rowId of an integer key is its canonical decimal form.
            ColumnType::Integer => match row_id.parse::<i64>() {
                Ok(v)
                    if v.to_string() == row_id
                        && (-ssp2::primitives::I64_SAFE_MAX..=ssp2::primitives::I64_SAFE_MAX)
                            .contains(&v) =>
                {
                    Value::from(v)
                }
                _ => {
                    return Err(format!(
                    "sync.invalid_request: table {table:?}: invalid integer primary key {row_id:?}"
                )
                    .into())
                }
            },
            ColumnType::Boolean => match row_id {
                "true" => Value::Bool(true),
                "false" => Value::Bool(false),
                _ => {
                    return Err(format!(
                    "sync.invalid_request: table {table:?}: invalid boolean primary key {row_id:?}"
                )
                    .into())
                }
            },
            _ => Value::from(row_id.to_owned()),
        };
        values.insert(schema_table.primary_key.clone(), pk_value);
        // §6.1: a patch cannot null a non-nullable column.
        if let Some(column) = schema_table
            .columns
            .iter()
            .find(|column| !column.nullable && values.get(&column.name) == Some(&Value::Null))
        {
            return Err(invalid_authoring(
                "a non-nullable column is null (§6.1)",
                json!({ "table": table, "column": column.name }),
            ));
        }
        // §5.11: structural validation only; an absent key-id selector is
        // resolved at the push seam from the stored local row, and a
        // key-selection or unknown-key failure becomes a durable
        // `client.encrypt_failed` rejection there (§10.3), never an
        // author-time error.
        self.validate_author_encode(schema_table, row_id, &values)?;
        Ok(OutboxOp {
            upsert: true,
            table: table.to_owned(),
            row_id: row_id.to_owned(),
            base_version,
            values: Some(values),
            insert: false,
        })
    }

    /// §5.11 key-id fallback: the stored local row's selector value as a
    /// positional row (only the selector slot filled). Returns None when no
    /// selector is configured, the row is locally absent, or the stored
    /// value is not a usable key id. A failed storage read is an error.
    pub(super) fn stored_key_fallback(
        &self,
        table: &TableSchema,
        row_id: &str,
    ) -> Result<Option<Row>, String> {
        let Some(selector) = self.encryption.key_id_columns.get(&table.name) else {
            return Ok(None);
        };
        let Some(index) = table
            .columns
            .iter()
            .position(|column| &column.name == selector)
        else {
            return Ok(None);
        };
        let sql = format!(
            "SELECT {} FROM {} WHERE {}",
            quote_ident(selector),
            visible_table(&table.name),
            row_id_predicate(table)
        );
        let key = self
            .conn
            .query_row(&sql, rusqlite::params![row_id], |row| {
                row.get::<_, Option<String>>(0)
            })
            .optional()
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?
            .flatten()
            .filter(|key| !key.is_empty());
        let Some(key) = key else {
            return Ok(None);
        };
        let mut fallback: Row = vec![None; table.columns.len()];
        fallback[index] = Some(ColumnValue::String(key));
        Ok(Some(fallback))
    }

    /// §5.11/§10.3 author-time encode check: a structural failure (a
    /// non-nullable NULL, a value the codec rejects) is an author-time
    /// error; a key-selection or unknown-key failure is deferred to the push
    /// seam, where it becomes a durable `client.encrypt_failed` rejection.
    fn validate_author_encode(
        &self,
        table: &TableSchema,
        row_id: &str,
        values: &Map<String, Value>,
    ) -> Result<(), String> {
        match encode_sparse_row_json(table, row_id, values, &self.encryption, None) {
            Err(error) if error.starts_with(ENCRYPT_FAILED_CODE) => Ok(()),
            result => result.map(|_| ()),
        }
    }

    /// §5.11/§10.3: drop every pending commit whose push encode fails with
    /// `client.encrypt_failed` (an unresolvable key id or an unknown key) and
    /// raise one durable rejection per commit. `sync()` never aborts for an
    /// encode failure. Mirrors §7.4.4's `drop_incompatible_outbox`, including
    /// undoing the dropped commit's purely-optimistic rows.
    /// §7.1/§7.4.4: drop pending commits whose values the current codec refuses
    /// (an envelope or a type an earlier version accepted). `with_encryption`
    /// additionally drops commits whose §5.11 encryption cannot resolve a key;
    /// the startup boundary leaves those to the send seam, where hosts configure
    /// keys after open. The send path checks only the commits this round pushes
    /// (§8.8): a held commit is never encoded or dropped before it is due.
    /// Recovery runs as one observation. An enclosing observation (the guarded
    /// schema reset) passes its `batch`, so the rejection, outcome, and table
    /// domains join that change event instead of publishing a second one.
    pub(super) fn drop_unencodable_outbox(
        &mut self,
        with_encryption: bool,
        batch: Option<&mut ChangeAccumulator>,
    ) -> Result<bool, String> {
        let mut failures = Vec::new();
        let due = if with_encryption {
            self.pushable_commits()
        } else {
            self.outbox.len()
        };
        for commit in self.outbox.iter().take(due) {
            for op in &commit.ops {
                let Some(table) = self.schema.table(&op.table).filter(|_| op.upsert) else {
                    continue;
                };
                // An insert lacking a non-nullable column is left to
                // `drop_incompatible_outbox` (§7.4.4).
                let Some(values) = op.presented_values(table) else {
                    continue;
                };
                let fallback = self.stored_key_fallback(table, &op.row_id)?;
                let failure = match encode_sparse_row_json(
                    table,
                    &op.row_id,
                    &values,
                    &self.encryption,
                    fallback.as_ref(),
                ) {
                    Err(error) if error.starts_with(ENCRYPT_FAILED_CODE) => {
                        with_encryption.then_some((error, ENCRYPT_FAILED_CODE))
                    }
                    // §7.1/§7.4.4: a value the current codec refuses was
                    // persisted by a version that accepted it; it leaves
                    // through the incompatible-outbox path, so the FIFO
                    // queue never wedges.
                    Err(error) if error.starts_with(INVALID_REQUEST_CODE) => Some((
                        LEGACY_VALUE_REFUSAL_MESSAGE.to_owned(),
                        OUTBOX_INCOMPATIBLE_CODE,
                    )),
                    _ => None,
                };
                if let Some((error, code)) = failure {
                    failures.push((commit.clone(), error, code));
                    break;
                }
            }
        }
        if failures.is_empty() {
            return Ok(false);
        }
        self.reject_outbox_commits(
            failures
                .into_iter()
                .map(|(commit, message, code)| {
                    let details = (code == OUTBOX_INCOMPATIBLE_CODE).then(|| RejectionDetails {
                        field_paths: None,
                        reason: Some(INVALID_STORED_VALUES_REASON.to_owned()),
                        required_action: None,
                        references: None,
                    });
                    (commit, message, code, details)
                })
                .collect(),
            batch,
        )?;
        Ok(true)
    }

    /// §7.4.4 client-local terminal drop of pending commits, each journaled as a
    /// rejection with `code` and `details`. Every code except
    /// `sync.outbox_incompatible` keeps the retained intent.
    #[allow(clippy::type_complexity)]
    pub(super) fn reject_outbox_commits(
        &mut self,
        failures: Vec<(
            Arc<OutboxCommit>,
            String,
            &'static str,
            Option<RejectionDetails>,
        )>,
        batch: Option<&mut ChangeAccumulator>,
    ) -> Result<(), String> {
        // §7.4.4: one observation covers the durable outcome writes, the outbox
        // removal, the in-memory drop, and the overlay rebuild, so a storage fault
        // leaves the replica and the client unchanged, a successful recovery
        // publishes one batch with the rejection, outcome, and table domains, and
        // an ordinary open with nothing to recover publishes nothing.
        let rollback = self.capture();
        let owns_observation = batch.is_none();
        let owns_transaction = self.conn.is_autocommit();
        let mut domains = ChangeAccumulator::default();
        if owns_observation {
            self.begin_observation("syncular_value_recovery")?;
        }
        let dropped = (|| -> Result<(), String> {
            for (commit, message, code, details) in failures {
                if self.retain_failed_commits && code != OUTBOX_INCOMPATIBLE_CODE {
                    self.retain_failed_commit(&commit.client_commit_id, &commit.ops)?;
                }
                let representable = commit.ops.iter().all(Self::outbox_op_is_journalable);
                let rejection = RejectionRecord {
                    client_commit_id: commit.client_commit_id.clone(),
                    op_index: 0,
                    code: code.to_owned(),
                    message,
                    retryable: false,
                    details,
                    operation: representable
                        .then(|| commit.ops.first())
                        .flatten()
                        .map(CommitOperation::from),
                };
                self.persist_commit_outcome(
                    &commit.client_commit_id,
                    CommitOutcomeStatus::Rejected,
                    &[CommitOperationOutcome::Error {
                        rejection: rejection.clone(),
                    }],
                    representable.then_some(commit.ops.as_slice()),
                )?;
                self.leave_through(&commit.client_commit_id);
                self.delete_outbox_persisted(&commit.client_commit_id)?;
                self.outbox
                    .retain(|candidate| candidate.client_commit_id != commit.client_commit_id);
                self.rejections.push(rejection);
                for operation in &commit.ops {
                    domains.table(operation.table.as_str());
                    self.overlay_dirty.table(&operation.table);
                }
            }
            domains.status = true;
            domains.rejections = true;
            domains.outcomes = true;
            self.prune_commit_outcomes()?;
            // The dropped commits' tables are re-derived from the surviving
            // base + outbox.
            self.rebuild_overlay_if_dirty()?;
            Ok(())
        })();
        let result = match batch {
            Some(batch) => {
                if dropped.is_ok() {
                    for table in domains.tables.keys() {
                        batch.table(table.as_str());
                    }
                    batch.status |= domains.status;
                    batch.rejections |= domains.rejections;
                    batch.outcomes |= domains.outcomes;
                }
                dropped
            }
            None => {
                dropped.and_then(|()| self.finish_observation("syncular_value_recovery", domains))
            }
        };
        if let Err(error) = result {
            if owns_observation {
                if owns_transaction {
                    if let Err(rollback) = self.conn.execute_batch("ROLLBACK") {
                        let mut failure = self.storage_failure.borrow_mut();
                        let failure =
                            failure.get_or_insert_with(|| QueryReadFailure::from(error.clone()));
                        failure.rollback_failure = Some(Box::new(QueryReadFailure::from(rollback)));
                    }
                } else {
                    self.rollback_observation("syncular_value_recovery");
                }
            }
            self.restore(rollback);
            return Err(error);
        }
        Ok(())
    }

    pub fn pending_commit_ids(&self) -> Vec<String> {
        self.outbox
            .iter()
            .map(|c| c.client_commit_id.clone())
            .collect()
    }

    /// §7.1: every pending commit in FIFO order, as the TypeScript client's
    /// `pendingCommits()` returns it.
    pub fn pending_commits(&self) -> Result<Vec<PendingCommit>, String> {
        let mut stmt = self
            .conn
            .prepare_cached(
                "SELECT seq, commit_id, created_at_ms, ops_json FROM _syncular_outbox ORDER BY seq",
            )
            .map_err(|error| error.to_string())?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .map_err(|error| error.to_string())?;
        rows.map(|row| {
            let (seq, client_commit_id, created_at_ms, raw) =
                row.map_err(|error| error.to_string())?;
            let operations = serde_json::from_str(&raw).map_err(|error| {
                format!("invalid persisted outbox {client_commit_id:?}: {error}")
            })?;
            Ok(PendingCommit {
                seq,
                client_commit_id,
                created_at_ms,
                operations,
            })
        })
        .collect()
    }

    /// §6.1: the sparse push payload bytes of every pending upsert operation,
    /// FIFO — exactly what the next push round would put on the wire. Used by
    /// conformance B.21(h) to pin cross-core byte identity.
    pub fn pending_payloads(&self) -> Result<Vec<Vec<u8>>, String> {
        let mut payloads = Vec::new();
        for commit in self.outbox.iter() {
            for op in &commit.ops {
                let Some(table) = self.schema.table(&op.table).filter(|_| op.upsert) else {
                    continue;
                };
                let Some(values) = op.presented_values(table) else {
                    continue;
                };
                let fallback = self.stored_key_fallback(table, &op.row_id)?;
                if let Ok(payload) = encode_sparse_row_json(
                    table,
                    &op.row_id,
                    &values,
                    &self.encryption,
                    fallback.as_ref(),
                ) {
                    payloads.push(payload);
                }
            }
        }
        Ok(payloads)
    }

    pub fn conflicts(&self) -> &[ConflictRecord] {
        &self.conflicts
    }

    pub fn rejections(&self) -> &[RejectionRecord] {
        &self.rejections
    }

    /// §3.3: drop pending commits whose upserts provably land in the
    /// revoked effective scopes and no other owner covers (row ownership)
    /// — whole-commit, never per-operation.
    pub(super) fn drop_doomed_outbox(
        &mut self,
        table: &TableSchema,
        effective: &[(String, Vec<String>)],
        owners: &[Vec<(String, Vec<String>)>],
    ) -> Result<bool, String> {
        let doomed: Vec<_> =
            self.outbox
                .iter()
                .filter(|commit| {
                    commit.ops.iter().any(|op| {
                        op.upsert
                            && op.table == table.name
                            && op.values.as_ref().is_some_and(|values| {
                                owns_local_row(table, effective, owners, values)
                            })
                    })
                })
                .cloned()
                .collect();
        if doomed.is_empty() {
            return Ok(false);
        }
        let mut rejections = Vec::new();
        for commit in &doomed {
            let results = commit
                .ops
                .iter()
                .enumerate()
                .map(|(op_index, operation)| {
                    self.overlay_dirty.table(&operation.table);
                    let rejection = RejectionRecord {
                        client_commit_id: commit.client_commit_id.clone(),
                        op_index: op_index as i32,
                        code: "sync.scope_revoked".to_owned(),
                        message: "the commit was dropped because its effective scope was revoked"
                            .to_owned(),
                        retryable: false,
                        details: None,
                        operation: Some(CommitOperation::from(operation)),
                    };
                    rejections.push(rejection.clone());
                    CommitOperationOutcome::Error { rejection }
                })
                .collect::<Vec<_>>();
            self.persist_commit_outcome(
                &commit.client_commit_id,
                CommitOutcomeStatus::Rejected,
                &results,
                Some(&commit.ops),
            )?;
            self.leave_through(&commit.client_commit_id);
            self.delete_outbox_persisted(&commit.client_commit_id)?;
        }
        self.prune_commit_outcomes()?;
        let doomed_ids = doomed
            .iter()
            .map(|commit| commit.client_commit_id.as_str())
            .collect::<BTreeSet<_>>();
        self.outbox
            .retain(|commit| !doomed_ids.contains(commit.client_commit_id.as_str()));
        self.rejections.extend(rejections);
        Ok(true)
    }
}
