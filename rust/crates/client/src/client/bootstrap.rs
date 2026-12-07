use super::observation::ChangeAccumulator;
use super::pull::SectionError;
use super::storage::{base_table, owned_sql_value, quote_ident, visible_table, RowParam};
use super::windows::{load_units, local_scope_predicate, record_applied_rows, unit_owners};
use super::SyncClient;
use crate::schema::TableSchema;
use crate::transport::TransportError;
use rusqlite::types::Value as SqlValue;
use rusqlite::types::{ToSqlOutput, ValueRef};
use serde_json::{Map, Value};
use ssp2::segment::{Column, RowsSegment};

/// §5.3 image cell → bind parameter, strict per the declared column type
/// (`boolean` from INTEGER 0/1, `json` from its raw TEXT, NULL only when
/// nullable). Mismatches are image-producer violations. Returns the cell
/// borrowed when the stored representation already matches what the row
/// codec would write, or the normalized scalar (boolean → 0/1, float from
/// INTEGER → REAL) otherwise — the local write is byte-identical to the
/// old convert-then-insert path without allocating per cell.
fn image_cell_param<'a>(column: &Column, value: ValueRef<'a>) -> Result<ToSqlOutput<'a>, String> {
    use ssp2::segment::ColumnType;
    let mismatch = || {
        Err(format!(
            "image column {:?} holds a value of the wrong type",
            column.name
        ))
    };
    match value {
        ValueRef::Null => {
            if !column.nullable {
                return Err(format!(
                    "image column {:?} is NULL but not nullable",
                    column.name
                ));
            }
            Ok(ToSqlOutput::Owned(SqlValue::Null))
        }
        ValueRef::Integer(i) => match column.ty {
            ColumnType::Integer => Ok(ToSqlOutput::Borrowed(value)),
            ColumnType::Boolean => Ok(ToSqlOutput::Owned(SqlValue::Integer(i64::from(i != 0)))),
            ColumnType::Float => Ok(ToSqlOutput::Owned(SqlValue::Real(i as f64))),
            _ => mismatch(),
        },
        ValueRef::Real(_) => match column.ty {
            ColumnType::Float => Ok(ToSqlOutput::Borrowed(value)),
            _ => mismatch(),
        },
        ValueRef::Text(t) => {
            std::str::from_utf8(t)
                .map_err(|_| format!("image column {:?} is not UTF-8", column.name))?;
            match column.ty {
                ColumnType::String | ColumnType::Json | ColumnType::BlobRef => {
                    Ok(ToSqlOutput::Borrowed(value))
                }
                _ => mismatch(),
            }
        }
        ValueRef::Blob(_) => match column.ty {
            // §5.10: a crdt column stores its opaque bytes as BLOB, like bytes.
            ColumnType::Bytes | ColumnType::Crdt => Ok(ToSqlOutput::Borrowed(value)),
            _ => mismatch(),
        },
    }
}

impl SyncClient {
    /// §5.6 first-page clear of `unit_id`'s pair: delete its rows except
    /// those another owner covers (§3.3), failing closed without a local
    /// scope-column mapping. Owners are read only when a row matches, inside
    /// the caller's transaction. Returns whether rows matched.
    fn clear_scope(
        &mut self,
        table: &TableSchema,
        effective: &[(String, Vec<String>)],
        unit_id: &str,
    ) -> Result<bool, SectionError> {
        let storage = |message| SectionError::Abort("storage.failed".to_owned(), message);
        let matched = self
            .scoped_rows_exist(&table.name, effective, &[])
            .map_err(storage)?;
        let owners = if matched {
            unit_owners(
                &self.stored(load_units(&self.conn)).map_err(storage)?,
                table,
                unit_id,
            )
        } else {
            Vec::new()
        };
        let changed = matched
            && (owners.is_empty()
                || self
                    .scoped_rows_exist(&table.name, effective, &owners)
                    .map_err(storage)?);
        if !self
            .purge_scope_rows(&table.name, effective, &owners)
            .map_err(storage)?
        {
            return Err(SectionError::FailClosed);
        }
        Ok(changed)
    }

    /// §5.6 segment application: validate against the generated schema,
    /// clear the pair's scope on the table's first page (fail closed
    /// without a mapping), then upsert each row with its segment-carried
    /// server version under the §4.5 version guard (§5.2).
    pub(super) fn apply_segment(
        &mut self,
        table: &TableSchema,
        segment: &RowsSegment,
        first_page: bool,
        effective: &[(String, Vec<String>)],
        unit_id: &str,
    ) -> Result<u32, SectionError> {
        // §5.2: the column table validates against the generated schema —
        // order, names, types, nullability; mismatch is fatal. §5.11: the
        // server sends the WIRE types (bytes for an encrypted column), so
        // validate against wire_columns.
        let column = if segment.columns.len() != table.wire_columns.len() {
            Some(Value::from("count"))
        } else {
            segment
                .columns
                .iter()
                .zip(table.wire_columns.iter())
                .position(|(a, b)| a.name != b.name || a.ty != b.ty || a.nullable != b.nullable)
                .map(Value::from)
        };
        if segment.table != table.name
            || segment.schema_version != self.schema.version
            || column.is_some()
        {
            let mut details = Map::new();
            details.insert("table".to_owned(), Value::from(table.name.as_str()));
            if let Some(column) = column {
                details.insert("column".to_owned(), column);
            }
            return Err(SectionError::Transport(TransportError {
                code: "sync.schema_mismatch".to_owned(),
                message: "rows segment columns do not match the generated schema (§5.2)".to_owned(),
                details: Some(Value::Object(details)),
            }));
        }
        let base = base_table(&table.name);
        let visible = visible_table(&table.name);
        let encrypted = table.has_encrypted_columns();
        let mut applied = 0u32;
        let (mut write, mut commit) = (std::time::Duration::ZERO, std::time::Duration::ZERO);
        let empty = Vec::new();
        let blocks = if segment.blocks.is_empty() {
            std::slice::from_ref(&empty)
        } else {
            &segment.blocks
        };
        for (index, block) in blocks.iter().enumerate() {
            let clear = first_page && index == 0;
            if !clear && block.is_empty() {
                continue;
            }
            let rollback = self.capture();
            let (pending, protected) = self
                .table_intent(&table.name)
                .map_err(|message| SectionError::Abort("storage.failed".into(), message))?;
            let reconcile_pending =
                !protected && pending && table.indexes.iter().any(|index| index.unique);
            let mirror_visible = !protected && !reconcile_pending;
            self.coalesce_unit(block.len())
                .and_then(|()| self.begin_observation("syncular_segment_block"))
                .map_err(|message| SectionError::Abort("storage.failed".into(), message))?;
            let started = std::time::Instant::now();
            let outcome = (|| {
                self.rebuild_overlay_if_dirty()
                    .map_err(|message| SectionError::Abort("storage.failed".into(), message))?;
                let mut changed_keys = Vec::new();
                let mut batch = ChangeAccumulator::default();
                if clear && self.clear_scope(table, effective, unit_id)? || !block.is_empty() {
                    batch.table(&table.name);
                }
                // Prepare on the first write to each table, then keep the statements
                // for the block. The version guard can skip every visible write.
                let mut insert_base = None;
                let mut insert_visible = None;
                let mut landed = false;
                let invalid = |message| SectionError::Abort("sync.invalid_request".into(), message);
                let storage = |message| SectionError::Abort("storage.failed".into(), message);
                for (row_index, row) in block.iter().enumerate() {
                    let decrypted;
                    let mut sealed = None;
                    let values = if encrypted {
                        let mut values = row.values.clone();
                        sealed = crate::values::decrypt_segment_row(
                            table,
                            &mut values,
                            &self.encryption,
                        )
                        .map_err(SectionError::Transport)?;
                        decrypted = values;
                        &decrypted
                    } else {
                        &row.values
                    };
                    let insert = match &mut insert_base {
                        Some(insert) => insert,
                        None => insert_base
                            .insert(self.prepare_row_write(&base, table).map_err(invalid)?),
                    };
                    if !self
                        .execute_row_write(
                            insert,
                            table,
                            values,
                            row.server_version,
                            sealed.as_ref(),
                        )
                        .map_err(invalid)?
                    {
                        continue;
                    }
                    landed = true;
                    if reconcile_pending {
                        changed_keys.push(
                            owned_sql_value(RowParam::Cell(&values[table.pk_index])).map_err(
                                |message| SectionError::Abort("storage.failed".into(), message),
                            )?,
                        );
                    }
                    if mirror_visible {
                        let insert = match &mut insert_visible {
                            Some(insert) => insert,
                            None => insert_visible
                                .insert(self.prepare_row_write(&visible, table).map_err(storage)?),
                        };
                        self.execute_row_write(
                            insert,
                            table,
                            values,
                            row.server_version,
                            sealed.as_ref(),
                        )
                        .map_err(storage)?;
                    }
                    let processed = u64::from(applied) + row_index as u64 + 1;
                    if processed.is_multiple_of(1024) {
                        self.progress.update(|p| p.rows_processed = processed);
                    }
                }
                drop((insert_base, insert_visible));
                if landed {
                    self.overlay_dirty.table(&table.name);
                }
                self.reconcile_import(table, &mut changed_keys, protected, reconcile_pending)
                    .map_err(|message| SectionError::Abort("storage.failed".into(), message))?;
                let written = std::time::Instant::now();
                self.finish_observation("syncular_segment_block", batch)
                    .map(|()| written)
                    .map_err(|message| SectionError::Abort("storage.failed".into(), message))
            })();
            let written = match outcome {
                Ok(written) => written,
                Err(error) => {
                    self.rollback_observation("syncular_segment_block");
                    self.restore(rollback);
                    return Err(error);
                }
            };
            // §7.7: a payload reports its import cost.
            write += written - started;
            commit += written.elapsed();
            applied += block.len() as u32;
            self.progress.update(|p| {
                p.rows_processed = u64::from(applied);
                p.import_write_ms = u64::try_from(write.as_millis()).ok();
                p.import_commit_ms = u64::try_from(commit.as_millis()).ok();
            });
            std::thread::yield_now();
        }
        self.progress
            .update(|p| p.rows_processed = u64::from(applied));
        Ok(applied)
    }

    /// §5.3 sqlite-image application: validate the in-file metadata
    /// against the descriptor, validate column names/order against the
    /// generated schema, run the §5.6 first-page clear when fresh, then
    /// replace-or-upsert every image row with its `_syncular_version`.
    /// Mechanics: the image lands in a temp file read through a second
    /// rusqlite connection, equivalent to ATTACH + INSERT…SELECT.
    /// Each image chunk commits its writes and revision before readers continue.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn apply_sqlite_segment(
        &mut self,
        table: &TableSchema,
        bytes: &[u8],
        first_page: bool,
        effective: &[(String, Vec<String>)],
        unit_id: &str,
        segment_id: &str,
        resumed: i64,
        row_count: i64,
        as_of_commit_seq: i64,
        scope_digest: &str,
    ) -> Result<u32, SectionError> {
        let invalid = |detail: &str| {
            SectionError::Abort(
                "sync.invalid_request".to_owned(),
                format!("sqlite segment rejected: {detail} (§5.3)"),
            )
        };
        // §5.11: an image bypasses the decrypt seam, so a server cannot serve
        // one for a table with encrypted columns.
        if table.has_encrypted_columns() {
            return Err(invalid("table has encrypted columns"));
        }

        // The image lands beside the replica so it shares the replica's
        // directory permissions and volume; an in-memory replica has no
        // directory and uses the system temp dir. The file is owner-only.
        let directory = self
            .previous_version_replica_path()
            .and_then(|replica| std::path::Path::new(&replica).parent().map(Into::into))
            .unwrap_or_else(std::env::temp_dir);
        let path = directory.join(format!(".syncular-image-{}.tmp", uuid::Uuid::new_v4()));
        let outcome = (|| {
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
            std::io::Write::write_all(
                &mut options
                    .open(&path)
                    .map_err(|_| invalid("image temp file write failed"))?,
                bytes,
            )
            .map_err(|_| invalid("image temp file write failed"))?;
            let img = rusqlite::Connection::open_with_flags(
                &path,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            )
            .map_err(|_| invalid("bytes do not open as a SQLite database"))?;
            self.apply_sqlite_image(
                &img,
                table,
                first_page,
                effective,
                unit_id,
                segment_id,
                resumed,
                row_count,
                as_of_commit_seq,
                scope_digest,
            )
        })();
        let _ = std::fs::remove_file(&path);
        outcome
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn apply_sqlite_image(
        &mut self,
        img: &rusqlite::Connection,
        table: &crate::schema::TableSchema,
        first_fresh_page: bool,
        effective: &[(String, Vec<String>)],
        unit_id: &str,
        segment_id: &str,
        resumed: i64,
        row_count: i64,
        as_of_commit_seq: i64,
        scope_digest: &str,
    ) -> Result<u32, SectionError> {
        let invalid = |detail: String| {
            SectionError::Abort(
                "sync.invalid_request".to_owned(),
                format!("sqlite segment rejected: {detail} (§5.3)"),
            )
        };

        // 1. Metadata vs descriptor + client state (§5.3 rule 2; exactly
        //    one row).
        type MetaRow = (i64, String, i64, i64, String, i64, i64);
        let meta: MetaRow = img
            .query_row(
                "SELECT format, \"table\", \"schemaVersion\", \"asOfCommitSeq\",
                        \"scopeDigest\", \"rowCount\",
                        (SELECT count(*) FROM _syncular_segment)
                 FROM _syncular_segment",
                [],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                    ))
                },
            )
            .map_err(|_| invalid("missing or unreadable _syncular_segment metadata".to_owned()))?;
        let (format, meta_table, schema_version, pin, digest, meta_rows, meta_count) = meta;
        if meta_count != 1 {
            return Err(invalid(format!(
                "_syncular_segment must contain exactly one row, found {meta_count}"
            )));
        }
        if format != 1 {
            return Err(invalid(format!("format {format}")));
        }
        if meta_table != table.name {
            return Err(invalid(format!("image table {meta_table:?}")));
        }
        if schema_version != i64::from(self.schema.version) {
            return Err(invalid(format!("schemaVersion {schema_version}")));
        }
        if pin != as_of_commit_seq {
            return Err(invalid(format!("asOfCommitSeq {pin}")));
        }
        if digest != scope_digest {
            return Err(invalid("scopeDigest mismatch".to_owned()));
        }
        if meta_rows != row_count {
            return Err(invalid(format!("rowCount {meta_rows}")));
        }

        // 2. Column names and order vs the generated schema (§5.3 rule 3).
        let mut names: Vec<String> = Vec::new();
        let mut primary_keys: Vec<String> = Vec::new();
        {
            let mut stmt = img
                .prepare(&format!("PRAGMA table_info({})", quote_ident(&table.name)))
                .map_err(|_| invalid("image data table missing".to_owned()))?;
            let mut rows = stmt
                .query([])
                .map_err(|_| invalid("image data table unreadable".to_owned()))?;
            while let Some(row) = rows
                .next()
                .map_err(|_| invalid("image data table unreadable".to_owned()))?
            {
                if row
                    .get::<_, i64>(5)
                    .map_err(|error| invalid(Self::sqlite_failure(&self.storage_failure, error)))?
                    > 0
                {
                    primary_keys.push(row.get(1).map_err(|error| {
                        invalid(Self::sqlite_failure(&self.storage_failure, error))
                    })?);
                }
                names.push(
                    row.get::<_, String>(1)
                        .map_err(|_| invalid("image data table unreadable".to_owned()))?,
                );
            }
        }
        let mut expected: Vec<&str> = table.columns.iter().map(|c| c.name.as_str()).collect();
        expected.push("_syncular_version");
        if names.len() != expected.len() || names.iter().zip(expected.iter()).any(|(a, b)| a != b) {
            return Err(SectionError::Transport(TransportError {
                code: "sync.schema_mismatch".to_owned(),
                message: "sqlite segment columns do not match the generated schema (§5.3)"
                    .to_owned(),
                details: Some(serde_json::json!({ "table": table.name })),
            }));
        }

        if primary_keys != vec![table.primary_key.clone()] {
            return Err(invalid(
                "image primary key does not match generated schema".into(),
            ));
        }
        let actual_count: i64 = img
            .query_row(
                &format!("SELECT count(*) FROM {}", quote_ident(&table.name)),
                [],
                |row| row.get(0),
            )
            .map_err(|error| invalid(Self::sqlite_failure(&self.storage_failure, error)))?;
        if actual_count != row_count {
            return Err(invalid("image row count does not match descriptor".into()));
        }
        let insert = self.insert_row_sql(&base_table(&table.name), table);
        let visible_insert = self.insert_row_sql(&visible_table(&table.name), table);
        let column_list = names
            .iter()
            .map(|n| quote_ident(n))
            .collect::<Vec<_>>()
            .join(", ");
        // §5.6: an earlier attempt at this position committed the first
        // `resumed` rows in primary-key order; the content address pins them.
        let mut stmt = img
            .prepare(&format!(
                "SELECT {column_list} FROM {} ORDER BY {} LIMIT -1 OFFSET ?1",
                quote_ident(&table.name),
                quote_ident(&table.primary_key)
            ))
            .map_err(|error| invalid(Self::sqlite_failure(&self.storage_failure, error)))?;
        let mut rows = stmt
            .query([resumed])
            .map_err(|error| invalid(Self::sqlite_failure(&self.storage_failure, error)))?;
        let resumed = u32::try_from(resumed)
            .ok()
            .filter(|rows| i64::from(*rows) <= actual_count)
            .ok_or_else(|| invalid("applied-segment record exceeds the image".into()))?;
        let mut applied = resumed;
        let carried = self.image_chunk_rows.get(&table.name).copied();
        let mut limit = if first_fresh_page {
            1024
        } else {
            carried.unwrap_or(1024)
        };
        let (mut write, mut commit) = (std::time::Duration::ZERO, std::time::Duration::ZERO);
        // Rows, write ms and per-row write ms of the chunk before.
        let mut model: Option<(u32, f64, Option<f64>)> = None;
        loop {
            let clear = applied == 0 && first_fresh_page;
            let rollback = self.capture();
            let (pending, protected) = self
                .table_intent(&table.name)
                .map_err(|message| SectionError::Abort("storage.failed".into(), message))?;
            let reconcile_pending =
                !protected && pending && table.indexes.iter().any(|index| index.unique);
            let mirror_visible = !protected && !reconcile_pending;
            // §5.3: the first chunk of a table's first page holds 1,024 rows
            // and the next one the size the table's chunks reached before
            // (65,536 rows when none did); a later range image starts at that
            // size. A later chunk holds at least 1,024 rows, at most twice the
            // rows of the one before and at most 65,536. The second chunk of a
            // later range image holds twice the rows of the first. The two
            // latest chunks whose row counts differ by at least half the
            // smaller split write time into a per-row and a fixed part; while
            // sizes repeat, the last split's per-row time holds. A later chunk
            // then holds the rows whose per-row time fills the larger of
            // 250 ms, the time from the end of the writes of the chunk before
            // through its COMMIT, and the fixed part. A chunk that replays
            // local writes holds at most 1,024.
            let chunk = if pending || protected {
                limit.min(1024)
            } else {
                limit
            };
            self.coalesce_unit(chunk as usize)
                .and_then(|()| self.begin_observation("syncular_image_chunk"))
                .map_err(|message| SectionError::Abort("storage.failed".into(), message))?;
            let started = std::time::Instant::now();
            let result = (|| {
                self.rebuild_overlay_if_dirty()
                    .map_err(|message| SectionError::Abort("storage.failed".into(), message))?;
                let mut changed_keys = Vec::new();
                let mut batch = ChangeAccumulator::default();
                if clear && self.clear_scope(table, effective, unit_id)? {
                    batch.table(&table.name);
                }
                let mut processed = 0u32;
                {
                    let mut ins = self.conn.prepare_cached(&insert).map_err(|error| {
                        invalid(Self::sqlite_failure(&self.storage_failure, error))
                    })?;
                    let mut mirror = if mirror_visible {
                        Some(self.conn.prepare_cached(&visible_insert).map_err(|error| {
                            invalid(Self::sqlite_failure(&self.storage_failure, error))
                        })?)
                    } else {
                        None
                    };
                    for _ in 0..chunk {
                        let Some(row) = rows.next().map_err(|error| {
                            invalid(Self::sqlite_failure(&self.storage_failure, error))
                        })?
                        else {
                            break;
                        };
                        for (i, column) in table.columns.iter().enumerate() {
                            let cell = row.get_ref(i).map_err(|error| {
                                invalid(Self::sqlite_failure(&self.storage_failure, error))
                            })?;
                            let param = image_cell_param(column, cell).map_err(invalid)?;
                            ins.raw_bind_parameter(i + 1, &param).map_err(|error| {
                                invalid(Self::sqlite_failure(&self.storage_failure, error))
                            })?;
                            if let Some(mirror) = &mut mirror {
                                mirror.raw_bind_parameter(i + 1, &param).map_err(|error| {
                                    invalid(Self::sqlite_failure(&self.storage_failure, error))
                                })?;
                            }
                        }
                        let version_index = table.columns.len();
                        let version: i64 = row.get(version_index).map_err(|error| {
                            invalid(Self::sqlite_failure(&self.storage_failure, error))
                        })?;
                        if version < 1 {
                            return Err(invalid("image row version must be positive".into()));
                        }
                        ins.raw_bind_parameter(version_index + 1, version)
                            .map_err(|error| {
                                invalid(Self::sqlite_failure(&self.storage_failure, error))
                            })?;
                        // §4.5 version guard: the base upsert decides.
                        let landed = ins.raw_execute().map_err(|error| {
                            invalid(Self::sqlite_failure(&self.storage_failure, error))
                        })? > 0;
                        processed += 1;
                        if processed.is_multiple_of(1024) && processed < chunk {
                            self.progress
                                .update(|p| p.rows_processed = u64::from(applied + processed));
                        }
                        if !landed {
                            continue;
                        }
                        if let Some(mirror) = &mut mirror {
                            mirror
                                .raw_bind_parameter(version_index + 1, version)
                                .map_err(|error| {
                                    invalid(Self::sqlite_failure(&self.storage_failure, error))
                                })?;
                            mirror.raw_execute().map_err(|error| {
                                invalid(Self::sqlite_failure(&self.storage_failure, error))
                            })?;
                        }
                        if reconcile_pending {
                            changed_keys.push(row.get::<_, SqlValue>(table.pk_index).map_err(
                                |error| invalid(Self::sqlite_failure(&self.storage_failure, error)),
                            )?);
                        }
                    }
                }
                if processed > 0 {
                    batch.table(&table.name);
                    self.overlay_dirty.table(&table.name);
                }
                self.stored(record_applied_rows(
                    &self.conn,
                    unit_id,
                    segment_id,
                    i64::from(applied + processed),
                ))
                .map_err(|message| SectionError::Abort("storage.failed".into(), message))?;
                self.reconcile_import(table, &mut changed_keys, protected, reconcile_pending)
                    .map_err(|message| SectionError::Abort("storage.failed".into(), message))?;
                let written = std::time::Instant::now();
                self.finish_observation("syncular_image_chunk", batch)
                    .map_err(|message| SectionError::Abort("storage.failed".into(), message))?;
                Ok((processed, written))
            })();
            let (processed, written) = match result {
                Ok(done) => done,
                Err(error) => {
                    self.rollback_observation("syncular_image_chunk");
                    self.restore(rollback);
                    return Err(error);
                }
            };
            // The chunk commits before the yield, also inside a coalesced apply.
            let coalesced = self.coalesced.is_some();
            if coalesced {
                self.commit_coalesced_apply()
                    .map_err(|message| SectionError::Abort("storage.failed".into(), message))?;
            }
            let spent = (written - started, written.elapsed());
            #[cfg(test)]
            let spent = self
                .image_chunk_ms
                .get()
                .map_or(spent, |(fixed, row, commit)| {
                    (
                        std::time::Duration::from_secs_f64(
                            (fixed + row * f64::from(processed)) / 1000.0,
                        ),
                        std::time::Duration::from_secs_f64(commit / 1000.0),
                    )
                });
            write += spent.0;
            commit += spent.1;
            applied += processed;
            let last = processed < chunk || i64::from(applied) == actual_count;
            // A file replica's WAL keeps its high-water size until truncated.
            if last && self.conn.is_autocommit() {
                self.conn
                    .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))
                    .map_err(|error| invalid(Self::sqlite_failure(&self.storage_failure, error)))?;
            }
            if coalesced {
                self.begin_coalesced_apply()
                    .map_err(|message| SectionError::Abort("storage.failed".into(), message))?;
            }
            self.progress.update(|p| {
                p.rows_processed = u64::from(applied);
                p.import_write_ms = u64::try_from(write.as_millis()).ok();
                p.import_commit_ms = u64::try_from(commit.as_millis()).ok();
            });
            let write_ms = spent.0.as_secs_f64() * 1000.0;
            let per_row = match model {
                Some((rows, before, _)) if 2 * processed.abs_diff(rows) >= processed.min(rows) => {
                    Some((write_ms - before) / (f64::from(processed) - f64::from(rows)))
                }
                Some((_, _, per_row)) => per_row,
                None => None,
            };
            model = Some((processed, write_ms, per_row));
            let fixed = (write_ms - per_row.unwrap_or(0.0) * f64::from(processed)).max(0.0);
            let budget = (spent.1.as_secs_f64() * 1000.0).max(250.0).max(fixed);
            std::thread::yield_now();
            if last {
                break;
            }
            // Without a positive per-row time the chunk doubles.
            limit = if clear {
                carried.unwrap_or(65_536)
            } else {
                (processed * 2)
                    .min(65_536)
                    .min(match per_row {
                        Some(per_row) if per_row > 0.0 => (budget / per_row) as u32,
                        _ => u32::MAX,
                    })
                    .max(1024)
            };
            self.image_chunk_rows.insert(table.name.clone(), limit);
        }
        if i64::from(applied) != actual_count {
            return Err(invalid(format!(
                "image yielded {applied} rows, expected {actual_count}"
            )));
        }
        Ok(applied - resumed)
    }

    // -- scope purge + doomed outbox (§3.3) ----------------------------------------

    /// Delete base and visible rows owned by the effective scopes
    /// ([`local_scope_predicate`]); `Ok(false)` = no local scope-column
    /// mapping for a key (the fail-closed case). A SQLite failure is an error.
    pub(super) fn purge_scope_rows(
        &mut self,
        table_name: &str,
        effective: &[(String, Vec<String>)],
        owners: &[Vec<(String, Vec<String>)>],
    ) -> Result<bool, String> {
        let Some(table) = self.schema.table(table_name) else {
            return Ok(false);
        };
        let Ok(predicate) = local_scope_predicate(table, effective, owners) else {
            return Ok(false);
        };
        let Some((predicate, params)) = predicate else {
            return Ok(true);
        };
        self.overlay_dirty.table(table_name);
        for source in [base_table(table_name), visible_table(table_name)] {
            self.conn
                .execute(
                    &format!("DELETE FROM {source} WHERE {predicate}"),
                    rusqlite::params_from_iter(&params),
                )
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
        }
        Ok(true)
    }
}
