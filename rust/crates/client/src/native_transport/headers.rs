use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::Duration;

use crate::TransportError;

/// What a host-authenticated request is for, as a header source sees it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum HeaderTarget {
    /// `POST /sync` and remote operations.
    Sync,
    /// `GET /segments/{id}`.
    Segment,
    /// The blob endpoints: upload, download and upload grant.
    Blob,
    /// The realtime WebSocket handshake.
    Realtime,
}

impl HeaderTarget {
    /// The wire name hosts receive: `sync`, `segment`, `blob`, `realtime`.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Sync => "sync",
            Self::Segment => "segment",
            Self::Blob => "blob",
            Self::Realtime => "realtime",
        }
    }
}

/// The request a header source answers for. `round` is the progress
/// `attempt` of the sync round the request belongs to, and `None` outside a
/// round (an app-initiated blob transfer, a realtime connect, a remote
/// operation). `client_id` is empty before the client is created.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct HeaderContext {
    pub client_id: String,
    pub round: Option<u64>,
    pub target: HeaderTarget,
}

/// A host's refusal to supply headers. It can carry one fixed cause code.
#[derive(Debug)]
pub struct HeaderRefusal(Option<String>);

impl HeaderRefusal {
    pub fn unavailable() -> Self {
        Self(None)
    }

    /// Rejects an invalid cause code with `sync.invalid_request`.
    pub fn cause(code: impl Into<String>) -> Result<Self, TransportError> {
        let code = code.into();
        if !valid_header_cause(&code) {
            return Err(TransportError::new(
                "sync.invalid_request",
                "invalid header refusal cause code",
            ));
        }
        Ok(Self(Some(code)))
    }

    fn into_transport_error(self) -> TransportError {
        let mut error = TransportError::new(
            "sync.auth_required",
            "the host header source gave no headers",
        );
        let mut details = serde_json::json!({ "causeKind": "header_source" });
        if let Some(cause) = self.0 {
            details["cause"] = cause.into();
        }
        error.details = Some(details);
        error
    }
}

pub(crate) fn valid_header_cause(code: &str) -> bool {
    code.len() <= 64
        && code.contains('.')
        && code.split('.').all(|segment| {
            let mut bytes = segment.bytes();
            bytes.next().is_some_and(|first| first.is_ascii_lowercase())
                && bytes
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
        })
}

type HeaderResult = Result<Vec<(String, String)>, TransportError>;
type HeaderRead = dyn Fn(&HeaderContext, Option<&[(String, String)]>) -> HeaderResult + Send + Sync;

/// Where a Rust host transport reads its request headers (auth, actor and
/// project ids, per-round trace headers). The transport calls it before every
/// host-authenticated HTTP request and every realtime handshake. A signed URL
/// never carries them. It receives the request's [`HeaderContext`] and `None`
/// for an ordinary read, or the headers the server answered 401 to for a
/// refresh. A [`HeaderRefusal`] fails the request with retryable
/// `sync.auth_required` (`causeKind: "header_source"`) before sending it.
///
/// Concurrent reads of one client and round share one in-flight call, with
/// the first reader's context. Ordinary reads and refreshes fly separately,
/// so a refresh never joins an ordinary read of the refused headers, and
/// different rounds or clients never share a call. Clones share the flights.
#[derive(Clone)]
pub struct HeaderSource(Arc<HeaderFlights>);

/// A flight key: client id, round, and whether the read is a refresh.
type FlightKey = (String, Option<u64>, bool);

struct HeaderFlights {
    read: Box<HeaderRead>,
    state: Mutex<std::collections::HashMap<FlightKey, Arc<OnceLock<HeaderResult>>>>,
}

impl std::fmt::Debug for HeaderSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("HeaderSource")
    }
}

impl HeaderSource {
    pub fn new(
        read: impl Fn(
                &HeaderContext,
                Option<&[(String, String)]>,
            ) -> Result<Vec<(String, String)>, HeaderRefusal>
            + Send
            + Sync
            + 'static,
    ) -> Self {
        Self::from_read(Box::new(move |context, rejected| {
            read(context, rejected).map_err(HeaderRefusal::into_transport_error)
        }))
    }

    fn from_read(read: Box<HeaderRead>) -> Self {
        Self(Arc::new(HeaderFlights {
            read,
            state: Mutex::default(),
        }))
    }

    /// Read the headers for one request, joining the flight of the same
    /// client, round and kind when one is in progress.
    pub fn read(
        &self,
        context: &HeaderContext,
        rejected: Option<&[(String, String)]>,
    ) -> Result<Vec<(String, String)>, TransportError> {
        let flights = &self.0;
        let key = (context.client_id.clone(), context.round, rejected.is_some());
        let mut state = flights.state.lock().expect("header source lock");
        if let Some(flight) = state.get(&key).cloned() {
            drop(state);
            return flight.wait().clone();
        }
        let flight = Arc::new(OnceLock::new());
        state.insert(key.clone(), Arc::clone(&flight));
        drop(state);
        // A panicking source still lands its flight, so joined readers wake
        // before the panic resumes on this thread.
        let read = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            (flights.read)(context, rejected)
        }));
        let (outcome, panic) = match read {
            Ok(outcome) => (outcome, None),
            Err(panic) => (
                Err(HeaderRefusal::unavailable().into_transport_error()),
                Some(panic),
            ),
        };
        let mut state = flights.state.lock().expect("header source lock");
        state.remove(&key);
        drop(state);
        if Arc::strong_count(&flight) > 1 {
            flight.set(outcome.clone()).expect("flight lands once");
        }
        if let Some(panic) = panic {
            std::panic::resume_unwind(panic);
        }
        outcome
    }

    /// Run one host-authenticated request with this source's headers. A
    /// refusal carrying `details.httpStatus` 401 reads the source again, in
    /// the same context, with the refused headers and resends once; a second
    /// 401 surfaces.
    pub fn authenticated<T>(
        &self,
        context: &HeaderContext,
        mut send: impl FnMut(&[(String, String)]) -> Result<T, TransportError>,
    ) -> Result<T, TransportError> {
        let headers = self.read(context, None)?;
        match send(&headers) {
            Err(error)
                if error
                    .details
                    .as_ref()
                    .and_then(|details| details.get("httpStatus"))
                    .and_then(serde_json::Value::as_u64)
                    == Some(401) =>
            {
                send(&self.read(context, Some(&headers))?)
            }
            result => result,
        }
    }
}

/// How long a [`HeaderQuestions`] source waits for the host's answer. Past
/// it the request fails with the retryable `sync.auth_required`
/// (`causeKind: "header_source"`), and a late answer is ignored.
pub const HEADER_ANSWER_WAIT_MS: i64 = 30_000;

type HeaderAsk = dyn Fn(u64, &HeaderContext, Option<&[(String, String)]>) + Send + Sync;

/// The header source of a host that answers over a pull channel (the FFI
/// event queue, the conformance shim's stdio). Each read asks the host one
/// question under a fresh request id and blocks until [`Self::provide`]
/// answers it, [`HEADER_ANSWER_WAIT_MS`] pass on the clock, or
/// [`Self::close`] runs. `clock` is monotonic milliseconds; a waiter
/// re-checks it on every answer, every [`Self::recheck`], and at its
/// deadline in real time.
pub struct HeaderQuestions {
    ask: Box<HeaderAsk>,
    clock: Box<dyn Fn() -> i64 + Send + Sync>,
    state: Mutex<QuestionState>,
    answered: Condvar,
}

#[derive(Default)]
struct QuestionState {
    next_id: u64,
    /// Open questions by id: the deadline, and `Some` once answered.
    open: std::collections::HashMap<u64, (i64, Option<HeaderResult>)>,
    closed: bool,
}

impl HeaderQuestions {
    pub fn new(
        ask: impl Fn(u64, &HeaderContext, Option<&[(String, String)]>) + Send + Sync + 'static,
        clock: impl Fn() -> i64 + Send + Sync + 'static,
    ) -> Arc<Self> {
        Arc::new(Self {
            ask: Box::new(ask),
            clock: Box::new(clock),
            state: Mutex::default(),
            answered: Condvar::new(),
        })
    }

    /// The header source whose reads ask these questions.
    pub fn source(self: &Arc<Self>) -> HeaderSource {
        let questions = Arc::clone(self);
        HeaderSource::from_read(Box::new(move |context, rejected| {
            let mut state = questions
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if state.closed {
                return Err(TransportError::new(
                    "client.closed",
                    "the client closed while the transport waited for headers",
                ));
            }
            state.next_id += 1;
            let id = state.next_id;
            let deadline = (questions.clock)().saturating_add(HEADER_ANSWER_WAIT_MS);
            state.open.insert(id, (deadline, None));
            // Ask outside the lock: a host channel may call `is_open` while it
            // holds its own lock, so this lock is never taken inside the ask.
            drop(state);
            (questions.ask)(id, context, rejected);
            state = questions
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            loop {
                if state.closed {
                    state.open.remove(&id);
                    return Err(TransportError::new(
                        "client.closed",
                        "the client closed while the transport waited for headers",
                    ));
                }
                if let Some((_, Some(_))) = state.open.get(&id) {
                    return state
                        .open
                        .remove(&id)
                        .and_then(|(_, answer)| answer)
                        .expect("an answered question has an outcome");
                }
                let now = (questions.clock)();
                if now >= deadline {
                    state.open.remove(&id);
                    return Err(HeaderRefusal::unavailable().into_transport_error());
                }
                state = questions
                    .answered
                    .wait_timeout(state, Duration::from_millis((deadline - now) as u64))
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .0;
            }
        }))
    }

    /// Answer question `id` with an object of string values, `null`, or
    /// `{"refused":{"cause":"<code>"}}`. Ignore an answer to a closed question.
    pub fn provide(&self, id: u64, headers: &serde_json::Value) -> Result<(), TransportError> {
        let invalid = || {
            TransportError::new(
                "sync.invalid_request",
                "header answer must be a header object, null, or a refusal with a cause code",
            )
        };
        let headers = match headers {
            serde_json::Value::Null => Err(HeaderRefusal::unavailable().into_transport_error()),
            serde_json::Value::Object(map)
                if map.get("refused").is_some_and(serde_json::Value::is_object) =>
            {
                let refusal = map["refused"].as_object().expect("refusal object");
                if map.len() != 1 || refusal.len() != 1 {
                    return Err(invalid());
                }
                let code = refusal
                    .get("cause")
                    .and_then(serde_json::Value::as_str)
                    .ok_or_else(invalid)?;
                Err(HeaderRefusal::cause(code)?.into_transport_error())
            }
            serde_json::Value::Object(map) => Ok(map
                .iter()
                .map(|(name, value)| {
                    value
                        .as_str()
                        .map(|value| (name.clone(), value.to_owned()))
                        .ok_or_else(invalid)
                })
                .collect::<Result<Vec<_>, _>>()?),
            _ => return Err(invalid()),
        };
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((deadline, slot @ None)) = state.open.get_mut(&id) {
            if (self.clock)() >= *deadline {
                return Ok(());
            }
            *slot = Some(headers);
            self.answered.notify_all();
        }
        Ok(())
    }

    /// Whether question `id` still waits for an answer: asked, unanswered,
    /// and within its bound. A host channel skips a question that is not.
    pub fn is_open(&self, id: u64) -> bool {
        let now = (self.clock)();
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        matches!(state.open.get(&id), Some((deadline, None)) if now < *deadline)
    }

    /// Wake every waiter to re-check its deadline after the clock moved.
    pub fn recheck(&self) {
        let _state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.answered.notify_all();
    }

    /// Fail every open question and every later read with `client.closed`.
    pub fn close(&self) {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .closed = true;
        self.answered.notify_all();
    }
}

#[cfg(test)]
mod header_question_tests;
