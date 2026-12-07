//! The real native HTTP + WS transport. HTTP via `ureq` (blocking, no
//! async runtime — matches the client's synchronous API); WS via
//! `tungstenite`, with a reader thread pushing inbound frames into the
//! shared `InboundBuffer`.
//!
//! Wire contract mirrors the reference HTTP+WS bindings (§1.1, §8.7):
//! `POST {baseUrl}/sync` (application/vnd.syncular.sync.v2, `X-Syncular-Scopes`
//! not needed here — the native app authenticates via its header source),
//! `GET {baseUrl}/segments/{id}`, `PUT/GET {baseUrl}/blobs/{id}`, and the
//! realtime socket at `{wsUrl}` (ws(s):// derived from baseUrl).

use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;

use super::{HeaderContext, HeaderSource, HeaderTarget, HostTransportPolicy, InboundBuffer};
use crate::TransportError;

use http::build_agent;
use ws::{derive_ws_url, RoundChannel, SocketSender};

mod http;
mod ws;

fn transfer_error(
    message: &'static str,
    cause_kind: &'static str,
    http_status: Option<u16>,
) -> TransportError {
    let mut details = serde_json::json!({ "causeKind": cause_kind });
    if let Some(status) = http_status {
        details["httpStatus"] = status.into();
    }
    let mut error = TransportError::new("transport.failed", message);
    error.details = Some(details);
    error
}

/// A configured deadline elapsed. `cause_kind` distinguishes the
/// per-request timeout from the whole-round deadline; `drive` is the §7.8
/// drive bound, which fails the call with `sync.idle_timeout` (the round
/// adds its details).
fn timeout_error(message: &'static str, cause_kind: &'static str) -> TransportError {
    if cause_kind == "drive" {
        return TransportError::new("sync.idle_timeout", message);
    }
    let mut error = TransportError::new("transport.timeout", message);
    error.details = Some(serde_json::json!({ "causeKind": cause_kind }));
    error
}

/// A 3xx was refused (either by policy or by exhausting the follow budget).
fn redirect_error(message: &'static str, http_status: Option<u16>) -> TransportError {
    let mut details = serde_json::json!({ "causeKind": "redirect" });
    if let Some(status) = http_status {
        details["httpStatus"] = status.into();
    }
    let mut error = TransportError::new("transport.redirect", message);
    error.details = Some(details);
    error
}

/// The `causeKind` of a body-read timeout, or `None` for another error,
/// classified through ureq's wrapping chain without formatting it:
/// `Error::into_io` boxes a non-io ureq error as `io::Error::other`, and
/// the gzip decoder re-wraps a plain io error as `Error::Decompress("gzip",
/// e)`. Direct, nested, and plain shapes all count. Only the round
/// deadline sets ureq's global timeout (`finish_request`), so a global
/// timeout is the round deadline's (§1.8).
/// Only the drive bound sets the per-read and per-write timeouts.
fn timeout_cause(error: &std::io::Error) -> Option<&'static str> {
    let ureq_error = error
        .get_ref()
        .and_then(|inner| inner.downcast_ref::<ureq::Error>());
    match ureq_error {
        Some(ureq::Error::Timeout(ureq::Timeout::Global)) => Some("round_deadline"),
        Some(ureq::Error::Timeout(ureq::Timeout::PerRead | ureq::Timeout::PerWrite)) => {
            Some("drive")
        }
        Some(ureq::Error::Timeout(_)) => Some("timeout"),
        Some(ureq::Error::Io(nested) | ureq::Error::Decompress(_, nested)) => timeout_cause(nested),
        _ => (error.kind() == std::io::ErrorKind::TimedOut).then_some("timeout"),
    }
}

fn io_err(message: &'static str, error: std::io::Error) -> TransportError {
    if let Some(cause) = timeout_cause(&error) {
        return timeout_error(message, cause);
    }
    let kind = match error.kind() {
        std::io::ErrorKind::ConnectionRefused
        | std::io::ErrorKind::ConnectionAborted
        | std::io::ErrorKind::ConnectionReset
        | std::io::ErrorKind::NotConnected => "connect",
        _ => "io",
    };
    transfer_error(message, kind, None)
}

pub struct NativeTransport {
    base_url: String,
    ws_url: String,
    /// The host's header source; `None` sends no host headers.
    pub headers: Option<HeaderSource>,
    /// The served client's id and the progress attempt of the round in
    /// flight, named in each header source read.
    client_id: String,
    round_attempt: Option<u64>,
    /// The base URL carries `user:pass@`, which ureq turns into request
    /// credentials; a request to it is credential bearing even without
    /// host headers.
    base_url_has_userinfo: bool,
    agent: ureq::Agent,
    policy: HostTransportPolicy,
    /// Absolute whole-round deadline scoped by `set_round_deadline` for
    /// one exchange; `None` outside a round or when the policy sets no
    /// round budget.
    round_deadline_at: Option<std::time::Instant>,
    /// §7.8 drive bound scoped by `set_idle_bound` for one exchange: no
    /// call may wait longer for a byte to move. `None` outside a drive.
    drive_bound: Option<Duration>,
    pub signed_urls: bool,
    pub inbound: Arc<InboundBuffer>,
    /// One I/O thread owns the socket; callers wait for their write to flush.
    outgoing: Option<Box<SocketSender>>,
    reader: Option<JoinHandle<()>>,
    reader_stop: Arc<AtomicBool>,
    /// §8.7 round rendezvous, shared with the reader thread.
    round: Arc<RoundChannel>,
}

impl NativeTransport {
    pub fn fork_round(&self) -> Self {
        Self {
            base_url: self.base_url.clone(),
            ws_url: self.ws_url.clone(),
            headers: self.headers.clone(),
            client_id: self.client_id.clone(),
            round_attempt: self.round_attempt,
            base_url_has_userinfo: self.base_url_has_userinfo,
            agent: self.agent.clone(),
            policy: self.policy.clone(),
            round_deadline_at: None,
            drive_bound: None,
            signed_urls: self.signed_urls,
            inbound: self.inbound.clone(),
            outgoing: self.outgoing.clone(),
            reader: None,
            reader_stop: self.reader_stop.clone(),
            round: self.round.clone(),
        }
    }

    pub fn new(
        base_url: &str,
        config: &serde_json::Value,
        notify: Option<Arc<dyn Fn() + Send + Sync>>,
    ) -> Result<Self, String> {
        let policy = HostTransportPolicy::from_config(config)?;
        Self::with_policy(base_url, config, policy, notify)
    }

    pub fn with_policy(
        base_url: &str,
        config: &serde_json::Value,
        policy: HostTransportPolicy,
        notify: Option<Arc<dyn Fn() + Send + Sync>>,
    ) -> Result<Self, String> {
        policy.validate()?;
        let ws_url = config
            .get("wsUrl")
            .and_then(|v| v.as_str())
            .map(str::to_owned)
            .unwrap_or_else(|| derive_ws_url(base_url));
        // ureq replays `user:pass@` as Basic auth, so a base URL with
        // userinfo is credential bearing even when no headers are set.
        let base_url_has_userinfo = url::Url::parse(base_url)
            .map(|url| !url.username().is_empty() || url.password().is_some())
            .unwrap_or(false);
        Ok(NativeTransport {
            base_url: base_url.trim_end_matches('/').to_owned(),
            ws_url,
            headers: None,
            client_id: String::new(),
            round_attempt: None,
            base_url_has_userinfo,
            agent: build_agent(&policy),
            policy,
            round_deadline_at: None,
            drive_bound: None,
            signed_urls: false,
            inbound: Arc::new(match notify {
                Some(notify) => InboundBuffer::with_notify(notify),
                None => InboundBuffer::default(),
            }),
            outgoing: None,
            reader: None,
            reader_stop: Arc::new(AtomicBool::new(false)),
            round: Arc::new(RoundChannel::default()),
        })
    }

    /// Replace the policy for subsequent calls; an invalid policy is
    /// rejected and the current policy stays in force. The agent is
    /// rebuilt so the new redirect ceiling and timeout defaults apply.
    pub fn set_policy(&mut self, policy: HostTransportPolicy) -> Result<(), String> {
        policy.validate()?;
        self.agent = build_agent(&policy);
        self.policy = policy;
        Ok(())
    }

    pub fn round_deadline(&self) -> Option<Duration> {
        self.policy.round_deadline
    }

    pub fn set_round_deadline(&mut self, deadline: Option<std::time::Instant>) {
        self.round_deadline_at = deadline;
    }

    /// What remains of the whole-round deadline, or `None` without one.
    /// Fails before any network I/O once the deadline has passed. The
    /// per-request bound is not part of this: it restarts on every byte
    /// (see [`IdleConnector`]).
    fn round_remaining(&self) -> Result<Option<Duration>, TransportError> {
        match self.round_deadline_at {
            Some(deadline) => deadline
                .checked_duration_since(std::time::Instant::now())
                .map(Some)
                .ok_or_else(|| timeout_error("sync round deadline exceeded", "round_deadline")),
            None => Ok(None),
        }
    }

    /// Run one host-authenticated request through the header source,
    /// in the context of this transport's client and round (one resend
    /// after a 401). Without a source the request carries no host
    /// headers and is not resent.
    fn authenticated<T>(
        &self,
        target: HeaderTarget,
        mut send: impl FnMut(&[(String, String)]) -> Result<T, TransportError>,
    ) -> Result<T, TransportError> {
        match &self.headers {
            Some(source) => source.authenticated(
                &HeaderContext {
                    client_id: self.client_id.clone(),
                    round: self.round_attempt,
                    target,
                },
                send,
            ),
            None => send(&[]),
        }
    }
}
