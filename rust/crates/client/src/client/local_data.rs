use super::observation::ChangeAccumulator;
use super::outcomes::is_local_operation_code_like;
use super::storage::{base_table, meta_get, quote_ident, sql_ref_to_json};
use super::windows::{covers, load_units, local_scope_predicate, pair_scopes, save_unit};
use super::SyncClient;
use crate::api::{
    ClientError, CommitOperation, CommitOperationOutcome, CommitOutcomeStatus, LocalDataPurgeInput,
    LocalDataPurgeResult, LocalDataPurgeTarget, LocalDataRebootstrapInput,
    LocalDataRebootstrapResult, RejectionRecord, SyncIntent, UnitRecord, UnitStatus,
};
use crate::values::render_row_id_json;
use rusqlite::types::Value as SqlValue;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use ssp2::segment::ColumnType;
use std::collections::{BTreeMap, BTreeSet};

const LOCAL_REBOOTSTRAP_RECEIPT_VERSION: u8 = 2;
pub(super) const MAX_JS_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// §5.11: the first-open repair's erasure record (`<key>:erased`).
pub(super) const PURGE_REPAIR_KEY: &str = "localPurgeRepair";

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PersistedLocalDataRebootstrapReceipt {
    version: u8,
    retained_commits: u64,
    reset_subscriptions: u64,
}

fn invalid_local_rebootstrap_receipt() -> String {
    "sync.local_corrupt: persisted local rebootstrap receipt is invalid".to_owned()
}

pub(super) fn encode_local_rebootstrap_receipt(
    retained_commits: usize,
    reset_subscriptions: usize,
) -> Result<String, String> {
    let retained_commits =
        u64::try_from(retained_commits).map_err(|_| invalid_local_rebootstrap_receipt())?;
    let reset_subscriptions =
        u64::try_from(reset_subscriptions).map_err(|_| invalid_local_rebootstrap_receipt())?;
    if retained_commits > MAX_JS_SAFE_INTEGER || reset_subscriptions > MAX_JS_SAFE_INTEGER {
        return Err(invalid_local_rebootstrap_receipt());
    }
    serde_json::to_string(&PersistedLocalDataRebootstrapReceipt {
        version: LOCAL_REBOOTSTRAP_RECEIPT_VERSION,
        retained_commits,
        reset_subscriptions,
    })
    .map_err(|_| invalid_local_rebootstrap_receipt())
}

pub(super) fn decode_local_rebootstrap_receipt(value: &str) -> Result<(usize, usize), String> {
    // Pre-0.15.36 markers proved application but did not retain the receipt.
    if value == "v1" {
        return Ok((0, 0));
    }
    let receipt: PersistedLocalDataRebootstrapReceipt =
        serde_json::from_str(value).map_err(|_| invalid_local_rebootstrap_receipt())?;
    if receipt.version != LOCAL_REBOOTSTRAP_RECEIPT_VERSION
        || receipt.retained_commits > MAX_JS_SAFE_INTEGER
        || receipt.reset_subscriptions > MAX_JS_SAFE_INTEGER
    {
        return Err(invalid_local_rebootstrap_receipt());
    }
    Ok((
        usize::try_from(receipt.retained_commits)
            .map_err(|_| invalid_local_rebootstrap_receipt())?,
        usize::try_from(receipt.reset_subscriptions)
            .map_err(|_| invalid_local_rebootstrap_receipt())?,
    ))
}

#[derive(Debug, Clone)]
struct CompiledLocalDataPurgeTarget {
    table: String,
    selectors: Vec<(String, Vec<String>)>,
}

struct CompiledLocalDataPurge {
    targets: Vec<CompiledLocalDataPurgeTarget>,
    projections: BTreeSet<String>,
    canonical_plan: String,
}

const MAX_LOCAL_PURGE_TARGETS: usize = 1024;
const MAX_LOCAL_PURGE_SELECTORS: usize = 8;
const MAX_LOCAL_PURGE_VALUES: usize = 128;
const MAX_LOCAL_PURGE_VALUE_LENGTH: usize = 256;

impl SyncClient {
    // -- application-authorized local purge ---------------------------------------

    fn compile_local_data_purge(
        &self,
        input: &LocalDataPurgeInput,
    ) -> Result<CompiledLocalDataPurge, String> {
        let invalid = |message: String| format!("sync.invalid_request: {message}");
        if input.purge_id.is_empty()
            || input.purge_id.len() > 128
            || !is_local_operation_code_like(&input.purge_id)
        {
            return Err(invalid(
                "local purge purgeId must be a 1–128 character code-like identifier".to_owned(),
            ));
        }
        if input.targets.is_empty() || input.targets.len() > MAX_LOCAL_PURGE_TARGETS {
            return Err(invalid(format!(
                "local purge needs between 1 and {MAX_LOCAL_PURGE_TARGETS} targets"
            )));
        }

        let mut deduplicated: BTreeMap<
            String,
            (CompiledLocalDataPurgeTarget, LocalDataPurgeTarget),
        > = BTreeMap::new();
        let mut projections = BTreeSet::new();
        for target in &input.targets {
            let (table_name, raw_selectors) = match target {
                LocalDataPurgeTarget::Table { table, selectors } => (table, selectors),
                LocalDataPurgeTarget::Projection { projection } => {
                    projections.insert(projection.clone());
                    continue;
                }
            };
            let table = self.schema.table(table_name).ok_or_else(|| {
                invalid(format!("local purge names unknown table {:?}", table_name))
            })?;
            if raw_selectors.is_empty() || raw_selectors.len() > MAX_LOCAL_PURGE_SELECTORS {
                return Err(invalid(format!(
                    "local purge target {:?} needs between 1 and {MAX_LOCAL_PURGE_SELECTORS} selectors",
                    table_name
                )));
            }
            let mut selectors = Vec::with_capacity(raw_selectors.len());
            let mut canonical_selectors = BTreeMap::new();
            for (column_name, raw_values) in raw_selectors {
                let Some((column_index, column)) = table
                    .columns
                    .iter()
                    .enumerate()
                    .find(|(_, column)| column.name == *column_name)
                else {
                    return Err(invalid(format!(
                        "local purge target {:?} names unknown column {:?}",
                        table_name, column_name
                    )));
                };
                let encrypted = table
                    .encrypted_columns
                    .iter()
                    .any(|candidate| candidate.index == column_index);
                if column.ty != ColumnType::String || encrypted {
                    return Err(invalid(format!(
                        "local purge selector {:?}.{:?} must be a plaintext string column",
                        table_name, column_name
                    )));
                }
                if raw_values.is_empty() || raw_values.len() > MAX_LOCAL_PURGE_VALUES {
                    return Err(invalid(format!(
                        "local purge selector {:?}.{:?} needs between 1 and {MAX_LOCAL_PURGE_VALUES} values",
                        table_name, column_name
                    )));
                }
                let mut values = raw_values.clone();
                values.sort();
                values.dedup();
                if values.iter().any(|value| {
                    value.is_empty()
                        || value.len() > MAX_LOCAL_PURGE_VALUE_LENGTH
                        || !is_local_operation_code_like(value)
                }) {
                    return Err(invalid(format!(
                        "local purge selector values must be 1–{MAX_LOCAL_PURGE_VALUE_LENGTH} character code-like identifiers"
                    )));
                }
                selectors.push((column_name.clone(), values.clone()));
                canonical_selectors.insert(column_name.clone(), values);
            }
            let canonical = LocalDataPurgeTarget::Table {
                table: table_name.clone(),
                selectors: canonical_selectors,
            };
            let key = serde_json::to_string(&canonical).map_err(|error| error.to_string())?;
            deduplicated.insert(
                key,
                (
                    CompiledLocalDataPurgeTarget {
                        table: table_name.clone(),
                        selectors,
                    },
                    canonical,
                ),
            );
        }
        let (targets, mut canonical): (Vec<_>, Vec<_>) = deduplicated.into_values().unzip();
        canonical.extend(
            projections
                .iter()
                .map(|name| LocalDataPurgeTarget::Projection {
                    projection: name.clone(),
                }),
        );
        let canonical_plan =
            serde_json::to_string(&canonical).map_err(|error| error.to_string())?;
        Ok(CompiledLocalDataPurge {
            targets,
            projections,
            canonical_plan,
        })
    }

    fn local_purge_base_row_ids(
        &self,
        targets: &[CompiledLocalDataPurgeTarget],
    ) -> Result<BTreeMap<String, BTreeSet<String>>, String> {
        let mut by_table: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        for target in targets {
            let table = self
                .schema
                .table(&target.table)
                .ok_or_else(|| format!("sync.invalid_request: unknown table {:?}", target.table))?;
            let mut clauses = Vec::with_capacity(target.selectors.len());
            let mut params = Vec::new();
            for (column, values) in &target.selectors {
                clauses.push(format!(
                    "{} IN ({})",
                    quote_ident(column),
                    values.iter().map(|_| "?").collect::<Vec<_>>().join(", ")
                ));
                params.extend(values.iter().cloned().map(SqlValue::Text));
            }
            let sql = format!(
                "SELECT CAST({} AS TEXT) FROM {} WHERE {}",
                quote_ident(&table.primary_key),
                base_table(&target.table),
                clauses.join(" AND ")
            );
            let mut statement = self
                .conn
                .prepare(&sql)
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            let rows = statement
                .query_map(rusqlite::params_from_iter(params), |row| {
                    let value = sql_ref_to_json(&table.columns[table.pk_index], row.get_ref(0)?);
                    render_row_id_json(Some(&value))
                        .map_err(|message| rusqlite::Error::ToSqlConversionFailure(message.into()))
                })
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            let ids = by_table.entry(target.table.clone()).or_default();
            for row in rows {
                ids.insert(
                    row.map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?,
                );
            }
        }
        Ok(by_table)
    }

    fn local_purge_values_match(
        target: &CompiledLocalDataPurgeTarget,
        values: &Map<String, Value>,
    ) -> bool {
        target.selectors.iter().all(|(column, allowed)| {
            values
                .get(column)
                .and_then(Value::as_str)
                .is_some_and(|value| allowed.iter().any(|candidate| candidate == value))
        })
    }

    /// Apply one host-authorized local security purge. The host MUST gate the
    /// corresponding subscriptions first; this primitive owns local SQLite
    /// cleanup and never grants/revokes server authority by itself.
    pub fn purge_local_data(
        &mut self,
        input: &LocalDataPurgeInput,
    ) -> Result<LocalDataPurgeResult, ClientError> {
        let CompiledLocalDataPurge {
            targets,
            projections,
            canonical_plan,
        } = self.compile_local_data_purge(input)?;
        for name in &projections {
            self.lookup_projection(name)?;
        }
        let meta_key = format!("localPurge:{}", input.purge_id);
        let applied_plan = self
            .conn
            .query_row(
                "SELECT value FROM _syncular_meta WHERE key = ?1",
                rusqlite::params![meta_key],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        if let Some(applied_plan) = applied_plan {
            if applied_plan != canonical_plan {
                return Err(format!(
                    "sync.invalid_request: local purge id {:?} was already used with a different plan",
                    input.purge_id
                ).into());
            }
            // A retry after an unfinished rewrite finishes it.
            self.require_previous_version_gone()?;
            self.erase_purged_pages(&meta_key)?;
            return Ok(LocalDataPurgeResult {
                already_applied: true,
                purged_rows: 0,
                dropped_commits: 0,
            });
        }

        // RFC 0005 D7: the container file cannot be a purge target (its name is
        // not in the running schema), so purge drops it as a fixed step, before
        // any mirror row is touched and unconditionally.
        let _ = self.drop_previous_version();

        let rollback = self.capture();
        self.begin_observation("syncular_local_purge")?;
        let applied = (|| -> Result<(ChangeAccumulator, LocalDataPurgeResult), String> {
            let mut batch = ChangeAccumulator::default();
            let mut purged_rows = 0;
            for name in &projections {
                purged_rows += self.clear_projection(name, None)?;
                batch.table(name);
            }
            if targets.is_empty() {
                self.set_meta(&meta_key, &canonical_plan)?;
                return Ok((batch, LocalDataPurgeResult { already_applied: false, purged_rows, dropped_commits: 0 }));
            }
            let row_ids = self.local_purge_base_row_ids(&targets)?;
            let retained_dropped = self.drop_failed_commits(|table, values| {
                targets.iter().any(|target| {
                    target.table == table && Self::local_purge_values_match(target, values)
                })
            })?;
            let doomed = self
                .outbox
                .iter()
                .filter(|commit| {
                    commit.ops.iter().any(|operation| {
                        let matching_targets = targets
                            .iter()
                            .filter(|target| target.table == operation.table)
                            .collect::<Vec<_>>();
                        if matching_targets.is_empty() {
                            return false;
                        }
                        if row_ids
                            .get(&operation.table)
                            .is_some_and(|ids| ids.contains(&operation.row_id))
                        {
                            return true;
                        }
                        operation.values.as_ref().is_some_and(|values| {
                            matching_targets
                                .iter()
                                .any(|target| Self::local_purge_values_match(target, values))
                        })
                    })
                })
                .cloned()
                .collect::<Vec<_>>();
            let doomed_ids = doomed
                .iter()
                .map(|commit| commit.client_commit_id.clone())
                .collect::<BTreeSet<_>>();
            for commit in &retained_dropped {
                batch.conflicts = true;
                batch.rejections = true;
                batch.outcomes = true;
                for operation in &commit.ops {
                    batch.table(&operation.table);
                }
            }
            let mut rejections = Vec::new();
            // §5.11 purge erasure: the journal keeps a dropped commit's identity and
            // codes, never its operations, so no purged value survives in it.
            for commit in &doomed {
                for operation in &commit.ops {
                    batch.table(&operation.table);
                    self.overlay_dirty.table(&operation.table);
                }
                let results = (0..commit.ops.len())
                    .map(|op_index| {
                        let rejection = RejectionRecord {
                            client_commit_id: commit.client_commit_id.clone(),
                            op_index: op_index as i32,
                            code: "client.local_data_purged".to_owned(),
                            message: "the commit was dropped by an application-authorized local data purge".to_owned(),
                            retryable: false,
                            details: None,
                            operation: None,
                        };
                        rejections.push(rejection.clone());
                        CommitOperationOutcome::Error { rejection }
                    })
                    .collect::<Vec<_>>();
                self.persist_commit_outcome(
                    &commit.client_commit_id,
                    CommitOutcomeStatus::Rejected,
                    &results,
                    None,
                )?;
                self.leave_through(&commit.client_commit_id);
                self.delete_outbox_persisted(&commit.client_commit_id)?;
            }
            if !doomed.is_empty() {
                self.outbox
                    .retain(|commit| !doomed_ids.contains(&commit.client_commit_id));
                self.rejections.extend(rejections);
                self.prune_commit_outcomes()?;
                batch.status = true;
                batch.rejections = true;
                batch.outcomes = true;
            }

            // §7.3.4: a unit whose cursor claims a purged row catches up from
            // -1, the §3.3 rule for rows a purge removed (§4.5 C1).
            for unit in self.stored(load_units(&self.conn))? {
                if unit.status != UnitStatus::Active
                    || (unit.cursor == Some(-1) && unit.bootstrap_state.is_none())
                {
                    continue;
                }
                let mut holds = false;
                for target in &targets {
                    let Some(table) = self.schema.table(&target.table) else {
                        continue;
                    };
                    let Some((scope, scope_params)) = covers(table, &unit.scopes)
                        .then(|| pair_scopes(&unit.scopes, &table.name, unit.echo.as_deref()))
                        .flatten()
                        .and_then(|effective| local_scope_predicate(table, &effective, &[]).ok().flatten())
                    else {
                        continue;
                    };
                    let clauses = target
                        .selectors
                        .iter()
                        .map(|(column, values)| {
                            format!("{} IN ({})", quote_ident(column), vec!["?"; values.len()].join(", "))
                        })
                        .collect::<Vec<_>>()
                        .join(" AND ");
                    let params = target
                        .selectors
                        .iter()
                        .flat_map(|(_, values)| values.iter().cloned().map(SqlValue::Text))
                        .chain(scope_params);
                    holds = self
                        .conn
                        .query_row(
                            &format!(
                                "SELECT 1 FROM {} WHERE {clauses} AND {scope} LIMIT 1",
                                base_table(&target.table)
                            ),
                            rusqlite::params_from_iter(params),
                            |_| Ok(()),
                        )
                        .optional()
                        .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?
                        .is_some();
                    if holds {
                        break;
                    }
                }
                if holds {
                    self.record_unit_windows(&mut batch, &unit)?;
                    batch.status = true;
                    self.stored(save_unit(
                        &self.conn,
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

            for (table, ids) in &row_ids {
                if ids.is_empty() {
                    continue;
                }
                batch.table(table);
                self.overlay_dirty.table(table);
                for row_id in ids {
                    self.delete_base_row(table, row_id, i64::MAX)?;
                    purged_rows += 1;
                }
            }
            // §5.11 purge erasure: a journaled outcome with an operation or
            // conflict row the purge reaches keeps its identity, status, ids
            // and codes only.
            let touches = |table: &str, row_id: &str, values: Option<&Map<String, Value>>| {
                targets.iter().any(|target| {
                    target.table == table
                        && (row_ids.get(table).is_some_and(|ids| ids.contains(row_id))
                            || values.is_some_and(|values| {
                                Self::local_purge_values_match(target, values)
                            }))
                })
            };
            let entries = self
                .conn
                .prepare("SELECT client_commit_id, results_json, operations_json FROM _syncular_commit_outcomes")
                .and_then(|mut statement| {
                    statement
                        .query_map([], |row| {
                            Ok((
                                row.get::<_, String>(0)?,
                                row.get::<_, String>(1)?,
                                row.get::<_, Option<String>>(2)?,
                            ))
                        })?
                        .collect::<Result<Vec<_>, _>>()
                })
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            for (client_commit_id, results_json, operations_json) in entries {
                let corrupt = |_| "sync.local_corrupt: persisted commit outcome is invalid".to_owned();
                let mut results: Vec<CommitOperationOutcome> =
                    serde_json::from_str(&results_json).map_err(corrupt)?;
                let operations: Vec<CommitOperation> = operations_json
                    .map(|json| serde_json::from_str(&json))
                    .transpose()
                    .map_err(corrupt)?
                    .unwrap_or_default();
                let named = operations
                    .iter()
                    .chain(results.iter().filter_map(|result| match result {
                        CommitOperationOutcome::Conflict { conflict } => conflict.operation.as_ref(),
                        CommitOperationOutcome::Error { rejection } => rejection.operation.as_ref(),
                        CommitOperationOutcome::Applied { .. } => None,
                    }))
                    .any(|operation| touches(&operation.table, &operation.row_id, operation.values.as_ref()))
                    || results.iter().any(|result| {
                        matches!(result, CommitOperationOutcome::Conflict { conflict }
                            if touches(&conflict.table, &conflict.row_id, Some(&conflict.server_row)))
                    });
                if !named {
                    continue;
                }
                for result in &mut results {
                    match result {
                        CommitOperationOutcome::Conflict { conflict } => {
                            conflict.server_row = Map::new();
                            conflict.conflict_columns.clear();
                            conflict.operation = None;
                        }
                        CommitOperationOutcome::Error { rejection } => {
                            rejection.details = None;
                            rejection.operation = None;
                        }
                        CommitOperationOutcome::Applied { .. } => {}
                    }
                }
                let results_json = serde_json::to_string(&results).map_err(|error| error.to_string())?;
                self.conn
                    .execute(
                        "UPDATE _syncular_commit_outcomes SET results_json = ?1, operations_json = NULL WHERE client_commit_id = ?2",
                        rusqlite::params![results_json, client_commit_id],
                    )
                    .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
                batch.outcomes = true;
            }
            self.rebuild_overlay_if_dirty()?;
            self.delete_unreferenced_cached_blobs()?;
            self.conn
                .execute(
                    "INSERT INTO _syncular_meta(key, value) VALUES (?1, ?2)",
                    rusqlite::params![meta_key, canonical_plan],
                )
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            Ok((
                batch,
                LocalDataPurgeResult {
                    already_applied: false,
                    purged_rows,
                    dropped_commits: doomed.len(),
                },
            ))
        })()
        .and_then(|(batch, result)| {
            self.finish_observation("syncular_local_purge", batch)
                .map(|()| result)
        });
        let result = match applied {
            Ok(result) => result,
            Err(error) => {
                self.rollback_observation("syncular_local_purge");
                self.restore(rollback);
                return Err(error.into());
            }
        };
        self.cancel_sync_round();
        self.require_previous_version_gone()?;
        self.erase_purged_pages(&meta_key)?;
        Ok(result)
    }

    /// §5.11: the previous-version container is a copy of earlier rows; its
    /// removal is best-effort elsewhere, so a container that survived the
    /// purge fails it before the erasure is recorded.
    fn require_previous_version_gone(&self) -> Result<(), String> {
        let Some(replica_path) = self.previous_version_replica_path() else {
            return Ok(());
        };
        let container = crate::previous_version::previous_version_container_path(&replica_path);
        if std::path::Path::new(&container).exists() {
            self.drop_previous_version()?;
        }
        if std::path::Path::new(&container).exists() {
            return Err(
                "client.storage_failure: the previous-version container survived the purge"
                    .to_owned(),
            );
        }
        Ok(())
    }

    /// §5.11 purge erasure: SQLite leaves a deleted value in the freed pages of the
    /// database file, FTS5 keeps a deleted document's tokens in its index
    /// segments, and the WAL keeps the frames written before the purge, until
    /// each is rewritten. The FTS5 merge drops the deleted tokens, VACUUM
    /// rebuilds the file from the remaining rows, and the checkpoint truncates
    /// the WAL. The plan's completion marker follows the checkpoint, so only a
    /// finished rewrite lets a retry skip it.
    pub(super) fn erase_purged_pages(&self, meta_key: &str) -> Result<(), String> {
        let marker = format!("{meta_key}:erased");
        let done = self.stored(
            self.conn
                .query_row(
                    "SELECT 1 FROM _syncular_meta WHERE key = ?1",
                    [&marker],
                    |_| Ok(()),
                )
                .optional(),
        )?;
        if done.is_some() {
            return Ok(());
        }
        let indexes: Vec<String> = self.stored(
            self.conn
                .prepare(
                    "SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE%USING fts5%'",
                )
                .and_then(|mut statement| {
                    statement
                        .query_map([], |row| row.get(0))?
                        .collect::<Result<Vec<String>, _>>()
                }),
        )?;
        let erased = self.stored(
            self.conn
                .execute_batch("PRAGMA secure_delete = ON;")
                .and_then(|()| {
                    for index in &indexes {
                        let name = quote_ident(index);
                        self.conn.execute_batch(&format!(
                            "INSERT INTO {name}({name}) VALUES('optimize');"
                        ))?;
                    }
                    self.conn.execute_batch("VACUUM;")
                })
                .and_then(|()| {
                    self.conn
                        .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
                            row.get::<_, bool>(0)
                        })
                }),
        );
        let reset = self.stored(self.conn.execute_batch("PRAGMA secure_delete = OFF"));
        if erased.and_then(|busy| reset.map(|()| busy))? {
            return Err("client.storage_busy: WAL checkpoint is busy".to_owned());
        }
        self.set_meta(&marker, "1")
    }

    /// Application-authorized recovery of the replicated projection. Unlike a
    /// local security purge, this retains the entire outbox, device identity,
    /// lease, outcomes, unit registrations, and protected bookkeeping.
    /// The projection reset, unit rewind, optimistic replay, and
    /// idempotency marker share one savepoint for interruption safety.
    pub fn rebootstrap_local_data(
        &mut self,
        input: &LocalDataRebootstrapInput,
    ) -> Result<LocalDataRebootstrapResult, String> {
        if input.rebootstrap_id.is_empty()
            || input.rebootstrap_id.len() > 128
            || !is_local_operation_code_like(&input.rebootstrap_id)
        {
            return Err(
                "sync.invalid_request: local rebootstrap rebootstrapId must be a 1–128 character code-like identifier"
                    .to_owned(),
            );
        }
        let meta_key = format!("localRebootstrap:{}", input.rebootstrap_id);
        if let Some(persisted) = meta_get(&self.conn, &meta_key).map_err(|_| {
            "sync.local_corrupt: persisted local rebootstrap receipt is unreadable".to_owned()
        })? {
            let (retained_commits, reset_subscriptions) =
                decode_local_rebootstrap_receipt(&persisted)?;
            return Ok(LocalDataRebootstrapResult {
                already_applied: true,
                retained_commits,
                reset_subscriptions,
            });
        }
        if self.stopped || self.schema_floor.is_some() {
            return Err(
                "sync.invalid_request: local rebootstrap cannot bypass an active schema-floor stop; update the application first"
                    .to_owned(),
            );
        }

        let retained_commits = self.outbox.len();
        let reset_subscriptions = self.stored(load_units(&self.conn))?.len();
        let receipt = encode_local_rebootstrap_receipt(retained_commits, reset_subscriptions)?;
        let rollback = self.capture();
        self.begin_observation("syncular_local_rebootstrap")?;
        let mut batch = ChangeAccumulator::default();
        let applied = (|| -> Result<(), String> {
            self.run_schema_reset_observed(&mut batch, false)?;
            self.conn
                .execute(
                    "INSERT INTO _syncular_meta(key, value) VALUES (?1, ?2)",
                    rusqlite::params![meta_key, receipt],
                )
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            self.sync_needed = true;
            self.sync_intent_queue.push_back(SyncIntent::Interactive);
            batch.status = true;
            Ok(())
        })()
        .and_then(|()| self.finish_observation("syncular_local_rebootstrap", batch));
        if let Err(error) = applied {
            self.rollback_observation("syncular_local_rebootstrap");
            self.restore(rollback);
            return Err(error);
        }
        self.cancel_sync_round();

        Ok(LocalDataRebootstrapResult {
            already_applied: false,
            retained_commits,
            reset_subscriptions,
        })
    }
}
