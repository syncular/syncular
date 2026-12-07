use super::observation::ChangeAccumulator;
use super::outbox::{chains_on, OutboxOp};
use super::storage::{
    base_table, replica_cursor, row_id_predicate, visible_table, ECHO_DIGEST_KEY,
    REGISTERED_DIGEST_KEY, REPLICA_CURSOR_KEY,
};
use super::sync_round::{
    RequestMeta, ACCEPT_EXTERNAL_ROWS, ACCEPT_INLINE_ROWS, ACCEPT_SIGNED_URLS, ACCEPT_SQLITE,
};
use super::windows::{
    applied_rows, covers, get_unit, load_units, local_scope_predicate, owns_local_row, pair_scopes,
    record_applied_rows, save_unit, unit_owners, unit_scope_lists,
};
use super::SyncClient;
use crate::api::{
    AppliedServerCommit, AppliedServerCommitSource, CommitOperation, EchoRecord, SyncReport,
    UnitRecord, UnitStatus,
};
#[cfg(feature = "bench-internals")]
use crate::bench::Phase;
use crate::schema::TableSchema;
use crate::transport::{SegmentRequest, Transport, TransportError};
use crate::values::{bytes_to_hex, column_value_to_json, decode_row_bytes};
use crate::ProgressPhase;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use ssp2::model::{FencedRecord, Frame, LiveStatus, MediaType, Op, SubStatus};
use ssp2::registration::canonical_scope_json;
use ssp2::segment::decode_rows_segment;
use std::collections::{BTreeSet, HashSet};
use std::sync::Arc;

/// §4.4 a unit section's `SUB_START`.
pub(super) struct SectionStart {
    pub(super) id: String,
    pub(super) status: SubStatus,
    pub(super) reason_code: String,
    pub(super) bootstrap: bool,
    pub(super) fenced: Vec<FencedRecord>,
}

/// Section outcome distinguishing the §5.6 unit-local fail-closed
/// path from a round-aborting failure (§1.4 rule 5).
pub(super) enum SectionError {
    FailClosed,
    /// §5.5: the server refused a segment with `sync.forbidden`.
    Refused,
    /// §5.3 client memory: the round deferred this image's body to a later
    /// pull of the same resume token.
    Deferred,
    Abort(String, String),
    Transport(TransportError),
}

impl SyncClient {
    /// §1.5: a segment fetch that fails inside an otherwise complete round is
    /// invisible to the server (the round response arrived whole), so its code
    /// rides the following requests like a socket-round failure. A code the
    /// frame grammar rejects is not reportable and the previous code stays.
    fn segment_fetch_failed(&mut self, error: TransportError) -> SectionError {
        if ssp2::model::valid_round_failure_code(&error.code) {
            self.round_failure = Some(error.code.clone());
        }
        SectionError::Transport(error)
    }

    pub(super) fn record_commit_changes(
        &self,
        batch: &mut ChangeAccumulator,
        tables: &[String],
        changes: &[ssp2::model::Change],
    ) {
        #[cfg(feature = "bench-internals")]
        let _phase = self.benchmark_phases.start(Phase::ObservationPrepare);
        for change in changes {
            let Some(table_name) = tables.get(change.table_index as usize) else {
                continue;
            };
            let mut precise = self.record_row_scopes(batch, table_name, &change.row_id, true);
            if let Some(table) = self.schema.table(table_name) {
                for (variable, value) in &change.scopes {
                    if let Some(scope) = table
                        .scope_variables
                        .iter()
                        .find(|scope| &scope.variable == variable)
                    {
                        batch.scope(table_name, format!("{}:{value}", scope.prefix));
                        precise = true;
                    }
                }
            }
            if !precise {
                batch.table(table_name);
            }
        }
    }

    /// §4.5 at `LIVE_END` of a pull: join rule J for an `active` section, the
    /// §4.6 replica reset for `reset`, nothing for `unregistered`; then the
    /// replica cursor, the echo digest and the digest of the list the server
    /// now stores.
    pub(super) fn finish_live_section(
        &mut self,
        status: LiveStatus,
        reason_code: &str,
        through_seq: i64,
        echo_digest: Option<[u8; 32]>,
        registration_digest: &str,
        report: &mut SyncReport,
    ) -> Result<(), String> {
        let rollback = self.capture();
        let resets = report.resets.len();
        self.begin_observation("syncular_live_end")?;
        let finished = (|| {
            let mut batch = ChangeAccumulator::default();
            let before = self.stored(replica_cursor(&self.conn))?;
            let mut cursor = if status == LiveStatus::Unregistered {
                before
            } else {
                -1
            };
            let joined = before.max(through_seq);
            for unit in self.stored(load_units(&self.conn))? {
                if unit.status != UnitStatus::Active || unit.bootstrapping() {
                    continue;
                }
                match status {
                    // §4.6 replica reset: every live unit bootstraps again;
                    // post-bootstrap units keep their cursors.
                    LiveStatus::Reset if unit.cursor.is_none() => {
                        self.record_unit_windows(&mut batch, &unit)?;
                        report.resets.push(unit.id.clone());
                        self.stored(save_unit(
                            &self.conn,
                            &UnitRecord {
                                reason_code: Some(reason_code.to_owned()),
                                cursor: Some(-1),
                                seeded: Vec::new(),
                                ..unit
                            },
                        ))?;
                    }
                    // §4.5 join rule J.
                    LiveStatus::Active => {
                        let next = unit.cursor.unwrap_or(joined).max(through_seq);
                        if next >= joined {
                            cursor = joined;
                        }
                        if unit.cursor.is_some() {
                            // A post-bootstrap unit that joins live transitions.
                            if next >= joined {
                                self.record_unit_windows(&mut batch, &unit)?;
                            }
                            self.stored(save_unit(
                                &self.conn,
                                &UnitRecord {
                                    cursor: (next < joined).then_some(next),
                                    ..unit
                                },
                            ))?;
                        }
                    }
                    _ => {}
                }
            }
            self.set_meta(REPLICA_CURSOR_KEY, &cursor.to_string())?;
            self.set_meta(
                ECHO_DIGEST_KEY,
                &echo_digest
                    .map(|digest| bytes_to_hex(&digest))
                    .unwrap_or_default(),
            )?;
            if status == LiveStatus::Unregistered {
                self.delete_meta(REGISTERED_DIGEST_KEY)?;
            } else {
                self.set_meta(REGISTERED_DIGEST_KEY, registration_digest)?;
            }
            self.finish_observation("syncular_live_end", batch)
        })();
        if finished.is_err() {
            self.rollback_observation("syncular_live_end");
            self.restore(rollback);
            report.resets.truncate(resets);
        }
        finished
    }

    // -- unit sections and the live section ------------------------------------------

    /// One unit section (§4.4): apply its segments, then persist its
    /// `SUB_END` (§4.6 reset, §3.3 revocation and purge, the echo, cursor and
    /// resume token). A section of a unit the app released while the round was
    /// in flight is skipped; a fail-closed first page fails the unit and skips
    /// the rest of its section (§5.6). Returns whether its `SUB_END` completed
    /// a bootstrap (§7.7).
    pub(super) fn process_section(
        &mut self,
        transport: &mut dyn Transport,
        start: &SectionStart,
        body: Vec<Frame>,
        sub_end: Option<(i64, Option<String>)>,
        meta: &RequestMeta,
        report: &mut SyncReport,
    ) -> Result<bool, SectionError> {
        let storage = |message| SectionError::Abort("storage.failed".to_owned(), message);
        let unit = self
            .stored(get_unit(&self.conn, &start.id))
            .map_err(storage)?
            .filter(|unit| unit.status == UnitStatus::Active);
        // §7.7: a section boundary ends the previous payload; the section's
        // UNIT_EXTENT starts the unit counters in the same snapshot.
        let extent = match (&unit, body.first()) {
            (
                Some(_),
                Some(Frame::UnitExtent {
                    rows_total,
                    rows_done,
                }),
            ) => u64::try_from(*rows_total)
                .ok()
                .zip(u64::try_from(*rows_done).ok()),
            _ => None,
        };
        self.progress.update(|p| {
            p.phase = ProgressPhase::Import;
            p.unit_id = unit.as_ref().map(|unit| unit.id.clone());
            p.unit_rows_total = extent.map(|(total, _)| total);
            p.unit_rows_processed = extent.map(|(_, done)| done);
            p.table = None;
            p.segment_id = None;
            p.bytes_received = 0;
            p.bytes_total = None;
            p.rows_processed = 0;
            p.rows_total = None;
            p.import_write_ms = None;
            p.import_commit_ms = None;
            p.download_ms = None;
        });
        let Some(unit) = unit else {
            return Ok(false);
        };
        let echo: Vec<EchoRecord> = start
            .fenced
            .iter()
            .map(|record| EchoRecord {
                table: record.table.clone(),
                status: record.status.name().to_owned(),
                scopes: record.scopes.iter().cloned().collect(),
            })
            .collect();
        // §5.6: rows earlier attempts at this position applied.
        let applied_record = self
            .stored(applied_rows(&self.conn, &unit.id))
            .map_err(storage)?;
        // §5.6: a resumed bootstrap keeps the tables it already seeded.
        let mut seeded: BTreeSet<String> = if unit.bootstrap_state.is_none() {
            BTreeSet::new()
        } else {
            unit.seeded.iter().cloned().collect()
        };
        let applied = (|| {
            for frame in body {
                match frame {
                    Frame::SegmentInline { payload } => {
                        let segment = decode_rows_segment(&payload).map_err(|e| {
                            SectionError::Abort(e.code.as_str().to_owned(), e.detail)
                        })?;
                        self.progress.update(|p| {
                            p.phase = ProgressPhase::Import;
                            p.unit_id = Some(unit.id.clone());
                            p.table = Some(segment.table.clone());
                            p.segment_id = None;
                            p.bytes_received = payload.len() as u64;
                            p.bytes_total = Some(payload.len() as u64);
                            p.rows_processed = 0;
                            p.rows_total =
                                Some(segment.blocks.iter().map(|block| block.len() as u64).sum());
                            p.import_write_ms = None;
                            p.import_commit_ms = None;
                            p.download_ms = None;
                        });
                        let (pair, clear, effective) =
                            self.segment_pair(&unit, &echo, &seeded, &segment.table)?;
                        report.segment_rows_applied +=
                            self.apply_segment(&pair, &segment, clear, &effective, &unit.id)?;
                        seeded.insert(segment.table);
                    }
                    Frame::SegmentRef {
                        segment_id,
                        byte_length,
                        media_type,
                        table,
                        row_count,
                        as_of_commit_seq,
                        scope_digest,
                        row_cursor,
                        next_row_cursor,
                        url,
                        url_expires_at_ms,
                        ..
                    } => {
                        // §4.2: reject a descriptor whose mediaType was not
                        // advertised — never skip or guess.
                        let advertised = match media_type {
                            MediaType::Rows => {
                                meta.accept & ACCEPT_EXTERNAL_ROWS != 0
                                    || meta.accept & ACCEPT_INLINE_ROWS != 0
                            }
                            MediaType::Sqlite => meta.accept & ACCEPT_SQLITE != 0,
                        };
                        if !advertised {
                            return Err(SectionError::Abort(
                                "sync.invalid_request".to_owned(),
                                format!(
                                    "SEGMENT_REF mediaType {} was not advertised in accept (§4.2)",
                                    media_type.name()
                                ),
                            ));
                        }
                        // §5.6 applied-segment rule: a partly applied image
                        // already ran its table's first-page clear.
                        let resumed = applied_record.get(&segment_id).copied();
                        if resumed.is_some() {
                            seeded.insert(table.clone());
                        }
                        if resumed == Some(row_count) {
                            // §7.7: an earlier attempt imported this payload;
                            // its rows still count toward the unit.
                            self.progress.update(|p| {
                                p.phase = ProgressPhase::Import;
                                p.unit_id = Some(unit.id.clone());
                                p.table = Some(table.clone());
                                p.segment_id = Some(segment_id.clone());
                                p.bytes_received = 0;
                                p.bytes_total = None;
                                p.rows_processed = 0;
                                p.rows_total = u64::try_from(row_count).ok();
                                p.import_write_ms = None;
                                p.import_commit_ms = None;
                                p.download_ms = None;
                            });
                            self.progress.update(|p| {
                                p.rows_processed = u64::try_from(row_count).unwrap_or(0)
                            });
                            continue;
                        }
                        if meta
                            .deferred
                            .contains(&(unit.id.clone(), segment_id.clone()))
                        {
                            return Err(SectionError::Deferred);
                        }
                        self.progress.update(|p| {
                            p.phase = ProgressPhase::Download;
                            p.unit_id = Some(unit.id.clone());
                            p.table = Some(table.clone());
                            p.segment_id = Some(segment_id.clone());
                            p.bytes_received = 0;
                            p.bytes_total = u64::try_from(byte_length).ok();
                            p.rows_processed = 0;
                            p.rows_total = u64::try_from(row_count).ok();
                            p.import_write_ms = None;
                            p.import_commit_ms = None;
                            p.download_ms = None;
                        });
                        let observer = self.progress.clone();
                        let mut on_progress = |bytes| observer.update(|p| p.bytes_received = bytes);
                        // §7.7: from the request's start to its last body byte.
                        let requested = std::time::Instant::now();
                        let bytes = if let Some(url) = url {
                            // §5.4: a url-carrying descriptor MUST be fetched
                            // from that URL; failure invalidates the whole
                            // descriptor (no fall-through to §5.5 — re-pull
                            // recovers, §1.4 rule 5).
                            if meta.accept & ACCEPT_SIGNED_URLS == 0 {
                                return Err(SectionError::Abort(
                                    "sync.invalid_request".to_owned(),
                                    "SEGMENT_REF carries a url but accept bit 3 was not advertised (§5.4)"
                                        .to_owned(),
                                ));
                            }
                            // §5.4: MUST NOT start a fetch at/past expiry.
                            if url_expires_at_ms.is_some_and(|exp| {
                                exp <= transport
                                    .segment_fetch_started_at(&url)
                                    .unwrap_or_else(|| self.clock_now_ms())
                            }) {
                                return Err(SectionError::Abort(
                                    "sync.segment_expired".to_owned(),
                                    format!(
                                        "signed URL for segment {segment_id} expired before fetch — re-pull mints fresh descriptors (§5.4)"
                                    ),
                                ));
                            }
                            transport
                                .fetch_url(
                                    &url,
                                    u64::try_from(byte_length).unwrap_or(0),
                                    &mut on_progress,
                                )
                                .map_err(|e| self.segment_fetch_failed(e))?
                        } else {
                            // §5.5: the owning unit's scope map, each value a one-element list.
                            let requested_scopes_json =
                                canonical_scope_json(&unit_scope_lists(&unit.scopes));
                            transport
                                .download_segment(
                                    &SegmentRequest {
                                        segment_id: segment_id.clone(),
                                        table: table.clone(),
                                        requested_scopes_json,
                                        byte_length: u64::try_from(byte_length).unwrap_or(0),
                                    },
                                    &mut on_progress,
                                )
                                .map_err(|e| {
                                    // §5.5: access changed since the response;
                                    // the next round's SUB_START settles the unit.
                                    if e.code == "sync.forbidden" {
                                        SectionError::Refused
                                    } else {
                                        self.segment_fetch_failed(e)
                                    }
                                })?
                        };
                        let download_ms = u64::try_from(requested.elapsed().as_millis()).ok();
                        // §5.4: the descriptor's byteLength caps the body before
                        // §5.1 verifies the content address; the client discards
                        // the segment and re-pulls on either failure.
                        if bytes.len() as i64 > byte_length {
                            self.schedule_background_retry();
                            return Err(SectionError::Abort(
                                "sync.invalid_request".to_owned(),
                                "segment exceeds its byteLength".to_owned(),
                            ));
                        }
                        on_progress(bytes.len() as u64);
                        let digest = Sha256::digest(&bytes);
                        let expected = segment_id
                            .strip_prefix("sha256:")
                            .unwrap_or(segment_id.as_str());
                        if bytes_to_hex(&digest) != expected {
                            // §5.1: the client discards the segment and re-pulls.
                            self.schedule_background_retry();
                            return Err(SectionError::Abort(
                                "sync.invalid_request".to_owned(),
                                "segment bytes do not match the content address (§5.1)".to_owned(),
                            ));
                        }
                        self.progress.update(|p| {
                            p.phase = ProgressPhase::Import;
                            p.download_ms = download_ms;
                        });
                        if media_type == MediaType::Sqlite {
                            // §5.3: a range image keeps its position in the resume
                            // token; a descriptor row cursor is invalid.
                            if row_cursor.is_some() || next_row_cursor.is_some() {
                                return Err(SectionError::Abort(
                                    "sync.invalid_request".to_owned(),
                                    "sqlite segments are whole-table: rowCursor/nextRowCursor must be absent (§5.3)"
                                        .to_owned(),
                                ));
                            }
                            let (pair, clear, effective) =
                                self.segment_pair(&unit, &echo, &seeded, &table)?;
                            report.segment_rows_applied += self.apply_sqlite_segment(
                                &pair,
                                &bytes,
                                clear,
                                &effective,
                                &unit.id,
                                &segment_id,
                                resumed.unwrap_or(0),
                                row_count,
                                as_of_commit_seq,
                                &scope_digest,
                            )?;
                            seeded.insert(table);
                        } else {
                            let segment = decode_rows_segment(&bytes).map_err(|e| {
                                SectionError::Abort(e.code.as_str().to_owned(), e.detail)
                            })?;
                            let (pair, clear, effective) =
                                self.segment_pair(&unit, &echo, &seeded, &segment.table)?;
                            report.segment_rows_applied +=
                                self.apply_segment(&pair, &segment, clear, &effective, &unit.id)?;
                            seeded.insert(segment.table);
                            // An image records its rows with each chunk.
                            self.stored(record_applied_rows(
                                &self.conn,
                                &unit.id,
                                &segment_id,
                                row_count,
                            ))
                            .map_err(storage)?;
                        }
                    }
                    Frame::UnitExtent { .. } => {}
                    _ => {
                        return Err(SectionError::Abort(
                            "sync.invalid_request".to_owned(),
                            "unexpected frame inside a unit section".to_owned(),
                        ));
                    }
                }
            }
            Ok(())
        })();
        match applied {
            Ok(()) => {}
            // The unit keeps catching up with its cursor unpersisted.
            Err(SectionError::Refused | SectionError::Deferred) => return Ok(false),
            Err(SectionError::FailClosed) => {
                // §5.6: the failure is unit-local; the rest of the response
                // still applies and the failed unit leaves the list.
                self.begin_observation("syncular_section_failure")
                    .map_err(storage)?;
                let failed = (|| {
                    let mut batch = ChangeAccumulator::default();
                    self.record_unit_windows(&mut batch, &unit)?;
                    batch.status = true;
                    self.stored(save_unit(
                        &self.conn,
                        &UnitRecord {
                            status: UnitStatus::Failed,
                            reason_code: Some("sync.scope_revoked".to_owned()),
                            restriction: None,
                            ..unit.clone()
                        },
                    ))?;
                    self.finish_observation("syncular_section_failure", batch)
                })();
                if let Err(message) = failed {
                    self.rollback_observation("syncular_section_failure");
                    return Err(storage(message));
                }
                report.failed.push(unit.id);
                return Ok(false);
            }
            Err(error) => return Err(error),
        }
        let Some((next_cursor, bootstrap_state)) = sub_end else {
            return Ok(false);
        };
        let completes = start.bootstrap && bootstrap_state.is_none();
        let rollback = self.capture();
        let counts = (
            report.resets.len(),
            report.revoked.len(),
            report.failed.len(),
        );
        self.begin_observation("syncular_sub_end")
            .map_err(storage)?;
        let finished = self
            .finish_section(start, echo, next_cursor, bootstrap_state, seeded, report)
            .and_then(|batch| {
                self.rebuild_overlay_if_dirty()?;
                self.finish_observation("syncular_sub_end", batch)
            });
        if let Err(message) = finished {
            self.rollback_observation("syncular_sub_end");
            self.restore(rollback);
            report.resets.truncate(counts.0);
            report.revoked.truncate(counts.1);
            report.failed.truncate(counts.2);
            return Err(storage(message));
        }
        Ok(completes)
    }

    /// §5.6: the table, first-page flag and effective scopes of one segment
    /// of `unit`'s section. A first page outside the unit's restriction ends it.
    #[allow(clippy::type_complexity)]
    fn segment_pair(
        &self,
        unit: &UnitRecord,
        echo: &[EchoRecord],
        seeded: &BTreeSet<String>,
        name: &str,
    ) -> Result<(TableSchema, bool, Vec<(String, Vec<String>)>), SectionError> {
        let table = self.schema.table(name).cloned().ok_or_else(|| {
            SectionError::Abort(
                "sync.schema_mismatch".to_owned(),
                format!("segment table {name:?} is not in the client schema"),
            )
        })?;
        let effective = covers(&table, &unit.scopes)
            .then(|| pair_scopes(&unit.scopes, name, Some(echo)))
            .flatten()
            .ok_or_else(|| {
                SectionError::Abort(
                    "sync.invalid_request".to_owned(),
                    "a segment names no active pair of its unit".to_owned(),
                )
            })?;
        let first_page = !seeded.contains(name);
        // §5.6: a first page of a table outside the restriction is a whole
        // bootstrap from a server that predates RESTRICT; the restriction ends
        // before the clear runs.
        if first_page
            && unit
                .restriction
                .as_ref()
                .is_some_and(|restriction| !restriction.tables.iter().any(|t| t == name))
        {
            self.conn
                .execute(
                    "UPDATE _syncular_units SET restriction=NULL WHERE id=?1",
                    [&unit.id],
                )
                .map_err(|error| {
                    SectionError::Abort(
                        "storage.failed".to_owned(),
                        Self::sqlite_failure(&self.storage_failure, error),
                    )
                })?;
        }
        Ok((table, first_page, effective))
    }

    /// §4.4 `SUB_END` of an active, revoked or reset section, inside the
    /// caller's observation: a reset discards cursor, resume token and
    /// first-page record and keeps the echo; a revoked pair purges by its last
    /// echo (§3.3); otherwise the echo replaces the persisted one, a revoked
    /// fenced record that turns active again re-bootstraps the unit, and a
    /// bootstrap section persists its pin, resume token and seeded tables.
    fn finish_section(
        &mut self,
        start: &SectionStart,
        echo: Vec<EchoRecord>,
        next_cursor: i64,
        bootstrap_state: Option<String>,
        seeded: BTreeSet<String>,
        report: &mut SyncReport,
    ) -> Result<ChangeAccumulator, String> {
        #[cfg(feature = "bench-internals")]
        let _phase = self.benchmark_phases.start(Phase::CursorPersist);
        let mut batch = ChangeAccumulator::default();
        // §4.4: SUB_END writes only into a unit that is still registered.
        let Some(unit) = self
            .stored(get_unit(&self.conn, &start.id))?
            .filter(|unit| unit.status == UnitStatus::Active)
        else {
            return Ok(batch);
        };
        self.record_unit_windows(&mut batch, &unit)?;
        if start.status == SubStatus::Reset {
            // §4.6: staleness, never a purge; the rows stay until the
            // bootstrap replaces them.
            report.resets.push(unit.id.clone());
            self.stored(save_unit(
                &self.conn,
                &UnitRecord {
                    reason_code: Some(start.reason_code.clone()),
                    cursor: Some(-1),
                    bootstrap_state: None,
                    seeded: Vec::new(),
                    restriction: None,
                    ..unit
                },
            ))?;
            return Ok(batch);
        }
        let revoked = start.status == SubStatus::Revoked;
        let mut units = None;
        let mut failed = false;
        let mut rearmed = false;
        for table in self.schema.tables.clone() {
            if !covers(&table, &unit.scopes) {
                continue;
            }
            let last = unit
                .echo
                .as_deref()
                .and_then(|last| pair_scopes(&unit.scopes, &table.name, Some(last)));
            let next = (!revoked)
                .then(|| pair_scopes(&unit.scopes, &table.name, Some(&echo)))
                .flatten();
            // §3.3: a revoked fenced record that turns active again re-bootstraps.
            rearmed |= unit.echo.is_some() && last.is_none() && next.is_some();
            // §3.3: purge a pair the response revokes, keyed on the echo the
            // client persisted while the pair was active.
            if let (Some(last), None) = (&last, &next) {
                let units = match units {
                    Some(ref units) => units,
                    None => units.insert(self.stored(load_units(&self.conn))?),
                };
                let owners = unit_owners(units, &table, &unit.id);
                failed |= !self.purge_pair(&mut batch, &table, last, &owners)?;
            }
        }
        if revoked || failed {
            if revoked {
                report.revoked.push(unit.id.clone());
            }
            if failed {
                report.failed.push(unit.id.clone());
            }
            batch.status = true;
            self.stored(save_unit(
                &self.conn,
                &UnitRecord {
                    status: if failed {
                        UnitStatus::Failed
                    } else {
                        UnitStatus::Revoked
                    },
                    reason_code: Some(if failed {
                        "sync.scope_revoked".to_owned()
                    } else {
                        start.reason_code.clone()
                    }),
                    cursor: Some(-1),
                    bootstrap_state: None,
                    seeded: Vec::new(),
                    echo: None,
                    restriction: None,
                    ..unit
                },
            ))?;
            return Ok(batch);
        }
        // §3.3: the server accepted the unit, so a later refusal re-arms once.
        self.window_armed.remove(&unit.id);
        let completed = start.bootstrap && !rearmed && bootstrap_state.is_none();
        let (cursor, bootstrap_state, seeded) = if rearmed {
            (Some(-1), None, Vec::new())
        } else if start.bootstrap {
            let seeded = if bootstrap_state.is_none() {
                Vec::new()
            } else {
                seeded.into_iter().collect()
            };
            (Some(next_cursor), bootstrap_state, seeded)
        } else {
            (
                unit.cursor,
                unit.bootstrap_state.clone(),
                unit.seeded.clone(),
            )
        };
        self.stored(save_unit(
            &self.conn,
            &UnitRecord {
                reason_code: None,
                echo: Some(echo.clone()),
                cursor,
                bootstrap_state,
                seeded,
                // §7.4.3: the restriction ends when the unit re-bootstraps or
                // completes its bootstrap.
                restriction: unit.restriction.clone().filter(|_| !rearmed && !completed),
                ..unit.clone()
            },
        ))?;
        if !completed {
            return Ok(batch);
        }
        // §7.1: a completed bootstrap covers acknowledged intent of its pairs
        // at or below its pin. The intent or the bootstrapped row proves the
        // pair: a patch omits its scope columns, and the base row it merged
        // over may be gone (a §7.4.4 reset before the ACK).
        for table in self.schema.tables.clone() {
            let Some(effective) = covers(&table, &unit.scopes)
                .then(|| pair_scopes(&unit.scopes, &table.name, Some(&echo)))
                .flatten()
            else {
                continue;
            };
            let mut statement = self
                .conn
                .prepare("SELECT id,intent_json FROM _syncular_acked_rows WHERE tbl=?1 AND commit_seq<=?2")
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            let rows = statement
                .query_map(rusqlite::params![table.name, next_cursor], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
            let mut covered = HashSet::new();
            for row in rows {
                let (id, intent) =
                    row.map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
                let values: Map<String, Value> =
                    serde_json::from_str(&intent).map_err(|_| "sync.local_corrupt".to_owned())?;
                let base = self.stored_row(&table, &id, true)?.map(|(row, _)| {
                    table
                        .columns
                        .iter()
                        .zip(&row)
                        .map(|(column, value)| (column.name.clone(), column_value_to_json(value)))
                        .collect()
                });
                if [Some(values), base]
                    .iter()
                    .flatten()
                    .any(|values| owns_local_row(&table, &effective, &[], values))
                {
                    covered.insert(id);
                }
            }
            drop(statement);
            for id in covered {
                self.conn
                    .execute(
                        "DELETE FROM _syncular_acked_rows WHERE tbl=?1 AND id=?2 AND commit_seq<=?3",
                        rusqlite::params![table.name, id, next_cursor],
                    )
                    .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
                self.overlay_dirty.table(&table.name);
                batch.table(&table.name);
            }
        }
        Ok(batch)
    }

    /// §3.3: purge one revoked pair inside the caller's observation: delete
    /// the rows matching its last effective scopes that no owner holds, drop
    /// the retained intent and every pending commit that provably writes into
    /// them, and delete now-unauthorized blob bodies. `Ok(false)` when the
    /// table has no local scope-column mapping (fail closed: nothing deleted).
    fn purge_pair(
        &mut self,
        batch: &mut ChangeAccumulator,
        table: &TableSchema,
        last: &[(String, Vec<String>)],
        owners: &[Vec<(String, Vec<String>)>],
    ) -> Result<bool, String> {
        if local_scope_predicate(table, last, owners).is_err() {
            return Ok(false);
        }
        for commit in self.drop_failed_commits(|name, values| {
            name == table.name && owns_local_row(table, last, owners, values)
        })? {
            batch.conflicts = true;
            batch.rejections = true;
            batch.outcomes = true;
            for operation in commit.ops {
                batch.table(&operation.table);
            }
        }
        if !self.purge_scope_rows(&table.name, last, owners)? {
            return Err("storage.failed: the revoked scope purge failed".to_owned());
        }
        self.record_scope_map(batch, &table.name, last);
        if self.drop_doomed_outbox(table, last, owners)? {
            batch.status = true;
            batch.rejections = true;
            batch.outcomes = true;
        }
        // §5.9.7 B2: revocation deletes now-unauthorized blob bodies.
        self.delete_unreferenced_cached_blobs()?;
        Ok(true)
    }

    /// §4.5 client application: apply one live-section or delta `COMMIT`
    /// with only the changes that match the persisted echo of a receiving
    /// unit; every applied change then goes through the version guard.
    /// Returns whether any change of the frame applied.
    pub(super) fn apply_live_commit(
        &mut self,
        receivers: &[UnitRecord],
        tables: &[String],
        changes: Vec<ssp2::model::Change>,
        commit_seq: i64,
        source: AppliedServerCommitSource,
    ) -> Result<bool, TransportError> {
        let changes: Vec<ssp2::model::Change> = changes
            .into_iter()
            .filter(|change| {
                // An unknown table fails loud in the apply below.
                let Some(table) = tables
                    .get(change.table_index as usize)
                    .and_then(|name| self.schema.table(name))
                else {
                    return true;
                };
                receivers.iter().any(|unit| {
                    covers(table, &unit.scopes)
                        && pair_scopes(&unit.scopes, &table.name, unit.echo.as_deref()).is_some_and(
                            |scopes| {
                                scopes.iter().all(|(variable, values)| {
                                    change
                                        .scopes
                                        .iter()
                                        .find(|(key, _)| key == variable)
                                        .is_some_and(|(_, value)| values.contains(value))
                                })
                            },
                        )
                })
            })
            .collect();
        if changes.is_empty() {
            return Ok(false);
        }
        let affected_tables = changes
            .iter()
            .filter_map(|change| tables.get(change.table_index as usize))
            .cloned()
            .collect::<BTreeSet<_>>();
        let previous_batches = self.change_queue.len();
        self.apply_commit_frame(tables, &changes, commit_seq)?;
        if self.change_queue.len() > previous_batches {
            if let Some(batch) = self.change_queue.back_mut() {
                batch
                    .applied_commits
                    .extend(
                        affected_tables
                            .into_iter()
                            .map(|table| AppliedServerCommit {
                                table,
                                commit_seq,
                                source,
                            }),
                    );
            }
        }
        Ok(true)
    }

    // Both pull and realtime frames use the same durable observation boundary.
    pub(super) fn apply_commit_frame(
        &mut self,
        tables: &[String],
        changes: &[ssp2::model::Change],
        sequence: i64,
    ) -> Result<(), TransportError> {
        #[cfg(feature = "bench-internals")]
        let _phase = self.benchmark_phases.start(Phase::CommitApply);
        let rollback = self.capture();
        self.coalesce_unit(changes.len())
            .and_then(|()| self.begin_observation("syncular_commit"))
            .map_err(|message| TransportError::new("storage.failed", message))?;
        let applied = (|| {
            let mut batch = ChangeAccumulator::default();
            self.record_commit_changes(&mut batch, tables, changes);
            let storage_failed = |message| TransportError::new("storage.failed", message);
            let has_acknowledged =
                !changes.is_empty() && self.has_acknowledged_rows().map_err(storage_failed)?;
            // §7.1 chained base: a change names the version an acknowledged own
            // commit wrote; pending upserts chained on it move to that version.
            for change in changes.iter().filter(|_| has_acknowledged) {
                let Some(table) = tables.get(change.table_index as usize) else {
                    continue;
                };
                let acknowledged = self
                    .conn
                    .prepare_cached("SELECT op_json FROM _syncular_acked_rows WHERE tbl=?1 AND id=?2 AND commit_seq=?3")
                    .and_then(|mut statement| {
                        statement
                            .query_map(rusqlite::params![table, change.row_id, sequence], |row| row.get::<_, String>(0))?
                            .collect::<Result<Vec<_>, _>>()
                    })
                    .map_err(|error| TransportError::new("storage.failed", Self::sqlite_failure(&self.storage_failure, error)))?
                    .iter()
                    .map(|op| serde_json::from_str::<CommitOperation>(op).map(OutboxOp::from))
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|_| TransportError::new("storage.failed", "sync.local_corrupt: invalid acknowledged operation".to_owned()))?;
                if acknowledged.is_empty() {
                    continue;
                }
                for index in 0..self.outbox.len() {
                    if !self.outbox[index]
                        .ops
                        .iter()
                        .any(|op| acknowledged.iter().any(|earlier| chains_on(earlier, op)))
                    {
                        continue;
                    }
                    let commit = Arc::make_mut(&mut self.outbox[index]);
                    for op in &mut commit.ops {
                        if acknowledged.iter().any(|earlier| chains_on(earlier, op)) {
                            op.base_version = Some(change.row_version);
                        }
                    }
                    let ops = serde_json::to_string(
                        &commit
                            .ops
                            .iter()
                            .map(CommitOperation::from)
                            .collect::<Vec<_>>(),
                    )
                    .map_err(|_| {
                        TransportError::new(
                            "storage.failed",
                            "sync.local_corrupt: unencodable outbox".to_owned(),
                        )
                    })?;
                    let id = commit.client_commit_id.clone();
                    self.conn
                        .execute(
                            "UPDATE _syncular_outbox SET ops_json=?1 WHERE commit_id=?2",
                            rusqlite::params![ops, id],
                        )
                        .map_err(|error| {
                            TransportError::new(
                                "storage.failed",
                                Self::sqlite_failure(&self.storage_failure, error),
                            )
                        })?;
                }
            }
            {
                let storage_failed = |error| {
                    TransportError::new(
                        "storage.failed",
                        Self::sqlite_failure(&self.storage_failure, error),
                    )
                };
                let pinned: HashSet<(&str, &str)> = self
                    .outbox
                    .iter()
                    .flat_map(|commit| &commit.ops)
                    .map(|op| (op.table.as_str(), op.row_id.as_str()))
                    .collect();
                for change in changes {
                    let table = tables.get(change.table_index as usize).ok_or_else(|| {
                        TransportError::new(
                            "sync.invalid_request",
                            "change tableIndex out of range".to_owned(),
                        )
                    })?;
                    if pinned.contains(&(table.as_str(), change.row_id.as_str())) {
                        self.conn.prepare_cached("INSERT INTO _syncular_row_deliveries(tbl,id,commit_seq) VALUES (?1,?2,?3) ON CONFLICT(tbl,id) DO UPDATE SET commit_seq=MAX(commit_seq,excluded.commit_seq)")
                            .and_then(|mut statement| statement.execute(rusqlite::params![table, change.row_id, sequence]))
                            .map_err(storage_failed)?;
                    }
                    if has_acknowledged {
                        self.conn.prepare_cached("DELETE FROM _syncular_acked_rows WHERE tbl=?1 AND id=?2 AND commit_seq<=?3")
                            .and_then(|mut statement| statement.execute(rusqlite::params![table, change.row_id, sequence]))
                            .map_err(storage_failed)?;
                    }
                }
            }
            self.apply_commit_changes(tables, changes)?;
            self.rebuild_overlay_if_dirty()
                .map_err(|message| TransportError::new("storage.failed", message))?;
            self.finish_observation("syncular_commit", batch)
                .map_err(|message| TransportError::new("storage.failed", message))
        })();
        if applied.is_err() {
            self.rollback_observation("syncular_commit");
            self.restore(rollback);
        }
        applied
    }

    pub(super) fn apply_commit_changes(
        &mut self,
        tables: &[String],
        changes: &[ssp2::model::Change],
    ) -> Result<(), TransportError> {
        // A clean overlay can reconcile changed primary keys independently
        // when their tables have no secondary unique constraints. Such a
        // constraint can change whether another row's write succeeds, so a
        // table with one and any local intent takes the table rebuild.
        let changed_tables: BTreeSet<&str> = changes
            .iter()
            .filter_map(|change| tables.get(change.table_index as usize))
            .map(String::as_str)
            .collect();
        let mut mirror_visible = !self.overlay_dirty.get();
        for name in &changed_tables {
            if mirror_visible
                && self
                    .schema
                    .table(name)
                    .is_some_and(|table| table.indexes.iter().any(|index| index.unique))
            {
                let (pending, protected) = self
                    .table_intent(name)
                    .map_err(|message| TransportError::new("storage.failed", message))?;
                mirror_visible = !pending && !protected;
            }
        }
        for change in changes {
            let table_name = tables.get(change.table_index as usize).ok_or_else(|| {
                TransportError::new(
                    "sync.invalid_request",
                    "change tableIndex out of range".to_owned(),
                )
            })?;
            let table = self.schema.table(table_name).ok_or_else(|| {
                TransportError::new(
                    "sync.schema_mismatch",
                    format!("change targets unknown table {table_name:?}"),
                )
            })?;
            let landed = match change.op {
                Op::Upsert => {
                    let payload = change.row.as_ref().ok_or_else(|| {
                        TransportError::new(
                            "sync.invalid_request",
                            "upsert change without row payload".to_owned(),
                        )
                    })?;
                    // §5.11: decrypt encrypted columns on apply, or seal the row.
                    let (row, sealed) = {
                        #[cfg(feature = "bench-internals")]
                        let _phase = self.benchmark_phases.start(Phase::RowDecode);
                        // §5.11: a decrypt failure keeps its own identity.
                        decode_row_bytes(table, payload, &self.encryption)?
                    };
                    let table_name = table.name.clone();
                    // §4.5 version guard: only a newer upsert lands.
                    let landed = self
                        .write_base_row(&table_name, &row, change.row_version, sealed.as_ref())
                        .map_err(|m| TransportError::new("sync.invalid_request", m))?;
                    if mirror_visible && landed {
                        self.write_row(
                            &visible_table(&table_name),
                            &table_name,
                            &row,
                            change.row_version,
                            sealed.as_ref(),
                        )
                        .map_err(|m| TransportError::new("sync.invalid_request", m))?;
                    }
                    landed
                }
                // §4.5 version guard: a delete at or below the local version
                // is skipped, a delete of an absent row is a no-op.
                Op::Delete => self
                    .delete_base_row(table_name, &change.row_id, change.row_version)
                    .map_err(|m| TransportError::new("sync.invalid_request", m))?,
            };
            // The change dropped the row's acknowledged intent either way
            // (§7.1), so the overlay of a skipped change rebuilds from the
            // unchanged base.
            self.overlay_dirty.table(table_name);
            if mirror_visible && !(landed && change.op == Op::Upsert) {
                let predicate = row_id_predicate(table);
                let visible = visible_table(table_name);
                let mut statements = vec![format!("DELETE FROM {visible} WHERE {predicate}")];
                if !landed {
                    statements.push(format!(
                        "INSERT INTO {visible} SELECT * FROM {} WHERE {predicate}",
                        base_table(table_name)
                    ));
                }
                for statement in &statements {
                    self.conn
                        .prepare_cached(statement)
                        .and_then(|mut statement| {
                            statement.execute(rusqlite::params![change.row_id])
                        })
                        .map_err(|error| {
                            TransportError::new("sync.invalid_request", error.to_string())
                        })?;
                }
            }
        }
        if mirror_visible {
            let changed_rows: HashSet<(&str, &str)> = changes
                .iter()
                .map(|change| {
                    (
                        tables[change.table_index as usize].as_str(),
                        change.row_id.as_str(),
                    )
                })
                .collect();
            self.replay_overlay(&changed_tables, Some(&changed_rows))
                .map_err(|message| TransportError::new("storage.failed", message))?;
            self.overlay_dirty.set(false);
        }
        Ok(())
    }
}
