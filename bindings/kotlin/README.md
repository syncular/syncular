# syncular · Kotlin/JVM bindings

An idiomatic Kotlin/JVM wrapper over the **syncular-ffi** C-ABI native core (the
eight functions in [`rust/ffi.h`](../../rust/ffi.h)), via **FFM**
(`java.lang.foreign`, JDK 22+). A `SyncularClient` owns the opaque handle,
marshals JSON commands, offers typed conveniences over the common command set,
and runs the `poll_event` loop on a background thread delivering to a listener.

Like [`bindings/swift`](../swift), this is a **separate Gradle project** isolated
from the main workspaces: it never joins `bun run check` or the main cargo gate.
Its own gate is `./check.sh`.

## FFM, not JNA (the binding-technology decision)

The wrapper binds the C ABI through **`java.lang.foreign`** (Project Panama):
`Linker.nativeLinker()` + a `SymbolLookup` over the dylib + `downcallHandle` per
function. See [`SyncularFfi.kt`](src/main/kotlin/dev/syncular/SyncularFfi.kt).

Why FFM over JNA:

- **Zero native-glue code.** No JNI C shim, no cbindgen, no second build step —
  the FFM downcalls are pure Java/Kotlin. JNA would also avoid a C shim but adds
  a runtime dependency and reflection-based marshaling; FFM is in the JDK and is
  faster (direct downcall handles).
- **The ONLY runtime surface is the JDK.** No third-party jar. Even the JSON is
  hand-rolled ([`JsonValue.kt`](src/main/kotlin/dev/syncular/JsonValue.kt)) so
  the wrapper pulls in nothing beyond `kotlin-stdlib`.
- **Stable API:** FFM is stable from JDK 22. The build compiles against the
  JDK 22 API (`-Xjdk-release=22`) and emits JDK 22 bytecode on any newer JDK;
  CI builds and tests on JDK 25. No preview flags.

**No fallback for JDK 21 or older** (no-fallbacks doctrine): JDK 22+ with the
stable FFM API is the one supported path for this JVM wrapper.

## The surface

```kotlin
import dev.syncular.*

val client = SyncularClient.create(
    schema = schemaJson,                      // JsonValue from your generated schema
    config = SyncularConfig(
        baseUrl = "https://your.server/sync", // engages native transport
        headers = { rejected, context ->      // required with baseUrl
            mapOf("Authorization" to "Bearer ${auth.token(refresh = rejected != null)}")
        },
        dbPath = "$appData/syncular.db",      // file-backed persistence
    ),
)

val unit = client.subscribe(mapOf("project_id" to "p1"))       // unit id
client.setWindow("project_id", listOf("p1", "p2"))
val window = client.windowState("project_id")                  // WindowState(units, pending)
val commit = client.mutate(listOf(/* driver upsert/delete ops as JsonValue */))
val rows   = client.readRows("todo")          // RowState objects
val hits   = client.query("SELECT * FROM todo WHERE done = ?", listOf(JsonValue.of(false)))
val outcome = client.sync()                    // needs native transport
client.setPresence("project:p1", JsonValue.obj("cursor" to JsonValue.of(3)))

// Native CRDT (needs the FFI `crdt-yjs` feature) — collaborative text on a
// `crdt` column, byte-compatible with the web `@syncular/crdt-yjs` helper:
val text = client.crdtText("notes", "n1", "doc")
client.crdtInsertText("notes", "n1", "doc", 0, "Hi ")
client.crdtDeleteText("notes", "n1", "doc", 0, 3)

client.listener = SyncularEventListener { event ->
    when (event.type) {
        "sync-intent" -> scheduleSync()
        "change"      -> refreshVisibleState()
        "diagnostics" -> refreshSupportEvidence(event.payload)
        "scopes-changed" -> discoverUnits() // SPEC §8.7: the actor's grants changed
        else          -> Unit
    }
}

client.close() // AutoCloseable — use `client.use { … }` for scoped lifetimes
```

Everything speaks the driver-protocol JSON the core and the conformance shim
share: `{method, params}` in, `{result|error}` out, bytes as `{"$bytes":"<hex>"}`.
`readRows` returns RowState objects (`{rowId, version, values}`; `version == -1`
= optimistic/offline); `query` returns flat SQL rows.

`SyncularConfig.headers` is the header source (`SyncularHeaderSource`) of the
native transport, and a client with `baseUrl` requires one
(`client.headers_required` otherwise). The core calls it before a
host-authenticated HTTP request or realtime handshake, one call at a time.
After a 401 or a realtime auth close it calls the source once more with the
refused headers as `rejected`; return renewed credentials there. The second
argument, `SyncularHeaderContext`, carries the `clientId`, the sync `round`
(the `attempt` progress reports; null outside a round) and the `target` of
the request: `"sync"`, `"segment"`, `"blob"` or `"realtime"`. The client
polls the core's header channel (`syncular_client_poll_headers`) on its own
thread from `create` to `close()`, `pause()` included, and calls the source on
a further thread while the command that needs the headers blocks, so the
source may block on a token refresh but must not wait for the thread that
issued that command. A thrown exception, or no answer within 30 s, fails the request with
retryable `sync.auth_required`.

`addEncryptionKeys(mapOf("<keyId>" to keyBytes))` adds keys to the active
encryption keyring and keeps the keys already in it.

## Local authority

`SyncularConfig(localAuthorityPath = ...)` starts the client without a server
(SPEC §12; [guide](https://syncular.dev/guide-local-authority/)). Rounds run
against an in-process authority stored in that file until
`attachLocalAuthority()` uploads its history to `baseUrl`:

```kotlin
val client = SyncularClient.create(
    schema = schemaJson,
    config = SyncularConfig(
        baseUrl = "https://your.server/sync",
        dbPath = "$dataDir/syncular.db",
        localAuthorityPath = "$dataDir/authority.db", // not dbPath
    ),
)
client.localAuthorityState()          // LOCAL, ATTACHING, ATTACHED; null without a path
client.attachLocalAuthority()         // throws SyncularException sync.attach_rejected, details?.get("reason")
client.abandonLocalAuthorityAttach()  // roll a stopped attach back
```

## Lifecycle (the wrapper owns it)

Background/foreground and connectivity handling lives here:

`AndroidConnectivitySignal` accepts the host's current validated-network check
and `ConnectivityManager.NetworkCallback` registration.
`SyncularConnectivityAdapter` binds the signal to `pause()` and `resume()` and
unregisters it from `close()`.

- **`pause()`** — stops the event poll loop and disconnects realtime. Call from
  an Android `Activity.onStop()` / a connectivity-lost callback. Database and
  offline outbox intact; mutations still queue.
- **`resume()`** — reconnects realtime (if present) and restarts the poll loop.
- **`close()`** wakes both native polls and cancels pending header requests.
  It drains in-flight calls before releasing the core. Commands then throw
  `client.closed`. `SyncularClient` is `AutoCloseable`.

Honest scope: the core has no single "stop everything" command, so `pause()` is
`stop-poll + disconnectRealtime` — coordinate any harder freeze as an additive
core command through `rust/crates/command`.

## Consumption modes

**Plain JVM host / desktop.** Ship the host cdylib
(`build-native.sh` → `.dylib`/`.so`/`.dll`) and put it where the loader
finds it: pass `-Dsyncular.library.path=/abs/path/libsyncular.dylib`, or place it
on `java.library.path` (the FFM lookup falls back to `System.loadLibrary("syncular")`).

**Android (AAR + jniLibs).** The wrapper compiles **JVM-neutral** — no Android
SDK dependency — so it drops into an Android library module unchanged. The
native `.so`s come from `build-native.sh` (arm64-v8a + x86_64 via
`cargo-ndk`), which lands them under `jniLibs/`. The build script **detects and
skips** the Android slice when `cargo-ndk` / the NDK are absent (never fails the
run); building a real AAR needs the Android Gradle Plugin + `cargo-ndk`, so it
is a packaging step outside this pure-JVM gate. On Android the `.so` loads by
name from the APK's `jniLibs`, so no `syncular.library.path` is needed — FFM's
`System.loadLibrary("syncular")` path applies. (FFM on Android requires a recent
runtime; older Android is served by the React Native module's native shims,
not this JVM wrapper.)

## Example — the todo demo

[`example/`](example) is a runnable terminal todo app over this wrapper (a Gradle
`application` module), talking to the [quickstart](../../examples/quickstart)
server. Its [`ci-smoke.sh`](example/ci-smoke.sh) is the full
native-transport-to-real-server proof — the `swift-kotlin-bindings` CI job runs
the example against a live server and has an independent client read the synced
row back. See [`example/README.md`](example/README.md) for the run recipe.

## Tests & gate

`./check.sh` (from anywhere):

1. Builds `libsyncular` with native transport for this machine and vendors it.
2. `gradle test` against it (the FFM `SymbolLookup` loads the vendored library
   via the `syncular.library.path` system property; `build.gradle.kts` sets the
   `--enable-native-access` JVM arg).

The tests are **hermetic and offline-first** — no server. Coverage mirrors the
Swift suite: init/create, raw command round-trip, mutate → readRows (the
optimistic row with `version == -1`), the query fast path, `{error}` surfacing as
`SyncularException`, the offline outbox (`pendingCommitIds`), a network command
reporting `transport.unavailable` without a configured transport (`sync()` returns
`{ok:false, errorCode}` by design), `close()` idempotence, and a
`pause()`/`resume()` cycle. The Rust FFI suite covers empty event-queue polling
directly.

**Detect-and-skip:** the gate needs JDK 22+ and Gradle. On a machine without
them (e.g. a Command-Line-Tools-only mac, which ships a non-functional
`/usr/bin/java` stub) `check.sh` prints why and exits 0 — mirroring
`build-native.sh`'s doctrine. No `gradlew` wrapper is committed because
generating its jar itself needs Gradle; `check.sh` uses `./gradlew` if present,
else a system `gradle`.

## CI

Unlike Swift (which needs an expensive macOS runner and is a local-only gate),
the Kotlin/FFM gate is **cheap to compile-check on Ubuntu** with a JDK — so the
`swift-kotlin-bindings` job in `.github/workflows/ci.yml` sets up JDK 25, builds
the native library, and runs `gradle test` on Linux. That exercises the real FFM
downcalls against the real native core.

## Snapshot and outcome methods

Use `querySnapshot` for rows, coverage, and revision from one local read.
`statusSnapshot` returns scheduling, schema, lease, and outbox state;
`diagnosticsSnapshot` adds bounded version 2 support evidence: units counted
per state, `activeUnits` and the `replicaCursor`. `units`, `unit(id)` and
`unitCatchup(id)` read the registered units and one unit's catch-up state. `commitDelivery` reports
one commit's state by ID: `pending`, `known` with its outcome, or `unknown`.
`commitOutcomes` lists the durable journal, and `resolveCommitOutcome` records
an explicit resolution. `rejections` lists rejected commits.
`replaceCommitOutcome(outcome, replacement)` records a decision against an active conflict or
rejection as a held replacement commit and returns its client commit id. Without
a replacement payload it keeps the outcome's own operations. An idle drive writes
the replacement once it proves the retained base at the recorded versions; a
moved base, lost coverage, or a schema floor drops it as a
`sync.replacement_refused` rejection (SPEC.md §7.2.2).

This source-breaking revision removes the `syncNeeded` convenience and the raw
`schemaFloor`, `leaseState`, `upgrading`, and `syncNeeded` commands. Read those
fields from `statusSnapshot` instead. The wrappers use the existing native
command dispatcher and return the binding's JSON value types.
