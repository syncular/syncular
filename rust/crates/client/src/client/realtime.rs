use super::storage::{replica_cursor, REPLICA_CURSOR_KEY};
use super::windows::load_units;
use super::{SyncClient, LOG_EPOCH_KEY};
use crate::api::{
    AppliedServerCommitSource, ClientError, PresencePeer, RealtimePolicy, RealtimeState,
    SchemaFloor, SyncIntent, UnitRecord, UnitStatus,
};
#[cfg(feature = "bench-internals")]
use crate::bench::Phase;
use crate::transport::{Transport, TransportError};
use serde_json::{json, Value};
use ssp2::model::{Frame, LiveStatus, MsgKind};
use ssp2::{decode_message, encode_presence_publish, parse_control, ControlMessage, PresenceKind};

impl SyncClient {
    /// Host-owned, non-persisted network gate (§8.8). Local operations remain
    /// available. `Through` names a pending commit; any other id fails with
    /// `sync.outcome_not_found` and leaves the gate unchanged.
    pub fn set_transport_gate(
        &mut self,
        transport: &mut dyn Transport,
        state: crate::TransportGate,
    ) -> Result<(), ClientError> {
        if let crate::TransportGate::Through(id) = &state {
            if !self
                .outbox
                .iter()
                .any(|commit| commit.client_commit_id == *id)
            {
                return Err(ClientError {
                    code: "sync.outcome_not_found".to_owned(),
                    message: "the commit is not pending".to_owned(),
                    details: Some(json!({ "clientCommitId": id })),
                    retryable: false,
                });
            }
        }
        let closed = state == crate::TransportGate::Closed;
        if self.transport_gate != state {
            self.sync_intent_queue.clear();
            self.move_transport_gate(state);
        }
        // A captured reply keeps its normal apply/revocation semantics.
        if closed && self.active_round.is_none() {
            self.disconnect_realtime(transport);
        }
        Ok(())
    }

    /// §8.8: a gate change, set by the host or by a `through` fallback. A
    /// change batch that rolls back restores the gate and epoch it captured.
    pub(super) fn move_transport_gate(&mut self, state: crate::TransportGate) {
        use crate::TransportGate::{Closed, Open, Through};
        let wake = state != Closed
            && (self.transport_gate == Closed || matches!(state, Open | Through(_)))
            && !self.security_preflight;
        self.transport_gate = state;
        self.transport_epoch = self.transport_epoch.wrapping_add(1);
        self.sync_intent_queue.push_back(if wake {
            SyncIntent::Interactive
        } else {
            SyncIntent::None
        });
    }

    /// §8.8: how many outbox commits, from the front, a round may push.
    pub(super) fn pushable_commits(&self) -> usize {
        match &self.transport_gate {
            crate::TransportGate::Open => self.outbox.len(),
            crate::TransportGate::Through(boundary) => self
                .outbox
                .iter()
                .position(|commit| commit.client_commit_id == *boundary)
                .map_or(0, |index| index + 1),
            crate::TransportGate::Closed | crate::TransportGate::Pull => 0,
        }
    }

    /// §8.8 through fallback: a commit of the prefix leaves the outbox other
    /// than by its acknowledgement. Called before the in-memory removal.
    pub(super) fn leave_through(&mut self, client_commit_id: &str) {
        if matches!(self.transport_gate, crate::TransportGate::Through(_))
            && self
                .outbox
                .iter()
                .take(self.pushable_commits())
                .any(|commit| commit.client_commit_id == client_commit_id)
        {
            self.move_transport_gate(crate::TransportGate::Pull);
        }
    }

    pub fn transport_gate(&self) -> crate::TransportGate {
        self.transport_gate.clone()
    }

    pub(super) fn transport_closed(&self) -> bool {
        self.transport_gate == crate::TransportGate::Closed
    }

    /// §8.7 host announcement: the number of `scopes` events received since
    /// the last drain. The event changes no sync state; the host surfaces each
    /// one to the app, whose discovery registers the newly readable units.
    pub fn drain_scopes_changed(&mut self) -> usize {
        std::mem::take(&mut self.scopes_changed)
    }

    // -- realtime (§8) ---------------------------------------------------------------

    /// §8.8: the configured realtime policy.
    #[must_use]
    pub fn realtime_policy(&self) -> RealtimePolicy {
        self.realtime_policy
    }

    /// §8.8: the explicit realtime availability state.
    #[must_use]
    pub fn realtime_state(&self) -> RealtimeState {
        self.realtime_state
    }

    /// §8.8: set the realtime policy. Refused while the socket is connected:
    /// a policy change never silently re-routes an ownership state.
    pub fn set_realtime_policy(&mut self, policy: RealtimePolicy) -> Result<(), String> {
        if self.realtime_state == RealtimeState::Connected && policy != self.realtime_policy {
            return Err(
                "sync.invalid_request: disconnect realtime before changing the realtime policy"
                    .to_owned(),
            );
        }
        self.realtime_policy = policy;
        match policy {
            RealtimePolicy::Off => self.set_realtime_state(RealtimeState::Disabled, None),
            RealtimePolicy::Required | RealtimePolicy::Optional
                if self.realtime_state == RealtimeState::Disabled =>
            {
                self.set_realtime_state(RealtimeState::Disconnected, None);
            }
            RealtimePolicy::Required | RealtimePolicy::Optional => {}
        }
        Ok(())
    }

    /// Record an availability transition, keeping the reason code bounded and
    /// code-like (§7.6) and clearing it where it cannot apply.
    pub(super) fn set_realtime_state(&mut self, state: RealtimeState, reason_code: Option<&str>) {
        self.realtime_state = state;
        self.realtime_reason_code = reason_code.map(Self::diagnostic_code);
        if matches!(state, RealtimeState::Connected | RealtimeState::Disabled) {
            self.realtime_reason_code = None;
            self.realtime_retry_delay_ms = None;
        }
    }

    #[must_use]
    fn realtime_connected(&self) -> bool {
        self.realtime_state == RealtimeState::Connected
    }

    pub fn connect_realtime(
        &mut self,
        transport: &mut dyn Transport,
    ) -> Result<(), TransportError> {
        if self.transport_closed() {
            return Err(TransportError::new(
                "sync.offline",
                "transport gate is closed",
            ));
        }
        if self.realtime_policy == RealtimePolicy::Off {
            return Err(TransportError::new(
                "sync.invalid_request",
                "realtime is off; realtime connect is refused",
            ));
        }
        if self.realtime_connected() {
            return Ok(());
        }
        self.realtime_state = RealtimeState::Connecting;
        match transport.realtime_connect(&self.client_id) {
            Ok(()) => {
                self.set_realtime_state(RealtimeState::Connected, None);
                Ok(())
            }
            Err(error) => {
                self.set_realtime_state(RealtimeState::Refused, Some(&error.code));
                Err(error)
            }
        }
    }

    pub fn disconnect_realtime(&mut self, transport: &mut dyn Transport) {
        self.cancel_sync_round();
        // A deliberately disconnected or policy-disabled client has nothing
        // to release; a `lost` socket still does (the host owns the handle).
        if self.realtime_state == RealtimeState::Disconnected
            || self.realtime_state == RealtimeState::Disabled
        {
            return;
        }
        let _ = transport.realtime_close();
        self.set_realtime_state(
            if self.realtime_policy == RealtimePolicy::Off {
                RealtimeState::Disabled
            } else {
                RealtimeState::Disconnected
            },
            None,
        );
        self.presence.clear(); // §8.6.1: presence is per-connection
    }

    /// §8.8: the host observed the socket end without disconnecting it (a
    /// peer close, an I/O error, a failed send; the native transport reports
    /// these as `Inbound::Disconnected`). Releases the transport, moves a
    /// `Connected` state to `Lost` with the transport's code as the reason, and schedules
    /// one background retry intent so the host reconnects and catches up.
    pub fn realtime_lost(&mut self, transport: &mut dyn Transport, error: &TransportError) {
        if self.realtime_state != RealtimeState::Connected {
            return;
        }
        self.cancel_sync_round();
        let _ = transport.realtime_close();
        self.set_realtime_state(RealtimeState::Lost, Some(&error.code));
        self.realtime_retry_delay_ms = Some(self.schedule_background_retry());
        self.presence.clear();
    }

    /// §8.6.2: publish (or clear, `doc: None`) this client's presence
    /// document for `scope_key`. Requires a live socket; the document is
    /// ephemeral (lost on disconnect). Authorization is the connection's
    /// registration (§8.6.3) — an unheld key is rejected loudly by the
    /// server with `presence.forbidden`.
    pub fn set_presence(
        &mut self,
        transport: &mut dyn Transport,
        scope_key: &str,
        doc: Option<&Value>,
    ) -> Result<(), String> {
        if self.transport_closed() {
            return Err("sync.offline: transport gate is closed".into());
        }
        if !self.realtime_connected() {
            return Err("setPresence requires a connected realtime socket (§8.6)".to_string());
        }
        let text = encode_presence_publish(scope_key, doc);
        transport
            .realtime_send(&text)
            .map_err(|e| format!("{}: {}", e.code, e.message))
    }

    /// §8.6: the peers currently present on a scope key (ephemeral).
    pub fn presence(&self, scope_key: &str) -> Vec<PresencePeer> {
        self.presence
            .get(scope_key)
            .map(|peers| peers.values().cloned().collect())
            .unwrap_or_default()
    }

    /// §8.6 apply an inbound presence fanout to the local map.
    fn apply_presence(
        &mut self,
        scope_key: String,
        kind: Option<PresenceKind>,
        actor_id: Option<String>,
        client_id: Option<String>,
        doc: Option<Value>,
        error: Option<String>,
    ) {
        // A refused publish (§8.6.2) changes no peer; the native host surfaces
        // it as a `presence` event carrying the server's `error` code.
        if error.is_some() {
            return;
        }
        let (Some(kind), Some(actor_id), Some(client_id)) = (kind, actor_id, client_id) else {
            return;
        };
        let peer_key = format!("{actor_id} {client_id}");
        match kind {
            PresenceKind::Leave => {
                if let Some(peers) = self.presence.get_mut(&scope_key) {
                    peers.remove(&peer_key);
                    if peers.is_empty() {
                        self.presence.remove(&scope_key);
                    }
                }
            }
            _ => {
                let doc = match doc {
                    Some(Value::Object(_)) => doc.unwrap(),
                    _ => return,
                };
                self.presence.entry(scope_key).or_default().insert(
                    peer_key,
                    PresencePeer {
                        actor_id,
                        client_id,
                        doc,
                    },
                );
            }
        }
    }

    /// Inbound JSON control message (§8.1). Unknown events are tolerated.
    pub fn on_realtime_text(&mut self, text: &str) {
        if self.stopped || self.transport_closed() || self.security_preflight {
            return;
        }
        match parse_control(text) {
            Ok(ControlMessage::Hello { requires_sync, .. }) => {
                if requires_sync {
                    // §8.1: pull before trusting the socket for continuity.
                    self.set_sync_needed(true, true);
                }
            }
            Ok(ControlMessage::Presence {
                scope_key,
                kind,
                actor_id,
                client_id,
                doc,
                error,
                ..
            }) => {
                self.apply_presence(scope_key, kind, actor_id, client_id, doc, error);
            }
            Ok(ControlMessage::Wake { .. }) => {
                // §8.3: any wake-up means "run a pull soon", never data.
                self.set_sync_needed(true, true);
            }
            Ok(ControlMessage::Scopes { .. }) => {
                // §3.3/§8.7: the grants changed, so the next `set_window`
                // re-arms every revoked value it names. No sync-needed, no round.
                self.window_armed.clear();
                self.scopes_changed += 1;
            }
            _ => {}
        }
    }

    /// Inbound binary delta: a complete SSP2 response (§8.2), applied like
    /// a pull response per section; an unapplied delta is a wake-up.
    /// Mailbox hosts send durable acknowledgements on their I/O executor.
    pub fn on_realtime_binary_queued(&mut self, bytes: &[u8]) -> Vec<String> {
        let mut transport = crate::round::DownloadResults::default();
        self.on_realtime_binary(&mut transport, bytes);
        transport.controls
    }

    /// §8.2: a delta applies exactly like a live section and sets the replica
    /// cursor to its `throughSeq`; one at or below the replica cursor is a
    /// duplicate. A delta the client does not apply (no live unit, a status
    /// other than `active`, a decode or apply failure) is a drop and raises
    /// sync-needed.
    pub fn on_realtime_binary(&mut self, transport: &mut dyn Transport, bytes: &[u8]) {
        if self.stopped || self.transport_closed() || self.security_preflight {
            return;
        }
        #[cfg(feature = "bench-internals")]
        let decode_phase = self.benchmark_phases.start(Phase::ResponseDecode);
        let message = match decode_message(bytes) {
            Ok(m) if m.msg_kind == MsgKind::Response => m,
            _ => {
                self.set_sync_needed(true, true);
                return;
            }
        };
        #[cfg(feature = "bench-internals")]
        drop(decode_phase);
        // §8.2: a delta's header means what a pull response's header means. A
        // schema floor (§1.6) is recorded, stops syncing and applies nothing.
        if let Some(Frame::RespHeader {
            required_schema_version: Some(required),
            latest_schema_version,
            ..
        }) = message.frames.first()
        {
            let floor = SchemaFloor {
                required_schema_version: Some(*required),
                latest_schema_version: *latest_schema_version,
            };
            if self.set_schema_floor(Some(floor)).is_err() {
                self.set_sync_needed(true, true);
            }
            return;
        }
        let through = message.frames.iter().find_map(|frame| match frame {
            Frame::LiveEnd { through_seq, .. } => Some(*through_seq),
            _ => None,
        });
        let epoch = self.get_meta(LOG_EPOCH_KEY).ok().flatten();
        let mut dropped = !matches!(message.frames.first(), Some(Frame::RespHeader {
                reset_required: false,
                log_epoch,
                ..
            }) if Some(log_epoch) == epoch.as_ref());
        let mut applied: Option<i64> = None;
        dropped |= self.begin_coalesced_apply().is_err();
        let mut receivers: Option<Vec<UnitRecord>> = None;
        for frame in message.frames {
            if dropped {
                break;
            }
            match frame {
                Frame::LiveStart { status, .. } => {
                    let Ok(cursor) = self.stored(replica_cursor(&self.conn)) else {
                        dropped = true;
                        break;
                    };
                    if status != LiveStatus::Active || cursor < 0 {
                        dropped = true;
                    } else if !through.is_some_and(|through| through <= cursor) {
                        // A catching-up unit receives no delta (§8.2).
                        receivers = self.stored(load_units(&self.conn)).ok().map(|units| {
                            units
                                .into_iter()
                                .filter(|unit| {
                                    unit.status == UnitStatus::Active
                                        && unit.echo.is_some()
                                        && unit.cursor.is_none()
                                })
                                .collect()
                        });
                        dropped = receivers.is_none();
                    }
                }
                Frame::Commit {
                    commit_seq,
                    tables,
                    changes,
                    ..
                } => {
                    let Some(receivers) = receivers.clone() else {
                        continue;
                    };
                    dropped = self
                        .apply_live_commit(
                            &receivers,
                            &tables,
                            changes,
                            commit_seq,
                            AppliedServerCommitSource::Delta,
                        )
                        .is_err();
                }
                Frame::LiveEnd { through_seq, .. } if receivers.is_some() => {
                    dropped = self
                        .set_meta(REPLICA_CURSOR_KEY, &through_seq.to_string())
                        .is_err();
                    applied = Some(through_seq);
                }
                Frame::Error { .. } => dropped = true,
                _ => {}
            }
        }
        // §1.4 rule 4: the ack follows the COMMIT. A failed COMMIT restored
        // the replica cursor, so the delta counts as a drop.
        if self.finish_coalesced_apply().is_err() || dropped {
            applied = None;
            dropped = true;
        }
        if let Some(cursor) = applied {
            // §8.2 ack point: the delta's throughSeq.
            let ack = format!("{{\"type\":\"ack\",\"cursor\":{cursor}}}");
            let _ = transport.realtime_send(&ack);
        }
        if dropped {
            self.set_sync_needed(true, true);
        }
    }

    /// §8.2 ack point after a pull round on a live connection: the replica
    /// cursor while it is at least `0`.
    pub(super) fn ack_after_pull(&mut self, transport: &mut dyn Transport) {
        if !self.realtime_connected() {
            return;
        }
        if let Ok(cursor @ 0..) = self.stored(replica_cursor(&self.conn)) {
            let ack = format!("{{\"type\":\"ack\",\"cursor\":{cursor}}}");
            let _ = transport.realtime_send(&ack);
        }
    }
}
