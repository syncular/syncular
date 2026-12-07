//! Shared native host transport for every Rust-backed Syncular binding.
//!
//! Two shapes behind one `HostTransport`:
//!
//! - `Null` (the dependency-lean default build): every network op fails loudly
//!   with `transport.unavailable`. Client-local commands (create, subscribe,
//!   mutate, readRows, conflicts, …) still run — enough for the C smoke test
//!   and pure-logic tests, with zero HTTP/WS dependency compiled in.
//! - `Native` (the `native-transport` feature): a real HTTP + WS client the
//!   core drives itself, because a native app has no host loop to invert
//!   transport into (unlike the conformance shim). `ureq` for blocking HTTP,
//!   `tungstenite` for the WS socket; a reader thread buffers inbound frames.
//!
//! - `Local` (the `local-authority` feature, a `localAuthorityPath` config):
//!   §12.4 routing over either shape above. Sync rounds reach the in-process
//!   local authority until attach completes, then the remote transport.
//!
//! Inbound realtime frames land in a shared queue the host drains after each
//! command. An optional wake callback lets mailbox-driven hosts react without
//! polling. The queue is bounded by [`INBOUND_BUFFER_LIMIT_BYTES`]. The socket implementation is deliberately singular: fairness and
//! wire fixes therefore reach FFI, Tauri, and future Rust hosts together.

use std::sync::atomic::Ordering;
use std::sync::{mpsc, Arc};
use std::time::Duration;

use crate::{
    BlobDownload, BlobUploadGrant, SegmentFetch, SegmentRequest, Transport, TransportError,
};

mod headers;
mod inbound;
#[cfg(feature = "local-authority")]
mod local_authority;
#[cfg(feature = "native-transport")]
mod native;

pub(crate) use headers::valid_header_cause;
pub use headers::{
    HeaderContext, HeaderQuestions, HeaderRefusal, HeaderSource, HeaderTarget,
    HEADER_ANSWER_WAIT_MS,
};
pub use inbound::{
    Inbound, InboundBuffer, RealtimeReceipt, RealtimeReceiptKind, INBOUND_BUFFER_LIMIT_BYTES,
};
#[cfg(feature = "local-authority")]
pub use local_authority::LocalAuthorityTransport;

#[cfg(test)]
mod local_authority_tests;
#[cfg(all(test, feature = "native-transport"))]
mod tests;

/// Redirect handling for native HTTP requests and the WebSocket handshake.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum RedirectPolicy {
    /// Never follow a 3xx. A redirected request would replay host
    /// headers, URL userinfo, or a signed capability to an unverified
    /// destination, so refusal is the default. A refused redirect surfaces
    /// `transport.redirect`.
    #[default]
    Deny,
    /// Follow a redirect for a request that carries neither host
    /// headers, base-URL userinfo, nor a signed capability URL. A
    /// credential-bearing request is still refused even under this policy,
    /// because ureq forwards host headers and URL userinfo to the
    /// redirect target, and tungstenite forwards host headers to a
    /// WebSocket redirect target. A WebSocket handshake additionally may not
    /// follow a redirect when its realtime URL carries userinfo or a query
    /// (a signed capability). Enable only for a deployment whose
    /// unauthenticated requests may safely move.
    Follow,
}

/// Bounds and behavior for the native host transport. `Default` matches the
/// reference HTTP binding: no deadline and no body cap, with redirects denied.
#[derive(Debug, Clone, Default)]
pub struct HostTransportPolicy {
    /// End-to-end deadline for one request (DNS through response body).
    pub request_timeout: Option<Duration>,
    /// One monotonic deadline for a whole sync round: uploads, continuations,
    /// the main request, and every segment fetch. Anchored once on the round's
    /// first network call; a continuation never resets it. Independent of the
    /// per-request deadline, which still bounds each individual call.
    pub round_deadline: Option<Duration>,
    /// Largest HTTP request body the transport will send. Checked before any
    /// network I/O. Does not cap realtime socket buffers.
    pub max_request_bytes: Option<u64>,
    /// Largest decoded (post-decompression) HTTP response body the transport
    /// will accept. Does not cap realtime socket buffers.
    pub max_response_bytes: Option<u64>,
    pub redirects: RedirectPolicy,
    /// The server's §8.5 heartbeat interval; `None` is the suggested 30 s. An
    /// established realtime socket that receives no frame for twice the
    /// interval is lost.
    pub realtime_heartbeat: Option<Duration>,
}

impl HostTransportPolicy {
    /// Reject a bound the transport cannot honor: a zero or unrepresentable
    /// duration, or a zero byte limit. Called on both the JSON and the
    /// programmatic path, so `Follow`/`Deny` and every numeric field agree.
    pub fn validate(&self) -> Result<(), String> {
        let now = std::time::Instant::now();
        if let Some(timeout) = self.request_timeout {
            if timeout.is_zero() || now.checked_add(timeout).is_none() {
                return Err(
                    "sync.invalid_request: transport config requestTimeoutMs is out of range"
                        .to_owned(),
                );
            }
        }
        if let Some(deadline) = self.round_deadline {
            if deadline.is_zero() || now.checked_add(deadline).is_none() {
                return Err(
                    "sync.invalid_request: transport config roundDeadlineMs is out of range"
                        .to_owned(),
                );
            }
        }
        if let Some(interval) = self.realtime_heartbeat {
            if interval.is_zero()
                || interval
                    .checked_mul(2)
                    .and_then(|silence| now.checked_add(silence))
                    .is_none()
            {
                return Err(
                    "sync.invalid_request: transport config realtimeHeartbeatMs is out of range"
                        .to_owned(),
                );
            }
        }
        if self.max_request_bytes == Some(0) {
            return Err(
                "sync.invalid_request: transport config maxRequestBytes must be a positive integer"
                    .to_owned(),
            );
        }
        if self.max_response_bytes == Some(0) {
            return Err("sync.invalid_request: transport config maxResponseBytes must be a positive integer".to_owned());
        }
        Ok(())
    }

    /// Parse the policy from the transport JSON config. Absent keys keep their
    /// defaults; a wrong type or an out-of-range bound is rejected loudly.
    pub fn from_config(config: &serde_json::Value) -> Result<Self, String> {
        let bound = |key: &str, message: &'static str| -> Result<Option<u64>, String> {
            match config.get(key) {
                None | Some(serde_json::Value::Null) => Ok(None),
                Some(value) => match value.as_u64() {
                    Some(number) if number >= 1 => Ok(Some(number)),
                    _ => Err(message.to_owned()),
                },
            }
        };
        let redirects = match config.get("redirects") {
            None | Some(serde_json::Value::Null) => RedirectPolicy::Deny,
            Some(serde_json::Value::String(value)) if value == "deny" => RedirectPolicy::Deny,
            Some(serde_json::Value::String(value)) if value == "follow" => RedirectPolicy::Follow,
            Some(_) => return Err(
                "sync.invalid_request: transport config redirects must be \"deny\" or \"follow\""
                    .to_owned(),
            ),
        };
        let policy = Self {
            request_timeout: bound(
                "requestTimeoutMs",
                "sync.invalid_request: transport config requestTimeoutMs must be a positive integer",
            )?
            .map(Duration::from_millis),
            round_deadline: bound(
                "roundDeadlineMs",
                "sync.invalid_request: transport config roundDeadlineMs must be a positive integer",
            )?
            .map(Duration::from_millis),
            max_request_bytes: bound(
                "maxRequestBytes",
                "sync.invalid_request: transport config maxRequestBytes must be a positive integer",
            )?,
            max_response_bytes: bound(
                "maxResponseBytes",
                "sync.invalid_request: transport config maxResponseBytes must be a positive integer",
            )?,
            redirects,
            realtime_heartbeat: bound(
                "realtimeHeartbeatMs",
                "sync.invalid_request: transport config realtimeHeartbeatMs must be a positive integer",
            )?
            .map(Duration::from_millis),
        };
        policy.validate()?;
        Ok(policy)
    }
}

// One transport is held per host, so the native arm's size is not worth an
// indirection; boxing it would change the public variant's payload type.
#[allow(clippy::large_enum_variant)]
pub enum HostTransport {
    /// No network: client-local commands only (dependency-lean default).
    Null {
        signed_urls: bool,
        inbound: Arc<InboundBuffer>,
    },
    #[cfg(feature = "native-transport")]
    Native(native::NativeTransport),
    /// §12 local authority in front of the `Null` or `Native` remote.
    #[cfg(feature = "local-authority")]
    Local(Box<LocalAuthorityTransport<HostTransport>>),
}

impl HostTransport {
    /// Build the transport from the `new` config. `{}` (or no `baseUrl`) →
    /// `Null`; a `baseUrl` under the `native-transport` feature → `Native`.
    pub fn from_config(config: &serde_json::Value) -> Result<Self, String> {
        Self::from_config_with_notify(config, None)
    }

    /// Build a transport whose realtime reader wakes a mailbox/event loop.
    /// The callback is invoked after a frame is buffered and never carries
    /// protocol data itself.
    pub fn from_config_with_notify(
        config: &serde_json::Value,
        notify: Option<Arc<dyn Fn() + Send + Sync>>,
    ) -> Result<Self, String> {
        let policy = HostTransportPolicy::from_config(config)?;
        Self::from_config_with_policy(config, policy, notify)
    }

    /// Build the transport with an explicit programmatic policy, ignoring any
    /// policy keys the JSON config carries. `baseUrl` selection is unchanged;
    /// a `localAuthorityPath` puts the §12 local authority in front of it.
    pub fn from_config_with_policy(
        config: &serde_json::Value,
        policy: HostTransportPolicy,
        notify: Option<Arc<dyn Fn() + Send + Sync>>,
    ) -> Result<Self, String> {
        // Static headers expire while the transport keeps sending them; the
        // host answers the transport's header source instead.
        if config.get("headers").is_some() {
            return Err(
                "sync.invalid_request: transport config headers is not supported; install a header source"
                    .to_owned(),
            );
        }
        let local_authority_path = match config.get("localAuthorityPath") {
            None | Some(serde_json::Value::Null) => None,
            Some(serde_json::Value::String(path)) if !path.is_empty() => Some(path.clone()),
            Some(_) => return Err("localAuthorityPath must be a non-empty string".to_owned()),
        };
        #[cfg(not(feature = "local-authority"))]
        if local_authority_path.is_some() {
            return Err(format!(
                "{}: this build has no local authority (rebuild with --features local-authority)",
                crate::LOCAL_AUTHORITY_UNCONFIGURED_CODE
            ));
        }
        let remote = match config.get("baseUrl").and_then(|v| v.as_str()) {
            #[cfg(feature = "native-transport")]
            Some(base_url) => HostTransport::Native(native::NativeTransport::with_policy(
                base_url, config, policy, notify,
            )?),
            _ => {
                #[cfg(not(feature = "native-transport"))]
                {
                    policy.validate()?;
                    if config.get("baseUrl").is_some() {
                        return Err(
                            "this build has no native transport (rebuild with --features native-transport)"
                                .to_owned(),
                        );
                    }
                }
                HostTransport::Null {
                    signed_urls: false,
                    inbound: Arc::new(match notify {
                        Some(notify) => InboundBuffer::with_notify(notify),
                        None => InboundBuffer::default(),
                    }),
                }
            }
        };
        #[cfg(feature = "local-authority")]
        if let Some(path) = local_authority_path {
            let remote_configured = !matches!(remote, HostTransport::Null { .. });
            return Ok(HostTransport::Local(Box::new(
                LocalAuthorityTransport::new(path, remote, remote_configured),
            )));
        }
        Ok(remote)
    }

    /// Network view for one I/O executor. The mutable owner keeps the reader
    /// and inbound queue; no SQLite state or new socket is created.
    pub fn fork_round(&self) -> Self {
        match self {
            Self::Null {
                signed_urls,
                inbound,
            } => Self::Null {
                signed_urls: *signed_urls,
                inbound: inbound.clone(),
            },
            #[cfg(feature = "native-transport")]
            Self::Native(t) => Self::Native(t.fork_round()),
            #[cfg(feature = "local-authority")]
            Self::Local(t) => Self::Local(Box::new(t.fork_round())),
        }
    }

    pub fn set_signed_urls(&mut self, value: bool) {
        match self {
            HostTransport::Null { signed_urls, .. } => *signed_urls = value,
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => t.signed_urls = value,
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => t.remote.set_signed_urls(value),
        }
    }

    /// Install the host's header source. Every later host-authenticated HTTP
    /// request and realtime handshake reads it; round forks share it. A live
    /// socket keeps the headers of its handshake.
    pub fn set_header_source(&mut self, source: HeaderSource) {
        match self {
            HostTransport::Null { .. } => drop(source),
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => t.headers = Some(source),
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => t.remote.set_header_source(source),
        }
    }

    /// Replace the transport's bounds for subsequent network calls. A round
    /// past its first exchange keeps its anchored deadline; every other bound
    /// takes effect on the next call. An invalid policy is rejected and the
    /// current policy stays in force.
    pub fn set_policy(&mut self, policy: HostTransportPolicy) -> Result<(), String> {
        policy.validate()?;
        match self {
            HostTransport::Null { .. } => {}
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => t.set_policy(policy)?,
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => t.remote.set_policy(policy)?,
        }
        Ok(())
    }

    /// Drain the inbound realtime frames buffered since the last call.
    pub fn take_inbound(&mut self) -> Vec<Inbound> {
        match self {
            HostTransport::Null { inbound, .. } => inbound.take(),
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => t.inbound.take(),
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => t.remote.take_inbound(),
        }
    }

    /// Observe received WebSocket messages without blocking the socket reader.
    /// Supply a bounded `sync_channel` and drain it on a separate thread. The
    /// observer is shared by round forks and survives reconnects. Replacing it
    /// resets the dropped-receipt count.
    pub fn set_realtime_receipt_observer(
        &mut self,
        sender: Option<mpsc::SyncSender<RealtimeReceipt>>,
    ) {
        let inbound = match self {
            HostTransport::Null { inbound, .. } => inbound,
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => &t.inbound,
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => {
                t.remote.set_realtime_receipt_observer(sender);
                return;
            }
        };
        let mut current = inbound.receipts.lock().expect("receipt lock");
        *current = sender;
        inbound.dropped_receipts.store(0, Ordering::Relaxed);
    }

    /// Return and clear the number of receipts lost to a full or closed channel.
    pub fn take_dropped_realtime_receipts(&mut self) -> u64 {
        let inbound = match self {
            HostTransport::Null { inbound, .. } => inbound,
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => &t.inbound,
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => return t.remote.take_dropped_realtime_receipts(),
        };
        inbound.dropped_receipts.swap(0, Ordering::Relaxed)
    }

    /// Release the socket/reader thread and close the local authority.
    /// Idempotent.
    pub fn shutdown(&mut self) {
        match self {
            HostTransport::Null { .. } => {}
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => t.shutdown(),
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => t.shutdown(),
        }
    }
}

fn unavailable(op: &str) -> TransportError {
    TransportError::new(
        "transport.unavailable",
        format!("{op} needs the native transport (build with --features native-transport)"),
    )
}

// Without the native transport the `Null` arm ignores every request payload;
// the params are only consumed by the feature-gated `Native` arm.
#[cfg_attr(not(feature = "native-transport"), allow(unused_variables))]
impl Transport for HostTransport {
    fn sync(&mut self, request: &[u8]) -> Result<Vec<u8>, TransportError> {
        match self {
            HostTransport::Null { .. } => Err(unavailable("sync")),
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => t.sync(request),
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => t.sync(request),
        }
    }

    fn remote_operation(&mut self, request: &[u8]) -> Result<Vec<u8>, TransportError> {
        match self {
            HostTransport::Null { .. } => Err(unavailable("remoteOperation")),
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => t.remote_operation(request),
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => t.remote_operation(request),
        }
    }

    fn realtime_sync(&mut self, request: &[u8]) -> Result<Vec<u8>, TransportError> {
        match self {
            HostTransport::Null { .. } => Err(unavailable("realtimeSync")),
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => t.realtime_sync(request),
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => t.realtime_sync(request),
        }
    }

    fn download_segment(
        &mut self,
        request: &SegmentRequest,
        on_progress: &mut dyn FnMut(u64),
    ) -> Result<Vec<u8>, TransportError> {
        match self {
            HostTransport::Null { .. } => Err(unavailable("downloadSegment")),
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => t.download_segment(request, on_progress),
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => t.download_segment(request, on_progress),
        }
    }

    fn supports_url_fetch(&self) -> bool {
        match self {
            HostTransport::Null { signed_urls, .. } => *signed_urls,
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => t.signed_urls,
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => t.supports_url_fetch(),
        }
    }

    fn download_segments(
        &mut self,
        fetches: &[SegmentFetch],
        on_progress: &mut (dyn FnMut(usize, u64) + Send),
    ) -> Vec<Result<Vec<u8>, TransportError>> {
        match self {
            HostTransport::Null { .. } => fetches
                .first()
                .map(|_| Err(unavailable("downloadSegments")))
                .into_iter()
                .collect(),
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => t.download_segments(fetches, on_progress),
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => t.download_segments(fetches, on_progress),
        }
    }

    fn fetch_url(
        &mut self,
        url: &str,
        byte_length: u64,
        on_progress: &mut dyn FnMut(u64),
    ) -> Result<Vec<u8>, TransportError> {
        match self {
            HostTransport::Null { .. } => Err(unavailable("fetchUrl")),
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => t.fetch_url(url, byte_length, on_progress),
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => t.fetch_url(url, byte_length, on_progress),
        }
    }

    fn blob_upload(
        &mut self,
        blob_id: &str,
        bytes: &[u8],
        media_type: Option<&str>,
    ) -> Result<(), TransportError> {
        match self {
            HostTransport::Null { .. } => Err(unavailable("blobUpload")),
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => t.blob_upload(blob_id, bytes, media_type),
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => t.blob_upload(blob_id, bytes, media_type),
        }
    }

    fn blob_download(
        &mut self,
        blob_id: &str,
        byte_length: Option<u64>,
    ) -> Result<BlobDownload, TransportError> {
        match self {
            HostTransport::Null { .. } => Err(unavailable("blobDownload")),
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => t.blob_download(blob_id, byte_length),
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => t.blob_download(blob_id, byte_length),
        }
    }

    fn fetch_blob_url(
        &mut self,
        url: &str,
        byte_length: Option<u64>,
    ) -> Result<Vec<u8>, TransportError> {
        match self {
            HostTransport::Null { .. } => Err(unavailable("fetchBlobUrl")),
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => t.fetch_blob_url(url, byte_length),
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => t.fetch_blob_url(url, byte_length),
        }
    }

    fn blob_upload_grant(
        &mut self,
        blob_id: &str,
        byte_length: u64,
        media_type: Option<&str>,
    ) -> Result<BlobUploadGrant, TransportError> {
        match self {
            // No grant available ⇒ the client streams through the direct
            // upload endpoint (§5.9.3 capability, not fallback).
            HostTransport::Null { .. } => Ok(BlobUploadGrant::None),
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => t.blob_upload_grant(blob_id, byte_length, media_type),
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => t.blob_upload_grant(blob_id, byte_length, media_type),
        }
    }

    fn blob_put_url(
        &mut self,
        blob_id: &str,
        url: &str,
        bytes: &[u8],
        media_type: Option<&str>,
    ) -> Result<(), TransportError> {
        match self {
            HostTransport::Null { .. } => Err(unavailable("blobPutUrl")),
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => t.blob_put_url(blob_id, url, bytes, media_type),
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => t.blob_put_url(blob_id, url, bytes, media_type),
        }
    }

    fn realtime_connect(&mut self, client_id: &str) -> Result<(), TransportError> {
        match self {
            HostTransport::Null { .. } => Err(unavailable("realtimeConnect")),
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => t.realtime_connect(client_id),
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => t.realtime_connect(client_id),
        }
    }

    fn realtime_send(&mut self, text: &str) -> Result<(), TransportError> {
        match self {
            HostTransport::Null { .. } => Err(unavailable("realtimeSend")),
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => t.realtime_send(text),
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => t.realtime_send(text),
        }
    }

    fn realtime_close(&mut self) -> Result<(), TransportError> {
        match self {
            HostTransport::Null { .. } => Ok(()),
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => t.realtime_close(),
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => t.realtime_close(),
        }
    }

    fn round_deadline(&self) -> Option<std::time::Duration> {
        match self {
            HostTransport::Null { .. } => None,
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => t.round_deadline(),
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => t.round_deadline(),
        }
    }

    fn set_round_deadline(&mut self, deadline: Option<std::time::Instant>) {
        match self {
            HostTransport::Null { .. } => {}
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => t.set_round_deadline(deadline),
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => t.set_round_deadline(deadline),
        }
    }

    fn set_idle_bound(&mut self, bound: Option<std::time::Duration>) {
        match self {
            HostTransport::Null { .. } => {}
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => t.set_idle_bound(bound),
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => t.set_idle_bound(bound),
        }
    }

    fn set_client_id(&mut self, client_id: &str) {
        match self {
            HostTransport::Null { .. } => {}
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => t.set_client_id(client_id),
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => t.set_client_id(client_id),
        }
    }

    fn set_round(&mut self, attempt: Option<u64>) {
        match self {
            HostTransport::Null { .. } => {}
            #[cfg(feature = "native-transport")]
            HostTransport::Native(t) => t.set_round(attempt),
            #[cfg(feature = "local-authority")]
            HostTransport::Local(t) => t.set_round(attempt),
        }
    }

    #[cfg(feature = "local-authority")]
    fn open_local_authority(
        &mut self,
        schema: &serde_json::Value,
        replica_path: Option<&str>,
    ) -> Result<(), TransportError> {
        match self {
            HostTransport::Local(t) => t.open_local_authority(schema, replica_path),
            _ => Ok(()),
        }
    }

    #[cfg(feature = "local-authority")]
    fn local_authority_state(&self) -> Option<&'static str> {
        match self {
            HostTransport::Local(t) => t.local_authority_state(),
            _ => None,
        }
    }

    #[cfg(feature = "local-authority")]
    fn attach_local_authority(&mut self) -> Result<(), TransportError> {
        match self {
            HostTransport::Local(t) => t.attach_local_authority(),
            _ => Err(local_authority::unconfigured(
                "this transport has no local authority",
            )),
        }
    }

    #[cfg(feature = "local-authority")]
    fn abandon_local_authority_attach(&mut self) -> Result<(), TransportError> {
        match self {
            HostTransport::Local(t) => t.abandon_local_authority_attach(),
            _ => Err(local_authority::unconfigured(
                "this transport has no local authority",
            )),
        }
    }
}
