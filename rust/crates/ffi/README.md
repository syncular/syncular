# syncular-ffi — the Syncular Rust client as a shippable native core

Incoming COMMIT frames and rows-segment blocks each commit their rows and local
observation revision in a separate SQLite transaction. Pull and realtime delivery
preserve earlier committed frames after a later apply failure. A unit's cursor
advances at SUB_END and the replica cursor at LIVE_END; retry re-delivers the
unadvanced range.


The POC client crate (`syncular-client`), packaged for shipping. This crate
turns the clean-room Rust client into a native library with a small, stable
**C ABI**: the shape that binds to iOS (Swift), Android and the JVM (Kotlin
over FFM), Flutter (`dart:ffi`), and desktop hosts, and the substrate a React
Native TurboModule wraps.

## The FFI surface (eight functions)

One constructor, one JSON-command dispatch, one event poll, one header
question poll and its answer, and three lifecycle and memory functions. The full C signatures live in
[`rust/ffi.h`](../../ffi.h) (hand-written, dependency-free, kept in sync by the
`header_matches_symbols` test):

```c
void*  syncular_client_new(const char* config_json);
char*  syncular_client_command(void* handle, const char* command_json);
char*  syncular_client_poll_event(void* handle, int64_t timeout_ms);
char*  syncular_client_poll_headers(void* handle, int64_t timeout_ms);
char*  syncular_client_provide_headers(void* handle, uint64_t request_id,
                                       const char* headers_json);
void   syncular_client_begin_close(void* handle);
void   syncular_client_close(void* handle);
void   syncular_free_string(char* ptr);
```

- **`command`** takes `{"method": "...", "params": {...}}` and returns
  `{"result": ...}` or `{"error": {"code", "message"}}`. The method set is the
  **entire conformance command surface** — `create`, `subscribe`/`subscribeMany`,
  `setWindow`/`windowState`, `mutate`, `sync`, `syncUntilIdle`, `readRows`,
  `uploadBlob`/`fetchBlob`, `conflicts`, `units`/`unit`, `snapshotRead`,
  `statusSnapshot`, `diagnosticsSnapshot`, `setPresence`/`presence`,
  `connectRealtime`, `recreateWithSchema`, … Bytes ride as
  `{"$bytes": "<hex>"}`, so a JSI/TurboModule bridge marshals plain JSON with
  zero custom serialization.
- **`poll_event`** drains exact revisioned `change` batches, explicit
  `sync-intent` effects, and ephemeral `presence` events with a timeout (`<0`
  blocks, `0` non-blocking, `>0` waits N ms). A `presence` event carries the
  server's `error` code (`presence.too_large`, `presence.forbidden`) when the
  server refused this client's own publish on `scopeKey` (SPEC §8.6.2). A
  `scopes-changed` event reports a server `scopes` notice (SPEC §8.7): the
  actor's grants changed, so the app runs its unit discovery. The
  client core has no callbacks;
  the FFI forwards committed core output after each command and after draining
  inbound realtime traffic. It never reconstructs changes from counters.

Every command applies the inbound realtime traffic (deltas, presence fanouts,
a socket loss) that the socket reader buffered since the previous command.
When the reader buffers traffic, the transport's wake callback queues one
`{"type": "realtime-wake"}` event; further traffic adds none until a command
drains the buffer. A binding answers the event with
`{"method": "drainRealtime", "params": {}}`, which does nothing beyond that
drain. The reader holds at most 16 MiB of undrained text and delta payload
(`INBOUND_BUFFER_LIMIT_BYTES`); past it the reader closes the socket and
buffers a `transport.failed` loss with `causeKind: "inbound_overflow"`, and the
drain schedules the reconnect and catch-up pull of SPEC §8.8.

The transport asks the host for request headers before every
host-authenticated HTTP request and realtime handshake. `poll_headers` returns
each question once as `{"requestId": n, "rejected": {name: value} | null,
"clientId": "...", "round": n | null, "target": "sync" | "segment" | "blob" |
"realtime"}`, with the same timeout convention as `poll_event`, and null on
timeout or after close. It skips a question whose request already passed the
bound. `round` is the progress `attempt` of the sync round the request belongs
to, `null` outside a round, so a host can attach per-round trace headers;
`target` names the endpoint (a remote operation is `sync`). Requests of one
client and round share one question. Answer through
`provide_headers(handle, requestId, headers_json)` with a header object,
`null` (or a null pointer), or `{"refused":{"cause":"auth.context_closed"}}`.
The code must match `^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$` and fit within
64 bytes. The function returns `sync.invalid_request` for an invalid code.

`rejected` carries the headers that received a 401. The transport resends
the request once if the source supplies new headers. A second 401 surfaces
`sync.auth_required`. A refusal or an unanswered question past 30 s fails
the request with retryable `sync.auth_required` and `details.causeKind`
`header_source`. A refusal with a code also sets `details.cause`. The core
ignores late answers and rejects a `headers` key in the client config.

The event queue and the header channel sit outside the mutex that guards the
client, so pump threads may block in `poll_event` and `poll_headers` while
another thread issues commands. The host serializes commands.
`syncular_client_begin_close` wakes both poll channels and fails requests
waiting for headers with `client.closed`. Use it after closing the host's
call gate. Drain in-flight calls before freeing the handle with
`syncular_client_close`. A direct close also wakes registered poll waiters.

The C ABI catches Rust panics. Commands and header answers return
`client.internal_error`. The constructor and polls return null.

### One command surface, conformance-locked

The dispatch is **not** duplicated here. It lives in the shared
`syncular-command` crate, consumed by BOTH the stdio conformance shim and this
FFI crate. Whatever the shim exercises against the conformance catalog (Rust
client × TS server), the FFI core inherits; there is exactly one command
router, and it is the one under test.

Command dispatch borrows the parsed input parameters until dispatch returns.
The shared blob command and FFI move owned JSON results into their envelopes.
Query and snapshot commands borrow bind parameters and move their owned row maps
into the result. Snapshot revision and coverage retain their shared serializer.

The C ABI still returns a freshly allocated JSON string that the caller frees
with `syncular_free_string`; the command format and ownership contract are unchanged.

## Transport ownership (why native is different)

The conformance shim **inverts** transport to the harness: the host holds the
`sync`/`downloadSegment`/`realtime` endpoints and the client calls back into
them. A native app has no such host loop — so this crate **owns** the network:

- **`native-transport` feature** (on for shipped builds): a real HTTP + WS
  transport the core drives itself. `ureq` for blocking HTTP (`POST /sync`,
  `GET /segments/{id}`, `PUT`/`GET /blobs/{id}`, bare signed-URL fetches) and
  `tungstenite` for the realtime socket, with a reader thread buffering inbound
  frames. Config: `{"baseUrl": "https://host/mount"}`; request headers come
  from `poll_headers`/`provide_headers`.
- **default (no feature)**: the dependency-lean build. Network commands fail
  loudly with `transport.unavailable`; client-local commands (create,
  subscribe, mutate, readRows, …) still run. This is the build the C smoke test
  and the pure-logic unit tests use — zero HTTP/WS/TLS compiled in.

### Sync rounds over the socket (§8.7) — complete

When the realtime socket is connected the core routes each combined push+pull
round through `realtime_sync`, which runs the round **over the socket** in the
one-loop shape (§8.7), not over `POST /sync`. The framing:

- The request goes out as a `0x01`-tagged binary message (channel tag +
  the whole SSP2 request envelope; a single chunk is legal since chunk
  boundaries are arbitrary and the request is bounded — bulk rides segments
  over HTTP, §5.7).
- The reader thread demuxes inbound binary frames by channel tag: `0x01`
  round chunks feed the in-flight round's `MessageStreamScanner`
  (reassembled to the response's `END`, then handed back to the blocked
  `realtime_sync`); `0x00` deltas are queued (tag stripped) to the inbound
  lane the command path applies like a pull (§8.2), tolerating a stray
  mid-round delta rather than failing. Bytes past `END` fail the round.
- One round in flight per connection is enforced client-side; a mid-round
  socket drop fails the round (never hangs). When no socket is connected
  the round rides `POST /sync` — the same not-connected rule as the TS
  client, not a fallback pair.

The transport-agnostic tag demux + reassembly lives in
`syncular_client::RealtimeRound` (unit-tested there and shared with the
Tauri plugin); the WS send/read plumbing is here. Proven end-to-end by the
`round_tests` module — a scripted in-test `tungstenite` server speaking §8.7
bytes built with the `ssp2` codec (round round-trip, byte-chunked response
reassembly, delta-during-round queuing, mid-round-drop failure).

The shared native transport gives one I/O thread ownership of the WebSocket.
`polling` waits for socket readiness; an outgoing command wakes that thread and
waits until its buffered write flushes. The receive loop handles at most 64
frames before servicing another send. Idle sockets require no periodic read
timeout or fairness sleep. Shutdown wakes the poller and joins the I/O thread.
Socket tests also cover a 4 MiB write, ping replies, and idle shutdown.

### Dependency-policy justification

The task's rule is "leanest maintained pair, and it never ships to JS users."
`ureq` (minimal blocking HTTP over rustls, no async runtime) and `tungstenite`
(the de-facto minimal sync WebSocket — hand-rolling WS framing, masking, and
close handshakes is decidedly *not* minimal) are that pair. Both are widely
used and maintained, and the **synchronous/blocking** shape matches the
client's synchronous, host-driven API with **no executor** — no tokio, no
async surface. They are behind `native-transport` so the conformance and
dependency-lean builds stay transport-inverted and free of them. Measured
cost on macOS arm64 (release, stripped): **2.5 MB lean → 4.6 MB with native
transport** (the delta is rustls + ring + tungstenite + ureq); the bundled
SQLite dominates the lean baseline.

## Building the native artifacts

`rust/scripts/build-native.sh` builds every target whose toolchain exists on
the machine and **detects + skips** the rest (never fails the run), printing a
summary table with artifact sizes:

- **desktop** — the host cdylib (`.dylib`/`.so`/`.dll`) for JVM/desktop hosts.
- **apple** — macOS arm64 dylib always; iOS device (`aarch64-apple-ios`) and
  simulator (`aarch64-apple-ios-sim`) static archives assembled into
  `Syncular.xcframework` **when the iOS SDKs are locatable** (needs full Xcode;
  Command Line Tools alone build the mac slice only).
- **android** — `arm64-v8a` + `x86_64` `.so` via `cargo-ndk` (skipped with a
  message if `cargo-ndk`/NDK are absent).
- **cross** — linux/windows `.so`/`.dll` for JVM/desktop when the Rust cross
  targets + linkers are present.

Targets the platforms/artifacts that matter (apple xcframework, android
arm64+x86_64 jniLibs, linux/windows JVM libs) without any `boltffi`/UniFFI
machinery — the core is a hand-written C ABI, so packaging is plain `cargo`
+ platform tools.

## C smoke test

`rust/ffi-smoke/run.sh` builds the dylib, compiles `ffi-smoke/main.c` against
it, and runs `new → command(create/subscribe/mutate/readRows/units)
→ poll_event → close`, freeing every returned string — proving the ABI
end-to-end on this machine.

---

## §3.5 DECISION — Tauri / React Native

**Tauri uses the client crate DIRECTLY — no FFI.** A Tauri app is a Rust host;
it depends on `syncular-client` (or a thin `tauri-plugin-syncular` crate) as a
normal crate and calls `SyncClient` in-process, with the app owning the
transport exactly as the FFI's native lane does. There is no ABI boundary to
cross, so the FFI surface is unnecessary there. The plugin crate
`tauri-plugin-syncular` (`bindings/tauri/plugin`) routes Tauri's `invoke`
through `syncular-command`, and `@syncular/tauri` is its JS bridge.

**React Native uses the FFI surface via a JSI/TurboModule, over the NATIVE
core — not the TS core.** RN's JavaScript runtime (Hermes) lacks OPFS and
sqlite-wasm; the TS client's persistent path depends on both. The honest RN
path is therefore the **native core** in this crate — `rusqlite` on the real
device filesystem, HTTP+WS owned in Rust (`native-transport`) — bridged through
a TurboModule. The bridge is thin because the surface is already
JSON-command-shaped: `command_json` in, `{result|error}` JSON out, bytes as
`{"$bytes":hex}`, and `poll_event` feeding an RN event emitter. A NitroModules
/ JSI wrapper (zero-copy strings, a direct `poll_event` → JS event loop) is the
**follow-up** for latency; the C ABI here is the stable substrate underneath it.

**Swift, Kotlin and Flutter wrappers** (`bindings/swift`, `bindings/kotlin`,
`bindings/flutter`) bind the C ABI and add typed conveniences over the command
set.

## Repository read measurements

The private `syncular-bench` driver enables `bench-internals` to borrow the
handle's client between sequential calls. This Rust-only hook gives its raw
SQLite comparison the same connection as the exported C query. Default builds
omit the hook. The benchmark hook is private to Rust.

Run `bun run bench --workload read --core rust --lane socket --boundary ffi
--storage file --iterations 100` from the repository root on one line. Read
samples include command diagnostics and serialization inside the exported call.
Separate fields record host request serialization, response copying, freeing,
and JSON parsing. The caller frees every returned string before parsing its
owned copy. See [the benchmark guide](../../../bench/README.md) for timing
boundaries and statement-count checks.

Diagnostic events compare typed snapshots with capture time excluded from
equality. Unchanged evidence avoids constructing a JSON fingerprint. Every
command still refreshes storage and client evidence; changed events retain the
current capture time and the existing privacy and security-preflight rules.

The Rust core reuses compiled statements for diagnostic outbox, outcome, and
blob aggregates. Each refresh reads current values through SQLite; the cache
contains compiled statements and retains no diagnostic result values.

## Live sync progress

`progressSnapshot` returns the latest client-local progress snapshot. The event
queue forwards `{ "type": "progress", "progress": { ... } }` during a running
sync command; poll it from the host's event thread. Queued progress coalesces to
the latest snapshot so a slow consumer does not retain every byte or row update.
The ABI is unchanged. The fields and completion boundary match
[the Rust progress API](https://syncular.dev/platform-rust-specifics/#live-progress).
