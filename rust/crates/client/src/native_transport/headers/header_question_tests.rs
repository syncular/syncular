use super::*;
#[cfg(feature = "native-transport")]
use std::sync::atomic::AtomicU64;
use std::sync::{
    atomic::{AtomicI64, Ordering},
    mpsc,
};

fn context() -> HeaderContext {
    HeaderContext {
        client_id: "c1".into(),
        round: None,
        target: HeaderTarget::Realtime,
    }
}

#[test]
fn header_refusal_rejects_an_invalid_code_at_construction() {
    let boundary = format!("a.{}", "b".repeat(62));
    assert!(HeaderRefusal::cause(boundary.as_str()).is_ok());
    for code in [
        "",
        "one",
        "auth.Signed_out",
        "auth..closed",
        "auth.1closed",
        "auth.é",
        "auth.closed\n",
        "private source exception",
        &format!("{boundary}b"),
    ] {
        let error = HeaderRefusal::cause(code).unwrap_err();
        assert_eq!(error.code, "sync.invalid_request");
        assert_eq!(error.message, "invalid header refusal cause code");
        assert!(error.details.is_none());
    }
}

#[test]
fn an_unanswered_question_fails_once_the_clock_passes_the_bound() {
    let clock = Arc::new(AtomicI64::new(5_000));
    let now = clock.clone();
    let (asked_tx, asked) = mpsc::channel();
    let questions = HeaderQuestions::new(
        move |id, context: &HeaderContext, _| {
            assert_eq!(context.target, HeaderTarget::Realtime);
            asked_tx.send(id).unwrap()
        },
        move || now.load(Ordering::SeqCst),
    );
    let source = questions.source();
    let read = std::thread::spawn(move || source.read(&context(), None));
    assert_eq!(asked.recv().unwrap(), 1);
    assert!(questions.is_open(1));
    clock.store(5_000 + HEADER_ANSWER_WAIT_MS, Ordering::SeqCst);
    // Past the bound the question is closed even before its waiter wakes.
    assert!(!questions.is_open(1));
    questions.recheck();
    let error = read.join().unwrap().unwrap_err();
    assert_eq!(error.code, "sync.auth_required");
    assert_eq!(
        error.details,
        Some(serde_json::json!({ "causeKind": "header_source" }))
    );
    // The late answer is ignored; the next read asks again under a new id.
    questions.provide(1, &serde_json::json!({})).unwrap();
    let source = questions.source();
    let read = std::thread::spawn(move || source.read(&context(), None));
    assert_eq!(asked.recv().unwrap(), 2);
    assert_eq!(
        questions
            .provide(2, &serde_json::json!({ "x-actor": 7 }))
            .unwrap_err()
            .code,
        "sync.invalid_request"
    );
    questions
        .provide(2, &serde_json::json!({ "x-actor": "a1" }))
        .unwrap();
    assert_eq!(
        read.join().unwrap().unwrap(),
        vec![("x-actor".to_owned(), "a1".to_owned())]
    );
}

#[test]
fn close_fails_open_and_later_questions() {
    let (asked_tx, asked) = mpsc::channel();
    let questions = HeaderQuestions::new(move |id, _, _| asked_tx.send(id).unwrap(), || 0);
    let source = questions.source();
    let waiting = source.clone();
    let read = std::thread::spawn(move || waiting.read(&context(), None));
    asked.recv().unwrap();
    questions.close();
    assert_eq!(read.join().unwrap().unwrap_err().code, "client.closed");
    assert_eq!(
        source.read(&context(), None).unwrap_err().code,
        "client.closed"
    );
    assert!(asked.try_recv().is_err(), "a closed source asks nothing");
}

#[cfg(feature = "native-transport")]
fn bearer(token: &str) -> Vec<(String, String)> {
    vec![("authorization".to_owned(), format!("Bearer {token}"))]
}

#[cfg(feature = "native-transport")]
#[test]
fn header_refusal_is_shared_only_by_joined_readers() {
    let (entered_tx, entered) = mpsc::channel();
    let (release, released) = mpsc::channel::<()>();
    let released = Mutex::new(released);
    let calls = Arc::new(AtomicU64::new(0));
    let counted = calls.clone();
    let causes = [
        "auth.os_locked",
        "auth.context_closed",
        "auth.transport_unavailable",
        "auth.service_unavailable",
    ];
    let source = HeaderSource::new(move |_, _| {
        let call = counted.fetch_add(1, Ordering::SeqCst);
        entered_tx.send(()).unwrap();
        released.lock().unwrap().recv().unwrap();
        Err(HeaderRefusal::cause(causes[call as usize]).unwrap())
    });
    let read = |client: &str, round: u64, target, rejected: Option<Vec<(String, String)>>| {
        let source = source.clone();
        let context = HeaderContext {
            client_id: client.into(),
            round: Some(round),
            target,
        };
        std::thread::spawn(move || source.read(&context, rejected.as_deref()).unwrap_err())
    };
    let first = read("c1", 1, HeaderTarget::Sync, None);
    entered.recv().unwrap();
    // The same round's segment reads join the sync read's flight.
    let joined = [
        read("c1", 1, HeaderTarget::Segment, None),
        read("c1", 1, HeaderTarget::Segment, None),
    ];
    // A refresh, another round and another replica each start a call.
    // Each starts only after the previous one entered, so the call numbers
    // follow this order.
    let others = [
        ("c1", 1, Some(bearer("0"))),
        ("c1", 2, None),
        ("c2", 1, None),
    ]
    .into_iter()
    .map(|(client, round, rejected)| {
        let reader = read(client, round, HeaderTarget::Sync, rejected);
        entered.recv().unwrap();
        reader
    })
    .collect::<Vec<_>>();
    let key = ("c1".to_owned(), Some(1), false);
    while Arc::strong_count(&source.0.state.lock().unwrap()[&key]) < 4 {
        std::thread::yield_now();
    }
    for _ in 0..4 {
        release.send(()).unwrap();
    }
    let error = first.join().unwrap();
    assert_eq!(error.code, "sync.auth_required");
    assert_eq!(error.details.as_ref().unwrap()["cause"], causes[0]);
    for reader in joined {
        assert_eq!(reader.join().unwrap().details, error.details);
    }
    for (call, reader) in others.into_iter().enumerate() {
        assert_eq!(
            reader.join().unwrap().details.unwrap()["cause"],
            causes[call + 1]
        );
    }
    assert_eq!(calls.load(Ordering::SeqCst), 4);
    assert!(
        source.0.state.lock().unwrap().is_empty(),
        "landed flights are dropped"
    );
}
