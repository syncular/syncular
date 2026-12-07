use super::outbox::{OutboxCommit, OutboxOp};
use super::storage::{
    base_table, owned_sql_value, quote_ident, row_id_predicate, visible_table, RowParam,
};
use super::SyncClient;
use crate::api::CommitOperation;
#[cfg(feature = "bench-internals")]
use crate::bench::Phase;
use crate::schema::TableSchema;
use crate::values::{column_value_to_json, json_to_column_value, SealedRow};
use rusqlite::types::Value as SqlValue;
use serde_json::{Map, Value};
use ssp2::segment::Row;
use std::cell::RefCell;
use std::collections::{BTreeSet, HashSet};
use std::sync::Arc;

/// Dirty visible tables; `None` means a whole-replica recovery/reset.
pub(super) struct OverlayDirty(RefCell<Option<BTreeSet<String>>>);

impl OverlayDirty {
    pub(super) fn clean() -> Self {
        Self(RefCell::new(Some(BTreeSet::new())))
    }
    pub(super) fn get(&self) -> bool {
        self.0
            .borrow()
            .as_ref()
            .is_none_or(|tables| !tables.is_empty())
    }
    pub(super) fn set(&self, dirty: bool) {
        *self.0.borrow_mut() = if dirty { None } else { Some(BTreeSet::new()) };
    }
    pub(super) fn table(&self, table: &str) {
        if let Some(tables) = self.0.borrow_mut().as_mut() {
            tables.insert(table.to_owned());
        }
    }
    pub(super) fn snapshot(&self) -> Option<BTreeSet<String>> {
        self.0.borrow().clone()
    }
    pub(super) fn restore(&self, tables: Option<BTreeSet<String>>) {
        *self.0.borrow_mut() = tables;
    }
}

/// §7.1 acknowledged intent of the rows `?1` names (`[[table, id], ...]`).
/// It joins through the (tbl, id) index: a scan per acknowledgement would
/// make draining a batch quadratic.
pub(super) const ACKED_ROWS_BY_ROW: &str = "SELECT a.op_json,a.intent_json FROM json_each(?1) k JOIN _syncular_acked_rows a ON a.tbl=json_extract(k.value,'$[0]') AND a.id=json_extract(k.value,'$[1]') WHERE ?2 IS NULL OR a.tbl IN(SELECT value FROM json_each(?2)) ORDER BY a.commit_seq,a.idx";

impl SyncClient {
    /// §7.1 keyed reconciliation of the rows `drained` commits touch: restore
    /// them from the base and replay their remaining intent. A table with a
    /// secondary unique index restores and replays every row with intent,
    /// since one row's value can admit or defer another row's write.
    pub(super) fn reconcile_rows(&self, drained: &[Arc<OutboxCommit>]) -> Result<(), String> {
        let names: BTreeSet<&str> = drained
            .iter()
            .flat_map(|commit| &commit.ops)
            .map(|op| op.table.as_str())
            .collect();
        for name in names {
            let Some(table) = self.schema.table(name) else {
                continue;
            };
            let ops = drained.iter().flat_map(|commit| &commit.ops);
            let tables = BTreeSet::from([name]);
            let rows: HashSet<_> = ops
                .clone()
                .map(|op| (op.table.as_str(), op.row_id.as_str()))
                .collect();
            let unique = table.indexes.iter().any(|index| index.unique);
            let acknowledged = if unique {
                self.acknowledged_operations(None, Some(&tables))?
            } else {
                Vec::new()
            };
            let peers = acknowledged
                .iter()
                .chain(
                    self.failed_commits
                        .iter()
                        .flat_map(|(commit, _)| &commit.ops),
                )
                .chain(self.outbox.iter().flat_map(|commit| &commit.ops))
                .filter(|_| unique);
            self.restore_base_rows(table, &mut Vec::new(), peers.chain(ops.clone()))?;
            self.replay_overlay(&tables, (!unique).then_some(&rows))?;
        }
        Ok(())
    }

    /// §7.1 reconciliation after an import block or chunk. Keyed replay covers
    /// only pending intent, so a table with protected intent rebuilds; a
    /// `restore` restores the imported `keys` and every pending row first.
    pub(super) fn reconcile_import(
        &mut self,
        table: &TableSchema,
        keys: &mut Vec<SqlValue>,
        protected: bool,
        restore: bool,
    ) -> Result<(), String> {
        if protected {
            return self.rebuild_overlay_if_dirty();
        }
        let pending = self.outbox.iter().flat_map(|commit| &commit.ops);
        if restore {
            self.restore_base_rows(table, keys, pending.clone())?;
        }
        self.apply_outbox_ops(pending.filter(|op| op.table == table.name))?;
        self.overlay_dirty.set(false);
        Ok(())
    }

    /// Restore the visible rows of `keys` and of the rows `ops` touch in
    /// `table` from the base before the caller replays their intent. The
    /// caller owns the transaction and publishes its revision after replay.
    fn restore_base_rows<'a>(
        &self,
        table: &TableSchema,
        keys: &mut Vec<SqlValue>,
        ops: impl IntoIterator<Item = &'a OutboxOp>,
    ) -> Result<(), String> {
        let visible = visible_table(&table.name);
        let base = base_table(&table.name);
        let pk = quote_ident(&table.primary_key);
        let predicate = row_id_predicate(table);
        let mut lookup = self.conn.prepare_cached(&format!(
            "SELECT {pk} FROM {base} WHERE {predicate} UNION SELECT {pk} FROM {visible} WHERE {predicate}"
        )).map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        let mut deleted = HashSet::new();
        for op in ops.into_iter().filter(|op| op.table == table.name) {
            if op.upsert {
                if let Some(values) = &op.values {
                    let key = json_to_column_value(
                        &table.columns[table.pk_index],
                        values.get(&table.primary_key),
                    )?;
                    keys.push(owned_sql_value(RowParam::Cell(&key))?);
                }
            } else if deleted.insert(&op.row_id) {
                keys.extend(
                    lookup
                        .query_map([&op.row_id], |row| row.get::<_, SqlValue>(0))
                        .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?
                        .collect::<Result<Vec<_>, _>>()
                        .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?,
                );
            }
        }
        // Delete the complete affected set before restoring any base value, so
        // old optimistic unique values cannot collide with the new server rows.
        for chunk in keys.chunks(400) {
            let holes = vec!["?"; chunk.len()].join(",");
            self.conn
                .prepare_cached(&format!("DELETE FROM {visible} WHERE {pk} IN ({holes})"))
                .and_then(|mut statement| statement.execute(rusqlite::params_from_iter(chunk)))
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        }
        let updates = table
            .columns
            .iter()
            .map(|column| column.name.as_str())
            .chain(std::iter::once("_syncular_version"))
            .chain(table.sealed_columns().iter().copied())
            .filter(|name| *name != table.primary_key)
            .map(|name| {
                let name = quote_ident(name);
                format!("{name}=excluded.{name}")
            })
            .collect::<Vec<_>>()
            .join(",");
        for chunk in keys.chunks(400) {
            let holes = vec!["?"; chunk.len()].join(",");
            self.conn.prepare_cached(&format!("INSERT INTO {visible} SELECT * FROM {base} WHERE {pk} IN ({holes}) ON CONFLICT ({pk}) DO UPDATE SET {updates}"))
                .and_then(|mut statement| statement.execute(rusqlite::params_from_iter(chunk)))
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        }
        Ok(())
    }

    pub(super) fn has_acknowledged_rows(&self) -> Result<bool, String> {
        self.conn
            .prepare_cached("SELECT 1 FROM _syncular_acked_rows LIMIT 1")
            .and_then(|mut statement| statement.exists([]))
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))
    }

    pub(super) fn acknowledged_operations(
        &self,
        rows: Option<&HashSet<(&str, &str)>>,
        tables: Option<&BTreeSet<&str>>,
    ) -> Result<Vec<OutboxOp>, String> {
        if rows.is_some() && !self.has_acknowledged_rows()? {
            return Ok(Vec::new());
        }
        let keys = rows.map(|rows| serde_json::to_string(&rows).expect("row keys"));
        let mut statement = self
            .conn
            .prepare_cached(if keys.is_some() {
                ACKED_ROWS_BY_ROW
            } else {
                "SELECT op_json,intent_json FROM _syncular_acked_rows WHERE ?1 IS NULL AND (?2 IS NULL OR tbl IN(SELECT value FROM json_each(?2))) ORDER BY commit_seq,idx"
            })
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        let rows = statement
            .query_map(
                rusqlite::params![
                    keys,
                    tables.map(|tables| serde_json::to_string(tables).expect("table keys"))
                ],
                |row| {
                    #[cfg(test)]
                    self.acknowledged_replay_count
                        .set(self.acknowledged_replay_count.get() + 1);
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                },
            )
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        rows.map(|row| {
            let (op, intent) =
                row.map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            let op: CommitOperation =
                serde_json::from_str(&op).map_err(|_| "sync.local_corrupt".to_owned())?;
            let table = self
                .schema
                .table(&op.table)
                .ok_or_else(|| "sync.unknown_table".to_owned())?;
            let values = if op.op == "upsert" && self.visible_row(table, &op.row_id)?.is_none() {
                Some(serde_json::from_str(&intent).map_err(|_| "sync.local_corrupt".to_owned())?)
            } else {
                op.values.clone()
            };
            Ok(OutboxOp {
                values,
                ..op.into()
            })
        })
        .collect()
    }

    pub(super) fn drop_acknowledged_rows(
        &self,
        matches: impl Fn(&str, &Map<String, Value>) -> bool,
    ) -> Result<Vec<OutboxCommit>, String> {
        let mut statement = self
            .conn
            .prepare("SELECT commit_id,tbl,intent_json,id FROM _syncular_acked_rows")
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        let rows = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        let mut doomed = HashSet::new();
        for row in rows {
            let (id, table, intent, row_id) =
                row.map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            let values =
                serde_json::from_str(&intent).map_err(|_| "sync.local_corrupt".to_owned())?;
            let base_matches = self
                .schema
                .table(&table)
                .map(|schema| self.stored_row(schema, &row_id, true))
                .transpose()?
                .flatten()
                .is_some_and(|(base, _)| {
                    let schema = self.schema.table(&table).expect("acknowledged table");
                    let values = schema
                        .columns
                        .iter()
                        .zip(base.iter())
                        .map(|(column, value)| (column.name.clone(), column_value_to_json(value)))
                        .collect();
                    matches(&table, &values)
                });
            if matches(&table, &values) || base_matches {
                doomed.insert(id);
            }
        }
        let mut dropped = Vec::new();
        for id in doomed {
            let mut statement = self
                .conn
                .prepare("SELECT op_json FROM _syncular_acked_rows WHERE commit_id=?1 ORDER BY idx")
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            let operations = statement
                .query_map([&id], |row| row.get::<_, String>(0))
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            let mut ops = Vec::new();
            for operation in operations {
                let json = operation
                    .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
                let op: CommitOperation =
                    serde_json::from_str(&json).map_err(|_| "sync.local_corrupt".to_owned())?;
                self.overlay_dirty.table(&op.table);
                ops.push(OutboxOp {
                    table: op.table,
                    row_id: op.row_id,
                    upsert: op.op == "upsert",
                    base_version: op.base_version,
                    values: op.values,
                    insert: op.insert,
                });
            }
            dropped.push(OutboxCommit {
                client_commit_id: id.clone(),
                ops,
            });
            self.conn
                .execute("DELETE FROM _syncular_acked_rows WHERE commit_id=?1", [id])
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        }
        Ok(dropped)
    }

    /// §7.1 at open and at the end of a reset: rebuilds the overlay of the
    /// tables that acknowledged, retained failed or pending intent names,
    /// from their base halves. Every other table already shows its base rows.
    pub(super) fn rebuild_intent_overlay(&mut self) -> Result<(), String> {
        for commit in self.outbox.iter() {
            for operation in &commit.ops {
                self.overlay_dirty.table(&operation.table);
            }
        }
        for (commit, _) in self.failed_commits.iter() {
            for operation in &commit.ops {
                self.overlay_dirty.table(&operation.table);
            }
        }
        let mut statement = self.stored(
            self.conn
                .prepare("SELECT DISTINCT tbl FROM _syncular_acked_rows"),
        )?;
        let tables = self.stored(
            self.stored(statement.query_map([], |row| row.get::<_, String>(0)))?
                .collect::<Result<Vec<_>, _>>(),
        )?;
        drop(statement);
        for table in tables {
            self.overlay_dirty.table(&table);
        }
        self.rebuild_overlay_if_dirty()
    }

    /// [`Self::rebuild_overlay`], skipped when neither the base tables nor
    /// the outbox changed since the last rebuild (the no-op sync round).
    pub(super) fn rebuild_overlay_if_dirty(&mut self) -> Result<(), String> {
        if self.overlay_dirty.get() {
            self.rebuild_overlay()?;
        }
        Ok(())
    }

    /// §7.1: local reads see outbox state applied optimistically — rebuild
    /// every visible table as (base server state) + (pending outbox replay
    /// on top). Optimistic rows carry version `-1`.
    pub(super) fn rebuild_overlay(&mut self) -> Result<(), String> {
        #[cfg(feature = "bench-internals")]
        let _phase = self.benchmark_phases.start(Phase::OverlayRebuild);
        #[cfg(test)]
        self.overlay_rebuild_count
            .set(self.overlay_rebuild_count.get() + 1);
        let dirty = self.overlay_dirty.snapshot();
        let tables: Vec<_> = self
            .schema
            .tables
            .iter()
            .filter(|table| {
                dirty
                    .as_ref()
                    .is_none_or(|names| names.is_empty() || names.contains(&table.name))
            })
            .cloned()
            .collect();
        let names: BTreeSet<_> = tables.iter().map(|table| table.name.as_str()).collect();
        // A built-in projection is refilled from the rebuilt rows once
        // instead of per row by its source triggers.
        let built_in: Vec<_> = tables
            .iter()
            .flat_map(|table| {
                table
                    .local_projections
                    .iter()
                    .filter(|spec| spec.built_in())
                    .map(move |spec| (spec, table))
            })
            .collect();
        self.begin_observation("syncular_overlay")?;
        let rebuilt = (|| {
            for (spec, _) in &built_in {
                for suffix in ["bi", "bu", "ai", "ad", "au"] {
                    self.stored(self.conn.execute(
                        &format!(
                            "DROP TRIGGER IF EXISTS {}",
                            quote_ident(&format!("_syncular_project_{}_{suffix}", spec.name))
                        ),
                        [],
                    ))?;
                }
            }
            for table in &tables {
                #[cfg(test)]
                self.overlay_rebuilt_tables
                    .borrow_mut()
                    .push(table.name.clone());
                let visible = visible_table(&table.name);
                let base = base_table(&table.name);
                self.conn
                    .execute_batch(&format!(
                        "DELETE FROM {visible}; INSERT INTO {visible} SELECT * FROM {base}"
                    ))
                    .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            }
            self.replay_overlay(&names, None)?;
            for (spec, table) in &built_in {
                self.fill_built_in(spec, table)?;
                self.create_projection_triggers(spec, table)?;
            }
            self.conn
                .execute_batch("RELEASE syncular_overlay")
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            Ok(())
        })();
        if rebuilt.is_err() {
            self.conn
                .execute_batch("ROLLBACK TO syncular_overlay; RELEASE syncular_overlay")
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        } else {
            self.overlay_dirty.set(false);
        }
        rebuilt
    }

    /// §7.1 replay of acknowledged, retained failed and pending intent, in
    /// that order, for the operations of `tables` on `rows` (every row for
    /// `None`) over their current visible state.
    pub(super) fn replay_overlay(
        &self,
        tables: &BTreeSet<&str>,
        rows: Option<&HashSet<(&str, &str)>>,
    ) -> Result<(), String> {
        let replays = |op: &&OutboxOp| {
            tables.contains(op.table.as_str())
                && rows.is_none_or(|rows| rows.contains(&(op.table.as_str(), op.row_id.as_str())))
        };
        self.apply_outbox_ops(&self.acknowledged_operations(rows, Some(tables))?)?;
        for (commit, initial) in self.failed_commits.iter() {
            for operation in commit.ops.iter().filter(replays) {
                let Some(table) = self.schema.table(&operation.table) else {
                    continue;
                };
                if operation.upsert
                    && self.visible_row(table, &operation.row_id)?.is_none()
                    && operation.presented_values(table).is_some_and(|values| {
                        table
                            .columns
                            .iter()
                            .all(|column| values.contains_key(&column.name))
                    })
                {
                    let key = serde_json::to_string(&(&operation.table, &operation.row_id))
                        .expect("row key serialization");
                    if let Some(Value::Object(values)) = initial.get(&key) {
                        self.apply_outbox_ops(&[OutboxOp {
                            values: Some(values.clone()),
                            ..operation.clone()
                        }])?;
                    }
                }
            }
            self.apply_outbox_ops(commit.ops.iter().filter(replays))?;
        }
        self.apply_outbox_ops(
            self.outbox
                .iter()
                .flat_map(|commit| &commit.ops)
                .filter(replays),
        )
    }

    /// §7.1 replay: every operation is applied over the current visible
    /// state. An operation that no longer applies (a server row now holds its
    /// unique value) stays pending and invisible until a later replay admits
    /// it or the server answers its push.
    pub(super) fn apply_outbox_ops<'a>(
        &self,
        ops: impl IntoIterator<Item = &'a OutboxOp>,
    ) -> Result<(), String> {
        #[cfg(feature = "bench-internals")]
        let mut phase = self.benchmark_phases.start(Phase::PendingReplay);
        for op in ops {
            #[cfg(feature = "bench-internals")]
            if let Some(phase) = &mut phase {
                phase.unit();
            }
            if op.upsert {
                if let Some((table, values)) = self
                    .schema
                    .table(&op.table)
                    .filter(|table| table.indexes.iter().any(|index| index.unique))
                    .and_then(|table| Some((table, op.presented_values(table)?)))
                {
                    let mut intended: Map<String, Value> = self
                        .visible_row(table, &op.row_id)?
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
                    intended.extend(values.into_owned());
                    if !self.unique_conflicts(table, &intended, false)?.is_empty() {
                        continue;
                    }
                }
            }
            self.apply_outbox_op(op)?;
        }
        Ok(())
    }

    pub(super) fn apply_outbox_op(&self, op: &OutboxOp) -> Result<(), String> {
        let Some(table) = self.schema.table(&op.table) else {
            return Ok(());
        };
        let visible = visible_table(&table.name);
        if !op.upsert {
            let sql = format!("DELETE FROM {visible} WHERE {}", row_id_predicate(table));
            self.conn
                .prepare_cached(&sql)
                .and_then(|mut statement| statement.execute(rusqlite::params![op.row_id]))
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            return Ok(());
        }
        // §7.1: an insert-intent operation that lacks a non-nullable column
        // cannot encode; it stays invisible until the send-time prepass drops
        // it as sync.outbox_incompatible (§7.4.4).
        let Some(values) = op.presented_values(table) else {
            return Ok(());
        };
        // §7.1: the overlay applies the operation's PRESENT columns
        // over the current local row. A partial operation over an
        // absent local row leaves it absent — the server answers it
        // with sync.row_deleted or sync.row_missing (§6.2). An
        // insert-intent operation presents every column.
        let full = table
            .columns
            .iter()
            .all(|column| values.contains_key(&column.name));
        let local = self.visible_row(table, &op.row_id)?;
        if local.is_none() && !full {
            return Ok(());
        }
        // §5.11: a row that arrived sealed stays sealed; the replay overlays
        // its non-encrypted columns and its encrypted columns stay NULL.
        let sealed = if local.is_some() && table.has_encrypted_columns() {
            let (key_id, envelopes) = self
                .conn
                .query_row(
                    &format!(
                        "SELECT \"_sync_sealed_key\",\"_sync_sealed\" FROM {visible} WHERE {}",
                        row_id_predicate(table)
                    ),
                    rusqlite::params![op.row_id],
                    |row| {
                        Ok((
                            row.get::<_, Option<String>>(0)?,
                            row.get::<_, Option<String>>(1)?,
                        ))
                    },
                )
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            key_id
                .zip(envelopes)
                .map(|(key_id, envelopes)| SealedRow { key_id, envelopes })
        } else {
            None
        };
        let mut row: Row = Vec::with_capacity(table.columns.len());
        for (index, column) in table.columns.iter().enumerate() {
            let encrypted = table
                .encrypted_columns
                .iter()
                .any(|encrypted| encrypted.index == index);
            let incoming = match values
                .get(&column.name)
                .filter(|_| !(sealed.is_some() && encrypted))
            {
                Some(raw) => json_to_column_value(
                    if raw.get("$bytes").is_some() && encrypted {
                        &table.wire_columns[index]
                    } else {
                        column
                    },
                    Some(raw),
                ),
                None => Ok(local
                    .as_ref()
                    .and_then(|(values, _)| values.get(index).cloned())
                    .flatten()),
            };
            row.push(incoming.map_err(|_| {
                "sync.local_corrupt: persisted optimistic row value is invalid".to_owned()
            })?);
        }
        let version = local.as_ref().map_or(-1, |(_, version)| *version);
        self.write_row(&visible, &table.name, &row, version, sealed.as_ref())
            .map(|_| ())
            .map_err(|error| {
                if error.starts_with("UNIQUE constraint failed:") {
                    "sync.constraint_violation: local write violates a unique constraint".to_owned()
                } else {
                    error
                }
            })
    }
}
