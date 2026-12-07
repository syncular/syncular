use super::*;

/// Arrival offsets of a response of `total` bytes in `chunk`-byte
/// pieces over a link with a one-way `latency`, a `rate` in bytes per
/// second, and `stalls` (start, length) windows in which nothing
/// arrives. Virtual time: nothing sleeps.
fn shaped_link(
    total: u64,
    chunk: u64,
    latency: Duration,
    rate: u64,
    stalls: &[(Duration, Duration)],
) -> Vec<Duration> {
    let mut at = latency;
    let mut arrivals = Vec::new();
    let mut left = total;
    while left > 0 {
        let piece = left.min(chunk);
        at += Duration::from_micros(piece * 1_000_000 / rate);
        for (start, length) in stalls {
            if at > *start && at < *start + *length {
                at = *start + *length;
            }
        }
        arrivals.push(at);
        left -= piece;
    }
    arrivals
}

/// Run `round_expiry` over a link: `Ok(finished_at)` when every chunk
/// arrives before a bound, `Err((expired_at, expiry))` otherwise.
fn round_over(
    arrivals: &[Duration],
    idle: Duration,
    drive: Option<Duration>,
    ceiling: Option<Duration>,
) -> Result<Duration, (Duration, Expiry)> {
    let base = Instant::now();
    let mut last = base;
    for arrival in arrivals {
        let (deadline, expiry) =
            round_expiry(last, idle, drive, ceiling.map(|ceiling| base + ceiling));
        if base + *arrival > deadline {
            return Err((deadline - base, expiry));
        }
        last = base + *arrival;
    }
    Ok(last - base)
}

#[test]
fn a_slow_link_that_keeps_delivering_never_trips_the_idle_bound() {
    // Nori's phone behind a relay: an 8.6 MB page at 100 KB/s, 80 ms.
    let link = shaped_link(
        8_600_000,
        64 * 1024,
        Duration::from_millis(80),
        100_000,
        &[],
    );
    let finished = round_over(&link, ROUND_IDLE_TIMEOUT, None, None).unwrap();
    assert!(
        finished > ROUND_IDLE_TIMEOUT * 2,
        "the transfer outlasts the old whole-transfer bound ({finished:?})"
    );
}

#[test]
fn a_stall_shorter_than_the_idle_bound_is_survived_and_a_longer_one_is_not() {
    let link = |length| {
        shaped_link(
            4_000_000,
            64 * 1024,
            Duration::from_millis(80),
            100_000,
            &[(Duration::from_secs(10), length)],
        )
    };
    round_over(
        &link(Duration::from_secs(29)),
        ROUND_IDLE_TIMEOUT,
        None,
        None,
    )
    .unwrap();
    let (expired, expiry) = round_over(
        &link(Duration::from_secs(31)),
        ROUND_IDLE_TIMEOUT,
        None,
        None,
    )
    .unwrap_err();
    assert_eq!(expiry, Expiry::Silence);
    assert!(
        expired >= Duration::from_secs(30) && expired < Duration::from_secs(41),
        "the bound counts from the last chunk before the stall ({expired:?})"
    );
}

#[test]
fn the_host_ceiling_still_bounds_a_link_that_keeps_delivering() {
    let link = shaped_link(
        8_600_000,
        64 * 1024,
        Duration::from_millis(80),
        100_000,
        &[],
    );
    // The drive bound restarts with every chunk; the host ceiling does not.
    let (expired, expiry) = round_over(
        &link,
        ROUND_IDLE_TIMEOUT,
        Some(Duration::from_secs(60)),
        Some(Duration::from_secs(60)),
    )
    .unwrap_err();
    assert_eq!(expiry, Expiry::Ceiling);
    assert_eq!(expired, Duration::from_secs(60));
}

#[test]
fn keepalives_carry_a_round_through_a_server_build_under_the_drive_bound() {
    // §1.6: the server writes its header frames, then builds for 90 s
    // with a KEEPALIVE every 10 s, then writes the rest.
    let drive = Some(Duration::from_millis(
        crate::SyncClient::SYNC_IDLE_TIMEOUT_MS,
    ));
    let build = |keepalives: bool| {
        let mut arrivals = vec![Duration::from_millis(80)];
        if keepalives {
            arrivals.extend((1..=8).map(|n| Duration::from_secs(10 * n)));
        }
        arrivals.push(Duration::from_secs(90));
        arrivals
    };
    assert_eq!(
        round_over(&build(true), ROUND_IDLE_TIMEOUT, drive, None).unwrap(),
        Duration::from_secs(90)
    );
    // Without keepalives the fixed 30 s socket silence bound ends it.
    let (expired, expiry) = round_over(&build(false), ROUND_IDLE_TIMEOUT, drive, None).unwrap_err();
    assert_eq!(expiry, Expiry::Silence);
    assert_eq!(expired, Duration::from_millis(30_080));
    // A drive bound under the silence bound ends a silent round first.
    let (expired, expiry) = round_over(
        &build(false),
        ROUND_IDLE_TIMEOUT,
        Some(Duration::from_secs(20)),
        None,
    )
    .unwrap_err();
    assert_eq!(expiry, Expiry::Drive);
    assert_eq!(expired, Duration::from_millis(20_080));
    // The host's absolute deadline ends a progressing round.
    let (expired, expiry) = round_over(
        &build(true),
        ROUND_IDLE_TIMEOUT,
        drive,
        Some(Duration::from_secs(45)),
    )
    .unwrap_err();
    assert_eq!(expiry, Expiry::Ceiling);
    assert_eq!(expired, Duration::from_secs(45));
}

#[test]
fn a_keepalive_chunk_restarts_the_socket_silence_bound() {
    let header = ssp2::Message {
        wire_version: ssp2::decode::WIRE_VERSION,
        msg_kind: ssp2::MsgKind::Response,
        frames: vec![ssp2::Frame::RespHeader {
            required_schema_version: None,
            latest_schema_version: None,
            log_epoch: "epoch-1".to_owned(),
            reset_required: false,
        }],
    };
    let mut message = header.clone();
    message.frames.push(ssp2::Frame::Keepalive);
    let response = ssp2::encode_message(&message);
    let header_len = ssp2::encode_message(&header).len() - 5;
    let channel = RoundChannel::default();
    channel.begin(&[0x00]).unwrap();
    let tagged = |bytes: &[u8]| [&[crate::REALTIME_TAG_ROUND][..], bytes].concat();
    let silent_since = Instant::now() - ROUND_IDLE_TIMEOUT;
    for chunk in [
        &response[..header_len],
        &response[header_len..header_len + 5],
    ] {
        // The previous chunk is a whole silence bound old.
        channel.state.lock().unwrap().last_progress = Some(silent_since);
        assert!(channel.route_binary(&tagged(chunk)).is_none());
        let last_progress = channel.state.lock().unwrap().last_progress.unwrap();
        assert!(
            round_expiry(last_progress, ROUND_IDLE_TIMEOUT, None, None).0 > Instant::now(),
            "the chunk restarted the silence bound"
        );
    }
    assert!(channel
        .route_binary(&tagged(&response[header_len + 5..]))
        .is_none());
    assert_eq!(
        channel.wait(None, ROUND_IDLE_TIMEOUT, None).unwrap(),
        response,
        "the round completes with the KEEPALIVE in its bytes"
    );
}

#[test]
fn an_expired_round_deadline_bounds_the_socket_wait() {
    let channel = RoundChannel::default();
    let error = channel
        .wait(
            Some(std::time::Instant::now() - Duration::from_secs(1)),
            ROUND_IDLE_TIMEOUT,
            None,
        )
        .unwrap_err();
    assert_eq!(error.code, "transport.timeout");
    assert_eq!(
        error.details,
        Some(serde_json::json!({ "causeKind": "round_deadline" }))
    );
}
