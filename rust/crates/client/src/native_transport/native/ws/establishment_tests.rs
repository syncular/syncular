use super::*;
use std::net::{Shutdown, TcpListener};
use tungstenite::client::IntoClientRequest;

// A peer consumes the initial request/ClientHello, then withholds its
// upgrade/TLS response until released. Cleanup also unblocks the old path.
fn withheld_response(tls: bool, old: bool) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!(
        "{}://{}/realtime",
        if tls { "wss" } else { "ws" },
        listener.local_addr().unwrap()
    );
    let (accepted_tx, accepted_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let peer = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let mut bytes = [0; 4096];
        assert!(stream.read(&mut bytes).unwrap() > 0);
        accepted_tx.send(()).unwrap();
        release_rx.recv_timeout(Duration::from_secs(3)).unwrap();
        let _ = stream.shutdown(Shutdown::Both);
    });
    let (done_tx, done_rx) = mpsc::channel();
    let worker = std::thread::spawn(move || {
        let result = if old {
            tungstenite::connect(url)
                .map(|_| ())
                .map_err(|e| e.to_string())
        } else {
            connect_websocket(
                url.into_client_request().unwrap(),
                Instant::now() + Duration::from_millis(250),
            )
            .map(|_| ())
            .map_err(|e| format!("{}: {}", e.code, e.message))
        };
        done_tx.send(result).unwrap();
    });
    accepted_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    if old {
        assert!(
            matches!(
                done_rx.recv_timeout(Duration::from_millis(500)),
                Err(mpsc::RecvTimeoutError::Timeout)
            ),
            "original connect unexpectedly had a deadline"
        );
        release_tx.send(()).unwrap();
        assert!(done_rx
            .recv_timeout(Duration::from_secs(2))
            .unwrap()
            .is_err());
    } else {
        let error = done_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("establishment remained blocked")
            .unwrap_err();
        assert_eq!(error, "transport.timeout: realtime connection failed");
        eprintln!(
            "withheld {} produces {error}",
            if tls { "TLS" } else { "upgrade" }
        );
        release_tx.send(()).unwrap();
    }
    worker.join().unwrap();
    peer.join().unwrap();
}

#[test]
fn original_connect_blocks_on_withheld_upgrade_and_tls() {
    withheld_response(false, true);
    withheld_response(true, true);
}
#[test]
fn establishment_deadline_errors_on_withheld_upgrade_and_tls() {
    withheld_response(false, false);
    withheld_response(true, false);
}

#[test]
fn slow_upgrade_bytes_cannot_renew_the_absolute_deadline() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("ws://{}", listener.local_addr().unwrap());
    let peer = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut bytes = [0; 4096];
        let _ = stream.read(&mut bytes).unwrap();
        for byte in b"HTTP/1.1 101 Switching Protocols\r\n" {
            if stream.write_all(&[*byte]).is_err() {
                break;
            }
            std::thread::sleep(Duration::from_millis(40));
        }
    });
    let started = Instant::now();
    assert!(connect_websocket(
        url.into_client_request().unwrap(),
        started + Duration::from_millis(250)
    )
    .is_err());
    assert!(started.elapsed() < Duration::from_secs(1));
    peer.join().unwrap();
}

#[test]
fn saturated_tcp_accept_queue_returns_an_observable_error() {
    // Fill a loopback listener's kernel accept queue without accepting.
    // No unroutable external host or firewall mutation is needed.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let mut queued = Vec::new();
    loop {
        match TcpStream::connect_timeout(&address, Duration::from_millis(50)) {
            Ok(stream) => queued.push(stream),
            Err(error) => {
                assert!(
                    matches!(
                        error.kind(),
                        io::ErrorKind::TimedOut
                            | io::ErrorKind::WouldBlock
                            | io::ErrorKind::ConnectionRefused
                            | io::ErrorKind::ConnectionReset
                    ),
                    "{error:?}"
                );
                break;
            }
        }
        assert!(queued.len() < 4096, "listener queue did not saturate");
    }
    let started = Instant::now();
    let url = format!("ws://{address}");
    let error = match connect_websocket(
        url.into_client_request().unwrap(),
        started + Duration::from_millis(250),
    ) {
        Err(error) => error,
        Ok(_) => panic!("full accept queue unexpectedly connected"),
    };
    assert!(
        (error.code == "transport.timeout" || error.code == "transport.failed")
            && (error.message == "realtime TCP connect failed"
                || error.message == "realtime connection failed"),
        "{}: {}",
        error.code,
        error.message
    );
    assert!(started.elapsed() < Duration::from_secs(2));
}
