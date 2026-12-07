use super::storage::{LOCAL_REVISION_KEY, REPLICA_CURSOR_KEY};
use super::windows::load_units;
use super::SyncClient;
use crate::api::{
    ClientDiagnosticsHost, ClientDiagnosticsLease, ClientDiagnosticsReplica,
    ClientDiagnosticsSchema, ClientDiagnosticsSnapshot, ClientDiagnosticsStorage,
    DiagnosticQueryFailure, DiagnosticUnits, QueryOwner, QueryReadFailure, SyncStatusSnapshot,
    UnitStatus, CLIENT_DIAGNOSTICS_VERSION, MAX_DIAGNOSTIC_QUERY_FAILURES,
};
use std::collections::BTreeSet;

pub(super) const MAX_DIAGNOSTIC_DOMAINS: usize = 256;

impl SyncClient {
    #[must_use]
    pub fn status_snapshot(&self) -> SyncStatusSnapshot {
        SyncStatusSnapshot {
            current_schema_version: self.schema.version,
            outbox: self.outbox.len(),
            upgrading: self.upgrading,
            upgrade_kept_tables: self.upgrade_kept_tables,
            lease_state: self.lease_state.clone(),
            schema_floor: self.schema_floor.clone(),
            sync_needed: self.sync_needed,
            previous_version_context: self.previous_version_status(),
            security_lifecycle: self.security_lifecycle(),
        }
    }

    pub fn diagnostics_snapshot(&self) -> Result<ClientDiagnosticsSnapshot, String> {
        let registered = self.stored(load_units(&self.conn))?;
        // Both meta values in one statement: the FFI host recomputes
        // diagnostics after every command.
        let (local_revision, replica_cursor): (Option<String>, Option<String>) = self.stored(
            self.conn
                .prepare_cached(
                    "SELECT (SELECT value FROM _syncular_meta WHERE key = ?1),
                            (SELECT value FROM _syncular_meta WHERE key = ?2)",
                )
                .and_then(|mut statement| {
                    statement.query_row([LOCAL_REVISION_KEY, REPLICA_CURSOR_KEY], |row| {
                        Ok((row.get(0)?, row.get(1)?))
                    })
                }),
        )?;
        let mut units = DiagnosticUnits::default();
        for unit in &registered {
            *match unit.status {
                UnitStatus::Revoked => &mut units.revoked,
                UnitStatus::Failed => &mut units.failed,
                UnitStatus::Active if !unit.bootstrapping() => &mut units.complete,
                UnitStatus::Active
                    if unit.reason_code.as_deref() == Some("sync.cursor_expired") =>
                {
                    &mut units.reset
                }
                UnitStatus::Active => &mut units.bootstrapping,
            } += 1;
        }
        units.reason_codes = registered
            .iter()
            .filter_map(|unit| unit.reason_code.as_deref().map(Self::diagnostic_code))
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        let captured_at_ms = self.clock_now_ms();
        let lease = if let Some(error_code) = self
            .lease_state
            .as_ref()
            .and_then(|state| state.error_code.clone())
        {
            ClientDiagnosticsLease {
                state: "stopped".to_owned(),
                expires_at_ms: self
                    .lease_state
                    .as_ref()
                    .and_then(|state| state.expires_at_ms),
                error_code: Some(Self::diagnostic_code(&error_code)),
            }
        } else if let Some(expires_at_ms) = self
            .lease_state
            .as_ref()
            .and_then(|state| state.expires_at_ms)
        {
            ClientDiagnosticsLease {
                state: if expires_at_ms <= captured_at_ms {
                    "expired".to_owned()
                } else {
                    "active".to_owned()
                },
                expires_at_ms: Some(expires_at_ms),
                error_code: None,
            }
        } else {
            ClientDiagnosticsLease {
                state: "none".to_owned(),
                expires_at_ms: None,
                error_code: None,
            }
        };
        let connectivity = match self.last_round.as_ref() {
            _ if self.transport_closed() && self.active_round.is_none() => "offline",
            Some(round) if round.status == "succeeded" => "online",
            Some(round)
                if round.status == "failed"
                    && matches!(
                        round.cause_kind,
                        Some(
                            crate::TransportCauseKind::Network | crate::TransportCauseKind::Connect
                        )
                    ) =>
            {
                "offline"
            }
            Some(round) if round.status == "failed" && round.http_status.is_some() => "online",
            _ => "unknown",
        };
        Ok(ClientDiagnosticsSnapshot {
            version: CLIENT_DIAGNOSTICS_VERSION,
            captured_at_ms,
            host: ClientDiagnosticsHost {
                kind: "direct".to_owned(),
                role: "single".to_owned(),
                connectivity: connectivity.to_owned(),
                realtime: self.realtime_state,
                realtime_policy: self.realtime_policy,
                realtime_reason_code: self.realtime_reason_code.clone(),
                realtime_retry_delay_ms: self.realtime_retry_delay_ms,
            },
            security_lifecycle: self.security_lifecycle().to_owned(),
            schema: ClientDiagnosticsSchema {
                current_version: self.schema.version,
                upgrading: self.upgrading,
                required_version: self
                    .schema_floor
                    .as_ref()
                    .and_then(|floor| floor.required_schema_version),
                latest_version: self
                    .schema_floor
                    .as_ref()
                    .and_then(|floor| floor.latest_schema_version),
            },
            replica: ClientDiagnosticsReplica {
                local_revision: local_revision
                    .and_then(|value| value.parse::<u64>().ok())
                    .unwrap_or(0)
                    .to_string(),
                sync_needed: self.sync_needed,
                pending_outbox: self.outbox.len(),
            },
            lease,
            active_units: registered
                .iter()
                .filter(|unit| unit.status == UnitStatus::Active)
                .count(),
            units,
            replica_cursor: replica_cursor.map_or(Ok(-1), |raw| {
                raw.parse()
                    .map_err(|_| "sync.local_corrupt: persisted unit state is invalid".to_owned())
            })?,
            last_round: self.last_round.clone(),
            last_change: self.last_change.clone(),
            storage: self.diagnostics_storage(),
            query_failures: self.query_failures.clone(),
        })
    }

    pub(super) fn diagnostics_storage(&self) -> ClientDiagnosticsStorage {
        let read = || -> Result<ClientDiagnosticsStorage, rusqlite::Error> {
            let page_count: i64 = self
                .conn
                .query_row("PRAGMA page_count", [], |row| row.get(0))?;
            let page_size: i64 = self
                .conn
                .query_row("PRAGMA page_size", [], |row| row.get(0))?;
            // One cached aggregate, since the FFI host recomputes diagnostics
            // after every command; every invocation still reads current storage.
            let (outbox_bytes, outcome_entries, outcome_bytes): (i64, i64, i64) = self
                .conn
                .prepare_cached(
                    "SELECT (SELECT COALESCE(SUM(LENGTH(ops_json)), 0) FROM _syncular_outbox),
                            COUNT(*), COALESCE(SUM(LENGTH(results_json) + COALESCE(LENGTH(operations_json), 0)), 0)
                       FROM _syncular_commit_outcomes",
                )?
                .query_row([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
            let blob_bytes = if self.schema_has_blobs() {
                self.conn
                    .prepare_cached("SELECT COALESCE(SUM(byte_length), 0) FROM _syncular_blobs")?
                    .query_row([], |row| row.get(0))?
            } else {
                0
            };
            let pressure = self
                .limits
                .blob_cache_max_bytes
                .is_some_and(|limit| blob_bytes > limit);
            Ok(ClientDiagnosticsStorage {
                status: if pressure { "pressure" } else { "healthy" }.to_owned(),
                database_bytes_approx: Some(page_count.saturating_mul(page_size).max(0)),
                pending_outbox_bytes_approx: Some(outbox_bytes.max(0)),
                retained_outcome_bytes_approx: Some(outcome_bytes.max(0)),
                retained_outcome_entries: Some(outcome_entries.max(0)),
                blob_cache_bytes_approx: Some(blob_bytes.max(0)),
                pressure_reason_code: pressure.then(|| "client.blob_cache_over_limit".to_owned()),
            })
        };
        read().unwrap_or_else(|_| ClientDiagnosticsStorage {
            status: "unreadable".to_owned(),
            database_bytes_approx: None,
            pending_outbox_bytes_approx: None,
            retained_outcome_bytes_approx: None,
            retained_outcome_entries: None,
            blob_cache_bytes_approx: None,
            pressure_reason_code: None,
        })
    }

    /// §7.6: only a code of a protocol family (§6.7, §10.3) is published. A
    /// server or host transport may answer any code-like text, which can
    /// carry application data.
    pub(super) fn diagnostic_code(code: &str) -> String {
        let valid = code.len() <= 96
            && code.split_once('.').is_some_and(|(family, _)| {
                matches!(
                    family,
                    "sync"
                        | "blob"
                        | "client"
                        | "operation"
                        | "presence"
                        | "realtime"
                        | "transport"
                        | "storage"
                )
            })
            && code
                .bytes()
                .next()
                .is_some_and(|byte| byte.is_ascii_lowercase())
            && code.bytes().all(|byte| {
                byte.is_ascii_lowercase()
                    || byte.is_ascii_digit()
                    || matches!(byte, b'.' | b'_' | b'-')
            });
        if valid {
            code.to_owned()
        } else {
            "client.unknown_failure".to_owned()
        }
    }

    /// §7.6: record the outcome of one owned snapshot read, including reads a
    /// host ran on a separate connection. A success removes the owner's entry;
    /// an identical failure leaves it unchanged; a changed failure moves last.
    pub fn record_query_read(&mut self, owner: QueryOwner<'_>, failure: Option<&QueryReadFailure>) {
        let position = self
            .query_failures
            .iter()
            .position(|entry| entry.id == owner.id);
        let Some(failure) = failure else {
            if let Some(index) = position {
                self.query_failures.remove(index);
            }
            return;
        };
        let tables: Vec<String> = BTreeSet::from_iter(owner.tables.iter().copied())
            .into_iter()
            .map(str::to_owned)
            .collect();
        let code = failure.code.unwrap_or("client.query_failed").to_owned();
        if position.is_some_and(|index| {
            let entry = &self.query_failures[index];
            entry.tables == tables && entry.code == code && entry.sqlite_code == failure.sqlite_code
        }) {
            return;
        }
        if let Some(index) = position {
            self.query_failures.remove(index);
        }
        self.query_failures.push(DiagnosticQueryFailure {
            id: owner.id.to_owned(),
            tables,
            code,
            sqlite_code: failure.sqlite_code,
            at_ms: self.clock_now_ms(),
        });
        if self.query_failures.len() > MAX_DIAGNOSTIC_QUERY_FAILURES {
            self.query_failures.remove(0);
        }
    }
}
