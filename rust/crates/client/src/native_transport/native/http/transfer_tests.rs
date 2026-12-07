use super::super::ws::ws_err;
use super::*;
use crate::{SegmentRequest, Transport};
use std::sync::Arc;
use ureq::unversioned::resolver::DefaultResolver;
use ureq::unversioned::transport::{ConnectionDetails, Connector};

const SECRET: &str =
    "https://user:password@cdn.example/secret-capability-path?secret-query=value#secret-fragment";

#[derive(Debug)]
struct SecretError;
impl std::fmt::Display for SecretError {
    fn fmt(&self, _: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        panic!("transport error must never be formatted")
    }
}
impl std::error::Error for SecretError {}

#[derive(Debug)]
struct FailingConnector(&'static str);
impl Connector for FailingConnector {
    type Out = ();
    fn connect(&self, _: &ConnectionDetails, _: Option<()>) -> Result<Option<()>, ureq::Error> {
        Err(match self.0 {
            "io" => ureq::Error::Io(std::io::Error::new(
                std::io::ErrorKind::ConnectionRefused,
                format!("404 {SECRET}"),
            )),
            "tls" => ureq::Error::Tls(SECRET),
            "request" => ureq::Error::BadUri(SECRET.into()),
            "timeout" => ureq::Error::Timeout(ureq::Timeout::RecvResponse),
            "round_deadline" => ureq::Error::Timeout(ureq::Timeout::Global),
            "404" => ureq::Error::StatusCode(404),
            "401" => ureq::Error::StatusCode(401),
            "403" => ureq::Error::StatusCode(403),
            "503" => ureq::Error::StatusCode(503),
            _ => ureq::Error::Other(Box::new(SecretError)),
        })
    }
}

#[test]
fn injected_http_failures_never_expose_capabilities_or_format_the_cause() {
    for kind in [
        "io",
        "tls",
        "request",
        "timeout",
        "round_deadline",
        "unknown",
        "404",
        "401",
        "403",
        "503",
    ] {
        for operation in [
            "sync",
            "remote",
            "segment",
            "signed_segment",
            "blob",
            "signed_blob",
            "upload",
            "grant",
            "signed_put",
        ] {
            let mut transport =
                NativeTransport::new("http://127.0.0.1", &serde_json::json!({}), None).unwrap();
            transport.agent = ureq::Agent::with_parts(
                ureq::Agent::config_builder().build(),
                FailingConnector(kind),
                DefaultResolver::default(),
            );
            let mut progress = |_| {};
            let result = match operation {
                "sync" => transport.sync(&[]).map(|_| ()),
                "remote" => transport.remote_operation(&[]).map(|_| ()),
                "segment" => transport.download_segment(&SegmentRequest { segment_id: "sha256:test".into(), table: "tasks".into(), requested_scopes_json: "{}".into(), byte_length: 1 << 20 }, &mut progress).map(|_| ()),
                "signed_segment" => transport.fetch_url("http://127.0.0.1/secret-capability-path?secret-query=value#secret-fragment", 1 << 20, &mut progress).map(|_| ()),
                "blob" => transport.blob_download("sha256:test", None).map(|_| ()),
                "signed_blob" => transport.fetch_blob_url("http://127.0.0.1/secret-capability-path?secret-query=value#secret-fragment", None).map(|_| ()),
                "upload" => transport.blob_upload("sha256:test", &[], None),
                "grant" => transport.blob_upload_grant("sha256:test", 0, None).map(|_| ()),
                _ => transport.blob_put_url(&format!("sha256:{}", "0".repeat(64)), "http://127.0.0.1/secret-capability-path?secret-query=value#secret-fragment", &[], None),
            };
            let error = result.unwrap_err();
            let expected_code = match (operation, kind) {
                (_, "timeout" | "round_deadline") => "transport.timeout",
                ("segment" | "signed_segment", _) => "sync.transport_failed",
                ("blob", "404") => "blob.not_found",
                ("blob", "401") => "sync.auth_required",
                ("blob", "403") => "blob.forbidden",
                _ => "transport.failed",
            };
            assert_eq!(error.code, expected_code, "{operation} {kind}");
            let details = error.details.unwrap();
            assert_eq!(
                details["causeKind"],
                match kind {
                    "io" => "connect",
                    "404" | "401" | "403" | "503" => "status",
                    other => other,
                }
            );
            assert_eq!(
                details.get("httpStatus").and_then(|value| value.as_u64()),
                kind.parse::<u64>().ok()
            );
            let rendered = format!("{}{}", error.message, details);
            for secret in [
                "http://",
                "https://",
                "password",
                "secret-capability-path",
                "secret-query",
                "secret-fragment",
            ] {
                assert!(!rendered.contains(secret), "{operation} {kind}");
            }
            assert!(details.get("causeMessage").is_none());
            assert!(details.get("path").is_none());
        }
    }
}

#[test]
fn injected_body_and_websocket_errors_do_not_expose_payloads_or_source_chains() {
    struct FailingRead;
    impl std::io::Read for FailingRead {
        fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
            Err(std::io::Error::other(SECRET))
        }
    }
    let response = ureq::http::Response::builder()
        .status(200)
        .body(ureq::Body::builder().reader(FailingRead))
        .unwrap();
    let error = segment_error(read_body(response, None, None, None).unwrap_err());
    assert_eq!(error.code, "sync.transport_failed");
    assert_eq!(error.message, "segment transfer failed");
    assert_eq!(
        error.details,
        Some(serde_json::json!({ "causeKind": "body", "httpStatus": 200 }))
    );
    for cause in [
        tungstenite::Error::Io(std::io::Error::other(SecretError)),
        tungstenite::Error::Http(Box::new(
            tungstenite::http::Response::builder()
                .status(403)
                .header("location", SECRET)
                .body(Some(SECRET.as_bytes().to_vec()))
                .unwrap(),
        )),
    ] {
        let error = ws_err("realtime connection failed", cause);
        assert_eq!(error.message, "realtime connection failed");
        let details = error.details.unwrap();
        assert!(details.get("path").is_none());
        assert!(details.get("causeMessage").is_none());
        assert!(!details.to_string().contains("secret"));
    }
}

#[test]
fn body_read_timeouts_are_classified_through_ureq_wrapping() {
    // Direct: Error::into_io boxes a non-io ureq error as io::Error::other.
    let direct = ureq::Error::Timeout(ureq::Timeout::RecvBody).into_io();
    assert_eq!(timeout_cause(&direct), Some("timeout"));
    // Compressed: gzip wraps the io error again as Error::Decompress.
    let wrapped = ureq::Error::Decompress(
        "gzip",
        ureq::Error::Timeout(ureq::Timeout::Global).into_io(),
    )
    .into_io();
    assert_eq!(timeout_cause(&wrapped), Some("round_deadline"));
    // Only the drive bound sets per-read and per-write timeouts.
    for reason in [ureq::Timeout::PerRead, ureq::Timeout::PerWrite] {
        assert_eq!(
            timeout_cause(&ureq::Error::Timeout(reason).into_io()),
            Some("drive")
        );
        let error = http_err("sync request failed", ureq::Error::Timeout(reason));
        assert_eq!(error.code, "sync.idle_timeout");
        assert_eq!(error.details, None, "the round adds the drive's details");
    }
    // A plain socket timeout and a non-timeout are handled too.
    assert_eq!(
        timeout_cause(&std::io::Error::new(std::io::ErrorKind::TimedOut, "plain")),
        Some("timeout")
    );
    assert_eq!(timeout_cause(&std::io::Error::other("other")), None);
    assert_eq!(timeout_cause(&ureq::Error::StatusCode(500).into_io()), None);
}

#[test]
fn body_read_wrapped_timeouts_surface_the_typed_code() {
    struct TimeoutRead(bool);
    impl std::io::Read for TimeoutRead {
        fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
            Err(if self.0 {
                ureq::Error::Timeout(ureq::Timeout::RecvBody).into_io()
            } else {
                ureq::Error::Decompress(
                    "gzip",
                    ureq::Error::Timeout(ureq::Timeout::RecvBody).into_io(),
                )
                .into_io()
            })
        }
    }
    for compressed in [false, true] {
        let response = ureq::http::Response::builder()
            .status(200)
            .body(ureq::Body::builder().reader(TimeoutRead(compressed)))
            .unwrap();
        let error = read_body(response, None, None, None).unwrap_err();
        assert_eq!(error.code, "transport.timeout", "{compressed}");
        assert_eq!(
            error.details,
            Some(serde_json::json!({ "causeKind": "timeout" }))
        );
    }
}

#[test]
fn policy_validation_rejects_zero_and_unrepresentable_bounds() {
    assert_eq!(
        HostTransportPolicy {
            request_timeout: Some(Duration::ZERO),
            ..Default::default()
        }
        .validate()
        .unwrap_err(),
        "sync.invalid_request: transport config requestTimeoutMs is out of range"
    );
    assert_eq!(
        HostTransportPolicy {
            round_deadline: Some(Duration::MAX),
            ..Default::default()
        }
        .validate()
        .unwrap_err(),
        "sync.invalid_request: transport config roundDeadlineMs is out of range"
    );
    for interval in [Duration::ZERO, Duration::MAX / 2 + Duration::from_secs(1)] {
        assert_eq!(
            HostTransportPolicy {
                realtime_heartbeat: Some(interval),
                ..Default::default()
            }
            .validate()
            .unwrap_err(),
            "sync.invalid_request: transport config realtimeHeartbeatMs is out of range"
        );
    }
    assert!(HostTransportPolicy {
        max_request_bytes: Some(0),
        ..Default::default()
    }
    .validate()
    .is_err());
    assert!(HostTransportPolicy {
        max_response_bytes: Some(0),
        ..Default::default()
    }
    .validate()
    .is_err());
    // A programmatic zero or an unrepresentable duration matches the
    // JSON rejection instead of panicking at `Instant::now() + budget`.
    assert!(HostTransportPolicy::default().validate().is_ok());
    assert_eq!(
        HostTransportPolicy::from_config(&serde_json::json!({ "requestTimeoutMs": 0 }))
            .unwrap_err(),
        "sync.invalid_request: transport config requestTimeoutMs must be a positive integer"
    );
}

#[test]
fn set_policy_rejects_invalid_and_preserves_the_current_policy() {
    let mut transport =
        NativeTransport::new("http://127.0.0.1", &serde_json::json!({}), None).unwrap();
    assert_eq!(transport.policy.max_response_bytes, None);
    let error = transport
        .set_policy(HostTransportPolicy {
            max_response_bytes: Some(0),
            ..Default::default()
        })
        .unwrap_err();
    assert_eq!(
        error,
        "sync.invalid_request: transport config maxResponseBytes must be a positive integer"
    );
    assert_eq!(transport.policy.max_response_bytes, None);
}

#[test]
fn an_expired_round_deadline_is_typed_and_cleared_for_the_next_round() {
    let mut transport =
        NativeTransport::new("http://127.0.0.1:9", &serde_json::json!({}), None).unwrap();
    transport.set_round_deadline(Some(std::time::Instant::now() - Duration::from_secs(1)));
    let error = transport.blob_download("sha256:test", None).unwrap_err();
    assert_eq!(error.code, "transport.timeout");
    assert_eq!(
        error.details,
        Some(serde_json::json!({ "causeKind": "round_deadline" }))
    );
    // Clearing the scope leaves no stale deadline for the next round.
    transport.set_round_deadline(None);
    assert!(transport.round_remaining().is_ok());
}

#[test]
fn an_expired_round_deadline_refuses_before_queuing_a_realtime_send() {
    let mut transport =
        NativeTransport::new("http://127.0.0.1:9", &serde_json::json!({}), None).unwrap();
    transport.set_round_deadline(Some(std::time::Instant::now() - Duration::from_secs(1)));
    // The refusal precedes the connection check, so a not-connected
    // transport reports the typed round timeout and leaves no frame
    // queued behind it for a later send.
    let error = transport.realtime_send("blocked").unwrap_err();
    assert_eq!(error.code, "transport.timeout");
    assert_eq!(
        error.details,
        Some(serde_json::json!({ "causeKind": "round_deadline" }))
    );
    // With the deadline cleared the same call reaches the connection
    // check instead.
    transport.set_round_deadline(None);
    let error = transport.realtime_send("blocked").unwrap_err();
    assert_eq!(error.code, "transport.failed");
}

#[test]
fn the_request_timeout_bounds_phases_and_the_round_deadline_bounds_the_call() {
    #[derive(Debug)]
    struct TimeoutRecording(Arc<Mutex<Vec<[Option<Duration>; 3]>>>);
    impl Connector for TimeoutRecording {
        type Out = ();
        fn connect(
            &self,
            details: &ConnectionDetails,
            _: Option<()>,
        ) -> Result<Option<()>, ureq::Error> {
            self.0.lock().unwrap().push([
                details.config.timeouts().global,
                details.config.timeout_per_read(),
                details.config.timeout_per_write(),
            ]);
            Err(ureq::Error::ConnectionFailed)
        }
    }
    let mut transport =
        NativeTransport::new("http://127.0.0.1", &serde_json::json!({}), None).unwrap();
    transport
        .set_policy(HostTransportPolicy {
            request_timeout: Some(Duration::from_millis(1234)),
            ..Default::default()
        })
        .unwrap();
    let timeouts = transport.agent.config().timeouts();
    for phase in [
        timeouts.resolve,
        timeouts.connect,
        timeouts.send_request,
        timeouts.recv_response,
    ] {
        assert_eq!(phase, Some(Duration::from_millis(1234)));
    }
    assert_eq!(timeouts.global, None, "the request bound is not end to end");
    assert_eq!(timeouts.recv_body, None, "a body is bounded by silence");
    let seen = Arc::new(Mutex::new(Vec::new()));
    transport.agent = ureq::Agent::with_parts(
        ureq::Agent::config_builder().build(),
        TimeoutRecording(Arc::clone(&seen)),
        DefaultResolver::default(),
    );
    let _ = transport.blob_upload("sha256:test", &[0u8; 4], None);
    transport.set_round_deadline(Some(std::time::Instant::now() + Duration::from_secs(60)));
    let _ = transport.blob_upload("sha256:test", &[0u8; 4], None);
    // §7.8: the drive bound caps every read and write, which restarts it,
    // and leaves the host's absolute ceiling as it is.
    transport.set_idle_bound(Some(Duration::from_secs(60)));
    let _ = transport.sync(&[]);
    let seen = seen.lock().unwrap();
    assert_eq!(
        seen[0],
        [None, None, None],
        "no round deadline, no call ceiling"
    );
    assert!(seen[1][0].is_some_and(|ceiling| ceiling <= Duration::from_secs(60)));
    assert_eq!(seen[1][1..], [None, None]);
    assert!(seen[2][0].is_some_and(|ceiling| ceiling <= Duration::from_secs(60)));
    let drive = Some(Duration::from_secs(60));
    assert_eq!(seen[2][1..], [drive, drive]);
}

#[test]
fn the_idle_bound_replaces_an_unbounded_or_longer_wait_and_keeps_a_shorter_one() {
    let idle = Duration::from_secs(30);
    let unbounded = NextTimeout::default();
    assert_eq!(idle_bound(unbounded, idle).after, UreqDuration::Exact(idle));
    let longer = NextTimeout {
        after: UreqDuration::from_secs(90),
        per_read: Some(UreqDuration::from_secs(7)),
        ..NextTimeout::default()
    };
    let bounded = idle_bound(longer, idle);
    assert_eq!(bounded.after, UreqDuration::Exact(idle));
    assert_eq!(bounded.reason, UreqTimeout::RecvBody);
    assert_eq!(
        bounded.per_read, longer.per_read,
        "per-read cap passes through"
    );
    let shorter = NextTimeout {
        after: UreqDuration::from_secs(5),
        ..NextTimeout::default()
    };
    assert_eq!(idle_bound(shorter, idle), shorter);
}
