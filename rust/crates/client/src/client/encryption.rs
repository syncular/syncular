use super::observation::ChangeAccumulator;
use super::outbox::invalid_authoring;
use super::storage::{
    base_table, owned_sql_value, quote_ident, row_id_predicate, visible_table, RowParam,
};
use super::SyncClient;
use crate::api::ClientError;
use crate::schema::TableSchema;
use crate::transport::TransportError;
use rusqlite::types::Value as SqlValue;
use rusqlite::OptionalExtension;
use serde_json::json;

/// Persisted fail-closed quarantine marker: present while a security preflight
/// is pending and `activateSecurity` has yet to run. Storing it in the replica
/// keeps the gate with the data it protects, so a rebuilt host handle reopening
/// the same file returns in preflight even though its in-memory state is fresh.
pub(super) const SECURITY_PREFLIGHT_PENDING_KEY: &str = "securityPreflightPending";

pub const SECURITY_PREFLIGHT_REQUIRED_CODE: &str = "client.security_preflight_required";

impl SyncClient {
    /// §5.11: install the client-side encryption keys (`keyId → key bytes`).
    /// The command router parses these from the `create` command's
    /// `encryption` config (keys as `{$bytes: hex}`).
    pub fn set_encryption(&mut self, encryption: crate::values::EncryptionConfig) {
        self.encryption = encryption;
    }

    #[must_use]
    pub fn security_lifecycle(&self) -> &'static str {
        if self.security_preflight {
            "preflight"
        } else {
            "active"
        }
    }

    #[must_use]
    pub fn security_preflight(&self) -> bool {
        self.security_preflight
    }

    /// Quarantine this replica: enter the fail-closed gate, release all
    /// core-owned key material, and record the gate in the database so
    /// reopening re-enters preflight until `activate_security` clears it.
    ///
    /// Use [`SyncClient::seal_security_on_teardown`] for the shutdown barrier,
    /// which must NOT leave that durable mark.
    pub fn begin_security_preflight(&mut self) -> Result<(), String> {
        let entering = !self.security_preflight;
        self.seal_security_on_teardown();
        // Persist the quarantine so it survives handle teardown and restart:
        // reopening this replica re-enters preflight until activation clears it.
        self.set_meta(SECURITY_PREFLIGHT_PENDING_KEY, "1")?;
        if entering {
            self.emit_status_batch()?;
        }
        Ok(())
    }

    /// One change batch carrying the status snapshot (§5.11 lifecycle).
    fn emit_status_batch(&mut self) -> Result<(), String> {
        self.begin_observation("syncular_status")?;
        let batch = ChangeAccumulator {
            status: true,
            ..ChangeAccumulator::default()
        };
        self.finish_observation("syncular_status", batch)
            .inspect_err(|_| self.rollback_observation("syncular_status"))
    }

    /// Release core-owned key material as a host tears the client down,
    /// WITHOUT recording a quarantine.
    ///
    /// Shutting an activated client down is not a quarantine event. Persisting
    /// the gate here marks every cleanly closed replica as pending, and the
    /// next plain `create` is then refused permanently: the reopen path
    /// restores the flag from the marker and the create guard rejects it. The
    /// in-memory flag still closes the gate for anything still holding this
    /// instance, which is all a teardown barrier needs.
    pub fn seal_security_on_teardown(&mut self) {
        self.cancel_sync_round();
        self.security_preflight = true;
        self.security_epoch = self.security_epoch.wrapping_add(1);
        self.encryption = crate::values::EncryptionConfig::default();
        self.sync_intent_queue.clear();
    }

    /// Install the post-authentication keyring and release the host loop.
    pub fn activate_security(
        &mut self,
        encryption: crate::values::EncryptionConfig,
    ) -> Result<(), String> {
        if !self.security_preflight {
            return Err(
                "sync.invalid_request: activateSecurity requires security preflight".to_owned(),
            );
        }
        // §4.8: an interrupted eviction finishes before protected reads open.
        self.drain_pending_evictions()?;
        self.enqueue_startup_sync_if_needed()?;
        self.delete_meta(SECURITY_PREFLIGHT_PENDING_KEY)?;
        self.encryption = encryption;
        self.security_preflight = false;
        // §5.11: rows sealed under a key this keyring now holds open at once.
        self.reveal_sealed_rows()
            .map_err(|error| format!("{}: {}", error.code, error.message))?;
        self.emit_status_batch()
    }

    /// §5.11: extend the installed keyring while active. The whole input is
    /// validated in key-id order before anything changes, so a refusal names
    /// the first bad key id in that order; lifecycle, realtime, and the round
    /// are untouched, and rows sealed under the new keys reveal at once.
    pub fn add_encryption_keys(
        &mut self,
        mut keys: std::collections::BTreeMap<String, Vec<u8>>,
    ) -> Result<(), ClientError> {
        let refusal = if self.security_preflight {
            Some(ClientError {
                code: SECURITY_PREFLIGHT_REQUIRED_CODE.to_owned(),
                message: "the local replica is in security preflight; complete quarantine checks and call activateSecurity before accessing protected data".to_owned(),
                details: None,
                retryable: false,
            })
        } else {
            keys.iter().find_map(|(key_id, bytes)| {
                if bytes.len() != 32 {
                    Some(invalid_authoring(
                        "encryption key must be 32 bytes (AES-256)",
                        json!({ "keyId": key_id }),
                    ))
                } else if self
                    .encryption
                    .keys
                    .get(key_id)
                    .is_some_and(|held| held != bytes)
                {
                    Some(invalid_authoring(
                        "encryption key id is already held with different key bytes",
                        json!({ "keyId": key_id }),
                    ))
                } else {
                    None
                }
            })
        };
        // Native key hygiene: every buffer that is not installed is zeroed
        // before drop.
        if let Some(error) = refusal {
            for bytes in keys.values_mut() {
                bytes.fill(0);
            }
            return Err(error);
        }
        for (key_id, mut bytes) in keys {
            match self.encryption.keys.entry(key_id) {
                std::collections::hash_map::Entry::Occupied(_) => bytes.fill(0),
                std::collections::hash_map::Entry::Vacant(slot) => {
                    slot.insert(bytes);
                }
            }
        }
        self.reveal_sealed_rows().map_err(|error| ClientError {
            code: error.code,
            message: error.message,
            details: error.details,
            retryable: false,
        })
    }

    /// §5.11: a sealed row is read-only; a write could otherwise send NULL
    /// over ciphertext this device cannot see.
    pub(super) fn refuse_sealed_row(
        &self,
        table: &TableSchema,
        row_id: &str,
    ) -> Result<(), ClientError> {
        if !table.has_encrypted_columns() {
            return Ok(());
        }
        let key_id: Option<String> = self
            .conn
            .query_row(
                &format!(
                    "SELECT \"_sync_sealed_key\" FROM {} WHERE {}",
                    visible_table(&table.name),
                    row_id_predicate(table)
                ),
                rusqlite::params![row_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?
            .flatten();
        match key_id {
            None => Ok(()),
            Some(key_id) => Err(ClientError {
                code: "client.encryption_key_missing".to_owned(),
                message: "the row is sealed under a key this device does not hold".to_owned(),
                details: Some(json!({ "table": table.name, "keyId": key_id })),
                retryable: false,
            }),
        }
    }

    /// §5.11 reveal: decrypt every sealed base row whose envelope keys the
    /// keyring now holds into its columns and clear both reserved columns,
    /// one change batch per table. `client.decrypt_failed` fails the caller.
    pub(super) fn reveal_sealed_rows(&mut self) -> Result<(), TransportError> {
        let storage = |message: String| TransportError::new("storage.failed", message);
        let tables: Vec<TableSchema> = self
            .schema
            .tables
            .iter()
            .filter(|table| table.has_encrypted_columns())
            .cloned()
            .collect();
        for table in &tables {
            let base = base_table(&table.name);
            let pk = quote_ident(&table.primary_key);
            let sealed: Vec<(SqlValue, i64, String)> = self
                .conn
                .prepare_cached(&format!(
                    "SELECT {pk}, \"_syncular_version\", \"_sync_sealed\" FROM {base} WHERE \"_sync_sealed_key\" IS NOT NULL"
                ))
                .and_then(|mut statement| {
                    statement
                        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
                        .collect()
                })
                .map_err(|error| storage(Self::sqlite_failure(&self.storage_failure, error)))?;
            let mut revealed = Vec::new();
            for (key, version, envelopes) in sealed {
                if let Some(row) =
                    crate::values::reveal_sealed_row(table, &envelopes, &self.encryption)?
                {
                    revealed.push((key, version, row));
                }
            }
            if revealed.is_empty() {
                continue;
            }
            self.begin_observation("syncular_reveal").map_err(storage)?;
            let outcome = (|| {
                let assignments = table
                    .encrypted_columns
                    .iter()
                    .map(|enc| format!("{}=?", quote_ident(&table.columns[enc.index].name)))
                    .collect::<Vec<_>>()
                    .join(",");
                let mut statement = self
                    .conn
                    .prepare_cached(&format!(
                        "UPDATE {base} SET {assignments},\"_sync_sealed_key\"=NULL,\"_sync_sealed\"=NULL WHERE {pk}=? AND \"_syncular_version\"=?"
                    ))
                    .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
                for (key, version, row) in &revealed {
                    let mut params = table
                        .encrypted_columns
                        .iter()
                        .map(|enc| owned_sql_value(RowParam::Cell(&row[enc.index])))
                        .collect::<Result<Vec<_>, _>>()?;
                    params.push(key.clone());
                    params.push(SqlValue::Integer(*version));
                    statement
                        .execute(rusqlite::params_from_iter(params))
                        .map_err(|error| Self::sqlite_failure(&self.storage_failure, error))?;
                }
                drop(statement);
                self.overlay_dirty.table(&table.name);
                self.rebuild_overlay()?;
                let mut batch = ChangeAccumulator::default();
                batch.table(&table.name);
                self.finish_observation("syncular_reveal", batch)
            })();
            if outcome.is_err() {
                self.rollback_observation("syncular_reveal");
            }
            outcome.map_err(storage)?;
        }
        Ok(())
    }
}
