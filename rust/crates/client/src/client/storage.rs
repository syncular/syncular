use super::windows::reset_units;
use super::SyncClient;
use crate::api::QueryReadFailure;
#[cfg(feature = "bench-internals")]
use crate::bench::Phase;
use crate::schema::TableSchema;
use crate::values::{bytes_to_hex, json_to_column_value, SealedRow};
use rusqlite::types::Value as SqlValue;
use rusqlite::types::{ToSqlOutput, ValueRef};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{Map, Value};
use ssp2::segment::{Column, ColumnType, ColumnValue, Row};
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};

/// §7.4.1 persisted local schema-version marker (`_syncular_meta` key).
pub(crate) const LOCAL_SCHEMA_VERSION_KEY: &str = "localSchemaVersion";
pub(super) const LOCAL_REVISION_KEY: &str = "localRevision";
/// §4.5 replica cursor; absent means `-1`.
pub(super) const REPLICA_CURSOR_KEY: &str = "replicaCursor";
/// Hex of the last pull `LIVE_END.echoDigest` (§4.2); absent means empty.
pub(super) const ECHO_DIGEST_KEY: &str = "echoDigest";

/// Hex of the registration digest of the list the server stores (§4.1).
pub(super) const REGISTERED_DIGEST_KEY: &str = "registrationDigest";

/// §7.4.3: table name → generation, persisted with the declaration evidence.
pub(super) const TABLE_GENERATIONS_KEY: &str = "localTableGenerations";
/// §7.1: the identity of the outbox sequence.
pub(super) const OUTBOX_ID_KEY: &str = "outboxId";
pub(super) const CLIENT_ID_KEY: &str = "clientId";
pub(super) const LEASE_STATE_KEY: &str = "leaseState";
pub(super) const SCHEMA_FLOOR_KEY: &str = "schemaFloor";
pub(crate) const LOG_EPOCH_KEY: &str = "logEpoch";

pub(crate) fn quote_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}
/// §7.4.1 `_syncular_meta` helpers. Free functions so RFC 0005's
/// previous-version module reads and writes the SAME records as the client
/// instead of growing a parallel meta layer.
pub(crate) fn meta_get(conn: &Connection, key: &str) -> rusqlite::Result<Option<String>> {
    conn.prepare_cached("SELECT value FROM _syncular_meta WHERE key = ?1")?
        .query_row([key], |row| row.get::<_, String>(0))
        .optional()
}

pub(crate) fn meta_set(conn: &Connection, key: &str, value: &str) -> rusqlite::Result<()> {
    conn.prepare_cached("INSERT OR REPLACE INTO _syncular_meta (key, value) VALUES (?1, ?2)")?
        .execute([key, value])
        .map(|_| ())
}

pub(crate) fn meta_delete(conn: &Connection, key: &str) -> rusqlite::Result<()> {
    conn.execute(
        "DELETE FROM _syncular_meta WHERE key = ?1",
        rusqlite::params![key],
    )
    .map(|_| ())
}

/// Seek by the existing key while retaining the exact legacy text match.
pub(super) fn row_id_predicate(table: &TableSchema) -> String {
    let key = quote_ident(&table.primary_key);
    let text_match = format!("CAST({key} AS TEXT) = ?1");
    match table.columns[table.pk_index].ty {
        ColumnType::String | ColumnType::Json => {
            format!("{key} = ?1 AND {text_match}")
        }
        // Native columns have no declared SQLite affinity. Match the stored
        // integer bind type explicitly. Unary + removes expression affinity so
        // SQLite can seek the typeless key; the text check preserves exact IDs.
        ColumnType::Integer | ColumnType::Boolean => {
            format!("{key} = +CAST(?1 AS INTEGER) AND {text_match}")
        }
        // REAL-to-text conversion can round distinct values to the same text.
        // Narrowing those matches by numeric equality would change behavior.
        _ => text_match,
    }
}

pub(super) fn base_table(name: &str) -> String {
    quote_ident(&format!("_syncular_base_{name}"))
}

/// §4.5: the replica cursor, `-1` while no unit is live.
pub(super) fn replica_cursor(conn: &Connection) -> rusqlite::Result<i64> {
    meta_get(conn, REPLICA_CURSOR_KEY)?.map_or(Ok(-1), |raw| {
        raw.parse().map_err(|error| {
            rusqlite::Error::FromSqlConversionFailure(
                0,
                rusqlite::types::Type::Text,
                Box::new(error),
            )
        })
    })
}

pub(super) fn visible_table(name: &str) -> String {
    quote_ident(name)
}

/// One [`SyncClient::write_row`] bind parameter, borrowing the row-codec
/// value it wraps — strings/JSON/bytes bind as borrowed TEXT/BLOB (no copy
/// per row on the §5.6 bootstrap path), scalars bind owned.
pub(super) enum RowParam<'a> {
    Cell(&'a Option<ColumnValue>),
    Version(i64),
    Text(Option<&'a str>),
}

impl rusqlite::ToSql for RowParam<'_> {
    fn to_sql(&self) -> rusqlite::Result<ToSqlOutput<'_>> {
        Ok(match self {
            RowParam::Version(v) => ToSqlOutput::Owned(SqlValue::Integer(*v)),
            RowParam::Text(text) => match text {
                Some(text) => ToSqlOutput::Borrowed(ValueRef::Text(text.as_bytes())),
                None => ToSqlOutput::Owned(SqlValue::Null),
            },
            RowParam::Cell(cell) => match cell {
                None => ToSqlOutput::Owned(SqlValue::Null),
                Some(ColumnValue::String(s)) => ToSqlOutput::Borrowed(ValueRef::Text(s.as_bytes())),
                Some(ColumnValue::Integer(i)) => ToSqlOutput::Owned(SqlValue::Integer(*i)),
                Some(ColumnValue::Float(f)) => ToSqlOutput::Owned(SqlValue::Real(*f)),
                Some(ColumnValue::Boolean(b)) => {
                    ToSqlOutput::Owned(SqlValue::Integer(i64::from(*b)))
                }
                Some(ColumnValue::Json(raw)) | Some(ColumnValue::BlobRef(raw)) => {
                    ToSqlOutput::Borrowed(ValueRef::Text(raw.0.as_bytes()))
                }
                // §5.10: crdt bytes store as BLOB, like bytes.
                Some(ColumnValue::Bytes(b)) | Some(ColumnValue::Crdt(b)) => {
                    ToSqlOutput::Borrowed(ValueRef::Blob(b))
                }
            },
        })
    }
}

// Retain a typed primary key across the current import chunk without copying row payloads.
pub(super) fn owned_sql_value(param: impl rusqlite::ToSql) -> Result<SqlValue, String> {
    match param.to_sql().map_err(|error| error.to_string())? {
        ToSqlOutput::Owned(value) => Ok(value),
        ToSqlOutput::Borrowed(value) => {
            SqlValue::try_from(value).map_err(|error| error.to_string())
        }
        _ => Err("sync.invalid_request: unsupported SQLite key parameter".into()),
    }
}

pub(crate) fn sql_ref_to_json(column: &Column, value: rusqlite::types::ValueRef<'_>) -> Value {
    use rusqlite::types::ValueRef;
    match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) => match column.ty {
            ssp2::segment::ColumnType::Boolean => Value::Bool(i != 0),
            ssp2::segment::ColumnType::Float => {
                serde_json::Number::from_f64(i as f64).map_or(Value::Null, Value::Number)
            }
            _ => Value::from(i),
        },
        ValueRef::Real(f) => serde_json::Number::from_f64(f).map_or(Value::Null, Value::Number),
        ValueRef::Text(t) => Value::from(String::from_utf8_lossy(t).into_owned()),
        ValueRef::Blob(b) => {
            let mut map = Map::new();
            map.insert("$bytes".to_owned(), Value::from(bytes_to_hex(b)));
            Value::Object(map)
        }
    }
}

impl SyncClient {
    pub(super) fn create_bookkeeping_tables(&self) -> Result<(), String> {
        let exists = |name: &str| {
            self.conn
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)",
                    [name],
                    |row| row.get::<_, bool>(0),
                )
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))
        };
        let outbox_existed = exists("_syncular_outbox")?;
        // Durable client bookkeeping (outbox + units + meta). §7.1: a commit
        // queued before the send-attempt marker existed counts as attempted.
        self.conn
            .execute_batch(
                "CREATE TABLE IF NOT EXISTS _syncular_outbox (
                   seq INTEGER PRIMARY KEY AUTOINCREMENT,
                   commit_id TEXT NOT NULL UNIQUE, ops_json TEXT NOT NULL,
                   created_at_ms INTEGER NOT NULL DEFAULT 0,
                   attempted INTEGER NOT NULL DEFAULT 1);
                 CREATE TABLE IF NOT EXISTS _syncular_row_deliveries (
                   tbl TEXT NOT NULL, id TEXT NOT NULL, commit_seq INTEGER NOT NULL, PRIMARY KEY(tbl,id));
                 CREATE TABLE IF NOT EXISTS _syncular_acked_rows (
                   commit_id TEXT NOT NULL, idx INTEGER NOT NULL, tbl TEXT NOT NULL, id TEXT NOT NULL,
                   commit_seq INTEGER NOT NULL, op_json TEXT NOT NULL, intent_json TEXT,
                   PRIMARY KEY(commit_id, idx));
                 CREATE INDEX IF NOT EXISTS _syncular_acked_rows_row
                   ON _syncular_acked_rows(tbl, id);
                 CREATE TABLE IF NOT EXISTS _syncular_failed_commits (
                   seq INTEGER PRIMARY KEY AUTOINCREMENT, client_commit_id TEXT NOT NULL UNIQUE,
                   operations_json TEXT NOT NULL, initial_json TEXT NOT NULL);
                 CREATE TABLE IF NOT EXISTS _syncular_commit_outcomes (
                   seq INTEGER PRIMARY KEY AUTOINCREMENT,
                   client_commit_id TEXT NOT NULL UNIQUE,
                   status TEXT NOT NULL CHECK(status IN ('applied', 'cached', 'conflict', 'rejected')),
                   recorded_at_ms INTEGER NOT NULL,
                   results_json TEXT NOT NULL,
                   operations_json TEXT,
                   resolution TEXT NOT NULL DEFAULT 'active'
                     CHECK(resolution IN ('active', 'resolved_keep_server', 'superseded', 'dismissed')),
                   resolved_at_ms INTEGER,
                   replacement_client_commit_id TEXT);
                 CREATE INDEX IF NOT EXISTS _syncular_commit_outcomes_resolution_seq
                   ON _syncular_commit_outcomes(resolution, seq);
                 CREATE TABLE IF NOT EXISTS _syncular_units (
                   id TEXT PRIMARY KEY, scopes TEXT NOT NULL,
                   explicit INTEGER NOT NULL DEFAULT 0,
                   status TEXT NOT NULL DEFAULT 'active', reason_code TEXT,
                   cursor INTEGER DEFAULT -1, bootstrap_state TEXT,
                   seeded TEXT NOT NULL DEFAULT '[]', echo TEXT, applied TEXT, restriction TEXT);
                 CREATE TABLE IF NOT EXISTS _syncular_meta (
                   key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 CREATE TABLE IF NOT EXISTS _syncular_windows (
                   base TEXT NOT NULL, unit TEXT NOT NULL, sub_id TEXT NOT NULL,
                   PRIMARY KEY (base, unit));
                 CREATE INDEX IF NOT EXISTS _syncular_windows_unit ON _syncular_windows(sub_id);
                 CREATE TABLE IF NOT EXISTS _syncular_pending_evictions (
                   unit_id TEXT NOT NULL, tbl TEXT NOT NULL,
                   effective_scopes TEXT NOT NULL, PRIMARY KEY (unit_id, tbl));
                 CREATE TABLE IF NOT EXISTS _syncular_blob_commit_refs(
                   commit_id TEXT NOT NULL, blob_id TEXT NOT NULL,
                   PRIMARY KEY(commit_id, blob_id));
                 CREATE INDEX IF NOT EXISTS _syncular_blob_commit_refs_body
                   ON _syncular_blob_commit_refs(blob_id);",
            )
            .map_err(|e| e.to_string())?;
        // The §5.6 applied-segment record and the §7.4.3 restriction, added
        // after the units table shipped.
        for column in ["applied", "restriction"] {
            if !self
                .conn
                .prepare("SELECT 1 FROM pragma_table_info('_syncular_units') WHERE name = ?1")
                .and_then(|mut stmt| stmt.exists([column]))
                .map_err(|e| e.to_string())?
            {
                self.conn
                    .execute_batch(&format!(
                        "ALTER TABLE _syncular_units ADD COLUMN {column} TEXT"
                    ))
                    .map_err(|e| e.to_string())?;
            }
        }
        // An outbox created before `pendingCommits` carried creation times.
        let _ = self.conn.execute_batch(
            "ALTER TABLE _syncular_outbox ADD COLUMN created_at_ms INTEGER NOT NULL DEFAULT 0",
        );
        // Migrate an outcome journal created before failed aggregate
        // envelopes were retained. Historical rows intentionally stay NULL.
        let _ = self
            .conn
            .execute_batch("ALTER TABLE _syncular_commit_outcomes ADD COLUMN operations_json TEXT");
        // §7.1: an outbox created before the send-attempt marker; every commit
        // it holds counts as attempted.
        if !self
            .conn
            .prepare("SELECT 1 FROM pragma_table_info('_syncular_outbox') WHERE name = 'attempted'")
            .and_then(|mut stmt| stmt.exists([]))
            .map_err(|e| e.to_string())?
        {
            self.conn
                .execute_batch(
                    "ALTER TABLE _syncular_outbox ADD COLUMN attempted INTEGER NOT NULL DEFAULT 1",
                )
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        }
        if self.get_meta(LOCAL_REVISION_KEY)?.is_none() {
            self.set_meta(LOCAL_REVISION_KEY, "0")?;
        }
        // §7.1: `outboxId` names the outbox sequence. A new outbox table starts
        // a new sequence, so it replaces the id in the same transaction.
        if !outbox_existed || self.get_meta(OUTBOX_ID_KEY)?.is_none() {
            self.set_meta(OUTBOX_ID_KEY, &uuid::Uuid::new_v4().to_string())?;
        }
        // §9: a replica written under wire version 3 keeps its outbox, journal,
        // rows and pending evictions and registers its units fresh. Its
        // subscriptions, cursors, echoes, resume tokens and window entries go;
        // units left from an earlier version 4 life restart.
        if exists("_syncular_window_pending_evict")? {
            let invalid: bool = self
                .conn
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM _syncular_window_pending_evict
                       WHERE NOT json_valid(effective_scopes)
                          OR json_type(effective_scopes) <> 'object'
                          OR EXISTS(SELECT 1 FROM json_each(effective_scopes)
                               WHERE type <> 'array'
                                  OR EXISTS(SELECT 1 FROM json_each(value) AS v
                                       WHERE v.type <> 'text')))",
                    [],
                    |row| row.get(0),
                )
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            if invalid {
                return Err(
                    "sync.local_corrupt: a version 3 pending eviction cannot be upgraded"
                        .to_owned(),
                );
            }
            self.conn
                .execute_batch(
                    "INSERT OR REPLACE INTO _syncular_pending_evictions
                       SELECT sub_id, tbl, effective_scopes FROM _syncular_window_pending_evict;
                     DROP TABLE _syncular_window_pending_evict;
                     DROP TABLE IF EXISTS _syncular_subscriptions;
                     DELETE FROM _syncular_windows;",
                )
                .and_then(|()| reset_units(&self.conn, &BTreeSet::new(), None))
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        }
        // §5.9.7 blob cache. Mutable upload state stays off the body row so
        // completing a large upload does not rewrite its BLOB record.
        if self.schema_has_blobs() {
            if exists("_syncular_blobs")? {
                let mut statement = self
                    .conn
                    .prepare("PRAGMA table_info(_syncular_blobs)")
                    .map_err(|e| e.to_string())?;
                let mut columns = statement
                    .query_map([], |row| row.get::<_, String>(1))
                    .map_err(|e| e.to_string())?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|e| e.to_string())?;
                columns.sort();
                let mut expected = vec![
                    "blob_id",
                    "byte_length",
                    "bytes",
                    "created_at_ms",
                    "media_type",
                ];
                expected.sort_unstable();
                if columns != expected {
                    return Err(
                        "sync.schema_mismatch: Local blob schema is incompatible".to_owned()
                    );
                }
            } else {
                self.conn
                    .execute_batch(
                        "CREATE TABLE _syncular_blobs(
                           blob_id TEXT PRIMARY KEY,
                           bytes BLOB NOT NULL,
                           byte_length INTEGER NOT NULL,
                           media_type TEXT,
                           created_at_ms INTEGER NOT NULL);",
                    )
                    .map_err(|e| e.to_string())?;
            }
            self.conn
                .execute_batch(
                    "CREATE TABLE IF NOT EXISTS _syncular_blob_uploads(
                       blob_id TEXT PRIMARY KEY,
                       media_type TEXT,
                       created_at_ms INTEGER NOT NULL);",
                )
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    // -- meta (§7.4.1 marker, bookkeeping) ------------------------------------

    pub(super) fn get_meta(&self, key: &str) -> Result<Option<String>, String> {
        meta_get(&self.conn, key)
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))
    }

    pub(crate) fn set_meta(&self, key: &str, value: &str) -> Result<(), String> {
        meta_set(&self.conn, key, value)
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))
    }

    pub(super) fn delete_meta(&self, key: &str) -> Result<(), String> {
        meta_delete(&self.conn, key)
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))
    }

    pub(super) fn sqlite_failure(
        storage_failure: &RefCell<Option<QueryReadFailure>>,
        error: rusqlite::Error,
    ) -> String {
        let message = error.to_string();
        let failure = QueryReadFailure::from(error);
        let code = failure.code;
        if code.is_some() && storage_failure.borrow().is_none() {
            *storage_failure.borrow_mut() = Some(failure);
        }
        match code {
            Some(code) => format!("{code}: {message}"),
            None => message,
        }
    }

    /// §7.4.3: (re)create the base + visible table pair for every synced
    /// table in the CURRENT schema (idempotent — `IF NOT EXISTS`).
    pub(super) fn create_synced_tables(&self) -> Result<(), String> {
        for table in &self.schema.tables {
            // The base half + the visible half form the synced-table pair. An
            // index name is global in SQLite, so the base half's indexes are
            // name-prefixed (`_syncular_base_<index>`) to stay distinct.
            for (full, index_prefix) in [
                (base_table(&table.name), "_syncular_base_"),
                (visible_table(&table.name), ""),
            ] {
                let mut cols: Vec<String> =
                    table.columns.iter().map(|c| quote_ident(&c.name)).collect();
                cols.push("\"_syncular_version\" INTEGER NOT NULL".to_owned());
                cols.extend(
                    table
                        .sealed_columns()
                        .iter()
                        .map(|name| format!("{} TEXT", quote_ident(name))),
                );
                let sql = format!(
                    "CREATE TABLE IF NOT EXISTS {full} ({} , PRIMARY KEY ({}))",
                    cols.join(", "),
                    quote_ident(&table.primary_key)
                );
                self.conn
                    .execute(&sql, [])
                    .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
                // §5.11: a replica created before sealed apply gains the
                // reserved columns in place, on both halves in the same order,
                // so data, indexes and the FTS projection stay.
                for name in table.sealed_columns() {
                    let present: bool = self
                        .conn
                        .query_row(
                            "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2)",
                            rusqlite::params![format!("{index_prefix}{}", table.name), name],
                            |row| row.get(0),
                        )
                        .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
                    if !present {
                        self.conn
                            .execute(
                                &format!(
                                    "ALTER TABLE {full} ADD COLUMN {} TEXT",
                                    quote_ident(name)
                                ),
                                [],
                            )
                            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
                    }
                }
                // The reveal at every round start reads the sealed rows of the
                // base half through this partial index.
                if table.has_encrypted_columns() && !index_prefix.is_empty() {
                    self.conn
                        .execute(
                            &format!(
                                "CREATE INDEX IF NOT EXISTS {} ON {full} (\"_sync_sealed_key\") WHERE \"_sync_sealed_key\" IS NOT NULL",
                                quote_ident(&format!("_syncular_sealed_{}", table.name))
                            ),
                            [],
                        )
                        .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
                }
            }
        }
        // §7.4.3 declared indexes: reconciled in place on both halves (the
        // base half's names carry the `_syncular_base_` prefix) at every open
        // and at the end of every reset. `localIndexes` records the declared
        // names Syncular created; only those are ever dropped.
        let recorded: BTreeMap<String, BTreeSet<String>> = match self.get_meta("localIndexes")? {
            Some(raw) => serde_json::from_str(&raw)
                .map_err(|_| "sync.local_corrupt: invalid persisted local indexes".to_owned())?,
            // A replica without the record: every declared index that exists
            // counts as created by Syncular, so nothing is stale.
            None => BTreeMap::new(),
        };
        let declared: BTreeMap<String, BTreeSet<String>> = self
            .schema
            .tables
            .iter()
            .filter(|table| !table.indexes.is_empty())
            .map(|table| {
                let names = table.indexes.iter().map(|index| index.name.clone());
                (table.name.clone(), names.collect())
            })
            .collect();
        for (table, names) in &recorded {
            for name in names.iter().filter(|name| {
                !declared
                    .get(table)
                    .is_some_and(|declared| declared.contains(*name))
            }) {
                self.stored(self.conn.execute_batch(&format!(
                    "DROP INDEX IF EXISTS {}; DROP INDEX IF EXISTS {}",
                    quote_ident(name),
                    quote_ident(&format!("_syncular_base_{name}"))
                )))?;
            }
        }
        for table in &self.schema.tables {
            for index in &table.indexes {
                for (owner, name) in [
                    (
                        format!("_syncular_base_{}", table.name),
                        format!("_syncular_base_{}", index.name),
                    ),
                    (table.name.clone(), index.name.clone()),
                ] {
                    let current: Option<(String, bool, bool)> = self.stored(
                        self.conn
                            .query_row(
                                "SELECT m.tbl_name, l.\"unique\", l.partial FROM sqlite_master AS m JOIN pragma_index_list(m.tbl_name) AS l ON l.name = m.name WHERE m.type = 'index' AND m.name = ?1",
                                [&name],
                                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                            )
                            .optional(),
                    )?;
                    if let Some((current_owner, unique, partial)) = current {
                        let mut stmt = self
                            .stored(self.conn.prepare(
                                "SELECT name FROM pragma_index_info(?1) ORDER BY seqno",
                            ))?;
                        let columns = self.stored(
                            self.stored(
                                stmt.query_map([&name], |row| row.get::<_, Option<String>>(0)),
                            )?
                            .collect::<Result<Vec<_>, _>>(),
                        )?;
                        if current_owner == owner
                            && unique == index.unique
                            && !partial
                            && columns
                                .iter()
                                .map(Option::as_deref)
                                .eq(index.columns.iter().map(|column| Some(column.as_str())))
                        {
                            continue;
                        }
                        self.stored(
                            self.conn
                                .execute(&format!("DROP INDEX {}", quote_ident(&name)), []),
                        )?;
                    }
                    self.stored(self.conn.execute(
                        &format!(
                            "CREATE {}INDEX {} ON {} ({})",
                            if index.unique { "UNIQUE " } else { "" },
                            quote_ident(&name),
                            quote_ident(&owner),
                            index
                                .columns
                                .iter()
                                .map(|column| quote_ident(column))
                                .collect::<Vec<_>>()
                                .join(", ")
                        ),
                        [],
                    ))?;
                }
            }
        }
        self.set_meta(
            "localIndexes",
            &serde_json::to_string(&declared).expect("index names serialize"),
        )?;
        self.open_projections()
    }

    // -- local row storage ----------------------------------------------------------

    /// The cached per-table primary-key upsert SQL for `full_table` (see
    /// the `insert_sql` field: built once, reused per row).
    pub(super) fn insert_row_sql(
        &self,
        full_table: &str,
        table: &crate::schema::TableSchema,
    ) -> String {
        if let Some(sql) = self.insert_sql.borrow().get(full_table) {
            return sql.clone();
        }
        let mut columns: Vec<String> = table.columns.iter().map(|c| quote_ident(&c.name)).collect();
        columns.push(quote_ident("_syncular_version"));
        columns.extend(table.sealed_columns().iter().map(|name| quote_ident(name)));
        let placeholders: Vec<&str> = columns.iter().map(|_| "?").collect();
        let primary_key = quote_ident(&table.primary_key);
        let updates = columns
            .iter()
            .filter(|column| **column != primary_key)
            .map(|column| format!("{column}=excluded.{column}"))
            .collect::<Vec<_>>()
            .join(", ");
        // §4.5 version guard: server state lands in the base table only above
        // the stored version; the visible overlay takes every write.
        let guard = if full_table == base_table(&table.name) {
            format!(" WHERE excluded._syncular_version > {full_table}._syncular_version")
        } else {
            String::new()
        };
        let sql = format!(
            "INSERT INTO {full_table} ({}) VALUES ({}) ON CONFLICT ({primary_key}) DO UPDATE SET {updates}{guard}",
            columns.join(", "),
            placeholders.join(", ")
        );
        self.insert_sql
            .borrow_mut()
            .insert(full_table.to_owned(), sql.clone());
        sql
    }

    /// §4.5: write a server row under the version guard; returns whether it
    /// landed. `sealed` is its §5.11 sealed state, `None` for an unsealed row.
    pub(super) fn write_base_row(
        &self,
        table_name: &str,
        row: &Row,
        version: i64,
        sealed: Option<&SealedRow>,
    ) -> Result<bool, String> {
        let landed = self.write_row(&base_table(table_name), table_name, row, version, sealed)?;
        if landed {
            self.overlay_dirty.table(table_name);
        }
        Ok(landed)
    }

    pub(super) fn write_row(
        &self,
        full_table: &str,
        table_name: &str,
        row: &Row,
        version: i64,
        sealed: Option<&SealedRow>,
    ) -> Result<bool, String> {
        let table = self
            .schema
            .table(table_name)
            .ok_or_else(|| format!("unknown table {table_name:?}"))?;
        let mut stmt = self.prepare_row_write(full_table, table)?;
        self.execute_row_write(&mut stmt, table, row, version, sealed)
    }

    pub(super) fn prepare_row_write(
        &self,
        full_table: &str,
        table: &TableSchema,
    ) -> Result<rusqlite::CachedStatement<'_>, String> {
        self.conn
            .prepare_cached(&self.insert_row_sql(full_table, table))
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))
    }

    pub(super) fn execute_row_write(
        &self,
        stmt: &mut rusqlite::Statement<'_>,
        table: &TableSchema,
        row: &Row,
        version: i64,
        sealed: Option<&SealedRow>,
    ) -> Result<bool, String> {
        #[cfg(feature = "bench-internals")]
        let _phase = self.benchmark_phases.start(Phase::RowWrite);
        let params = row
            .iter()
            .map(RowParam::Cell)
            .chain(std::iter::once(RowParam::Version(version)))
            .chain(
                [
                    sealed.map(|sealed| sealed.key_id.as_str()),
                    sealed.map(|sealed| sealed.envelopes.as_str()),
                ]
                .into_iter()
                .take(table.sealed_columns().len())
                .map(RowParam::Text),
            );
        stmt.execute(rusqlite::params_from_iter(params))
            .map(|changed| changed > 0)
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))
    }

    /// §4.5: delete a server row whose stored version lies below `version`;
    /// returns whether a row left.
    pub(super) fn delete_base_row(
        &self,
        table_name: &str,
        row_id: &str,
        version: i64,
    ) -> Result<bool, String> {
        let table = self
            .schema
            .table(table_name)
            .ok_or_else(|| format!("unknown table {table_name:?}"))?;
        let sql = format!(
            "DELETE FROM {} WHERE {} AND _syncular_version < ?2",
            base_table(table_name),
            row_id_predicate(table)
        );
        let mut stmt = self
            .conn
            .prepare_cached(&sql)
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        let landed = stmt
            .execute(rusqlite::params![row_id, version])
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?
            > 0;
        if landed {
            self.overlay_dirty.table(table_name);
        }
        Ok(landed)
    }

    /// Whether the row is present in the overlay. Existence reads only the
    /// key: locked encrypted values stay opaque, and decoding the complete row
    /// would reject a valid plain write.
    pub(super) fn visible_row_exists(
        &self,
        table: &TableSchema,
        row_id: &str,
    ) -> Result<bool, String> {
        let sql = format!(
            "SELECT EXISTS(SELECT 1 FROM {} WHERE {})",
            visible_table(&table.name),
            row_id_predicate(table)
        );
        self.conn
            .prepare_cached(&sql)
            .and_then(|mut stmt| stmt.query_row([row_id], |row| row.get(0)))
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))
    }

    /// The visible (optimistic) row's values plus version, or `None` when the
    /// row is absent from the overlay.
    pub(super) fn visible_row(
        &self,
        table: &TableSchema,
        row_id: &str,
    ) -> Result<Option<(Row, i64)>, String> {
        self.stored_row(table, row_id, false)
    }

    pub(super) fn stored_row(
        &self,
        table: &TableSchema,
        row_id: &str,
        base: bool,
    ) -> Result<Option<(Row, i64)>, String> {
        let sql = format!(
            "SELECT * FROM {} WHERE {}",
            if base {
                base_table(&table.name)
            } else {
                visible_table(&table.name)
            },
            row_id_predicate(table)
        );
        let mut stmt = self
            .conn
            .prepare_cached(&sql)
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        let mut rows = stmt
            .query(rusqlite::params![row_id])
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        let Some(row) = rows
            .next()
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?
        else {
            return Ok(None);
        };
        let mut values = Vec::with_capacity(table.columns.len());
        for (index, column) in table.columns.iter().enumerate() {
            let raw = row
                .get_ref(index)
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            if let rusqlite::types::ValueRef::Blob(bytes) = raw {
                if table
                    .encrypted_columns
                    .iter()
                    .any(|encrypted| encrypted.index == index)
                {
                    values.push(Some(ColumnValue::Bytes(bytes.to_vec())));
                    continue;
                }
            }
            let json = sql_ref_to_json(column, raw);
            values.push(json_to_column_value(column, Some(&json)).map_err(|_| {
                "sync.local_corrupt: persisted local row value is invalid".to_owned()
            })?);
        }
        let version: i64 = row
            .get(table.columns.len())
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        Ok(Some((values, version)))
    }
}
