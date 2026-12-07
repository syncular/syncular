# Authentication

Syncular ships no login, session, or token format. Your server owns identity:
one `authenticate(request)` callback turns each HTTP request into an `actorId`
and a `partition`, and every client attaches whatever credential that callback
expects. The protocol carries no credential fields
([SPEC §1.1](https://github.com/syncular/syncular/blob/main/docs/SPEC.md#11-endpoints)).
This page is for developers who connect an existing login to a Syncular server.
You finish with a bearer token verified on the server, sent and rotated by the
client, and a realtime socket that authenticates without a long-lived token on
its URL.

::meta{for="App developers on any SDK" time="20 minutes" first="guide-server" spec="1"}

:::terms
- **`authenticate`**: The server callback that returns `{ actorId, partition }` for a request, or `null` to reject it.
- **Actor**: The authenticated user or service. The server records it as the author of every commit it pushes.
- **Partition**: The tenant whose data a request touches.
- **Context**: An optional opaque string `authenticate` returns beside the actor, naming what this session was signed in for.
- **Header source**: The function a client's transport asks for the host headers of each sync, segment, and blob request.
- **Ticket**: A short-lived signed value on the realtime socket URL, minted from a normal bearer.
:::

:::figure{title="Two doors, one identity" note="HTTP carries headers; the socket cannot" ticks}
<div class="d-row">
<div class="d-stack">
<div class="node hot"><span class="t">HTTP: sync, segments, blobs</span>Authorization header from the client's header source</div>
<div class="node cool"><span class="t">Realtime socket</span>Same-origin cookie, or a ticket on the URL</div>
</div>
<span class="d-arrow"></span>
<div class="node"><span class="t">Your server</span><code>authenticate(request)</code> or your upgrade handler</div>
<span class="d-arrow"></span>
<div class="node ok"><span class="t">Identity</span><code>actorId</code> + <code>partition</code></div>
<span class="d-arrow"></span>
<div class="node"><span class="t">resolveScopes</span>Which rows this actor reads and writes</div>
</div>

::caption[`authenticate` answers who the caller is. `resolveScopes` answers which rows the caller may touch. A browser `WebSocket` cannot send headers, which is why the socket has its own path.]
:::

## What `authenticate` returns

`authenticate` receives the raw `Request` and returns `{ actorId, partition }`,
or `null` to reject it. `createSyncularHono` calls it on `/sync`,
`/operations`, `/segments/:id`, and every `/blobs` route. A `null` result
answers HTTP 401 with the error code `sync.auth_required`, which the client
treats as retryable.

- `actorId`: the authenticated user or service. `resolveScopes` receives it and
  returns the scope values that actor may read and write
  ([Scopes & authorization](/concepts-scopes/)).
- `partition`: the tenant whose data the request touches. A single-tenant app
  returns a constant ([Partitions & multi-tenancy](/server-partitions/)).

Signed segment and blob URLs skip `authenticate`: the URL is the grant, and the
client attaches no host headers to it (SPEC §5.4, §5.9.5).

## Sessions of different reach

One person can hold sessions that may see different rows: a kiosk signed in for
one facility, and their own phone signed in for every facility. `actorId` is
the same for both, and `clientId` is chosen by the client, so neither tells
`resolveScopes` which session is asking. Return a `context` from
`authenticate` for that:

```ts title="src/auth.ts"
return {
  actorId: payload.sub,
  partition: payload.org_id,
  // Present only on kiosk tokens.
  ...(payload.kiosk_facility !== undefined
    ? { context: `kiosk:${payload.kiosk_facility}` }
    : {}),
};
```

```ts title="src/server.ts"
resolveScopes: async ({ actorId, context }) => ({
  facility_id: context?.startsWith('kiosk:')
    ? [context.slice('kiosk:'.length)]
    : await db.facilityIdsForMember(actorId),
}),
```

The server passes the context unchanged to `resolveScopes` on every path:
sync rounds over HTTP and the socket, remote operations, segment and blob
downloads, and the realtime registrations of a socket. Row validators find it on
their ambient context and the commit validator on its input, so a push under a
read-only session can be refused (`input.context?.startsWith('kiosk:')`). A segment URL signed for
a pull under one context carries it in its token, and
`verifySegmentToken(key, token, { …, context })` refuses it under another. An
[auth lease](https://github.com/syncular/syncular/blob/main/docs/SPEC.md#73-auth-leases) records the context it was issued under and
authorizes no request under a different one; that request fails with
`sync.auth_lease_required`. Without a `context` every path behaves as before.

The context is at most 256 UTF-8 bytes. A longer one is a host bug: the server
rejects the request before calling `resolveScopes`, reports an error with the
code `sync.auth_context_too_large` to `onError`, and answers the client
`sync.internal_error`.

## Segment downloads

Every `GET /segments/:id` calls `resolveScopes` again, once per segment. On
that call the arguments carry `phase: 'segment-download'` and `requested`, the
download's `X-Syncular-Scopes` map with one value per variable. The resolver
may answer for those values only, which spares a resolver that walks an
authority graph the rest of the walk:

```ts
resolveScopes: async ({ actorId, phase, requested }) => {
  if (phase === 'segment-download' && requested?.facility_id !== undefined) {
    const [facility] = requested.facility_id;
    return {
      facility_id: (await db.isMember(actorId, facility)) ? [facility] : [],
    };
  }
  return { facility_id: await db.facilityIdsForMember(actorId) };
},
```

A limited answer gives each requested variable `'*'` exactly when the full
answer does, and otherwise the requested values the actor holds. An answer that
grants `'*'` for a requested variable must list every other variable in full,
because the wildcard fence adds those to the download's effective scopes
([SPEC §3.2](https://github.com/syncular/syncular/blob/main/docs/SPEC.md#32-requested-allowed-effective)).
Such an answer reaches the same 200, 403, or 404 as the full one. To remove the
per-download call altogether, issue signed URLs
([cost of a direct download](/server-storage-reference/#cost-of-a-direct-download)).

## Steps

:::::steps
::::step{title="Verify the credential on the server" time="5 min"}
This example verifies a JWT from an OIDC provider with
[`jose`](https://github.com/panva/jose). The token's `sub` becomes the actor and
a custom `org_id` claim names the partition:

```ts title="src/auth.ts"
import { createRemoteJWKSet, errors, jwtVerify } from 'jose';

const jwks = createRemoteJWKSet(
  new URL('https://auth.example.com/.well-known/jwks.json'),
);

export async function authenticate(
  request: Request,
): Promise<{ actorId: string; partition: string } | null> {
  const header = request.headers.get('Authorization');
  if (header === null || !header.startsWith('Bearer ')) return null;
  try {
    const { payload } = await jwtVerify(header.slice('Bearer '.length), jwks, {
      issuer: 'https://auth.example.com',
      audience: 'syncular',
    });
    if (typeof payload.sub !== 'string' || typeof payload.org_id !== 'string') {
      return null;
    }
    return { actorId: payload.sub, partition: payload.org_id };
  } catch (error) {
    // Expired, malformed, or badly signed tokens are a 401. Anything else
    // (a bug, a storage outage) propagates as a server error.
    if (error instanceof errors.JOSEError) return null;
    throw error;
  }
}
```

::checkpoint[A request without the header answers 401 with `sync.auth_required`; a request with a valid token reaches your handler.]
::::

::::step{title="Scope reads and writes by the actor" time="3 min"}
Pass `authenticate` to the adapter and derive scopes from the actor it returns:

```ts title="src/server.ts"
import { createSyncularHono } from '@syncular/server-hono';
import { authenticate } from './auth';

const config: SyncServerConfig = {
  schema,
  storage,
  segments,
  resolveScopes: async ({ actorId }) => ({
    list_id: await db.listIdsForMember(actorId), // your membership query
  }),
};

const app = createSyncularHono({ config, authenticate });
```

Keep membership checks in `resolveScopes`, because it also gates writes against
the stored row ([write-path authorization](/concepts-scopes/#write-path-authorization)).

On Cloudflare Workers the same function goes into
`createWorkersFetchHandler({ config: (env) => ({ config, authenticate }) })`
([Cloudflare Workers](/server-workers/)).

::checkpoint[Two users in different lists each receive only their own list's rows.]
::::

::::step{title="Browser: give the worker a header source" time="5 min"}
The worker asks a header source before every sync, segment, and blob request.
Pass it to `startSyncWorker` in your worker entry, so it runs inside the
worker and a hidden tab's throttled page never delays a renewal:

```ts title="src/worker.ts"
import { startSyncWorker } from '@syncular/client/worker';

startSyncWorker({
  headers: async (rejected) => ({
    Authorization: `Bearer ${rejected ? await auth.refreshAccessToken() : await auth.getAccessToken()}`,
  }),
});
```

The worker calls the source with no argument for an ordinary request. After a
401 it discards the response body and calls the source again with the refused
headers. The worker retries even if body cancellation fails. A second 401
surfaces the retryable `sync.auth_required`, and the next attempt asks again. Concurrent requests share one call. A source that
throws fails the request with `sync.auth_required` and `causeKind`
`header_source`.

The source runs in the worker, so it reads its token from worker-side storage
(IndexedDB, a `fetch` to your token endpoint with the session cookie) or asks a
page itself when a request needs it. With multi-tab on, the leader tab's worker
asks its own source; follower tabs pass no headers.

::checkpoint[An expired token shows two `/sync` requests in the network panel: a 401, then the resend with the renewed `Authorization` value.]
::::

::::step{title="Native and headless: give the client a header source" time="5 min"}
The Swift, Kotlin, Flutter, React Native, Tauri, and Rust clients take a header
source in their config. The transport asks it before every sync, segment, and
blob request and before every native WebSocket handshake, so realtime needs no
ticket. After a 401 it asks once more, passing the refused headers, and resends
that one request; a second 401 surfaces the retryable `sync.auth_required`, and
the next attempt asks again. Concurrent requests share one question. A source
that fails, or answers no headers, fails the request with `sync.auth_required`
and `causeKind` `header_source`. A client with a `baseUrl` and no source throws
`client.headers_required`. No host has a call that pushes headers into a running
client. A live socket keeps its handshake headers; a reconnect asks the source.
Every question also carries a context, `{ clientId, round, target }`, covered in
[Trace context per round](#trace-context-per-round).

:::tabs
```swift sdk=swift title="Auth.swift"
let config = SyncularConfig(
  baseUrl: baseUrl,
  wsUrl: wsUrl,
  headers: { rejected, _context in
    ["Authorization": "Bearer \(try await auth.token(refresh: rejected != nil))"]
  }
  // ...
)
```
```kotlin sdk=kotlin title="Auth.kt"
val config = SyncularConfig(
    baseUrl, wsUrl,
    headers = SyncularHeaderSource { rejected, _ ->
        mapOf("Authorization" to "Bearer ${auth.token(refresh = rejected != null)}")
    },
    // ...
)
```
```dart sdk=flutter title="lib/auth.dart"
// Top-level or static: it runs in an auth isolate the client spawns, so its
// token state lives there and it cannot read main-isolate state.
Future<Map<String, String>> authHeaders(
  Map<String, String>? rejected,
  SyncularHeaderContext context,
) async =>
    {'Authorization': 'Bearer ${await readToken(refresh: rejected != null)}'};

final config = SyncularConfig(headers: authHeaders /* ... */);
```
```ts sdk=react-native title="src/auth.ts"
const client = await createNativeSyncClient({
  // ...
  headers: async (rejected) => ({
    authorization: `Bearer ${await auth.token({ refresh: rejected !== undefined })}`,
  }),
});
```
```rust sdk=tauri title="src-tauri/src/lib.rs"
// In SyncularConfig, in the host app's Rust code:
header_source: Some(HeaderSource::new(|_context, rejected| {
    Ok(vec![("authorization".into(), format!("Bearer {}", token(rejected)))])
})),
```
```rust sdk=rust title="src/auth.rs"
transport.set_header_source(HeaderSource::new(|_context, rejected| {
    Ok(vec![("authorization".into(), format!("Bearer {}", token(rejected)))])
}));
```
:::

A headless TypeScript process passes `headers` as a record or as a function to
`httpSyncTransport`, `httpSegmentDownloader`, and `httpBlobTransport`. The
function takes the refused headers after a 401 and may return a promise. A
long-running process rotates its credential without rebuilding the client:

```ts title="src/service.ts"
import { httpSegmentDownloader, httpSyncTransport, SyncClient } from '@syncular/client';

let token = await issueServiceToken();
const http = { headers: () => ({ Authorization: `Bearer ${token}` }) };

const client = new SyncClient({
  database,
  schema,
  transport: httpSyncTransport('https://api.example.com/sync', http),
  segments: httpSegmentDownloader('https://api.example.com/segments', http),
});

// Elsewhere, on your token schedule:
token = await issueServiceToken();
```

The per-SDK calls are on [Swift](/platform-swift/), [Kotlin](/platform-kotlin/),
[Flutter](/platform-flutter/), [React Native](/platform-react-native/),
[Tauri](/platform-tauri/), and [Rust](/platform-rust/); the shared native
surface is on [Native client API](/native-client-api/). The rest of the headless
setup is on [Server-side sync clients](/guide-server-clients/).

::checkpoint[An expired token shows a 401 and then a resend that carries the answer of the header source; a reconnected socket sends the same answer in its handshake.]
::::
:::::

## Header refusal causes

A header source can report why it cannot supply credentials. The transport
fails the request with retryable `sync.auth_required` and sets
`details.causeKind` to `header_source`. When the source supplies a code, the
error carries it in `details.cause`. Failed round progress and
`diagnosticsSnapshot().lastRound` expose the code as `cause`.

- In TypeScript, including React Native, import `HeaderRefusal` from
  `@syncular/client` and throw `new HeaderRefusal('auth.context_closed')`.
- In Rust and Tauri, return
  `Err(HeaderRefusal::cause("auth.context_closed").expect("fixed cause code"))`.
  Use `Err(HeaderRefusal::unavailable())` for a causeless refusal.
- In Swift, throw `try SyncularHeaderRefusal(cause: "auth.context_closed")`.
- In Kotlin and Dart, throw `SyncularHeaderRefusal("auth.context_closed")`.

Use fixed lowercase codes that match `^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$`
and fit within 64 bytes. The constructor rejects invalid codes. A refusal
without a code leaves `cause` absent. The transport omits credential values
and exception messages from the refusal.

## Trace context per round

Each question to the header source names the replica (`clientId`), the round
(`round`, or `null` for a request outside a round), and the request
(`target`: `sync`, `segment`, `blob`, or `realtime`). Requests of one
`(clientId, round)` share a question; two replicas, or two rounds, never do.

The header source owns each round's trace parent. On the first question for a
`(clientId, round)` it creates that round's parent, or looks it up, and
returns its `sentry-trace` and `baggage` headers. Later questions of the same
round, the round's segment downloads and a WebSocket handshake that retries
included, return the same parent:

```ts title="src/worker.ts"
const parents = new Map<string, TraceParent>();

startSyncWorker({
  headers: async (rejected, context) => {
    const key = `${context?.clientId}:${context?.round}`;
    let parent = parents.get(key);
    if (parent === undefined) parents.set(key, (parent = startRoundTrace(context)));
    return {
      Authorization: `Bearer ${rejected ? await auth.refresh() : await auth.token()}`,
      'sentry-trace': parent.sentryTrace,
      baggage: parent.baggage,
    };
  },
});
```

The `round` number is the `attempt` that progress snapshots and
`diagnosticsSnapshot().lastRound.attempt` report for that round, so the app's
UI or webview correlates a round it shows with its trace by that number and asks
its host for the round's parent. It never sets headers from JavaScript, and
nothing waits on a JavaScript timer. Signed segment and blob URLs carry no
headers at all, so trace propagation ends at your own server.

## Realtime tickets

### Browser: authenticate the realtime socket

The browser `WebSocket` constructor cannot send headers, so the realtime socket
authenticates by cookie or by a value on its URL. The header source never
reaches it, and a live socket keeps the credentials from its handshake. Native sockets send
headers and skip this section.

:::figure{title="Ticket flow, once per connection attempt" note="The long-lived bearer never reaches a URL"}
<div class="d-row">
<div class="node"><span class="t">1 · Client</span>POST /realtime-ticket with the bearer</div>
<span class="d-arrow"></span>
<div class="node hot"><span class="t">2 · Mint</span>HMAC over actorId, partition, expiry; 60 s</div>
<span class="d-arrow"></span>
<div class="node"><span class="t">3 · Client</span>wss://…/realtime?ticket=…</div>
<span class="d-arrow"></span>
<div class="node ok"><span class="t">4 · Upgrade handler</span>Verify, then <code>hub.connect</code></div>
</div>

::caption[The realtime supervisor calls the connector on every reconnect, so each attempt mints a fresh ticket.]
:::

### Cookie sessions

The browser sends the session cookie with the upgrade request, and your upgrade
handler runs the same `authenticate`. A cookie-session app reads the cookie
inside that callback:

```ts title="src/auth.ts"
export async function authenticate(request: Request) {
  const sid = /(?:^|;\s*)sid=([^;]+)/.exec(request.headers.get('Cookie') ?? '')?.[1];
  if (sid === undefined) return null;
  const session = await sessions.lookup(sid); // your session store
  return session === null
    ? null
    : { actorId: session.userId, partition: session.orgId };
}
```

A browser attaches a cookie that lacks `SameSite=Lax` or `SameSite=Strict` to
a WebSocket upgrade that a page on another site opens, and that page then
reads your user's rows over the socket. A cookie session therefore needs two
settings:

- Set the session cookie with `SameSite=Lax` (or `Strict`), `Secure` and
  `HttpOnly`. Browsers then leave it off cross-site upgrades and POSTs.
- Check the upgrade's `Origin` header against your app's origins before
  `authenticate` runs. On Workers, pass `allowedOrigins` to the `realtime`
  option ([Cloudflare Workers](/server-workers/)). With `Bun.serve`, compare
  the header yourself, as below. Native clients send no `Origin`.

`POST /sync` and `POST /operations` need no extra check: they accept only
their SSP2 and operations content types, which a cross-site form or `no-cors`
fetch cannot send, and answer anything else with 415. The admin console's
action routes refuse a request whose `Sec-Fetch-Site` is not `same-origin` or
`none`, or whose `Origin` names another host.

The browser worker sends cookies only to endpoints on the page's own origin.
Serve the sync routes from that origin, or proxy them there, when you
authenticate with cookies. With `Bun.serve`, check the origin and authenticate
before upgrading, and carry the identity into `hub.connect`:

```ts title="src/server.ts"
const appOrigins = ['https://app.example.com'];

fetch: async (request, bunServer) => {
  const url = new URL(request.url);
  if (url.pathname === '/realtime') {
    const origin = request.headers.get('Origin');
    if (origin !== null && !appOrigins.includes(origin)) {
      return new Response(null, { status: 403 });
    }
    const auth = await authenticate(request);
    if (auth === null) return new Response(null, { status: 401 });
    const clientId = url.searchParams.get('clientId') ?? crypto.randomUUID();
    if (bunServer.upgrade(request, { data: { clientId, ...auth } })) return;
    return new Response('expected a websocket upgrade', { status: 400 });
  }
  return app.fetch(request);
},
websocket: {
  open(ws) {
    hub.connect({
      partition: ws.data.partition,
      actorId: ws.data.actorId,
      clientId: ws.data.clientId,
      send: (data) => {
        ws.send(data);
      },
      closeSocket: () => ws.close(1008, 'protocol violation'),
    });
    // … session wiring as in Server setup
  },
},
```

### Mint a ticket

A bearer-token app exchanges the token for a short-lived ticket on each
connection attempt, because proxy access logs retain URLs. The ticket format is
yours: Syncular hands you the upgrade request to authenticate. Add an
authenticated HTTP endpoint that exchanges the caller's normal bearer for a
signed, expiring ticket. An HMAC over `actorId`, `partition`, and an expiry
needs no storage:

```ts title="src/ticket.ts"
const encoder = new TextEncoder();
const key = await crypto.subtle.importKey(
  'raw',
  encoder.encode(process.env.TICKET_SECRET!),
  { name: 'HMAC', hash: 'SHA-256' },
  false,
  ['sign', 'verify'],
);

app.post('/realtime-ticket', async (c) => {
  const actor = await verify(c.req.raw); // your normal bearer auth
  if (actor === null) return c.body(null, 401);
  const payload = JSON.stringify({
    actorId: actor.id,
    partition: actor.tenant,
    expiresAtMs: Date.now() + 60_000,
  });
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(payload),
  );
  return c.json({
    ticket: `${btoa(payload)}.${btoa(String.fromCharCode(...new Uint8Array(signature)))}`,
  });
});
```

### Verify at the upgrade

The WebSocket upgrade is host-owned ([Server setup](/guide-server/)). Verify the
ticket there, reject expired or badly signed tickets before upgrading, and pass
the recovered identity to `hub.connect`:

```ts title="src/server.ts"
const url = new URL(request.url);
const identity = await verifyTicket(url.searchParams.get('ticket'));
if (identity === null) return new Response(null, { status: 401 });
// … upgrade, then:
hub.connect({
  partition: identity.partition,
  actorId: identity.actorId,
  // The socket resolves scopes under this context for its lifetime.
  ...(identity.context !== undefined ? { context: identity.context } : {}),
  clientId,
  send,
  closeSocket,
});
```

On Cloudflare Workers the same check goes in the `authenticate` function of the
`realtime` option ([Cloudflare Workers](/server-workers/)).

### Fetch a ticket per attempt

A 60-second ticket outlives one connection attempt and no more. The built-in
`webSocketRealtimeConnector` takes a fixed URL, so a rotating flow supplies a
custom connector that fetches a fresh ticket for each attempt. In the browser
worker, `startSyncWorker({ createRealtime })` installs that connector and passes
it the worker's header source, so the ticket request carries the same bearer the
sync rounds use:

```ts title="src/worker.ts"
import { ClientSyncError, webSocketRealtimeConnector } from '@syncular/client';
import { startSyncWorker } from '@syncular/client/worker';

startSyncWorker({
  headers: async () => ({ Authorization: `Bearer ${await auth.getAccessToken()}` }),
  createRealtime: (_config, clientId, headers) => async (handlers) => {
    const response = await fetch('https://api.example.com/realtime-ticket', {
      method: 'POST',
      headers: await headers(),
    });
    if (!response.ok) {
      throw new ClientSyncError(
        'sync.auth_required',
        'realtime ticket request failed',
        true,
      );
    }
    const { ticket } = (await response.json()) as { ticket: string };
    const url = new URL('wss://api.example.com/realtime');
    url.searchParams.set('clientId', clientId);
    url.searchParams.set('ticket', ticket);
    return webSocketRealtimeConnector(url.toString())(handlers);
  },
});
```

The [realtime supervisor](/platform-web-realtime/) calls the connector on every
reconnect. A failed ticket request fails the attempt, and the supervisor retries
it with backoff. A fixed ticket URL with `webSocketRealtimeConnector` suffices
for a ticket whose lifetime covers the process, such as a deploy-scoped service
credential.

A live socket authenticates only at handshake time. Rotating the ticket leaves
an established connection unchanged, so cutting off a revoked actor means
closing that actor's sockets on the server. The same rule holds for the
[operations watch socket](/guide-remote-operations/). What runs over the socket
after it connects is on [Realtime](/concepts-realtime/).

## Cross-origin and sign-out

A browser client on another origin sends `Authorization` and
`X-Syncular-Scopes`, which triggers a CORS preflight. Allow both headers in
front of the Syncular routes:

```ts title="src/server.ts"
import { Hono } from 'hono';
import { cors } from 'hono/cors';

const api = new Hono();
api.use(
  '*',
  cors({
    origin: 'https://app.example.com',
    allowHeaders: ['Authorization', 'Content-Type', 'X-Syncular-Scopes'],
  }),
);
api.route('/', createSyncularHono({ config, authenticate }));
```

The local database outlives a sign-out and still holds the previous user's rows
and outbox. Name the persistent database per user
(`database: { mode: 'persistent', name: 'my-app-' + userId }`) and close the
handle on sign-out, so the next user opens a separate replica. A
server-directed revocation removes rows through
[Authorized local purge](/concepts-local-data-purge/).
