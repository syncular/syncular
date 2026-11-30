# Browser: platform specifics

How the browser SDK behaves under the handle: the worker architecture, storage
durability, multi-tab ownership, the support floor, and the non-persistent
modes. Read it when you debug startup, storage, or tab behavior; the task pages
do not need it.

::meta{for="Developers debugging or hardening a browser deployment" time="15 minutes" first="platform-web-install" spec="1 8"}

:::terms
- **SAH pool**: The `opfs-sahpool` VFS, which keeps `FileSystemSyncAccessHandle`s open on the database files.
- **Leader lock**: The Web Locks lock that elects one owning tab per origin.
- **Best-effort bucket**: The origin storage class the browser may evict under pressure.
- **Replica**: One local database plus the lock and channel that guard it.
:::

## Architecture

There is one persistent browser mode. The whole client core (`SyncClient`, the
fetch and WebSocket transports, and SQLite on the `opfs-sahpool` VFS) runs
inside a Web Worker. The page drives it through a thin `postMessage` RPC handle.

:::figure{title="Ownership layers" note="Lock, worker, files" ticks}
<div class="d-stack">
<div class="node"><span class="t">Web Locks lock</span>Elects the leader tab for the origin</div>
<div class="d-down">▼ spawns<small>only the leader</small></div>
<div class="node hot"><span class="t">Worker</span>Holds a Web Lock for its OPFS directory while SQLite handles are open</div>
<div class="d-down">▼ opens</div>
<div class="node ok"><span class="t">SAH pool</span>Open access handles on the database files</div>
</div>

::caption[Closing the database pauses the SAH pool before it releases the directory lock, so the next owner never sees held handles.]
:::

Page teardown terminates the worker, including a worker that is still
bootstrapping. The next document waits for the physical owner to release its
handles. A live second tab uses the existing leader and follower state and takes
over after the leader closes or reloads.

Worker RPCs keep serving local mutations and queries while a sync response is
pending. Commits authored after request capture enter the next round.

## Transports

The browser bindings wrap `fetch` and WebSocket over the protocol
([SPEC §1.1](https://github.com/syncular/syncular/blob/main/docs/SPEC.md)):

| Binding | Does |
|---|---|
| `httpSyncTransport(syncUrl)` | `POST /sync` with protocol bodies. |
| `httpSegmentDownloader(segmentsUrl)` | Direct segment download plus the signed-URL capability. |
| `httpBlobTransport(blobsUrl)` | Blob upload and download ([Blobs](/concepts-blobs/)). |
| `webSocketRealtimeConnector(realtimeUrl)` | The realtime channel. |

The worker handle wires all four from the `endpoints` config. Construct them by
hand only for a direct `SyncClient`.

## Eviction-resistant storage

OPFS survives ordinary reloads, but it uses the origin's best-effort storage
bucket until the browser grants persistence. Under storage pressure the browser
can evict a best-effort origin, deleting the SQLite database and every pending
outbox commit together.

Check the state at startup. Request persistence from a user action near the
first important offline write, or when the user enables offline work:

```ts title="src/storage.ts"
import {
  checkBrowserStoragePersistence,
  requestBrowserStoragePersistence,
} from '@syncular/client';

let storagePersistence = await checkBrowserStoragePersistence();

protectOfflineDataButton.addEventListener('click', async () => {
  storagePersistence = await requestBrowserStoragePersistence();
  renderStoragePersistence(storagePersistence);
});
```

Both functions return `{ state: 'persistent' }` or a structured
`{ state: 'best-effort', reason }`. A denial is a valid browser policy decision,
and the database stays available. Show a visible warning whenever the result is
best effort and `pendingCommits()` is non-empty. An application whose offline
writes cannot accept that risk disables offline mutation until persistence is
granted.

Persistence applies to the origin's storage as a whole. It lowers the risk of
automatic eviction and cannot prevent a user from clearing site data. See the
[browser persistence API](https://developer.mozilla.org/en-US/docs/Web/API/StorageManager/persist)
and the [eviction criteria](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria).

## Multi-tab

`createSyncClientHandle` gives N tabs one core by default.

:::figure{title="Leader and followers" note="One core per origin"}
<div class="d-row">
<div class="d-stack">
<div class="node ok"><span class="t">Tab A · leader</span>Worker, one sync loop, one WebSocket, one OPFS database</div>
</div>
<div class="d-down">◀ BroadcastChannel ▶<small>calls and events</small></div>
<div class="d-stack">
<div class="node"><span class="t">Tab B · follower</span>Same async API, proxied</div>
<div class="node"><span class="t">Tab C · follower</span>Same async API, proxied</div>
</div>
</div>

::caption[All tabs share the leader's one connection, so a device is exactly one presence peer.]
:::

When the leader closes, a follower promotes in place over the same OPFS
database. The handle object survives, `role` flips to `'leader'`, and
`onRoleChange` fires, so a React provider keeps a stable reference. A visible
tab never takes leadership from a leader that answers its probes, hidden or
not: leadership moves when the leader tab closes and its Web Lock passes to a
follower, or when the user takes over from an
[unresponsive leader](#take-over-from-an-unresponsive-leader).

A follower that won the lock runs no follower deadline while its worker
opens the database: `handle.leadership` stays `waiting` with reason
`handover`, and calls made meanwhile run on its own core once it starts. A
page reached by a full navigation in the same tab opens this way when the
previous page still holds the lock, and `createSyncClientHandle` resolves with
`role` `'leader'` after its worker started, however long the worker took to
open the database.

A follower whose core fails to start after it won the lock releases the lock
and reports `handle.leadership` as `waiting` with reason
`leader-start-failed`, the start `error`, the `attempt` count, and `retrying`.
While `retrying` is true it asks for the lock again behind every other waiting
tab. The third failed start sets `retrying` to false: a core that fails the
same way each time, such as one whose worker bundle changed, would otherwise
take and drop the lock in a loop. The tab then follows whichever tab leads
next. A follower whose lock request the browser rejects reports the same state
with `client.worker_failed` and counts the rejection as a failed start; a
follower still bound to its leader returns to `follower` and keeps serving
calls.

A follower call that the departing leader has not answered rejects with
`client.leader_handover` (retryable): the follower cannot tell whether the old
core applied it. `connectRealtime()`, `disconnectRealtime()` and
`beginSecurityPreflight()` are the exception. The next leader starts a fresh
core, so the follower runs them again there, and they settle with that core's
result. A handle that opens with `securityPreflight: true` while the leader
tab closes therefore opens in preflight on the next core and owns that
preflight ([Windowed sync and local purge](/platform-web-reads-writes/#windowed-sync-and-local-purge)).
An `activateSecurity()` in flight at the handover enters the preflight on the
next core and then activates there; it rejects with
`client.security_preflight_owned` when another tab owns that preflight.

### Leader probes

A follower that has heard nothing from the leader for a third of
`followerCallTimeoutMs` (default 10 s) posts a probe on the channel, and the
leader's message handler answers it. Browsers throttle the timers of hidden tabs
but still deliver their channel messages, so a leader in a background tab keeps
every visible follower working.

When a probe stays unanswered for the rest of `followerCallTimeoutMs`,
`handle.leadership` becomes `blocked` with reason `leader-unreachable` and code
`client.follower_timeout`, and calls reject immediately. A hung or frozen leader
reaches this state within `followerCallTimeoutMs`. A blocked follower keeps
probing and rebinds when the leader answers. A forwarded call has no deadline of
its own: the leader's core can run a follower's `setWindow` after a long
bootstrap download, and the follower waits while the leader answers probes. The
call rejects when the link blocks or another leader takes over.

### Take over from an unresponsive leader

A follower can take the database from a leader tab that stopped answering,
such as a tab the browser froze in another window, on an explicit user action.
`handle.takeOver()` is allowed once the follower has been `blocked` with reason
`leader-unreachable` for `takeOverAfterMs`, which defaults to twice
`followerCallTimeoutMs`. Before that, or against a leader that answers again,
it rejects with `client.takeover_refused`; a hidden leader answers its probes,
so it keeps its lock.

```ts
handle.onLeaderUnreachable((event) => {
  if (event.phase === 'started') showTakeOverButtonAt(event.takeOverAt);
  else report('leader-unreachable', event.durationMs, event.outcome);
});
await handle.takeOver(); // from the button's click handler
```

`takeOver()` takes the leader's Web Lock with `steal`, starts the worker in
this tab on a higher epoch, and the new worker takes the storage lock the old
worker holds for its OPFS pool. OPFS sync access handles are exclusive, so the
new worker cannot open the database while the old worker holds them; it
retries for about 2.5 s and then rejects with `client.storage_busy`. The old
worker's database refuses every statement from the moment its storage lock is
taken, with `client.storage_fenced`, and closes its handles, which lets the new
worker open. A frozen worker does this when it next runs. When it stays frozen
past the retries, `takeOver()` rejects with `client.storage_busy`, and calling
it again succeeds once the old tab runs or closes.

The old tab notices the loss when it next runs: its state becomes `blocked`
with reason `leadership-taken` and code `client.leadership_taken`, it closes
its core, and its calls reject. Reload it to rejoin as a follower.

`onLeaderUnreachable` reports `started` with `at` and `takeOverAt`, and `ended`
with `durationMs` and an `outcome`: `rebound` (the leader answered),
`promoted` (its tab closed), `taken-over`, `incompatible`, or `closed`.

### Build compatibility

Every `hello`, request and `announce` message carries the tab's `MULTI_TAB_PROTOCOL_VERSION` and schema version; replies and events carry neither.
A follower whose leader differs becomes `blocked` with reason
`leader-incompatible`, code `client.leader_incompatible`, and `leader: 'older'`
or `'newer'`. A leader that hears from a newer tab closes its core and releases
the lock, so the newer tab promotes and the older one stays blocked until it
reloads. The newer tab asks each older leader it hears once: with several older
tabs open, every older tab that wins the lock before the newer one steps down
in turn.

Syncular 0.59.0 to 0.91.0 announce protocol 3, although the forwarded API
changed between them (`replaceCommitOutcome`, `commitDelivery`, the
`coalesceMs` option). 0.92.0 and 0.93.0 announce protocol 4, 0.94.0 and 0.95.0
announce protocol 5, 0.96.0 announces protocol 6, and 0.97.0 announces protocol 7. During a deploy, the first tab of the new build takes
the lock from a tab of an older protocol with the same schema version, and that tab stays `blocked` with
`leader: 'newer'` until it reloads. A newer tab never binds to an older
leader, so it never receives that leader's events and never reports that
leader's failed rounds as its own. An older leader that does not step down
(its tab is frozen) leaves the newer tab `blocked` with `leader: 'older'`
and its calls rejecting with `client.leader_incompatible` until the older tab
runs again or closes.

The protocol changes with the forwarded surface: a test in
`@syncular/client` hashes the declarations of `WorkerApi`,
`WorkerInitConfig`, the worker events, the tab messages and every type they
name, together with the worker core's forwarded method list, and fails until
`MULTI_TAB_PROTOCOL_VERSION` is bumped with the new fingerprint. The package
version is not part of the identity: two builds with the same forwarded
surface serve each other correctly.

### Single-tab and isolated replicas

Pass `multiTab: false` when the app must run in exactly one tab. A losing tab is
then a `role === 'follower'` handle whose calls reject with `client.not_leader`,
a state your code can detect to show an "already open elsewhere" screen.

Set `replica: { mode: 'isolated', id }` to give a handle its own independently
owned replica. Shared mode is the default. `isolatedReplicaNames()` derives the
database name, database directory, lock name, and channel name from the replica
id by appending `--replica-<id>`; the id contains only letters, digits, `.`,
`_`, and `-`, or the call fails with `sync.invalid_request`.

### Your own core across tabs

`createTabCoordinator` from `@syncular/client` runs the same election,
promotion, probes, and build check around a core you start yourself, such as a
Rust core compiled to WebAssembly in your own worker. `createSyncClientHandle`
is built on it.

```ts
import { createTabCoordinator } from '@syncular/client';

const tabs = await createTabCoordinator<ViewEvent>({
  name: 'app-core', // Web Lock name; the channel and tab locks derive from it
  version: BUILD_NUMBER, // tabs of another build never serve each other
  lead: async ({ tabId, epoch, broadcast, send }) => {
    const core = await startCore(); // runs only while this tab holds the lock
    return {
      clientId: core.id,
      call: (fromTab, method, args) => core.handle(fromTab, method, args),
      tabClosed: (closedTab) => core.dropSession(closedTab),
      close: () => core.stop(),
    };
  },
  onEvent: (event) => render(event),
  onStateChange: (state) => showLeadership(state),
});
await tabs.call('navigate', ['/campaigns']);
```

`lead` runs in the tab that wins the lock, and again in the follower that
promotes after the leader tab closes. Each call reaches the core with the id of
the tab that made it; the leader's own calls arrive under its own
`tabs.tabId`. `send(tabId, event)` delivers to one tab and `broadcast(event)`
to every tab, the leader included. When the core defines `tabClosed`, the
coordinator waits on the tab lock that every tab holds until it closes, and
reports each tab that called this leader once that lock is released.

A promoted leader starts a fresh core, so it holds no per-tab state from the
previous one. A follower sees `state.epoch` change on rebind and re-sends its
own state, such as its current route. A call in flight when the leader closes
rejects with `client.leader_handover`, and the follower cannot tell whether the
old core applied it; give mutating calls an id the core deduplicates before
retrying them. List methods whose result does not depend on the old core in
`replayOnHandover`: an in-flight call to one of them runs again on the next
leader instead of rejecting. A call made while no leader is bound waits for the next leader
for up to `callTimeoutMs` (default 10 s) and then rejects with
`client.follower_timeout`.

`takeOver()` and `onLeaderUnreachable` work as on the handle
([take over from an unresponsive leader](#take-over-from-an-unresponsive-leader)).
`lead` then runs with `context.takeover` set: the old leader's worker can still
hold the database files, so take over your own storage lock and retry opening
until it releases them. The coordinator calls the old leader's `close()` when
that tab runs again; its core must not write after that.

`version` orders builds. A leader that hears from a tab with a higher `version`
closes its core and releases the lock; the newer tab promotes, and the older
tab's state becomes `blocked` with reason `leader-incompatible` and
`leader: 'newer'`, the signal to ask for a reload.

The coordinator answers follower probes from the thread it runs on. Run it on
the page's main thread and post to your worker from `lead`: a worker that
blocks on synchronous requests cannot answer probes, and its followers would
block after `callTimeoutMs`. Release `context.lease` yourself only when the
core is already gone, such as a worker terminated on `pagehide`; otherwise the
coordinator releases it after `close`.

## Support floor

| Property | Behavior |
|---|---|
| Persistence | OPFS through `opfs-sahpool`. It needs no COOP/COEP headers and no `SharedArrayBuffer`. |
| Page size | A new database gets 64 KiB pages. The VFS writes one page per access-handle call, and a call costs about 0.27 ms in a private window whatever its size: a 60,572-row catalogue imports in 3.7 to 4.7 s there against 88 to 106 s with 4 KiB pages ([SPEC §5.3](https://github.com/syncular/syncular/blob/main/docs/SPEC.md#53-sqlite-segments-mediatype--sqlite--premier-path)). A database created by an earlier release keeps its page size. |
| Page cache | Each connection caches 64 MiB of pages (`PRAGMA cache_size=-65536`); SQLite's 2,000 KiB default holds 31 pages of 64 KiB, and every miss is an access-handle call. A unit's first bootstrap page deletes the rows in its scope, and SQLite finds them through an index that leads with the unit's scope columns or by reading the table. Without such an index, a table larger than the cache is read from OPFS for every unit that starts: in a private window, 62 to 70 s per unit for 87,267 relation rows with the default cache ([SPEC §5.3](https://github.com/syncular/syncular/blob/main/docs/SPEC.md#53-sqlite-segments-mediatype--sqlite--premier-path)). Give each windowed table an index whose first columns are the scope columns of its units. |
| Browsers without OPFS | Unsupported. `openPersistentWasmDatabase` throws immediately. |
| Other storage | The client does not use IndexedDB. No wa-sqlite or absurd-sql style fallback is planned. |
| Storage class | OPFS starts in the best-effort bucket. Use the persistence calls above to establish and surface the browser's decision. |
| Missing OPFS APIs | Non-retryable `client.storage_unavailable`. |
| Missing Web Locks | `createSyncClientHandle` refuses with non-retryable `client.web_locks_unavailable` before it spawns the worker. A host that guarantees one owner per replica injects `leaderLock` (`singleOwnerLock()` for a single-context test host). |

### Startup retries

Persistent worker startup retries a retryable `client.storage_busy` up to six
times after the first attempt, retaining its leader lease and opening the same
directory. The delays are 50, 100, 200, 400, 800, and 1000 ms, a 2550 ms total
that browser scheduling and storage operations can extend. If ownership stays
unavailable, handle creation rejects with `client.storage_busy` and releases the
worker and the leader lease. Close the competing instance, then create the
handle again. Never wipe the database because its live owner has not released
it. Direct database opens make a single attempt. Every other startup error fails
immediately.

### Interrupted writes

The persistent binding enables SQLite's rollback-journal recovery before the
first SQL statement. It corrects the SAH-pool VFS's reserved-lock callback,
which otherwise reports an active writer after a worker crash and suppresses
recovery. The correction applies to existing replicas as well as new ones.

The replica journals with `journal_mode=TRUNCATE` and `synchronous=FULL`. A
commit makes four `FileSystemSyncAccessHandle.flush()` calls: two for the
journal, one for the database, and the truncation of the journal, which is the
commit point. Releases before 2026-11-30 deleted the journal after each
commit, which made six: in place of the truncation, the SAH pool flushes its
slot record when it creates and when it deletes the journal, and flushes the
journal when SQLite closes it. With every flush held 1 s longer, a
154,569-row catalogue imports in 45.2 s against 67.3 s
([SPEC §5.3](https://github.com/syncular/syncular/blob/main/docs/SPEC.md#53-sqlite-segments-mediatype--sqlite--premier-path)).
The file format is unchanged: an earlier release opens the replica and
deletes the zero-length journal, and the client rolls back a hot journal
that an earlier release left after a crash. The replica keeps its `-journal`
file between transactions, so the pool holds at least four files (the
replica, its journal, a container and the container's journal), and opening
the database grows a smaller pool to four.

Browser regression tests interrupt image bootstrap during download, before
import, during a physical database write, after import, and after the
unit checkpoint. They reload within the same browser session and check
SQLite integrity, FTS integrity, rows, and checkpoint recovery. Separate
contention tests require a successful startup when another owner closes during
retry, and a bounded `client.storage_busy` failure while that owner stays live.
Both preserve the replica identity and the pending outbox. A database with lost
or overwritten journal data needs separate recovery.

## Ephemeral mode

The only main-thread mode is ephemeral: `openWasmDatabase()` returns an
in-memory sqlite-wasm database for tests, demos, and SSR. Reload wipes it.

Both modes run on the `@sqlite.org/sqlite-wasm` 3.53 dependency. The client
needs SQLite 3.38 or newer for its `->>` JSON reads.

```ts title="src/test-client.ts"
import { SyncClient } from '@syncular/client';
import { openWasmDatabase } from '@syncular/client/wasm';

const client = new SyncClient({ database: await openWasmDatabase(), schema, /* transports */ });
```

`openPersistentWasmDatabase` refuses to run on the main thread, which enforces
the whole-core-in-a-worker architecture.

## Node and Bun backends

The same core runs outside the browser (a CLI, a plain Node service, an Electron
main process) with `openSqliteDatabase()` from `@syncular/client/sqlite` as the
database backend. [Quickstart](/quickstart/) runs this shape in a terminal, and
[Server-side sync clients](/guide-server-clients/) covers the complete service
lifecycle.
