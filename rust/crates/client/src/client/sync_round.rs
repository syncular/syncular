use super::encryption::SECURITY_PREFLIGHT_REQUIRED_CODE;
use super::observation::ChangeAccumulator;
use super::outbox::chains_on;
use super::pull::{SectionError, SectionStart};
use super::storage::{
    replica_cursor, ECHO_DIGEST_KEY, LEASE_STATE_KEY, OUTBOX_ID_KEY, REGISTERED_DIGEST_KEY,
};
use super::windows::{applied_rows, load_units, scope_pairs, unit_scope_lists};
use super::{SyncClient, LOG_EPOCH_KEY};
use crate::api::{
    AppliedServerCommitSource, DiagnosticLastRound, DiagnosticRoundCounters, LeaseState,
    RealtimePolicy, RealtimeState, RejectionDetails, SchemaFloor, SyncIntent, SyncOutcome,
    SyncReport, UnitRecord, UnitStatus, REALTIME_UNAVAILABLE_CODE,
};
#[cfg(feature = "bench-internals")]
use crate::bench::Phase;
use crate::transport::{Transport, TransportError};
use crate::values::{bytes_to_hex, encode_sparse_row_json};
use crate::{ProgressObserver, ProgressState};
use serde_json::{Map, Value};
use ssp2::decode::WIRE_VERSION;
use ssp2::encode_message;
use ssp2::model::{Frame, LiveStatus, Message, MsgKind, Op, PushStatus};
use ssp2::primitives::RawJson;
use ssp2::registration::canonical_scope_json;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

/// §4.2 default: rows and SQLite images, both applied in committed chunks.
/// Bit 3 (signed URLs, §5.4) is
/// added per transport capability at request-build time.
const DEFAULT_ACCEPT: u8 = 0b0111;
pub(super) const ACCEPT_INLINE_ROWS: u8 = 1 << 0;
pub(super) const ACCEPT_EXTERNAL_ROWS: u8 = 1 << 1;
pub(super) const ACCEPT_SQLITE: u8 = 1 << 2;
pub(super) const ACCEPT_SIGNED_URLS: u8 = 1 << 3;

/// §10.1 `recommendedAction` carried by a server HTTP error body.
fn recommended_action_of(details: &Option<Value>) -> Option<String> {
    details
        .as_ref()?
        .get("recommendedAction")?
        .as_str()
        .map(str::to_owned)
}

#[derive(Debug)]
pub(crate) struct RequestMeta {
    pub(super) pushed_ids: Vec<String>,
    /// Hex of the registration digest this pull carried; the server stores
    /// that list once the round completes (§4.1).
    registration_digest: String,
    pub(crate) accept: u8,
    /// §6.1 splitBatch: outbox commits held back from THIS request because
    /// the running operation count reached the push cap — the next round
    /// pushes them (`sync_needed` stays set while any remain).
    pub(super) deferred_commits: usize,
    /// §5.6 applied-segment record per unit: segment id → rows applied at
    /// the unit's current cursor and token.
    pub(crate) applied: BTreeMap<String, BTreeMap<String, i64>>,
    /// §5.3 client memory: (unit, segment id) of the first image whose body
    /// the round did not fetch because the batch already holds two images.
    /// That unit's section stops there without persisting `SUB_END`.
    pub(crate) deferred: BTreeSet<(String, String)>,
}

/// §6.1: the server caps total operations per request (reference default
/// 500) and rejects the whole batch with `sync.too_many_operations`; the
/// client "splits and retries". Splitting happens at build time: commits are
/// included IN ORDER until the operation budget is spent, the rest wait for
/// the next round.
const PUSH_OPS_PER_REQUEST: usize = 500;

impl SyncClient {
    pub fn drain_sync_intents(&mut self) -> Vec<SyncIntent> {
        let intents = self.sync_intent_queue.drain(..).collect();
        if !self.transport_closed() {
            intents
        } else {
            vec![SyncIntent::None]
        }
    }

    pub(super) fn schedule_background_retry(&mut self) -> u64 {
        let delay_ms = self.retry_delay_ms;
        self.sync_intent_queue
            .push_back(SyncIntent::Background { delay_ms });
        self.retry_delay_ms = (self.retry_delay_ms * 2).min(30_000);
        self.round_retry_delay_ms = Some(delay_ms);
        delay_ms
    }

    pub(super) fn reset_background_retry(&mut self) {
        self.retry_delay_ms = 250;
    }

    fn retryable_transport_code(code: &str) -> bool {
        code == "transport.failed"
            || code == "transport.timeout"
            || code == "transport.unavailable"
            || code == "sync.transport_failed"
    }

    /// §1.8: the transport reported a refused or unreachable endpoint. The
    /// native transport says `connect` (DNS failure, connection refused,
    /// reset, or aborted); a browser fetch transport says `network`. Repeating
    /// the request on a backoff repairs neither, so no retry is scheduled.
    fn unreachable_transport(details: &Option<serde_json::Value>) -> bool {
        matches!(
            details
                .as_ref()
                .and_then(|details| details.get("causeKind"))
                .and_then(serde_json::Value::as_str),
            Some("connect" | "network")
        )
    }

    /// A failed round worth a background retry: a transport failure, or a
    /// §10.2 code the catalog marks retryable (clients may hardcode the
    /// catalog metadata, §10.1). Matches the TypeScript core, which retries
    /// on the server's `retryable` flag.
    fn retryable_failure_code(code: &str) -> bool {
        Self::retryable_transport_code(code)
            || matches!(
                code,
                "sync.auth_required"
                    | "sync.auth_lease_required"
                    | "sync.auth_lease_revoked"
                    | "sync.internal_error"
                    | "sync.idempotency_cache_miss"
                    | "sync.schema_not_ready"
                    | "sync.segment_build_timeout"
                    | "sync.segment_store_unavailable"
                    | "sync.segment_expired"
                    | "sync.rate_limited"
                    | "sync.websocket_connection_limit"
                    | "sync.idle_timeout"
            )
    }

    pub(super) fn set_sync_needed(&mut self, value: bool, interactive: bool) {
        if self.sync_needed != value {
            if self.begin_observation("syncular_status").is_ok() {
                self.sync_needed = value;
                let batch = ChangeAccumulator {
                    status: true,
                    ..ChangeAccumulator::default()
                };
                if self.finish_observation("syncular_status", batch).is_err() {
                    self.rollback_observation("syncular_status");
                }
            } else {
                self.sync_needed = value;
            }
        }
        if value && interactive {
            self.sync_intent_queue.push_back(SyncIntent::Interactive);
        }
    }

    /// §7.3.5: the client's opaque auth-lease state, if any.
    pub fn lease_state(&self) -> Option<&LeaseState> {
        self.lease_state.as_ref()
    }

    /// §7.3.5: record a request-level lease error (stop-and-surface). Only
    /// the two lease codes set it; other errors leave leaseState untouched.
    fn record_lease_error(&mut self, code: &str) -> Result<(), String> {
        if code != "sync.auth_lease_required" && code != "sync.auth_lease_revoked" {
            return Ok(());
        }
        let mut next = self.lease_state.clone().unwrap_or_default();
        next.error_code = Some(code.to_owned());
        self.set_lease_state(Some(next))
    }

    fn set_lease_state(&mut self, next: Option<LeaseState>) -> Result<(), String> {
        if self.lease_state == next {
            return Ok(());
        }
        self.begin_observation("syncular_lease")?;
        let rollback = self.capture();
        self.lease_state = next;
        let persisted = match &self.lease_state {
            Some(lease) => serde_json::to_string(lease)
                .map_err(|error| error.to_string())
                .and_then(|json| self.set_meta(LEASE_STATE_KEY, &json)),
            None => self.delete_meta(LEASE_STATE_KEY),
        };
        let batch = ChangeAccumulator {
            status: true,
            ..ChangeAccumulator::default()
        };
        if let Err(error) =
            persisted.and_then(|()| self.finish_observation("syncular_lease", batch))
        {
            self.rollback_observation("syncular_lease");
            self.restore(rollback);
            return Err(error);
        }
        Ok(())
    }

    pub fn sync_needed(&self) -> bool {
        self.sync_needed
    }

    // -- request building ---------------------------------------------------------

    pub(super) fn build_request(
        &self,
        url_capable: bool,
    ) -> Result<(Message, RequestMeta), Box<SyncOutcome>> {
        #[cfg(feature = "bench-internals")]
        let _phase = self.benchmark_phases.start(Phase::RequestPrepare);
        let log_epoch = self.get_meta(LOG_EPOCH_KEY).map_err(|message| {
            Box::new(SyncOutcome::Failed {
                error_code: "storage.failed".into(),
                message,
                details: None,
                recommended_action: None,
            })
        })?;
        let max_commits = self.limits.max_push_commits_per_request;
        let max_ops = self
            .limits
            .max_push_operations_per_request
            .unwrap_or(PUSH_OPS_PER_REQUEST);
        let byte_cap = self.limits.max_push_request_bytes;
        // §4.2/§5.4: bit 3 is advertised iff the transport can fetch a
        // bare URL — capability negotiation, decided per transport.
        let accept = self.limits.accept.unwrap_or(if url_capable {
            DEFAULT_ACCEPT | ACCEPT_SIGNED_URLS
        } else {
            DEFAULT_ACCEPT
        });
        let storage_failed = |message: String| {
            Box::new(SyncOutcome::Failed {
                error_code: "storage.failed".into(),
                message,
                details: None,
                recommended_action: None,
            })
        };
        let header = Frame::ReqHeader {
            client_id: self.client_id.clone(),
            schema_version: self.schema.version,
            log_epoch: log_epoch.clone(),
            outbox_id: self.get_meta(OUTBOX_ID_KEY).map_err(storage_failed)?,
        };
        // §1.5: the lead frames are REQ_HEADER plus the optional ROUND_FAILURE,
        // which stays ahead of every push, pull, unit and progress frame; the
        // byte-capacity probes below measure this exact sequence.
        let mut lead = vec![header];
        lead.extend(
            self.round_failure
                .iter()
                .map(|code| Frame::RoundFailure { code: code.clone() }),
        );
        // §2.1: a replica without an epoch holds nothing bound to one.
        if log_epoch.is_none() {
            lead.push(Frame::AdoptEpoch);
        }
        let registered: Vec<UnitRecord> = self
            .stored(load_units(&self.conn))
            .map_err(storage_failed)?
            .into_iter()
            .filter(|unit| unit.status == UnitStatus::Active)
            .collect();
        let registration_digest = ssp2::registration::registration_digest(
            registered
                .iter()
                .map(|unit| scope_pairs(&unit.scopes))
                .collect::<Vec<_>>()
                .iter()
                .map(Vec::as_slice),
        );
        let echo_digest = self
            .get_meta(ECHO_DIGEST_KEY)
            .map_err(storage_failed)?
            .filter(|hex| !hex.is_empty())
            .map(|hex| {
                crate::values::hex_to_bytes(&hex)
                    .ok()
                    .and_then(|bytes| <[u8; 32]>::try_from(bytes).ok())
                    .ok_or_else(|| {
                        "sync.local_corrupt: persisted echo digest is invalid".to_owned()
                    })
            })
            .transpose()
            .map_err(storage_failed)?;
        let pull = Frame::PullHeader {
            limit_commits: self.limits.limit_commits.unwrap_or(0),
            limit_snapshot_rows: self.limits.limit_snapshot_rows.unwrap_or(0),
            max_snapshot_pages: self.limits.max_snapshot_pages.unwrap_or(0),
            accept,
            cursor: self
                .stored(replica_cursor(&self.conn))
                .map_err(storage_failed)?,
            registration_digest,
            echo_digest,
        };
        let registration_digest = bytes_to_hex(&registration_digest);
        // §4.1: the list travels when it changed since the server stored it,
        // after `unregistered` and after a reset (both clear the stored digest).
        let travels = self
            .get_meta(REGISTERED_DIGEST_KEY)
            .map_err(storage_failed)?
            .as_deref()
            != Some(registration_digest.as_str());
        let mut sub_frames: Vec<Frame> = Vec::new();
        if travels {
            sub_frames.extend(registered.iter().map(|unit| Frame::Unit {
                scopes: scope_pairs(&unit.scopes),
            }));
        }
        // §4.3: one PROGRESS per catching-up unit, in registration order, each
        // followed by its RESTRICT while the unit holds a restriction.
        for unit in &registered {
            let Some(cursor) = unit.cursor else {
                continue;
            };
            sub_frames.push(Frame::Progress {
                id: unit.id.clone(),
                cursor,
                bootstrap_state: unit.bootstrap_state.clone().map(RawJson),
            });
            sub_frames.extend(
                unit.restriction
                    .as_ref()
                    .map(|restriction| Frame::Restrict {
                        cursor: restriction.cursor,
                        tables: restriction.tables.clone(),
                    }),
            );
        }
        // The fixed frames (order-independent size) and the header+pull probe
        // both encode canonically, so the byte budget is the exact wire size.
        let fixed_bytes = match byte_cap {
            Some(_) => {
                let mut frames = lead.clone();
                frames.push(pull.clone());
                frames.extend(sub_frames.iter().cloned());
                encode_message(&Message {
                    wire_version: WIRE_VERSION,
                    msg_kind: MsgKind::Request,
                    frames,
                })
                .len()
            }
            None => 0,
        };
        if let Some(cap) = byte_cap {
            if fixed_bytes > cap {
                return Err(Self::push_capacity_outcome("bytes", cap, fixed_bytes, None));
            }
        }
        let base_bytes = match byte_cap {
            Some(_) => {
                let mut frames = lead.clone();
                frames.push(pull.clone());
                encode_message(&Message {
                    wire_version: WIRE_VERSION,
                    msg_kind: MsgKind::Request,
                    frames,
                })
                .len()
            }
            None => 0,
        };
        // §8.8: a `pull` round carries no commit and defers none; a `through`
        // round pushes and defers only its prefix.
        let pushable = self.pushable_commits();
        let total_outbox = if log_epoch.is_some() { pushable } else { 0 };
        let mut push_frames: Vec<Frame> = Vec::new();
        let mut pushed_ids = Vec::new();
        let mut ops_in_request = 0usize;
        let mut bytes_in_request = 0usize;
        // §2.1: an epoch-less request withholds the whole outbox until the
        // next, epoch-bound request.
        let mut deferred_commits = pushable - total_outbox;
        // §7.2.2: a pending replacement is held; the push stops before it
        // without deferring work.
        let held: HashSet<String> = self
            .prepare_replacements()
            .map_err(storage_failed)?
            .into_iter()
            .filter_map(|decision| decision.replacement)
            .collect();
        #[cfg(feature = "bench-internals")]
        let outbox_phase = self.benchmark_phases.start(Phase::OutboxEncode);
        for (index, commit) in self.outbox.iter().take(total_outbox).enumerate() {
            if held.contains(&commit.client_commit_id) {
                break;
            }
            // §6.1/§7.1: the commit-count and operation caps are hard. A
            // first commit over the operation cap is a typed capacity error
            // and stays queued; a later one defers with the complete suffix.
            if max_commits.is_some_and(|cap| push_frames.len() >= cap) {
                deferred_commits = total_outbox - index;
                break;
            }
            if ops_in_request + commit.ops.len() > max_ops {
                if push_frames.is_empty() {
                    return Err(Self::push_capacity_outcome(
                        "operations",
                        max_ops,
                        commit.ops.len(),
                        Some(commit.client_commit_id.as_str()),
                    ));
                }
                deferred_commits = total_outbox - index;
                break;
            }
            // §7.1 chained base: the commit waits for the change of the commit
            // it chains on, which supplies its rebased version.
            if self.outbox[..index]
                .iter()
                .flat_map(|earlier| &earlier.ops)
                .any(|earlier| commit.ops.iter().any(|op| chains_on(earlier, op)))
            {
                deferred_commits = total_outbox - index;
                break;
            }
            let operations = commit
                .ops
                .iter()
                .map(|op| {
                    let payload = match self
                        .schema
                        .table(&op.table)
                        .and_then(|table| Some((table, op.presented_values(table)?)))
                    {
                        Some((table, values)) => {
                            // §0: outbox entries encode at send time with the
                            // current codec (validated at mutate()). §6.1: the
                            // values map's keys are the sparse presence set; an
                            // insert-intent operation presents every column (§7.1).
                            // §5.11: encrypted columns are encrypted here, with
                            // an absent key-id selector read from the stored row.
                            // `sync_inner` runs `drop_unencodable_outbox` first,
                            // so an encrypt failure cannot reach this encode; the
                            // author seam validated every other failure.
                            let fallback =
                                self.stored_key_fallback(table, &op.row_id)
                                    .map_err(|message| {
                                        Box::new(SyncOutcome::Failed {
                                            error_code: "storage.failed".into(),
                                            message,
                                            details: None,
                                            recommended_action: None,
                                        })
                                    })?;
                            encode_sparse_row_json(
                                table,
                                &op.row_id,
                                &values,
                                &self.encryption,
                                fallback.as_ref(),
                            )
                            .ok()
                        }
                        None => None,
                    };
                    Ok(ssp2::model::Operation {
                        table: op.table.clone(),
                        row_id: op.row_id.clone(),
                        op: if op.upsert { Op::Upsert } else { Op::Delete },
                        base_version: op.base_version,
                        payload,
                    })
                })
                .collect::<Result<Vec<_>, Box<SyncOutcome>>>()?;
            // §6.3.2, §7.1: the commit's outbox sequence.
            let client_seq = self
                .conn
                .prepare_cached("SELECT seq FROM _syncular_outbox WHERE commit_id = ?1")
                .and_then(|mut statement| {
                    statement.query_row([&commit.client_commit_id], |row| row.get(0))
                })
                .map_err(|error| {
                    storage_failed(Self::sqlite_failure(&self.storage_failure, error))
                })?;
            let frame = Frame::PushCommit {
                client_commit_id: commit.client_commit_id.clone(),
                client_seq,
                operations,
            };
            let frame_bytes = match byte_cap {
                Some(_) => {
                    let mut frames = lead.clone();
                    frames.push(frame.clone());
                    frames.push(pull.clone());
                    encode_message(&Message {
                        wire_version: WIRE_VERSION,
                        msg_kind: MsgKind::Request,
                        frames,
                    })
                    .len()
                        - base_bytes
                }
                None => 0,
            };
            // The head is always encoded so the caller can report the full
            // projected request size; a later commit defers once it no longer
            // fits.
            if let Some(cap) = byte_cap {
                if !push_frames.is_empty() && fixed_bytes + bytes_in_request + frame_bytes > cap {
                    deferred_commits = total_outbox - index;
                    break;
                }
            }
            push_frames.push(frame);
            pushed_ids.push(commit.client_commit_id.clone());
            ops_in_request += commit.ops.len();
            bytes_in_request += frame_bytes;
        }
        #[cfg(feature = "bench-internals")]
        drop(outbox_phase);
        if let Some(cap) = byte_cap {
            if fixed_bytes + bytes_in_request > cap {
                // The head alone does not fit this budget; the commit stays
                // queued and no transport round is attempted.
                let blocked = if push_frames.is_empty() {
                    None
                } else {
                    self.outbox.first().map(|c| c.client_commit_id.as_str())
                };
                return Err(Self::push_capacity_outcome(
                    "bytes",
                    cap,
                    fixed_bytes + bytes_in_request,
                    blocked,
                ));
            }
        }
        let mut frames = lead;
        frames.extend(push_frames);
        frames.push(pull);
        frames.extend(sub_frames);
        let message = Message {
            wire_version: WIRE_VERSION,
            msg_kind: MsgKind::Request,
            frames,
        };
        Ok((
            message,
            RequestMeta {
                pushed_ids,
                registration_digest,
                accept,
                deferred_commits,
                applied: BTreeMap::new(),
                deferred: BTreeSet::new(),
            },
        ))
    }

    /// §7.1: a configured push capacity limit cannot carry this request.
    fn push_capacity_outcome(
        kind: &str,
        limit: usize,
        size: usize,
        client_commit_id: Option<&str>,
    ) -> Box<SyncOutcome> {
        let mut details = Map::new();
        details.insert("kind".to_owned(), Value::from(kind));
        details.insert("limit".to_owned(), Value::from(limit as u64));
        details.insert("size".to_owned(), Value::from(size as u64));
        if let Some(id) = client_commit_id {
            details.insert("clientCommitId".to_owned(), Value::from(id));
        }
        Box::new(SyncOutcome::Failed {
            error_code: "client.push_request_too_large".into(),
            message: "the push request exceeds a configured capacity limit".into(),
            details: Some(Value::Object(details)),
            recommended_action: None,
        })
    }

    // -- sync -------------------------------------------------------------------

    /// Cloneable observation handle; no client lock is needed to read it.
    pub fn progress(&self) -> ProgressObserver {
        self.progress.clone()
    }

    pub fn sync(&mut self, transport: &mut dyn Transport) -> SyncOutcome {
        self.sync_bounded(transport, None)
    }

    /// One round; `idle_bound` is the idle drive's round bound (§7.8).
    fn sync_bounded(
        &mut self,
        transport: &mut dyn Transport,
        idle_bound: Option<(u64, u32)>,
    ) -> SyncOutcome {
        let mut prepared = match self.prepare_sync_round(transport.supports_url_fetch()) {
            Ok(prepared) => prepared,
            Err(outcome) => return *outcome,
        };
        prepared.idle_bound = idle_bound;
        // The round's network deadline rides `PreparedSyncRound` and is scoped
        // to each exchange, so uploads, continuations, the main request, and
        // every segment fetch share one monotonic anchor without leaving
        // deadline state on a reused transport.
        let mut next = prepared;
        loop {
            match self.apply_sync_round(next.exchange(transport)) {
                crate::AppliedSyncRound::Continue(prepared) => next = prepared,
                crate::AppliedSyncRound::Complete {
                    outcome, controls, ..
                } => {
                    if !self.transport_closed() {
                        for text in controls {
                            let _ = transport.realtime_send(&text);
                        }
                    } else {
                        self.disconnect_realtime(transport);
                    }
                    return outcome;
                }
            }
        }
    }

    pub(super) fn finish_sync_round(
        &mut self,
        started_at_ms: i64,
        attempt: u64,
        mut outcome: SyncOutcome,
    ) -> SyncOutcome {
        if let SyncOutcome::Failed {
            error_code,
            message,
            details,
            ..
        } = &mut outcome
        {
            if let Some((failure, code)) = self
                .storage_failure
                .borrow()
                .as_ref()
                .and_then(|failure| failure.code.map(|code| (failure, code)))
            {
                *error_code = code.to_owned();
                *message = match code {
                    "client.storage_busy" => "local SQLite storage is busy",
                    "client.storage_full" => "local SQLite storage is full",
                    "client.storage_io" => "local SQLite storage I/O failed",
                    "client.storage_corrupt" => "local SQLite storage is corrupt",
                    _ => unreachable!("unrecognized classified storage failure"),
                }
                .to_owned();
                *details = failure.details();
            }
        }
        let details = match &outcome {
            SyncOutcome::Failed { details, .. } => details.as_ref(),
            _ => None,
        };
        let cause_kind = details
            .and_then(|details| details.get("causeKind"))
            .and_then(Value::as_str)
            .and_then(|cause| match cause {
                "network" => Some(crate::TransportCauseKind::Network),
                "connect" => Some(crate::TransportCauseKind::Connect),
                "tls" => Some(crate::TransportCauseKind::Tls),
                "io" => Some(crate::TransportCauseKind::Io),
                "request" => Some(crate::TransportCauseKind::Request),
                "protocol" => Some(crate::TransportCauseKind::Protocol),
                "timeout" => Some(crate::TransportCauseKind::Timeout),
                "round_deadline" => Some(crate::TransportCauseKind::RoundDeadline),
                "aborted" => Some(crate::TransportCauseKind::Aborted),
                "body" => Some(crate::TransportCauseKind::Body),
                "status" => Some(crate::TransportCauseKind::Status),
                "redirect" => Some(crate::TransportCauseKind::Redirect),
                "header_source" => Some(crate::TransportCauseKind::HeaderSource),
                "unknown" => Some(crate::TransportCauseKind::Unknown),
                _ => None,
            });
        let cause = if cause_kind == Some(crate::TransportCauseKind::HeaderSource)
            && matches!(&outcome, SyncOutcome::Failed { error_code, .. } if error_code == "sync.auth_required")
        {
            details
                .and_then(|details| details.get("cause"))
                .and_then(Value::as_str)
                .filter(|cause| crate::native_transport::valid_header_cause(cause))
                .map(str::to_owned)
        } else {
            None
        };
        let http_status = if matches!(
            cause_kind,
            Some(
                crate::TransportCauseKind::Status
                    | crate::TransportCauseKind::Body
                    | crate::TransportCauseKind::Redirect
            )
        ) {
            details
                .and_then(|details| details.get("httpStatus"))
                .and_then(Value::as_f64)
                .filter(|status| status.fract() == 0.0 && (100.0..=599.0).contains(status))
                .map(|status| status as u16)
        } else {
            None
        };
        let retry_delay_ms = self.round_retry_delay_ms;
        self.progress.update(|p| match &outcome {
            SyncOutcome::Ok(report) | SyncOutcome::BudgetExhausted(report)
                if report.failed.is_empty() =>
            {
                p.state = ProgressState::Complete
            }
            SyncOutcome::Ok(_) | SyncOutcome::BudgetExhausted(_) => {
                p.state = ProgressState::Failed;
                p.error_code = Some("sync.scope_revoked".into());
            }
            SyncOutcome::Failed { error_code, .. } => {
                p.state = ProgressState::Failed;
                p.error_code = Some(Self::diagnostic_code(error_code));
                p.cause_kind = cause_kind;
                p.cause.clone_from(&cause);
                p.http_status = http_status;
                p.retry_delay_ms = retry_delay_ms;
            }
            SyncOutcome::RealtimeUnavailable { .. } => {
                p.state = ProgressState::Failed;
                p.error_code = Some(REALTIME_UNAVAILABLE_CODE.to_owned());
                p.retry_delay_ms = retry_delay_ms;
            }
        });
        let completed_at_ms = self.clock_now_ms();
        self.last_round = Some(match &outcome {
            SyncOutcome::Ok(report) | SyncOutcome::BudgetExhausted(report) => DiagnosticLastRound {
                epoch: self.epoch.clone(),
                attempt,
                status: "succeeded".to_owned(),
                started_at_ms,
                completed_at_ms,
                duration_ms: completed_at_ms.saturating_sub(started_at_ms).max(0),
                counters: Some(DiagnosticRoundCounters {
                    pushed: report.pushed,
                    applied: report.applied.len(),
                    rejected: report.rejected.len(),
                    retryable: report.retryable.len(),
                    conflicts: report.conflicts,
                    commits_applied: report.commits_applied,
                    segment_rows_applied: report.segment_rows_applied,
                    bootstrapping: report.bootstrapping.len(),
                    resets: report.resets.len(),
                    revoked: report.revoked.len(),
                    failed: report.failed.len(),
                    deferred_commits: report.deferred_commits,
                }),
                error_code: None,
                cause_kind: None,
                cause: None,
                http_status: None,
            },
            SyncOutcome::Failed { error_code, .. } => DiagnosticLastRound {
                epoch: self.epoch.clone(),
                attempt,
                status: "failed".to_owned(),
                started_at_ms,
                completed_at_ms,
                duration_ms: completed_at_ms.saturating_sub(started_at_ms).max(0),
                counters: None,
                error_code: Some(Self::diagnostic_code(error_code)),
                cause_kind,
                cause,
                http_status,
            },
            SyncOutcome::RealtimeUnavailable { .. } => DiagnosticLastRound {
                epoch: self.epoch.clone(),
                attempt,
                status: "failed".to_owned(),
                started_at_ms,
                completed_at_ms,
                duration_ms: completed_at_ms.saturating_sub(started_at_ms).max(0),
                counters: None,
                error_code: Some(REALTIME_UNAVAILABLE_CODE.to_owned()),
                cause_kind: None,
                cause: None,
                http_status: None,
            },
        });
        outcome
    }

    /// Capture one request on the client owner. Mutations made after this
    /// call remain in the outbox for a later round; no network I/O occurs here.
    pub fn prepare_sync_round(
        &mut self,
        url_capable: bool,
    ) -> Result<crate::PreparedSyncRound, Box<SyncOutcome>> {
        if self.transport_closed() {
            return Err(Box::new(SyncOutcome::Failed {
                error_code: "sync.offline".into(),
                message: "transport gate is closed".into(),
                details: None,
                recommended_action: None,
            }));
        }
        if self.active_round.is_some() || self.fence_round.is_some() {
            return Err(Box::new(SyncOutcome::Failed {
                error_code: "client.round_in_progress".into(),
                message: "a sync round is already in flight".into(),
                details: None,
                recommended_action: None,
            }));
        }
        self.storage_failure.borrow_mut().take();
        let attempt = self.progress.start(&self.epoch);
        self.round_retry_delay_ms = None;
        let started_at_ms = self.clock_now_ms();
        let prepared = (|| {
            if self.stopped {
                return Err(Box::new(SyncOutcome::Ok(SyncReport {
                    schema_floor: self.schema_floor.clone(),
                    ..SyncReport::default()
                })));
            }
            if self.security_preflight {
                return Err(Box::new(SyncOutcome::Failed {
                    error_code: SECURITY_PREFLIGHT_REQUIRED_CODE.into(),
                    message: "security preflight must complete before syncing".into(),
                    details: None,
                    recommended_action: None,
                }));
            }
            self.set_sync_needed(false, false);
            self.drain_pending_evictions()
                .and_then(|_| self.drop_incompatible_outbox())
                .and_then(|_| self.drop_unencodable_outbox(true, None))
                .map_err(|message| {
                    Box::new(SyncOutcome::Failed {
                        error_code: "storage.failed".into(),
                        message,
                        details: None,
                        recommended_action: None,
                    })
                })?;
            // §5.11: reveal rows sealed under a key the keyring gained since.
            self.reveal_sealed_rows().map_err(|error| {
                Box::new(SyncOutcome::Failed {
                    error_code: error.code,
                    message: error.message,
                    details: error.details,
                    recommended_action: None,
                })
            })?;
            let has_log_epoch = self.get_meta(LOG_EPOCH_KEY).map_err(|message| {
                Box::new(SyncOutcome::Failed {
                    error_code: "storage.failed".into(),
                    message,
                    details: None,
                    recommended_action: None,
                })
            })?;
            let mut uploads = if has_log_epoch.is_some()
                && matches!(
                    self.transport_gate,
                    crate::TransportGate::Open | crate::TransportGate::Through(_)
                )
                && self.schema_has_blobs()
            {
                self.pending_blob_uploads().map_err(|e| {
                    Box::new(SyncOutcome::Failed {
                        error_code: e.code,
                        message: e.message,
                        details: e.details,
                        recommended_action: None,
                    })
                })?
            } else {
                Vec::new()
            };
            // §8.8: a `through` round uploads only the blobs its prefix references.
            if matches!(self.transport_gate, crate::TransportGate::Through(_)) {
                let prefix = Value::Array(
                    self.outbox
                        .iter()
                        .take(self.pushable_commits())
                        .map(|commit| Value::String(commit.client_commit_id.clone()))
                        .collect(),
                );
                let referenced = self
                    .conn
                    .prepare(
                        "SELECT blob_id FROM _syncular_blob_commit_refs
                          WHERE commit_id IN (SELECT value FROM json_each(?1))",
                    )
                    .and_then(|mut statement| {
                        statement
                            .query_map([prefix.to_string()], |row| row.get::<_, String>(0))?
                            .collect::<Result<HashSet<_>, _>>()
                    })
                    .map_err(|error| {
                        Box::new(SyncOutcome::Failed {
                            error_code: "storage.failed".into(),
                            message: Self::sqlite_failure(&self.storage_failure, error),
                            details: None,
                            recommended_action: None,
                        })
                    })?;
                uploads.retain(|upload| referenced.contains(&upload.id));
            }
            if self.realtime_state != RealtimeState::Connected
                && self.realtime_policy == RealtimePolicy::Required
            {
                let retry_delay_ms = self.schedule_background_retry();
                self.realtime_retry_delay_ms = Some(retry_delay_ms);
                return Err(Box::new(SyncOutcome::RealtimeUnavailable {
                    state: self.realtime_state,
                    reason_code: self.realtime_reason_code.clone(),
                    retry_delay_ms,
                }));
            }
            let (message, mut meta) = self.build_request(url_capable)?;
            let units = self.stored(load_units(&self.conn)).map_err(|message| {
                Box::new(SyncOutcome::Failed {
                    error_code: "storage.failed".into(),
                    message,
                    details: None,
                    recommended_action: None,
                })
            })?;
            for unit in &units {
                let applied =
                    self.stored(applied_rows(&self.conn, &unit.id))
                        .map_err(|message| {
                            Box::new(SyncOutcome::Failed {
                                error_code: "storage.failed".into(),
                                message,
                                details: None,
                                recommended_action: None,
                            })
                        })?;
                if !applied.is_empty() {
                    meta.applied.insert(unit.id.clone(), applied);
                }
            }
            // §7.1: the send-attempt marker of every commit the request
            // carries commits before the round leaves the owner.
            let pushed: Vec<String> = message
                .frames
                .iter()
                .filter_map(|frame| match frame {
                    Frame::PushCommit { client_seq, .. } => Some(client_seq.to_string()),
                    _ => None,
                })
                .collect();
            if !pushed.is_empty() {
                self.conn
                    .execute(
                        &format!(
                            "UPDATE _syncular_outbox SET attempted = 1 WHERE seq IN ({})",
                            pushed.join(",")
                        ),
                        [],
                    )
                    .map_err(|error| {
                        Box::new(SyncOutcome::Failed {
                            error_code: "storage.failed".into(),
                            message: Self::sqlite_failure(&self.storage_failure, error),
                            details: None,
                            recommended_action: None,
                        })
                    })?;
            }
            let id = uuid::Uuid::new_v4();
            self.active_round = Some((id, started_at_ms, attempt));
            let phase = if uploads.is_empty() {
                crate::round::RoundPhase::Sync
            } else {
                crate::round::RoundPhase::UploadGrant
            };
            Ok(crate::PreparedSyncRound {
                id,
                started_at_ms,
                attempt,
                message,
                meta,
                uploads: uploads.into(),
                phase,
                encoded: None,
                continuation: None,
                completed: None,
                realtime: self.realtime_state == RealtimeState::Connected,
                // §5.5: the owning unit's scope map, each value a one-element list.
                scopes: units
                    .into_iter()
                    .map(|unit| {
                        (
                            unit.id,
                            canonical_scope_json(&unit_scope_lists(&unit.scopes)),
                        )
                    })
                    .collect(),
                #[cfg(feature = "bench-internals")]
                benchmark_phases: self.benchmark_phases.clone(),
                progress: self.progress.clone(),
                fixed_now: self
                    .now_ms
                    .as_ref()
                    .map(|clock| clock.load(std::sync::atomic::Ordering::Relaxed)),
                round_deadline_at: None,
                idle_bound: None,
                network_started_at: None,
            })
        })();
        prepared
            .map_err(|outcome| Box::new(self.finish_sync_round(started_at_ms, attempt, *outcome)))
    }

    /// Discard the reply of an old authorization or registration context. Its
    /// submitted commits stay durable and can be retried with the same ids.
    /// §7.6: an abandoned in-flight round ends its attempt as failed.
    pub fn cancel_sync_round(&mut self) {
        self.fence_round = None;
        if let Some((_, started_at_ms, attempt)) = self.active_round.take() {
            // A storage failure recorded since the round started is not its cause.
            self.storage_failure.borrow_mut().take();
            self.finish_sync_round(
                started_at_ms,
                attempt,
                SyncOutcome::Failed {
                    error_code: "client.round_cancelled".into(),
                    message: "sync round belongs to a released client context".into(),
                    details: None,
                    recommended_action: None,
                },
            );
        }
    }

    /// Apply captured network results on the owner, preserving all normal
    /// version, schema, content-address and cursor checks. No network I/O.
    pub fn apply_sync_round(
        &mut self,
        completed: crate::CompletedSyncRound,
    ) -> crate::AppliedSyncRound {
        let mut prepared = completed.prepared;
        if self.active_round.map(|(id, ..)| id) != Some(prepared.id) || self.security_preflight {
            return crate::AppliedSyncRound::Complete {
                outcome: SyncOutcome::Failed {
                    error_code: "client.round_cancelled".into(),
                    message: "sync round belongs to a released client context".into(),
                    details: None,
                    recommended_action: None,
                },
                controls: Vec::new(),
                more: false,
                bootstrap_advanced: false,
            };
        }
        self.storage_failure.borrow_mut().take();
        let (response, mut downloads, transport_failed) = match completed.exchange {
            crate::round::ExchangeResult::Upload { id, result } => {
                let result = match result {
                    // §5.9.7: a non-retryable server refusal (`blob.too_large`)
                    // is the body's final outcome. The commits naming it take
                    // the incompatible-commit path with the server's code and
                    // leave this round's request; the round continues.
                    Err(error)
                        if error
                            .details
                            .as_ref()
                            .and_then(|details| details.get("retryable"))
                            == Some(&Value::Bool(false)) =>
                    {
                        self.conn
                            .prepare(
                                "SELECT commit_id FROM _syncular_blob_commit_refs WHERE blob_id = ?",
                            )
                            .and_then(|mut statement| {
                                statement
                                    .query_map(rusqlite::params![id], |row| row.get::<_, String>(0))?
                                    .collect::<Result<HashSet<_>, _>>()
                            })
                            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))
                            .and_then(|refused| {
                                // §8.8: only a commit the gate lets this round
                                // push takes the refusal. A held commit keeps
                                // the body queued and meets the refusal when a
                                // round pushes it.
                                let commits = self
                                    .outbox
                                    .iter()
                                    .take(self.pushable_commits())
                                    .filter(|commit| refused.contains(&commit.client_commit_id))
                                    .cloned()
                                    .collect::<Vec<_>>();
                                if !commits.is_empty() {
                                    self.drop_outbox_commits(&commits, &error.code, &error.message)?;
                                }
                                prepared.message.frames.retain(|frame| {
                                    !matches!(frame, Frame::PushCommit { client_commit_id, .. }
                                        if refused.contains(client_commit_id))
                                });
                                prepared.meta.pushed_ids.retain(|id| !refused.contains(id));
                                prepared.continuation = Some(crate::round::RoundPhase::UploadGrant);
                                Ok(true)
                            })
                            .map_err(|message| TransportError::new("client.failed", message))
                    }
                    result => result.map(|()| false),
                };
                // A refused body stays queued while a held commit names it.
                let result = result.and_then(|refused| {
                    self.conn
                        .execute(
                            if refused {
                                "DELETE FROM _syncular_blob_uploads WHERE blob_id = ?1
                                   AND NOT EXISTS (SELECT 1 FROM _syncular_blob_commit_refs
                                                    WHERE blob_id = ?1)"
                            } else {
                                "DELETE FROM _syncular_blob_uploads WHERE blob_id = ?1"
                            },
                            rusqlite::params![id],
                        )
                        .map(|_| ())
                        .map_err(|error| {
                            TransportError::new(
                                "client.failed",
                                Self::sqlite_failure(&self.storage_failure, error),
                            )
                        })
                });
                match result {
                    Ok(()) => return crate::AppliedSyncRound::Continue(prepared),
                    Err(TransportError {
                        code,
                        message,
                        details,
                    }) => {
                        self.active_round = None;
                        if Self::unreachable_transport(&details) {
                            // The round's work is still owed; the host's
                            // connectivity resume runs it.
                            self.set_sync_needed(true, false);
                        } else if Self::retryable_failure_code(&code) {
                            self.schedule_background_retry();
                        }
                        let recommended_action = recommended_action_of(&details);
                        let outcome = self.finish_sync_round(
                            prepared.started_at_ms,
                            prepared.attempt,
                            SyncOutcome::Failed {
                                error_code: code,
                                message,
                                details,
                                recommended_action,
                            },
                        );
                        return crate::AppliedSyncRound::Complete {
                            outcome,
                            controls: Vec::new(),
                            more: false,
                            bootstrap_advanced: false,
                        };
                    }
                }
            }
            crate::round::ExchangeResult::Reply {
                response,
                downloads,
                transport_failed,
            } => (response, downloads, transport_failed),
        };
        self.active_round = None;
        let before = self.resume_tokens();
        let outcome = (|| {
            let response = match response {
                Ok(response) => {
                    // §1.5: a complete, decodable response ends the report, an
                    // in-band ERROR included (the server already recorded it).
                    self.round_failure = None;
                    response
                }
                Err(TransportError {
                    code,
                    message,
                    details,
                }) => {
                    // §1.5: the server cannot see a round whose transport
                    // failed or whose response never decoded, so its code rides
                    // the following requests. A code the frame grammar rejects
                    // is not reportable, and the previous code stays; the
                    // client-local drive timeout never goes on the wire (§7.8).
                    if code != "sync.idle_timeout" && ssp2::model::valid_round_failure_code(&code) {
                        self.round_failure = Some(code.clone());
                    }
                    // §8.8: a prefix sent without a receipt is an uncertain delivery.
                    if !prepared.meta.pushed_ids.is_empty()
                        && matches!(self.transport_gate, crate::TransportGate::Through(_))
                    {
                        self.move_transport_gate(crate::TransportGate::Pull);
                    }
                    if transport_failed {
                        if prepared.realtime {
                            self.set_realtime_state(RealtimeState::Lost, Some(&code));
                        }
                        if let Err(message) = self.record_lease_error(&code) {
                            return SyncOutcome::Failed {
                                error_code: "storage.failed".to_owned(),
                                message,
                                details: None,
                                recommended_action: None,
                            };
                        }
                    }
                    if Self::retryable_failure_code(&code) && !Self::unreachable_transport(&details)
                    {
                        let delay = self.schedule_background_retry();
                        if prepared.realtime && transport_failed {
                            self.realtime_retry_delay_ms = Some(delay);
                        }
                    }
                    let recommended_action = recommended_action_of(&details);
                    return SyncOutcome::Failed {
                        error_code: code,
                        message,
                        details,
                        recommended_action,
                    };
                }
            };
            let mut outcome = self.process_response(&mut downloads, response, &prepared.meta);
            if let SyncOutcome::Ok(report) = &mut outcome {
                report.deferred_commits = prepared.meta.deferred_commits;
            }
            match &outcome {
                SyncOutcome::Ok(_) => self.reset_background_retry(),
                SyncOutcome::Failed {
                    error_code,
                    details,
                    ..
                } if Self::retryable_failure_code(error_code)
                    && !Self::unreachable_transport(details) =>
                {
                    self.schedule_background_retry();
                }
                _ => {}
            }
            if prepared.meta.deferred_commits > 0 {
                self.set_sync_needed(true, true);
            }
            self.previous_version_lifetime_check();
            outcome
        })();
        match &outcome {
            // §7.1: a unit still catching up needs another round, also when the
            // drive that started it ends early.
            SyncOutcome::Ok(report) if !report.bootstrapping.is_empty() => {
                self.set_sync_needed(true, false)
            }
            // The round's work is still owed; the host's connectivity resume
            // runs it.
            SyncOutcome::Failed { details, .. } if Self::unreachable_transport(details) => {
                self.set_sync_needed(true, false)
            }
            _ => {}
        }
        let more = !self.transport_closed()
            && matches!(&outcome, SyncOutcome::Ok(report)
                if report.schema_floor.is_none()
                    && (!report.bootstrapping.is_empty()
                        || report.commits_applied > 0
                        || report.segment_rows_applied > 0
                        || !report.resets.is_empty()
                        || report.deferred_commits > 0
                        || self.sync_needed));
        let bootstrap_advanced = matches!(&outcome, SyncOutcome::Ok(report) if report.segment_rows_applied > 0 && !report.bootstrapping.is_empty())
            && before != self.resume_tokens();
        crate::AppliedSyncRound::Complete {
            outcome: self.finish_sync_round(prepared.started_at_ms, prepared.attempt, outcome),
            controls: if !self.transport_closed() {
                downloads.controls
            } else {
                Vec::new()
            },
            more,
            bootstrap_advanced,
        }
    }

    /// Every unit's resume token and applied-segment record: a bootstrap
    /// that advanced changes one (§4.7), also when it applied images of a
    /// section it deferred (§5.3, §5.6).
    #[allow(clippy::type_complexity)]
    fn resume_tokens(&self) -> Option<Vec<(String, Option<String>, Option<String>)>> {
        self.conn
            .prepare_cached(
                "SELECT id, bootstrap_state, applied FROM _syncular_units ORDER BY rowid",
            )
            .and_then(|mut stmt| {
                stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
                    .collect()
            })
            .ok()
    }

    /// §7.8: one idle drive's default total deadline, the TS client's value.
    pub const SYNC_IDLE_TIMEOUT_MS: u64 = 60_000;

    pub fn sync_until_idle(
        &mut self,
        transport: &mut dyn Transport,
        max_rounds: Option<u32>,
    ) -> SyncOutcome {
        self.sync_until_idle_with_deadline(transport, max_rounds, Some(Self::SYNC_IDLE_TIMEOUT_MS))
    }

    /// As [`SyncClient::sync_until_idle`], with an explicit total deadline in
    /// milliseconds (`None` disables it). The deadline is checked against the
    /// client clock between rounds: a drive past it after a completed round
    /// ends as `BudgetExhausted`. Each round is bounded by `timeout_ms` on its
    /// own, or the transport's tighter whole-round deadline (§1.8); a round
    /// that reaches the drive bound fails with `sync.idle_timeout`.
    pub fn sync_until_idle_with_deadline(
        &mut self,
        transport: &mut dyn Transport,
        max_rounds: Option<u32>,
        timeout_ms: Option<u64>,
    ) -> SyncOutcome {
        // §7.8: an explicit budget is a strict positive round count. Zero is a
        // caller error, not an exhaustion.
        if max_rounds == Some(0) {
            return SyncOutcome::Failed {
                details: None,
                error_code: "sync.invalid_request".into(),
                message: "maxRounds must be a positive integer".into(),
                recommended_action: None,
            };
        }
        if timeout_ms.is_some_and(|ms| ms == 0 || i64::try_from(ms).is_err()) {
            return SyncOutcome::Failed {
                details: None,
                error_code: "sync.invalid_request".into(),
                message: "timeoutMs must be a positive integer".into(),
                recommended_action: None,
            };
        }
        let started_at_ms = self.clock_now_ms();
        let rounds = max_rounds.unwrap_or(20);
        let mut aggregate = SyncReport::default();
        // §7.2.2: decisions pending at the drive's start are evaluated when it
        // reaches idle.
        let decisions = match self.prepare_replacements() {
            Ok(decisions) => decisions,
            Err(message) => {
                return SyncOutcome::Failed {
                    details: None,
                    error_code: "storage.failed".into(),
                    message,
                    recommended_action: None,
                }
            }
        };
        let mut spent = 0;
        let mut completed = false;
        while spent < rounds {
            // §7.8: a deadline that elapsed across completed rounds ends the
            // drive like an exhausted round budget; the next drive resumes.
            if completed
                && timeout_ms.is_some_and(|ms| {
                    self.clock_now_ms() >= started_at_ms.saturating_add(ms as i64)
                })
            {
                return SyncOutcome::BudgetExhausted(aggregate);
            }
            let idle_bound = timeout_ms.map(|ms| (ms, spent));
            spent += 1;
            let before = self.resume_tokens();
            match self.sync_bounded(transport, idle_bound) {
                SyncOutcome::Failed {
                    error_code,
                    message,
                    details,
                    recommended_action,
                } => {
                    return SyncOutcome::Failed {
                        details,
                        error_code,
                        message,
                        recommended_action,
                    };
                }
                outcome @ SyncOutcome::RealtimeUnavailable { .. } => return outcome,
                SyncOutcome::BudgetExhausted(_) => {
                    unreachable!("sync() never exhausts a round budget")
                }
                SyncOutcome::Ok(report) => {
                    completed = true;
                    if max_rounds.is_none()
                        && report.segment_rows_applied > 0
                        && !report.bootstrapping.is_empty()
                        && before != self.resume_tokens()
                    {
                        spent = 0;
                    }
                    // TS parity: a closed transport or a schema floor ends
                    // the loop. The latest round still merges first.
                    let stop = self.transport_closed() || report.schema_floor.is_some();
                    aggregate.merge(&report);
                    // §4.5: pull again whenever the response contained
                    // commits or segments; resets re-bootstrap; a pending
                    // resume token continues paging (§4.7); deferred outbox
                    // commits and a raised sync-needed signal push on the next
                    // round.
                    let more = !stop
                        && (!report.bootstrapping.is_empty()
                            || report.commits_applied > 0
                            || report.segment_rows_applied > 0
                            || !report.resets.is_empty()
                            || report.deferred_commits > 0
                            || self.sync_needed);
                    if more {
                        continue;
                    }
                    // §7.2.2: a written decision runs another round, which
                    // pushes it.
                    match self.settle_replacements(&decisions, &SyncOutcome::Ok(aggregate.clone()))
                    {
                        Ok(true) if !stop => {}
                        Ok(_) => return SyncOutcome::Ok(aggregate),
                        Err(message) => {
                            return SyncOutcome::Failed {
                                details: None,
                                error_code: "storage.failed".into(),
                                message,
                                recommended_action: None,
                            }
                        }
                    }
                }
            }
        }
        // §7.8: partial success. The aggregate report is retained and the run
        // is explicitly not idle.
        SyncOutcome::BudgetExhausted(aggregate)
    }

    pub(super) fn process_response(
        &mut self,
        transport: &mut dyn Transport,
        response: Message,
        meta: &RequestMeta,
    ) -> SyncOutcome {
        #[cfg(feature = "bench-internals")]
        let _phase = self.benchmark_phases.start(Phase::ResponseApply);
        let mut report = SyncReport {
            pushed: meta.pushed_ids.len() as u32,
            ..SyncReport::default()
        };
        let mut rejection_details_by_commit: HashMap<String, BTreeMap<i32, RejectionDetails>> =
            HashMap::new();
        let pushed_ids = meta
            .pushed_ids
            .iter()
            .map(String::as_str)
            .collect::<HashSet<_>>();
        let mut last_final_push_result_id: Option<String> = None;
        for frame in &response.frames {
            match frame {
                Frame::PushResultDetails {
                    client_commit_id,
                    entries,
                } => {
                    let details = rejection_details_by_commit
                        .entry(client_commit_id.clone())
                        .or_default();
                    for entry in entries {
                        let parsed = match RejectionDetails::parse(&entry.details.0) {
                            Ok(value) => value,
                            Err(message) => {
                                return SyncOutcome::Failed {
                                    details: None,
                                    error_code: "sync.invalid_request".to_owned(),
                                    message,
                                    recommended_action: None,
                                };
                            }
                        };
                        details.insert(entry.op_index, parsed);
                    }
                }
                Frame::PushResult {
                    client_commit_id,
                    status,
                    results,
                    ..
                } if pushed_ids.contains(client_commit_id.as_str())
                    && Self::push_result_is_final(*status, results) =>
                {
                    last_final_push_result_id = Some(client_commit_id.clone());
                }
                _ => {}
            }
        }
        let mut frames = response.frames.into_iter().peekable();
        match frames.next() {
            Some(Frame::RespHeader {
                required_schema_version,
                latest_schema_version,
                log_epoch,
                reset_required,
            }) => {
                if let Some(required) = required_schema_version {
                    // §1.6 schema-floor response: nothing else is processed;
                    // stop syncing and surface the upgrade requirement.
                    let floor = SchemaFloor {
                        required_schema_version: Some(required),
                        latest_schema_version,
                    };
                    if let Err(message) = self.set_schema_floor(Some(floor.clone())) {
                        return SyncOutcome::Failed {
                            details: None,
                            error_code: "storage.failed".to_owned(),
                            message,
                            recommended_action: None,
                        };
                    }
                    report.schema_floor = Some(floor);
                    return SyncOutcome::Ok(report);
                }
                if reset_required {
                    if frames.next().is_some() {
                        return SyncOutcome::Failed {
                            details: None,
                            error_code: "client.invalid_host_response".to_owned(),
                            message: "log-epoch reset response contains body frames".to_owned(),
                            recommended_action: None,
                        };
                    }
                    match self.run_log_epoch_reset(&log_epoch) {
                        Ok(resets) => {
                            report.resets = resets;
                            return SyncOutcome::Ok(report);
                        }
                        Err(message) => {
                            return SyncOutcome::Failed {
                                details: None,
                                error_code: "sync.local_corrupt".to_owned(),
                                message,
                                recommended_action: None,
                            };
                        }
                    }
                }
                let stored_epoch = match self.get_meta(LOG_EPOCH_KEY) {
                    Ok(stored) => stored,
                    Err(message) => {
                        return SyncOutcome::Failed {
                            details: None,
                            error_code: "storage.failed".to_owned(),
                            message,
                            recommended_action: None,
                        };
                    }
                };
                // §2.1 adoption: the epoch is stored before any section applies.
                if stored_epoch.is_none() {
                    if let Err(message) = self.set_meta(LOG_EPOCH_KEY, &log_epoch) {
                        return SyncOutcome::Failed {
                            details: None,
                            error_code: "storage.failed".to_owned(),
                            message,
                            recommended_action: None,
                        };
                    }
                } else if stored_epoch.as_deref() != Some(log_epoch.as_str()) {
                    return SyncOutcome::Failed {
                        details: None,
                        error_code: "client.invalid_host_response".to_owned(),
                        message: "server changed logEpoch without requiring a reset".to_owned(),
                        recommended_action: None,
                    };
                }
            }
            _ => {
                return SyncOutcome::Failed {
                    details: None,
                    error_code: "sync.invalid_request".to_owned(),
                    message: "response does not start with RESP_HEADER".to_owned(),
                    recommended_action: None,
                };
            }
        }

        if let Err(message) = self.begin_coalesced_apply() {
            return SyncOutcome::Failed {
                details: None,
                error_code: "storage.failed".into(),
                message,
                recommended_action: None,
            };
        }
        let mut failure: Option<(String, String, Option<String>, Option<Value>)> = None;
        // §4.5 client application: the units whose persisted echo a live
        // change must match, fixed at LIVE_START after every SUB_END persisted.
        let mut live: Option<(LiveStatus, String, Vec<UnitRecord>)> = None;
        let mut live_ended = false;
        while let Some(frame) = frames.next() {
            match frame {
                frame @ Frame::PushResult { .. } => {
                    let successful = matches!(
                        &frame,
                        Frame::PushResult {
                            status: PushStatus::Applied | PushStatus::Cached,
                            ..
                        }
                    );
                    let mut results = vec![frame];
                    if successful {
                        while matches!(
                            frames.peek(),
                            Some(Frame::PushResult {
                                status: PushStatus::Applied | PushStatus::Cached,
                                ..
                            })
                        ) {
                            if let Some(next) = frames.next() {
                                results.push(next);
                            }
                        }
                    }
                    if self
                        .handle_push_results(
                            &results,
                            &pushed_ids,
                            &rejection_details_by_commit,
                            &mut report,
                            last_final_push_result_id.as_deref(),
                        )
                        .is_err()
                    {
                        failure = Some((
                            "client.outcome_persistence_failed".to_owned(),
                            "local commit outcome could not be persisted".to_owned(),
                            None,
                            None,
                        ));
                        break;
                    }
                }
                Frame::PushResultDetails { .. } => {}
                Frame::SubStart {
                    id,
                    status,
                    reason_code,
                    bootstrap,
                    fenced,
                } => {
                    // §1.4 rule 5: an ERROR closes the section; its body still
                    // applied, its SUB_END values are never persisted.
                    let mut body = Vec::new();
                    let mut sub_end: Option<(i64, Option<String>)> = None;
                    let mut error: Option<Frame> = None;
                    for inner in frames.by_ref() {
                        match inner {
                            Frame::SubEnd {
                                next_cursor,
                                bootstrap_state,
                            } => {
                                sub_end = Some((next_cursor, bootstrap_state.map(|r| r.0)));
                                break;
                            }
                            inner @ Frame::Error { .. } => {
                                error = Some(inner);
                                break;
                            }
                            Frame::Unknown { .. } => {}
                            other => body.push(other),
                        }
                    }
                    let ended = sub_end.is_some();
                    let section = SectionStart {
                        id,
                        status,
                        reason_code,
                        bootstrap,
                        fenced,
                    };
                    let completed = match self.process_section(
                        transport,
                        &section,
                        body,
                        sub_end,
                        meta,
                        &mut report,
                    ) {
                        Err(SectionError::Abort(code, message)) => {
                            failure = Some((code, message, None, None));
                            break;
                        }
                        Err(SectionError::Transport(error)) => {
                            failure = Some((error.code, error.message, None, error.details));
                            break;
                        }
                        Ok(completed) => completed,
                        Err(_) => false,
                    };
                    if ended {
                        // The counters stay: `complete` and `failed` report them.
                        // §7.7: a completed bootstrap ends with the unit total
                        // equal to the rows processed.
                        self.progress.update(|p| {
                            p.unit_id = None;
                            p.table = None;
                            p.segment_id = None;
                            if completed && p.unit_rows_total.is_some() {
                                p.unit_rows_total = p.unit_rows_processed;
                            }
                        });
                    }
                    match error {
                        Some(Frame::Error {
                            code,
                            message,
                            recommended_action,
                            details,
                            ..
                        }) => {
                            failure = Some(Self::error_frame_failure(
                                code,
                                message,
                                recommended_action,
                                details,
                            ));
                            break;
                        }
                        Some(_) => unreachable!("only an ERROR closes a section early"),
                        None if !ended => {
                            failure = Some((
                                "sync.invalid_request".to_owned(),
                                "unit section without SUB_END".to_owned(),
                                None,
                                None,
                            ));
                            break;
                        }
                        None => {}
                    }
                }
                Frame::LiveStart {
                    status,
                    reason_code,
                } => {
                    let receivers = match self.stored(load_units(&self.conn)) {
                        Ok(units) => units
                            .into_iter()
                            .filter(|unit| {
                                unit.status == UnitStatus::Active
                                    && unit.echo.is_some()
                                    && !unit.bootstrapping()
                            })
                            .collect(),
                        Err(message) => {
                            failure = Some(("storage.failed".to_owned(), message, None, None));
                            break;
                        }
                    };
                    live = Some((status, reason_code, receivers));
                }
                Frame::Commit {
                    commit_seq,
                    tables,
                    changes,
                    ..
                } => {
                    let Some((LiveStatus::Active, _, receivers)) = &live else {
                        continue;
                    };
                    let receivers = receivers.clone();
                    match self.apply_live_commit(
                        &receivers,
                        &tables,
                        changes,
                        commit_seq,
                        AppliedServerCommitSource::Pull,
                    ) {
                        Ok(applied) => report.commits_applied += u32::from(applied),
                        Err(error) => {
                            failure = Some((error.code, error.message, None, error.details));
                            break;
                        }
                    }
                }
                Frame::LiveEnd {
                    through_seq,
                    echo_digest,
                } => {
                    let Some((status, reason_code, _)) = live.take() else {
                        continue;
                    };
                    live_ended = true;
                    live = Some((status, String::new(), Vec::new()));
                    if let Err(message) = self.finish_live_section(
                        status,
                        &reason_code,
                        through_seq,
                        echo_digest,
                        &meta.registration_digest,
                        &mut report,
                    ) {
                        failure = Some(("storage.failed".to_owned(), message, None, None));
                        break;
                    }
                }
                Frame::Lease {
                    lease_id,
                    expires_at_ms,
                } => {
                    // §7.3.5: persist the opaque lease; a fresh lease clears
                    // any prior lease error (the outage/revocation is over).
                    if let Err(message) = self.set_lease_state(Some(LeaseState {
                        lease_id: Some(lease_id),
                        expires_at_ms: Some(expires_at_ms),
                        error_code: None,
                    })) {
                        failure = Some(("storage.failed".to_owned(), message, None, None));
                        break;
                    }
                }
                Frame::Error {
                    code,
                    message,
                    recommended_action,
                    details,
                    ..
                } => {
                    // §1.6: the whole request failed; already-completed
                    // units keep their applied data and cursors.
                    failure = Some(Self::error_frame_failure(
                        code,
                        message,
                        recommended_action,
                        details,
                    ));
                    break;
                }
                Frame::Unknown { .. } => {}
                // §1.6: a building server's keepalive carries nothing to apply.
                Frame::Keepalive => {}
                _ => {
                    failure = Some((
                        "sync.invalid_request".to_owned(),
                        "unexpected frame in response".to_owned(),
                        None,
                        None,
                    ));
                    break;
                }
            }
        }

        let applied = match failure {
            Some(failure) => Err(failure),
            // Local apply boundaries already reconciled their affected overlay.
            // Refuse round success if any remaining dirty work fails to
            // reconcile. §4.8 E1: the push half may have drained commits that
            // pinned rows of a shrunk window unit, so retry deferred evictions.
            None => self
                .rebuild_overlay_if_dirty()
                .and_then(|()| self.drain_pending_evictions())
                .map_err(|message| ("storage.failed".to_owned(), message, None, None)),
        };
        // §1.4 rule 4: frames completed before a failure stay committed; a
        // failed COMMIT of the coalesced transaction fails the round.
        if let Err(message) = self.finish_coalesced_apply() {
            return SyncOutcome::Failed {
                details: None,
                error_code: "storage.failed".into(),
                message,
                recommended_action: None,
            };
        }
        if let Err((error_code, message, recommended_action, details)) = applied {
            return SyncOutcome::Failed {
                details,
                error_code,
                message,
                recommended_action,
            };
        }
        let catching_up = match self.stored(load_units(&self.conn)) {
            Ok(units) => units
                .into_iter()
                .filter(|unit| unit.status == UnitStatus::Active && unit.cursor.is_some())
                .map(|unit| unit.id)
                .collect::<Vec<_>>(),
            Err(message) => {
                return SyncOutcome::Failed {
                    details: None,
                    error_code: "storage.failed".into(),
                    message,
                    recommended_action: None,
                }
            }
        };
        // §7.1: a response without LIVE_END, one answered `unregistered` or
        // `reset`, or a unit still catching up leaves sync-needed raised;
        // after `unregistered` the next round starts at once.
        let status = live.map(|(status, _, _)| status);
        if !live_ended || status != Some(LiveStatus::Active) || !catching_up.is_empty() {
            self.set_sync_needed(true, status == Some(LiveStatus::Unregistered));
        }
        self.ack_after_pull(transport);
        // §7.4.5: the reset is over once the first post-reset pull round
        // leaves no unit catching up: the tables are rebuilt and current.
        if self.upgrading && catching_up.is_empty() {
            self.set_upgrading(false);
        }
        report.bootstrapping = catching_up;
        SyncOutcome::Ok(report)
    }

    /// §1.6 / §10.1: the failure an in-band `ERROR` frame reports.
    fn error_frame_failure(
        code: String,
        message: String,
        recommended_action: String,
        details: Option<RawJson>,
    ) -> (String, String, Option<String>, Option<Value>) {
        let recommended_action = (!recommended_action.is_empty()).then_some(recommended_action);
        let details = details
            .and_then(|details| serde_json::from_str::<Value>(&details.0).ok())
            .filter(Value::is_object);
        (code, message, recommended_action, details)
    }
}
