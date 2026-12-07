use std::sync::atomic::AtomicU64;
#[cfg(feature = "native-transport")]
use std::sync::atomic::Ordering;
use std::sync::{mpsc, Arc, Mutex};
use std::time::SystemTime;

use crate::TransportError;

/// One inbound realtime frame buffered for the client's `on_realtime_*`.
pub enum Inbound {
    Text(String),
    Binary(Vec<u8>),
    /// The realtime connection ended without the host closing it (the peer closed an idle socket, a read or write failed, or a
    /// send was abandoned). Pushed before any round or send waiter is woken, so the host drains it before it reconnects.
    Disconnected(TransportError),
}

/// Metadata for one received WebSocket message. The byte count includes the
/// Syncular channel tag for binary messages, but excludes WebSocket headers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RealtimeReceipt {
    pub received_at: SystemTime,
    pub bytes: usize,
    pub kind: RealtimeReceiptKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RealtimeReceiptKind {
    Text,
    Delta,
    Round,
    OtherBinary,
    Ping,
    Pong,
    Close,
}

/// Text and delta payload bytes the inbound buffer holds before the reader
/// ends the connection (§8.8). Deltas are a latency path: the loss schedules a
/// reconnect and a catch-up pull, so a host that drains late converges.
pub const INBOUND_BUFFER_LIMIT_BYTES: usize = 16 * 1024 * 1024;

/// Buffered inbound frames and their text/delta payload size.
#[derive(Default)]
struct InboundFrames {
    list: Vec<Inbound>,
    bytes: usize,
}

/// The shared inbound buffer the WS reader thread fills and the command path
/// drains. The optional callback carries no data; it only wakes an owning
/// mailbox so the host can drain the buffer promptly.
pub struct InboundBuffer {
    frames: Mutex<InboundFrames>,
    notify: Option<Arc<dyn Fn() + Send + Sync>>,
    pub(super) receipts: Mutex<Option<mpsc::SyncSender<RealtimeReceipt>>>,
    pub(super) dropped_receipts: AtomicU64,
}

impl Default for InboundBuffer {
    fn default() -> Self {
        Self {
            frames: Mutex::new(InboundFrames::default()),
            notify: None,
            receipts: Mutex::new(None),
            dropped_receipts: AtomicU64::new(0),
        }
    }
}

impl InboundBuffer {
    pub fn with_notify(notify: Arc<dyn Fn() + Send + Sync>) -> Self {
        Self {
            frames: Mutex::new(InboundFrames::default()),
            notify: Some(notify),
            receipts: Mutex::new(None),
            dropped_receipts: AtomicU64::new(0),
        }
    }

    pub fn push(&self, frame: Inbound) {
        {
            let mut frames = self.frames.lock().expect("inbound lock");
            frames.bytes += match &frame {
                Inbound::Text(text) => text.len(),
                Inbound::Binary(bytes) => bytes.len(),
                Inbound::Disconnected(_) => 0,
            };
            frames.list.push(frame);
        }
        if let Some(notify) = &self.notify {
            notify();
        }
    }

    pub(super) fn take(&self) -> Vec<Inbound> {
        std::mem::take(&mut *self.frames.lock().expect("inbound lock")).list
    }

    /// Whether the undrained frames exceed [`INBOUND_BUFFER_LIMIT_BYTES`].
    #[cfg(feature = "native-transport")]
    pub(super) fn overflowed(&self) -> bool {
        self.frames.lock().expect("inbound lock").bytes > INBOUND_BUFFER_LIMIT_BYTES
    }

    #[cfg(feature = "native-transport")]
    pub(super) fn observe(&self, kind: RealtimeReceiptKind, bytes: usize) {
        if let Some(sender) = self.receipts.lock().expect("receipt lock").as_ref() {
            let receipt = RealtimeReceipt {
                received_at: SystemTime::now(),
                bytes,
                kind,
            };
            if sender.try_send(receipt).is_err() {
                self.dropped_receipts.fetch_add(1, Ordering::Relaxed);
            }
        }
    }
}
