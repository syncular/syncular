use super::*;
use std::io::{BufRead, BufReader, Write};
use std::sync::Mutex;
use std::time::SystemTime;

#[test]
fn an_undrained_inbound_buffer_past_its_limit_ends_the_connection() {
    const DELTA_BYTES: usize = 1024 * 1024;
    let deltas = INBOUND_BUFFER_LIMIT_BYTES / DELTA_BYTES + 1;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let (socket, _) = listener.accept().unwrap();
        let mut socket = tungstenite::accept(socket).unwrap();
        for _ in 0..deltas {
            let mut frame = vec![crate::REALTIME_TAG_DELTA];
            frame.resize(DELTA_BYTES + 1, 7);
            socket
                .send(tungstenite::Message::Binary(frame.into()))
                .unwrap();
        }
        while !matches!(socket.read(), Ok(tungstenite::Message::Close(_)) | Err(_)) {}
    });
    let (woke, wakes) = mpsc::channel::<()>();
    let mut transport = HostTransport::from_config_with_notify(
        &serde_json::json!({"baseUrl": base}),
        Some(Arc::new(move || {
            let _ = woke.send(());
        })),
    )
    .unwrap();
    transport.realtime_connect("c1").unwrap();
    // One wake per buffered frame: every delta, then the loss.
    for _ in 0..=deltas {
        wakes.recv().unwrap();
    }
    let inbound = transport.take_inbound();
    assert_eq!(inbound.len(), deltas + 1);
    assert!(inbound[..deltas]
        .iter()
        .all(|frame| matches!(frame, Inbound::Binary(bytes) if bytes.len() == DELTA_BYTES)));
    assert!(matches!(
        &inbound[deltas],
        Inbound::Disconnected(error) if error.code == "transport.failed"
            && error.details.as_ref().and_then(|d| d.get("causeKind"))
                == Some(&serde_json::json!("inbound_overflow"))
    ));
    transport.shutdown();
    server.join().unwrap();
}

#[test]
fn the_first_heartbeat_arms_silence_detection() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let (beat, heartbeat) = mpsc::channel::<()>();
    let server = std::thread::spawn(move || {
        let (socket, _) = listener.accept().unwrap();
        let mut socket = tungstenite::accept(socket).unwrap();
        socket
            .send(tungstenite::Message::Text("{\"event\":\"hello\"}".into()))
            .unwrap();
        heartbeat.recv().unwrap();
        socket
            .send(tungstenite::Message::Text(
                "{\"event\":\"heartbeat\",\"data\":{\"timestamp\":1}}".into(),
            ))
            .unwrap();
        // Then silence until the client gives up on the socket.
        while socket.read().is_ok() {}
    });
    let (woke, wakes) = mpsc::channel::<()>();
    let mut transport = HostTransport::from_config_with_notify(
        &serde_json::json!({"baseUrl": base, "realtimeHeartbeatMs": 50}),
        Some(Arc::new(move || {
            let _ = woke.send(());
        })),
    )
    .unwrap();
    transport.realtime_connect("c1").unwrap();
    wakes.recv_timeout(Duration::from_secs(10)).unwrap();
    // §8.5: before the first heartbeat no silence bound applies, so five
    // intervals of silence keep the socket.
    assert!(wakes.recv_timeout(Duration::from_millis(250)).is_err());
    beat.send(()).unwrap();
    for _ in 0..2 {
        wakes.recv_timeout(Duration::from_secs(10)).unwrap();
    }
    let inbound = transport.take_inbound();
    assert_eq!(inbound.len(), 3);
    assert!(matches!(&inbound[0], Inbound::Text(_)));
    assert!(matches!(&inbound[1], Inbound::Text(text) if text.contains("heartbeat")));
    assert!(matches!(
        &inbound[2],
        Inbound::Disconnected(error) if error.code == "transport.timeout"
            && error.details == Some(serde_json::json!({ "causeKind": "heartbeat" }))
    ));
    transport.shutdown();
    server.join().unwrap();
}

#[test]
fn segment_and_blob_reads_stop_past_the_declared_byte_length() {
    for case in ["segment", "signed_segment", "blob", "signed_blob"] {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(socket.try_clone().unwrap());
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" {
                    break;
                }
            }
            let body = vec![7u8; 4 << 20];
            // The client stops reading, so the rest of the write may fail.
            let _ = write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = socket.write_all(&body);
        });
        let mut transport =
            HostTransport::from_config(&serde_json::json!({ "baseUrl": base })).unwrap();
        let mut progress = |_| {};
        let bytes = match case {
            "segment" => transport.download_segment(
                &SegmentRequest {
                    segment_id: "sha256:test".into(),
                    table: "tasks".into(),
                    requested_scopes_json: "{}".into(),
                    byte_length: 16,
                },
                &mut progress,
            ),
            "signed_segment" => transport.fetch_url(&format!("{base}/signed"), 16, &mut progress),
            "blob" => {
                transport
                    .blob_download("sha256:test", Some(16))
                    .map(|download| match download {
                        BlobDownload::Bytes(bytes) => bytes,
                        BlobDownload::Url { .. } => panic!("expected inline bytes"),
                    })
            }
            _ => transport.fetch_blob_url(&format!("{base}/signed"), Some(16)),
        }
        .unwrap();
        // §5.4: reading ends with the chunk that passes the cap; the
        // client rejects the longer body.
        assert!(
            bytes.len() > 16 && bytes.len() <= 16 + 64 * 1024,
            "{case} read {} bytes",
            bytes.len()
        );
        server.join().unwrap();
    }
}

#[test]
fn a_round_deadline_expiring_during_a_socket_send_is_the_typed_timeout() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let (release, released) = mpsc::channel::<()>();
    // The peer completes the upgrade and never reads, so the request's
    // send can only end at the round deadline.
    let server = std::thread::spawn(move || {
        let (socket, _) = listener.accept().unwrap();
        let _socket = tungstenite::accept(socket).unwrap();
        let _ = released.recv();
    });
    let mut transport = HostTransport::from_config(&serde_json::json!({"baseUrl": base})).unwrap();
    transport.realtime_connect("c1").unwrap();
    transport.set_round_deadline(Some(std::time::Instant::now() + Duration::from_millis(200)));
    let error = transport
        .realtime_sync(&vec![0u8; 32 * 1024 * 1024])
        .unwrap_err();
    assert_eq!(error.code, "transport.timeout");
    assert_eq!(
        error.details,
        Some(serde_json::json!({ "causeKind": "round_deadline" }))
    );
    assert!(matches!(
        &transport.take_inbound()[..],
        [Inbound::Disconnected(lost)] if lost.code == "transport.timeout"
    ));
    transport.shutdown();
    release.send(()).unwrap();
    server.join().unwrap();
}

#[test]
fn receipt_observer_covers_round_chunks_wakes_reconnect_and_overflow() {
    use ssp2::model::{Frame, Message, MsgKind};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let response = ssp2::encode_message(&Message {
        wire_version: ssp2::decode::WIRE_VERSION,
        msg_kind: MsgKind::Response,
        frames: vec![Frame::RespHeader {
            required_schema_version: None,
            latest_schema_version: None,
            log_epoch: "epoch".into(),
            reset_required: false,
        }],
    });
    let server_response = response.clone();
    let server = std::thread::spawn(move || {
        for _ in 0..2 {
            let (socket, _) = listener.accept().unwrap();
            let mut socket = tungstenite::accept(socket).unwrap();
            assert!(matches!(
                socket.read().unwrap(),
                tungstenite::Message::Binary(_)
            ));
            socket
                .send(tungstenite::Message::Binary(
                    vec![crate::REALTIME_TAG_DELTA, 7].into(),
                ))
                .unwrap();
            socket
                .send(tungstenite::Message::Text("wake".into()))
                .unwrap();
            let split = server_response.len() / 2;
            for part in [&server_response[..split], &server_response[split..]] {
                let mut chunk = vec![crate::REALTIME_TAG_ROUND];
                chunk.extend_from_slice(part);
                socket
                    .send(tungstenite::Message::Binary(chunk.into()))
                    .unwrap();
            }
            assert!(matches!(
                socket.read().unwrap(),
                tungstenite::Message::Close(_)
            ));
        }
    });
    let mut transport = HostTransport::from_config(&serde_json::json!({"baseUrl": base})).unwrap();
    let (sender, receiver) = mpsc::sync_channel(4);
    let (small_sender, small_receiver) = mpsc::sync_channel(1);
    transport.set_realtime_receipt_observer(Some(sender));
    for round in 0..2 {
        transport.realtime_connect("c1").unwrap();
        let before = SystemTime::now();
        assert_eq!(transport.realtime_sync(b"request").unwrap(), response);
        let after = SystemTime::now();
        if round == 0 {
            let receipts = [
                receiver.recv().unwrap(),
                receiver.recv().unwrap(),
                receiver.recv().unwrap(),
                receiver.recv().unwrap(),
            ];
            assert_eq!(
                receipts.map(|r| r.kind),
                [
                    RealtimeReceiptKind::Delta,
                    RealtimeReceiptKind::Text,
                    RealtimeReceiptKind::Round,
                    RealtimeReceiptKind::Round
                ]
            );
            assert_eq!(
                receipts.map(|r| r.bytes),
                [
                    2,
                    4,
                    1 + response.len() / 2,
                    1 + response.len() - response.len() / 2
                ]
            );
            assert!(receipts
                .iter()
                .all(|r| r.received_at >= before && r.received_at <= after));
            assert!(
                matches!(&transport.take_inbound()[..], [Inbound::Binary(bytes), Inbound::Text(text)] if bytes == &[7] && text == "wake")
            );
            assert_eq!(transport.take_dropped_realtime_receipts(), 0);
            // A capacity-one channel proves loss is visible without blocking
            // the reader or its round waiter.
            transport.set_realtime_receipt_observer(Some(small_sender.clone()));
        } else {
            assert_eq!(
                small_receiver.recv().unwrap().kind,
                RealtimeReceiptKind::Delta
            );
            assert_eq!(transport.take_dropped_realtime_receipts(), 3);
            assert_eq!(transport.take_dropped_realtime_receipts(), 0);
        }
        transport.shutdown();
    }
    server.join().unwrap();
}

#[test]
fn receipt_observer_reports_chunks_of_a_failed_round() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let (socket, _) = listener.accept().unwrap();
        let mut socket = tungstenite::accept(socket).unwrap();
        assert!(matches!(
            socket.read().unwrap(),
            tungstenite::Message::Binary(_)
        ));
        socket
            .send(tungstenite::Message::Binary(
                vec![crate::REALTIME_TAG_ROUND, b'S'].into(),
            ))
            .unwrap();
        socket
            .close(Some(tungstenite::protocol::CloseFrame {
                code: tungstenite::protocol::frame::coding::CloseCode::Normal,
                reason: "bye".into(),
            }))
            .unwrap();
    });
    let mut transport = HostTransport::from_config(&serde_json::json!({"baseUrl": base})).unwrap();
    let (sender, receiver) = mpsc::sync_channel(2);
    transport.set_realtime_receipt_observer(Some(sender));
    transport.realtime_connect("c1").unwrap();
    assert!(transport.realtime_sync(b"request").is_err());
    assert_eq!(receiver.recv().unwrap().kind, RealtimeReceiptKind::Round);
    let close = receiver.recv().unwrap();
    assert_eq!(close.kind, RealtimeReceiptKind::Close);
    assert_eq!(close.bytes, 5);
    assert_eq!(transport.take_dropped_realtime_receipts(), 0);
    transport.shutdown();
    server.join().unwrap();
}

#[test]
fn detached_round_uses_the_owned_socket_and_shutdown_releases_it() {
    use ssp2::model::{Frame, Message, MsgKind};
    use std::sync::mpsc::channel;
    for cancelled in [false, true] {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (entered_tx, entered_rx) = channel();
        let (release_tx, release_rx) = channel();
        let server = std::thread::spawn(move || {
            let (socket, _) = listener.accept().unwrap();
            let mut socket = tungstenite::accept(socket).unwrap();
            let request = socket.read().unwrap().into_data();
            assert_eq!(request[0], crate::REALTIME_TAG_ROUND);
            assert_eq!(
                ssp2::decode_message(&request[1..]).unwrap().msg_kind,
                MsgKind::Request
            );
            entered_tx.send(()).unwrap();
            release_rx.recv().unwrap();
            if !cancelled {
                let response = ssp2::encode_message(&Message {
                    wire_version: ssp2::decode::WIRE_VERSION,
                    msg_kind: MsgKind::Response,
                    frames: vec![Frame::RespHeader {
                        required_schema_version: None,
                        latest_schema_version: None,
                        log_epoch: "epoch".into(),
                        reset_required: true,
                    }],
                });
                let mut chunk = vec![crate::REALTIME_TAG_ROUND];
                chunk.extend(response);
                socket
                    .send(tungstenite::Message::Binary(chunk.into()))
                    .unwrap();
            }
        });
        let mut owner = HostTransport::from_config(&serde_json::json!({"baseUrl":base})).unwrap();
        owner.realtime_connect("detached-round").unwrap();
        let mut detached = owner.fork_round();
        let network = std::thread::spawn(move || {
            let request = ssp2::encode_message(&Message {
                wire_version: ssp2::decode::WIRE_VERSION,
                msg_kind: MsgKind::Request,
                frames: vec![
                    Frame::ReqHeader {
                        client_id: "detached-round".into(),
                        schema_version: 1,
                        log_epoch: None,
                        outbox_id: None,
                    },
                    Frame::PullHeader {
                        limit_commits: 0,
                        limit_snapshot_rows: 0,
                        max_snapshot_pages: 0,
                        accept: 3,
                        cursor: -1,
                        registration_digest: ssp2::registration::registration_digest([]),
                        echo_digest: None,
                    },
                ],
            });
            detached.realtime_sync(&request)
        });
        entered_rx.recv().unwrap();
        owner.set_header_source(HeaderSource::new(|_, _| {
            Ok(vec![("authorization".into(), "Bearer rotated".into())])
        }));
        assert!(owner.take_inbound().is_empty());
        if cancelled {
            owner.shutdown();
        }
        release_tx.send(()).unwrap();
        let response = network.join().unwrap();
        if cancelled {
            assert!(response.is_err());
        } else {
            assert_eq!(
                ssp2::decode_message(&response.unwrap()).unwrap().msg_kind,
                MsgKind::Response
            );
            owner.shutdown();
        }
        server.join().unwrap();
    }
}

fn minimal_response() -> Vec<u8> {
    use ssp2::model::{Frame, Message, MsgKind};
    ssp2::encode_message(&Message {
        wire_version: ssp2::decode::WIRE_VERSION,
        msg_kind: MsgKind::Response,
        frames: vec![Frame::RespHeader {
            required_schema_version: None,
            latest_schema_version: None,
            log_epoch: "epoch".into(),
            reset_required: true,
        }],
    })
}

#[test]
fn a_presigned_blob_put_sends_the_blob_id_digest_without_hashing_the_body() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(socket.try_clone().unwrap());
        let mut head = Vec::new();
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            if line == "\r\n" {
                break;
            }
            let (name, value) = line.trim_end().split_once(": ").unwrap_or((&line, ""));
            head.push(format!("{}: {value}", name.to_ascii_lowercase()));
        }
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
            .unwrap();
        head
    });
    let mut transport = HostTransport::from_config(&serde_json::json!({"baseUrl": base})).unwrap();
    let url = format!("{base}/bucket/key?X-Amz-Signature=x");
    // A blob id that is not a sha256 id is refused before any request.
    let error = transport
        .blob_put_url("sha256:AB", &url, b"body", None)
        .unwrap_err();
    assert_eq!(error.code, "sync.invalid_request");
    // The digest of the blob id differs from SHA-256("body"): the header
    // carries the given digest, so no body hash ran.
    transport
        .blob_put_url(&format!("sha256:{}", "ab".repeat(32)), &url, b"body", None)
        .unwrap();
    let head = server.join().unwrap();
    assert!(head.contains(
        &"x-amz-checksum-sha256: q6urq6urq6urq6urq6urq6urq6urq6urq6urq6urq6s=".to_owned()
    ));
    assert!(head.contains(&"content-length: 4".to_owned()));
}

#[test]
fn a_stalled_response_body_times_out_on_silence() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(socket.try_clone().unwrap());
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            if line == "\r\n" {
                break;
            }
        }
        socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n0123456789")
            .unwrap();
        // Withhold the rest until the client gives up and closes.
        let mut rest = Vec::new();
        let _ = std::io::Read::read_to_end(&mut reader, &mut rest);
    });
    let mut transport =
        HostTransport::from_config(&serde_json::json!({"baseUrl": base, "requestTimeoutMs": 200}))
            .unwrap();
    let mut received = 0;
    let error = transport
        .download_segment(
            &SegmentRequest {
                segment_id: "sha256:test".into(),
                table: "tasks".into(),
                requested_scopes_json: "{}".into(),
                byte_length: 1 << 20,
            },
            &mut |bytes| received = bytes,
        )
        .unwrap_err();
    assert_eq!(error.code, "transport.timeout");
    assert_eq!(
        error.details,
        Some(serde_json::json!({ "causeKind": "timeout" }))
    );
    server.join().unwrap();
}

#[test]
fn a_timed_out_socket_round_closes_the_socket_and_reports_the_loss() {
    use std::sync::mpsc::channel;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let (closed_tx, closed_rx) = channel();
    let server = std::thread::spawn(move || {
        let (socket, _) = listener.accept().unwrap();
        let mut socket = tungstenite::accept(socket).unwrap();
        socket.read().unwrap();
        // The head of a response that never finishes.
        let response = minimal_response();
        let mut chunk = vec![crate::REALTIME_TAG_ROUND];
        chunk.extend_from_slice(&response[..response.len() / 2]);
        socket
            .send(tungstenite::Message::Binary(chunk.into()))
            .unwrap();
        // The client must close; the tail is never delivered to a round.
        while let Ok(message) = socket.read() {
            if matches!(message, tungstenite::Message::Close(_)) {
                break;
            }
        }
        closed_tx.send(()).unwrap();
    });
    let mut transport = HostTransport::from_config(&serde_json::json!({"baseUrl": base})).unwrap();
    transport.realtime_connect("slow").unwrap();
    transport.set_round_deadline(Some(
        std::time::Instant::now() + std::time::Duration::from_millis(300),
    ));
    let error = transport.realtime_sync(b"request").unwrap_err();
    assert_eq!(error.code, "transport.timeout");
    closed_rx.recv().unwrap();
    let lost = transport
        .take_inbound()
        .into_iter()
        .filter(
            |inbound| matches!(inbound, Inbound::Disconnected(e) if e.code == "transport.timeout"),
        )
        .count();
    assert_eq!(lost, 1, "the loss is reported once");
    server.join().unwrap();
}

#[test]
fn a_request_larger_than_a_chunk_rides_as_several_round_chunks() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let request: Vec<u8> = (0..3 * 64 * 1024 + 5).map(|i| (i % 251) as u8).collect();
    let expected = request.clone();
    let server = std::thread::spawn(move || {
        let (socket, _) = listener.accept().unwrap();
        let mut socket = tungstenite::accept(socket).unwrap();
        let mut body = Vec::new();
        let mut messages = 0;
        while body.len() < expected.len() {
            let message = socket.read().unwrap().into_data();
            assert_eq!(message[0], crate::REALTIME_TAG_ROUND);
            body.extend_from_slice(&message[1..]);
            messages += 1;
        }
        assert_eq!(body, expected);
        assert_eq!(messages, 4);
        let mut chunk = vec![crate::REALTIME_TAG_ROUND];
        chunk.extend(minimal_response());
        socket
            .send(tungstenite::Message::Binary(chunk.into()))
            .unwrap();
    });
    let mut transport = HostTransport::from_config(&serde_json::json!({"baseUrl": base})).unwrap();
    transport.realtime_connect("chunked").unwrap();
    let response = transport.realtime_sync(&request).unwrap();
    assert_eq!(response, minimal_response());
    transport.shutdown();
    server.join().unwrap();
}

#[test]
fn segment_http_failures_have_named_codes_and_safe_cause_details() {
    for signed in [false, true] {
        for body_failure in [false, true] {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            let server =
                std::thread::spawn(move || {
                    let (mut socket, _) = listener.accept().unwrap();
                    let mut reader = BufReader::new(socket.try_clone().unwrap());
                    loop {
                        let mut line = String::new();
                        reader.read_line(&mut line).unwrap();
                        if line == "\r\n" {
                            break;
                        }
                        assert!(!line.is_empty());
                    }
                    socket.write_all(if body_failure {
                    b"HTTP/1.1 200 OK\r\nContent-Length: 999\r\nConnection: close\r\n\r\nshort"
                } else {
                    b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                }).unwrap();
                });
            let mut transport =
                HostTransport::from_config(&serde_json::json!({"baseUrl": base})).unwrap();
            let mut progress = |_| {};
            let error = if signed {
                transport.fetch_url(
                    &format!("{base}/signed?signature=secret"),
                    1 << 20,
                    &mut progress,
                )
            } else {
                transport.download_segment(
                    &SegmentRequest {
                        segment_id: "sha256:test".into(),
                        table: "tasks".into(),
                        requested_scopes_json: "{}".into(),
                        byte_length: 1 << 20,
                    },
                    &mut progress,
                )
            }
            .unwrap_err();
            assert_eq!(error.code, "sync.transport_failed");
            assert_eq!(error.message, "segment transfer failed");
            let details = error.details.unwrap();
            assert!(details.get("path").is_none());
            assert!(details.get("causeMessage").is_none());
            assert_eq!(
                details["causeKind"],
                if body_failure { "body" } else { "status" }
            );
            assert_eq!(details["httpStatus"], if body_failure { 200 } else { 403 });
            server.join().unwrap();
        }
    }
}

#[test]
fn blob_status_classification_uses_the_actual_http_response() {
    for (status, expected) in [
        (404, "blob.not_found"),
        (401, "sync.auth_required"),
        (403, "blob.forbidden"),
        (500, "transport.failed"),
    ] {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(socket.try_clone().unwrap());
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" {
                    break;
                }
                assert!(!line.is_empty());
            }
            let body = r#"{"code":"blob.not_found","message":"https://host/secret-path?secret-query#secret-fragment","retryable":false}"#;
            write!(socket, "HTTP/1.1 {status} Error\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        });
        let mut transport =
            HostTransport::from_config(&serde_json::json!({"baseUrl":base})).unwrap();
        let error = transport.blob_download("sha256:test", None).unwrap_err();
        assert_eq!(error.code, expected);
        assert_eq!(
            error.details,
            Some(serde_json::json!({
                "causeKind": "status",
                "httpStatus": status,
                "retryable": false
            }))
        );
        assert!(!error.message.contains("secret"));
        assert!(!error.message.contains("http"));
        server.join().unwrap();
    }
}

#[test]
fn refused_segment_connection_has_a_named_code_without_an_invented_status() {
    for signed in [false, true] {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        drop(listener);
        let mut transport =
            HostTransport::from_config(&serde_json::json!({"baseUrl": base})).unwrap();
        let mut progress = |_| {};
        let error = if signed {
            transport.fetch_url(
                &format!("{base}/signed?signature=secret"),
                1 << 20,
                &mut progress,
            )
        } else {
            transport.download_segment(
                &SegmentRequest {
                    segment_id: "sha256:test".into(),
                    table: "tasks".into(),
                    requested_scopes_json: "{}".into(),
                    byte_length: 1 << 20,
                },
                &mut progress,
            )
        }
        .unwrap_err();
        assert_eq!(error.code, "sync.transport_failed");
        assert!(error.details.as_ref().unwrap().get("httpStatus").is_none());
    }
}

#[test]
fn segment_http_reports_intermediate_bytes_for_direct_and_signed_urls() {
    for signed in [false, true] {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(socket.try_clone().unwrap());
            let mut headers = String::new();
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" {
                    break;
                }
                assert!(!line.is_empty());
                headers.push_str(&line.to_ascii_lowercase());
            }
            assert_eq!(headers.contains("authorization: bearer test"), !signed);
            assert_eq!(headers.contains("x-syncular-scopes:"), !signed);
            let bytes = vec![7; 128 * 1024 + 17];
            write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                bytes.len()
            )
            .unwrap();
            socket.write_all(&bytes).unwrap();
        });
        let mut transport =
            HostTransport::from_config(&serde_json::json!({ "baseUrl": base })).unwrap();
        transport.set_header_source(HeaderSource::new(|_, _| {
            Ok(vec![("authorization".into(), "Bearer test".into())])
        }));
        let mut updates = Vec::new();
        let mut progress = |bytes| updates.push(bytes);
        let bytes = if signed {
            transport
                .fetch_url(&format!("{base}/signed"), 1 << 20, &mut progress)
                .unwrap()
        } else {
            transport
                .download_segment(
                    &SegmentRequest {
                        segment_id: "sha256:test".into(),
                        table: "tasks".into(),
                        requested_scopes_json: "{}".into(),
                        byte_length: 1 << 20,
                    },
                    &mut progress,
                )
                .unwrap()
        };
        assert_eq!(bytes.len(), 128 * 1024 + 17);
        assert!(updates.iter().any(|n| *n > 0 && *n < bytes.len() as u64));
        assert_eq!(updates.last(), Some(&(bytes.len() as u64)));
        assert!(updates.windows(2).all(|pair| pair[0] < pair[1]));
        server.join().unwrap();
    }
}

#[test]
fn request_over_cap_is_refused_before_network() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let mut transport =
        HostTransport::from_config(&serde_json::json!({"baseUrl": base, "maxRequestBytes": 4}))
            .unwrap();
    let error = transport
        .blob_upload("sha256:test", &[0u8; 8], None)
        .unwrap_err();
    assert_eq!(error.code, "transport.request_too_large");
    assert_eq!(
        error.details,
        Some(serde_json::json!({ "limit": 4, "size": 8 }))
    );
    assert!(
        matches!(listener.accept(), Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock),
        "the request cap is checked before any connection"
    );
}

#[test]
fn credential_bearing_redirects_are_refused_without_contacting_the_destination() {
    for credentials in ["headers", "userinfo", "password"] {
        for redirects in ["deny", "follow"] {
            let destination = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            destination.set_nonblocking(true).unwrap();
            let location = format!("http://{}/landed", destination.local_addr().unwrap());
            let origin = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            let host = origin.local_addr().unwrap();
            let base = match credentials {
                "headers" => format!("http://{host}"),
                "userinfo" => format!("http://user:secret@{host}"),
                _ => format!("http://:secret@{host}"),
            };
            let server = std::thread::spawn(move || {
                let (mut socket, _) = origin.accept().unwrap();
                let mut reader = BufReader::new(socket.try_clone().unwrap());
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line == "\r\n" {
                        break;
                    }
                }
                let _ = write!(
                    socket,
                    "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
            });
            let mut transport = HostTransport::from_config(&serde_json::json!({
                "baseUrl": base,
                "redirects": redirects,
            }))
            .unwrap();
            if credentials == "headers" {
                transport.set_header_source(HeaderSource::new(|_, _| {
                    Ok(vec![("authorization".into(), "Bearer secret".into())])
                }));
            }
            let error = transport.blob_download("sha256:test", None).unwrap_err();
            assert_eq!(
                error.code, "transport.redirect",
                "{credentials} {redirects}"
            );
            let details = error.details.unwrap();
            assert_eq!(details["causeKind"], "redirect");
            assert_eq!(details["httpStatus"], 302);
            assert!(
                matches!(destination.accept(), Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock),
                "{credentials} {redirects}: the destination is never contacted"
            );
            server.join().unwrap();
        }
    }
}

#[test]
fn websocket_handshake_redirects_obey_the_redirect_policy() {
    // The handshake request carries the header source's headers and the realtime
    // URL's query, so a redirect response is an error and never replays
    // them to the Location. The Location points at a second listener so
    // the test can prove it was never contacted. A `follow` policy cannot
    // establish at all and fails before any connection (see
    // `tests/realtime_disconnect.rs`).
    for credential in ["headers", "userinfo", "query", "none"] {
        let redirects = "deny";
        let destination = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let destination_addr = destination.local_addr().unwrap();
        let location = format!("ws://{destination_addr}/realtime");
        // The redirect target answers every handshake with 400 and stops
        // on an explicit sentinel connection, so a leaked redirect fails
        // the assertions below instead of hanging the test.
        let landed = Arc::new(Mutex::new(Vec::new()));
        let landed_writer = Arc::clone(&landed);
        let destination_thread = std::thread::spawn(move || loop {
            let (mut socket, _) = destination.accept().unwrap();
            let mut reader = BufReader::new(socket.try_clone().unwrap());
            let mut head = String::new();
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" {
                    break;
                }
                head.push_str(&line);
            }
            let sentinel = head.starts_with("GET /sentinel");
            landed_writer.lock().unwrap().push(head);
            let _ = write!(
                socket,
                "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            if sentinel {
                break;
            }
        });
        let origin = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin_addr = origin.local_addr().unwrap();
        let ws_url = match credential {
            "userinfo" => Some(format!("ws://user:secret@{origin_addr}/realtime")),
            "query" => Some(format!("ws://{origin_addr}/realtime?token=secret")),
            _ => None,
        };
        let (head_tx, head_rx) = std::sync::mpsc::channel();
        let origin_thread = std::thread::spawn(move || {
            let (mut socket, _) = origin.accept().unwrap();
            let mut reader = BufReader::new(socket.try_clone().unwrap());
            let mut head = String::new();
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" {
                    break;
                }
                head.push_str(&line);
            }
            let _ = head_tx.send(head);
            let _ = write!(
                socket,
                "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
        });
        let mut config = serde_json::json!({
            "baseUrl": format!("http://{origin_addr}"),
            "redirects": redirects,
        });
        if let Some(ws_url) = &ws_url {
            config["wsUrl"] = serde_json::json!(ws_url);
        }
        let mut transport = HostTransport::from_config(&config).unwrap();
        if credential == "headers" {
            transport.set_header_source(HeaderSource::new(|_, _| {
                Ok(vec![("authorization".into(), "Bearer secret".into())])
            }));
        }
        let result = transport.realtime_connect("c1");
        // Stop the responder even when the redirect was refused; the
        // sentinel is the only connection it may have seen.
        let mut sentinel = std::net::TcpStream::connect(destination_addr).unwrap();
        let _ = write!(sentinel, "GET /sentinel HTTP/1.1\r\nHost: sentinel\r\n\r\n");
        destination_thread.join().unwrap();
        let landed = landed.lock().unwrap().clone();
        origin_thread.join().unwrap();
        let error = result.unwrap_err();
        assert_eq!(
            error.code, "transport.redirect",
            "{credential}: a refused handshake redirect surfaces the redirect code"
        );
        let details = error.details.unwrap();
        assert_eq!(details["causeKind"], "redirect");
        assert_eq!(details["httpStatus"], 302);
        assert_eq!(
            landed.len(),
            1,
            "{credential}: the redirect target is never contacted: {landed:?}"
        );
        assert!(landed[0].starts_with("GET /sentinel"), "{landed:?}");
        let head = head_rx.recv().unwrap();
        if credential == "userinfo" {
            assert!(
                !head.contains("secret"),
                "the handshake request line drops URL userinfo"
            );
        }
        if credential == "query" {
            assert!(
                head.contains("token=secret"),
                "the handshake request line carries the realtime query"
            );
        }
    }
}

// 200000 decoded bytes in 548 compressed bytes: a decompression bomb the
// decoded cap must stop before the buffer grows.
const GZIP_BOMB: [u8; 548] = [
    0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0xff, 0xed, 0xc9, 0xb1, 0x11, 0x80, 0x20,
    0x10, 0x00, 0xb0, 0x59, 0x1c, 0x80, 0xa1, 0xfe, 0x90, 0xb3, 0x41, 0xf0, 0x7c, 0x2d, 0xd8, 0xde,
    0x09, 0xdc, 0x20, 0x69, 0x93, 0x6b, 0xd4, 0xb7, 0xc7, 0x5d, 0xb2, 0x1d, 0x67, 0x1b, 0x4f, 0xb9,
    0x62, 0xf5, 0x19, 0xfb, 0x96, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42,
    0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08,
    0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21,
    0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84,
    0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10,
    0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42,
    0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08,
    0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21,
    0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84,
    0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10,
    0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42,
    0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08,
    0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21,
    0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84,
    0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10,
    0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42,
    0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08,
    0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21,
    0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84,
    0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10,
    0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42,
    0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08,
    0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21,
    0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84,
    0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10,
    0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42,
    0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08,
    0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21,
    0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84,
    0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0x10,
    0x42, 0x08, 0x21, 0x84, 0x10, 0x42, 0x08, 0x21, 0x84, 0xf8, 0x8b, 0x0f, 0xdb, 0x82, 0xf4, 0xa9,
    0x40, 0x0d, 0x03, 0x00,
];

#[test]
fn decoded_response_cap_counts_decompressed_bytes() {
    for cap in [200000u64, 199999] {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(socket.try_clone().unwrap());
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" {
                    break;
                }
            }
            let _ = write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                GZIP_BOMB.len()
            );
            let _ = socket.write_all(&GZIP_BOMB);
        });
        let mut transport = HostTransport::from_config(
            &serde_json::json!({"baseUrl": base, "maxResponseBytes": cap}),
        )
        .unwrap();
        let result = transport.fetch_blob_url(&format!("{base}/signed"), None);
        if cap == 200000 {
            let body = result.expect("a cap equal to the decoded size admits the body");
            assert_eq!(body.len(), 200000);
        } else {
            let error = result.unwrap_err();
            assert_eq!(error.code, "transport.response_too_large");
            assert_eq!(error.details, Some(serde_json::json!({ "limit": cap })));
        }
        server.join().unwrap();
    }
}

#[test]
fn a_json_http_error_body_reaches_the_caller() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let body = r#"{"code":"sync.invalid_client_id","category":"invalid-request","retryable":false,"recommendedAction":"resetClientId","message":"clientId is bound to a different actor in this partition (§1.5)","details":{"actorId":"actor-b"}}"#;
    let server = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(socket.try_clone().unwrap());
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            if line == "\r\n" {
                break;
            }
        }
        let _ = write!(
            socket,
            "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
    });
    let mut transport = HostTransport::from_config(&serde_json::json!({"baseUrl": base})).unwrap();
    let error = transport.sync(&[]).unwrap_err();
    assert_eq!(error.code, "sync.invalid_client_id");
    assert_eq!(
        error.message,
        "clientId is bound to a different actor in this partition (§1.5)"
    );
    let details = error.details.unwrap();
    assert_eq!(details["recommendedAction"], "resetClientId");
    assert_eq!(details["category"], "invalid-request");
    assert_eq!(details["retryable"], false);
    assert_eq!(details["httpStatus"], 400);
    assert_eq!(details["actorId"], "actor-b");
    server.join().unwrap();
}

/// Answer one HTTP request per status, in order, and return each request
/// head lowercased. A 401 carries the server's `sync.auth_required` body.
fn answer(
    listener: std::net::TcpListener,
    statuses: Vec<u16>,
) -> std::thread::JoinHandle<Vec<String>> {
    std::thread::spawn(move || {
        statuses
            .into_iter()
            .map(|status| {
                use std::io::Read;
                let (mut socket, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(socket.try_clone().unwrap());
                let mut head = String::new();
                let mut length = 0;
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line == "\r\n" {
                        break;
                    }
                    let line = line.to_ascii_lowercase();
                    if let Some(value) = line.strip_prefix("content-length:") {
                        length = value.trim().parse().unwrap();
                    }
                    head.push_str(&line);
                }
                reader.read_exact(&mut vec![0; length]).unwrap();
                let body = if status == 401 {
                    r#"{"code":"sync.auth_required","message":"host authentication required"}"#
                } else {
                    "ok"
                };
                write!(
                    socket,
                    "HTTP/1.1 {status} Reply\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .unwrap();
                head
            })
            .collect()
    })
}

fn bearer(token: &str) -> Vec<(String, String)> {
    vec![("authorization".to_owned(), format!("Bearer {token}"))]
}

#[test]
fn transport_config_headers_are_refused() {
    let error = HostTransport::from_config(&serde_json::json!({
        "baseUrl": "http://127.0.0.1:1",
        "headers": { "authorization": "Bearer static" }
    }))
    .err()
    .unwrap();
    assert!(error.starts_with("sync.invalid_request:"), "{error}");
}

#[test]
fn each_host_request_reads_its_context_and_signed_urls_carry_no_host_headers() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = answer(listener, vec![200; 7]);
    let contexts = Arc::new(Mutex::new(Vec::new()));
    let seen = contexts.clone();
    let mut transport =
        HostTransport::from_config(&serde_json::json!({ "baseUrl": base })).unwrap();
    transport.set_header_source(HeaderSource::new(move |context, rejected| {
        assert!(rejected.is_none());
        let mut seen = seen.lock().unwrap();
        seen.push(context.clone());
        let mut headers = bearer(&(seen.len() - 1).to_string());
        headers.push(("sentry-trace".into(), format!("trace-{}", seen.len() - 1)));
        Ok(headers)
    }));
    transport.set_client_id("c1");
    transport.set_round(Some(7));
    transport.sync(b"sync").unwrap();
    transport
        .download_segment(
            &SegmentRequest {
                segment_id: "sha256:test".into(),
                table: "tasks".into(),
                requested_scopes_json: "{}".into(),
                byte_length: 1 << 20,
            },
            &mut |_| {},
        )
        .unwrap();
    transport.set_round(None);
    transport.remote_operation(b"operation").unwrap();
    transport.blob_upload("sha256:test", b"blob", None).unwrap();
    transport
        .fetch_url(&format!("{base}/signed-segment"), 1 << 20, &mut |_| {})
        .unwrap();
    transport
        .fetch_blob_url(&format!("{base}/signed-blob"), None)
        .unwrap();
    transport
        .blob_put_url(
            &format!("sha256:{}", "0".repeat(64)),
            &format!("{base}/signed-put"),
            b"blob",
            None,
        )
        .unwrap();
    let heads = server.join().unwrap();
    for (index, head) in heads[..4].iter().enumerate() {
        assert!(
            head.contains(&format!("authorization: bearer {index}")),
            "{head}"
        );
        assert!(
            head.contains(&format!("sentry-trace: trace-{index}")),
            "{head}"
        );
    }
    for head in &heads[4..] {
        assert!(!head.contains("authorization:"), "{head}");
        assert!(!head.contains("sentry-trace:"), "{head}");
    }
    let context = |round, target| HeaderContext {
        client_id: "c1".into(),
        round,
        target,
    };
    assert_eq!(
        *contexts.lock().unwrap(),
        vec![
            context(Some(7), HeaderTarget::Sync),
            context(Some(7), HeaderTarget::Segment),
            context(None, HeaderTarget::Sync),
            context(None, HeaderTarget::Blob),
        ]
    );
}

#[test]
fn header_refusal_fails_before_the_network() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let mut transport =
        HostTransport::from_config(&serde_json::json!({ "baseUrl": base })).unwrap();
    for cause in [None, Some("auth.native_session.os_locked_wait")] {
        transport.set_header_source(HeaderSource::new(move |_, _| {
            Err(cause.map_or_else(HeaderRefusal::unavailable, |code| {
                HeaderRefusal::cause(code).unwrap()
            }))
        }));
        let mut details = serde_json::json!({ "causeKind": "header_source" });
        if let Some(cause) = cause {
            details["cause"] = cause.into();
        }
        for error in [
            transport.sync(b"sync").unwrap_err(),
            transport
                .blob_upload("sha256:test", b"blob", None)
                .unwrap_err(),
            transport.realtime_connect("c1").unwrap_err(),
        ] {
            assert_eq!(error.code, "sync.auth_required");
            assert_eq!(error.message, "the host header source gave no headers");
            assert_eq!(error.details.as_ref(), Some(&details));
        }
    }
    assert!(
        matches!(listener.accept(), Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock),
        "no request reaches the server"
    );
}

#[test]
fn header_refusal_after_a_401_stops_the_http_request_and_realtime_handshake() {
    for target in [HeaderTarget::Sync, HeaderTarget::Realtime] {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let unused = listener.try_clone().unwrap();
        let server = answer(listener, vec![401]);
        let mut transport =
            HostTransport::from_config(&serde_json::json!({ "baseUrl": base })).unwrap();
        transport.set_header_source(HeaderSource::new(move |context, rejected| {
            assert_eq!(context.target, target);
            if let Some(rejected) = rejected {
                assert_eq!(rejected, bearer("secret-credential"));
                return Err(HeaderRefusal::cause("auth.context_closed").unwrap());
            }
            Ok(bearer("secret-credential"))
        }));
        let error = if target == HeaderTarget::Sync {
            transport.sync(b"sync").unwrap_err()
        } else {
            transport.realtime_connect("c1").unwrap_err()
        };
        assert_eq!(error.code, "sync.auth_required");
        assert!(!format!("{error:?}").contains("secret-credential"));
        assert_eq!(
            error.details,
            Some(serde_json::json!({
                "causeKind": "header_source", "cause": "auth.context_closed"
            }))
        );
        assert!(server.join().unwrap()[0].contains("authorization: bearer secret-credential"));
        unused.set_nonblocking(true).unwrap();
        assert!(
            matches!(unused.accept(), Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock)
        );
    }
}

#[test]
fn a_401_refreshes_the_header_source_and_retries_exactly_once() {
    // `stale`: the refresh returns the refused token again, so the server
    // sees exactly two requests and the second 401 surfaces.
    for stale in [false, true] {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = answer(listener, vec![401, if stale { 401 } else { 200 }]);
        let reads = Arc::new(Mutex::new(Vec::new()));
        let seen = reads.clone();
        let mut transport =
            HostTransport::from_config(&serde_json::json!({ "baseUrl": base })).unwrap();
        transport.set_header_source(HeaderSource::new(move |_, rejected| {
            seen.lock().unwrap().push(rejected.map(<[_]>::to_vec));
            Ok(bearer(if rejected.is_none() || stale {
                "stale"
            } else {
                "fresh"
            }))
        }));
        let result = transport.sync(b"sync");
        let heads = server.join().unwrap();
        assert!(heads[0].contains("authorization: bearer stale"));
        assert_eq!(heads[1].contains("authorization: bearer fresh"), !stale);
        assert_eq!(*reads.lock().unwrap(), vec![None, Some(bearer("stale"))]);
        if stale {
            let error = result.unwrap_err();
            assert_eq!(error.code, "sync.auth_required");
            assert_eq!(error.details.unwrap()["httpStatus"], 401);
        } else {
            assert_eq!(result.unwrap(), b"ok");
        }
    }
}

#[test]
#[allow(clippy::result_large_err)]
fn a_realtime_handshake_reads_the_header_source_and_retries_a_401_once() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        let (mut refused, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(refused.try_clone().unwrap());
        let mut head = String::new();
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            if line == "\r\n" {
                break;
            }
            head.push_str(&line.to_ascii_lowercase());
        }
        assert!(head.contains("authorization: bearer stale"), "{head}");
        write!(
            refused,
            "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let (accepted, _) = listener.accept().unwrap();
        let mut socket = tungstenite::accept_hdr(
            accepted,
            |request: &tungstenite::handshake::server::Request, response| {
                assert_eq!(request.headers()["authorization"], "Bearer fresh");
                Ok(response)
            },
        )
        .unwrap();
        while socket.read().is_ok() {}
    });
    let reads = Arc::new(Mutex::new(Vec::new()));
    let seen = reads.clone();
    let mut transport =
        HostTransport::from_config(&serde_json::json!({ "baseUrl": base })).unwrap();
    transport.set_header_source(HeaderSource::new(move |_, rejected| {
        seen.lock().unwrap().push(rejected.map(<[_]>::to_vec));
        Ok(bearer(if rejected.is_none() { "stale" } else { "fresh" }))
    }));
    transport.realtime_connect("c1").unwrap();
    assert_eq!(*reads.lock().unwrap(), vec![None, Some(bearer("stale"))]);
    transport.shutdown();
    server.join().unwrap();
}
