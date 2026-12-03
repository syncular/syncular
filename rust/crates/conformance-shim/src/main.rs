//! Conformance ClientDriver shim (stage 2 of the Rust POC).
//!
//! Speaks the conformance driver protocol over stdio as JSON lines — one
//! request, one response — around one `syncular_client::SyncClient`
//! instance (spawned per `ClientInstance`), plus the ssp2 codec surface
//! for the golden-vector stage.
//!
//! The command surface (the `method → result` dispatch) lives in the shared
//! `syncular-command` crate so the FFI native core runs the SAME router — the
//! shim is what conformance-locks it. This binary owns only the stdio host:
//! the transport inversion (the harness holds the sync/segment/realtime
//! endpoints), realtime notification draining, and deferred-request ordering.
//!
//! Framing (all lines are single JSON documents; bytes travel as
//! `{"$bytes": "<lowercase hex>"}`):
//!
//! - host → shim request: `{"id": n, "method": "...", "params": {...}}`
//! - host → shim notification: `{"method": "realtimeText"|"realtimeBinary", "params": {...}}`
//! - shim → host response: `{"id": n, "result": ...}` or
//!   `{"id": n, "error": {"code": ..., "message": ...}}`
//! - shim → host request (the transport inversion — the harness owns the
//!   sync/downloadSegment/realtime endpoints):
//!   `{"id": "t<n>", "method": "sync"|"downloadSegment"|"realtimeConnect"|
//!   "realtimeSend"|"realtimeClose", "params": {...}}`
//! - host → shim response: same response shape, echoing the "t<n>" id.
//!
//! Header source (create `"auth": true`, which needs `nowMs`): every
//! host-authenticated transport request (`sync`, `downloadSegment`,
//! `blobUpload`, `blobDownload`, `blobUploadGrant`, `realtimeConnect`)
//! carries `"headers": {lowercase name: value}`, read through the shared Rust
//! `HeaderSource` and `HeaderQuestions` the FFI uses. Each read sends the
//! notification `{"method": "headersNeeded", "params": {"requestId": n,
//! "rejected": {..} | null, "clientId": "..", "round": n | null, "target":
//! "sync" | "segment" | "blob" | "realtime"}}` and blocks until the harness calls
//! `provideHeaders` with `requestId` and the FFI header answer in `headers`.
//! A refusal
//! whose error carries `details.httpStatus` 401 reads the source again with
//! the refused headers and resends once. The bound counts on the pinned client
//! clock, which `setClock` `{"nowMs": n}` moves. A stdin reader thread answers
//! `provideHeaders` and `setClock` on arrival, because the main thread may be
//! blocked on a question; every other line reaches the main loop in order.
//!
//! A shim process hosts either a client or one §12 local authority
//! (`localAuthority*` methods). Attach and abandon reach the remote server through
//! the same `sync` callback the client transport uses.
//!
//! Nested callbacks work because ids are direction-local and the shim keeps
//! reading (and queueing realtime notifications) while it waits for the
//! response to its own transport request.

use std::collections::VecDeque;
use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{mpsc, Arc, Mutex};

use serde_json::{json, Map, Value};
use syncular_authority::{AuthorityError, AuthorityState, LocalAuthority, Retention};
use syncular_client::native_transport::{
    HeaderContext, HeaderQuestions, HeaderSource, HeaderTarget,
};
use syncular_client::{
    BlobDownload, BlobUploadGrant, SegmentRequest, SyncClient, Transport, TransportError,
};
use syncular_command::{
    bytes_value, dispatch, error_envelope, value_bytes, CommandError, CreateEffects,
};

enum Incoming {
    Request {
        id: Value,
        method: String,
        params: Value,
    },
    Notification {
        method: String,
        params: Value,
    },
    Response {
        id: Value,
        result: Option<Value>,
        error: Option<Value>,
    },
}

enum RtEvent {
    Text(String),
    Binary(Vec<u8>),
}

/// The header questions of an `auth` client and the pinned clock their
/// bound counts on, shared with the stdin reader thread.
struct ShimAuth {
    questions: Arc<HeaderQuestions>,
    clock: Arc<AtomicI64>,
}

struct HostIo {
    /// Lines from the stdin reader thread, minus the ones it answers itself.
    lines: mpsc::Receiver<String>,
    auth: Arc<Mutex<Option<ShimAuth>>>,
    /// The header source of an `auth` client.
    headers: Option<HeaderSource>,
    next_id: u64,
    rt_queue: VecDeque<RtEvent>,
    /// Driver requests that arrived while a transport call was in flight
    /// (the harness may issue the next driver call as soon as a seam
    /// observation resolves); replayed by the main loop in order.
    deferred: VecDeque<(Value, String, Value)>,
    /// §5.4 capability of the harness endpoints (create `signedUrls`).
    signed_urls: bool,
    /// The pinned client clock and create `syncClockStepMs`: every sync
    /// request advances it by the step (§7.8 drive deadline scenarios).
    clock_step: Option<(Arc<AtomicI64>, i64)>,
    /// The created client's id and the progress attempt of the round in
    /// flight, named in each header question.
    client_id: String,
    round: Option<u64>,
}

impl HostIo {
    fn new() -> Self {
        let auth = Arc::new(Mutex::new(None::<ShimAuth>));
        let reader_auth = auth.clone();
        let (forward, lines) = mpsc::channel();
        std::thread::spawn(move || {
            for line in std::io::stdin().lock().lines() {
                let Ok(line) = line else { break };
                let request = serde_json::from_str::<Value>(line.trim()).ok();
                let answer = request.as_ref().and_then(|request| {
                    let method = request.get("method")?.as_str()?;
                    let id = request.get("id")?;
                    let params = request.get("params").unwrap_or(&Value::Null);
                    let auth = reader_auth.lock().expect("shim auth lock");
                    let result = match (method, auth.as_ref()) {
                        ("provideHeaders" | "setClock", None) => Err(CommandError::new(
                            "harness.invalid_request",
                            "provideHeaders and setClock need a client created with auth",
                        )),
                        ("provideHeaders", Some(auth)) => {
                            match params.get("requestId").and_then(Value::as_u64) {
                                Some(request_id) => auth
                                    .questions
                                    .provide(
                                        request_id,
                                        params.get("headers").unwrap_or(&Value::Null),
                                    )
                                    .map(|()| json!({}))
                                    .map_err(|error| CommandError::new(error.code, error.message)),
                                None => Err(CommandError::new(
                                    "harness.invalid_request",
                                    "provideHeaders.requestId is required",
                                )),
                            }
                        }
                        ("setClock", Some(auth)) => {
                            match params.get("nowMs").and_then(Value::as_i64) {
                                Some(now_ms) => {
                                    auth.clock.store(now_ms, Ordering::SeqCst);
                                    auth.questions.recheck();
                                    Ok(json!({}))
                                }
                                None => Err(CommandError::new(
                                    "harness.invalid_request",
                                    "setClock.nowMs is required",
                                )),
                            }
                        }
                        _ => return None,
                    };
                    Some(match result {
                        Ok(value) => json!({ "id": id, "result": value }),
                        Err(error) => json!({ "id": id, "error": error_envelope(error) }),
                    })
                });
                match answer {
                    Some(answer) => write_line(&answer),
                    None => {
                        if forward.send(line).is_err() {
                            break;
                        }
                    }
                }
            }
        });
        HostIo {
            lines,
            auth,
            headers: None,
            next_id: 0,
            rt_queue: VecDeque::new(),
            deferred: VecDeque::new(),
            signed_urls: false,
            clock_step: None,
            client_id: String::new(),
            round: None,
        }
    }

    fn write_line(&mut self, value: &Value) {
        write_line(value);
    }

    /// Install (or with `false`, remove) the header source of a created
    /// client. Closing the previous questions fails a stale read.
    fn set_auth(&mut self, on: bool, clock: Option<Arc<AtomicI64>>) -> Result<(), CommandError> {
        let mut auth = self.auth.lock().expect("shim auth lock");
        if let Some(previous) = auth.take() {
            previous.questions.close();
        }
        self.headers = None;
        if !on {
            return Ok(());
        }
        let clock = clock.ok_or_else(|| {
            CommandError::new("harness.invalid_request", "auth needs a pinned nowMs clock")
        })?;
        let now = clock.clone();
        let questions = HeaderQuestions::new(
            |id, context: &HeaderContext, rejected| {
                write_line(&json!({ "method": "headersNeeded", "params": {
                    "requestId": id,
                    "rejected": rejected.map(headers_value),
                    "clientId": context.client_id,
                    "round": context.round,
                    "target": context.target.as_str(),
                } }))
            },
            move || now.load(Ordering::SeqCst),
        );
        self.headers = Some(questions.source());
        *auth = Some(ShimAuth { questions, clock });
        Ok(())
    }

    /// A host request that carries the header source's headers, resent once
    /// after a 401 refusal. Without a source it carries none.
    fn call_authenticated(
        &mut self,
        target: HeaderTarget,
        method: &str,
        params: Value,
    ) -> Result<Value, TransportError> {
        let Some(source) = self.headers.clone() else {
            return self.call_host(method, params);
        };
        let context = HeaderContext {
            client_id: self.client_id.clone(),
            round: self.round,
            target,
        };
        source.authenticated(&context, |headers| {
            let mut params = params.clone();
            params["headers"] = headers_value(headers);
            self.call_host(method, params)
        })
    }

    fn read_next(&mut self) -> Option<Incoming> {
        loop {
            // A closed channel is stdin EOF: the host is gone.
            let line = self.lines.recv().ok()?;
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            let method = value.get("method").and_then(Value::as_str);
            let id = value.get("id").cloned();
            let params = value.get("params").cloned().unwrap_or(Value::Null);
            return Some(match (method, id) {
                (Some(m), Some(id)) => Incoming::Request {
                    id,
                    method: m.to_owned(),
                    params,
                },
                (Some(m), None) => Incoming::Notification {
                    method: m.to_owned(),
                    params,
                },
                (None, Some(id)) => Incoming::Response {
                    id,
                    result: value.get("result").cloned(),
                    error: value.get("error").cloned(),
                },
                (None, None) => continue,
            });
        }
    }

    fn queue_notification(&mut self, method: &str, params: &Value) {
        match method {
            "realtimeText" => {
                if let Some(text) = params.get("text").and_then(Value::as_str) {
                    self.rt_queue.push_back(RtEvent::Text(text.to_owned()));
                }
            }
            "realtimeBinary" => {
                if let Ok(bytes) = value_bytes(params.get("bytes")) {
                    self.rt_queue.push_back(RtEvent::Binary(bytes));
                }
            }
            _ => {}
        }
    }

    /// Ask the harness (a JSON-line callback flowing the other way on the
    /// same stdio channel) and block until its response, queueing any
    /// realtime notifications that interleave.
    fn call_host(&mut self, method: &str, params: Value) -> Result<Value, TransportError> {
        self.next_id += 1;
        let id = Value::from(format!("t{}", self.next_id));
        self.write_line(&json!({ "id": id, "method": method, "params": params }));
        loop {
            match self.read_next() {
                None => {
                    return Err(TransportError::new(
                        "transport.failed",
                        "host closed the channel",
                    ));
                }
                Some(Incoming::Notification { method, params }) => {
                    self.queue_notification(&method, &params);
                }
                Some(Incoming::Request {
                    id: rid,
                    method,
                    params,
                }) => {
                    // A driver request racing our transport call: defer it
                    // for the main loop, never drop it.
                    self.deferred.push_back((rid, method, params));
                }
                Some(Incoming::Response {
                    id: rid,
                    result,
                    error,
                }) if rid == id => {
                    if let Some(error) = error {
                        let code = error
                            .get("code")
                            .and_then(Value::as_str)
                            .unwrap_or("transport.failed")
                            .to_owned();
                        let message = error
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_owned();
                        let mut transport_error = TransportError::new(code, message);
                        transport_error.details = error.get("details").cloned();
                        return Err(transport_error);
                    }
                    return Ok(result.unwrap_or(Value::Null));
                }
                Some(_) => {} // unexpected mid-call traffic: ignore
            }
        }
    }

    fn respond(&mut self, id: &Value, result: Result<Value, CommandError>) {
        let line = match result {
            Ok(value) => json!({ "id": id, "result": value }),
            Err(error) => json!({ "id": id, "error": error_envelope(error) }),
        };
        self.write_line(&line);
    }
}

/// One JSON line to the harness. Lines from the main loop and the stdin
/// reader thread never interleave: each holds the stdout lock for its line.
fn write_line(value: &Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{value}");
    let _ = out.flush();
}

/// Headers as the harness sees them: an object keyed by lowercase name.
fn headers_value(headers: &[(String, String)]) -> Value {
    Value::Object(
        headers
            .iter()
            .map(|(name, value)| (name.to_ascii_lowercase(), Value::from(value.clone())))
            .collect(),
    )
}

impl Transport for HostIo {
    fn sync(&mut self, request: &[u8]) -> Result<Vec<u8>, TransportError> {
        if let Some((clock, step)) = &self.clock_step {
            clock.fetch_add(*step, Ordering::Relaxed);
        }
        let result = self.call_authenticated(
            HeaderTarget::Sync,
            "sync",
            json!({ "request": bytes_value(request) }),
        )?;
        value_bytes(result.get("response")).map_err(|m| TransportError::new("transport.failed", m))
    }

    fn realtime_sync(&mut self, request: &[u8]) -> Result<Vec<u8>, TransportError> {
        // §8.7 socket round: the host bridge owns tagging and response
        // assembly; the core sees assembled bytes, same as `sync`.
        let result = self.call_host("realtimeSync", json!({ "request": bytes_value(request) }))?;
        value_bytes(result.get("response")).map_err(|m| TransportError::new("transport.failed", m))
    }

    fn download_segment(
        &mut self,
        request: &SegmentRequest,
        _on_progress: &mut dyn FnMut(u64),
    ) -> Result<Vec<u8>, TransportError> {
        let mut params = Map::new();
        params.insert(
            "segmentId".to_owned(),
            Value::from(request.segment_id.clone()),
        );
        params.insert("table".to_owned(), Value::from(request.table.clone()));
        params.insert(
            "requestedScopesJson".to_owned(),
            Value::from(request.requested_scopes_json.clone()),
        );
        let result = self.call_authenticated(
            HeaderTarget::Segment,
            "downloadSegment",
            Value::Object(params),
        )?;
        value_bytes(result.get("bytes")).map_err(|m| TransportError::new("transport.failed", m))
    }

    fn supports_url_fetch(&self) -> bool {
        // Announced by the harness at create time — the loopback endpoint
        // set decides its own §5.4 capability (negotiation, not fallback).
        self.signed_urls
    }

    fn fetch_url(
        &mut self,
        url: &str,
        _byte_length: u64,
        _on_progress: &mut dyn FnMut(u64),
    ) -> Result<Vec<u8>, TransportError> {
        // The URL is the entire grant (§5.4): nothing but the URL crosses.
        let result = self.call_host("fetchUrl", json!({ "url": url }))?;
        value_bytes(result.get("bytes")).map_err(|m| TransportError::new("transport.failed", m))
    }

    fn blob_upload(
        &mut self,
        blob_id: &str,
        bytes: &[u8],
        media_type: Option<&str>,
    ) -> Result<(), TransportError> {
        let mut params = Map::new();
        params.insert("blobId".to_owned(), Value::from(blob_id.to_owned()));
        params.insert("bytes".to_owned(), bytes_value(bytes));
        if let Some(mt) = media_type {
            params.insert("mediaType".to_owned(), Value::from(mt.to_owned()));
        }
        self.call_authenticated(HeaderTarget::Blob, "blobUpload", Value::Object(params))
            .map(|_| ())
    }

    fn blob_download(
        &mut self,
        blob_id: &str,
        _byte_length: Option<u64>,
    ) -> Result<BlobDownload, TransportError> {
        let result = self.call_authenticated(
            HeaderTarget::Blob,
            "blobDownload",
            json!({ "blobId": blob_id }),
        )?;
        // §5.9.5 always-issue: a `url` field means presigned delivery; else
        // inline bytes.
        if let Some(url) = result.get("url").and_then(Value::as_str) {
            return Ok(BlobDownload::Url {
                url: url.to_owned(),
                url_expires_at_ms: result.get("urlExpiresAtMs").and_then(Value::as_i64),
            });
        }
        value_bytes(result.get("bytes"))
            .map(BlobDownload::Bytes)
            .map_err(|m| TransportError::new("transport.failed", m))
    }

    fn fetch_blob_url(
        &mut self,
        url: &str,
        _byte_length: Option<u64>,
    ) -> Result<Vec<u8>, TransportError> {
        // The URL is the entire grant (§5.9.5): nothing but the URL crosses.
        let result = self.call_host("fetchBlobUrl", json!({ "url": url }))?;
        value_bytes(result.get("bytes")).map_err(|m| TransportError::new("transport.failed", m))
    }

    fn blob_upload_grant(
        &mut self,
        blob_id: &str,
        byte_length: u64,
        media_type: Option<&str>,
    ) -> Result<BlobUploadGrant, TransportError> {
        let mut params = Map::new();
        params.insert("blobId".to_owned(), Value::from(blob_id.to_owned()));
        params.insert("byteLength".to_owned(), Value::from(byte_length));
        if let Some(mt) = media_type {
            params.insert("mediaType".to_owned(), Value::from(mt.to_owned()));
        }
        let result =
            self.call_authenticated(HeaderTarget::Blob, "blobUploadGrant", Value::Object(params))?;
        if let Some(url) = result.get("url").and_then(Value::as_str) {
            return Ok(BlobUploadGrant::Url {
                url: url.to_owned(),
                url_expires_at_ms: result.get("urlExpiresAtMs").and_then(Value::as_i64),
            });
        }
        if result.get("present").and_then(Value::as_bool) == Some(true) {
            return Ok(BlobUploadGrant::Present);
        }
        Ok(BlobUploadGrant::None)
    }

    fn blob_put_url(
        &mut self,
        _blob_id: &str,
        url: &str,
        bytes: &[u8],
        media_type: Option<&str>,
    ) -> Result<(), TransportError> {
        let mut params = Map::new();
        params.insert("url".to_owned(), Value::from(url.to_owned()));
        params.insert("bytes".to_owned(), bytes_value(bytes));
        if let Some(mt) = media_type {
            params.insert("mediaType".to_owned(), Value::from(mt.to_owned()));
        }
        self.call_host("blobPutUrl", Value::Object(params))
            .map(|_| ())
    }

    fn realtime_connect(&mut self, _client_id: &str) -> Result<(), TransportError> {
        self.call_authenticated(HeaderTarget::Realtime, "realtimeConnect", json!({}))
            .map(|_| ())
    }

    fn realtime_send(&mut self, text: &str) -> Result<(), TransportError> {
        self.call_host("realtimeSend", json!({ "text": text }))
            .map(|_| ())
    }

    fn realtime_close(&mut self) -> Result<(), TransportError> {
        self.call_host("realtimeClose", json!({})).map(|_| ())
    }

    fn set_client_id(&mut self, client_id: &str) {
        self.client_id = client_id.to_owned();
    }

    fn set_round(&mut self, attempt: Option<u64>) {
        self.round = attempt;
    }
}

/// §12.3 attach/abandon outcome in the driver's `AttachResult` shape.
fn attach_result(outcome: Result<(), AuthorityError>) -> Value {
    match outcome {
        Ok(()) => json!({ "ok": true }),
        Err(error) => {
            let mut result = json!({ "ok": false, "code": error.code });
            if let Some(details) = error.details {
                result["details"] = details;
            }
            result
        }
    }
}

/// Applies buffered realtime traffic and adds the §8.7 `scopes` events the
/// client surfaced to `scopes_changed`.
fn drain_realtime(io: &mut HostIo, client: &mut Option<SyncClient>, scopes_changed: &mut usize) {
    while let Some(event) = io.rt_queue.pop_front() {
        let Some(instance) = client.as_mut() else {
            continue;
        };
        match event {
            RtEvent::Text(text) => instance.on_realtime_text(&text),
            RtEvent::Binary(bytes) => instance.on_realtime_binary(io, &bytes),
        }
    }
    if let Some(instance) = client.as_mut() {
        *scopes_changed += instance.drain_scopes_changed();
    }
}

fn main() {
    let mut io = HostIo::new();
    let mut client: Option<SyncClient> = None;
    let mut authority: Option<LocalAuthority> = None;
    // The harness's virtual clock, which the authority reads (epoch ms).
    let authority_now = Arc::new(AtomicI64::new(0));
    let mut effects = CreateEffects::default();
    let mut prepared_round: Option<syncular_client::PreparedSyncRound> = None;
    let progress_events = std::sync::Arc::new(std::sync::Mutex::new(Vec::<
        syncular_client::SyncProgress,
    >::new()));
    let mut progress_subscription = None;
    let mut scopes_changed = 0;
    // Runs until stdin EOF (the host is gone) or an explicit `close`.
    loop {
        let incoming = if let Some((id, method, params)) = io.deferred.pop_front() {
            Incoming::Request { id, method, params }
        } else {
            match io.read_next() {
                Some(incoming) => incoming,
                None => break,
            }
        };
        match incoming {
            Incoming::Notification { method, params } => {
                io.queue_notification(&method, &params);
                drain_realtime(&mut io, &mut client, &mut scopes_changed);
            }
            Incoming::Request { id, method, params } => {
                if method == "close" {
                    drop(progress_subscription.take());
                    io.respond(&id, Ok(json!({})));
                    break;
                }
                let result = if method == "scopesChanged" {
                    Ok(json!(scopes_changed))
                } else if method == "drainProgress" {
                    Ok(json!(std::mem::take(
                        &mut *progress_events.lock().expect("progress events")
                    )))
                } else if method == "transportGate" {
                    // §8.8: the gate in the TypeScript surface's shape.
                    match client.as_ref().map(|instance| instance.transport_gate()) {
                        Some(syncular_client::TransportGate::Closed) => Ok(json!("closed")),
                        Some(syncular_client::TransportGate::Pull) => Ok(json!("pull")),
                        Some(syncular_client::TransportGate::Open) => Ok(json!("open")),
                        Some(syncular_client::TransportGate::Through(id)) => {
                            Ok(json!({ "through": id }))
                        }
                        None => Err(CommandError::new(
                            "harness.invalid_request",
                            "client is required",
                        )),
                    }
                } else if method == "prepareRound" {
                    match client.as_mut() {
                        Some(instance) => {
                            match instance.prepare_sync_round(io.supports_url_fetch()) {
                                Ok(round) => {
                                    prepared_round = Some(round);
                                    Ok(json!({}))
                                }
                                Err(outcome) => Err(CommandError::new(
                                    "harness.round_prepare_failed",
                                    outcome.to_json().to_string(),
                                )),
                            }
                        }
                        None => Err(CommandError::new(
                            "harness.invalid_request",
                            "client is required",
                        )),
                    }
                } else if method == "completeRound" {
                    match (client.as_mut(), prepared_round.take()) {
                        (Some(instance), Some(prepared)) => {
                            let mut next = prepared;
                            loop {
                                match instance.apply_sync_round(next.exchange(&mut io)) {
                                    syncular_client::AppliedSyncRound::Continue(prepared) => {
                                        next = prepared
                                    }
                                    syncular_client::AppliedSyncRound::Complete {
                                        outcome,
                                        controls,
                                        ..
                                    } => {
                                        if instance.transport_gate()
                                            != syncular_client::TransportGate::Closed
                                        {
                                            for text in controls {
                                                let _ = io.realtime_send(&text);
                                            }
                                        } else {
                                            instance.disconnect_realtime(&mut io);
                                        }
                                        break Ok(outcome.to_json());
                                    }
                                }
                            }
                        }
                        _ => Err(CommandError::new(
                            "harness.invalid_request",
                            "captured round is required",
                        )),
                    }
                } else if method == "executeStorageSql" {
                    match (client.as_mut(), params.get("sql").and_then(Value::as_str)) {
                        (Some(instance), Some(sql)) => instance
                            .benchmark_connection()
                            .execute_batch(sql)
                            .map(|()| json!({}))
                            .map_err(|error| {
                                CommandError::new("harness.storage_failed", error.to_string())
                            }),
                        _ => Err(CommandError::new(
                            "harness.invalid_request",
                            "client and SQL are required",
                        )),
                    }
                } else if method.starts_with("localAuthority") {
                    let command_error = |error: AuthorityError| CommandError {
                        code: error.code,
                        message: error.message,
                        details: error.details,
                        retryable: false,
                    };
                    let mut remote = |request: &[u8]| -> Result<Vec<u8>, AuthorityError> {
                        let result = io
                            .call_authenticated(
                                HeaderTarget::Sync,
                                "sync",
                                json!({ "request": bytes_value(request) }),
                            )
                            .map_err(|error| AuthorityError {
                                code: error.code,
                                message: error.message,
                                details: error.details,
                            })?;
                        value_bytes(result.get("response")).map_err(|message| AuthorityError {
                            code: "harness.invalid_response".to_owned(),
                            message,
                            details: None,
                        })
                    };
                    match (method.as_str(), authority.as_mut()) {
                        ("localAuthorityOpen", None) => match (
                            params.get("path").and_then(Value::as_str),
                            params.get("schema"),
                            params.get("nowMs").and_then(Value::as_i64),
                        ) {
                            (Some(path), Some(schema), Some(now_ms)) => {
                                authority_now.store(now_ms, Ordering::SeqCst);
                                let clock = authority_now.clone();
                                LocalAuthority::open_with_clock(
                                    path,
                                    schema,
                                    Box::new(move || clock.load(Ordering::SeqCst)),
                                )
                                .map_err(command_error)
                                .and_then(|mut opened| {
                                    // A limit the authority cannot honor fails the open.
                                    let limits = params.get("limits").and_then(Value::as_object);
                                    for (name, value) in limits.into_iter().flatten() {
                                        let max = value.as_u64().map(|max| max as usize);
                                        match (name.as_str(), max) {
                                            ("maxSubscriptionsPerRequest", Some(max)) => {
                                                opened.set_max_subscriptions_per_request(max)
                                            }
                                            ("maxCascadeOperationsPerCommit", Some(max)) => {
                                                opened.set_max_cascade_operations_per_commit(max)
                                            }
                                            _ => {
                                                return Err(CommandError {
                                                    code: "harness.unsupported_limit".to_owned(),
                                                    message: "the local authority cannot honor this limit".to_owned(),
                                                    details: Some(json!({ "limit": name, "value": value })),
                                                    retryable: false,
                                                })
                                            }
                                        }
                                    }
                                    authority = Some(opened);
                                    Ok(json!({}))
                                })
                            }
                            _ => Err(CommandError::new(
                                "harness.invalid_request",
                                "path, schema and nowMs are required",
                            )),
                        },
                        ("localAuthoritySetClock", Some(_)) => {
                            match params.get("nowMs").and_then(Value::as_i64) {
                                Some(now_ms) => {
                                    authority_now.store(now_ms, Ordering::SeqCst);
                                    Ok(json!({}))
                                }
                                None => Err(CommandError::new(
                                    "harness.invalid_request",
                                    "nowMs is required",
                                )),
                            }
                        }
                        ("localAuthorityPrune", Some(instance)) => {
                            let defaults = Retention::default();
                            let floor = |key: &str, default: i64| {
                                params.get(key).and_then(Value::as_i64).unwrap_or(default)
                            };
                            instance
                                .prune(&Retention {
                                    active_window_ms: floor(
                                        "activeWindowMs",
                                        defaults.active_window_ms,
                                    ),
                                    age_force_ms: floor("ageForceMs", defaults.age_force_ms),
                                    min_retained_commits: floor(
                                        "minRetainedCommits",
                                        defaults.min_retained_commits,
                                    ),
                                })
                                .map(|horizon| json!({ "horizonSeq": horizon }))
                                .map_err(command_error)
                        }
                        ("localAuthorityState", Some(instance)) => Ok(json!(match instance.state() {
                            AuthorityState::Local => "local",
                            AuthorityState::Attaching => "attaching",
                            AuthorityState::Attached => "attached",
                        })),
                        ("localAuthoritySync", Some(instance)) => value_bytes(params.get("request"))
                            .map_err(|message| {
                                CommandError::new("harness.invalid_request", message)
                            })
                            .and_then(|request| {
                                instance
                                    .sync(&request)
                                    .map(|response| json!({ "response": bytes_value(&response) }))
                                    .map_err(command_error)
                            }),
                        ("localAuthorityAttach", Some(instance)) => {
                            Ok(attach_result(instance.attach(&mut remote)))
                        }
                        ("localAuthorityAbandonAttach", Some(instance)) => {
                            Ok(attach_result(instance.abandon_attach(Some(&mut remote))))
                        }
                        _ => Err(CommandError::new(
                            "harness.invalid_request",
                            "localAuthorityOpen needs a fresh shim; every other authority method an open authority",
                        )),
                    }
                } else {
                    // §5.11: create `authorityColumns` stands in for the native
                    // ceiling a Tauri host reads from its configuration; a
                    // create without it has no ceiling.
                    let ceiling = match params
                        .get("authorityColumns")
                        .filter(|_| method == "create")
                    {
                        Some(value) => serde_json::from_value::<
                            std::collections::BTreeMap<String, Vec<String>>,
                        >(value.clone())
                        .map(Some)
                        .map_err(|_| {
                            CommandError::new(
                                "harness.invalid_request",
                                "authorityColumns must map tables to column lists",
                            )
                        }),
                        None => Ok(None),
                    };
                    ceiling.and_then(|ceiling| {
                        if method == "create" {
                            effects.authority_ceiling = ceiling;
                        }
                        dispatch(&mut io, &mut client, &mut effects, &method, &params)
                    })
                };
                // The shared router parses `create`'s signedUrls into effects;
                // apply it to this stdio host's transport capability.
                if method == "create" && result.is_ok() {
                    let events = progress_events.clone();
                    progress_subscription = client.as_ref().map(|c| {
                        c.progress().subscribe(move |p| {
                            events.lock().expect("progress events").push(p.clone())
                        })
                    });
                }
                let result = match result {
                    Ok(value) if method == "create" => io
                        .set_auth(
                            params.get("auth").and_then(Value::as_bool) == Some(true),
                            client.as_ref().and_then(SyncClient::pinned_clock),
                        )
                        .map(|()| value),
                    other => other,
                };
                if method == "create" {
                    io.signed_urls = effects.signed_urls;
                    io.clock_step = client
                        .as_ref()
                        .and_then(SyncClient::pinned_clock)
                        .zip(params.get("syncClockStepMs").and_then(Value::as_i64));
                }
                drain_realtime(&mut io, &mut client, &mut scopes_changed);
                io.respond(&id, result);
            }
            Incoming::Response { .. } => {}
        }
    }
}
