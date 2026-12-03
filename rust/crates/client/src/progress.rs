//! Ephemeral live sync work (SPEC §7.7), observable while the core is busy.
use crate::api::TransportCauseKind;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, Weak};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SyncProgress {
    /// §7.6: the core's random epoch; (`epoch`, `attempt`) identifies the attempt.
    pub epoch: String,
    pub attempt: u64,
    pub state: ProgressState,
    pub phase: ProgressPhase,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub table: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub segment_id: Option<String>,
    pub bytes_received: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes_total: Option<u64>,
    pub rows_processed: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rows_total: Option<u64>,
    /// §7.7: a unit's bootstrap rows across its payloads, sections and rounds,
    /// present when its section stated a `UNIT_EXTENT` (§4.4).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit_rows_total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unit_rows_processed: Option<u64>,
    /// Time in this payload's image chunks or rows blocks before their commit, in ms (§7.7).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub import_write_ms: Option<u64>,
    /// Time committing them (a savepoint release inside a coalesced apply) and publishing their changes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub import_commit_ms: Option<u64>,
    /// Time from this payload's segment request to its last body byte, in ms (§7.7).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub download_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_kind: Option<TransportCauseKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    /// Present on `failed` when the core scheduled a background retry.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_delay_ms: Option<u64>,
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ProgressState {
    Running,
    Complete,
    Failed,
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ProgressPhase {
    Request,
    Download,
    Import,
}

pub type SyncProgressListener = Arc<dyn Fn(&SyncProgress) + Send + Sync>;

struct Delivery {
    callback: SyncProgressListener,
    revision: Mutex<u64>,
}
impl Delivery {
    fn notify(&self, revision: u64, snapshot: &SyncProgress) {
        let mut delivered = self.revision.lock().expect("progress delivery lock");
        if revision <= *delivered {
            return;
        }
        *delivered = revision;
        // Serialize a late initial replay with updates from the owner thread.
        // The observer registry is unlocked, so callbacks can read/unsubscribe.
        let _ =
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (self.callback)(snapshot)));
    }
}
#[derive(Default)]
struct Inner {
    snapshot: Option<SyncProgress>,
    listeners: BTreeMap<u64, Arc<Delivery>>,
    revision: u64,
    next_listener: u64,
}

#[derive(Clone, Default)]
pub struct ProgressObserver(Arc<Mutex<Inner>>);

/// Keep this guard alive to receive updates; dropping it unsubscribes.
pub struct ProgressSubscription {
    inner: Weak<Mutex<Inner>>,
    id: u64,
}
impl Drop for ProgressSubscription {
    fn drop(&mut self) {
        if let Some(inner) = self.inner.upgrade() {
            inner
                .lock()
                .expect("progress lock")
                .listeners
                .remove(&self.id);
        }
    }
}
impl ProgressObserver {
    pub fn snapshot(&self) -> Option<SyncProgress> {
        self.0.lock().expect("progress lock").snapshot.clone()
    }
    pub fn subscribe(
        &self,
        listener: impl Fn(&SyncProgress) + Send + Sync + 'static,
    ) -> ProgressSubscription {
        let listener = Arc::new(Delivery {
            callback: Arc::new(listener),
            revision: Mutex::new(0),
        });
        let (id, revision, snapshot) = {
            let mut inner = self.0.lock().expect("progress lock");
            inner.next_listener += 1;
            let id = inner.next_listener;
            inner.listeners.insert(id, listener.clone());
            (id, inner.revision, inner.snapshot.clone())
        };
        if let Some(snapshot) = snapshot {
            listener.notify(revision, &snapshot);
        }
        ProgressSubscription {
            inner: Arc::downgrade(&self.0),
            id,
        }
    }
    pub(crate) fn start(&self, epoch: &str) -> u64 {
        let attempt = self.snapshot().map_or(1, |s| s.attempt + 1);
        self.emit(SyncProgress {
            epoch: epoch.to_owned(),
            attempt,
            state: ProgressState::Running,
            phase: ProgressPhase::Request,
            unit_id: None,
            table: None,
            segment_id: None,
            bytes_received: 0,
            bytes_total: None,
            rows_processed: 0,
            rows_total: None,
            unit_rows_total: None,
            unit_rows_processed: None,
            import_write_ms: None,
            import_commit_ms: None,
            download_ms: None,
            error_code: None,
            cause_kind: None,
            cause: None,
            http_status: None,
            retry_delay_ms: None,
        });
        attempt
    }
    pub(crate) fn update(&self, update: impl FnOnce(&mut SyncProgress)) {
        if let Some(mut snapshot) = self.snapshot() {
            if snapshot.state != ProgressState::Running {
                return;
            }
            let before = snapshot.rows_processed;
            update(&mut snapshot);
            // §7.7: each rise of `rowsProcessed` raises the unit counter, and
            // the unit total never falls below it.
            if let Some(processed) = snapshot.unit_rows_processed.as_mut() {
                *processed += snapshot.rows_processed.saturating_sub(before);
                let processed = *processed;
                if let Some(total) = snapshot.unit_rows_total.as_mut() {
                    *total = (*total).max(processed);
                }
            }
            self.emit(snapshot);
        }
    }
    fn emit(&self, snapshot: SyncProgress) {
        let (revision, listeners) = {
            let mut inner = self.0.lock().expect("progress lock");
            // §7.7: an equal snapshot is no change and notifies no one.
            if inner.snapshot.as_ref() == Some(&snapshot) {
                return;
            }
            inner.snapshot = Some(snapshot.clone());
            inner.revision += 1;
            (
                inner.revision,
                inner.listeners.values().cloned().collect::<Vec<_>>(),
            )
        };
        for listener in listeners {
            listener.notify(revision, &snapshot);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn an_equal_update_notifies_no_one() {
        let observer = ProgressObserver::default();
        observer.start("e");
        let events = Arc::new(Mutex::new(0));
        let counted = events.clone();
        let _subscription = observer.subscribe(move |_| *counted.lock().unwrap() += 1);
        observer.update(|p| p.bytes_received = 0);
        assert_eq!(*events.lock().unwrap(), 1);
        observer.update(|p| p.bytes_received = 1);
        observer.update(|p| p.bytes_received = 1);
        assert_eq!(*events.lock().unwrap(), 2);
    }
    #[test]
    fn observes_running_work_and_unsubscribes_without_affecting_sync() {
        let observer = ProgressObserver::default();
        observer.start("e");
        let events = Arc::new(Mutex::new(Vec::new()));
        let captured = events.clone();
        let reader = observer.clone();
        let subscription = observer.subscribe(move |progress| {
            assert!(reader.snapshot().is_some()); // Callback holds no observer lock.
            captured.lock().unwrap().push(progress.clone());
        });
        let _broken = observer.subscribe(|_| panic!("observer failure"));
        observer.update(|p| {
            p.phase = ProgressPhase::Import;
            p.rows_processed = 1024;
        });
        assert_eq!(events.lock().unwrap().len(), 2);
        drop(subscription);
        observer.update(|p| {
            p.state = ProgressState::Failed;
            p.error_code = Some("sync.transport_failed".into());
        });
        assert_eq!(events.lock().unwrap().len(), 2);
        observer.start("e");
        let snapshot = observer.snapshot().unwrap();
        assert_eq!(snapshot.attempt, 2);
        assert_eq!(snapshot.rows_processed, 0);
        assert_eq!(snapshot.error_code, None);
    }
    #[test]
    fn late_subscription_replay_cannot_move_progress_backwards() {
        let observer = ProgressObserver::default();
        observer.start("e");
        let before = observer.snapshot().unwrap();
        let events = Arc::new(Mutex::new(Vec::new()));
        let captured = events.clone();
        let delivery = Delivery {
            callback: Arc::new(move |p| captured.lock().unwrap().push(p.rows_processed)),
            revision: Mutex::new(0),
        };
        let mut after = before.clone();
        after.rows_processed = 1024;
        delivery.notify(2, &after);
        delivery.notify(1, &before);
        assert_eq!(*events.lock().unwrap(), vec![1024]);
    }
}
