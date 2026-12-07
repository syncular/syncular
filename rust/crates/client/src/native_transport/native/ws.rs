use std::io::{self, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use polling::{Event, Events, Poller};
use tungstenite::stream::MaybeTlsStream;
use tungstenite::Message;

use super::{io_err, redirect_error, timeout_error, transfer_error, HeaderTarget, NativeTransport};
use crate::native_transport::{Inbound, RealtimeReceiptKind, RedirectPolicy};
use crate::{RealtimeRound, RoundInbound, TransportError};

#[cfg(test)]
mod establishment_tests;
#[cfg(test)]
mod round_tests;

// Unregister before the cloned socket handle is closed, including on unwind.
struct SocketRegistration {
    poller: Arc<Poller>,
    stream: TcpStream,
}

impl Drop for SocketRegistration {
    fn drop(&mut self) {
        let _ = self.poller.delete(&self.stream);
    }
}

#[derive(Clone)]
pub(super) struct SocketSender {
    queue: mpsc::SyncSender<Outgoing>,
    poller: Arc<Poller>,
}

struct Outgoing {
    message: Message,
    completed: mpsc::Sender<Result<(), TransportError>>,
}

/// How long a socket round tolerates silence: no inbound byte of the
/// response, or no outbound request chunk flushed, for this long fails the
/// round (§1.8). The bound restarts on every chunk of progress, so a slow
/// link that keeps delivering never trips it; the host's whole-round
/// deadline is the only ceiling on total transfer time.
const ROUND_IDLE_TIMEOUT: Duration = Duration::from_secs(30);
/// Largest `0x01` chunk of a request. Each chunk's flush is one unit of
/// outbound progress; chunk boundaries carry no meaning (§8.7).
const REQUEST_CHUNK_BYTES: usize = 64 * 1024;

/// The bound that ends a socket round first.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Expiry {
    /// The fixed socket silence bound (§1.8).
    Silence,
    /// The §7.8 drive bound, which also restarts on progress.
    Drive,
    /// The host's absolute whole-round deadline.
    Ceiling,
}

/// When a round with `last_progress`, a silence bound `idle` and an
/// optional drive bound expires, and which bound binds. The host's
/// whole-round `ceiling` is absolute.
fn round_expiry(
    last_progress: Instant,
    idle: Duration,
    drive: Option<Duration>,
    ceiling: Option<Instant>,
) -> (Instant, Expiry) {
    let mut expiry = (last_progress + idle, Expiry::Silence);
    if let Some(at) = drive.and_then(|drive| last_progress.checked_add(drive)) {
        if at < expiry.0 {
            expiry = (at, Expiry::Drive);
        }
    }
    match ceiling {
        Some(ceiling) if ceiling < expiry.0 => (ceiling, Expiry::Ceiling),
        _ => expiry,
    }
}
/// The §8.7 round rendezvous shared between the reader thread (which
/// demuxes inbound `0x01` chunks into the round via [`RealtimeRound`]) and
/// `realtime_sync` (which begins the round, sends the request, and blocks
/// here for the reassembled response). The transport-agnostic framing
/// logic lives in [`RealtimeRound`] (the lean client crate, shared with
/// the Tauri plugin); this struct is just the thread rendezvous.
#[derive(Default)]
pub(super) struct RoundChannel {
    state: Mutex<RoundState>,
    ready: Condvar,
}

#[derive(Default)]
struct RoundState {
    round: RealtimeRound,
    /// When the round last moved: its request was framed, a request chunk
    /// flushed, or a response chunk arrived.
    last_progress: Option<Instant>,
    /// The connection ended; no round can ever complete on it.
    lost: bool,
    /// The completed round outcome, taken by `realtime_sync` once set.
    outcome: Option<Result<Vec<u8>, TransportError>>,
}

impl RoundChannel {
    /// Begin a round: frame the request (`0x01` tag + envelope) for the
    /// socket and mark it in flight. Errors if one is already in flight
    /// (§8.7 one-in-flight, enforced client-side).
    fn begin(&self, request: &[u8]) -> Result<Vec<u8>, TransportError> {
        let mut state = self.state.lock().expect("round lock");
        state.outcome = None;
        let framed = state.round.begin(request)?;
        state.last_progress = Some(Instant::now());
        Ok(framed)
    }

    /// Record that a request chunk flushed.
    fn progressed(&self) {
        self.state.lock().expect("round lock").last_progress = Some(Instant::now());
    }

    /// Whether the connection already ended. The reader thread publishes
    /// `Inbound::Disconnected` itself in that case.
    fn lost(&self) -> bool {
        self.state.lock().expect("round lock").lost
    }

    /// Route one inbound binary frame from the reader thread. Returns the
    /// delta payload to enqueue on the inbound buffer, if any; a completed
    /// or failed round is stored and the waiting `realtime_sync` woken.
    fn route_binary(&self, frame: &[u8]) -> Option<Vec<u8>> {
        let mut state = self.state.lock().expect("round lock");
        match state.round.route_binary(frame) {
            Ok(RoundInbound::Delta(body)) => Some(body),
            Ok(RoundInbound::RoundProgress) => {
                state.last_progress = Some(Instant::now());
                None
            }
            Ok(RoundInbound::Ignored) => None,
            Ok(RoundInbound::RoundComplete(bytes)) => {
                state.outcome = Some(Ok(bytes));
                self.ready.notify_all();
                None
            }
            Err(error) => {
                state.outcome = Some(Err(error));
                self.ready.notify_all();
                None
            }
        }
    }

    /// Fail any in-flight round (socket dropped) and wake the waiter.
    fn fail_in_flight(&self, error: TransportError) {
        let mut state = self.state.lock().expect("round lock");
        state.lost = true;
        if state.round.in_flight() && state.outcome.is_none() {
            state.round.abort();
            state.outcome = Some(Err(error));
            self.ready.notify_all();
        }
    }

    /// Block until the round completes, fails, goes `idle` or the `drive`
    /// bound without progress, or reaches the host's whole-round `ceiling`.
    fn wait(
        &self,
        ceiling: Option<Instant>,
        idle: Duration,
        drive: Option<Duration>,
    ) -> Result<Vec<u8>, TransportError> {
        let mut state = self.state.lock().expect("round lock");
        while state.outcome.is_none() {
            let (deadline, expiry) = round_expiry(
                state.last_progress.unwrap_or_else(Instant::now),
                idle,
                drive,
                ceiling,
            );
            let now = Instant::now();
            if now >= deadline {
                state.round.abort();
                return Err(match expiry {
                    Expiry::Ceiling => {
                        timeout_error("sync round deadline exceeded", "round_deadline")
                    }
                    Expiry::Drive => timeout_error("realtime sync round made no progress", "drive"),
                    Expiry::Silence => TransportError::new(
                        "sync.transport_failed",
                        "realtime sync round made no progress (§8.7)",
                    ),
                });
            }
            let (guard, _timeout) = self
                .ready
                .wait_timeout(state, deadline - now)
                .expect("round wait");
            state = guard;
        }
        state.outcome.take().expect("outcome present")
    }
}

pub(super) fn ws_err(message: &'static str, error: tungstenite::Error) -> TransportError {
    match error {
        tungstenite::Error::Io(error) => io_err(message, error),
        tungstenite::Error::Tls(_) => transfer_error(message, "tls", None),
        // A 3xx that reached the caller was refused (the policy denies
        // redirects or the handshake request is credential bearing).
        tungstenite::Error::Http(response) if response.status().is_redirection() => {
            redirect_error(message, Some(response.status().as_u16()))
        }
        tungstenite::Error::Http(response) => {
            transfer_error(message, "status", Some(response.status().as_u16()))
        }
        tungstenite::Error::Url(_) | tungstenite::Error::HttpFormat(_) => {
            transfer_error(message, "request", None)
        }
        _ => transfer_error(message, "protocol", None),
    }
}

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

fn remaining(deadline: Instant) -> io::Result<Duration> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|left| !left.is_zero())
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::TimedOut,
                "websocket establishment deadline exceeded",
            )
        })
}

struct EstablishingStream {
    socket: TcpStream,
    deadline: Option<Instant>,
}

impl EstablishingStream {
    fn timeout(&self) -> io::Result<Option<Duration>> {
        self.deadline.map(remaining).transpose()
    }
    fn established(&mut self) -> io::Result<TcpStream> {
        self.deadline = None;
        self.socket.set_read_timeout(None)?;
        self.socket.set_write_timeout(None)?;
        self.socket.try_clone()
    }
}

fn establishment_io<T>(result: io::Result<T>, establishing: bool) -> io::Result<T> {
    result.map_err(|error| {
        if establishing
            && matches!(
                error.kind(),
                io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
            )
        {
            io::Error::new(
                io::ErrorKind::TimedOut,
                "websocket establishment deadline exceeded",
            )
        } else {
            error
        }
    })
}

impl Read for EstablishingStream {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        if self.deadline.is_some() {
            self.socket.set_read_timeout(self.timeout()?)?;
        }
        establishment_io(self.socket.read(bytes), self.deadline.is_some())
    }
}
impl Write for EstablishingStream {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.deadline.is_some() {
            self.socket.set_write_timeout(self.timeout()?)?;
        }
        establishment_io(self.socket.write(bytes), self.deadline.is_some())
    }
    fn flush(&mut self) -> io::Result<()> {
        if self.deadline.is_some() {
            self.socket.set_write_timeout(self.timeout()?)?;
        }
        establishment_io(self.socket.flush(), self.deadline.is_some())
    }
}

fn connect_websocket(
    request: tungstenite::handshake::client::Request,
    deadline: Instant,
) -> Result<tungstenite::WebSocket<MaybeTlsStream<EstablishingStream>>, TransportError> {
    let host = request
        .uri()
        .host()
        .ok_or_else(|| transfer_error("realtime URL invalid", "request", None))?;
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let port = match request.uri().scheme_str() {
        Some("ws") => request.uri().port_u16().unwrap_or(80),
        Some("wss") => request.uri().port_u16().unwrap_or(443),
        _ => return Err(transfer_error("realtime URL invalid", "request", None)),
    };
    // System DNS has no cancellable deadline. Only resolution runs here:
    // a late result cannot open a socket or issue an authenticated request.
    let host = host.to_owned();
    let (resolved, addresses) = mpsc::sync_channel(1);
    std::thread::Builder::new()
        .name("syncular-dns".to_owned())
        .spawn(move || {
            let result = (host.as_str(), port)
                .to_socket_addrs()
                .map(|items| items.collect::<Vec<_>>());
            let _ = resolved.send(result);
        })
        .map_err(|e| io_err("realtime DNS failed", e))?;
    let addresses = addresses
        .recv_timeout(remaining(deadline).map_err(|e| io_err("realtime DNS failed", e))?)
        .map_err(|e| match e {
            mpsc::RecvTimeoutError::Timeout => timeout_error("realtime DNS timed out", "timeout"),
            mpsc::RecvTimeoutError::Disconnected => {
                transfer_error("realtime DNS failed", "io", None)
            }
        })?
        .map_err(|e| io_err("realtime DNS failed", e))?;
    let mut last_error = io::Error::new(io::ErrorKind::NotFound, "DNS returned no addresses");
    let mut socket = None;
    for address in addresses {
        match TcpStream::connect_timeout(
            &address,
            remaining(deadline).map_err(|e| io_err("realtime TCP connect failed", e))?,
        ) {
            Ok(stream) => {
                socket = Some(stream);
                break;
            }
            Err(error) => last_error = error,
        }
    }
    let socket = socket.ok_or_else(|| io_err("realtime TCP connect failed", last_error))?;
    socket
        .set_nodelay(true)
        .map_err(|e| io_err("realtime TCP connect failed", e))?;
    let stream = EstablishingStream {
        socket,
        deadline: Some(deadline),
    };
    // Same pinned rustls / WebPKI connector, certificate and hostname checks.
    // Redirects are errors: credentials stay bound to the configured endpoint.
    let (ws, _) =
        tungstenite::client_tls_with_config(request, stream, None, None).map_err(|e| match e {
            tungstenite::HandshakeError::Failure(error) => {
                ws_err("realtime connection failed", error)
            }
            // The establishment socket is blocking with a deadline, so the
            // handshake cannot report an interrupted (would-block) state.
            tungstenite::HandshakeError::Interrupted(_) => {
                transfer_error("realtime connection failed", "protocol", None)
            }
        })?;
    remaining(deadline).map_err(|e| io_err("realtime connection failed", e))?;
    Ok(ws)
}

/// Nonblocking I/O needs a readiness notification before it can continue.
fn is_would_block(e: &tungstenite::Error) -> bool {
    matches!(
        e,
        tungstenite::Error::Io(io) if matches!(
            io.kind(),
            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
        )
    )
}

pub(super) fn derive_ws_url(base_url: &str) -> String {
    // {scheme}://host/path → ws(s)://host/path/realtime — the reference
    // realtime endpoint sits alongside /sync under the mount (§8.7).
    let ws = if let Some(rest) = base_url.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = base_url.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        base_url.to_owned()
    };
    let trimmed = ws.trim_end_matches('/');
    format!("{trimmed}/realtime")
}

impl NativeTransport {
    pub fn shutdown(&mut self) {
        self.reader_stop.store(true, Ordering::SeqCst);
        // Wake any `realtime_sync` blocked on a round: the socket is going
        // away, so the round can never complete (§8.7 mid-round drop).
        self.round.fail_in_flight(TransportError::new(
            "sync.transport_failed",
            "realtime disconnected mid-round (§8.7)",
        ));
        if let Some(outgoing) = &self.outgoing {
            let _ = outgoing.poller.notify();
        }
        if let Some(handle) = self.reader.take() {
            let _ = handle.join();
        }
        self.outgoing = None;
    }

    pub(super) fn send_message(&mut self, message: Message) -> Result<(), TransportError> {
        // The whole-round deadline and the drive bound bound the write wait
        // too: intersect them with the socket's own ceiling and report the
        // bound that elapsed. The per-request HTTP deadline does not apply to a
        // socket send.
        let now = Instant::now();
        let (deadline, expiry) = round_expiry(
            now,
            ROUND_IDLE_TIMEOUT,
            self.drive_bound,
            self.round_deadline_at,
        );
        // The round is already spent: refuse before queuing the frame so a
        // later send cannot deliver it.
        if deadline <= now {
            return Err(timeout_error("realtime send timed out", "round_deadline"));
        }
        let wait = deadline - now;
        let result = (|| {
            let Some(outgoing) = &self.outgoing else {
                return Err(TransportError::new(
                    "transport.failed",
                    "realtime not connected",
                ));
            };
            let (completed, result) = mpsc::channel();
            outgoing
                .queue
                .try_send(Outgoing { message, completed })
                .map_err(|_| {
                    TransportError::new("transport.failed", "realtime send queue unavailable")
                })?;
            outgoing
                .poller
                .notify()
                .map_err(|e| io_err("realtime wake failed", e))?;
            result.recv_timeout(wait).map_err(|_| match expiry {
                Expiry::Ceiling => timeout_error("realtime send timed out", "round_deadline"),
                Expiry::Drive => timeout_error("realtime send timed out", "drive"),
                Expiry::Silence => {
                    TransportError::new("transport.failed", "realtime send did not complete")
                }
            })?
        })();
        // A failed/timed-out write must not remain eligible for delivery
        // behind a later command on the same connection.
        if let Err(error) = &result {
            // Record the typed failure first: `shutdown` fails an
            // in-flight round with the generic mid-round loss, and the
            // first recorded outcome wins.
            self.round.fail_in_flight(error.clone());
            self.shutdown();
            // Some callers (delta acknowledgement) intentionally ignore a
            // send error. It still invalidates the connection for the host.
            self.inbound.push(Inbound::Disconnected(error.clone()));
        }
        result
    }

    pub(super) fn realtime_sync(&mut self, request: &[u8]) -> Result<Vec<u8>, TransportError> {
        // §8.7 socket round: send the request as a `0x01`-tagged chunk on
        // the connected socket and block for the reassembled response
        // stream (the reader thread demuxes `0x01` chunks to END, routing
        // any `0x00` delta / text that interleaves to the inbound queue).
        // When no socket is connected this is the client's "not connected"
        // path — the caller (client core) only calls `realtime_sync` while
        // `realtime_connected`, and connect established the socket; a
        // missing socket here means the round rides HTTP instead (same
        // rule as the TS client: `POST /sync` when the socket is absent).
        if self.outgoing.is_none() {
            return self.post_sync("/sync", request);
        }
        self.round_remaining()?;
        let framed = self.round.begin(request)?;
        let (tag, body) = framed.split_first().expect("framed request carries a tag");
        for chunk in body.chunks(REQUEST_CHUNK_BYTES) {
            let mut message = Vec::with_capacity(chunk.len() + 1);
            message.push(*tag);
            message.extend_from_slice(chunk);
            if let Err(error) = self.send_message(Message::Binary(message.into())) {
                self.round.fail_in_flight(error);
                break;
            }
            self.round.progressed();
        }
        let outcome = self
            .round
            .wait(self.round_deadline_at, ROUND_IDLE_TIMEOUT, self.drive_bound);
        // A round that ends without its response END leaves the rest of
        // that response in flight on the socket, and the next round would
        // read it as its own (§8.7). Close the connection and report the
        // loss; the reader thread already did both when the peer ended it.
        if let Err(error) = &outcome {
            if !self.round.lost() {
                self.shutdown();
                self.inbound.push(Inbound::Disconnected(error.clone()));
            }
        }
        outcome
    }

    pub(super) fn realtime_connect(&mut self, client_id: &str) -> Result<(), TransportError> {
        if self.outgoing.is_some() {
            if self.reader_stop.load(Ordering::SeqCst)
                || self
                    .reader
                    .as_ref()
                    .is_some_and(|reader| reader.is_finished())
            {
                self.shutdown();
            } else {
                return Ok(());
            }
        }
        // Build the client request VIA `IntoClientRequest` so tungstenite
        // fills the mandatory handshake headers (Host / Connection /
        // Upgrade / Sec-WebSocket-Version / Sec-WebSocket-Key); a
        // hand-built `http::Request` is taken as-is and would omit them.
        // Then layer the header source's auth/actor headers on top; a
        // handshake answered 401 reads the source again and retries once.
        use tungstenite::client::IntoClientRequest;
        let mut url = url::Url::parse(&self.ws_url)
            .map_err(|_| transfer_error("realtime URL invalid", "request", None))?;
        let retained_query: Vec<(String, String)> = url
            .query_pairs()
            .filter(|(key, _)| key != "clientId")
            .map(|(key, value)| (key.into_owned(), value.into_owned()))
            .collect();
        url.set_query(None);
        url.query_pairs_mut()
            .extend_pairs(retained_query)
            .append_pair("clientId", client_id);
        // The bounded establishment never follows a redirect, so a transport configured with
        // `RedirectPolicy::Follow` fails here instead of having the policy silently ignored.
        if self.policy.redirects == RedirectPolicy::Follow {
            return Err(redirect_error(
                "realtime establishment does not follow redirects",
                None,
            ));
        }
        let mut ws = self.authenticated(HeaderTarget::Realtime, |headers| {
            let mut request = url
                .as_str()
                .into_client_request()
                .map_err(|error| ws_err("realtime request failed", error))?;
            let out = request.headers_mut();
            for (k, v) in headers {
                if let (Ok(name), Ok(value)) = (
                    tungstenite::http::HeaderName::try_from(k.as_str()),
                    tungstenite::http::HeaderValue::try_from(v.as_str()),
                ) {
                    out.insert(name, value);
                }
            }
            connect_websocket(request, Instant::now() + CONNECT_TIMEOUT)
        })?;
        let stream = match ws.get_mut() {
            MaybeTlsStream::Plain(stream) => stream.established(),
            MaybeTlsStream::Rustls(stream) => stream.get_mut().established(),
            _ => {
                return Err(TransportError::new(
                    "transport.failed",
                    "unsupported websocket stream",
                ))
            }
        }
        .map_err(|e| io_err("realtime clone failed", e))?;
        stream
            .set_nonblocking(true)
            .map_err(|e| io_err("realtime nonblocking failed", e))?;
        let poller = Arc::new(Poller::new().map_err(|e| io_err("realtime poller failed", e))?);
        // SAFETY: SocketRegistration owns this handle and unregisters it before drop.
        unsafe { poller.add(&stream, Event::readable(0)) }
            .map_err(|e| io_err("realtime register failed", e))?;
        let registration = SocketRegistration {
            poller: Arc::clone(&poller),
            stream,
        };
        let (outgoing, queued) = mpsc::sync_channel::<Outgoing>(1);
        self.outgoing = Some(Box::new(SocketSender {
            queue: outgoing,
            poller,
        }));
        self.reader_stop = Arc::new(AtomicBool::new(false));
        self.round = Arc::new(RoundChannel::default());
        let inbound = Arc::clone(&self.inbound);
        let stop = Arc::clone(&self.reader_stop);
        let round = Arc::clone(&self.round);
        // §8.5: the connection's first heartbeat arms the watchdog; once
        // armed, any inbound frame proves the socket and twice the
        // heartbeat interval of silence loses it. A server that sends no
        // heartbeats never arms it.
        let silence = 2 * self
            .policy
            .realtime_heartbeat
            .unwrap_or(Duration::from_secs(30));
        self.reader = Some(std::thread::spawn(move || {
            let mut events = Events::new();
            let mut pending: Option<mpsc::Sender<Result<(), TransportError>>> = None;
            let mut heard: Option<Instant> = None;
            let failure = 'io: loop {
                if stop.load(Ordering::SeqCst) {
                    let _ = ws.close(None);
                    let _ = ws.flush();
                    break TransportError::new(
                        "sync.transport_failed",
                        "realtime disconnected mid-round (§8.7)",
                    );
                }
                if pending.is_none() {
                    if let Ok(outgoing) = queued.try_recv() {
                        pending = Some(outgoing.completed);
                        // WouldBlock retains the frame in tungstenite's write buffer.
                        if let Err(error) = ws.write(outgoing.message) {
                            if !is_would_block(&error) {
                                break ws_err("realtime write failed", error);
                            }
                        }
                    }
                }
                // Bound receive work so a continuously readable peer cannot starve sends.
                let mut drained = false;
                for _ in 0..64 {
                    let received = ws.read();
                    if let Ok(message) = &received {
                        let armed = heard.is_some()
                            || matches!(message, Message::Text(text)
                                if serde_json::from_str::<serde_json::Value>(text)
                                    .is_ok_and(|event| event["event"] == "heartbeat"));
                        if armed {
                            heard = Some(Instant::now());
                        }
                        let kind = match message {
                            Message::Text(_) => Some(RealtimeReceiptKind::Text),
                            Message::Binary(bytes) => Some(match bytes.first() {
                                Some(&crate::REALTIME_TAG_DELTA) => RealtimeReceiptKind::Delta,
                                Some(&crate::REALTIME_TAG_ROUND) => RealtimeReceiptKind::Round,
                                _ => RealtimeReceiptKind::OtherBinary,
                            }),
                            Message::Ping(_) => Some(RealtimeReceiptKind::Ping),
                            Message::Pong(_) => Some(RealtimeReceiptKind::Pong),
                            Message::Close(_) => Some(RealtimeReceiptKind::Close),
                            Message::Frame(_) => None,
                        };
                        if let Some(kind) = kind {
                            let bytes = match message {
                                Message::Close(Some(close)) => 2 + close.reason.len(),
                                _ => message.len(),
                            };
                            inbound.observe(kind, bytes);
                        }
                    }
                    match received {
                        Ok(Message::Text(text)) => inbound.push(Inbound::Text(text.to_string())),
                        Ok(Message::Binary(bytes)) => {
                            if let Some(delta) = round.route_binary(&bytes) {
                                inbound.push(Inbound::Binary(delta));
                            }
                        }
                        Err(error) if is_would_block(&error) => {
                            drained = true;
                            break;
                        }
                        Ok(Message::Close(_)) => {
                            let _ = ws.flush();
                            break 'io TransportError::new(
                                "sync.transport_failed",
                                "realtime disconnected mid-round (§8.7)",
                            );
                        }
                        Err(_) => {
                            break 'io TransportError::new(
                                "sync.transport_failed",
                                "realtime disconnected mid-round (§8.7)",
                            );
                        }
                        Ok(_) => {}
                    }
                    // A host that does not drain loses the socket instead
                    // of growing the buffer (§8.8).
                    if inbound.overflowed() {
                        let _ = ws.close(None);
                        let _ = ws.flush();
                        let mut error = TransportError::new(
                            "transport.failed",
                            "realtime inbound buffer is full",
                        );
                        error.details = Some(serde_json::json!({
                            "causeKind": "inbound_overflow",
                            "limit": crate::native_transport::INBOUND_BUFFER_LIMIT_BYTES,
                        }));
                        break 'io error;
                    }
                }
                let interest = match ws.flush() {
                    Ok(()) => {
                        if let Some(completed) = pending.take() {
                            let _ = completed.send(Ok(()));
                        }
                        Event::readable(0)
                    }
                    Err(error) if is_would_block(&error) => Event::all(0),
                    Err(error) => break ws_err("realtime flush failed", error),
                };
                if !drained {
                    continue;
                }
                if let Err(error) = registration.poller.modify(&registration.stream, interest) {
                    break io_err("realtime rearm failed", error);
                }
                let wait =
                    heard.map(|heard| (heard + silence).saturating_duration_since(Instant::now()));
                if wait.is_some_and(|wait| wait.is_zero()) {
                    break timeout_error("realtime heartbeat missed", "heartbeat");
                }
                events.clear();
                if let Err(error) = registration.poller.wait(&mut events, wait) {
                    if error.kind() != std::io::ErrorKind::Interrupted {
                        break io_err("realtime wait failed", error);
                    }
                }
            };
            // Publish before waking a round/send waiter: the host must
            // drain this old connection's event before it can reconnect.
            // An idle close has no round waiter at all. Explicit shutdown
            // is owned by its caller and must not leave a stale close.
            if !stop.load(Ordering::SeqCst) {
                inbound.push(Inbound::Disconnected(failure.clone()));
            }
            if let Some(completed) = pending {
                let _ = completed.send(Err(failure.clone()));
            }
            while let Ok(outgoing) = queued.try_recv() {
                let _ = outgoing.completed.send(Err(failure.clone()));
            }
            round.fail_in_flight(failure);
        }));
        Ok(())
    }
}
