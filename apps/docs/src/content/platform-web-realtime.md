# Browser: realtime & lifecycle

Keep the socket connected, credentials fresh, and the page informed while the
worker syncs. You finish with the realtime supervisor installed, a transport
gate you can close, progress and sync events wired to your UI, and a dev setup
that survives hot reloads.

::meta{for="Web developers running the handle in production" time="10 minutes" first="platform-web-install" spec="8"}

:::terms
- **Supervisor**: The policy layer that owns connect, reconnect, and catch-up for the realtime socket.
- **Transport gate**: A switch that closes all network work while local reads and writes continue.
- **Wake-up**: A server message that raises an immediate sync intent.
- **Round**: One request and its response: push, then pull.
:::

:::figure{title="Who owns what at runtime" note="Page, supervisor, worker" ticks}
<div class="d-row">
<div class="node"><span class="t">Page</span>Renders local rows; reacts to events and revisions</div>
<span class="d-arrow"></span>
<div class="node hot"><span class="t">Supervisor</span>Connect, retry with jitter, suspend, catch up</div>
<span class="d-arrow"></span>
<div class="node ok"><span class="t">Worker</span>Owns the socket, coalesces wake-ups into rounds</div>
</div>

::caption[With `autoSync`, the worker is the sync host. The supervisor adds reconnect policy and never opens a second socket.]
:::

:::::steps
::::step{title="Install the supervisor" time="2 min"}
Install it after you register your units. Render local rows
immediately instead of blocking startup on a network promise.

```ts title="src/sync.ts"
import {
  browserConnectivitySignal,
  documentLifecycleSignal,
  installRealtimeSupervisor,
} from '@syncular/client';

await handle.subscribe({ list_id: 'groceries' });
installRealtimeSupervisor(handle, {
  connectivity: browserConnectivitySignal(),
  lifecycle: documentLifecycleSignal(),
  sharedTransport: true,
});
```

The supervisor owns the initial connect, reconnect after a socket close,
bounded retry with jitter, suspension while the browser is offline,
cancellation on close, and an explicit catch-up before it publishes
`connected`. It runs one attempt at a time: after a suspension, the next
attempt waits until the interrupted one and its disconnect have settled, so two
sockets never overlap. A socket lost during the catch-up round schedules a
retry. The retry count and its delay survive offline, background, and
protected phases, so a flapping network resumes on the same backoff.
`browserConnectivitySignal()` observes online and offline;
`documentLifecycleSignal()` observes visibility and page lifecycle. Every tab
of a multi-tab handle shares the leader's socket, so `sharedTransport: true`
keeps that socket open while this tab is hidden; without it, a hidden tab
suspends the supervisor and disconnects realtime for every tab. Unknown
browser connectivity stays connectable. Only host evidence suspends the
supervisor: the connectivity signal, a closed
[transport gate](#transport-gate), the protection signal, and a hidden page
without `sharedTransport`. A sync round that failed because the server was
unreachable leaves it running. While nothing suspends the supervisor and no
socket is connected, it runs `syncUntilIdle()` over HTTP on each `online`
report, on each failed connect attempt of its retry schedule, and on each
return to the foreground. It runs one such round at a time; reports that arrive
during a round add one round after it. A commit written while
the network was down pushes when it returns, and a network that refuses
WebSockets (a proxy without upgrade support) still syncs on the retry schedule.

For an encrypted or locked app, also pass the host's protection signal. An
explicit protection signal keeps the supervisor suspended until it reports
`active`. A protected app passes a signal that publishes `preflight` before it
drains keys.

Tabs of a shared replica share one core and its security gate, so another
tab's `beginSecurityPreflight()` also gates this tab. When the supervisor's
first `diagnosticsSnapshot()` read, a connect, or a catch-up round meets that
gate with `client.security_preflight_required`, the supervisor stays in phase
`protected` and counts no retry. The other tab's `activateSecurity()` emits a
diagnostics report; the supervisor then reads again and connects without a
retry delay.

::checkpoint[`realtimeSupervisorSnapshot(handle).phase` reads `connected` after the socket opens.]
::::

::::step{title="Show the connection state" time="1 min"}
```ts title="src/status.ts"
import {
  realtimeSupervisorSnapshot,
  subscribeRealtimeSupervisor,
} from '@syncular/client';

const off = subscribeRealtimeSupervisor(handle, renderConnectionState);
const state = realtimeSupervisorSnapshot(handle);
// idle | connecting | connected | retrying | offline | background |
// protected | unsupported | stopped
```

The snapshot holds only the phase, the attempt count, the library-owned
retry delay, a latched `failureCode`, and `disconnectCauseCode`. Transport
errors, URLs, identities, and headers never reach it.

When `disconnectRealtime()` rejects, the supervisor counts the socket as
released and schedules a retry. `disconnectCauseCode` names the rejection's
Syncular code, or `unknown`, until the next `connected`; report it as a
support code. A socket the client kept open shows up as `connected` in the
client diagnostics, and the supervisor adopts it after a catch-up round.
Only `connected` means the socket carries the rounds; in every other phase
they go over HTTP. An `attempt` of 1 or more means the last socket attempt
failed, so a status line can say that sync runs without realtime.

::checkpoint[`renderConnectionState` fires on each change of the phase, the attempt count, or the retry delay; `realtimeSupervisorSnapshot(handle)` reads the current state.]
::::

::::step{title="Close and handle teardown failures" time="2 min"}
`handle.close()` stops the supervisor first. It resolves after the attempt in
flight, its disconnect, and any HTTP round the supervisor started have
settled, and only then closes the client, so a socket that opens late is
released before the close finishes. Repeated and concurrent `close()` calls
return the same promise.

A failure the supervisor cannot recover from latches phase `unsupported` with
a `failureCode`, stops further connect attempts, and makes `close()` reject
with a `RealtimeSupervisorError` carrying that code:

| `failureCode` | Cause |
|---|---|
| `realtime.diagnostics_unavailable` | The first `diagnosticsSnapshot()` read failed with a non-retryable error other than `client.security_preflight_required` |
| `realtime.cleanup_failed` | A timer cancel or signal unsubscribe threw |

A retryable failure, such as `client.leader_handover` when another tab closes,
counts one retry on the ordinary schedule and latches nothing.

```ts title="src/session.ts"
import { RealtimeSupervisorError } from '@syncular/client';

try {
  await handle.close();
} catch (error) {
  if (error instanceof RealtimeSupervisorError) {
    reportSyncFailure(error.code);
  }
  throw error;
}
```

The error never carries a transport message or the original error. When the
client close fails as well, the rejection keeps the supervisor's `code` and
adds `stopFailureCode` and `closeFailureCode`. A host that drives a
`RealtimeSupervisor` itself awaits `supervisor.stop()`, which settles and
rejects the same way.

::checkpoint[`await handle.close()` resolves, and `realtimeSupervisorSnapshot(handle).phase` reads `stopped`.]
::::

::::step{title="Authenticate and rotate" time="2 min"}
Pass `headers` to `startSyncWorker` in the worker entry. The worker asks it
before every sync, segment, and blob request, so a renewed token needs no call
on the handle:

```ts title="src/worker.ts"
startSyncWorker({
  headers: async (rejected) => ({ Authorization: `Bearer ${await auth.token(rejected)}` }),
});
```

The realtime socket cannot carry headers. It authenticates by cookie or ticket;
see [Authentication](/guide-auth/#browser-give-the-worker-a-header-source).

::checkpoint[The next `POST /sync` request carries the `Authorization` value the source answered.]
::::
:::::

## Realtime policy

Under the default `optional` policy, a round runs over `POST /sync` whenever
the socket is absent, so continuous convergence still needs a host event, a
deadline, or an explicit command to start that round. Set
`realtimePolicy: 'required'` when the socket is the designated sync path: a
round then fails with `sync.realtime_unavailable` (`RealtimeUnavailableError`)
instead of using `POST /sync`. [Realtime](/concepts-realtime/#required-realtime)
defines the states.

After connection, deltas arrive over the socket, and server wake-ups raise an
immediate sync intent. With `autoSync` the worker coalesces those intents; the
page reacts to revisioned changes and re-queries. On a direct `SyncClient`,
provide `onSyncNeeded` and call `sync()` when it fires.

The worker holds each queued `autoSync` drive for 50 ms, so the claims an
app makes in one burst, such as the `setWindow` calls that follow an access
read, ride in one pull.

The same hold applies inside a drive. After a round that applied rows, the
drive's next round only confirms idle; it starts 50 ms later, so the units an
app claims in reaction to those rows ride in it. This covers the `autoSync`
loop and the realtime supervisor's catch-up drive; a `handle.syncUntilIdle()`
the app calls holds no round. `activateSecurity()` on a replica without units, outbox commits,
retained rows or pending evictions queues no drive at all.

The worker loop and the supervisor skip drives on an empty replica. With no
unit, no outbox commit and no unit list left to clear on the server, the
supervisor's catch-up round before `connected` and every automatic drive end
without a request. A freshly signed-in tab therefore sends its first pull
together with its first units. `handle.syncUntilIdle()` called by the app
still sends a request.

The handle reports worker events through listener methods:
`onSyncNeeded`, `onConflict`, `onSynced`, `onUpgrading`, `onPresence`,
`onDiagnostics`, `onChange`, `onProgress`, and `onScopesChanged`. Each returns
an unsubscribe function and fires in every tab, leader and follower.
`handle.onScopesChanged(listener)` fires when the server announces that the
actor's grants changed ([Grown grants](/concepts-realtime/#grown-grants)). The
startup wake and a schema reset that began while the handle was being created
fire before any listener exists; `statusSnapshot()` carries both as
`syncNeeded` and `upgrading`.

`handle.onSynced(listener)` fires in every tab, leader and follower, at the
end of each drive to idle in the leader worker with `{ summary }` or
`{ error }`, and returns an unsubscribe function. Automatic drives and drives a
tab requests through `handle.syncUntilIdle()` both count, so one tab's drive
confirms the state in every tab; the requesting tab also receives the outcome
from its call. A follower receives the drives of the leader it is bound
to: the leader stamps every relayed event with its epoch, and the follower
drops an event of a previous leader. A drive that ended before the tab bound is
not replayed, and an idle leader runs no drive, so a tab that joins may hear
nothing for minutes. A follower that needs evidence when it joins calls
`handle.syncUntilIdle()` once: the leader runs the drive, the call resolves
with its summary or rejects with its error, and every tab's `onSynced` hears
it. That outcome is current; a
replayed one could predate a lost connection. A listener stays
registered when its tab promotes and then receives the drives of the tab's own
worker. The Tauri and React Native hosts do not expose `onSynced`.

`connectRealtime()` and `disconnectRealtime()` remain for
custom hosts. Both are idempotent and single-flight, so repeated or concurrent
connects cannot orphan another socket.

## Transport gate

The transport gate has four states: `closed`, `pull`, `open` and
`{ through: clientCommitId }`. Direct clients, worker handles and the Tauri
bridge accept `closed`, `pull` or `open` as `transportGate` at construction
(default `open`) and expose `setTransportGate(state)` and `transportGate()`.

- `open`: rounds push the outbox and pull.
- `pull`: rounds pull, realtime and presence work, and no round sends a
  commit or uploads a staged blob. A local write owes no push intent, so the
  automatic host does not schedule a round for it. Create the client in `pull`
  when it holds pending commits it may still replace.
- `{ through: clientCommitId }`: rounds pull as in `pull` and push the
  pending commits up to and including `clientCommitId`, in outbox order, with
  the staged blobs they reference. Commits queued after it stay held. Use it
  to release a prefix of the outbox you have verified, for example sealed
  edits whose signer evidence the app has checked. The state needs the opt-in
  outbox control: create the client with `outboxControl: defineOutboxControl()`
  from `@syncular/client/outbox-control` (a worker takes
  `startSyncWorker({ createOutboxControl })`); without it the call fails with
  `client.outbox_control_unconfigured`. Rust, Tauri and FFI hosts include it.
  Setting it
  for a commit that is not pending fails with `sync.outcome_not_found` and
  `details.clientCommitId`, and leaves the gate as it was.
- `closed`: new network work fails with `sync.offline`, and automatic retry
  scheduling is suspended.

A `through` gate falls back to `pull` by itself when `clientCommitId` is
acknowledged, when a request that carried a commit of the prefix gets no
response (the commit stays pending with its attempt recorded), and when a
commit at or before `clientCommitId` leaves the outbox other than by its
acknowledgement: a rejection, a `replacePendingCommit`, a local purge or a
drop. The fallback is a gate change like one the host makes. A replacement has
a new id and is not covered, so set a new `through` for what you have
verified again. A round already in flight finishes what it sent; the next round
pulls.

In every state, authorized SQLite reads and local writes stay available, and
commits queue durably in order. Moving to `open` emits one interactive wake;
moving from `closed` to `pull` emits one for the pull, and setting `through`
emits one for its push. An already-started
round finishes its atomic apply, and a gate change applies from the next round.
On `closed`, the client closes realtime after that round and starts no
follow-up round. The gate is independent of security preflight and starts in
its construction state on each new client instance; the client never stores it.
Make sure the header source answers a fresh credential before you open the gate.
A realtime supervisor whose connect the closed gate refused with `sync.offline`
reports phase `offline` and makes no further attempt until the client reports
the gate in `pull` or `open`.

## Sync progress

`onProgress(listener)` on a direct client or worker handle delivers the latest
snapshot immediately when one exists, then updates during download and import.
It returns an unsubscribe function; unsubscribing stops observation and leaves
sync running.

```ts title="src/progress.ts"
const unsubscribe = handle.onProgress((progress) => {
  console.log(progress.phase, progress.bytesReceived, progress.rowsProcessed);
});
```

`progressSnapshot()` returns the cached value synchronously. The fields:

| Field | Meaning |
|---|---|
| `attempt` | Identifies one sync round. Counters reset when the payload changes or a new attempt starts. |
| `phase` | `request`, `download`, or `import`. |
| `state` | `running`, `complete`, or `failed`. |
| `unitId`, `table`, `segmentId` | The current payload; `segmentId` is optional. A unit section's start sets `unitId` (absent for a section the client skips) and clears `table`, `segmentId`, the totals and both counters. Its end clears `unitId`, `table` and `segmentId` and keeps the counters of its last payload. |
| `bytesTotal`, `rowsTotal` | Absent when unknown. A `SEGMENT_REF` sets both when its download starts, so `bytesReceived / bytesTotal` is the payload's share during `download`; `rowsProcessed` stays 0 until `import`. |
| `rowsProcessed` | Work inside an import transaction, including rows a failure can roll back. |
| `downloadMs` | Set when a `SEGMENT_REF` payload moves to `import`: milliseconds from its segment request to its last body byte. Absent for an inline segment. |
| `importWriteMs`, `importCommitMs` | Milliseconds the payload's transactions spent before their commit, and committing and publishing, summed. Present from the payload's first committed transaction. |
| `importFile` | Browser OPFS replica only: `writeMs` and `writeCalls`, the milliseconds of `importWriteMs` spent in `FileSystemSyncAccessHandle` `read`, `write`, `flush` and `truncate` calls and the number of those calls, and `commitMs` and `commitCalls` for `importCommitMs`. A memory database reports zeros; Bun, Node and native clients omit it. When `writeMs` is close to `importWriteMs`, file writes bound the import; when it is small, row decoding and statements do. |
| `unitRowsTotal`, `unitRowsProcessed` | The bootstrap of the unit in `unitId` as a whole, across its segments and rounds. Present from the first snapshot of a bootstrap section whose server counted the unit's rows; absent otherwise. |
| `errorCode`, `retryDelayMs` | Set on `failed`. A scheduled background retry also sets `retryDelayMs`: 250 ms, doubling per consecutive failure up to 30,000 ms. |

`unitRowsTotal` is the number of rows the server counted when the unit's
bootstrap started, and `unitRowsProcessed` the rows the client has imported for
that bootstrap since, so `unitRowsProcessed / unitRowsTotal` is the unit's
share for an "x of y" display:

```ts title="src/unit-progress.ts"
handle.onProgress((progress) => {
  if (progress.unitRowsTotal !== undefined)
    console.log(progress.unitId, progress.unitRowsProcessed, 'of', progress.unitRowsTotal);
});
```

The server carries the count of rows already delivered in the bootstrap's resume
token, so a later round, or a round that resumes after a failure, continues the
count where the last completed section left it. Within one bootstrap
`unitRowsProcessed` only rises, and `unitRowsTotal` is never below it: writes
to the unit's scope during a bootstrap that spans several rounds can add rows to
its later pages, and the total then rises with the count. When the bootstrap
completes, `unitRowsTotal` equals `unitRowsProcessed`. A server older than this
release states no count, and the client then leaves both fields absent until
the bootstrap ends. Each unit section's start clears both, so the values of one
unit never show under another.

`complete` follows checkpoint persistence and optimistic read-model
reconciliation for that round. It does not mean every unit has
finished bootstrap. A failure retains the last counters. React views read the
same events with `useSyncProgress(client)` from `@syncular/react`; the Tauri and
React Native handles expose the same listener and snapshot methods.

## Offline replay

Keep calling `mutate` with the network gone: the outbox accumulates and local
reads stay live. On reconnect, the next sync drains the outbox with
[idempotent retry](/concepts-commits/). A round that fails because the server
is unreachable schedules no retry; the supervisor's next connect attempt, an
`online` report, or a return to the foreground starts the next drive. A host
without the supervisor calls
`syncUntilIdle()` from its own connectivity handler. Applied commits leave the outbox;
conflicts and rejections surface. The outbox is schema-agnostic and re-encodes
at send time, so a schema upgrade loses nothing. Whole-origin deletion or
eviction is outside that guarantee: use the
[persistence setup](/platform-web-specifics/#eviction-resistant-storage) and
warn while best-effort storage holds pending commits.

The [demo app](https://github.com/syncular/syncular/tree/main/apps/demo)
exercises this live: two panes with offline toggles, a pending-commit counter,
surfaced conflicts, and file attachments.

## Keep one owner during HMR

React remounts do not duplicate a `createSyncClientResource`, but Vite can
replace the module that created it while its old worker is alive. A same-schema
component or query edit on the same Syncular release reuses that owner. A
generated-schema change or a Syncular package upgrade closes it before a
replacement worker starts:

```ts title="src/main.ts"
import {
  createViteSyncClientResource,
  type RetainedSyncularResource,
} from '@syncular/react';
import { schema } from './syncular.generated';

// Capture this evaluation's number. A live ESM binding read later could
// assign it to a resource an older module evaluation created.
const capturedSchemaVersion = schema.version;
const retained = createViteSyncClientResource(
  import.meta.hot?.data,
  capturedSchemaVersion,
  createClient,
);
const clientResource = retained.resource;

void retained.handoff.then(
  () => {
    if (import.meta.hot && retained.ownerChanged) {
      import.meta.hot.invalidate('Syncular owner identity changed');
    }
  },
  () => {
    // clientResource publishes the same close failure through
    // SyncProvider.renderBoundary; no replacement owner was opened.
  },
);
```

The helper stores this record in `import.meta.hot.data.syncularClientResource`:

```ts
interface RetainedSyncularResource {
  readonly schemaVersion: number;
  readonly runtimeVersion: string;
  readonly resource: SyncClientResource;
}
```

The published `@syncular/react` package carries the runtime version; the
application does not maintain it. On ordinary HMR both captured identities
match and the resource is reused. On a schema bump or a package upgrade, the
returned resource stays pending while disposal finishes, and its factory cannot
build the replacement client or worker until the handoff completes. Then the
module requests invalidation so the page, worker, generated schema, and query
modules advance together. If disposal fails, the replacement worker never opens
and the resource reports the close failure through `SyncProvider.renderBoundary`
as a startup error.

This bootstrap contains no top-level `await`, so it builds with Vite's ordinary
browser targets. `schemaChanged` is a compatibility alias for `ownerChanged`;
use `ownerChanged`. `retainViteSyncClientResource` implements the same
contract for module graphs whose target supports top-level await.

Effect cleanup of the old React provider can run after the retained resource
closed its client. Window release during store teardown is best effort, and a
closed handle does not escape as an unhandled rejection, so you do not need to
force a provider unmount first.

Keeping a worker on a new schema is unsafe even when a hot query module appears
to work: the page adopts new SQL immediately while the running worker still owns
the old local schema, and boot-time schema recovery runs only in the
replacement worker. Without the handoff, two workers can briefly compete for one
OPFS pool and report retryable `client.storage_busy`, which is no reason to
wipe the database. The
[official React example](https://github.com/syncular/syncular/blob/main/apps/demo-react/src/frontend/main.tsx)
uses this record.

### Upgrade Syncular during development

The optimizer exclusion keeps Syncular's worker graph out of hashed
`node_modules/.vite/deps` chunks, and the retained owner includes the published
Syncular runtime version. Together they replace the worker safely when a
package upgrade leaves the application schema unchanged. With a dev server
running:

1. Stop the Vite server.
2. Install the new packages with the repository's frozen-lockfile workflow.
3. Restart Vite once with `--force` to rebuild its third-party dependency cache.
4. Reload every open app tab so no old page keeps an obsolete worker graph.

Keep OPFS and site data. The replica, device identity, unit and replica cursors,
and unsynced outbox belong to the application origin and survive the worker
replacement. If the browser still reports a retired dynamic module, Syncular
raises `client.worker_restart_required` without exposing the chunk URL; repeat
the server restart and full reload.
