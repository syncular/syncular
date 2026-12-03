# syncular · Tauri bindings

A **native syncular instance inside the Tauri process**, exposed to the webview
as Tauri commands + events, with a JS bridge implementing the same
`SyncClientLike` interface the React package normalizes — so the hooks work
unchanged. This is the fourth host of one interface, after the direct
`SyncClient`, the worker-leader `SyncClientHandle`, and the multi-tab follower.

Two pieces:

- **`plugin/`** — `tauri-plugin-syncular` (Rust). Runs the `syncular-client`
  core DIRECTLY (no FFI), with a real file DB and the native HTTP+WS transport.
  Exposes `syncular_command`, `syncular_query`, and the independent atomic
  `syncular_query_snapshot` read path. Events travel on the IPC channel the
  creating webview passes in `create`.
- **`../../packages/tauri`** — `@syncular/tauri` (JS). `createTauriSyncClient()`
  returns a `SyncClientLike` over `@tauri-apps/api`'s `invoke` and `Channel`.

## Architecture: why a native instance, not JS-in-the-webview

We do **not** run JS syncular in the webview. Webview OPFS is eviction-prone and
inconsistent across WKWebView / webkitgtk; the Rust core gives a real on-disk
SQLite database and native performance. So a full syncular client runs in the
Tauri host process, and the webview is a thin RPC client of it — the same shape
as the browser worker mode, but the "worker" is the native process and the RPC
is Tauri IPC.

```
┌── webview ────────────────┐        ┌── tauri host process ────────────────┐
│ @syncular/react hooks  │        │ tauri-plugin-syncular                │
│   │ SyncClientLike        │  IPC   │   mutable owner (commands + sync)    │
│ @syncular/tauri  ──────┼───────▶│     SyncClient + native transport    │
│   invoke / Channel        │        │   read owner (atomic snapshots)      │
│                         │◀───────┤     read-only SQLite connection      │
└───────────────────────────┘ events └──────────────────────────────────────┘
```

## The command + event surface

The plugin is the THIRD consumer of the shared `syncular-command` router (after
the conformance shim and the C-ABI FFI), so its command surface is
conformance-locked: whatever the shim exercises, the plugin inherits.

- **`syncular_command(command)`** — the whole surface in one command. `command`
  is `{ "method": "...", "params": {...} }` (create / subscribe / mutate / sync
  / syncUntilIdle / conflicts / presence / setPresence / …). Reply is
  `{ "result": ... }` or `{ "error": { "code", "message" } }`.
- **`syncular_query(sql, params)`** — the live-query fast path (arbitrary
  read-only SQL over the local tables). Routed through the router's `query`
  command so there is one implementation.
- **`syncular_query_snapshot(sql, params, coverage)`** — rows, persisted local
  revision, and window coverage in one SQLite read snapshot. File-backed apps
  serve it on a dedicated read-only connection, so HTTP/WebSocket work cannot
  head-of-line-block reactive UI reads. Anonymous in-memory clients fall back
  to the mutable owner.
- **Native CRDT** (SPEC.md §5.10.5; needs the plugin `crdt-yjs` feature) —
  `crdtText` / `crdtInsertText` / `crdtDeleteText` / `crdtApplyUpdate` ride
  `syncular_command`, and `@syncular/tauri` exposes typed methods for them.
  Collaborative text on a `crdt` column, byte-compatible with the web
  `@syncular/crdt-yjs` helper (a Tauri app and a browser edit the same doc).
  The example enables the feature; a lean plugin build omits `yrs`.
- **`events` channel** — exact revisioned `change` batches plus ephemeral
  `presence`, sent only to the webview whose `create` opened the client. A
  `presence` event carries `error` (`presence.too_large` / `presence.forbidden`)
  when the server refuses this client's publish. A `scopes-changed` event
  reports a server `scopes` notice (SPEC.md §8.7); `TauriSyncClient` surfaces
  it through `onScopesChanged`. A `create` from another
  webview takes the client over; every other command from a webview that does
  not own it is refused with `sync.client_owned_by_another_webview`. A
  client the Rust host created with `app.syncular().command()` serves every
  webview: `attachTauriSyncClient()` sends `attach` with the webview's events
  channel and answers with the security lifecycle, which the plugin's
  `securityLifecycle` events keep current; the host keeps the lifecycle (a webview `create`,
  `recreateWithSchema`, `shutdown`, `activateSecurity` or
  `beginSecurityPreflight` is refused with `client.host_owned` until the host
  shuts the client down). Table/scope/window/status/conflict/rejection facts stay in the
  one committed batch instead of being re-inferred by the bridge. Bytes ride
  as `{ "$bytes": "<hex>" }` everywhere, the driver-protocol convention.

## Thread-safety (honest)

`SyncClient` is synchronous and owns a rusqlite connection — it is **not**
`Sync`. Exactly one owning thread holds the mutable core; commands, mutations,
and the §8.4 sync loop reach it over one mailbox. File-backed configurations
also have one read owner with its own mailbox and read-only SQLite connection
for `querySnapshot`. It cannot mutate client state and SQLite supplies the
snapshot boundary. This separation lets local views proceed while the mutable
owner waits on the network without creating a second client or violating the
single-writer invariant. Both owners are wake-driven and idle with zero
periodic polling.

## Sync rounds over the socket (§8.7) — complete

With `native-transport`, the plugin's `HostTransport` runs each combined
push+pull round **over the connected realtime socket** in the one-loop shape
(§8.7), matching the web client: the request goes out as a `0x01`-tagged
binary chunk and the reader thread reassembles the `0x01` response stream to
its `END`, routing any `0x00` delta or text control frame that interleaves to
the inbound lane (tolerate-and-queue). One round in flight per connection is
enforced client-side; a mid-round socket drop fails the round rather than
hanging; with no socket the round rides `POST /sync` (the not-connected rule,
not a fallback pair). The complete HTTP/WebSocket host transport is implemented
once in `syncular-client` and re-exported by both FFI and Tauri. Realtime
connects with the persisted core client id in the URL, and the short socket read
quantum yields outside its mutex so a quiet reader cannot starve sends.
Scripted native round tests prove identity, fairness, framing, and response
reassembly end to end.

## Setup

Install the webview bridge and its required Tauri API peer:

```sh
bun add @syncular/tauri @tauri-apps/api
```

`Cargo.toml`:

```toml
[dependencies]
tauri-plugin-syncular = { version = "0.0.0", features = ["native-transport"] }
```

`lib.rs`:

```rust
use tauri::Manager;
use tauri_plugin_syncular::transport::{HeaderRefusal, HeaderSource};
use tauri_plugin_syncular::SyncularConfig;

tauri::Builder::default()
    .setup(|app| {
        let db_path = app.path().app_data_dir().ok().map(|dir| {
            let _ = std::fs::create_dir_all(&dir);
            dir.join("syncular.db").to_string_lossy().into_owned()
        });
        let config = SyncularConfig {
            base_url: Some("https://your.server".into()),
            header_source: Some(HeaderSource::new(|context, rejected| {
                // `rejected` is the header set the server just answered 401
                // to: refresh the session before answering.
                let token = current_bearer(rejected.is_some())
                    .ok_or_else(HeaderRefusal::unavailable)?;
                Ok(vec![("authorization".into(), format!("Bearer {token}"))])
            })),
            db_path,
            auto_sync: true,
            ..Default::default()
        };
        app.handle().plugin(tauri_plugin_syncular::init(config))?;
        Ok(())
    })
    // …
```

`header_source` runs in the host process. The native transport calls it
before every host-authenticated request and realtime handshake, so a hidden or
throttled webview never leaves a request with an expired bearer. A 401 calls it
once more with the refused headers and resends that request once; a second 401
surfaces `sync.auth_required`. `context` carries the `client_id`, the
`round` (the progress `attempt` of the sync round in flight, `None` outside
one) and the `target` (`Sync`, `Segment`, `Blob`, `Realtime`), so per-round
trace headers such as `sentry-trace` stay with their round. Concurrent
requests of one client and round share one call. A `HeaderRefusal` stops the
request with retryable `sync.auth_required` and `details.causeKind`
`header_source`. To include a fixed code in `details.cause`, construct the
refusal with `HeaderRefusal::cause(code)`. `current_bearer` stands for the app's
session code.

`db_path` is the database a `create` opens when it names none. For one
replica per signed-in actor, set `database_dir` as well and pass
`createTauriSyncClient({ schema, database: 'app-actor-…' })`; the plugin opens
`<database_dir>/<database>.db` and refuses names that could leave the directory
and any webview-supplied `dbPath`.

Grant the plugin's default permission in a capability
(`src-tauri/capabilities/*.json`):

```json
{ "identifier": "syncular", "windows": ["main"], "permissions": ["syncular:default"] }
```

Generate the schema module using the
[existing-project setup](https://syncular.dev/add-to-existing-app/),
then create the client in the webview:

```ts
import { createTauriSyncClient } from '@syncular/tauri';
import { schema } from './syncular.generated';

const client = await createTauriSyncClient({ schema });
```

The bridge works with any frontend framework. React apps can add
`@syncular/react` and pass the shared client to `SyncProvider`.

The core persists a generated client id in the configured database. Supplying
an explicit id is optional and cannot rebind an existing database.

## IPC latency & pagination

Each unique reactive query performs **one atomic IPC round trip per relevant
revision** for rows, completeness, and local revision. On a file database that
round trip uses the independent read owner, so it does not queue behind a sync
round. Equal observers share the read, and status/conflict-only changes issue
no SQL. For very large result sets serialization dominates; use indexed keyset
pagination and bounded windows.

## The example (`example/`)

A minimal Tauri app proving syncular works end to end: `example/src-tauri`
registers the plugin (with `native-transport`) and points its native instance at
a local dev server; `example/src/frontend` is a **React** todo list over
`createTauriSyncClient` using the same revisioned query/mutation/status hooks
as the browser demo, with the only Tauri-specific line being client
construction. See
[`example/README.md`](example/README.md) for the full run recipe and the ~40
lines of integration.

The frontend bundles with **`bun run build-frontend`** (a dependency-light
`Bun.build` → `example/dist` — no Vite; React + the syncular packages come from
the workspace). `tauri.conf.json` points `frontendDist` at `../dist` and runs
the bundle as `beforeDevCommand`/`beforeBuildCommand`, so
`bun run build-frontend && cargo tauri dev` opens the window. The window is a
human step (a real display, and on Linux `webkit2gtk`); a `cargo build` plus the
mock-runtime tests are this rung's automated bar. Because
`tauri::generate_context!` validates `frontendDist` at compile time, the bundle
must exist before any cargo step — `check.sh` builds it first.

## Tests & gates

This is a **separate cargo workspace** from `rust` on purpose: Tauri's crate
tree is heavy and must not bloat the main workspace's cargo gate. Run its gate
with `./check.sh` (fmt + clippy with and without `native-transport` + test +
example build). CI runs it as the `tauri-bindings` job, gated on
`bindings/tauri/**`.

- **Rust tests**: the plugin core (router round-trip, event derivation, file-DB
  persistence, config validation) and the owner-thread mailbox loop are plain
  Rust tests. The Tauri shell is exercised by mock-runtime tests
  (`tauri::test`) that build an app with the plugin and a window; invoking the
  namespaced commands through the mock IPC additionally needs the plugin's ACL
  manifest (produced at the consuming app's build, not by `mock_context`), so
  command *behavior* is proven by the core tests and the shell wiring by the
  example.
- **JS tests**: `@syncular/tauri`'s bridge unit tests (injected
  invoke/channel doubles) assert the `SyncClientLike` contract, event fanout, and
  the bytes convention, plus a shape-parity test against the real React
  `SyncClientLike` contract.

## Diagnostic event comparison

After a diagnostic consumer registers, the native owner compares typed
snapshots with capture time excluded from equality. It serializes the event
only when evidence changes. Fresh storage and client observations remain part
of each diagnostic refresh. Changed events retain the current capture time;
security preflight continues to suppress protected diagnostic evidence.

## Local activation with transport closed

Create with `transportGate: 'closed'` to open the replica without starting
network work. Keep `SyncularConfig.auto_sync: true`; the native owner continues
handling local reads and commits, and resumes its existing scheduler when the
gate opens. The gate is independent of security preflight and encryption keys.

```ts
const client = await createTauriSyncClient({
  schema,
  securityPreflight: true,
  transportGate: 'closed',
});

// The app verifies its signed offline lease and device authentication first.
await client.activateSecurity({ encryption: acceptedKeyring });
// Authorized local queries and mutations now work; commits queue durably.

// After online authentication succeeds, the app's header source answers with
// the fresh bearer:
await client.setTransportGate('open');
```

`setTransportGate('closed')` blocks new HTTP rounds, realtime connections,
presence sends and uncached blob downloads with `sync.offline`. Cached blob
reads and staged uploads remain local. Automatic sync and retry intents stay
suspended; opening emits one interactive wake and queued commits flush in FIFO
order with their own pull. `setTransportGate('pull')` runs rounds that pull and
send no commit, and a local write in `pull` schedules no round. Security
activation never changes the gate.

An already-started round finishes its captured network exchange and atomic apply,
including acknowledgement and revocation checks. Closure does not cancel its
reply. The owner releases realtime after the round settles, drops unsent control
frames and starts no follow-up round while closed. Local commands remain available
while a delayed reply is pending. Security preflight still blocks protected local
access and invalidates the old authorization context.

The gate defaults to `open` on each newly created client and is never stored
in SQLite. Pass `transportGate: 'closed'` on every secure offline cold start.
Repeated pause or resume calls are idempotent. The existing realtime supervisor
owns reconnect after resume; a closed gate refuses its connect attempts without
opening a socket.
