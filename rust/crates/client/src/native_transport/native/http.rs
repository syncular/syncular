use std::sync::Mutex;
use std::time::Duration;

use tungstenite::Message;
use ureq::unversioned::resolver::DefaultResolver;
use ureq::unversioned::transport::{
    time::Duration as UreqDuration, ConnectionDetails, Connector, DefaultConnector, NextTimeout,
    Transport as UreqTransport,
};
use ureq::Timeout as UreqTimeout;

use super::{
    io_err, redirect_error, timeout_cause, timeout_error, transfer_error, HeaderTarget,
    HostTransportPolicy, NativeTransport,
};
use crate::native_transport::RedirectPolicy;
use crate::{
    BlobDownload, BlobUploadGrant, SegmentFetch, SegmentRequest, Transport, TransportError,
};

/// A 3xx that reached the caller means the redirect was refused (the
/// request was credential bearing or the policy denies redirects). ureq
/// returns such a response as-is when the ceiling is zero, so the refusal
/// is detected here rather than in the error classifier.
fn redirect_refused(resp: &ureq::http::Response<ureq::Body>) -> Result<(), TransportError> {
    let status = resp.status().as_u16();
    if (300..400).contains(&status) {
        return Err(redirect_error("redirect refused", Some(status)));
    }
    Ok(())
}

fn http_err(message: &'static str, error: ureq::Error) -> TransportError {
    let (kind, status) = match error {
        ureq::Error::StatusCode(status) if (300..400).contains(&status) => {
            return redirect_error(message, Some(status))
        }
        ureq::Error::StatusCode(status) => ("status", Some(status)),
        ureq::Error::Timeout(ureq::Timeout::Global) => {
            return timeout_error(message, "round_deadline")
        }
        ureq::Error::Timeout(ureq::Timeout::PerRead | ureq::Timeout::PerWrite) => {
            return timeout_error(message, "drive")
        }
        ureq::Error::Timeout(_) => return timeout_error(message, "timeout"),
        ureq::Error::Io(error) => return io_err(message, error),
        ureq::Error::HostNotFound
        | ureq::Error::ConnectionFailed
        | ureq::Error::ConnectProxyFailed(_) => ("connect", None),
        ureq::Error::Tls(_)
        | ureq::Error::Rustls(_)
        | ureq::Error::Pem(_)
        | ureq::Error::TlsRequired => ("tls", None),
        ureq::Error::BadUri(_)
        | ureq::Error::Http(_)
        | ureq::Error::RequireHttpsOnly(_)
        | ureq::Error::InvalidProxyUrl => ("request", None),
        ureq::Error::Protocol(_) => ("protocol", None),
        ureq::Error::BodyExceedsLimit(_)
        | ureq::Error::BodyStalled
        | ureq::Error::Decompress(_, _) => ("body", None),
        ureq::Error::RedirectFailed | ureq::Error::TooManyRedirects => {
            return redirect_error(message, None)
        }
        _ => ("unknown", None),
    };
    transfer_error(message, kind, status)
}

/// Segment fetches keep their own generic surface (`sync.transport_failed`)
/// but must not swallow a typed policy failure: a refused redirect or an
/// exceeded deadline/byte budget survives to the caller.
fn segment_error(mut error: TransportError) -> TransportError {
    if error.code == "transport.failed" {
        error.code = "sync.transport_failed".into();
        error.message = "segment transfer failed".into();
    }
    error
}

/// Enforces `request_timeout` as a silence bound. ureq measures each
/// request phase from its start, so a body that keeps arriving still
/// expires; this connector caps every socket read and write at the bound
/// instead, which restarts with each byte moved. The remaining phases
/// (resolve, connect, request head, response head) keep ureq's own
/// per-phase deadlines.
#[derive(Debug)]
struct IdleConnector(Option<Duration>);

impl Connector<Box<dyn UreqTransport>> for IdleConnector {
    type Out = Box<dyn UreqTransport>;

    fn connect(
        &self,
        _: &ConnectionDetails,
        chained: Option<Box<dyn UreqTransport>>,
    ) -> Result<Option<Self::Out>, ureq::Error> {
        Ok(chained.map(|inner| match self.0 {
            Some(idle) => IdleTransport { inner, idle }.boxed(),
            None => inner,
        }))
    }
}

#[derive(Debug)]
struct IdleTransport {
    inner: Box<dyn UreqTransport>,
    idle: Duration,
}

/// Cap a wait at `idle`: a wait with no deadline or a longer one becomes
/// `idle`; a shorter ceiling (the round deadline) stays. The bound edits
/// the wait in place, so ureq's other limits (per-read and per-write
/// caps) pass through unchanged.
fn idle_bound(mut timeout: NextTimeout, idle: Duration) -> NextTimeout {
    let idle = UreqDuration::Exact(idle);
    if timeout.after.is_not_happening() || timeout.after.as_nanos() > idle.as_nanos() {
        timeout.after = idle;
        timeout.reason = UreqTimeout::RecvBody;
    }
    timeout
}

impl UreqTransport for IdleTransport {
    fn buffers(&mut self) -> &mut dyn ureq::unversioned::transport::Buffers {
        self.inner.buffers()
    }
    fn transmit_output(&mut self, amount: usize, timeout: NextTimeout) -> Result<(), ureq::Error> {
        self.inner
            .transmit_output(amount, idle_bound(timeout, self.idle))
    }
    fn await_input(&mut self, timeout: NextTimeout) -> Result<bool, ureq::Error> {
        self.inner.await_input(idle_bound(timeout, self.idle))
    }
    fn is_open(&mut self) -> bool {
        self.inner.is_open()
    }
    fn is_tls(&self) -> bool {
        self.inner.is_tls()
    }
}

pub(super) fn build_agent(policy: &HostTransportPolicy) -> ureq::Agent {
    let config = ureq::Agent::config_builder()
        .timeout_resolve(policy.request_timeout)
        .timeout_connect(policy.request_timeout)
        .timeout_send_request(policy.request_timeout)
        .timeout_recv_response(policy.request_timeout)
        .max_redirects(match policy.redirects {
            RedirectPolicy::Deny => 0,
            RedirectPolicy::Follow => 10,
        })
        .max_redirects_will_error(matches!(policy.redirects, RedirectPolicy::Follow))
        .redirect_auth_headers(ureq::config::RedirectAuthHeaders::Never)
        // A 4xx/5xx carries the server's §10.1 JSON error body. Read it so
        // the code, recommendedAction, details and HTTP status can reach
        // the caller; read_body turns a non-2xx response into a typed
        // TransportError before any payload is treated as data.
        .http_status_as_error(false)
        .build();
    ureq::Agent::with_parts(
        config,
        DefaultConnector::new().chain(IdleConnector(policy.request_timeout)),
        DefaultResolver::default(),
    )
}

impl NativeTransport {
    /// Attach host `headers` (`None` for a signed URL, which carries
    /// none) and apply the per-call bounds: the round's remaining time,
    /// the drive bound on every socket read and write (each restarts it),
    /// and a redirect ceiling of zero whenever the request is credential
    /// bearing or the policy denies redirects. Host headers, base-URL
    /// userinfo (ureq replays it as Basic auth) and a signed URL are each
    /// credentials, and a credential-bearing request is refused a redirect
    /// under every policy, because ureq forwards headers to the redirect
    /// target.
    fn finish_request<B>(
        &self,
        mut req: ureq::RequestBuilder<B>,
        headers: Option<&[(String, String)]>,
    ) -> Result<ureq::RequestBuilder<B>, TransportError> {
        let timeout = self.round_remaining()?;
        let credentialed = match headers {
            None => true,
            Some(headers) => !headers.is_empty() || self.base_url_has_userinfo,
        };
        for (name, value) in headers.unwrap_or_default() {
            req = req.header(name.as_str(), value.as_str());
        }
        let follow = self.policy.redirects == RedirectPolicy::Follow && !credentialed;
        Ok(req
            .config()
            .timeout_global(timeout)
            .timeout_per_read(self.drive_bound)
            .timeout_per_write(self.drive_bound)
            .max_redirects(if follow { 10 } else { 0 })
            .max_redirects_will_error(true)
            .build())
    }

    /// Refuse an oversized request body before any network I/O.
    fn check_request_bytes(&self, len: u64) -> Result<(), TransportError> {
        match self.policy.max_request_bytes {
            Some(max) if len > max => {
                let mut error = TransportError::new(
                    "transport.request_too_large",
                    "request body exceeds the configured transport limit",
                );
                error.details = Some(serde_json::json!({ "limit": max, "size": len }));
                Err(error)
            }
            _ => Ok(()),
        }
    }

    pub(super) fn post_sync(&self, path: &str, body: &[u8]) -> Result<Vec<u8>, TransportError> {
        self.check_request_bytes(body.len() as u64)?;
        let url = format!("{}{}", self.base_url, path);
        self.authenticated(HeaderTarget::Sync, |headers| {
            // SSP2 requests carry their own media type (SPEC 1.1); a stock
            // server answers 415 to anything else.
            let req = self.finish_request(
                self.agent
                    .post(&url)
                    .header("content-type", "application/vnd.syncular.sync.v2"),
                Some(headers),
            )?;
            let resp = req
                .send(body)
                .map_err(|e| http_err("sync request failed", e))?;
            read_body(resp, None, self.policy.max_response_bytes, None)
        })
    }

    fn post_operation(&self, body: &[u8]) -> Result<Vec<u8>, TransportError> {
        self.check_request_bytes(body.len() as u64)?;
        let url = format!("{}/operations", self.base_url);
        self.authenticated(HeaderTarget::Sync, |headers| {
            let req = self.finish_request(
                self.agent.post(&url).header(
                    "content-type",
                    "application/vnd.syncular.operations.v1+json",
                ),
                Some(headers),
            )?;
            let response = req
                .send(body)
                .map_err(|error| http_err("remote operation request failed", error))?;
            read_body(response, None, self.policy.max_response_bytes, None)
        })
    }
}

/// A non-2xx response. Preserve the authenticated server catalog error
/// body (§10.1) so callers see its code, recommendedAction, details and
/// HTTP status; a non-JSON body keeps the transport classification.
fn http_status_body_error(status: u16, body: &[u8]) -> TransportError {
    let mut error = TransportError::new("transport.failed", "HTTP request failed");
    let mut details = serde_json::Map::new();
    if let Ok(serde_json::Value::Object(parsed)) = serde_json::from_slice::<serde_json::Value>(body)
    {
        if let Some(code) = parsed.get("code").and_then(serde_json::Value::as_str) {
            if !code.is_empty() {
                error.code = code.to_owned();
            }
        }
        if let Some(message) = parsed.get("message").and_then(serde_json::Value::as_str) {
            error.message = message.to_owned();
        }
        for key in ["category", "recommendedAction"] {
            if let Some(value) = parsed.get(key).and_then(serde_json::Value::as_str) {
                details.insert(key.to_owned(), serde_json::Value::from(value));
            }
        }
        if let Some(retryable) = parsed.get("retryable").and_then(serde_json::Value::as_bool) {
            details.insert("retryable".to_owned(), serde_json::Value::from(retryable));
        }
        if let Some(serde_json::Value::Object(inner)) = parsed.get("details") {
            for (key, value) in inner {
                details.insert(key.clone(), value.clone());
            }
        }
    }
    details.insert("causeKind".to_owned(), serde_json::Value::from("status"));
    details.insert("httpStatus".to_owned(), serde_json::Value::from(status));
    error.details = Some(serde_json::Value::Object(details));
    error
}

/// Reads a response body. `max` is the transport limit, refused with
/// `transport.response_too_large`; `stop` is a declared `byteLength`
/// (§5.4): reading ends once the body exceeds it and the caller rejects
/// the longer body.
fn read_body(
    resp: ureq::http::Response<ureq::Body>,
    mut progress: Option<&mut dyn FnMut(u64)>,
    max: Option<u64>,
    stop: Option<u64>,
) -> Result<Vec<u8>, TransportError> {
    redirect_refused(&resp)?;
    use std::io::Read;
    let status = resp.status().as_u16();
    let mut reader = resp.into_body().into_with_config().reader();
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 64 * 1024];
    let mut reported = 0;
    loop {
        let n = reader
            .read(&mut chunk)
            .map_err(|error| match timeout_cause(&error) {
                Some(cause) => timeout_error("response body read times out", cause),
                None => transfer_error("response body read failed", "body", Some(status)),
            })?;
        if n == 0 {
            break;
        }
        // The cap counts decoded bytes: ureq's reader decompresses before
        // this loop, so a gzip bomb hits the limit before the buffer grows.
        if let Some(max) = max {
            if bytes.len() as u64 + n as u64 > max {
                return Err(response_too_large(max));
            }
        }
        bytes.extend_from_slice(&chunk[..n]);
        if stop.is_some_and(|stop| bytes.len() as u64 > stop) {
            break;
        }
        if bytes.len() - reported >= 64 * 1024 {
            if let Some(callback) = progress.as_mut() {
                callback(bytes.len() as u64);
            }
            reported = bytes.len();
        }
    }
    if bytes.len() != reported {
        if let Some(callback) = progress {
            callback(bytes.len() as u64);
        }
    }
    if status >= 400 {
        return Err(http_status_body_error(status, &bytes));
    }
    Ok(bytes)
}

fn response_too_large(max: u64) -> TransportError {
    let mut error = TransportError::new(
        "transport.response_too_large",
        "response body exceeds the configured transport limit",
    );
    error.details = Some(serde_json::json!({ "limit": max }));
    error
}

impl Transport for NativeTransport {
    fn sync(&mut self, request: &[u8]) -> Result<Vec<u8>, TransportError> {
        self.post_sync("/sync", request)
    }

    fn remote_operation(&mut self, request: &[u8]) -> Result<Vec<u8>, TransportError> {
        self.post_operation(request)
    }

    fn realtime_sync(&mut self, request: &[u8]) -> Result<Vec<u8>, TransportError> {
        NativeTransport::realtime_sync(self, request)
    }

    fn download_segment(
        &mut self,
        request: &SegmentRequest,
        on_progress: &mut dyn FnMut(u64),
    ) -> Result<Vec<u8>, TransportError> {
        // The FULL content address (`sha256:<hex>`) is the path param —
        // the reference server keys its segment store by it (§5.1) and
        // refuses a bare hex id as an unknown segment. The
        // requested-scopes header carries what the pull round granted;
        // the server re-authorizes the download against it (§5.5) and
        // answers `sync.forbidden` when it is missing.
        let url = format!("{}/segments/{}", self.base_url, request.segment_id);
        self.authenticated(HeaderTarget::Segment, |headers| {
            let req = self.finish_request(
                self.agent
                    .get(&url)
                    .header("x-syncular-scopes", &request.requested_scopes_json),
                Some(headers),
            )?;
            let resp = req
                .call()
                .map_err(|error| segment_error(http_err("segment request failed", error)))?;
            read_body(
                resp,
                Some(&mut *on_progress),
                self.policy.max_response_bytes,
                Some(request.byte_length),
            )
            .map_err(segment_error)
        })
    }

    fn supports_url_fetch(&self) -> bool {
        self.signed_urls
    }

    fn download_segments(
        &mut self,
        fetches: &[SegmentFetch],
        on_progress: &mut (dyn FnMut(usize, u64) + Send),
    ) -> Vec<Result<Vec<u8>, TransportError>> {
        // A segment GET is pure network I/O over immutable transport
        // state, so a page list downloads on a bounded pool instead of one
        // blocking request after the other: four pages of a paged
        // bootstrap overlap (§5.2). `fork_round` hands each worker the same
        // agent (a cheap clone) and header source; the round's anchored deadline
        // is copied over explicitly, because a fork starts without one.
        // Every fetch is attempted; the client stops consuming at the
        // first error in wire order.
        let workers = (0..fetches.len().min(4))
            .map(|_| {
                let mut worker = self.fork_round();
                worker.round_deadline_at = self.round_deadline_at;
                worker.drive_bound = self.drive_bound;
                worker
            })
            .collect::<Vec<_>>();
        let slots = fetches.iter().map(|_| Mutex::new(None)).collect::<Vec<_>>();
        let progress = Mutex::new(on_progress);
        let next = std::sync::atomic::AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for worker in workers {
                let (slots, progress, next) = (&slots, &progress, &next);
                scope.spawn(move || {
                    let mut worker = worker;
                    loop {
                        let index = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        let Some(fetch) = fetches.get(index) else {
                            break;
                        };
                        let mut report = |bytes: u64| {
                            (*progress.lock().expect("segment progress lock"))(index, bytes);
                        };
                        let result = match fetch {
                            SegmentFetch::Direct(request) => {
                                worker.download_segment(request, &mut report)
                            }
                            SegmentFetch::Url { url, byte_length } => {
                                worker.fetch_url(url, *byte_length, &mut report)
                            }
                        };
                        *slots[index].lock().expect("segment result slot") = Some(result);
                    }
                });
            }
        });
        slots
            .into_iter()
            .map(|slot| slot.into_inner().expect("segment result slot"))
            .map(|result| result.expect("every fetch is attempted"))
            .collect()
    }

    fn fetch_url(
        &mut self,
        url: &str,
        byte_length: u64,
        on_progress: &mut dyn FnMut(u64),
    ) -> Result<Vec<u8>, TransportError> {
        // §5.4: the URL is the entire grant — no host credentials attached.
        let req = self.finish_request(self.agent.get(url), None)?;
        let resp = req
            .call()
            .map_err(|error| segment_error(http_err("segment request failed", error)))?;
        read_body(
            resp,
            Some(on_progress),
            self.policy.max_response_bytes,
            Some(byte_length),
        )
        .map_err(segment_error)
    }

    fn blob_upload(
        &mut self,
        blob_id: &str,
        bytes: &[u8],
        media_type: Option<&str>,
    ) -> Result<(), TransportError> {
        // Full `sha256:<hex>` id in the path — the reference server's
        // isBlobId check rejects a bare hex id (§5.9.1).
        self.check_request_bytes(bytes.len() as u64)?;
        let url = format!("{}/blobs/{}", self.base_url, blob_id);
        self.authenticated(HeaderTarget::Blob, |headers| {
            let req = self.finish_request(
                self.agent.put(&url).header(
                    "content-type",
                    media_type.unwrap_or("application/octet-stream"),
                ),
                Some(headers),
            )?;
            let resp = req
                .send(bytes)
                .map_err(|e| http_err("blob upload failed", e))?;
            read_body(resp, None, self.policy.max_response_bytes, None)
        })?;
        Ok(())
    }

    fn blob_download(
        &mut self,
        blob_id: &str,
        byte_length: Option<u64>,
    ) -> Result<BlobDownload, TransportError> {
        // Full `sha256:<hex>` id in the path — the reference server's
        // isBlobId check rejects a bare hex id (§5.9.1).
        let url = format!("{}/blobs/{}", self.base_url, blob_id);
        let (is_json, body) = self.authenticated(HeaderTarget::Blob, |headers| {
            let req = self.finish_request(self.agent.get(&url), Some(headers))?;
            let resp = req.call().map_err(|cause| {
                let status = match &cause {
                    ureq::Error::StatusCode(status) => Some(*status),
                    _ => None,
                };
                let mut error = http_err("blob download failed", cause);
                match status {
                    Some(404) => {
                        error.code = "blob.not_found".into();
                        error.message = "blob not found".into();
                    }
                    Some(403) => {
                        error.code = "blob.forbidden".into();
                        error.message = "blob download forbidden".into();
                    }
                    Some(401) => {
                        error.code = "sync.auth_required".into();
                        error.message = "host authentication required".into();
                    }
                    _ => {}
                }
                error
            })?;
            // §5.9.5 always-issue: a JSON body carries a presigned `url`; an
            // octet-stream body is inline bytes.
            let is_json = resp
                .headers()
                .get(ureq::http::header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .is_some_and(|value| value.contains("application/json"));
            // A JSON envelope is not the blob body, so the declared size caps
            // inline bytes only.
            let stop = byte_length.filter(|_| !is_json);
            let body = read_body(resp, None, self.policy.max_response_bytes, stop).map_err(
                |mut error| {
                    // The blob endpoint keeps its status classification: an
                    // error body supplies details, but the HTTP status decides
                    // the code.
                    let status = error
                        .details
                        .as_ref()
                        .filter(|details| {
                            details.get("causeKind").and_then(serde_json::Value::as_str)
                                == Some("status")
                        })
                        .and_then(|details| details.get("httpStatus"))
                        .and_then(serde_json::Value::as_u64);
                    match status {
                        Some(404) => {
                            error.code = "blob.not_found".into();
                            error.message = "blob not found".into();
                        }
                        Some(403) => {
                            error.code = "blob.forbidden".into();
                            error.message = "blob download forbidden".into();
                        }
                        Some(401) => {
                            error.code = "sync.auth_required".into();
                            error.message = "host authentication required".into();
                        }
                        Some(_) => {
                            error.code = "transport.failed".into();
                            error.message = "blob download failed".into();
                        }
                        None => {}
                    }
                    error
                },
            )?;
            Ok((is_json, body))
        })?;
        if is_json {
            if let Ok(parsed) = serde_json::from_slice::<serde_json::Value>(&body) {
                if let Some(u) = parsed.get("url").and_then(|v| v.as_str()) {
                    return Ok(BlobDownload::Url {
                        url: u.to_owned(),
                        url_expires_at_ms: parsed.get("urlExpiresAtMs").and_then(|v| v.as_i64()),
                    });
                }
            }
        }
        Ok(BlobDownload::Bytes(body))
    }

    fn fetch_blob_url(
        &mut self,
        url: &str,
        byte_length: Option<u64>,
    ) -> Result<Vec<u8>, TransportError> {
        // §5.9.5: the URL is the entire grant — no host credentials, and
        // the URL capability makes the request credential bearing.
        let req = self.finish_request(self.agent.get(url), None)?;
        let resp = req.call().map_err(|e| http_err("URL fetch failed", e))?;
        read_body(resp, None, self.policy.max_response_bytes, byte_length)
    }

    fn blob_upload_grant(
        &mut self,
        blob_id: &str,
        byte_length: u64,
        media_type: Option<&str>,
    ) -> Result<BlobUploadGrant, TransportError> {
        let url = format!("{}/blobs/{}/upload-grant", self.base_url, blob_id);
        let body = serde_json::json!({
            "byteLength": byte_length,
            "mediaType": media_type,
        })
        .to_string();
        self.check_request_bytes(body.len() as u64)?;
        let grant_body = self.authenticated(HeaderTarget::Blob, |headers| {
            let req = self.finish_request(
                self.agent
                    .post(&url)
                    .header("content-type", "application/json"),
                Some(headers),
            )?;
            let resp = req
                .send(body.as_bytes())
                .map_err(|e| http_err("blob upload grant request failed", e))?;
            read_body(resp, None, self.policy.max_response_bytes, None)
        })?;
        let parsed: serde_json::Value = serde_json::from_slice(&grant_body)
            .map_err(|_| transfer_error("blob upload grant decode failed", "decode", None))?;
        if let Some(u) = parsed.get("url").and_then(|v| v.as_str()) {
            return Ok(BlobUploadGrant::Url {
                url: u.to_owned(),
                url_expires_at_ms: parsed.get("urlExpiresAtMs").and_then(|v| v.as_i64()),
            });
        }
        if parsed.get("present").and_then(|v| v.as_bool()) == Some(true) {
            return Ok(BlobUploadGrant::Present);
        }
        Ok(BlobUploadGrant::None)
    }

    fn blob_put_url(
        &mut self,
        blob_id: &str,
        url: &str,
        bytes: &[u8],
        media_type: Option<&str>,
    ) -> Result<(), TransportError> {
        // §5.9.3: the presigned URL is the entire grant — no host auth.
        // The grant signs content-length (ureq sets it from the body) and
        // the checksum, the blob id's digest, so the object store rejects
        // any other bytes without the client hashing the body again.
        let digest = blob_id
            .strip_prefix("sha256:")
            .filter(|hex| {
                hex.len() == 64
                    && hex
                        .bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            })
            .map(|hex| {
                (0..64)
                    .step_by(2)
                    .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).expect("hex digits"))
                    .collect::<Vec<u8>>()
            })
            .ok_or_else(|| {
                TransportError::new(
                    "sync.invalid_request",
                    "the blob id is not a sha256 blob id (§5.9.1)",
                )
            })?;
        self.check_request_bytes(bytes.len() as u64)?;
        let req = self.finish_request(
            self.agent
                .put(url)
                .header(
                    "content-type",
                    media_type.unwrap_or("application/octet-stream"),
                )
                .header("x-amz-checksum-sha256", ssp2::util::base64(&digest)),
            None,
        )?;
        let resp = req
            .send(bytes)
            .map_err(|e| http_err("signed blob upload failed", e))?;
        read_body(resp, None, self.policy.max_response_bytes, None)?;
        Ok(())
    }

    fn realtime_connect(&mut self, client_id: &str) -> Result<(), TransportError> {
        NativeTransport::realtime_connect(self, client_id)
    }

    fn realtime_send(&mut self, text: &str) -> Result<(), TransportError> {
        self.send_message(Message::Text(text.to_owned().into()))
    }

    fn realtime_close(&mut self) -> Result<(), TransportError> {
        self.shutdown();
        Ok(())
    }

    fn round_deadline(&self) -> Option<Duration> {
        NativeTransport::round_deadline(self)
    }

    fn set_round_deadline(&mut self, deadline: Option<std::time::Instant>) {
        NativeTransport::set_round_deadline(self, deadline);
    }

    fn set_idle_bound(&mut self, bound: Option<Duration>) {
        self.drive_bound = bound;
    }

    fn set_client_id(&mut self, client_id: &str) {
        self.client_id = client_id.to_owned();
    }

    fn set_round(&mut self, attempt: Option<u64>) {
        self.round_attempt = attempt;
    }
}

#[cfg(test)]
mod transfer_tests;
