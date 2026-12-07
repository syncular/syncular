//! End-to-end exercise of the C-ABI surface from Rust (default build:
//! client-local, no native transport). Proves the C functions marshal JSON,
//! run the shared command router, forward exact core events, and free cleanly.

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use std::ffi::{CStr, CString};

use serde_json::{json, Value};

use crate::{
    syncular_client_begin_close, syncular_client_close, syncular_client_command,
    syncular_client_new, syncular_client_poll_event, syncular_client_poll_headers,
    syncular_client_provide_headers, syncular_free_string,
};

thread_local! {
    // Count only this test thread's payload-sized allocations. Other FFI tests
    // and transport threads keep the disabled threshold.
    static LARGE_ALLOCATIONS: Cell<(usize, usize)> = const { Cell::new((usize::MAX, 0)) };
}

struct CountAllocations;

#[global_allocator]
static ALLOCATOR: CountAllocations = CountAllocations;

unsafe impl GlobalAlloc for CountAllocations {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        // SAFETY: forward the allocator's layout unchanged to the system allocator.
        let ptr = unsafe { System.alloc(layout) };
        if !ptr.is_null() {
            LARGE_ALLOCATIONS.with(|state| {
                let (threshold, count) = state.get();
                if layout.size() >= threshold {
                    state.set((threshold, count + 1));
                }
            });
        }
        ptr
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        // SAFETY: every allocation uses System with this same layout.
        unsafe { System.dealloc(ptr, layout) };
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        // SAFETY: forward the live allocation and requested size unchanged.
        let ptr = unsafe { System.realloc(ptr, layout, new_size) };
        if !ptr.is_null() {
            LARGE_ALLOCATIONS.with(|state| {
                let (threshold, count) = state.get();
                if new_size >= threshold {
                    state.set((threshold, count + 1));
                }
            });
        }
        ptr
    }
}

#[test]
fn blob_command_envelopes_move_owned_payloads_without_full_size_copies() {
    let mut handle = crate::Core::new(&json!({})).unwrap();
    let schema = json!({"version": 1, "tables": [{"name": "attachments", "primaryKey": "id",
        "columns": [{"name": "id", "type": "string", "nullable": false},
            {"name": "body", "type": "blob_ref", "nullable": false}], "scopes": []}]});
    let created = handle.command(&json!({"method": "create", "params": {
        "schema": schema, "clientId": "allocation-test"
    }}));
    assert!(created.get("error").is_none(), "{created}");
    let bytes: Vec<u8> = (0..=255).cycle().take(2 * 1024 * 1024).collect();
    let upload = json!({"method": "uploadBlob", "params": {
        "bytes": syncular_command::bytes_value(&bytes)
    }});
    LARGE_ALLOCATIONS.with(|state| state.set((bytes.len() * 2, 0)));
    let staged = handle.command(&upload);
    let upload_copies = LARGE_ALLOCATIONS.with(|state| state.replace((usize::MAX, 0)).1);
    assert!(staged.get("error").is_none(), "{staged}");
    let blob_id = staged["result"]["ref"]["blobId"].as_str().unwrap();
    let fetch = json!({"method": "fetchBlob", "params": {"blob": blob_id}});
    let mut fetch_allocations = Vec::new();
    for _ in 0..3 {
        LARGE_ALLOCATIONS.with(|state| state.set((bytes.len() * 2, 0)));
        let result = handle.command(&fetch);
        let count = LARGE_ALLOCATIONS.with(|state| state.replace((usize::MAX, 0)).1);
        fetch_allocations.push(count);
        assert_eq!(
            syncular_command::value_bytes(result.pointer("/result/blob/bytes")).unwrap(),
            bytes
        );
        assert_eq!(result["result"]["blob"]["byteLength"], bytes.len());
    }
    assert_eq!(
        (upload_copies, fetch_allocations),
        (0, vec![1, 1, 1]),
        "staging borrows the input envelope; each fetch allocates only its command hex result"
    );
}

/// Typed cells and snapshot metadata survive ownership transfer unchanged.
#[test]
fn query_commands_borrow_parameters_and_move_rows_without_payload_copies() {
    let mut handle = crate::Core::new(&json!({})).unwrap();
    assert_eq!(
        handle.command(&json!({"method": "create", "params": {
            "schema": simple_schema(), "clientId": "query-allocation-test"
        }}))["result"],
        json!({ "state": "active" })
    );
    let sql = "SELECT ? AS text, x'0001ff' AS bytes, 9223372036854775807 AS big, 1.25 AS real, NULL AS empty";
    let bind = vec![Value::from("λ".repeat(1024 * 1024))];
    let expected = serde_json::to_value(
        handle
            .client
            .as_mut()
            .unwrap()
            .query_snapshot(sql, &bind, &[], None)
            .unwrap(),
    )
    .unwrap();
    let mut allocations = Vec::new();
    for method in ["query", "querySnapshot"] {
        let request = json!({"method": method, "params": {"sql": sql, "params": bind}});
        LARGE_ALLOCATIONS.with(|state| state.set((2 * 1024 * 1024, 0)));
        let result = handle.command(&request);
        allocations.push(LARGE_ALLOCATIONS.with(|state| state.replace((usize::MAX, 0)).1));
        if method == "querySnapshot" {
            assert_eq!(result["result"], expected);
        } else {
            assert_eq!(result["result"], json!({"rows": expected["rows"]}));
        }
    }
    assert_eq!(
        allocations,
        vec![2, 2],
        "only SQLite binding conversion and output materialization allocate the text payload"
    );
    let coverage = syncular_client::WindowCoverage {
        table: "todo".to_owned(),
        base: syncular_client::WindowBase {
            variable: "list_id".to_owned(),
            fixed_scopes: Default::default(),
        },
        units: vec!["missing".to_owned()],
    };
    let expected = serde_json::to_value(
        handle
            .client
            .as_mut()
            .unwrap()
            .query_snapshot("SELECT 1 AS id WHERE 0", &[], &[coverage], None)
            .unwrap(),
    )
    .unwrap();
    assert_eq!(expected["coverage"]["complete"], false);
    let result = handle.command(&json!({"method": "querySnapshot", "params": {
        "sql": "SELECT 1 AS id WHERE 0", "params": null,
        "coverage": [{"table": "todo", "base": {"variable": "list_id", "fixedScopes": {}}, "units": ["missing"]}]
    }}));
    assert_eq!(result["result"], expected);
    for method in ["query", "querySnapshot"] {
        for params in [
            json!({"sql": "SELECT 1 AS id"}),
            json!({"sql": "SELECT 1 AS id", "params": null}),
            json!({"sql": "SELECT 1 AS id", "params": []}),
        ] {
            let result = handle.command(&json!({"method": method, "params": params}));
            assert_eq!(result["result"]["rows"], json!([{"id": 1}]));
        }
        let result = handle
            .command(&json!({"method": method, "params": {"sql": "SELECT 1", "params": "bad"}}));
        assert_eq!(result["error"]["code"], "client.failed");
        assert_eq!(
            result["error"]["message"],
            format!("{method} params must be a list")
        );
    }
}

/// Send one command and return the parsed reply, freeing the C string.
pub(crate) fn command(handle: *mut crate::Handle, method: &str, params: Value) -> Value {
    let cmd = CString::new(json!({ "method": method, "params": params }).to_string()).unwrap();
    let reply_ptr = syncular_client_command(handle, cmd.as_ptr());
    assert!(!reply_ptr.is_null(), "command {method} returned null");
    let text = unsafe { CStr::from_ptr(reply_ptr) }
        .to_str()
        .unwrap()
        .to_owned();
    syncular_free_string(reply_ptr);
    serde_json::from_str(&text).unwrap()
}

/// Poll one event and free its C string.
pub(super) fn poll_event(handle: *mut crate::Handle) -> Option<Value> {
    let event_ptr = syncular_client_poll_event(handle, 0);
    if event_ptr.is_null() {
        return None;
    }
    let text = unsafe { CStr::from_ptr(event_ptr) }
        .to_str()
        .unwrap()
        .to_owned();
    syncular_free_string(event_ptr);
    Some(serde_json::from_str(&text).unwrap())
}

pub(crate) fn simple_schema() -> Value {
    json!({
        "version": 1,
        "tables": [{
            "name": "todo",
            "primaryKey": "id",
            "columns": [
                { "name": "id", "type": "string", "nullable": false },
                { "name": "list_id", "type": "string", "nullable": false },
                { "name": "title", "type": "string", "nullable": false },
                { "name": "done", "type": "boolean", "nullable": false }
            ],
            "scopes": [{ "pattern": "list:{list_id}" }]
        }]
    })
}

#[test]
fn new_command_readrows_close_roundtrips() {
    let config = CString::new("{}").unwrap();
    let handle = syncular_client_new(config.as_ptr());
    assert!(!handle.is_null());

    // create
    let create = command(
        handle,
        "create",
        json!({ "clientId": "c1", "schema": simple_schema() }),
    );
    assert_eq!(
        create["result"],
        json!({ "state": "active" }),
        "create ok: {create}"
    );

    // subscribe
    let sub = command(
        handle,
        "subscribe",
        json!({ "scopes": { "list_id": "l1" } }),
    );
    assert!(
        sub["result"]["id"].is_string(),
        "subscribe returns the unit id: {sub}"
    );

    // mutate — an optimistic local upsert
    let mutate = command(
        handle,
        "mutate",
        json!({ "mutations": [{
            "op": "upsert",
            "table": "todo",
            "values": { "id": "t1", "list_id": "l1", "title": "hello", "done": false }
        }] }),
    );
    assert!(
        mutate["result"]["clientCommitId"].is_string(),
        "mutate returns a commit id: {mutate}"
    );

    // readRows — the optimistic overlay is visible locally
    let rows = command(handle, "readRows", json!({ "table": "todo" }));
    let list = rows["result"]["rows"].as_array().expect("rows array");
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["values"]["title"], "hello");

    // pendingCommitIds — one queued commit
    let pending = command(handle, "pendingCommitIds", Value::Null);
    assert_eq!(pending["result"]["ids"].as_array().unwrap().len(), 1);

    syncular_client_close(handle);
}

#[test]
fn sync_without_native_transport_fails_loud() {
    let config = CString::new("{}").unwrap();
    let handle = syncular_client_new(config.as_ptr());
    command(
        handle,
        "create",
        json!({ "clientId": "c1", "schema": simple_schema() }),
    );
    let outcome = command(handle, "sync", Value::Null);
    // The client turns a transport error into a Failed outcome (never a panic).
    assert_eq!(outcome["result"]["ok"], json!(false), "outcome: {outcome}");
    assert_eq!(
        outcome["result"]["errorCode"], "transport.unavailable",
        "outcome: {outcome}"
    );
    syncular_client_close(handle);
}

#[test]
fn diagnostics_preserve_capture_time_and_events_without_serializing_unchanged_evidence() {
    let mut handle = crate::Core::new(&json!({})).unwrap();
    let created = handle.command(&json!({"method": "create", "params": {
        "clientId": "diagnostics-comparison", "schema": simple_schema(), "nowMs": 1000
    }}));
    assert!(created.get("error").is_none(), "{created}");
    let initial = handle.queue.pop(0).unwrap().json;
    assert_eq!(initial["snapshot"]["capturedAtMs"], 1000);
    assert!(handle.queue.pop(0).is_none());

    handle.client.as_mut().unwrap().set_now_ms(2000);
    let read = json!({"method": "query", "params": {"sql": "SELECT 1 AS id"}});
    LARGE_ALLOCATIONS.with(|state| state.set((0, 0)));
    let reply = handle.command(&read);
    let allocations = LARGE_ALLOCATIONS.with(|state| state.replace((usize::MAX, 0)).1);
    eprintln!("unchanged diagnostic query allocations: {allocations}");
    assert!(
        allocations <= 32,
        "unchanged diagnostic query allocated {allocations} times"
    );
    assert_eq!(reply["result"]["rows"], json!([{"id": 1}]));
    assert!(
        handle.queue.pop(0).is_none(),
        "capture time alone emitted an event"
    );

    let changed = handle.command(&json!({"method": "mutate", "params": {
        "mutations": [{"op": "upsert", "table": "todo", "values": {
            "id": "first", "list_id": "l1", "title": "private value", "done": false
        }}]
    }}));
    assert!(changed.get("error").is_none(), "{changed}");
    let expected = serde_json::to_value(
        handle
            .client
            .as_ref()
            .unwrap()
            .diagnostics_snapshot()
            .unwrap(),
    )
    .unwrap();
    let mut diagnostics = Vec::new();
    while let Some(event) = handle.queue.pop(0) {
        if event.json["type"] == "diagnostics" {
            diagnostics.push(event.json);
        }
    }
    assert_eq!(
        diagnostics,
        vec![json!({"type": "diagnostics", "snapshot": expected})]
    );
    assert_eq!(diagnostics[0]["snapshot"]["capturedAtMs"], 2000);
    assert_eq!(diagnostics[0]["snapshot"]["replica"]["pendingOutbox"], 1);
    handle.client.as_mut().unwrap().set_now_ms(3000);
    assert!(handle.command(&read).get("error").is_none());
    assert!(handle.queue.pop(0).is_none());

    // A failed round changes evidence even though the local revision stays fixed.
    let revision = handle.client.as_ref().unwrap().local_revision();
    handle.command(&json!({"method": "sync", "params": {}}));
    assert_eq!(handle.client.as_ref().unwrap().local_revision(), revision);
    let expected = serde_json::to_value(
        handle
            .client
            .as_ref()
            .unwrap()
            .diagnostics_snapshot()
            .unwrap(),
    )
    .unwrap();
    let mut diagnostics = Vec::new();
    while let Some(event) = handle.queue.pop(0) {
        if event.json["type"] == "diagnostics" {
            diagnostics.push(event.json);
        }
    }
    assert_eq!(
        diagnostics,
        vec![json!({"type": "diagnostics", "snapshot": expected})]
    );
    assert_eq!(diagnostics[0]["snapshot"]["capturedAtMs"], 3000);
    assert_eq!(diagnostics[0]["snapshot"]["lastRound"]["status"], "failed");
    assert_eq!(diagnostics[0]["snapshot"]["lastRound"]["attempt"], 1);
    assert!(diagnostics[0]["snapshot"]["lastRound"]["epoch"].is_string());

    let preflight = handle.command(&json!({"method": "beginSecurityPreflight", "params": {}}));
    assert!(preflight.get("error").is_none(), "{preflight}");
    let blocked = handle.command(&read);
    assert_eq!(
        blocked["error"]["code"],
        "client.security_preflight_required"
    );
    while let Some(event) = handle.queue.pop(0) {
        assert_ne!(event.json["type"], "diagnostics");
    }
}

#[cfg(feature = "native-transport")]
#[test]
fn ffi_progress_and_diagnostics_distinguish_connection_and_http_failure() {
    use ssp2::model::{Frame, Message, MsgKind};
    use std::io::{Read, Write};
    use std::net::TcpListener;

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    drop(listener);
    let config = CString::new(json!({"baseUrl": format!("http://{address}")}).to_string()).unwrap();
    let handle = syncular_client_new(config.as_ptr());
    assert!(!handle.is_null());
    let headers = answer_headers(handle);
    let created = command(
        handle,
        "create",
        json!({"clientId":"diagnostics-ffi", "schema":simple_schema()}),
    );
    assert!(created.get("error").is_none(), "{created}");
    while poll_event(handle).is_some() {}
    let refused = command(handle, "sync", json!({}));
    assert_eq!(refused["result"]["details"]["causeKind"], "connect");
    let mut events = Vec::new();
    while let Some(event) = poll_event(handle) {
        events.push(event);
    }
    assert!(events
        .iter()
        .any(|event| event["type"] == "progress" && event["progress"]["causeKind"] == "connect"));
    assert!(events.iter().any(|event| event["type"] == "diagnostics"
        && event["snapshot"]["lastRound"]["causeKind"] == "connect"
        && event["snapshot"]["host"]["connectivity"] == "offline"));
    // §7.6: the round's (epoch, attempt) equals its progress attempt's pair.
    let progress = events
        .iter()
        .rfind(|event| event["type"] == "progress")
        .unwrap();
    let round = &events
        .iter()
        .rfind(|event| event["type"] == "diagnostics")
        .unwrap()["snapshot"]["lastRound"];
    assert!(progress["progress"]["epoch"].is_string());
    assert_eq!(round["epoch"], progress["progress"]["epoch"]);
    assert_eq!(round["attempt"], progress["progress"]["attempt"]);
    let listener = TcpListener::bind(address).unwrap();
    let server = std::thread::spawn(move || {
        for round in 0..2 {
            let (mut socket, _) = listener.accept().unwrap();
            let mut header = Vec::new();
            while !header.ends_with(b"\r\n\r\n") {
                let mut byte = [0];
                socket.read_exact(&mut byte).unwrap();
                header.push(byte[0]);
            }
            let header = String::from_utf8(header).unwrap();
            let length: usize = header
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length")
                        .then(|| value.trim().parse().unwrap())
                })
                .unwrap();
            let mut request = vec![0; length];
            socket.read_exact(&mut request).unwrap();
            if round == 0 {
                let body = b"private-response-secret";
                write!(socket, "HTTP/1.1 500 Internal Server Error\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).unwrap();
                socket.write_all(body).unwrap();
            } else {
                let response = ssp2::encode_message(&Message {
                    wire_version: ssp2::decode::WIRE_VERSION,
                    msg_kind: MsgKind::Response,
                    frames: vec![Frame::RespHeader {
                        required_schema_version: None,
                        latest_schema_version: None,
                        log_epoch: "epoch-1".into(),
                        reset_required: true,
                    }],
                });
                write!(
                    socket,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    response.len()
                )
                .unwrap();
                socket.write_all(&response).unwrap();
            }
        }
    });
    let failed = command(handle, "sync", json!({}));
    assert_eq!(failed["result"]["details"]["causeKind"], "status");
    assert_eq!(failed["result"]["details"]["httpStatus"], 500);
    let mut events = Vec::new();
    while let Some(event) = poll_event(handle) {
        events.push(event);
    }
    assert!(events.iter().any(|event| event["type"] == "progress"
        && event["progress"]["causeKind"] == "status"
        && event["progress"]["httpStatus"] == 500));
    assert!(events.iter().any(|event| event["type"] == "diagnostics"
        && event["snapshot"]["lastRound"]["httpStatus"] == 500));
    assert!(!format!("{events:?}").contains("private-response-secret"));
    let recovered = command(handle, "sync", json!({}));
    assert_eq!(recovered["result"]["ok"], true);
    let snapshot = command(handle, "diagnosticsSnapshot", json!({}));
    assert_eq!(snapshot["result"]["lastRound"]["status"], "succeeded");
    assert!(snapshot["result"]["lastRound"].get("causeKind").is_none());
    assert!(snapshot["result"]["lastRound"].get("httpStatus").is_none());
    syncular_client_begin_close(handle);
    headers.join().unwrap();
    syncular_client_close(handle);
    server.join().unwrap();
}

#[test]
fn poll_event_nonblocking_returns_null_when_empty() {
    let config = CString::new("{}").unwrap();
    let handle = syncular_client_new(config.as_ptr());
    command(
        handle,
        "create",
        json!({ "clientId": "c1", "schema": simple_schema() }),
    );
    // Active creation publishes the initial diagnostics snapshot exactly once.
    let initial = poll_event(handle).expect("initial diagnostics event");
    assert_eq!(initial["type"], "diagnostics");
    assert_eq!(initial["snapshot"]["version"], 2);
    // Non-blocking poll after the queue is drained → null.
    let ev = syncular_client_poll_event(handle, 0);
    assert!(ev.is_null());
    syncular_client_close(handle);
}

#[test]
fn poll_event_forwards_exact_change_batches_and_sync_intents() {
    let config = CString::new("{}").unwrap();
    let handle = syncular_client_new(config.as_ptr());
    command(
        handle,
        "create",
        json!({ "clientId": "c1", "schema": simple_schema() }),
    );
    command(
        handle,
        "mutate",
        json!({ "mutations": [{
            "op": "upsert",
            "table": "todo",
            "values": { "id": "t1", "list_id": "l1", "title": "hello", "done": false }
        }] }),
    );

    let mut events = Vec::new();
    while let Some(event) = poll_event(handle) {
        events.push(event);
    }
    let change = events
        .iter()
        .find(|event| event["type"] == "change")
        .expect("mutation publishes a change batch");
    assert!(change["batch"]["revision"].is_string());
    assert_eq!(change["batch"]["tables"][0]["table"], "todo");
    assert_eq!(change["batch"]["status"]["outbox"], 1);
    let intent = events
        .iter()
        .find(|event| event["type"] == "sync-intent")
        .expect("mutation publishes sync intent");
    assert_eq!(intent["intent"]["kind"], "interactive");
    let diagnostics = events
        .iter()
        .rfind(|event| event["type"] == "diagnostics")
        .expect("mutation publishes changed diagnostics");
    assert_eq!(diagnostics["snapshot"]["version"], 2);
    assert_eq!(diagnostics["snapshot"]["replica"]["pendingOutbox"], 1);

    syncular_client_close(handle);
}

#[test]
fn poll_event_forwards_one_scopes_changed_event_per_scopes_notice() {
    let config = CString::new("{}").unwrap();
    let handle = syncular_client_new(config.as_ptr());
    command(
        handle,
        "create",
        json!({ "clientId": "c1", "schema": simple_schema() }),
    );
    while poll_event(handle).is_some() {}
    {
        let mut core = unsafe { &*handle }.core.lock().unwrap();
        let client = core.client.as_mut().unwrap();
        client.on_realtime_text(r#"{"event":"scopes","data":{"timestamp":1}}"#);
        client.on_realtime_text(r#"{"event":"scopes","data":{"timestamp":2}}"#);
        core.drain_core_outputs();
    }
    let mut events = Vec::new();
    while let Some(event) = poll_event(handle) {
        events.push(event);
    }
    assert_eq!(
        events,
        vec![
            json!({ "type": "scopes-changed" }),
            json!({ "type": "scopes-changed" })
        ]
    );

    syncular_client_close(handle);
}

#[test]
fn diagnostics_command_reports_unit_counts_without_private_payloads() {
    let config = CString::new("{}").unwrap();
    let handle = syncular_client_new(config.as_ptr());
    command(
        handle,
        "create",
        json!({ "clientId": "private-client", "schema": simple_schema() }),
    );
    command(
        handle,
        "subscribe",
        json!({ "scopes": { "list_id": "private-list" } }),
    );
    let reply = command(handle, "diagnosticsSnapshot", json!({}));
    assert_eq!(reply["result"]["version"], 2, "diagnostics reply: {reply}");
    assert_eq!(reply["result"]["units"]["bootstrapping"], 1);
    assert_eq!(reply["result"]["activeUnits"], 1);
    assert_eq!(reply["result"]["replicaCursor"], -1);
    let encoded = reply.to_string();
    assert!(!encoded.contains("private-client"));
    assert!(!encoded.contains("private-list"));
    assert!(!encoded.contains("operations"));
    syncular_client_close(handle);
}

#[test]
fn add_encryption_keys_extends_an_active_client_until_shutdown() {
    let config = CString::new("{}").unwrap();
    let handle = syncular_client_new(config.as_ptr());
    let created = command(
        handle,
        "create",
        json!({ "clientId": "ffi-add-keys", "schema": simple_schema() }),
    );
    assert_eq!(
        created["result"],
        json!({ "state": "active" }),
        "create: {created}"
    );
    let keys = json!({ "keys": { "k2": { "$bytes": "2b".repeat(32) } } });
    let added = command(handle, "addEncryptionKeys", keys.clone());
    assert_eq!(added["result"], json!({}), "add while active: {added}");
    let lifecycle = command(handle, "securityLifecycle", Value::Null);
    assert_eq!(lifecycle["result"]["state"], "active");
    let shutdown = command(handle, "shutdown", Value::Null);
    assert_eq!(shutdown["result"], json!({}), "shutdown: {shutdown}");
    let closed = command(handle, "addEncryptionKeys", keys);
    assert_eq!(closed["error"]["code"], "client.closed", "{closed}");
    syncular_client_close(handle);
}

#[test]
fn preflight_holds_plain_replacement_creates_and_refuses_activation_headers() {
    let config = CString::new("{}").unwrap();
    let handle = syncular_client_new(config.as_ptr());
    let created = command(
        handle,
        "create",
        json!({
            "clientId": "ffi-preflight-escape",
            "schema": simple_schema(),
            "securityPreflight": true
        }),
    );
    assert_eq!(
        created["result"],
        json!({ "state": "preflight" }),
        "preflight create: {created}"
    );

    // The escape the gate exists to prevent: re-issuing create WITHOUT the
    // securityPreflight flag opens the replacement in preflight.
    let escape = command(
        handle,
        "create",
        json!({ "clientId": "ffi-preflight-escape", "schema": simple_schema() }),
    );
    assert_eq!(
        escape["result"],
        json!({ "state": "preflight" }),
        "{escape}"
    );
    let gated = command(
        handle,
        "query",
        json!({ "sql": "SELECT id FROM todo", "params": [] }),
    );
    assert_eq!(gated["error"]["code"], "client.security_preflight_required");

    // Activation headers fail loudly and keep the gate closed: the
    // transport asks for headers through headers-needed events.
    let invalid = command(
        handle,
        "activateSecurity",
        json!({ "headers": { "authorization": "Bearer post-preflight" } }),
    );
    assert_eq!(
        invalid["error"]["code"], "sync.invalid_request",
        "{invalid}"
    );
    let lifecycle = command(handle, "securityLifecycle", Value::Null);
    assert_eq!(lifecycle["result"]["state"], "preflight");

    let activated = command(handle, "activateSecurity", json!({}));
    assert_eq!(activated["result"], json!({}), "{activated}");
    let rows = command(
        handle,
        "query",
        json!({ "sql": "SELECT id FROM todo", "params": [] }),
    );
    assert_eq!(rows["result"]["rows"], json!([]));
    let recreated = command(
        handle,
        "create",
        json!({ "clientId": "ffi-preflight-escape", "schema": simple_schema() }),
    );
    assert_eq!(
        recreated["result"],
        json!({ "state": "active" }),
        "plain create after activation: {recreated}"
    );
    syncular_client_close(handle);
}

pub(super) fn provide(handle: *mut crate::Handle, id: u64, headers: Option<&str>) -> Value {
    let headers = headers.map(|headers| CString::new(headers).unwrap());
    let raw = syncular_client_provide_headers(
        handle,
        id,
        headers
            .as_ref()
            .map_or(std::ptr::null(), |headers| headers.as_ptr()),
    );
    assert!(!raw.is_null());
    // SAFETY: the library returned a NUL-terminated string it owns until freed.
    let reply = serde_json::from_str(unsafe { CStr::from_ptr(raw) }.to_str().unwrap()).unwrap();
    syncular_free_string(raw);
    reply
}

pub(super) fn poll_headers(handle: *mut crate::Handle, timeout_ms: i64) -> Option<Value> {
    let raw = syncular_client_poll_headers(handle, timeout_ms);
    if raw.is_null() {
        return None;
    }
    // SAFETY: the library returned a NUL-terminated string it owns until freed.
    let question = serde_json::from_str(unsafe { CStr::from_ptr(raw) }.to_str().unwrap()).unwrap();
    syncular_free_string(raw);
    Some(question)
}

#[cfg(feature = "native-transport")]
/// A header thread that answers every question with no headers until close
/// releases its poll, as a host without authentication runs.
pub(crate) fn answer_headers(handle: *mut crate::Handle) -> std::thread::JoinHandle<()> {
    let address = handle as usize;
    std::thread::spawn(move || {
        let handle = address as *mut crate::Handle;
        while let Some(question) = poll_headers(handle, -1) {
            provide(handle, question["requestId"].as_u64().unwrap(), Some("{}"));
        }
    })
}

fn bearer(token: &str) -> Vec<(String, String)> {
    vec![("authorization".to_owned(), format!("Bearer {token}"))]
}

fn context() -> syncular_client::native_transport::HeaderContext {
    syncular_client::native_transport::HeaderContext {
        client_id: "ffi-headers".into(),
        round: Some(3),
        target: syncular_client::native_transport::HeaderTarget::Segment,
    }
}

#[test]
fn a_header_read_is_polled_once_and_waits_for_its_answer() {
    let config = CString::new("{}").unwrap();
    let handle = syncular_client_new(config.as_ptr());
    assert_eq!(poll_headers(handle, 0), None);
    // SAFETY: a live handle; the source keeps the questions alive on its own.
    let source = unsafe { &*handle }.questions.source();
    let refresh = std::thread::spawn(move || source.read(&context(), Some(&bearer("stale"))));
    assert_eq!(
        poll_headers(handle, -1),
        Some(json!({
            "requestId": 1,
            "rejected": { "authorization": "Bearer stale" },
            "clientId": "ffi-headers",
            "round": 3,
            "target": "segment"
        }))
    );
    // The question goes out once, and never through poll_event.
    assert_eq!(poll_headers(handle, 0), None);
    assert!(syncular_client_poll_event(handle, 0).is_null());
    for malformed in ["not json", r#"{"authorization":7}"#, "[]"] {
        let reply = provide(handle, 1, Some(malformed));
        assert_eq!(
            reply["error"]["code"], "sync.invalid_request",
            "{malformed}"
        );
    }
    // An unknown id is ignored.
    assert_eq!(provide(handle, 99, Some("{}")), json!({ "result": {} }));
    assert_eq!(
        provide(handle, 1, Some(r#"{"authorization":"Bearer fresh"}"#)),
        json!({ "result": {} })
    );
    assert_eq!(refresh.join().unwrap().unwrap(), bearer("fresh"));
    // A late answer for the settled id is ignored.
    assert_eq!(provide(handle, 1, Some("{}")), json!({ "result": {} }));

    for (headers, details) in [
        (Some("null"), json!({ "causeKind": "header_source" })),
        (None, json!({ "causeKind": "header_source" })),
        (
            Some(r#"{"refused":{"cause":"auth.context_closed"}}"#),
            json!({ "causeKind": "header_source", "cause": "auth.context_closed" }),
        ),
    ] {
        let source = unsafe { &*handle }.questions.source();
        let read = std::thread::spawn(move || source.read(&context(), None));
        let question = poll_headers(handle, -1).unwrap();
        assert_eq!(question["rejected"], Value::Null);
        let id = question["requestId"].as_u64().unwrap();
        for malformed in [
            r#"{"refused":{"cause":"private source exception"}}"#,
            r#"{"refused":{"cause":"auth.context_closed","message":"private source exception"}}"#,
            r#"{"refused":{"cause":1}}"#,
        ] {
            let reply = provide(handle, id, Some(malformed));
            assert_eq!(reply["error"]["code"], "sync.invalid_request");
            assert!(!reply.to_string().contains("private source exception"));
        }
        assert_eq!(provide(handle, id, headers), json!({ "result": {} }));
        let error = read.join().unwrap().unwrap_err();
        assert_eq!(error.code, "sync.auth_required");
        assert_eq!(error.details, Some(details));
    }
    syncular_client_close(handle);
}

#[test]
fn close_fails_a_waiting_read_and_releases_a_blocked_poll() {
    let config = CString::new("{}").unwrap();
    let handle = syncular_client_new(config.as_ptr());
    // SAFETY: a live handle; the source keeps the questions alive past close.
    let source = unsafe { &*handle }.questions.source();
    let waiting = source.clone();
    let read = std::thread::spawn(move || waiting.read(&context(), None));
    assert_eq!(poll_headers(handle, -1).unwrap()["requestId"], 1);
    // Close waits for the blocked poll, so the address stays valid for it.
    let address = handle as usize;
    let poll = std::thread::spawn(move || poll_headers(address as *mut crate::Handle, -1));
    // SAFETY: the handle is live until the close below.
    while unsafe { &*handle }.asked.state.lock().unwrap().pollers == 0 {
        std::thread::yield_now();
    }
    syncular_client_close(handle);
    assert_eq!(poll.join().unwrap(), None);
    assert_eq!(read.join().unwrap().unwrap_err().code, "client.closed");
    assert_eq!(
        source.read(&context(), None).unwrap_err().code,
        "client.closed"
    );
}

#[test]
fn close_releases_indefinitely_blocked_event_polls() {
    let handle = syncular_client_new(c"{}".as_ptr());
    assert!(!handle.is_null());
    let address = handle as usize;
    let polls: Vec<_> = (0..2)
        .map(|_| {
            std::thread::spawn(move || {
                let event = syncular_client_poll_event(address as *mut crate::Handle, -1);
                assert!(event.is_null());
            })
        })
        .collect();
    // Observe both calls registered before allowing close to free the handle.
    while unsafe { &*handle }.queue.inner.lock().unwrap().pollers != polls.len() {
        std::thread::yield_now();
    }
    syncular_client_close(handle);
    for poll in polls {
        poll.join().unwrap();
    }
}

#[test]
fn header_panics_return_through_the_c_abi_and_release_poll_registrations() {
    use std::sync::atomic::{AtomicBool, Ordering};
    use syncular_client::native_transport::HeaderQuestions;

    let mut handle = Box::new(crate::Handle::new(&json!({})).unwrap());
    let panic_on_clock = std::sync::Arc::new(AtomicBool::new(false));
    let clock = panic_on_clock.clone();
    let ffi_thread = std::thread::current().id();
    let asked = handle.asked.clone();
    handle.questions = HeaderQuestions::new(
        move |id, _, _| {
            asked
                .state
                .lock()
                .unwrap()
                .questions
                .push_back(json!({"requestId":id}));
            asked.changed.notify_all();
        },
        move || {
            assert!(
                std::thread::current().id() != ffi_thread || !clock.load(Ordering::Relaxed),
                "injected header clock panic"
            );
            0
        },
    );
    let source = handle.questions.source();
    let handle = Box::into_raw(handle);
    let read = std::thread::spawn(move || source.read(&context(), None));
    // The test clock stays at zero, so the question remains open.
    assert_eq!(poll_headers(handle, -1).unwrap()["requestId"], 1);
    let shared = unsafe { &*handle };
    shared
        .asked
        .state
        .lock()
        .unwrap()
        .questions
        .push_back(json!({"requestId":1}));
    panic_on_clock.store(true, Ordering::Relaxed);
    assert_eq!(poll_headers(handle, 0), None);
    assert_eq!(
        provide(handle, 1, Some("{}")),
        json!({"error":{"code":"client.internal_error","message":"native client panicked"}})
    );
    assert_eq!(
        shared
            .asked
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .pollers,
        0
    );
    syncular_client_begin_close(handle);
    assert_eq!(read.join().unwrap().unwrap_err().code, "client.closed");
    syncular_client_close(handle);
}

#[test]
fn malformed_config_returns_null_handle() {
    let bad = CString::new("not json").unwrap();
    let handle = syncular_client_new(bad.as_ptr());
    assert!(handle.is_null());
    // Static transport headers are refused; the header source replaced them.
    let headers = CString::new(r#"{"headers":{"authorization":"Bearer static"}}"#).unwrap();
    assert!(syncular_client_new(headers.as_ptr()).is_null());
}

/// The exported symbols and the header declarations must be the
/// same set. Cheap `nm` inspection of the built staticlib; skipped (not
/// failed) if the artifact or `nm` is absent so the test stays hermetic.
#[test]
fn header_matches_symbols() {
    use std::process::Command;

    const EXPECTED: [&str; 8] = [
        "syncular_client_new",
        "syncular_client_command",
        "syncular_client_poll_event",
        "syncular_client_poll_headers",
        "syncular_client_provide_headers",
        "syncular_client_begin_close",
        "syncular_client_close",
        "syncular_free_string",
    ];

    // 1) The header declares each function.
    let header = include_str!("../../../ffi.h");
    for name in EXPECTED {
        assert!(
            header.contains(name),
            "ffi.h is missing the exported symbol {name}"
        );
    }

    // 2) The built staticlib exports each function (nm inspection).
    let manifest = env!("CARGO_MANIFEST_DIR");
    let mut candidates = Vec::new();
    for profile in ["debug", "release"] {
        for lib in ["libsyncular.a", "libsyncular.dylib", "libsyncular.so"] {
            candidates.push(format!("{manifest}/../../target/{profile}/{lib}"));
        }
    }
    let Some(artifact) = candidates
        .into_iter()
        .find(|p| std::path::Path::new(p).exists())
    else {
        eprintln!("skipping symbol check: no built libsyncular artifact found");
        return;
    };
    let Ok(output) = Command::new("nm").arg(&artifact).output() else {
        eprintln!("skipping symbol check: nm unavailable");
        return;
    };
    let symbols = String::from_utf8_lossy(&output.stdout);
    for name in EXPECTED {
        // Mach-O prefixes exported C symbols with an underscore; match either.
        let found = symbols
            .lines()
            .any(|l| l.ends_with(&format!(" {name}")) || l.ends_with(&format!(" _{name}")));
        assert!(found, "exported symbol {name} not found in {artifact}");
    }
}

static TEMP_DB_COUNTER: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

/// A unique temp-file path for a file-backed replica (with WAL/SHM sidecars).
fn temp_db_path() -> String {
    let n = TEMP_DB_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let mut dir = std::env::temp_dir();
    dir.push(format!(
        "syncular-ffi-preflight-{}-{n}.sqlite",
        std::process::id()
    ));
    dir.to_string_lossy().into_owned()
}

fn remove_db(path: &str) {
    for suffix in ["", "-wal", "-shm", "-journal"] {
        let _ = std::fs::remove_file(format!("{path}{suffix}"));
    }
}

/// The React Native escape: the native module rebuilds its FFI handle on every
/// create, so the in-memory gate does not survive teardown. A file-backed
/// replica left in preflight opens a plain re-create through a fresh handle in
/// preflight, because the quarantine marker persists in the replica itself.
#[test]
fn plain_recreate_against_a_preflighted_file_replica_opens_in_preflight() {
    let path = temp_db_path();
    remove_db(&path);
    let config = CString::new("{}").unwrap();

    // H1: a normal active replica writes a protected row, then re-quarantines.
    let h1 = syncular_client_new(config.as_ptr());
    assert!(!h1.is_null());
    let created = command(
        h1,
        "create",
        json!({ "clientId": "rn-replica", "schema": simple_schema(), "dbPath": path }),
    );
    assert_eq!(
        created["result"],
        json!({ "state": "active" }),
        "initial create: {created}"
    );
    let mutate = command(
        h1,
        "mutate",
        json!({ "mutations": [{
            "op": "upsert", "table": "todo",
            "values": { "id": "secret", "list_id": "l1", "title": "classified", "done": false }
        }] }),
    );
    assert!(
        mutate["result"]["clientCommitId"].is_string(),
        "mutate: {mutate}"
    );
    let quarantine = command(h1, "beginSecurityPreflight", Value::Null);
    assert_eq!(quarantine["result"], json!({}), "quarantine: {quarantine}");
    // Handle teardown — exactly what the RN native module does per create.
    syncular_client_close(h1);

    // H2: a rebuilt handle (fresh CreateEffects) issues a PLAIN create against
    // the same file. The persisted marker opens it in preflight.
    let h2 = syncular_client_new(config.as_ptr());
    assert!(!h2.is_null());
    let escape = command(
        h2,
        "create",
        json!({ "clientId": "rn-replica", "schema": simple_schema(), "dbPath": path }),
    );
    assert_eq!(
        escape["result"],
        json!({ "state": "preflight" }),
        "plain re-create against a preflighted replica opens gated: {escape}"
    );
    let gated = command(
        h2,
        "query",
        json!({ "sql": "SELECT id FROM todo", "params": [] }),
    );
    assert_eq!(
        gated["error"]["code"], "client.security_preflight_required",
        "the protected row stays gated: {gated}"
    );
    syncular_client_close(h2);

    // The data is protected, not lost: a preflight reopen plus activation
    // recovers it.
    let h3 = syncular_client_new(config.as_ptr());
    let reopened = command(
        h3,
        "create",
        json!({
            "clientId": "rn-replica", "schema": simple_schema(),
            "dbPath": path, "securityPreflight": true
        }),
    );
    assert_eq!(
        reopened["result"],
        json!({ "state": "preflight" }),
        "preflight reopen: {reopened}"
    );
    let activated = command(h3, "activateSecurity", json!({}));
    assert_eq!(activated["result"], json!({}), "activate: {activated}");
    let rows = command(h3, "readRows", json!({ "table": "todo" }));
    let list = rows["result"]["rows"].as_array().expect("rows array");
    assert_eq!(
        list.len(),
        1,
        "protected row recovered after activation: {rows}"
    );
    assert_eq!(list[0]["values"]["title"], "classified");
    syncular_client_close(h3);

    remove_db(&path);
}

#[test]
fn baseurl_without_native_feature_is_rejected() {
    // The default build has no native transport; a baseUrl config is refused.
    let config = CString::new(r#"{"baseUrl":"http://localhost:1/sync"}"#).unwrap();
    let handle = syncular_client_new(config.as_ptr());
    #[cfg(not(feature = "native-transport"))]
    assert!(handle.is_null());
    #[cfg(feature = "native-transport")]
    {
        // With the feature, the handle builds (no connection attempted yet).
        assert!(!handle.is_null());
        syncular_client_close(handle);
    }
}

#[test]
fn local_authority_config_serves_rounds_in_process_and_reports_its_state() {
    let invalid = CString::new(r#"{"localAuthorityPath": 7}"#).unwrap();
    assert!(syncular_client_new(invalid.as_ptr()).is_null());

    let mut handle = crate::Core::new(&json!({ "localAuthorityPath": ":memory:" })).unwrap();
    let state = handle.command(&json!({ "method": "localAuthorityState", "params": {} }));
    assert_eq!(state, json!({ "result": { "state": null } }));
    let schema = json!({"version": 1, "tables": [{"name": "todos", "primaryKey": "id",
        "columns": [{"name": "id", "type": "string", "nullable": false},
            {"name": "list_id", "type": "string", "nullable": false}],
        "scopes": [{"pattern": "list:{list_id}", "column": "list_id"}]}]});
    let created = handle.command(&json!({ "method": "create", "params": {
        "schema": schema, "clientId": "device-1"
    }}));
    assert!(created.get("error").is_none(), "{created}");
    let state = handle.command(&json!({ "method": "localAuthorityState", "params": {} }));
    assert_eq!(state, json!({ "result": { "state": "local" } }));

    let mutated = handle.command(&json!({ "method": "mutate", "params": { "mutations": [
        { "op": "upsert", "table": "todos", "values": { "id": "t1", "list_id": "l1" } }
    ]}}));
    assert!(mutated.get("error").is_none(), "{mutated}");
    let synced = handle.command(&json!({ "method": "syncUntilIdle", "params": {} }));
    assert!(synced.get("error").is_none(), "{synced}");
    let pending = handle.command(&json!({ "method": "pendingCommitIds", "params": {} }));
    assert_eq!(pending["result"]["ids"], json!([]), "{pending}");

    let realtime = handle.command(&json!({ "method": "connectRealtime", "params": {} }));
    assert_eq!(
        realtime["error"]["code"], "sync.invalid_request",
        "{realtime}"
    );
    // Attach needs a baseUrl for the remote server.
    let attach = handle.command(&json!({ "method": "attachLocalAuthority", "params": {} }));
    assert_eq!(
        attach["error"]["code"], "client.local_authority_unconfigured",
        "{attach}"
    );
}
