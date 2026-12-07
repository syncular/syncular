# Syncular Protocol Specification (SSP2)

This document is normative: implementations conform to this spec and the golden vectors in
`spec/vectors/`; divergence is an implementation bug. A change to wire
format or semantics requires a version bump per §9 and updated vectors in
the same commit.

Audience: implementers (human and agent) building a client or server.
Everything needed to interoperate is in this document plus the golden
vectors.

The key words MUST, MUST NOT, SHOULD, SHOULD NOT, and MAY are to be
interpreted as described in RFC 2119.

---

## Conventions and primitive encodings

All multi-byte integers are **little-endian**. There are no varints
anywhere in this protocol; every integer field is fixed-width (fixed
offsets keep independent readers trivial and the cost is absorbed by
transport compression, §1.3).

| Primitive | Encoding |
|---|---|
| `u8` | 1 byte unsigned |
| `u16` | 2 bytes unsigned LE |
| `u32` | 4 bytes unsigned LE |
| `i32` | 4 bytes signed two's-complement LE |
| `i64` | 8 bytes signed two's-complement LE. Values MUST be within ±(2^53−1); a reader MUST reject values outside that range (JS safe-integer contract) |
| `f64` | 8 bytes IEEE-754 binary64 LE |
| `bool` | `u8`, `0x00` = false, `0x01` = true; any other byte is a decode error |
| `str` | `u32` byte length + UTF-8 bytes. One string encoding only. Bytes that are not well-formed UTF-8 are a decode error |
| `bytes` | `u32` byte length + raw bytes |
| `opt(T)` | presence `u8` (`0x00` absent, `0x01` present; other values are a decode error) followed by `T` iff present. Used **only** where a field is semantically nullable — structural optionality is expressed by frame presence (§1.2), never by option bytes |
| `list(T)` | `u32` count + count × `T` |
| `map` | `u32` count + count × (`str` key, value). Keys MUST be unique; encoders MUST emit keys in ascending code-unit order (canonical encoding). "Code unit" means **UTF-16 code units** — the order JavaScript string comparison yields; it diverges from UTF-8 byte order exactly when keys mix U+E000–U+FFFF characters with supplementary-plane characters, so implementations in byte-oriented languages MUST compare by UTF-16 code units, not encoded bytes. A decoder MUST reject duplicate or out-of-order keys — non-canonical key order is a decode error, not a tolerated variant |
| `json` | `str` containing a JSON document. A JSON document is any RFC 8259 JSON value — top-level scalars (`true`, `7`, `"x"`, `null`) included, not just objects and arrays. Used only for host-opaque values (`details`, resume tokens). A decoder MUST validate that the string is a valid JSON document under the JSON validity rule below (a value that is not is a decode error) but MUST NOT act on or re-serialize the parsed value. Host-opaque means exactly that: a decoder MUST preserve the raw string byte-for-byte and a re-encoder MUST emit it unchanged — round-trip fidelity, never re-canonicalization |

**JSON validity rule.** The rule is defined on the raw text. A JSON document
is valid when the text parses per RFC 8259 and meets three limits, each
applying to every token in the text, including a value that a later
duplicate key shadows (`{"a":1e999,"a":1}` is invalid):

- container nesting is at most 64 levels: every array or object adds one
  level, so `[]` has depth 1 and a top-level scalar has depth 0;
- every number token, rounded to nearest binary64, is finite: `1e999` and
  `-1e999` are invalid, `1e-999` is valid and reads as 0,
  `1.7976931348623157e308` is valid and `1.7976931348623159e308` is not;
- no string token, object keys included, contains U+0000 or an unpaired
  surrogate, written literally or as a `\u` escape (the escape `\ud800`
  without a following low-surrogate escape).

A decoder cannot satisfy the rule on the parsed value alone, because
ECMAScript `JSON.parse` drops a shadowed value and `serde_json` parses it
first. Each reference core runs its parser and one lexical pass over the
text for what the parser does not see.

Duplicate object keys and insignificant whitespace are valid; the parsed
value of a duplicated key is the last one. Every reference codec decodes
the envelope `json` fields (`bootstrapState`, `ERROR.details`,
`PUSH_RESULT_DETAILS.details`), push-payload `json` columns (§2.4),
`blob_ref` values (§5.9.1), decrypted `json` and `blob_ref` plaintext
(§5.11) and realtime control messages (§8) against this rule. The rule
exists because the reference cores disagree outside it: ECMAScript
`JSON.parse` accepts `1e999` as `Infinity`, lone surrogates and any depth,
while `serde_json` rejects the first two and any depth beyond 127, and a
PostgreSQL store rejects U+0000 that SQLite stores. Full-row `json`
columns (`COMMIT` payloads, segments, conflict `serverRow`) are outside the rule (§2.4).

**Canonical encoding.** For every value there is exactly one valid byte
sequence (map key ordering, minimal presence bytes, no padding). Golden
vectors verify byte-for-byte round-trips; an encoder that produces
different bytes for the same value is non-conformant. For `json`-typed
values the one-byte-sequence rule applies to the container (`str`
framing); the JSON text itself is an opaque payload preserved verbatim
(see the `json` row above).

**Enums and presence invariants.** Every `u8` enum field in this
document (`msgKind`, `op`, `status`, `mediaType`, …) admits only the
values listed in its field table; any other byte is a decode error (the
`bool` rule above, generalized). Where a field table ties an `opt()`
field's presence to another field's value (e.g. `row` present iff
`op` = upsert), a violation is likewise a decode error. Wire version 4
has exactly four such ties, all enforced by the envelope codec: push
operation `payload` present iff `op` = upsert (§6.1); change
`row` present iff `op` = upsert (§4.5);
`PUSH_RESULT.commitSeq` present iff `status` is `applied` or `cached`
(§6.3); `urlExpiresAtMs` present iff `url` is (§5.4).

Hashes are SHA-256 rendered as 64 lowercase hex characters unless stated
otherwise. Timestamps are Unix epoch **milliseconds** as `i64`.

---

## 0. Design decisions

The load-bearing protocol design decisions, recorded with their
rationale; the referenced sections carry the normative detail.

- [x] **Single self-describing envelope; no optional-section variance.**
      SSP2 has one 8-byte header and a flat frame sequence (§1.2); a
      section is present iff its frame is present, and every frame is
      length-prefixed. Option bytes survive only for semantically nullable
      *fields*: there is nothing optional about the structure itself.

- [x] **One bootstrap concept: the segment.** SSP2 has exactly one
      snapshot delivery concept — the **segment** (§5): content-addressed,
      scope-bound, with a `mediaType` of `rows` or `sqlite`. One
      descriptor, one download endpoint, one auth story, one cache key —
      never parallel snapshot systems.

- [x] **Compression lives in the transport.** Envelope and segment
      bytes travel raw; HTTP responses
      use `Content-Encoding` (zstd preferred, gzip required fallback), and
      segment downloads likewise (§1.3). Clients use native decompression
      (`DecompressionStream` / fetch built-ins); no decompression code
      ships in the client bundle. Segment **content addresses are computed
      over uncompressed bytes**, so at-rest compression is a private
      server/storage concern and never visible on the wire.

- [x] **Streaming-friendly framing.**
      The frame grammar (§1.2) is strictly sequential: unit sections
      (`SUB_START`, segment frames, `SUB_END`), then one live section
      (`LIVE_START`, `COMMIT` frames, `LIVE_END`), each frame length-prefixed, rows
      segments internally split into self-delimiting blocks (§5.2). A
      server MUST be able to encode a response without buffering it whole;
      a client MUST be able to apply commit and segment frames as they
      arrive. §1.4 specifies the exact state a streaming reader needs.

- [x] **Schema-known encoding is mandatory.** All server→client row data (commit change payloads
      and rows segments) is encoded by codecs **generated from the schema
      IR** (§2.4). Runtime column inference does not exist in SSP2.
      Segments still carry a
      compact column descriptor table — not for inference, but as a
      checksum the receiver validates against its generated schema, and so
      independent tooling can decode segments.
      Client→server push payloads use a **sparse variant of the same
      generated row codec** (§2.4, §6.1): the wire is binary in both
      directions, one encoding per table per schema version, no
      JSON/binary asymmetry to specify or conformance-test twice. The
      sparse form carries a presence bitmap so a push writes only the
      columns it names; every other surface (COMMIT payloads, segments,
      images, conflict `serverRow`) keeps the full-row codec. RESOLVED
      (Benjamin, 2026-07-02): binary both ways — the draft's JSON-push
      alternative was rejected. The
      server still treats decoded payloads as hostile input and
      authorizes/validates per §3.4; the codec only enforces shape
      (types, null bitmap), never trust. Consequence for outboxes: a
      push is encoded for the request's `schemaVersion`, so clients
      SHOULD persist outbox entries in a schema-agnostic local form and
      encode at send time with their current codec — a pending commit
      written under schema N replays after an upgrade to N+1 by
      re-encoding, not by the server accepting retired encodings.

- [x] **Signed-URL segment delivery.** Segment descriptors MAY carry a short-lived signed URL; authorization
      happens at URL issuance (inside the pull, where effective scopes were
      just resolved). §5.4 specifies the descriptor fields, the native
      HMAC token claims (`v`, `seg`, `sd`, `aud`, `exp`), and the
      delegated-presign (S3/R2) equivalence rule. The direct download
      endpoint remains as fallback and re-authorizes on every request
      (§5.5) — a MUST, never an optimization.

- [x] **SQLite-image segments are the premier bootstrap format.**
      `mediaType = sqlite` (§5.3) is
      the default bootstrap path servers SHOULD produce and clients SHOULD
      prefer (importing a database image beats inserting rows by an order
      of magnitude at 100k rows; see `bench/RESULTS.md`). Rows segments
      (`mediaType = rows`, §5.2) remain the mandatory-to-implement
      fallback; inline rows segments cover small tables without a second
      round-trip.

- [x] **Pruning horizon is normative.** The server maintains a
      per-partition `horizonSeq`
      (§4.6). A pull whose replica cursor or unit cursor is behind the
      horizon, or a unit cursor behind the table horizon of a re-keyed table
      the unit covers, gets `status = reset` on the live section or the unit
      section with reason code `sync.cursor_expired` (category `reset-required`,
      action `rebootstrap`), and the reset units MUST re-bootstrap.
      Retention floors (≥1000 newest commits, 14-day active window,
      30-day age force) are normative minimum-behavior.

- [x] **Error envelope: one shape, a closed catalog.** The shape is
      `code`, `category`, `retryable`, `recommendedAction`, `message`,
      `details?`. The wire catalog (§10) is deliberately small:
      client-local codes (`worker.*`, `storage.*`, `runtime.*`,
      `sync.offline`, `sync.transport_failed`) are out of protocol scope;
      `console.*` and `proxy.*` are *reserved*, not specified (§10.3).

- [x] **Realtime: one delta kind + one wake-up kind.** Binary deltas
      are ordinary SSP2 response messages pushed over the socket (no
      separate delta format); the only other data-plane server message is
      the JSON `sync` wake-up with exactly three reason codes (§8.3):
      `delta-too-large`, `catchup-required`, `reset-required`. The
      `scopes` notice (§8.7) carries no data and asks for no pull.

- [x] **WebSocket-native sync loop.** The realtime channel is a full transport
      binding for sync rounds: request/response SSP2 messages travel over
      the socket as tagged binary byte streams (§8.7), driven by the same
      handler as `POST /sync` — one handler, two framings, zero semantic
      divergence. Reference clients run every sync round on the socket
      once it is connected; no polling mode exists. `POST /sync` remains
      for push-only producers, debugging, and server-to-server
      integration. Segments stay on HTTP (the CDN bulk path).

- [x] **Canonical JSON debug rendering** (§11).
      Non-contractual for the wire; contractual for golden vectors —
      so tooling that rots fails CI instead of rotting silently.

- [x] **Explicit forward-compat rule.** Unknown frame types MUST be skipped via their length prefix (§1.2,
      §9). Record layouts inside a frame are fixed per wire version —
      fields are never appended to existing frames; new data means a new
      frame type.

Two capabilities are deliberately **absent from the core wire**, each
with a frame slot reserved:

- [x] **Commit-chain integrity metadata** (`partitionId` /
      `previousChainRoot` / `commitChainRoot`, `verifiedRoot` request
      field). It exists to serve verification features that are
      post-gate non-goals; frame type `0x17` is reserved for its return.

      > RESOLVED (Benjamin, 2026-07-02): approved — kept out of the SSP2
      > core wire. Frame `0x17` stays reserved; when verified history
      > returns at the parity ladder, the request-side `verifiedRoot`
      > companion will also need a new frame slot.

- [x] **CRDT state-vector hints** (`crdtStateVectors`) — the
      delta-request state-vector optimization stays out. CRDT **columns**
      themselves landed as the §5.10 rung (tag 8, server-merged), but they
      need no wire hint: a merged crdt column rides the ordinary upsert
      change (§5.10.3), so frame `0x18` stays reserved for a future
      state-vector hint, not for CRDT columns.

Two smaller shape decisions:

- [x] **No `dedupeRows` request flag.** Its absence removes a whole
      response-shape variant. A dedupe path that regroups only the latest
      change per row into synthetic commit objects would let clients
      observe partial commits — violating the commit-atomicity spine (§6.4).

      > RESOLVED (Benjamin, 2026-07-02): approved.

- [x] **Commit `createdAt` is epoch-ms `i64`.**
      Cheap, fixed-width, no timezone ambiguity. The JSON rendering
      (§11) shows it as a number.

- [x] **One shape per scope map.** A unit requests exactly one value per
      variable (`map` of `str` → `str`, §4.3), and a change carries one
      stored value per variable (§4.5). Allowed and effective scopes are
      `list(str)` everywhere (§3.2, §4.4); a single effective value is a
      one-element list.

- [x] **Wire version 3: sparse push payloads, column versions, tombstones,
      declared references.** RESOLVED (Benjamin, 2026-09-16,
      RFC-WRITE-SEMANTICS): a push payload names the columns it writes
      (§2.4 sparse rows); the server tracks a `column_version` per column
      and detects conflicts per present column (§2.2, §6.2); every applied
      delete leaves a tombstone that beats a concurrent unversioned upsert
      inside the pruning horizon (§6.2); and migrations may declare
      `REFERENCES` with server-enforced `RESTRICT` / `CASCADE` / `SET NULL`
      (§6.11). One rule set, always on — no opt-in mode. Wire versions 1
      and 2 are dropped in the same release: serving two
      conflict-detection semantics side by side was rejected (§9).

- [x] **Wire version 4: units, one replica cursor, registration by
      reference, an idempotency watermark.** RESOLVED (Benjamin,
      2026-11-10, RFC-REPLICA-SUBSCRIPTIONS and RFC-IDEMPOTENCY-RETENTION):
      a subscription is a unit, one value per scope variable over every
      table that declares the variables (§4.1); a replica holds one cursor
      for its live units, and a pull answers them with one ordered stream of
      commits (§4.5); a steady-state pull names its registration list by
      digest (§4.1); and a per-outbox acknowledged watermark bounds the
      idempotency results a server keeps (§6.3.2). One stream in commit
      order is what makes apply safe without row-version checks, so a large
      backlog of one unit delays newer changes of every unit until it
      drains. The server reads version 4 only (§9).

---

## 1. Transport bindings and envelope

### 1.1 Endpoints

A server mounts these routes under a host-chosen prefix `<mount>`:

| Route | Method | Purpose |
|---|---|---|
| `<mount>/sync` | POST | Combined push+pull (§4, §6). Request and response bodies are SSP2 envelopes |
| `<mount>/segments/{segmentId}` | GET | Bootstrap segment download, direct-serve fallback (§5.5) |
| `<mount>/blobs/{blobId}` | PUT | Blob upload with server-side content-address verification (§5.9.3) |
| `<mount>/blobs/{blobId}/upload-grant` | POST | Presigned-upload grant: mint a direct-to-storage PUT URL (§5.9.3) |
| `<mount>/blobs/{blobId}` | GET | Blob download with row-derived re-authorization (§5.9.5) |
| `<mount>/realtime` | GET (WebSocket upgrade) | Realtime channel (§8) |
| `<mount>/operations` | POST | Registered authoritative query or command ([REMOTE.md](./REMOTE.md)) |
| `<mount>/operations/realtime` | GET (WebSocket upgrade) | Live registered-query watches ([REMOTE.md](./REMOTE.md)) |

Content type for SSP2 bodies is `application/vnd.syncular.sync.v2`. A
server MUST reject a `<mount>/sync` request with any other content type
with HTTP 415.

**Two bindings, one handler.** `<mount>/sync` and the realtime channel
are two framings of the same request/response semantics: the socket
carries sync rounds as tagged binary byte streams (§8.7) with identical
message grammar and validation — nothing in §§4–7 distinguishes the
bindings. Reference clients sync exclusively over the socket once it is
connected; `POST /sync` remains fully conformant and is the binding for
push-only producers, curl debugging, and server-to-server integration.
Segment downloads are HTTP-only (§5.5) — the CDN bulk path, not a
fallback.

**Authentication is host-provided and out of protocol scope.** The host's
`authenticate(request)` runs on every HTTP request and WebSocket upgrade;
its result supplies `actorId` and the partition. The protocol carries no
credential fields. (Auth-lease replay is a reserved extension, §7.3.)

**The transport asks, the host answers.** A client transport reads the
host's credentials from a **header source** the host provides, at the moment
it needs them. It asks before every host-authenticated HTTP request (sync,
remote operation, direct segment download, blob upload, download and upload
grant) and before every WebSocket handshake of a transport that sends headers
on the upgrade. A signed URL (§5.4, §5.9.3, §5.9.5) is the whole grant and
never asks and carries no host headers. The source answers with the full
header set for that request; the client never caches it across requests. No
host pushes headers into a running client: there is no header-replacement call
on any host.

- **Context.** Every question carries `{ clientId, round, target }`:
  the replica's `clientId`; `round`, the sequence number of the round the
  request serves, which is the `attempt` that progress snapshots and the
  `lastRound` diagnostics report for that round (§7.6), or `null` for a
  request outside a round (an application blob transfer, a realtime connect,
  a remote operation); and `target`, one of `sync`, `segment`, `blob` and
  `realtime` (a remote operation counts as `sync`). A host uses it to attach
  per-round headers such as trace context.
- **Single flight.** Concurrent requests of one `(clientId, round)` that need
  headers share one in-flight question; the shared question carries the
  context of the request that started it. Different rounds and different
  replicas never share one. A question after a refusal (below) is a flight
  of its own, so a renewal never joins an ordinary question that started
  before the refusal.
- **One retry on 401.** An HTTP 401, or a WebSocket upgrade refused with 401
  (§8.1 authenticates at the upgrade), makes the transport ask once more with
  the same context, passing the refused headers, and repeat that one
  request with the answer. The retry count is one and not configurable. A
  second refusal surfaces `sync.auth_required` (retryable, §10.2). The
  round that fails with it retries on the normal schedule (§7.7), and every
  attempt asks the source again, so no host resends unchanged headers in a
  loop.
- **A failed answer.** A source that fails, or answers no headers, fails the
  request before it sends headers, with the retryable `sync.auth_required`
  and `details.causeKind` set to `header_source`. A header refusal can
  include one fixed cause code of at most 64 bytes matching
  `^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$`. The host API validates the code
  when it constructs the refusal. Every reader of a flight receives its
  refusal. The client includes `details.cause` when the refusal carries a
  code. A causeless refusal has only `details.causeKind`. The message is
  static. The client excludes header values and source error text from error
  messages and details.

Each host provides the source where its credentials live:

- **Browser and direct TypeScript.** The `headers` option of the HTTP
  transports (`httpSyncTransport`, `httpSegmentDownloader`,
  `httpBlobTransport`, `httpRemoteOperationTransport`) is a fixed header set
  or a function `(rejected?) => headers | Promise<headers>`. Transports built
  on one function share its flights. Throw `HeaderRefusal` to refuse with
  an optional cause code. Other thrown errors produce causeless refusals.
  A fixed set is never asked again, so a 401 surfaces `sync.auth_required`
  at once. Browser WebSockets carry no
  headers; their realtime authenticates through `realtimeUrl` (cookie or
  ticket).
- **Worker-hosted clients.** The source runs inside the worker: the app's
  worker entry passes it as `startSyncWorker({ headers })`, and every
  transport the worker builds asks it. The page passes no headers, so a
  hidden tab's throttled page never delays a renewal. A source that needs
  state from a page asks that page itself, only when a request needs it.
- **Tauri.** The host app's Rust code provides the source in the plugin
  configuration (`SyncularConfig`); the native transport calls it on the
  request thread. Its `HeaderSource` returns the header set or a
  `HeaderRefusal`. No JavaScript runs on this path.
- **FFI hosts** (Swift, Kotlin, Flutter, React Native). The questions go
  through a header channel of their own, apart from the `poll_event` stream.
  `syncular_client_poll_headers(handle, timeout_ms)` returns the next
  question, `{"requestId":n,"rejected":headers|null,"clientId":…,"round":n|null,"target":…}`, and
  `syncular_client_provide_headers(handle, request_id, headers_json)` answers
  it with a header object, `null` when the host has none, or
  `{"refused":{"cause":"<code>"}}` for a refusal with a cause. An invalid
  cause code makes the answer fail with `sync.invalid_request`. Neither entry
  point takes the client lock, so the host answers while a command waits on
  the transport. The wait is bounded by a fixed 30-second limit that is not
  configurable. Past it the request fails with the retryable
  `sync.auth_required` and `causeKind` `header_source`; an answer that
  arrives later, or names an unknown `requestId`, is ignored, and the next
  request asks again. Closing the client ends every wait and every
  `poll_headers`. Swift, Kotlin and React Native poll the channel on a pump
  thread of their own; Flutter polls it in an auth isolate that runs the
  app's source, because a Dart command blocks the isolate that issued it for
  the whole call.

The result MAY also carry an **authentication context**: an opaque host
string of at most 256 UTF-8 bytes (for example `kiosk:facility-a`) that
names what this session was authenticated for. One actor can hold several
sessions of different reach, and `clientId` is client-chosen, so it cannot
carry that binding. The server never interprets the context. It passes it
unchanged to every `resolveScopes` call made for the request (§3.2 step 3,
§5.5, §5.9.5, §8.1) and to the row and commit validators of its pushes, over
HTTP and the socket (§6.7), binds signed grants (§5.4) and leases (§7.3.1) to it, and
keys any resolved-scope state it holds per actor by actor and context. A
context longer than 256 bytes is a host bug: the server refuses the request
before any resolver runs, reports an error coded
`sync.auth_context_too_large` to the host, and answers the client
`sync.internal_error` (§10.2). An absent context is
a context of its own: it matches only grants and leases issued without one.

**Errors at HTTP level** (auth failure, malformed envelope, rate limits —
anything detected before a 200 status is committed) are returned as JSON
(`application/json`) with the error shape of §10.1 and an appropriate HTTP
status. Errors detected *after* streaming has begun are delivered in-band
via the `ERROR` frame (§1.2). Error responses
are JSON and human-readable; only success responses are binary.

A client transport that receives an authenticated JSON error response MUST
preserve the body's `code`, `category`, `retryable`, `recommendedAction`,
`message`, and `details` when they parse, and it MUST keep the HTTP status as
transport cause metadata. A non-JSON body keeps the transport's own
classification.

The TypeScript encoder shares frame finalization and error construction, and
scope-map decoders share canonical-key validation. These size reductions retain
identical bytes, absent optional fields, validation order and error messages.

### 1.2 The SSP2 envelope

Every SSP2 message is:

```
offset  size  field
0       4     magic          0x53 0x53 0x50 0x32  ("SSP2")
4       2     wireVersion    u16; this document specifies version 4
6       1     msgKind        u8  — 0x01 request, 0x02 response
7       1     flags          u8  — MUST be 0x00; non-zero is a decode error
8       …     frames         sequence of frames, terminated by END
```

The version field is a `u16`, not a varint: a fixed 8-byte header lets any
tool classify a body by reading 8 bytes. A reader
MUST reject an unknown `wireVersion` or `msgKind` before reading frames.

Each **frame** is:

```
frameType   u8
frameLength u32   — byte length of payload (may be 0)
payload     frameLength bytes
```

Rules:

1. The frame sequence MUST end with an `END` frame (`frameType 0x00`,
   `frameLength 0`). A body that ends without `END` is **truncated** and
   MUST be rejected; the abort rule of §1.4 rule 5 applies. An `END`
   frame with a non-zero `frameLength` is a decode error, and bytes
   after the `END` frame are a decode error (canonical encoding: one
   byte sequence per message, mirroring the SSG2 end-marker rule of
   §5.2).
2. A reader MUST skip an unknown `frameType` by consuming `frameLength`
   bytes. This is the forward-compat rule (§9). Unknown frame types may
   appear at any position **strictly between** the header frame and
   `END` — and only there: a message whose *first* frame is unknown is a
   decode error (the header frame is always first, §1.5/§1.6), and no
   frame of any type — unknown included — may follow `ERROR` (§1.6); the
   ordering constraints of rule 4 apply to known frame types only.
   "Unknown" means a `frameType` with no layout in this wire version for
   *either* message kind: a frame type registered for the other message
   kind (e.g. `SUB_START` in a request) is not unknown — it is a decode
   error. Registry entries that are *reserved* without a message kind
   (`0x17`, `0x18`, `0x1A`, `0x20`–`0x2F`) have no layout in wire version 4 and
   are therefore unknown — skippable, not errors — until a future
   version assigns them one. Preservation is the **only** source of
   unknown frames on the encode side: an encoder MUST NOT emit an
   unknown frame under a `frameType` that is registered in its wire
   version — a codec MUST refuse to encode one (an encoder error, not a
   decode error). Skipping means "do not interpret", never
   "drop": a decoder
   whose output is re-encoded (golden-vector round-trips, proxies,
   tooling) MUST preserve skipped frames byte-for-byte in their original
   positions, so re-encoding reproduces the input exactly. Their debug
   rendering is defined in §11.1 rule 9.
3. A frame's payload MUST be exactly `frameLength` bytes when decoded per
   its record layout; trailing bytes inside a known frame are a decode
   error (frames are versioned by `wireVersion`, never extended in place).
4. Frame ordering constraints are per message kind (§1.5, §1.6); a frame
   out of legal order is a decode error.

Frame type registry (wire version 4):

| Type | Name | Message | §
|---|---|---|---|
| `0x00` | `END` | both | 1.2 |
| `0x01` | `REQ_HEADER` | request | 1.5 |
| `0x02` | `PUSH_COMMIT` | request | 6.1 |
| `0x03` | `PULL_HEADER` | request | 4.2 |
| `0x04` | `UNIT` | request | 4.3 |
| `0x05` | `ROUND_FAILURE` | request | 1.5 |
| `0x06` | `PROGRESS` | request | 4.3 |
| `0x07` | `RESTRICT` | request | 4.3 |
| `0x08` | `ADOPT_EPOCH` | request | 2.1 |
| `0x09` | `FENCE_COMMIT` | request | 6.12 |
| `0x10` | `RESP_HEADER` | response | 1.6 |
| `0x11` | `PUSH_RESULT` | response | 6.3 |
| `0x12` | `SUB_START` | response | 4.4 |
| `0x13` | `COMMIT` | response | 4.5 |
| `0x14` | `SEGMENT_REF` | response | 5.4 |
| `0x15` | `SEGMENT_INLINE` | response | 5.2 |
| `0x16` | `SUB_END` | response | 4.4 |
| `0x17` | *reserved* (commit-chain integrity) | — | §0 |
| `0x18` | *reserved* (CRDT state vectors) | — | §0 |
| `0x19` | `LEASE` | response | 7.3.2 |
| `0x1A` | *reserved* (request-side lease assertion) | — | §7.3.2 |
| `0x1B` | `PUSH_RESULT_DETAILS` | response | 6.3.1 |
| `0x1C` | `LIVE_START` | response | 4.4 |
| `0x1D` | `LIVE_END` | response | 4.4 |
| `0x1E` | `UNIT_EXTENT` | response | 4.4 |
| `0x1F` | `ERROR` | response | 1.6 |
| `0x20`–`0x2F` | *reserved* (realtime extensions, presence) | — | §8.6 |
| `0x30` | `KEEPALIVE` | response | 1.6 |
| `0x31` | `COMMIT_FENCED` | response | 6.12 |

### 1.3 Transport compression

- Envelope and segment bytes are **never compressed at the protocol
  layer**. There is no compression field anywhere in SSP2.
- Servers MUST support `gzip` and SHOULD support `zstd` for
  `Content-Encoding` on `<mount>/sync` responses and segment downloads,
  honoring the request's `Accept-Encoding`. Clients SHOULD send
  `Accept-Encoding: zstd, gzip`.
- Clients MAY compress request bodies with `Content-Encoding: gzip`;
  servers MUST accept it (push batches after long offline periods are the
  one large client body).
- A `POST /sync` response that carries `KEEPALIVE` frames (§1.6) is sent
  without `Content-Encoding`: its status and first bytes go out before the
  server knows the rest, and a streaming compressor holds small writes back
  until it fills a block.
- Segment content addresses (`segmentId`, §5.1) are computed over
  **uncompressed** bytes. How a server stores segments at rest
  (compressed or not) is a private concern and MUST NOT be observable on
  the wire.

### 1.4 Streaming contract

Servers MUST be able to produce a response incrementally (no full-response
buffering — response-sized server memory is the anti-goal). Clients SHOULD apply frames as they arrive. The complete state
a streaming reader needs:

1. **Header state**: wire version and msgKind (8 bytes).
2. **Frame cursor**: the current frame type + remaining payload byte
   count. Because every frame is length-prefixed, the reader never needs
   lookahead beyond the 5-byte frame header.
3. **Section context**: the currently open unit section (`SUB_START` id
   and status) or live section (`LIVE_START` status), if any. Frames
   `SEGMENT_REF`, `SEGMENT_INLINE` and `SUB_END` are only legal inside an
   open unit section, and `COMMIT` and `LIVE_END` only inside the open
   live section; sections never nest or interleave.
4. **Apply transaction**: one local write transaction per `COMMIT` frame,
   and one per rows-segment *block* (§5.2) or SQLite-image chunk (§5.3).
   Durable client state is persisted only when the
   section trailer is processed: a unit's cursor, resume token and echo at
   its `SUB_END`, the replica cursor, joins and echo digest at `LIVE_END`.
   A client MUST finish each frame or block transaction before starting the
   next. A client MAY run consecutive frame and block transactions of one
   response as savepoints of one **coalesced apply transaction** holding at
   most 1,024 applied rows or one SQLite-image chunk; a frame, block or
   chunk that would take it past the bound starts after the earlier ones
   commit, and an image chunk commits before the next one starts. Each frame
   or block keeps its own savepoint and publishes its own revision (§7.5).
   The client publishes the change batches of a coalesced apply transaction
   only after its `COMMIT`, and sends a realtime ack (§8.2) only for cursors already
   committed. When that `COMMIT` fails, the client rolls back every frame
   and block it held, restores its in-memory state to the transaction's
   start, publishes none of its change batches, applies no further frame of
   the response, and fails the round with a storage error; the next pull
   re-delivers the window as under rule 5.
   Both reference clients coalesce. The TypeScript client coalesces only
   the frames of unit sections (`SUB_START` to `SUB_END`, rows blocks
   included); every other frame runs in its own transaction, and it awaits
   segment downloads, decryption, SQLite images and `COMMIT` frames after
   the open coalesced transaction commits (§7.8).
5. **Abort rule**: on a decode error, an in-band `ERROR` frame, or a
   truncated stream, the reader MUST abort the currently open section:
   roll back the *current in-progress* local transaction (the open
   `COMMIT` frame or rows-segment block, rule 4; inside a coalesced apply
   transaction, that frame's or block's savepoint, while the frames and
   blocks completed before it commit) and MUST NOT persist that section's
   trailer values (`SUB_END.nextCursor` and `bootstrapState`, or
   `LIVE_END.throughSeq` and `echoDigest`). Frames already committed under
   rule 4 stay committed — they are repaired by re-pull idempotency: the
   cursors and resume token were not advanced, so the next pull re-delivers
   the same window, and re-applying commits and segment blocks is safe
   (upserts and deletes are idempotent, §5.6). Units whose `SUB_END` was
   already processed keep their applied data and cursors.

This is why `nextCursor`, the bootstrap resume token and `throughSeq` live
in trailers (`SUB_END`, `LIVE_END`), not in `SUB_START` or `LIVE_START`: the
server may not know them until it has streamed the frames, and the client
must not persist them earlier anyway.

### 1.5 Request message grammar

```
REQ_HEADER                      exactly once, first
ROUND_FAILURE                   0 or 1, immediately after REQ_HEADER
ADOPT_EPOCH                     0 or 1, immediately after REQ_HEADER or ROUND_FAILURE (§2.1)
PUSH_COMMIT × N                 N ≥ 0, in outbox order
PULL_HEADER                     0 or 1
UNIT × M                        M ≥ 0, only if PULL_HEADER present (§4.1)
PROGRESS × K                    K ≥ 0, only if PULL_HEADER present, after
                                every UNIT frame (§4.3)
  RESTRICT                      0 or 1, immediately after its PROGRESS (§4.3)
END
```

A request with neither `PUSH_COMMIT` nor `PULL_HEADER` frames is invalid
(`sync.invalid_request`). This is a frame-grammar rule, not request
validation: the production above is read together with it, and the
envelope codec rejects a no-content request as a **decode error** under
§1.7.

**`REQ_HEADER` payload:**

| Field | Type | Since | Semantics |
|---|---|---|---|
| `clientId` | `str` | 3 | Stable per-device identifier, non-empty. A server MUST reject a `clientId` already bound to a different actor in the same partition or beginning with the reserved `["remote-command",` server-command prefix (`sync.invalid_client_id`) |
| `schemaVersion` | `i32` | 3 | The client's generated schema version, ≥ 1. Gates codec selection and segment reuse |
| `logEpoch` | `opt(str)` | 3 | The partition log identity last accepted by this durable client replica (§2.1). An absent value requests epoch acquisition and MUST accompany zero `PUSH_COMMIT` frames; with `ADOPT_EPOCH` it requests adoption (§2.1) |
| `outboxId` | `opt(str)` | 4 | The identity of the sender's outbox sequence (§6.3.2, §7.1). Present on every request of a client replica; absent for a sender without an outbox (§6.10, §12.3). When present, non-empty and at most 64 bytes; any other value is a decode error |

**`ROUND_FAILURE` payload:**

| Field | Type | Semantics |
|---|---|---|
| `code` | `str` | The code of the client's last round that failed where the server could not see it (below). Non-empty, at most 64 bytes, lowercase dotted segments matching `[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+`; any other value is a decode error |

`ROUND_FAILURE` lets a server learn about a round that failed on the client
side. A round can fail after the server completed it: the client gave up on
a response that arrived too slowly, lost the connection, or could not decode
the stream. The server recorded that round as completed (§4.5), so without a
report a stalled client looks healthy. A client that ends a round without a
complete, decodable response (a transport failure or a timeout; not an
in-band `ERROR` and not a request-level rejection, which the server already
recorded) MUST keep the round's `code` and send it in `ROUND_FAILURE` on
every following request until a round receives a complete response. A
segment fetch (§5.4, §5.5) that fails while the round's own response was
complete counts as such a failure: the client keeps the fetch's code, because
the server saw only the segment-bearing response. A newer failure replaces the
kept code. A request that carries `ROUND_FAILURE`
and neither `PUSH_COMMIT` nor `PULL_HEADER` is still invalid. A
`ROUND_FAILURE` frame that appears more than once, or after a `PUSH_COMMIT`,
`PULL_HEADER`, `UNIT` or `PROGRESS` frame, is a decode error.

`REQ_HEADER` reads its fields in table order. Versions below 4 are rejected
as unknown (§1.2, §9).

### 1.6 Response message grammar

```
RESP_HEADER                     exactly once, first
LEASE                           0 or 1 (§7.3.2), immediately after RESP_HEADER
KEEPALIVE × j                   j ≥ 0, after RESP_HEADER and its LEASE, before
                                every other frame (below)
(PUSH_RESULT [PUSH_RESULT_DETAILS]) × N
                                one result per PUSH_COMMIT, in request order;
                                optional details immediately follow their result
per unit section, in registration order (§4.4):
  SUB_START
  UNIT_EXTENT                   0 or 1, immediately after an active
                                bootstrap SUB_START (§4.4)
  (SEGMENT_REF | SEGMENT_INLINE) × m    bootstrap data (§5)
  SUB_END
LIVE_START                      0 or 1, after every unit section (§4.4)
  COMMIT × k                    the live section (§4.5)
LIVE_END                        exactly once iff LIVE_START
ERROR                           0 or 1, may appear anywhere after RESP_HEADER;
                                if present, the next frame MUST be END
END
```

A response to a request that carried `PULL_HEADER` MUST carry exactly one
live section unless it ends after `RESP_HEADER` (a schema-floor or
`resetRequired` response) or with `ERROR`, and its unit sections MUST follow registration order, so a
client prioritizes bootstrap by ordering its registration list (§4.7
phases). A `COMMIT` frame inside a unit section, a segment frame or
`SUB_START` inside or after the live section, and a second `LIVE_START`
are **decode errors** under §1.7, like any other frame-grammar violation.
The presence of the live section and the section order, by contrast,
depend on the request and stay producer conformance rules.

**`RESP_HEADER` payload:**

| Field | Type | Since | Semantics |
|---|---|---|---|
| `requiredSchemaVersion` | `opt(i32)` | 3 | If present, the client's `schemaVersion` is no longer served; the client MUST stop syncing and surface an upgrade requirement (`sync.client_schema_unsupported` semantics). The stop state is the trigger for the schema-bump flow once the app updates (§7.4.2) |
| `latestSchemaVersion` | `opt(i32)` | 3 | Informational: newest schema version the server knows. MUST NOT block syncing |
| `logEpoch` | `str` | 3 | The current partition log identity (§2.1), non-empty |
| `resetRequired` | `bool` | 3 | True when the request omitted `logEpoch` without `ADOPT_EPOCH` or sent a different value. The response MUST then end after `RESP_HEADER`, and the client MUST run the log reset before its next round |

`logEpoch` and `resetRequired` are present in every response. A
schema-floor response carries both schema-version fields next to them;
schema upgrade takes precedence in the client surface.

**Schema-floor response.** When the request's `schemaVersion` is not
served — below the floor *or* newer than anything the server knows —
the entire response is `RESP_HEADER` with **both**
`requiredSchemaVersion` and `latestSchemaVersion` present, followed by
`END`. Nothing else is processed: no push commit is attempted and no
section is answered (§2.4 forbids degraded encodings, and an
unserved version cannot codec row payloads in either direction).

**`ERROR` frame payload** (in-band, mid-stream failure):

| Field | Type |
|---|---|
| `code` | `str` (a §10 code) |
| `message` | `str` |
| `category` | `str` |
| `retryable` | `bool` |
| `recommendedAction` | `str` |
| `details` | `opt(json)` |

On receiving `ERROR`, the client applies §1.4 rule 5, then treats the
whole request as having failed with that error (units whose `SUB_END` was
already processed keep their applied data and cursors). A server MUST NOT
emit further frames after `ERROR` except the terminating `END`. The
"next frame MUST be END" rule admits no frame of **any** type between
`ERROR` and `END` — unknown frame types included; a decoder MUST reject
a message that carries one (the skip rule of §1.2 rule 2 does not apply
past `ERROR`).

**`KEEPALIVE` frame** (empty payload). A server that has written the header
frames of a response (`RESP_HEADER` and its `LEASE`) and is still building
the rest MAY write `KEEPALIVE` frames, so that a client's silence bounds
(§1.8, §8.5) measure the link and leave out server work. Every `KEEPALIVE`
follows the header frames and precedes every other frame of the response. A
`KEEPALIVE` after a `PUSH_RESULT`, `PUSH_RESULT_DETAILS`, section frame or
`ERROR`, or one with a non-empty payload, is a decode error.
A client applies nothing for it. Its bytes restart the silence bounds of §1.8
and §8.5 and the round bound of §7.8, so a round whose server keeps building
is never cut for silence. A client that predates
the frame skips it as unknown (§1.2 rule 2). The position after the header
frames is the one where every wire version 4 decoder accepts an unknown frame;
the reference decoders reject an unknown frame between
`RESP_HEADER` and `LEASE`, or between `SUB_START` and `UNIT_EXTENT`, as an
adjacency violation.

The reference server builds a whole response before it writes a push result
or section, because the serve-gate verification (RFC 0007) and the storage freshness check
(§7) run after the response's last data read. When the response is not built
after 10 s, the server writes the header frames and one `KEEPALIVE`, then one
`KEEPALIVE` every further 10 s,
then the rest of the response once it is built. A response built within the
interval carries no `KEEPALIVE` and keeps its bytes. A failure after the header
frames went out (a serve-gate refusal, `sync.storage_stale_read`, a failed
segment put) is written as `ERROR` and `END` instead of the HTTP JSON error of
§1.1. On `POST /sync` such a response streams without `Content-Encoding`
(§1.3). The socket binding sends each `KEEPALIVE` in its own `0x01` message
(§8.7).

The build has a fixed deadline of 300 s, 2.5 times the slowest cold build
measured in production (119.7 s, below). A response still building at the
deadline gets no further `KEEPALIVE`: the server writes `ERROR` with the
retryable `sync.segment_build_timeout` (§10.2) and `END` (as HTTP 503 before
the header frames went out), records it as the client's round failure (§4.5),
and abandons the build as it does after a failed put. Segment puts still in
flight finish unobserved; a put that completes stores its content-addressed
bytes before its record, and the client's retry reuses them. A build that
finishes after the deadline reads nothing further and writes no client record.

DECISION (2026-11-19): a building server writes `KEEPALIVE` frames, and it
keeps building the whole response before its first section. Writing each
section as its segment puts resolve would let a section escape before the
serve-gate verification, and a failed put would end a partly written response.
The frame serves both bindings with one mechanism; a socket channel tag or a
text event has no HTTP form. Diego's production Worker finished cold private
pulls in 119.7 s, 67.9 s and 65.5 s (67 segment puts, 71.6 s in R2), and its
native client gave up after 30,009 ms of socket silence and at its 60,006 ms
drive bound while the server completed the work.

### 1.7 Decode errors vs request validation

Two validation layers exist, and the boundary is normative so that
independent codecs agree byte-for-byte on which messages are
*undecodable* (the golden vectors' `invalid/` cases pin this layer):

- **Decode errors** — detectable from one message alone, with no host,
  schema, or cross-frame state. Exactly these, and nothing more:
  envelope and framing violations (§1.2); frame-grammar violations
  (§1.5, §1.6 — including the prose constraints stated alongside the
  productions: the no-content-request rule of §1.5 and the
  COMMIT/segment no-mixing rule of §1.6); primitive-encoding
  violations, enum bytes, and `opt()` presence invariants (Conventions
  — the four ties enumerated there); and the following single-frame
  field-table constraints — `clientId` non-empty,
  `schemaVersion ≥ 1` and a present `outboxId` non-empty and at most 64
  bytes (§1.5), `clientCommitId` non-empty, `clientSeq ≥ 0` and
  `operations ≥ 1` (§6.1, the last as `sync.empty_commit`), change
  `tableIndex` in range (§4.5), `accept` bits 4–7 zero, `cursor ≥ -1`, a
  32-byte `registrationDigest` and a 0- or 32-byte `echoDigest` (§4.2),
  `PROGRESS.cursor ≥ -1` and a unit id of 32 lowercase hex characters in
  `PROGRESS` and `SUB_START` (§4.3, §4.4), fenced records in strictly
  ascending table order, a 0- or 32-byte `LIVE_END.echoDigest` and
  non-negative `UNIT_EXTENT` counts (§4.4),
  the `url`/`urlExpiresAtMs` presence tie (§5.4), and the structural
  validity of a `SEGMENT_INLINE` payload as a rows segment (§5.7 —
  structural only; the column-table schema check stays with the
  receiver, §5.2). A conformant decoder MUST
  reject all of these with the named error (`sync.invalid_request`
  unless a code is named above) and MUST NOT reject anything else at
  decode time.
- **Request validation** — everything requiring cross-frame, host, or
  schema state, performed by the server *after* a successful decode:
  the unit and `PROGRESS` rules of §4.1 and a registration digest that
  differs from a traveling list (`sync.invalid_subscription`), the
  `clientSeq` rules of §6.1 (`sync.invalid_request`), unknown tables
  in push operations (`sync.unknown_table`), `clientId` actor binding
  (`sync.invalid_client_id`), operation caps
  (`sync.too_many_operations`), server limits (`sync.limit_exceeded`),
  and row-payload decode against the
  generated row codec (§6.1 — still reported as `sync.invalid_request`,
  but by the server: the envelope codec carries payloads as opaque
  `bytes` and cannot know the schema). These MUST NOT be decode errors
  of the envelope codec.

Request validation has **two failure surfaces**, split by request half:

- **Request-level** — fails the whole request (HTTP-level JSON per
  §1.1, or an in-band `ERROR` frame if streaming already began): the
  §4.1 unit, digest and `PROGRESS` rules, undeclared scope keys
  (requested *or* resolved, §3.2), the `clientSeq` rules (§6.1),
  `clientId` actor binding (§1.5), the operation cap (§6.1), and the
  server limits below.
- **Commit-level** — rejects only the enclosing `PUSH_COMMIT`: its
  `PUSH_RESULT` is `rejected` with one `error` result record (§6.3)
  and the batch continues (§6.4). This is the surface for a push
  **operation** naming an unknown table (`sync.unknown_table`) and for
  a `payload` that fails row-codec decode (`sync.invalid_request`).

**Server limits.** A server enforces configured caps on the decoded bytes
of a request (an HTTP body after content decoding, §1.3, and a socket
round's assembled request, §8.7) and on `UNIT` frames per request
(`maxSubscriptionsPerRequest`). A
request past a cap fails request-level with `sync.limit_exceeded`;
`details.limit` names the cap and `details.max` holds its value. The
server reads a compressed body only up to the cap, so a small gzip body
never inflates past it. A socket round assembled past the byte cap has no
acceptable end, so the server drops the connection (§8.7). The reference
server's defaults are 16 MiB and 500 units. Both caps are host configuration:
the TS server reads `limits`, and the Rust local authority (§12) takes the
unit cap through `set_max_subscriptions_per_request`.

Response-side semantic expectations that are not `opt()` ties (e.g.
`reasonCode` emptiness for `active`, `fenced` emptiness when not
`active`, `results` cardinality in §6.3) are producer conformance
rules, not decode errors. The `accept` bitmask illustrates the line: a
set bit 4–7 is a decode error (explicitly flagged in the §4.2 field
table); the "client MUST set at least bits 0 and 1" requirement is a
client conformance rule, not a decode error — the server rejects the
joint absence of bits 0 and 1 as request validation
(`sync.invalid_request`, §4.2).

### 1.8 Native host transport policy

The native host transports (the Rust core's `native-transport` feature,
consumed by the FFI, Tauri, and future Rust hosts) bound their network
work through host policy. The bounds are host policy, and their
observable behavior is contractual:

- **Per-request silence bound.** One HTTP request is bounded by silence,
  not by total time. DNS resolution, connection, the request head, and
  the wait for the response head each have the bound from the start of
  their phase. Once bytes flow, no socket read or write may wait longer
  than the bound, and every byte moved restarts it, so a response that
  keeps arriving on a slow link completes however long it takes. The
  `KEEPALIVE` frames of a building server (§1.6) are such bytes. A bound
  that elapses surfaces `transport.timeout`. The default is unbounded.
  This bound is HTTP-only; it does not become the WebSocket policy.
- **Whole-round deadline.** One sync round may be bounded: the uploads,
  every continuation, the main request, every segment fetch, and a
  realtime round's socket send and reassembly wait share one monotonic
  deadline. The round anchors the deadline on its first network call and
  never refreshes it on a continuation. The default is unbounded. The
  deadline covers network work; it does not interrupt local SQLite or CPU
  time. Local work before that first call does not consume the budget;
  after the anchor the deadline is absolute, so local work between
  continuations runs against the remaining budget. A bound that elapses
  surfaces `transport.timeout` with `causeKind` `round_deadline`, on the
  HTTP path and the socket path alike. This is the only bound
  on total transfer time: a host that sets it fails a transfer that a slow
  link would have finished, so a host serving slow links leaves it unset or
  sets it to the longest transfer it will wait for.
- **Socket round silence.** A realtime round fails when its request makes
  no progress for 30 seconds (a `0x01` chunk of at most 64 KiB flushed to
  the socket) or its response makes none (a `0x01` chunk received). Each
  chunk restarts the bound, a `KEEPALIVE` frame (§1.6) included, so a
  reference server that writes one every 10 s while it builds never trips
  it. The bound is fixed and not configurable. The
  failure surfaces `sync.transport_failed`, or `transport.timeout` with
  `causeKind` `round_deadline` when the whole-round deadline expired first.
- **Redirect refusal.** The `deny` default refuses every 3xx. Under the
  `follow` policy the transport follows a redirect only for a request that
  carries no host headers, no base-URL userinfo, and no signed
  capability URL; a credential-bearing request is still refused, because
  the host headers or URL userinfo would replay to the redirect
  target. The WebSocket handshake never follows a redirect, whatever the
  policy (§8.8); a 3xx upgrade response surfaces `transport.redirect`. A
  refused HTTP redirect surfaces the same code.
- **Request byte limit.** An HTTP request body larger than the
  configured limit is refused before any network I/O, with
  `transport.request_too_large`.
- **Decoded response byte limit.** An HTTP response body whose decoded
  length exceeds the configured limit is refused with
  `transport.response_too_large`. The count applies after decompression,
  and the transport stops reading at the limit, so a compressed response
  cannot grow the buffer past it.

The byte limits apply to HTTP requests and responses. They do not cap
realtime socket buffers; the socket round silence bound and the
whole-round deadline bound a realtime round's send and wait, and §8.8
fixes the bound on undrained inbound realtime traffic.

The defaults are unbounded deadlines and unbounded body sizes, matching
the reference HTTP binding; a host chooses its own application policy.
The JSON config keys are `requestTimeoutMs`, `roundDeadlineMs`,
`maxRequestBytes`, `maxResponseBytes`, `realtimeHeartbeatMs` (§8.5), and
`redirects` (`"deny"` or `"follow"`). A programmatic policy carries the same fields, and a
non-positive or unrepresentable bound is rejected before it reaches the
transport. A numeric bound is a `u64` integer token in the config JSON; a
float-formatted value is refused, so a host binding serializes a
configured bound losslessly.

The native transport reports `transport.timeout`, `transport.redirect`,
`transport.request_too_large`, and `transport.response_too_large`.
These `transport.*` codes are host transport codes, outside the §10 wire
catalog. Every transport failure message is static and every detail is
allowlisted (`causeKind`, `httpStatus`, `limit`, `size`); a raw URL,
header, or payload never reaches the message or the details. Browser
transports (`fetch`, `WebSocket`) define their own timeout and redirect
behavior and are not required to emulate this policy.

On a non-2xx HTTP response the native transport reads the authenticated
JSON error body and returns its catalog `code`, `category`, `retryable`,
`recommendedAction`, `message`, and `details`. `causeKind: status` and
`httpStatus` stay in the details. A non-JSON body falls back to
`transport.failed` with those two fields. The browser transports apply the
same rule to their JSON error bodies.

`causeKind` is a closed vocabulary and the classification surface for
hosts; a transport failure message is never one. The native transport
raises `transport.failed` with `connect` (DNS resolution failed, or the
connection was refused, reset, or aborted), `tls`, `io`, `request`,
`protocol`, `body`, `status` (with `httpStatus`), `inbound_overflow` (with
`limit`, §8.8), or `unknown`;
`transport.timeout` with `timeout` or `round_deadline`; and
`transport.redirect` with `redirect`. The browser `fetch` transports raise
retryable `sync.transport_failed` with `network` (the fetch rejected; a
browser reports a missing connection, DNS, TLS, and CORS failure alike),
`timeout`, `aborted`, `body` (the body failed after the headers arrived),
`status` (with `httpStatus`, when the server sent no JSON error code), or
`unknown`. Every transport raises `sync.auth_required` with
`header_source` when the header source failed, gave no headers, or (FFI)
did not answer within its bound. Failed round progress and diagnostics
preserve `causeKind` and the optional validated `cause` for header
refusals. Realtime handshake failures preserve the same error details.
A host detects a missing connection from `code` and
`causeKind`: `network` or `timeout` from a browser transport, and
`connect`, `tls`, or `transport.timeout` from the native transport.

A round that fails with `transport.failed`, `transport.timeout`,
`transport.unavailable`, or `sync.transport_failed` is retryable: the client
schedules one Background intent with the backoff of §7.7. The one exception is
a failure whose `causeKind` is `connect` (native: DNS resolution failed, or the
connection was refused, reset, or aborted) or `network` (browser fetch: the
fetch rejected). A refused or unreachable endpoint does not become reachable
by repeating the request, so the client schedules no intent and does not grow
the backoff; the host re-arms the drive on its own connectivity signal. The
client keeps sync-needed raised after such a failure, so the re-armed drive has
work. A failed round is not connectivity evidence for a host loop: the
TypeScript realtime supervisor takes its `offline` state from the host's
connectivity signal alone. A network can refuse the socket while the host
stays online (a proxy without WebSockets), so the supervisor re-arms the drive
on three events while no socket is connected, with or without realtime: each
`online` report from the connectivity signal, each failed connect attempt of
its realtime backoff schedule, and each return to the foreground. Each event
drives `syncUntilIdle` once over HTTP while nothing suspends the supervisor.
Driven rounds are single-flight: the events that arrive during a round add one
round after it. A connected socket carries the rounds, so these events drive
none while it is connected. Only phase `connected` means a socket carries the
rounds; in every other phase the rounds go over HTTP, and `attempt` 1 or more
means the last socket attempt failed.
`transport.redirect`, `transport.request_too_large`, and
`transport.response_too_large` describe a configuration the client cannot
repair by repeating the request, so they schedule no intent. A silence timeout of a segment fetch is retryable like any
other timeout; the retry asks for the same page, and a page that keeps
arriving completes under the silence bound.

---

## 2. Data model and identity

### 2.1 Commits and the log

- All server-side writes flow through **commits**. A commit is the atomic
  unit: it either applies entirely or not at all (§6.4).
- Every applied commit is assigned a **`commitSeq`**: a strictly
  increasing `i64` ≥ 1, monotonic **per partition**. One `commitSeq` per
  commit; all changes in the commit share it.
- A **partition** is a host concept (e.g., a tenant): the host's
  `authenticate()` maps a request to exactly one partition. Partitions
  never appear on the wire; commit logs, cursors, idempotency keys,
  horizons, and segments are all partition-local.
- Each commit records `createdAtMs` (server clock, epoch ms) and
  `actorId` (the authenticated actor that pushed it).

Each partition also carries a non-empty, opaque **`logEpoch`**. The
`logEpoch` identifies the continuity of the commit log and its idempotency
records. It is independent of `commitSeq`, schema version, and database
instance identity. The server creates the first `logEpoch` when
authentication first names the partition and stores it in the partition
registry. Authentication also refreshes the registry's last-seen timestamp,
including requests that do not create a commit or client cursor. A storage
MUST NOT write the registry row when the stored timestamp is less than
`PARTITION_TOUCH_INTERVAL_MS` (60,000 ms) behind the request's clock: it reads
the row and returns it unchanged, so a request that only reads takes no write
lock. A missing row is always created.

A client persists the accepted `logEpoch` in the same durable
database as its cursors and outbox. It sends that value in every later
`REQ_HEADER`. The server compares it before scope resolution, lease issuance,
push application, pull reads, or client-record updates:

1. A matching value allows the request to proceed.
2. An absent value is epoch acquisition. The request MUST carry no
   `PUSH_COMMIT`; the server returns `RESP_HEADER.resetRequired = true` and
   the current `logEpoch`, then `END`.
3. An absent value with an `ADOPT_EPOCH` frame is epoch adoption. The
   request MUST carry no `PUSH_COMMIT`. The server serves it as a request
   bound to the current `logEpoch` and returns that value with
   `resetRequired = false`.
4. A different value is a log discontinuity. The server returns the same
   reset response and performs no other request work.

**`ADOPT_EPOCH`** (`0x08`) has an empty payload; a non-empty payload is a
decode error. It states that the sender holds nothing bound to a log epoch:
no cursor at or above `0`, no resume token, no row a server sent and no
`PUSH_COMMIT` sent under an epoch. A replica that has never stored a
`logEpoch` is in that state, because only an epoch-bound response delivers
cursors and rows, and only an epoch-bound request pushes. Its client therefore
sends `ADOPT_EPOCH` in every request without `logEpoch`. A request that
carries `ADOPT_EPOCH` and a `logEpoch` fails with `sync.invalid_request`.
The server needs no further check of the request: a client could acquire the
epoch first and send any cursor with it, so the rule protects the sender's own
replica, and only the sender can know its state.

The client stores the adopted `logEpoch` before it applies the response's
sections. A response that fails after that point leaves every unit at the
cursor it held, and the next request is epoch-bound. A fresh replica's first
round therefore carries its units' sections, and its outbox pushes in the next
round. A server that predates `ADOPT_EPOCH` skips it as an unknown frame
(§1.2 rule 2) and answers acquisition; a client that predates it never sends
it and receives acquisition from every server.

If the replica has never stored a `logEpoch` and the response requires a
reset, the client persists the acquired value and schedules the next round. Acquisition MUST NOT raise `upgrading`,
drop synced tables, alter rows or reset unit progress. Existing local
outbox intent remains visible and is sent only in the next epoch-bound request.

When a stored epoch differs, the client stores the returned `logEpoch`, discards all
synced rows, row versions, the replica cursor, unit cursors, echoes, the
echo digest and bootstrap state, then registers its units again: every unit
catches up from cursor `-1`, and the next pull carries the list (§4.1).
The client preserves `clientId`, outbox commits, commit outcomes, auth lease,
and local-only application state. It withholds the preserved outbox until the
next request carries the accepted `logEpoch`. Replaying that outbox after the
reset is safe because the server either retained the matching idempotency
result or applies the commit in the new log continuity.

**Backup restore rule.** An operator restoring authoritative storage to an
earlier point MUST rotate `logEpoch` before any restored instance accepts
traffic. Rotation creates a new unpredictable value, marks epoch validation
required, and deletes partition client cursor records. The operator MUST
fence instances and realtime sessions that still hold the prior database
timeline. Segment reuse keys and external segment metadata MUST include
`logEpoch`; an instance MUST NOT reuse a segment from a different epoch even
when its partition, schema version, scopes, and `asOfCommitSeq` match.

The server cannot infer that an external database service restored an older
snapshot. The restore procedure owns rotation. Serving restored storage under
the prior `logEpoch` violates the protocol because clients can overstate their
cursors and the server can reapply commit identities whose post-backup
idempotency records disappeared.

### 2.2 Changes, rows, versions

A commit contains one or more **changes**:

| Field | Semantics |
|---|---|
| `table` | Target table name |
| `rowId` | Primary key rendered as a string (§2.4 primary-key eligibility) |
| `op` | `upsert` or `delete` — the only two operations |
| `row` | The full row payload after the write (absent for `delete`) |
| `rowVersion` | The row's `server_version` after the write; for a `delete`, the version its tombstone records |
| `scopes` | The stored scope values extracted from the row (§3.1) |

Every synced row carries a **`server_version`** (`i64`, ≥ 1). An insert
starts it one above the partition's **delete floor**: the highest
`server_version` recorded by any applied delete whose row was absent at the
end of its commit, `0` before the first. A delete whose row the same commit
writes again (a scope move's delete half, or a delete followed by a
recreate) leaves the row live at a higher version and does not raise the
floor. Within a commit, an insert starts one above the larger of the delete
floor and the highest `rowVersion` of the deletes applied earlier in that
commit. Every applied write to an existing row advances it by exactly 1:
an upsert, a delete, and a scope move (below). Pruning never lowers the
delete floor. A row id's versions therefore increase strictly across all of
its writes and incarnations, and the client's version guard (§4.5) relies on
that. `server_version` is the optimistic-concurrency token for `baseVersion`
conflict detection (§6.2).

Every stored column carries a **`column_version`**: the row's
`server_version` at the column's last write. An insert sets every column to
the row's starting `server_version`; an applied upsert sets each present column except the immutable primary
key to the new `server_version` and leaves absent columns unchanged (§6.2).
`column_version` is server-internal: it never appears in `COMMIT` frames,
segments, SQLite images, or conflict records. Relational storage keeps one
`_sync_column_versions` blob per row encoding `(ordinal, version)` LEB128
varint pairs for the columns whose version exceeds 1; a row stored before
column versions existed carries no blob, which reads as every column at the
row's current `server_version`.

Every applied delete — including a §6.11 cascaded delete — records a
**tombstone** `(partition, tbl, row_id, commit_seq, server_version,
scopes)` in a server-side tombstone table: `server_version` is the version
the delete wrote, one above the row's last, and `scopes` are the deleted
row's stored scopes. A tombstone written before servers recorded them
carries neither and keeps the rules that predate them (§6.2). The delete half of a §2.2 scope move records no tombstone:
the same commit keeps the row live. An upsert consults the table only when
its stored row is absent (§6.2 delete precedence); pruning removes
tombstones with `commit_seq ≤ horizonSeq` in the same pass as the commit
log (§4.6). An insert over an absent row clears the row's tombstone.

**Scope migration** (a row's scope column changes value): the server MUST
emit, in the same commit, a `delete` change tagged with the old scope
values and an `upsert` tagged with the new ones, so subscribers of the
old scope remove the row and subscribers of the new scope receive it.
A registered command emits a move with the `rescope` mutation (§3.4,
[REMOTE.md](./REMOTE.md) §3). The server rewrites the stored row under the
new scope values in place, emits the change pair, and advances the row's
`server_version` by 1; the moved scope columns take the new version as their
`column_version` and every other column keeps its own. Only scope columns may
differ from the stored row; a different non-scope value is
`sync.invalid_request`. Both the old and the new scope values MUST pass §3.4
authorization. Both halves carry the new `server_version`. The delete half
leaves no tombstone, so the same row can move again with no
`baseVersion = 0` insert.

The delete and the upsert are one logical change. A live section carries
every change of a commit that it delivers in one `COMMIT` frame (§4.5). A
client that receives both keeps the row with the upsert's values in either
change order, through the version guard alone: a delete after the upsert
finds the row at its own version and is skipped, and an upsert after the
delete re-creates the row.

### 2.3 Idempotency identity

The idempotency key for a push commit is the triple
**(partition, `clientId`, `clientCommitId`)**. A server MUST persist the
full commit result before acknowledging. Subject to conflict-row
reauthorization below, a replay of the same key returns that result: an
originally-`applied` commit is returned with `status = cached`; an
originally-`rejected` commit is returned with `status` still `rejected`
(§6.3). `cached` means "this already applied — you may have missed the
ack"; a rejection replays as itself. Exactly-once apply per client
commit; at-least-once delivery of results. A server keeps a result until
the per-outbox watermark (§6.3.2) proves that its replica can no longer
send the commit.

The key binds the commit ID alone. Host authentication, request-envelope
validation, and the §1.5 clientId-actor binding run before the idempotency
lookup. `clientId` is a client-supplied namespace inside the authenticated
partition, not proof of an authenticated device. When a retained result
exists for the key, the server MUST skip `buildOperations`, the commit and
write validators, and the apply transaction for that commit. Before returning
a cached conflict row, the server MUST authorize the stored scope values of
that conflict snapshot against the actor's current allowed scopes and the
table's current write policy. The server persists the table, schema version,
and snapshot scopes with the result, independently of the replay's operations.
If this metadata is absent, the schema version changed, the table is absent,
or authorization fails, it returns
`sync.forbidden` for that operation without the row. Otherwise it returns
the persisted result byte-equivalent. It does not replace the stored result,
so a later authorized replay still returns the original conflict. Changed
operations under a reused key are never built, validated, or applied. A client
MUST NOT reuse a
`clientCommitId` for changed intent, including when the server holds no result
for it (for example after a `logEpoch` rotation, §2.1): the ID identifies one
logical commit permanently, and a later edit is a later commit with a new ID.

A server MUST NOT derive the idempotency key from the request payload
bytes. A §5.11 client re-encrypts an encrypted column at every send with
a fresh nonce, and a schema upgrade re-encodes pending commits, so the
wire payload of an unchanged commit legitimately differs between a
lost-ACK retry and the original send. A payload fingerprint would reject
that retry. Per-device namespacing and content binding are deferred: each
needs an input the ID does not carry, an authenticated device identity
from the host or a client-side content-binding format. The ID check is not
an authorization or security binding within the partition; it is a
correctness property that stops a replayed ID from applying different
operations.

### 2.4 Schema IR and the generated row codec

Column types (shared by the row codec and rows segments; tags on the wire):

| Tag | Type | Value encoding |
|---|---|---|
| `1` | `string` | `str` |
| `2` | `integer` | `i64` |
| `3` | `float` | `f64` |
| `4` | `boolean` | `bool` |
| `5` | `json` | `str` containing a JSON document (raw string preserved on round-trip, see Conventions). The full-row codec checks at **row-codec decode** that the value parses as a JSON document; a value that does not is a decode error (`sync.invalid_request`, part of the "row-codec violations" of §5.2's closed list), so decode validates what the §11 rendering would later parse. A full-row decoder MUST accept every document the Conventions JSON validity rule accepts and MAY reject a document outside it: rows stored before the rule keep decoding wherever they decoded before. The sparse row codec applies the JSON validity rule itself (push admission values, below). The raw string is preserved verbatim for re-encoding |
| `6` | `bytes` | `bytes` |
| `7` | `blob_ref` | `str` containing a **canonical BlobRef JSON document** (§5.9.1). On the wire and in the codec a `blob_ref` is byte-for-byte a `str`, decoded and re-encoded exactly like `json` (tag 5): the value MUST be a valid JSON document (Conventions), satisfy the BlobRef shape **and** equal its canonical serialization (§5.9.1) at every row-codec decode, full row and sparse row alike, else a decode error (`sync.invalid_request`, in §5.2's closed list); the raw string is preserved verbatim for re-encoding. The distinct tag exists so schema, apply, and query surfaces recognize a column as a *reference to blob bytes* — but SSG2, `COMMIT` payloads, push payloads, and conflict `serverRow` carry it with zero codec cost because it rides the `json` machinery |
| `8` | `crdt` | `bytes` containing an **opaque CRDT update/state** (§5.10). On the wire and in the codec a `crdt` value is byte-for-byte a `bytes` (tag 6): a `u32` length prefix plus raw bytes, with **no structural validation at decode** — the bytes are host/merger-opaque (a Yjs update, a state vector, an RGA log; the codec neither parses nor trusts them). The distinct tag exists so schema, apply, and query surfaces recognize a column as *collaborative state the server merges rather than overwrites* (§5.10, §6.2 crdt interaction) — but SSG2, `COMMIT` payloads, push payloads, and conflict `serverRow` carry it with zero codec cost because it rides the `bytes` machinery. Beyond the tag, the schema IR marks a `crdt` column with a `crdtType` name (§5.10.1) that selects the server merger; `crdtType` is IR metadata, **never on the wire** (unlike `nullable`, which is), so it does not appear in the SSG2 column table |

**Encrypted columns (§5.11).** A column marked for client-side encryption
carries `type = bytes` (tag 6) on the wire and in the codec — the ciphertext
envelope (§5.11) rides the `bytes` machinery with zero new codec branch,
exactly like `crdt`. The IR additionally records `encrypted: true` and
`declaredType` (the pre-flip app type); both are **IR metadata, never on the
wire** (like `crdtType`), so the SSG2 column table still carries only
name/type/nullable and the golden vectors are untouched. The codec neither
encrypts nor decrypts — that is the client apply/encode seam (§5.11).

**Server-owned columns (§6.7).** The IR records `serverOwned: true` on a
column the server sets inside the push transaction. The flag is IR metadata,
never on the wire, and the codec encodes the column like any other.

Tags 1–6 follow the binary-table-v1 tag assignment; tag 7 (`blob_ref`)
serves the blobs rung (§5.9) and tag 8 (`crdt`) the CRDT-fields rung
(§5.10). Both are codec-shaped identically to an
existing type (`blob_ref` rides `json`, `crdt` rides `bytes`), so each
added **no new codec branch**. A `crdt` column exercised by a fresh golden
vector (`segment/crdt-column`, `response/commit-crdt-merge`) so the new tag
is byte-pinned; existing vectors stay byte-identical (no `crdt` column was
added to an existing fixture — the §9 rule that a new tag needs pinning is
met by a *new* case, not by mutating old ones).

**Primary-key eligibility.** A primary-key column MUST have a string form
that every implementation renders identically and that local storage
resolves without deferring to a SQLite build. `string`, `integer`,
`boolean`, and `json` qualify: their rendering is total, injective, and
byte-stable across implementations. `float` does not. The shortest
round-trip decimal differs between the reference renderers — ECMAScript
`Number.prototype.toString` switches to exponent notation at `1e21` and
below `1e-6`, Rust's `f64::to_string` never does — and local storage
resolves a `rowId` with a `CAST(... AS TEXT)` comparison, which uses the
string rules of whichever SQLite the host links. A `float` primary key
therefore resolves to a different row per core and per SQLite build.
`bytes`, `crdt`, and `blob_ref` are excluded for the same reason (§5.9.1,
§5.10). A schema IR whose table names an ineligible primary-key type MUST
be rejected where the schema is compiled — typegen, server, and client
core alike — never accepted and then resolved by a fallback comparison.

For every synced table, codegen emits from the schema IR, for both
sides, a **row codec** for each supported `schemaVersion`:

- Columns are encoded **positionally in schema-IR declaration order** —
  no names, no tags on the wire.
- A row is: a null bitmap of `ceil(columnCount / 8)` bytes (bit `i` set =
  column `i` is NULL; LSB-first within each byte, byte `i/8`), followed
  by the non-null values in column order, each encoded
  per the table above.
- Setting a null bit for a non-nullable column is a decode error.
- Padding bits of the bitmap (bit positions ≥ columnCount in the final
  byte) MUST be zero; a set padding bit is a decode error (canonical
  encoding — one byte sequence per row).

The row codec is used for change payloads in `COMMIT` frames (§4.5),
row data inside rows segments (§5.2), and conflict `serverRow` values
(§6.3). There is no runtime fallback: a server that cannot codec a table
for the client's `schemaVersion` MUST answer with
`requiredSchemaVersion` — the schema-floor response of §1.6, which
processes nothing — never with a degraded encoding.

**Sparse rows (RFC §6.1).** A push operation payload is a *sparse row*:
the subset of the row's columns the operation writes. Layout:

1. presence bitmap, `ceil(columnCount / 8)` bytes, bit `i` set when column
   `i` is present (LSB-first within each byte, byte `i / 8`); padding bits
   (bit positions ≥ columnCount in the final byte) MUST be zero;
2. null bitmap over the present columns, `ceil(presentCount / 8)` bytes,
   same bit layout and padding rule: bit `j` refers to the `j`-th present
   column in declaration order;
3. the non-null present values in declaration order, each encoded per the
   column-type table above.

The primary-key column MUST be present. Decode validates in this order,
and each violation is a decode error (`sync.invalid_request`, in §5.2's
closed list): a set presence padding bit; a clear presence bit for the
primary-key column; a set bit in the null bitmap's padding region (a null
for an absent column); a null bit for a non-nullable column. A full row is
the special case with every presence bit set; it still carries the
presence bitmap and a null bitmap over all columns, so its bytes differ
from the full-row codec's.

**Push admission values.** Sparse-row decode also rejects, each a decode
error (`sync.invalid_request`), a present non-NULL value that a reference
store or core would treat differently:

- a `string` value containing U+0000;
- a `json` value that is not a valid JSON document under the Conventions
  JSON validity rule;
- a `float` value that is NaN, `Infinity` or `-Infinity`;
- a `blob_ref` value that is not canonical (§5.9.1).

The full-row codec does not apply the first three: `COMMIT` payloads,
segments and conflict `serverRow` keep decoding rows stored before the
rule. A server therefore admits one value set on every storage backend: a
U+0000 string applies on SQLite and fails on PostgreSQL, and a NaN `float`
applies on PostgreSQL and fails a SQLite `NOT NULL` column, so neither
reaches storage.

The sparse row is the `payload` format of push operations (§6.1) at wire
version 3 (§9's window is `[3]`). Every other surface keeps the full-row
codec: `COMMIT` change payloads, rows-segment row data, SQLite images, and
conflict `serverRow`.

**Built-in FTS5 projections.** A `localProjections` entry (below) is
built-in when every column names a `source` column of its table, and
app-filled when none does. Typegen and both client schema loaders refuse a
declaration that mixes them with `client.schema_invalid`. A built-in
projection declares `fts` and no `dependencies`, and each source column has
`declaredType` `string`. An encrypted source column is eligible: apply decrypts it before
the local base-table write, so the projection indexes the same plaintext
already present in the protected local mirror and never the ciphertext
envelope. A built-in projection uses the external-content storage of
app-filled FTS5. The source trigger fills its content row from the source row
in the statement that writes the source row, in every write path, and deletes
it with the source row; it has no pending set, change tokens or epoch, and
`projectionPending`, `writeProjection` and `invalidateProjection` refuse it
with `client.projection_invalid` and the `name` detail, and so does a
`purgeLocalData` projection target: purging the source rows removes the copy. Every open compares
the mapping, index and content counts with the source table's row count and
rebuilds the projection from the source rows on a mismatch. If FTS5 is
unavailable, local schema creation MUST fail loudly; a client MUST NOT
silently omit the projection or replace `MATCH` with a `LIKE` scan. Purge,
revocation, schema reset, and protected local database deletion MUST remove
the base plaintext and its FTS copy together. Clean primary-key inserts MUST
NOT perform a source-ID scan of the existing projection. Replacement-safe
cleanup MAY use an indexed source-table existence guard before insert;
`INSERT OR REPLACE` correctness MUST NOT depend on SQLite firing a delete
trigger for the displaced row. Such a guard runs before SQLite resolves the
conflict, so a client MUST NOT offer a row to an insert that keeps the held
row (`OR IGNORE`, or `ON CONFLICT … DO UPDATE … WHERE` whose condition
fails): the guard would remove the entry of a row that stays. Generated query
SQL reads source ids through the mapping table (SYQL §15).

**Client-local projections.** The schema IR MAY attach an app-filled
`localProjections` array to a synced source table. Each projection has a name,
a generation, declared columns, optional FTS5 configuration, and optional
dependencies. An app-filled projection's columns name no source column; a
built-in one is described above.

A projection is a client-only table keyed by the source primary key in its
`_syncular_source_id` column, expressed as text. It MUST NOT create a server
table, wire table, scope, codec column, unit coverage or mutation target.
Pushes, COMMIT frames, segments, images and server exports carry source
data only. The source's table generation (§7.4.3) excludes these projections.
Each projection has its own generation. An FTS5 declaration takes
`fts: { tokenize, columns }`. The nonempty `columns` list names distinct
declared string columns. The client refuses a missing, empty or invalid list
with `client.schema_invalid`. All projection columns are nullable.

App-filled FTS5 uses external content. The public FTS5 relation has the
projection name. The mapping table is `_syncular_fts_<name>` and the content
table is `_syncular_projection_<name>`. Non-search columns are `UNINDEXED`.
A scoped clear issues the FTS5 `delete` command with old content before it
deletes the content and mapping. The source and dependency triggers clear all
three in the invalidating statement. Open compares the mapping and index
counts with the content count and rebuilds from the content on a mismatch.
Query lowering uses the same source-ID mapping as built-in FTS5.

Every write of a visible source row clears its app-filled projection row and
FTS entries and records a fresh change token in the projection's pending set.
This happens in the same transaction as the source write, including remote
apply, optimistic edits and overlay rebuild, settlement, rollback, eviction,
revocation, purge, rebootstrap and schema reset. A source deletion removes
its projection row, FTS entries and pending or withheld entry.

A projection allocates change tokens from a durable increasing integer
counter. Every invalidating write allocates a fresh token, including
optimistic writes that leave `_sync_version` unchanged. Each projection also
holds a durable integer epoch. The first creation in a database draws the
epoch uniformly from the integers in [0, 2^52) using the host CSPRNG. The
client preserves both counters across restart and advances the epoch when it clears the projection
for a generation change. A generation change clears all derived
rows, FTS entries and withheld entries and records every existing source row
as pending with a fresh token, in one transaction.

The open comparison adds each existing source row with no projection,
pending entry or withheld entry to the pending set. Existing tokens survive
restart and leader handover. Writes during overlay recovery follow the same
invalidation rules as other overlay writes.

The TypeScript client requires the projection implementation at construction
when the schema declares a projection. It refuses a missing implementation
with `client.schema_invalid` and `{ reason: "projections_unavailable" }`.

The client exposes three operations. They execute on the replica owner and
serialize with apply and the security barrier. A worker follower forwards
them to the leader. Security preflight refuses all three with
`client.security_preflight_required`. An unknown projection name fails with
`client.projection_unknown` and the `name` detail.

- `projectionPending(name, limit)` returns `{ epoch, entries }`. It returns
  up to `limit` pending entries `{ sourceId, token }` in source-ID order.
- `writeProjection(name, epoch, rows)` accepts rows
  `{ sourceId, token, values }` and returns `{ written, stale }` with
  source IDs in input order. The client writes a row only if its token
  equals the pending token and its epoch equals the current epoch. The
  transaction removes the accepted pending entries and updates the
  projection rows and FTS entries together. An unknown column or wrong
  value type fails the entire call with `client.projection_invalid` and the
  `name` and `column` details. Omitted and null columns store SQL NULL. JSON
  columns take a JSON document string. The token, epoch and limit are safe
  integers in the JavaScript API.
- `invalidateProjection(name, sourceIds?)` advances the epoch, deletes the
  selected derived rows and FTS entries, and records each selected existing
  source row as pending with a fresh token in one transaction. Omitting
  `sourceIds` selects every source row. The client issues FTS5 `delete-all`
  before clearing all content and mapping rows. Whole invalidation removes
  the projection plaintext while keeping the source replica and outbox.
  Free-page residue follows the at-rest rules in §5.11. For preflight erasure,
  use a projection target in `purgeLocalData` (§7.3.4).

An accepted `writeProjection` row with `values: null` moves the pending
entry to withheld and stores no projection row. Pending reads and the open
comparison exclude withheld entries. A source write, dependency write or
explicit invalidation returns the entry to pending with a fresh token.

A projection may declare `dependencies: [{ table, column, sourceColumn }]`.
Every visible write of `table` invalidates every source row whose
`sourceColumn` equals the old or new value of `column`. It clears those
projection rows and FTS entries and records fresh pending tokens in the
same transaction. Dependencies are conservative and one hop. Typegen and
both client schema loaders reject dependencies with unknown columns, tables
outside the synced schema, encrypted columns on either side, or a source
column without an index that begins with that column. A source primary key
satisfies the index rule. Declared references (§6.11) enforce server
integrity. Projection dependencies govern local invalidation.

After a transaction commits, the client emits
`{ type: "projectionPending", name }` once per projection for which it added
pending work. A transaction that adds no pending entry emits no event.
The event includes entries added by apply, optimistic edits, rollback,
dependency invalidation, explicit invalidation, a generation change and the
open comparison. It can reach worker followers and native event subscribers.
After security activation, the app reads `projectionPending` once and follows
later events to resume work.

Projection changes participate in ordinary query invalidation (§7.5).
The source's units provide coverage. A projection has no units of its own.
A projection stores application plaintext at rest under the same security
rules as decrypted encrypted columns (§5.11). Purge, revocation and
protected database deletion remove projection rows, FTS entries and pending
or withheld entries together with their source rows.

**App-facing row versions.** Every client query surface MUST expose the
protocol-owned per-row version through the public pseudo-column
`_sync_version`. Implementations MAY use a different private physical column
name, but `query` and atomic query-snapshot preparation MUST lower an authored
`_sync_version` identifier to that physical storage column before SQLite
prepares the statement. Lowering preserves string literals, comments and
non-reserved result aliases. The client omits result keys with the `_sync_`
prefix. A non-reserved alias exposes the version as ordinary query data. This
query-only column never enters schema IR, mutation values, wire rows, or
application-table star projections.

---

#### Server index maintenance on a schema bump

A server storage MUST derive its secondary indexes on a materialized table from
two declarations: each declared index (`indexes`) over `_sync_partition`
followed by the declared columns, with the declared uniqueness, and each
server-only index (`serverIndexes`) over exactly its listed columns, never
unique, with an optional partial-index predicate. Server-only indexes never
reach a client and do not affect scope evaluation or any wire behavior. Index
names, declared and server-only together, MUST be unique per table.

A schema-version bump MUST create the missing indexes, drop the Syncular-owned
indexes that no declaration wants, and keep every owned index whose physical
shape still matches its declaration. The shape of a declared index is its
uniqueness and its ordered key columns, and the catalog read MUST treat a
partial or expression index as different. The physical name of a server-only
index carries a fingerprint of its columns and predicate, so a changed
definition is a different index. An index outside the Syncular namespace
(operator-added or constraint-owned) MUST survive every bump. A bump therefore
costs index builds only for changed or new indexes.

A server storage MUST also reconcile server-only indexes whenever it opens a
database whose stored schema version equals the running schema version, without
a version bump: it creates a missing server-only index and drops every
Syncular-owned index that no declaration wants. It MUST NOT create, rebuild or
drop a declared index there, because declared indexes change with the schema
version. Declaring, changing or removing a `serverIndexes` entry therefore
needs no schema-version bump and no client re-bootstrap.

#### Same-version storage readiness

A server storage opening a database whose stored schema version equals the
running schema version MUST NOT treat the version marker as proof of layout. It
MUST refuse to serve, without writing DDL or rows, in three cases:

1. The persisted per-table layouts (column name, type, nullability) differ from
   the running schema: `sync.storage.stored_layout_mismatch`.
2. The database catalog disagrees with the storage layout of a synced table:
   `sync.storage.physical_layout_mismatch`. The table is missing, a configured
   column is missing, a storage-internal column (`_sync_partition`,
   `_sync_row_id`, `_sync_server_version`, `_sync_scopes`, `_sync_payload`,
   `_sync_column_versions`) has a declared type or nullability other than the
   one the storage creates, or the primary key is not
   `(_sync_partition, _sync_row_id)`. App-column types and nullability are
   answered by the persisted layouts, because columns added by a migration are
   nullable in the database regardless of the schema.
3. A table's scope patterns differ from the recorded ones (§3.1):
   `sync.storage.scope_patterns_changed`. A schema-version bump re-keys
   the table instead (§3.1).

All three errors carry `table` in structured details, the two layout errors
also `column` where one applies, and the scope refusal `stored` and
`configured`; the physical refusal also carries `reason` (`missing_table`,
`missing_column`, `type`, `nullability`, `primary_key`) and, for a type or
nullability refusal, `expected` and `actual`. The message never names them.
Only a schema-version bump adds `_sync_column_versions` to a table created
before column versions (§2.2); a same-version open refuses that table. The
check covers SQLite, PostgreSQL, and D1. SQLite applies the idempotent DDL of
the core storage tables, including the tombstone table (§2.2), when the storage
is constructed. PostgreSQL applies it in `migrate()`, which `ensureSchema`
runs, and then records a fingerprint of that DDL as the comment of
`sync_schema_meta`; a later `migrate()` that finds the current fingerprint
and every core table present skips the DDL, so a new storage instance on a
ready database costs one catalog read. The fingerprint stands only for the
core DDL; the same-version checks above run on every `ensureSchema`. D1 creates them only in `migrate()` and in the core phase of a schema
upgrade, so a same-version D1 open reads `sqlite_master` in one statement and
refuses with `sync.storage.physical_layout_mismatch` (`reason: missing_table`)
when a core table its request path reads or writes is absent; the checkpoint
and writer-fence tables, which D1 does not use, are not required. These
refusals are host readiness failures and add no wire error.

#### Schema upgrade writer fence

A SQLite or PostgreSQL storage that opens a database whose stored schema
version is lower than the running version applies the DDL, rewrites stored
rows, re-encodes the logged changes of every table that appended columns,
re-keys every table whose scope patterns changed (§3.1), and writes the
new marker in one transaction. The live section (§4.5) and the schema window
(§9) decode logged payloads under the current columns, so a logged change
left in the previous layout fails every client that reads it with
`sync.invalid_request`. A change at or below the table's horizon (§4.6) is
never served and keeps its bytes. D1 re-encodes them in its rewrite phase.
DECISION (2026-11-25): until 0.107.2 the TypeScript storages re-encoded rows
only; a client upgrading across the bump, and a schema-window client, failed
on the first change of the table logged before it. The Rust authority
re-encoded both. The re-key decodes each row's stored payload,
because a table with `materialize: false` has no projection columns; it runs
under the migration lock, so writes wait for it. In that transaction it
MUST raise the writer fence of every partition in `sync_partitions` to the
new schema version, never lowering an existing fence. A process still running
the previous schema has its pushes refused by the serve gate; the fence also
rejects its server-side appends through `begin()` and `appendCommit`, which
read no gate, with `sync.storage.writer_fence_rejected`. Without it such an
append would store payloads in the previous layout. D1 checks the published
schema in the batch of every commit instead.

The upgrade transaction MUST re-read the stored marker after it holds the
migration lock and before any DDL or rewrite. A marker that already carries
the running version ends the upgrade without changes; the stored layouts the
rewrite decodes with come from that locked read. Two processes that both
observed the old version before the lock would otherwise rewrite twice, and
the second rewrite would decode current-layout payloads with the previous
layout.

#### Relaxing a required column

A schema version MAY turn a required column of an existing table nullable.
The migration declares it with `ALTER TABLE <table> ALTER [COLUMN] <column>
DROP NOT NULL`. `typegen` refuses the statement for a primary-key column, an
unknown column and a column that is already nullable. No other change to an
existing column is an upgrade, and a nullable column never becomes required.

The row codec (§2.4) carries a null bit for every column whatever its
nullability, so a stored payload, a logged change and a segment row encode
the same bytes under both layouts, and the upgrade rewrites no payload. The
stored layout records the column's `nullable` as `true`. A materialized
table's projection column loses its `NOT NULL` constraint in the upgrade
transaction. PostgreSQL runs `ALTER TABLE … ALTER COLUMN … DROP NOT NULL`.
SQLite, D1 and the local authority (§12.2) have no such statement and rebuild
the table: they create a copy that keeps every column declaration except that
constraint, copy every row, drop the original, rename the copy, and recreate
the indexes and triggers the original carried, operator-added ones included.
Each row keeps its partition, row id, version, stored scopes, payload and
column versions, and the scope index (`sync_row_scopes`) is untouched. D1 runs
the rebuild in the DDL phase, before the other DDL of the bump.

A client at an earlier version decodes a NULL in that column as a row-codec
violation (§2.4), so the relaxation raises the schema floor (§1.6) to the
version that relaxes the column. The schema window (§9) refuses an earlier
version that declares the column required, with
`sync.schema_window.incompatible_schema`, and a client at that version
receives the floor.

On a client the relaxed table takes a new generation (§7.4.3): its
declaration changed and a migration names it. The reset recreates the table
and the client bootstraps it again, while kept tables and kept units stay.
Every pending commit written before the bump carries a value for the column
or leaves it absent, so it encodes under the new codec at send time (§7.4.4).
A NULL in the column is distinct from every value of its type.

DECISION (2026-11-19): a relaxed table re-downloads on every client. Its
values are unchanged, so a local rebuild could keep its rows, but that would
be a second schema-transition path in both cores for one kind of change,
against the §7.4 rule that every upgrade drills the bootstrap path. The
restricted bootstrap (§7.4.3) limits the download to the relaxed table.

#### D1 schema readiness

A D1 schema upgrade MUST save row-rewrite progress in the same atomic batch as
those rewrites. A resumed upgrade MUST decode only rows after that checkpoint
using the previous schema layout. A re-key (§3.1) checks every row of the
table for its new scope values in the prepare phase, before any DDL; a refusal
deletes the migration claim, so the database keeps its previous version and
serves again. It clears the table's row scope index entries and tombstones and
raises the table horizons in the DDL phase, then writes each rewritten row's scopes
and index entries in the batch of its rewrite. The published schema version advances only
after all DDL, rewrites, and retired-table cleanup finish.

Each call to `D1ServerStorage.migrateSchema` has a statement budget, including
metadata reads, DDL, guards, and checkpoint writes. The host MUST run at most one
migration step per Worker invocation and start another invocation when the result
has `complete: false`. `ensureSchema` performs one default-budget step and throws
`sync.storage.schema_migration_pending` when more work remains.

Concurrent migration steps MUST compare their saved progress inside the batch
that changes rows or DDL. A stale step changes nothing. A different target schema
cannot take over an unfinished upgrade. Application row reads and transaction
commits MUST check the migration claim and published schema in the same D1 batch
as the operation. An unfinished upgrade or a changed schema rejects the operation;
no mixed-layout payload reaches a client. On D1 these remain host readiness
failures and do not add a wire error. On SQLite and PostgreSQL the server
delivers the catalogued `sync.schema_not_ready` (§10.2) when a declared backfill
checkpoint for the running schema version is not activated, or when the stored
schema version is newer than the running build; the client retries the same
request later without changing its recovery protocol.

## 3. Scopes and authorization

Scopes are the crown jewels of the design. Scope values are always
lists on the wire (§0), and one fail-loud rule applies throughout:
`'*'` is rejected in *requested* scopes (§3.2).

### 3.1 Scope patterns and stored scopes

- A table handler declares **scope patterns**: `'prefix:{variable}'` or
  `{ pattern: 'prefix:{variable}', column: 'column_name' }`. Exactly one
  `{variable}` per pattern; a variable MUST NOT map to two different
  columns.
- A scope column's type MUST be `string` or `integer`; typegen, the
  server's schema compile, the Rust authority and both clients' schema
  load reject `float`, `boolean`, `json`, `bytes`, `blob_ref` and `crdt`
  (`typegen.scope_column_type`, `schema.scope_column_type`). A scope value
  is an authorization key, and a `float` renders differently per
  implementation (`1e21` is `1e+21` in ECMAScript and `1000000000000000000000`
  in Rust's `f64::to_string`).
- A scope value is never the empty string: a row whose scope column holds
  `''` has no valid value for that variable, and the server rejects the
  write (§3.4) and the re-key below. A NULL scope column is legal only for
  a variable outside the **owner set** (the first write set, below): the
  row then has no stored scope for that variable and no scope-index entry
  under it, so no unit that names the variable matches the row, while
  units over the row's other variables do. A NULL in an owner-set variable
  is rejected like the empty string.
- Every synced table MUST declare **at least one** scope pattern — a
  schema-compile-time requirement (configuring a table without one is a
  server bug, rejected before serving). Rationale: a unit names at least
  one variable (§4.1), so no unit could cover a zero-scope table; "global" tables are modeled with
  an explicit scope column shared by all rows, never by omitting
  patterns.
- A server table MAY declare `writeScopeVariables`, its **write sets**:
  either one list of variables (one set) or a list of alternative sets, for
  example `[['facility_id'], ['centre_window_id']]`. The first set is the
  owner set. If omitted, the table has one set holding every declared
  variable. The server's schema compile rejects an empty list, an empty
  set, a variable the table does not declare, a variable repeated within a
  set, and two sets holding the same variables. §3.4 states which sets
  admit which writes. Write sets do not change read scopes: a grant for a
  variable of any set is also a read grant for units over that variable.
- On every applied change the server extracts the declared columns from
  the row (upsert: the row after the write; delete: the row before
  removal) and stores them as **stored scopes**: a `map` of
  variable → single string value.
- A change emitted without a stored-scope object is a server bug and MUST
  reject the commit with `sync.missing_scopes` (fail loud, roll back).
- Stored scopes index the log: the server maintains a commit→scope-key
  inverted index (scope key = the pattern's literal prefix + `:` +
  value) so pulls filter by scope without scanning (an SSP2 storage-schema
  requirement; the index itself is not wire-visible).
- The server storage records each table's scope patterns (prefix, variable,
  column) beside the schema version marker. At the same schema version it
  refuses to serve a configured table whose patterns differ from the
  recorded ones: `sync.storage.scope_patterns_changed`, with `table`,
  `stored` and `configured` in its details. A marker written before
  patterns were recorded records the configured patterns at the next open;
  a change made before that open is not detected.
- **Re-key on a bump.** A schema-version bump that changes a table's scope
  patterns re-keys the table in the upgrade transaction ("Schema upgrade
  writer fence", §2.4). The storage recomputes every stored row's scopes
  from the row's own column values under the new patterns, replaces the
  row's entries in the row scope index, deletes the table's tombstones
  (§2.2), and raises the table's horizon in every partition (§4.6). It then
  records the new patterns. A table whose patterns are
  unchanged is not re-keyed. A NULL column of a variable outside the owner
  set re-keys to no stored scope for that variable. A row whose newly
  mapped scope column is empty, or NULL for an owner-set variable, has no
  valid value for that variable, so the bump refuses with
  `sync.storage.scope_value_missing` (`table`, `variable`, `rowId` in its
  details) and changes nothing; a changed owner-set pattern therefore
  cannot map to a column the same bump appends. Changing the write sets
  alone re-keys nothing: a stored row with NULL in a variable that a bump
  moves into the owner set keeps no stored scope for it, and only the
  sets it satisfies admit writes to it (§3.4). Move a variable into the
  owner set only after every stored row holds a value for it.
- Logged changes keep the scopes they were written under, and the table
  horizon keeps them from being served under the new patterns. Client resets
  alone do not cover this: a client may send an old cursor, and a pattern
  that keeps its variable but maps another column would match foreign rows'
  history. The partition's `horizonSeq` stays where pruning left it, so a
  unit that covers no re-keyed table keeps its cursor. A deleted row's column values are gone, so its tombstone's scopes
  cannot be recomputed; after the bump an unversioned upsert of a row
  deleted before the bump inserts it again above the delete floor instead of
  answering `sync.row_deleted`, as it does once pruning has passed the
  delete.

### 3.2 Requested, allowed, effective

On every pull (and on realtime connect), per (unit, covered table) pair:

1. The unit supplies the **requested scopes**: each of its variables with
   its one value as a one-element list.
2. Every requested key is a variable the table declares, because a unit
   covers only tables that declare all of its variables (§4.1). A unit
   naming a variable no table declares fails the whole request with
   `sync.invalid_subscription` (fail loud — a typo'd scope key must never
   silently widen or narrow access). A requested *value* of `'*'` also
   fails the request with `sync.invalid_subscription`: the wildcard is
   reserved for allowed scopes (fail loud — a requested `'*'` that
   passed through would match only rows whose stored value is literally
   `*`, a silent-empty-data footgun).
3. The host's `resolveScopes(actor, context)` returns **allowed scopes**
   for the actor under the request's authentication context (§1.1) as one
   map covering every scope variable the actor holds,
   across all tables: variable → list of values, where the value `'*'`
   means "any value for this variable". There is one resolver per
   server, not one per table; it is invoked **at most once per
   request** and the result memoized — §3.4 step 1 authorizes writes
   against the same memoized result, and resolvers MUST be stable
   within a request. Key validation on the result is against the
   **union of variables declared by any table in the schema**: a key
   declared by no table is a server bug and fails the whole request
   with `sync.invalid_subscription` (fail loud, do not guess). Keys
   declared only by *other* tables are legal in the result; they simply
   do not participate in this table's intersection (rule 4).
   A resolver that throws anything other than a `SyncError` fails the
   whole request: the server emits `scopes.resolve_failed` (`phase:
   'request'`) and rethrows the error, which the adapter answers as
   `sync.internal_error` (retryable). No unit is revoked, no row is
   purged, no write is applied or rejected, pending commits stay in the
   client's outbox, and no lease is issued (§7.3.3). No data leaves the
   server, so the failure stays closed.
   DECISION (2026-11-20): a throw is a request failure. Until 0.97.0 a
   throw revoked every unit of the request and rejected its writes with
   `sync.forbidden`; a host whose resolver hit a planning limit revoked
   and purged 277 units of a client whose permissions had not changed.
   A resolver `SyncError` keeps its own code.
   A resolver that reads its authority from the sync storage reads it in a
   host-owned read transaction (§6.8): one snapshot, no partition lock, so
   resolving a pull's scopes never waits on a push.
   On a direct segment download (§5.5) the server passes the download's
   requested scopes with `phase: 'segment-download'`, and the resolver MAY
   answer for those values only. Such an answer is valid when, for each
   requested variable, it holds `'*'` exactly when the full answer does
   and otherwise the same requested values the full answer holds. When it
   grants `'*'` for a requested variable, it MUST also carry the full
   allowed list of every other variable, because the wildcard fence
   (rule 4) adds those. A valid limited answer yields the same effective
   scopes, digest and outcome as the full answer.
4. **Effective = requested ∩ allowed**, computed per requested key —
   the intersection therefore runs over this table's declared variables
   only, since requested keys were validated in rule 2 (a key present
   only in allowed enters effective only through the wildcard fence
   below, and only when this table declares it):
   - key absent from allowed → key excluded entirely;
   - allowed contains `'*'` → the requested values pass through;
   - otherwise set intersection of the value lists; an **empty
     intersection excludes the key entirely** — a requested key never
     survives with an empty list (it then revokes via rule 5).
   - **Wildcard fence**: when at least one requested key passed through
     an allowed `'*'`, every variable the table declares, the request
     omits, and allowed holds a list without `'*'` for joins effective
     with the allowed list. A wildcard grant on one variable therefore
     never lifts the actor's lists on the table's other variables. A
     request that names every declared variable, and an allowed map whose
     lists for the omitted variables all hold `'*'`, are unaffected. The
     fence applies wherever effective scopes are computed: pull, segment
     download (§5.5), realtime registration (§8.1, §8.7).
5. The pair is **revoked** when any of:
   - a requested key is missing from effective (partial scope loss must
     not silently deliver a subset the client didn't ask to trust);
   - the wildcard fence (rule 4) adds a variable whose allowed list is
     empty;
   - effective is empty.
6. Otherwise the pair is **active** with the effective scopes. The unit's
   echo (§4.4) tells the client exactly what it receives, including the
   variables the wildcard fence added.

The first condition of rule 5 holds for every covered table of a unit
at once, because the unit's variables and the resolver result are the same
for each table. A unit is therefore **revoked** when a unit variable's value
is missing from allowed, or when every covered pair is revoked. A pair that the wildcard fence alone revokes inside an
otherwise active unit is echoed as a revoked fenced record (§4.4).

A live section returns, for an active pair, exactly the changes whose
stored scopes match the pair's effective scopes: for every effective key,
the change's stored value for that key is in the effective value list.

**Scope variables are independent dimensions.**
An allowed map such as `{ workspace_id: ['w1', 'w2'], surgery_id: ['s1',
's2'] }` authorizes every row whose `workspace_id` is in the first list
and whose `surgery_id` is in the second. It does not encode only the pairs
`(w1, s1)` and `(w2, s2)`. A unit that omits a variable is
fenced on it only by the wildcard fence of rule 4. An actor allowed
`{ workspace_id: ['w1'], surgery_id: ['s1'] }` who registers the unit
`{ workspace_id: 'w1' }` receives a row stored as `(w1, s9)`; an actor
allowed `{ workspace_id: ['w1'], surgery_id: ['*'] }` who registers a unit
on `surgery_id` alone receives only rows stored under `w1`. A host that
needs parent/child authorization MUST therefore do one of the following:
declare and request the parent scope on every child table as well as the
child scope, while validating the parent reference server-side;
enumerate the exact authorized child values; or perform the operation
behind a server-authoritative command. The wildcard fence covers reads
on a table that declares both variables; writes are authorized by the
table's write sets alone (§3.4). A later table that declares only
the child variable does not inherit the parent fence and MUST be treated
as a new authorization decision.

### 3.3 Revocation and the purge contract

Revocation reaches the client as a unit section with
`SUB_START.status = revoked` (the whole unit) or as a fenced record with
`status = revoked` inside an active unit's echo (one covered table, §4.4).
A **revoked pair** is every covered table of a revoked unit, or the one
table of a revoked fenced record.

- The server sends no segments for a revoked pair, and no live section
  carries its changes. A revoked unit's echo is empty and its `SUB_END`
  echoes the request cursor unchanged.
- The client MUST purge the local rows of every revoked pair: delete rows
  of the table whose generated local scope columns match the pair's **last
  effective scopes**, the echo it persisted while the pair was active
  (§4.4); the client MUST persist that echo per (unit, table) for exactly
  this purpose. Requested values that never became effective are not
  purged: the grant being revoked is the effective one, and local-only
  rows outside it are not the server's to destroy. The purge keeps every
  row another unit owns (row ownership, below).
- A revoked unit leaves the registration list, so the next pull carries the
  changed list (§4.1); the client clears its persisted echo after the purge
  and keeps it as a local registration with status `revoked` until the app
  registers its scope map again or releases it.
- When a later echo turns a revoked fenced record of an active unit back to
  `active`, the client MUST move the unit to catching up with cursor `-1`:
  the purge removed rows its cursor would otherwise claim (§4.5 C1).
  The same rule applies to a host-authorized local purge (§7.3.4).
- **Fail closed**: if the client's generated schema has no local
  scope-column mapping for the table, the client MUST NOT clear the whole
  table as an approximation; it MUST surface `sync.scope_revoked` as a
  fatal configuration error and stop syncing the table. (Doctrine:
  precision or nothing.)
- Pending outbox commits that write into the revoked scope will be
  rejected on push by write-path authorization (§3.4); the client SHOULD
  drop them locally on revocation instead of replaying them into
  guaranteed rejections. The drop is **whole-commit**: when any upsert
  in a pending commit provably lands in the revoked effective scopes
  (its scope-column values match them under the purge rule above and no
  owner covers the row), the entire commit is dropped — commits are atomic (§6.4) and their content
  is pinned by the idempotency key (§2.3), so operations are never
  removed individually. Delete operations carry no row values to test,
  so delete-only commits are not provably in scope: they replay and rely
  on server-side rejection (§3.4) or the idempotent absent-row `applied`
  of §6.2. Both outcomes surface to the app — a local drop and a
  `rejected` result are each visible, never silent.

**Row ownership.** Every scoped local delete (this purge, the §4.8
eviction, the §5.6 first-page clear) removes a row only when it matches
the departing or bootstrapping pair's effective scopes and no **owner**
matches it. An owner is any other unit that covers the same table with an
active pair and has a persisted echo, and that is live or post-bootstrap
(§4.1), or is bootstrapping and has received a segment of the table in its
current bootstrap (the §5.6 first-page record persisted at its last
`SUB_END`), or holds a restriction (§7.4.3) that excludes the table; it owns
the rows that echo matches. A bootstrapping unit (cursor
`-1` or a resume token: never synced, reset, or rebootstrapped) owns nothing
in a table its bootstrap has not reached: its own first-page clear runs
there. Without this rule a revoked or evicted unit deletes rows a surviving
unit still claims to hold, and the survivor's cursor over-asserts possession
(§4.5 C1, C2); a deferred eviction chunk (§4.8) would delete the pages a
bootstrapping unit applied, and the unit would complete without them.

**Matching.** Scope values are text on the wire. A client matches them
against a local scope column by the column's declared type: a `string`
column compares the text; an `integer` column matches a stored value whose
canonical decimal text equals the scope value, so `7` matches `"7"` and never
`"07"`. The same rule binds row ids it keeps out of a delete (the §4.8 outbox
pin).

**Invalidation.** A scoped delete records the scope keys of its map
(§7.5). When the map leaves a scope variable of the table unnamed, the
deleted rows' keys for that variable are unknown, and the change is
table-wide.

While a unit stays `active`, each echo it receives **replaces** the
persisted copy. A narrowing echo (a fence list with fewer values than
before) purges nothing: the purge contract fires only on a revoked pair.
Rows outside the narrowed effective scopes stop receiving changes; they
are cleaned up by the §5.6 first-page rule on the next fresh bootstrap, or
by an eventual revocation.

**Re-arming a revoked unit.** Registering the scope map of a unit whose
status is `revoked` starts it fresh: the client sets it back to `active`,
catching up with cursor `-1`, no bootstrap state, no persisted echo and no
reason code, puts it back on the registration list at the position it held
in the registration order, and raises sync-needed
so the next pull resolves its scopes again. An app that registers a unit
before a grant exists, gets revoked, and registers it again once the grant
arrives receives its rows. A unit whose status is `failed` is a
configuration error: the client leaves it in place, and the app fixes the
schema before registering it again.

**Re-arming a window value.** `setWindow` (§4.8) re-arms the revoked unit
of every value it names, also a value the window already holds, the way
registering the scope map does, unless the client remembers the unit. The
client keeps in memory the ids of the units `setWindow` registered or
re-armed since the client opened, and forgets an id when a round answers its
unit active, when a shrink releases its value, and on a `scopes` event
(§8.7), which clears the memory. A reopened client remembers nothing. A
`setWindow` call that names a held value whose unit is revoked and
remembered leaves the unit revoked, sends nothing and raises no sync-needed
signal. So once the server refuses a unit that `setWindow` registered or
re-armed, repeating the same window asks it nothing until the client reopens,
a `scopes` event arrives, the value leaves the window and enters again, or a
round accepts the unit; then the next `setWindow` naming the value re-arms it
once. A revoked unit keeps reason code `sync.scope_revoked`, and the
completeness oracle and query coverage report it as revoked (§4.8, §7.5).

DECISION (2026-11-20): a window value re-arms its revoked unit once per
claim. On 0.97.0 `setWindow` registered only values absent from the window
registry, so a value whose unit a round had revoked stayed revoked after the
grant returned, also after a reload: a web app's 67 membership units stayed
pending next to 232 revoked units while its discovery authorized all 67. A
re-arm on every call would send one more round per render of a host that
repeats the same window while the server keeps refusing. The memory bounds a
lasting refusal to one round per open, per `scopes` event, per re-entry of
the value and per acceptance of the unit. The `scopes` event clears the
memory instead of re-arming in the core: the reactive store applies its
claims again, and the TypeScript client bundle stays under its 171,000-byte
ceiling.

**Registration raises sync-needed.** A `subscribe` or `subscribeMany` call
that registers or re-arms at least one unit, and an `unsubscribe` that
releases the last reference to a registered unit, raise sync-needed and
expose one interactive sync intent. Registering an active unit again and
unsubscribing an unknown id change nothing. `setWindow` (§4.8) registers
its units without raising either and batches its own intent.

**Eviction is not purge.** A client MAY *voluntarily* delete local rows
it still holds authorization for — the windowed-sync retention policy of
§4.8. This is distinct from the revocation purge above along every axis:
its trigger is the client's own window shrink, never a server signal;
authorization is still held (the server is never told and tombstones
nothing); and it is legal **only when fused with unregistration** — a
client MUST NOT delete rows of a unit it keeps registered, because the
surviving cursor would then silently over-assert local possession
(§4.5 C1). Eviction matches rows by the **same** local-scope-column rule
as the purge (§5.6), **including its fail-closed clause**: with no local
mapping for a scope key, a client MUST NOT clear by approximation. A
narrowing echo on a registered unit still purges nothing; only the
§4.8 unregistration-fused eviction removes rows a client remains
authorized for. See §4.8 for the full contract (E1–E4, the outbox pin,
version-state disposal, and re-entry).

### 3.4 Write-path authorization

On every push operation:

1. The server resolves allowed scopes for the actor (same
   `resolveScopes`). The result is resolved at most once per
   request and memoized; resolvers MUST be stable within a request.
2. It selects the **authorization row**: for an operation targeting an
   existing row (upsert onto an existing row, or delete), the row **as
   currently stored** — never the pushed payload; for an insert (no
   existing row), the pushed payload plus the primary key. It extracts
   that row's scope values for every declared scope variable of the
   table (§3.1). An empty value, or a NULL in an owner-set variable ⇒
   deny; a NULL elsewhere leaves the variable without a value. A delete
   targeting an absent row has no authorization row: it is applied
   idempotently, emits no change, and performs no scope check (§6.2).
3. A write set **admits** the row when every variable of the set has a
   value in the row and that value is in the actor's allowed values for
   the variable, or the allowed values contain `'*'`. A variable without a
   value admits nothing, whatever the grant. An operation on an existing
   row is authorized when any write set admits the stored row. An insert
   is authorized only when the owner set admits the payload. Without the
   owner-set rule, an actor holding only another set could insert rows
   under an owner scope it holds no grant for (any `facility_id`) and
   plant data in a foreign owner's units. A holder of another set creates
   rows through a registered command whose per-request resolver grants
   the owner-set value for that call after the host validates the request
   (REMOTE.md §5.1). The same check applies to the parent of a declared reference
   (§6.11), every child a reference cascade reaches, a cached conflict on
   replay (§6.3), and a registered command's row reads.
4. Any denial rejects the operation with `sync.forbidden`
   (non-retryable) and rolls back the commit (§6.4). A throwing
   `resolveScopes` fails the whole request before any commit runs
   (§3.2 rule 3).
5. **Scope columns are immutable on update.** A present scope column on
   an upsert that targets an existing row MUST equal the stored value;
   a different value is `sync.invalid_request` and rolls back the commit
   (§6.4). A present scope column equal to the stored value applies as a
   no-op, and an absent scope column leaves it unchanged (§6.2). Clients
   cannot re-home a row across scopes by push; scope migration is
   server-emitted only (§2.2). A registered command's `rescope` mutation is
   that server-emitted path: the owner set MUST admit both the stored
   and the new scope values, it changes only scope columns, and it emits
   the delete/upsert pair. A holder of another set cannot move a row. The
   owner moves a row out of another set's units by rescoping that
   variable to NULL, which ends that set's reads and writes of the row.
   Scope columns are written only on insert and on an explicit
   `rescope`, where authorization covered exactly those values. A §6.7
   validator sets a server-owned scope column outside the owner set
   on insert only; the server discards a pushed value of such a column.

Rules 2 and 5 are load-bearing together: authorizing the pushed payload
instead of the stored row, or letting an update change a scope column,
each opens a cross-scope write hole.

### 3.5 Scope digest

Segments are bound to the effective scopes they were built for via the
**scope digest**: SHA-256 over the canonical JSON rendering (§11.2) of
the effective-scope map (keys sorted, values as sorted unique lists),
rendered as lowercase hex. Servers MUST recompute and compare digests on
segment download (§5.5); a digest mismatch is `sync.forbidden`. A
`segmentId` is the hash of the segment bytes (§5.1), so two scopes whose
rows encode to identical bytes produce one content address. The store
records every publication of that content address, and a download matches
when the recomputed digest belongs to a publication in the caller's own
partition and live `logEpoch` (§5.1, §5.5).

---

## 4. Subscriptions, cursors, pull

### 4.1 Units and the registration list

A **unit** is the subscription grain: a map from each requested scope
variable to exactly one value, for example `{ "campaign_id": "c1" }`. A
unit **covers** every table of the request's `schemaVersion` whose scope
patterns declare all of the unit's variables (§3.1). The server computes
the covered tables; no frame carries a table list. Several values of one
variable are several units. An application that wants only some of the
tables declaring a variable on a device gives those tables their own scope
variable.

**Unit id.** The `id` of a unit is the lowercase hex rendering of the first
16 bytes of SHA-256 over the canonical JSON (§11.2) of its scope map: 32
characters. Client and server derive it from the scope map; the `UNIT` frame
does not carry it. One scope map has exactly one id, so a registered id
never names a second intent.

**Registration list.** The client's units in **registration order**. The
server answers unit sections in that order (§1.6), so registration order is
the bootstrap priority order: a client that wants critical tables first
registers their units first. A client keeps a unit registered while at least
one local reference holds it: an explicit `subscribe` call or a window base
whose family contains it (§4.8). Two references to one scope map hold one
unit, and releasing one of them while the other remains changes nothing.

**Registration digest.** SHA-256 over the canonical JSON (§11.2) of the
array of the units' scope maps in registration order, carried as 32 raw
bytes. Both sides compute it byte for byte:

| Input | Canonical JSON | Result |
|---|---|---|
| unit A | `{"campaign_id":"c1"}` | id `47c583f8f997e2a55f46dc618c2f1969` |
| unit B | `{"ruleset_id":"r1"}` | id `2aa6ecebeab5fd23a8d13f806b28e4c6` |
| list `[A, B]` | `[{"campaign_id":"c1"},{"ruleset_id":"r1"}]` | digest `2d52a2d80eed610872ef7239611c9cf9d768a6bce24d222f2985b129d4c929bf` |
| empty list | `[]` | digest `4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945` |

**Traveling and referenced lists.** A pull either carries the registration
list as `UNIT` frames (§4.3) or refers to it by
`PULL_HEADER.registrationDigest` (§4.2). The list **travels** when the
request carries at least one `UNIT` frame, or when `registrationDigest` is
the empty list's digest, which carries the empty list. For a traveling list
the server computes the digest over the received units and fails the request
with `sync.invalid_subscription` (`details.reason = "registration_digest"`)
when it differs from `registrationDigest`. A traveling list replaces the list
the server stores for the client (§4.5) when the round completes; a unit
absent from it is unregistered. A request whose list does not travel changes
no registration.

The server answers a pull whose list does not travel with
`LIVE_START.status = unregistered` (§4.4) when it stores no list for the
client or when `registrationDigest` differs from the stored digest. That
response carries no unit section and no `COMMIT`, and the server ignores the
request's `PROGRESS` frames. The client sends its list in its next round and
starts that round at once.

A client sends its list in a pull when the list changed since the last
response it processed through `LIVE_END`, after an `unregistered` answer,
and after a §2.1 log reset. Every other pull refers to the list.

**Validation.** On every pull the server takes the effective list (the
traveling list, or the stored list a matching digest names), validates it
against the request's schema version, calls the resolver once (§3.2 rule 3)
and computes the effective scopes of every (unit, covered table) pair in
memory. A unit with an empty scope map, a requested `'*'` value (§3.2 rule
2), a variable no table declares, no covered table, or a scope map that
appears twice in the list fails the request with
`sync.invalid_subscription`. `maxSubscriptionsPerRequest` counts the `UNIT`
frames of a traveling list (§1.7).

**Live and catching-up units.** A registered unit is **live** or **catching
up**. A live unit's changes are covered by the replica cursor (§4.5). A
catching-up unit is **bootstrapping** while it holds cursor `-1` or a §4.7
resume token, and **post-bootstrap** while it holds a cursor `P ≥ 0` and no
token. A pull names every catching-up unit in exactly one `PROGRESS` frame
(§4.3); a registered unit without one is live. The request is authoritative
for these states: the server takes them from the request, and its own record
(§4.5) serves realtime registration and pruning only. A `PROGRESS` id that
names no unit of the effective list, or that appears twice, fails the request
with `sync.invalid_subscription`. A newly registered unit is catching up with
cursor `-1`.

**Client state.** A client persists, per unit: the scope map, the status
(`active`, `revoked` or `failed`) and reason code, whether it is live, the
cursor and resume token while it catches up, its restriction while it holds
one (§7.4.3: the kept cursor and the tables to bootstrap), the tables that
received a segment in the current bootstrap (§5.6), and the last echo of each
covered table (§4.4). Per replica it persists the replica cursor (§4.5) and the last
`LIVE_END.echoDigest`. Registering a scope map that is already registered
and active changes nothing and keeps all of this state.

### 4.2 `PULL_HEADER` frame

| Field | Type | Semantics |
|---|---|---|
| `limitCommits` | `i32` | Max changes across the commits of one live section. Server clamps to [1, 1000]; `0` = server default (1000) |
| `limitSnapshotRows` | `i32` | Bootstrap page size in rows. Server clamps to [1, 50000]; `0` = default (1000) |
| `maxSnapshotPages` | `i32` | Max bootstrap pages materialized per unit section. Server clamps to [1, 50]; `0` = default (4) |
| `accept` | `u8` bitmask | Segment delivery capabilities: bit 0 = inline rows segments, bit 1 = external rows segments, bit 2 = sqlite segments, bit 3 = signed URLs; bits 4–7 MUST be 0 (a set unknown bit is a decode error). A client MUST set at least bits 0 and 1 (rows support is mandatory) |
| `cursor` | `i64` | The replica cursor (§4.5); `-1` when no unit is live. A value below `-1` is a decode error |
| `registrationDigest` | `bytes` | The digest of the client's registration list (§4.1). Exactly 32 bytes; any other length is a decode error |
| `echoDigest` | `bytes` | The `echoDigest` of the last `LIVE_END` the client processed in a pull response (§4.4); empty before the first. A length other than 0 or 32 is a decode error |

The clamp is silent (the
response reflects the clamped behavior, not an error). **Deliberately,**
`limitCommits` counts *changes*, not commits — bounding the number of
commits scanned would leave response size unbounded for large commits. The limit is where the server stops adding
further commits; a single commit whose own change count exceeds it is
still delivered whole and alone (commits are never split, §4.5).

**Rows acceptance is enforced.** A `PULL_HEADER` whose `accept` has
neither bit 0 nor bit 1 set MUST be rejected as request validation with
`sync.invalid_request` (this specifies the behavior §1.7 assigns to the
server). Bit 0 without bit 1 means the server delivers every rows
segment **inline**, regardless of the §5.7 size guidance — the SHOULD
yields to the client's declared capability. Bit 1 without bit 0 means
every rows segment is delivered as a `SEGMENT_REF`.

**Client baseline.** A client that implements no optional segment
capability sends `accept = 0b0011` (inline + external rows). The
reference clients advertise bit 2 in addition (`0b0111`) whenever their
database backend can import sqlite images (§5.3) and a segment
downloader is configured, and bit 3 in addition whenever that
downloader exposes a direct URL fetch (§5.4) — the premier path is the
default wherever it is possible, per §0. The mask is also a client-side contract: a
client MUST reject a `SEGMENT_REF` whose `mediaType` it did not
advertise (fail loud as `sync.invalid_request`, aborting per §1.4
rule 5) rather than skip or guess — a server that ignores the mask is
broken, and silently dropping a bootstrap segment would corrupt the
snapshot.

### 4.3 `UNIT` and `PROGRESS` frames

**`UNIT`** (`0x04`), one per unit of a traveling list, in registration
order:

| Field | Type | Semantics |
|---|---|---|
| `scopes` | `map` of `str` → `str` | The unit's scope map: one value per requested variable (§4.1) |

**`PROGRESS`** (`0x06`), one per catching-up unit, in registration order:

| Field | Type | Semantics |
|---|---|---|
| `id` | `str` | The unit id (§4.1): 32 lowercase hex characters; any other value is a decode error |
| `cursor` | `i64` | `-1` for a unit without a cursor, the §4.7 pin while a resume token is held, otherwise the unit's cursor `P`. A value below `-1` is a decode error |
| `bootstrapState` | `opt(json)` | The resume token of the unit's last `SUB_END`, round-tripped **unchanged and uninspected** (§4.7) |

**`RESTRICT`** (`0x07`), at most one, immediately after the `PROGRESS` frame
of a unit that holds a **restriction** (§7.4.3): the unit bootstraps only the
listed tables and joins at the kept cursor (§4.7).

| Field | Type | Semantics |
|---|---|---|
| `cursor` | `i64` | The kept cursor `C`: the cursor through which the unit's other covered tables hold every change (§4.5). A value below `0` is a decode error |
| `tables` | `list(str)` | The tables to bootstrap, in ascending code-unit order, each at most once, at least one. An empty list, a table out of order or repeated, or an empty name is a decode error |

`RESTRICT` belongs to the `PROGRESS` frame it follows. A `RESTRICT` frame
that does not immediately follow a `PROGRESS` frame is a decode error. A
server MUST fail the request with `sync.invalid_subscription`
(`details.reason = "restrict_tables"`) when a listed table is not a covered
table of the unit or when the list names every covered table.

A server that predates `RESTRICT` skips it as an unknown frame (§1.2 rule 2)
and serves the unit by its `PROGRESS` frame alone. A client therefore sends a
restricted unit's `PROGRESS` with cursor `-1` until its first bootstrap
section, so such a server answers it with a whole bootstrap (§4.7), and the
client applies that bootstrap through the ordinary rules (§5.6).

### 4.4 Section frames

A response answers a pull with **unit sections** (`SUB_START`, segment
frames, `SUB_END`) followed by one **live section** (`LIVE_START`, `COMMIT`
frames, `LIVE_END`), §1.6.

**Which units get a section.** The server emits a unit section, in
registration order, for:

1. every unit of the effective list when the list traveled or when
   `PULL_HEADER.echoDigest` differs from the echo digest the server computes
   for this request (below);
2. every bootstrapping unit;
3. every unit the server answers `revoked` or `reset`.

A post-bootstrap or live unit outside these cases has no section; the live
section carries its progress.

**`SUB_START`:**

| Field | Type | Semantics |
|---|---|---|
| `id` | `str` | The unit id (§4.1): 32 lowercase hex characters; any other value is a decode error |
| `status` | `u8` | `1` = `active`, `2` = `revoked` (§3.3), `3` = `reset` (§4.6) |
| `reasonCode` | `str` | Empty for `active`; `sync.scope_revoked` for `revoked`; `sync.cursor_expired` for `reset` |
| `bootstrap` | `bool` | True iff this section delivers bootstrap segments for the unit |
| `fenced` | `u32` count × fenced record | The unit's **echo** (below). Empty when `status` is not `active` |

Fenced record:

| Field | Type | Semantics |
|---|---|---|
| `table` | `str` | A covered table |
| `status` | `u8` | `1` = `active`, `2` = `revoked`: the §3.2 rule 4 wildcard fence revoked this (unit, table) pair (§3.3) |
| `scopes` | `map` of `str` → `list(str)` | The effective lists of the variables the wildcard fence added for this table; empty when `status` is `revoked` |

Fenced records appear in ascending code-unit order of `table`, each table at
most once; a record out of order or repeated is a decode error.

**Echo.** For an active unit the effective value of each unit variable on
every covered table equals the requested value: a value outside the allowed
list revokes the unit (§3.2 rule 5). The echo therefore lists only the
covered tables where the wildcard fence added variables or revoked the pair.
The effective scopes of an active (unit, table) pair are the unit's scope
map, each value as a one-element list, plus the pair's fenced `scopes` when
the table has a fenced record. The client persists the echo per covered
table when it processes the unit's `SUB_END`.

**Echo digest.** SHA-256 over the canonical JSON (§11.2) of the array, in
registration order, of one object per unit of the effective list:
`{"fenced":[…],"id":"<id>","status":"active"|"revoked"}`, where each fenced
entry renders as `{"scopes":{…},"status":"active"|"revoked","table":"<t>"}`
in the order of the fenced records. Only the server computes the echo
digest; a client stores and returns it without inspection. Two echo digests
are equal exactly when the server would emit identical echoes for every unit.
A unit the server answers with `reset` enters the digest with the status it
has after the reset, `active` or `revoked`; `reset` is a section status and
never a digest value.

**`SUB_END`:**

| Field | Type | Semantics |
|---|---|---|
| `nextCursor` | `i64` | For a bootstrap section, the unit's join cursor (§4.7). Otherwise the cursor the request held for the unit: its `PROGRESS` cursor, or `PULL_HEADER.cursor` for a live unit |
| `bootstrapState` | `opt(json)` | Present iff the unit's bootstrap is incomplete; round-trip it in the next `PROGRESS`. Absent = bootstrap complete (or not bootstrapping) |

The client persists a unit's `nextCursor`, `bootstrapState` and echo only on
processing its `SUB_END` (§1.4), and only into a unit that is still
registered. A section for a unit the app unregistered while the round was in
flight (`unsubscribe`, a window shrink) is skipped: its `SUB_END` never
re-registers the unit. A unit the app released and registered again before
the section's `SUB_END` is registered when the client processes it, so the
section applies to the new registration.

**`UNIT_EXTENT`** (`0x1E`) states how many rows a unit's bootstrap
delivers. It appears at most once per unit section, as the frame immediately
after a `SUB_START` whose `status` is `active` and whose `bootstrap` is true;
any other position is a decode error.

| Field | Type | Semantics |
|---|---|---|
| `rowsTotal` | `i64` | The rows of the unit's bootstrap, counted when the bootstrap took its pin (§4.7). A negative value is a decode error |
| `rowsDone` | `i64` | The rows the bootstrap delivered in its earlier sections. A negative value is a decode error |

A row counts once per segment that carries it: a rows segment counts its row
records, a sqlite image its `rowCount` (§5.4). The server emits the frame in
every section of a bootstrap it counted at the pin, and in no other section
(§4.7). `UNIT_EXTENT` is a frame of its own, so a client that predates it
skips it as an unknown frame (§1.2, §9). A client MUST accept a bootstrap
section without it and then reports no unit total (§7.7). The frame carries
no byte count: the server learns a segment's size only when it encodes or
builds the segment.

**`LIVE_START`** (`0x1C`):

| Field | Type | Semantics |
|---|---|---|
| `status` | `u8` | `1` = `active`, `3` = `reset` (§4.6), `4` = `unregistered` (§4.1) |
| `reasonCode` | `str` | `sync.cursor_expired` for `reset`; empty otherwise |

**`LIVE_END`** (`0x1D`):

| Field | Type | Semantics |
|---|---|---|
| `throughSeq` | `i64` | For `active`, the highest `commitSeq` through which the live section is complete (§4.5); `-1` for `reset` and `unregistered` |
| `echoDigest` | `bytes` | The echo digest of this request (above); empty for `unregistered` and in realtime deltas (§8.2). A length other than 0 or 32 is a decode error |

### 4.5 The replica cursor and the live section

The **replica cursor** `R` is the one cursor a replica holds for all of its
live units. The request carries it in `PULL_HEADER.cursor`.

**Invariant C1 (replica cursor).** For `R ≥ 0`, the replica has applied
every change with `commitSeq ≤ R` whose stored scopes match the effective
scopes of an active (unit, table) pair of a live unit. A replica with no
live unit holds `R = -1`.

**Invariant C2 (post-bootstrap cursor).** For a post-bootstrap unit with
cursor `P`, the replica reflects every change with `commitSeq ≤ P` that
matches one of the unit's active pairs, through the unit's bootstrap
segments (which hold rows at least as new as its pin, §4.7) and the live
sections applied since.

**Server rules a decoder does not check.** `SUB_START.fenced` is empty when
the unit's status is not `active`, and `LIVE_END` carries `throughSeq = -1`
for `reset` and `unregistered` and an empty `echoDigest` for `unregistered`
(§4.4). A server MUST emit these values. A decoder accepts a frame that
breaks them, and a client ignores `fenced` and `throughSeq` in those cases.

**Section order.** A response carries `COMMIT` frames only between
`LIVE_START` and `LIVE_END`. A `COMMIT` frame outside the live section, a
`LIVE_END` without a preceding `LIVE_START`, a second live section, and a
`PUSH_RESULT` frame after any unit or live section are decode errors, as are
a segment frame or a `SUB_START` inside or after the live section (§1.6).

**The scan set.** A pull whose live status is `active` scans the log for:
every live unit with lower bound `R`; every post-bootstrap unit that the
server does not answer `reset` or `revoked`, with lower bound `P`; and every
unit whose bootstrap completes in this response, with lower bound its join
cursor (§4.7). `L` is the lowest of these bounds. A bootstrapping unit is outside
the scan and does not hold back `R`.

**The live section.** It returns, oldest first, every commit with
`L < commitSeq ≤ T` that carries at least one change matching the scan set,
one `COMMIT` frame per commit. A change of table `t` matches when some unit
of the scan set covers `t`, its pair for `t` is active, the change's stored
scopes match the pair's effective scopes, and `commitSeq` exceeds both that
unit's lower bound and the table horizon of `t` (§4.6). A `COMMIT` frame holds every matching change of its
commit once, in the commit's change order, across tables; the frame's table
dictionary carries every table it names. `T` is `maxCommitSeq` read at the
start of the pull, or, when a budget cut the section, the `commitSeq` of the
last delivered commit (`limitCommits`) or of the last commit the scan passed
(the live byte budget, §4.6). With an empty scan set the section
carries no commit and `T = maxCommitSeq`. `LIVE_END.throughSeq = T`.

**`COMMIT` frame payload** (one frame per commit):

| Field | Type | Semantics |
|---|---|---|
| `commitSeq` | `i64` | |
| `createdAtMs` | `i64` | Server commit time |
| `actorId` | `str` | Pushing actor |
| `tables` | `list(str)` | Frame-local table dictionary |
| `changes` | `u32` count × change record | |

Change record:

| Field | Type | Semantics |
|---|---|---|
| `tableIndex` | `u16` | Index into `tables`; out of range is a decode error |
| `rowId` | `str` | |
| `op` | `u8` | `1` = upsert, `2` = delete |
| `rowVersion` | `i64` | The row's `server_version` after the write (§2.2): for an upsert the written row's, for a delete the version its tombstone records. A value below 1 is a decode error |
| `scopes` | `map` of `str` → `str` | Stored scopes (§3.1) |
| `row` | `opt(bytes)` | Present for upsert: the row encoded with the generated row codec (§2.4) for the response's schema version. Absent for delete |

Frames are self-contained (dictionary per frame, no cross-frame state) so
a streaming reader can apply commit-by-commit — one representation,
no cross-frame dictionaries, with transport compression absorbing the
repetition.

**Join rule J.** After processing `LIVE_END`, the client computes
`R* = max(R, T)`. Every post-bootstrap unit of the scan set takes the cursor
`max(P, T)` and becomes live iff `max(P, T) ≥ R*`; it then drops its cursor.
The replica cursor becomes `R*` when at least one unit is live and `-1`
otherwise. The server applies the same rule when it writes the client
record. A unit joins in every response whose section was not cut (`T` is
then at least every bound); a unit with `P < R` whose section was cut below
`R` stays catching up and joins in a later round. A `reset` or
`unregistered` live section joins no unit and changes no cursor beyond the
§4.6 reset.

**No change is lost across a join.** A joining unit with `P ≤ T` held every
change through `P` (C2) and received every matching change in `(P, T]`, so
it holds every change through `T = R*`. A joining unit with `P > T` holds
every change through `P ≥ R*`. A live unit held every change through `R` and
received every matching change in `(R, T]`. C1 therefore holds for `R*`.

**Version guard.** The client applies a change of a live section, of a
realtime delta (§8.2) and a segment row (§5.6) only when its version exceeds
the `server_version` of the local row: an upsert or a delete at an equal or
lower version is skipped, and a delete of an absent row is a no-op. An
optimistic row the server never confirmed holds no server version (§7.1) and
takes every change. A row's versions increase strictly across its writes and
incarnations (§2.2), so the newest state the replica received survives in
any delivery order, and applying a change, a segment block or a delta a
second time changes nothing.

**No state is lost to delivery order.** Units reach a row through scans with
different lower bounds, so one unit can deliver a change older than one
another unit already delivered. The guard skips an older upsert or delete
of a row the replica holds. The client keeps no version for a deleted row,
so an older upsert of a row a delete removed re-creates it. That upsert came
from the scan of a unit whose pair matched the row at that version, and every
later write of the row matches the same pair until a write takes the row out
of it: a delete carries the row's stored scopes, and a scope move's delete
half carries the old ones. The same scan therefore carries the write that
removes the row again, at a higher version, before the unit's cursor passes
it. Within an uncut live section that happens in the same response; a cut
section shows the row until a later round of the scan reaches the removing
write.

**Client application.** The client applies a change of a live section only
when it matches the persisted echo of a unit that is still registered and
live, post-bootstrap, or completed its bootstrap in this response; it skips
every other change of the frame. A change for a unit the app unregistered
while the round was in flight therefore never re-creates its rows. A change
that passes this rule then goes through the version guard.

**Cursor advancement.** `T` advances even when no change in `(L, T]`
matches, which makes a quiet replica cheap: its pull carries no `UNIT`
frame, its response carries `LIVE_START`, `LIVE_END` and nothing between
them. The client observes a cut section only implicitly by pulling again;
there is no `hasMore` flag. Clients SHOULD pull again immediately whenever
a response contained commits.

**Order of work.** The server reads `maxCommitSeq`, `horizonSeq` and the
table horizons once,
resolves the effective list (§4.1), decides the live status and each
catching-up unit's status (§4.6, §4.7), plans every unit section including
whether its bootstrap completes, reads and buffers the live section, then
rechecks `horizonSeq` and the table horizons (§4.6) before it emits the first
unit section.

**The client record.** The server persists per (partition, `clientId`): the
actor binding, the accepted wire version, the stored registration list
(scope maps in registration order) and its digest, the schema version of its
latest completed round, the ids of the units still catching up after the
last completed round, the **record cursor** with its timestamp, and the
round outcome below. At the end of a completed pull the server writes the
list and digest only when the list traveled, and always writes the
catching-up ids and the record cursor: the lowest of `R*` when a unit is
live, the cursor of every post-bootstrap unit still catching up, and the join
cursor of every bootstrapping unit that holds one (§4.7); `-1` when none
exists. A restricted bootstrap therefore holds the horizon at its kept cursor
from its first section on. A pull
answered `unregistered` writes only the round outcome. The record cursor
feeds the retention watermark (§4.6) and realtime (§8.1, §8.2).

The same record carries the client's last round outcome: the time of its last
round (`lastRoundAtMs`), the catalog code when that round failed
(`lastErrorCode`, absent after a success), and the number of rounds failed in a
row (`consecutiveFailures`, absent at zero). A server that fails a round after
the request decodes MUST increment the streak and set the code and time on the
existing record, for a thrown error and for an in-band `ERROR` alike, on HTTP
and on a socket round. A round that completes MUST clear the streak and code in
the same write that stores the cursor. A failed round MUST NOT change the
cursor or the timestamp that feeds the retention watermark, MUST NOT create a
record, and MUST NOT touch a record bound to a different actor. A request that
carries `ROUND_FAILURE` (§1.5) records the reported code as a failed round on
the existing record before the round runs, with the same rules, and the
completion of that round MUST leave the reported code and streak in place; the
next request without `ROUND_FAILURE` clears them as a completed round does. A
streak therefore counts the reports the server received; a failed round whose
next request never reaches the server adds nothing. A failure of the
outcome write is reported to the host's error handler and never replaces the
round's own outcome. A catalog error (`SyncError`) does not reach the host's
`onError` handler, which only receives exceptions outside the catalog; this
record and the `request.handled` event (§ events seam) are where such a failure
is visible.

### 4.6 The pruning horizon

Servers prune the commit log. The contract:

- **`horizonSeq`** (per partition): every commit with
  `commitSeq ≤ horizonSeq` may have been deleted. `horizonSeq` starts
  at 0.
- A server MUST NOT advance `horizonSeq` past the lowest record cursor
  (§4.5) of the active clients, where "active" means clients whose record
  cursor was updated within the **active window** (default 14 days); a
  record cursor of `-1` holds nothing and does not count. A server MAY
  force-advance past commits older than the **age force limit** (default 30
  days) regardless of laggard cursors. A server MUST always retain at least
  the newest **1000** commits. (Hosts may raise any of the defaults.)
- **Table horizon.** A re-key (§3.1) takes a commit sequence number of its
  own. In the upgrade transaction the storage raises `maxCommitSeq` of every
  partition by one, writes no commit under the new value, and records that
  value as the **table horizon** of every table the bump re-keys, per
  partition. The changes of a table logged at or below its table horizon are
  never served. A table without a recorded table horizon has `horizonSeq` as
  its table horizon, and a recorded one never counts below `horizonSeq`; the
  pruning pass that advances `horizonSeq` to or past a recorded table horizon
  deletes it. A re-key leaves `horizonSeq` unchanged. The re-key takes its
  own sequence number because a replica whose cursor equals `maxCommitSeq`
  at the bump holds the table's rows under the previous patterns: with the
  table horizon at the previous `maxCommitSeq`, its cursor would equal the
  pin of a bootstrap completed after the bump, and no rule could tell the
  two apart.
- **Replica reset.** A pull with a live unit and `R < horizonSeq` (including
  `R = -1`), or with `R > maxCommitSeq` (corrupt client state), cannot be
  answered from the log. The server MUST answer `LIVE_START.status = reset`
  with `reasonCode = "sync.cursor_expired"`, no `COMMIT` and
  `LIVE_END.throughSeq = -1`. On `reset` the client MUST move every live unit
  to catching up with cursor `-1` and set `R = -1`; post-bootstrap units keep
  their cursors, and the next round bootstraps every reset unit (§4.7).
- **Unit reset.** A post-bootstrap unit with `0 ≤ P < horizonSeq`, a
  post-bootstrap unit whose `P` lies below the table horizon of a table of
  one of its active pairs (§3.2), and, when the live section is not answered
  `reset`, a live unit whose `R` lies below such a table horizon get
  `SUB_START.status = reset` with `reasonCode = "sync.cursor_expired"`, no
  segments, and the request cursor echoed in `SUB_END`. On `reset` the
  client MUST discard the unit's cursor, resume token and first-page record
  and send cursor `-1` next; a live unit answered `reset` leaves the live
  units, and the replica cursor stays with the others. It keeps the unit's
  persisted echo: a revocation or eviction before the next bootstrap
  completes still matches the rows the unit held. A re-key therefore resets
  exactly the units that cover the re-keyed table.
- **Restricted unit reset.** A unit whose `RESTRICT` (§4.3) carries a kept
  cursor `C` with `C < horizonSeq` or `C > maxCommitSeq`, or with `C` below
  the table horizon of a table of one of its active pairs outside the
  `RESTRICT` tables, cannot join at `C` (§4.7). The server answers it
  `SUB_START.status = reset` with `reasonCode = "sync.cursor_expired"`, no
  segments and its `PROGRESS` cursor echoed in `SUB_END`, before and at the
  horizon recheck below. On that `reset` the client discards the restriction
  together with the state the unit reset above discards; the next round
  bootstraps the whole unit. A `RESTRICT` table whose table horizon lies
  above `C` does not reset the unit: its snapshot is read at a pin at or
  above the table horizon (§4.7), and the scan serves the table only above
  its table horizon (§4.5).
- A reset unit SHOULD keep its local rows until bootstrap application
  replaces them (§5.6): `reset` is a staleness signal, not a purge signal;
  only `revoked` purges (§3.3).
- **Live byte budget.** A server MAY bound the stored bytes (payload, row
  id, scopes) of the changes it loads for one live section; the reference
  server's `maxLiveSectionBytes` defaults to 16 MiB. It sizes candidate
  commits before it loads any payload, counting for a unit the changes of a
  covered table whose stored scopes carry every value of the unit's scope
  map. The section stops before the commit that would pass the budget,
  which cuts it (§4.5). A commit whose sized changes pass the budget on
  their own cannot be served from the log: the server removes units from
  the scan set, those whose scope maps reach the most of the commit's bytes
  first, until the rest fits. A unit the commit does not reach is never
  removed. Every removed unit, live, post-bootstrap or completing, gets the
  unit reset above: `SUB_START.status = reset` with
  `reasonCode = "sync.cursor_expired"` and the client rules above. The
  server then reads the section again for the units that remain, and the
  live section stays `active`. A reset unit bootstraps at a pin at or
  above the commit, so the commit never reaches it through the log.
- **Tombstones** (§2.2) prune in the same pass: a pruning run deletes every
  tombstone with `commit_seq ≤ horizonSeq`. Beyond the horizon the delete
  precedence rule of §6.2 no longer sees the delete, and the ordinary insert
  rule applies. Retention defaults therefore bound how long a delete beats a
  concurrent unversioned upsert. Pruning leaves the delete floor (§2.2) in
  place, so a row recreated after its tombstone is pruned still starts above
  every version of its previous incarnation.
- Compaction (dropping superseded intermediate changes for the same
  (table, rowId, scope) older than a host-configured full-history window)
  is allowed and invisible to correct clients: any replica whose cursors are
  at or above the horizon still converges, because the latest change per
  row survives compaction. Normative rule: compaction MUST preserve, for
  every row, the change that a fresh scan from any cursor ≥ horizonSeq
  would need to converge.

A pull MUST read its live section and then recheck the horizon before it
emits the first unit section (§4.5). A post-bootstrap unit whose cursor lies
below the rechecked horizon is answered `reset` and leaves the scan set; when
`R` lies below it, the live section is answered `reset`. The recheck applies
the rechecked table horizons by the unit reset rules above. A table horizon
that rose during the round also resets a completing restricted bootstrap
whose `RESTRICT` tables include the table, because its segments were read
before the re-key. The server MUST NOT
emit an active section followed by a non-retryable cursor-expiry error. Once
the live section is buffered and continuity is verified, later pruning cannot
remove its frames.

**No change at or below a table horizon is served.** Take a table `t` with
table horizon `H`. A live unit, a post-bootstrap unit, and a restricted
bootstrap whose `RESTRICT` tables exclude `t`, each with an active pair for
`t`, hold a lower bound of at least `H` or are answered `reset`. A whole
bootstrap pins at `maxCommitSeq ≥ H`, and a resume token pinned below `H`
restarts (§4.7), so a whole bootstrap joins at or above `H`. A restricted
bootstrap over `t` reads `t` at a pin of at least `H`, and the scan serves
`t` only above `H` (§4.5). A realtime delta (§8.2) carries one commit
written after the re-key. No commit carries `H`, so the first commit after
the re-key is not adjacent to a connection whose cursor lies below `H`; the
connection receives `catchup-required` and the client pulls. The scope pin
of the sqlite lane never lies below `H` (§4.7), so no image read before the
re-key is reused after it. The re-key therefore needs no `horizonSeq` raise,
and pruning removes the table's earlier log on its ordinary schedule.

Pruning MUST capture the partition log epoch before reading retention inputs.
The storage operation `pruneCommitsThrough(partition, { logEpoch, throughSeq })`
MUST verify that epoch, advance the horizon to the greater of its current value
and `throughSeq`, and delete commit/change/scope-index records and table
horizons (above) through that horizon in one transaction. It returns `previousHorizonSeq`, `horizonSeq`, and
`removedCommits` from that transaction. Concurrent passes cannot lower the
horizon. Retry the operation even when the horizon does not advance, so older
incomplete cleanup can finish. Application rows and durable reactions survive
pruning. Idempotency results survive pruning; only the per-outbox watermark
(§6.3.2) deletes them.

Pruning and restore rotation MUST serialize. An epoch mismatch rejects the
operation before any deletion; the host must recompute retention inputs.
Unregistered partitions cannot be pruned. SQLite uses its storage transaction
queue; Postgres holds the partition lock on one connection; D1 performs all
steps in one atomic batch under the existing partition coordinator. A failure
rolls back both the horizon and deletions. A lost reply after commit leaves a
safe, repeatable cleanup operation.

#### 4.6.1 Scope-value erasure

Erasure removes one scope binding (`variable`, `value`) from one partition:
every row whose stored scope binds `variable` to `value`, the upsert change
records whose scopes carry that binding, and the blob bytes those rows were
the last to reference. It is a host operation (`eraseScopeValue` in the
reference server), never a wire request. The host revokes the binding from
every actor before it erases; an actor still authorized for the binding can
write new rows into it, and a later erasure step removes them again.

Erasure runs in budgeted steps; the host repeats the step until it reports
`done`. A step does exactly one of the following:

1. **Live rows.** While rows of the binding exist, the step deletes up to
   `maxRows` of them in one commit applied through the ordinary push path
   (§6.4): partition lock, delete records, tombstones (§2.2), blob
   reference index (§5.9.4), and realtime notification (§8.2). The step
   re-reads each row under the partition lock and skips a row that no
   longer carries the binding. The commit carries no scope check and no host
   validators (§6.7). Its delete changes carry the binding, so clients
   holding the rows delete them on their next pull, and the binding's latest
   scoped change, which pins the sqlite-lane bootstrap (§4.7), moves past
   every segment built before the erasure.
   After the commit, the step rechecks references under the partition write
   lock and holds it through deletion of each blob that no row references.
   A step without a blob store reports no deleted blobs.
2. **History.** Once no row of the binding is left, the step removes, under
   the partition write lock, up to `maxRows` upsert change records per table
   at or below the current `maxCommitSeq` whose scopes bind `variable` to
   `value`, and then the change scope index entries (§3.1) of the binding
   whose commit holds no change of the binding any more. It then removes
   the conflicting row's payload (`serverRow`) from up to `maxRows` stored
   conflict results (§6.3) of the table whose conflict authorization scopes
   bind `variable` to `value`; a replay of such a result carries an empty
   `serverRow`. Clients expose an empty row map for this result. A replay
   through a schema window that lacks the conflict's table carries an empty
   `serverRow` and an empty conflict bitmap. The log keeps delete change
   records for clients whose cursors precede the erasure. The step reports
   `done` when it removed nothing.

An incremental pull from any cursor at or above the horizon after a finished
erasure returns no upsert payload of the binding, and a bootstrap of the
binding returns no rows. Delete change records, tombstones, and commit
metadata (actor id, client id, timestamps) carry row ids and actor ids, no row
payload; they leave with the §4.6 pruning horizon. Idempotency results
survive pruning (§4.6) and keep row ids, actor ids and conflict versions
after the history step. On D1, erasure runs on the partition's coordinator,
like pruning.

### 4.7 Bootstrap state machine

A catching-up unit **bootstraps** when any of: its `PROGRESS` is followed by a
`RESTRICT` frame (a restricted bootstrap, below); its `PROGRESS` carries a
`bootstrapState` token (a resume; this keeps a part-way bootstrap in
bootstrap mode, since its cursor already equals the pin); its cursor is
`-1`; its cursor is above `maxCommitSeq` (a client from the future, treated
as corrupt state); or the server has declared its log discontinuous
(host-initiated resync). A unit whose cursor lies below `horizonSeq`, or
below the table horizon of a table of one of its active pairs, first takes
the §4.6 `reset` round trip.

Bootstrap is **resumable, pinned, and paged**:

- On start, the server pins `asOfCommitSeq = maxCommitSeq` and computes the
  unit's **bootstrap tables**: its covered tables in the handler-declared
  bootstrap order (parents before children, so foreign keys apply cleanly),
  restricted to the `RESTRICT` tables when the unit has that frame. The
  unit's **pin** is that `asOfCommitSeq`. Its **join cursor** is the pin for
  a whole bootstrap and the `RESTRICT` cursor for a restricted one.
- A table eligible for the sqlite lane (§5.3: the client advertised
  `accept` bit 2 and the table has no encrypted column) is served at its
  **scope pin** when the bootstrap reaches the table's start: the newest
  commit whose changes to the table carry every value of the unit's scope
  map in the inverted change-scope index, raised to the table's horizon
  (§4.6) and capped at `maxCommitSeq`. A change the unit receives for the table carries all of
  the unit's values in its stored scopes (§3.1), and so does each half of a
  scope move that takes a row into or out of the unit, whichever variable
  moves (§2.2: the delete under the old scopes, the upsert under the new). No
  such change lies in `(scope pin, maxCommitSeq]`, so the snapshot at the
  scope pin is the table's snapshot at `maxCommitSeq`. The index records
  values per commit and table, so a commit whose changes carry the values
  only jointly also moves the pin; that costs a stored image's reuse and
  never a row. The scope pin keeps a stored image's reuse key (§5.3) stable
  across commits outside the scope, including commits that share one of a
  multi-variable unit's values. A storage reads it with one index seek per
  key and per jump between the keys' ranges, never a scan of the commits
  above it. The server
  computes the scope pin at every sqlite-lane table start, and again when a
  pull resumes a table between two of its range images (§5.3); a resume
  token's `asOfCommitSeq` never becomes an image reuse key.
- The resume token (`SUB_END.bootstrapState`) is a JSON document with the
  shape `{ "asOfCommitSeq": i, "tables": [..], "tableIndex": i,
  "rowCursor": string|null, "image"?: true, "rowsTotal"?: i,
  "rowsDone"?: i }`. `image` is present only
  when `rowCursor` is not null and the table continues with its next range
  image (§5.3). `rowsTotal` and `rowsDone` are non-negative integers,
  present together or not at all (the extent, below). **Clients MUST treat it as opaque** and
  round-trip it byte-for-byte; only servers interpret it. (The shape is
  specified so vectors and tooling can render it, not for clients.)
- Each pull continues from (`tableIndex`, `rowCursor`), emitting up to
  `maxSnapshotPages` pages of up to `limitSnapshotRows` rows as segments
  (§5) in the unit's section, moving to the next table when one is
  exhausted, then returns the advanced resume token, or omits it when every
  table is   exhausted, which is the completion signal. A table on the sqlite lane
  (§5.3) is served as range images in row order, each counting as one
  page: the image lane starts only at the table's start (null row cursor),
  and after a range image the token's `rowCursor` is the last row id the
  image holds, with `image` set. Every covered table
  delivers at least one segment, an empty rows segment for a table with no
  matching row, so its first-page clear runs (§5.6).
- A segment's `asOfCommitSeq` (§5.4) is the unit's pin for a rows segment
  and the table's scope pin for a sqlite image. A resumed pull recomputes
  the scope pin, so a change that reaches the scope between two pulls of one
  table's ranges serves the remaining ranges at the newer scope pin. Each
  range holds the snapshot at its own scope pin, and the live section after
  the unit's pin delivers every change in between (§4.5).
- If a resumed `asOfCommitSeq` lies below `horizonSeq` or below the table
  horizon of one of the unit's bootstrap tables (§4.6), the server MUST
  restart the bootstrap from scratch (fresh pin) rather than resume across
  pruned history or across a re-key.
- A `bootstrapState` that does not parse as the shape above, whose
  `asOfCommitSeq` is not an integer in `[0, maxCommitSeq]`, whose
  `tableIndex` is not an index into `tables`, whose `tables` differ from
  the unit's bootstrap tables, or, for a restricted bootstrap, whose
  `asOfCommitSeq` lies below the `RESTRICT` cursor, MUST be handled the
  same way:
  silently restart the bootstrap with a fresh pin. A present token keeps the
  unit bootstrapping even when its cursor lies in
  `[horizonSeq, maxCommitSeq]`. An unusable resume token is never a request
  error: clients round-trip the token opaquely, so a bad token means corrupt
  client state, and bootstrap is self-healing by construction (a fresh
  bootstrap always converges).
- **Every** bootstrap section, complete or not, sets
  `SUB_END.nextCursor` to the unit's join cursor. A resuming client therefore
  presents `cursor` = join cursor plus the round-tripped resume token; the
  token, not the cursor, marks the unit as still bootstrapping. The record
  cursor (§4.5) holds the pruning horizon at the join cursor.
- On completion (`bootstrapState` omitted) the unit is post-bootstrap with
  `P` = its join cursor and enters the scan set of the same response (§4.5).
  Nothing is lost between the pin and the join: the live section delivers
  the unit's changes after the pin. A sqlite image whose scope pin lies
  below the unit's pin already holds the table's state at `maxCommitSeq`; for
  one whose scope pin lies above it, the live section delivers changes the
  image already holds, and the version guard skips them (§4.5).

**Restricted bootstrap.** A schema bump keeps a unit's rows of the tables
whose generation is unchanged and its kept cursor `C` (§7.4.3), and the
unit bootstraps only its other covered tables. Its sections deliver segments
for the bootstrap tables only; the snapshot holds every row of those tables
in the unit's scope at the pin `S ≥ C`, by the rules above. On completion
the unit holds `P = C` and the scan from `C` delivers every matching
change of every covered table in `(C, T]` (§4.5). The kept tables held every
change through `C` before the bump (C1 for a live unit, C2 for a
post-bootstrap one), so they hold every change through `T` after the scan
and no kept row is lost. A bootstrap table was dropped and recreated empty
at the bump (§7.4.3), so its rows are exactly the snapshot, which holds no
row deleted at or before `S`; the scan then re-delivers the changes in
`(C, S]`, and the version guard (§4.5) skips each one the snapshot already
holds. A delete in `(C, S]` finds no row, or a row at a newer version, and
changes nothing. An upsert in `(C, S]` of a row a later write removed
re-creates it until the scan reaches that write, as for any unit (§4.5).
The scan from `C` needs the log above `C`: the record cursor holds the
horizon at `C` (§4.5), and a kept cursor below the horizon answers the
unit `reset` (§4.6). A bootstrap table re-keyed above `C` (§3.1) needs
no log below its table horizon: the scan serves it only above its table
horizon, and its snapshot at `S` already holds its state there. A `RESTRICT` whose `PROGRESS` carries a token of a
whole bootstrap fails the token check above and restarts as a restricted
bootstrap with a fresh pin.

**Extent.** When a bootstrap takes a fresh pin, the server counts the rows
whose stored scopes match the effective scopes of each active (unit, table)
pair (§3.2) of its bootstrap tables and states their sum in the section's `UNIT_EXTENT` (§4.4) with
`rowsDone = 0`. For a table on the sqlite lane (§5.3) whose bound exceeds one
rows page, the server reads the table's image-lane positions in serving order
before the first frame: it adds each stored image's `rowCount` until an image
without `nextRowCursor`, or until a position whose eligibility probe holds at
most one rows page, whose rows it adds. The section serves the images and the
probe this walk read; a table the section does not reach repeats the walk's
lookups and probe in the section that serves it. A table on the sqlite lane
whose bound is within one rows page adds the rows of its first page when the
section serves it, and is counted on the row-scope index when it does not. Where
the walk reaches a position past one rows page without a stored image (images
to build, or rows pages on a host without a builder), and for every table off
the sqlite lane, the server counts the pair on the row-scope index, once per
bootstrap. A stored image matches its reuse key only while no change reaches
its scope (§5.3), so each count equals the pair's rows at the pin. Each resume token of the bootstrap carries `rowsTotal`
unchanged and `rowsDone` raised by the rows its section delivered, so every
later section states the same total and the exact rows delivered before it.
A token without the two fields, minted by a server that predates
`UNIT_EXTENT`, finishes its bootstrap without an extent and without them; a
restarted bootstrap counts again.

Pages read the rows as they are when the page is read, and the live section
delivers the changes after the pin (§4.5). A write committed in a unit's
scope while its bootstrap spans several sections can therefore add a row to
a later page or remove one the count included: `rowsTotal` equals the rows
delivered exactly when no such write lands before the bootstrap completes,
and `rowsDone` is always exact. A client keeps its unit counters consistent
under §7.7.

**Phases.** SSP2 does not encode bootstrap phases (critical / interactive /
background) in the protocol: registration order is the priority order, and
unit sections follow it (§1.6). DECISION (recorded): phases are client
policy, not wire state — one less coupled enum, same capability.

### 4.8 Windowed subscriptions

A **window** is a partial local replica: a client holds rows for a
chosen set of scope values (hot projects, recent time buckets) while the
server keeps everything. Windowing adds no wire frame, field, code or
server behavior: it is built on §3 scopes and §4.1 units. This section
specifies the client contract.

**The model.** A **window base** is a selected scope variable plus a map of
fixed scope values; the client SDK manages its **family**: one unit per
selected value, the base's fixed map plus `{ variable: value }`. Each unit
covers every table declaring its variables (§4.1), so a base names no table.
A window change is a **set difference on the family's unit ids**, never a
mutation of a registered unit:

- **Widen** (a value enters): register its unit, catching up with cursor
  `-1`; it fresh-bootstraps through the image lane (§5.3) or rows lane
  like any new unit. Units already registered are untouched and their
  cursors stay honest. A widen downloads **only** the entering unit.
- **Shrink** (a value leaves): release the base's reference to the unit.
  When no reference remains (§4.1), the unit leaves the registration list,
  which travels in the next pull, and the client runs **eviction** for it,
  fused with the local unregistration in one transaction (E3).
- **Replace** `{A,B}→{B,C}` = shrink `A` + widen `C`; `B` is neither
  re-bootstrapped nor evicted.

The client registers all entering values of a window change in one
transaction, then releases the leaving values one transaction per value. A
failure while registering returns the error and registers none of the
entering values; a failure at a leaving value returns the error and keeps the
values released before it. The same call repeated converges on the requested
set with one registration per unit.

The registry persists across restarts, and `setWindow` names the whole
window. A reactive store that composes the window from several owners' claims
keeps the units it found registered until one of its claims names them
(§7.8).

**Primary-key windows.** A window whose variable a table maps to its primary
key (`{ pattern: 'code:{code_id}', column: 'id' }`) keeps an explicit,
changing set of that table's rows: one unit per key, each a one-row unit with
its own bootstrap, eviction and completeness verdict. Every unit counts
against `maxSubscriptionsPerRequest` (§1.7). The costs grow linearly with the
unit count: per registered unit, a pull that refers to the list costs both
cores a few microseconds, and a pull whose list travels carries the unit's
`UNIT` frame and its unit section. The cap is the host's bound on that cost.
DECISION (recorded): no set-valued unit. Measured at 500, 2,000 and
10,000 one-row units, every cost stayed linear once both clients stopped doing
per-owner work and the Rust local authority stopped reading every row per
unit (`bench/src/pk-unit-lane.ts`, `unit-bench`). A set-valued unit would
still read one scope-index range per key in the live scan. Following §6.11 declared
references does not fit either: the generator refuses a reference between
tables whose scope patterns differ, and a parent row's stored scopes do not
change when a child starts or stops referencing it, so no logged change
would carry the parent into or out of a unit.

A window base contains its selected variable and any fixed scope variables
requested by the query. It need not contain every variable declared by a
table. The server authorizes all requested variables, and a unit naming
several variables retains their intersection semantics (§3.2). SYQL requires
an explicit unit selection for a multi-scope table and emits only scope
dimensions proven by the query ([SYQL.md §13.2](./SYQL.md#132-sync-query)).

**Creation-time bucket sugar (W2).** A table MAY store an immutable UTC month
bucket derived from the row's creation timestamp as a scope value. Client
cores expose `creationTimeBucket(createdAtMs, 'month')`, which returns
`YYYY-MM`, and `last(count, 'month', nowMs)`, which returns the `count`
consecutive UTC month values ending at `nowMs`, ordered oldest first. The
oldest returned month MUST NOT precede `1970-01`. `count`
MUST be at most 1,200. For
example, `last(3, 'month', 2026-08-08T00:00:00Z)` returns `['2026-06',
'2026-07', '2026-08']`. `count` MUST be a positive safe integer and timestamps
MUST be non-negative integer milliseconds since the Unix epoch and no later
than `9999-12-31T23:59:59.999Z`. Invalid input
fails with `sync.invalid_request`.

The bucket is creation-time data. A row never moves between bucket scopes as
wall time advances. A host slides retention by passing `last(...)` to its
window coordinator at an explicit lifecycle or calendar boundary. The core
starts no timer. Shrink, outbox pinning, completeness, and re-entry retain the
rules in this section.

**Eviction (E1–E4).** When a unit leaves the registration list through a
shrink, the client performs the first bounded eviction chunk and the
unregistration in **one atomic local transaction** (E3):

- delete at most 1,024 local rows of the unit's covered tables that match
  the unit's persisted echo per table (§4.4), by the §5.6
  local-scope-column rule **including its fail-closed clause** (no local
  mapping ⇒ do not clear, surface a configuration error), **except** rows
  pinned by E1 and rows another unit owns (§3.3 row ownership);
- discard the unit's cursor, `bootstrapState`, live membership and
  persisted echo, and remove it from the registration list (so the next
  pull carries the changed list, §4.1);
- emit the deleted rows' invalidation keys through the client's single
  apply-path choke point, exactly like a purge (a live query over evicted
  rows MUST re-run; §3.3 invalidation);
- discard any sync round prepared before the shrink, as an unsubscribe
  does: its `SUB_END` would otherwise mark a re-added unit complete
  without the rows this eviction removed.

**Owner exclusion stays bounded.** A scoped delete (eviction, the §3.3
purge, the §5.6 first-page clear) excludes the rows another unit owns. A
client MUST NOT grow the delete statement by one term per owning unit, and
MUST NOT read every unit to clear a pair that matches no local or retained
row: a replica holds thousands of units, and SQLite refuses an expression
deeper than 1,000 terms. An owner that holds a different value of a
variable the deleted pair names owns none of its rows.

A unit without a persisted echo (no `SUB_END` processed since it was
registered) evicts nothing: the client never recorded which rows it holds.
If matching rows remain, that same transaction MUST persist the unit's
per-table echo in the pending-eviction registry. Later chunks delete at most
1,024 rows and publish independent revisions. The host yields between
committed chunks; readers see missing coverage from the first chunk onward.
Each chunk rechecks outbox pins. Re-entry cancels the pending marker before
registering the unit again. Opening an active replica MUST finish the
remaining work before the open resolves, and activating a replica in security
preflight MUST finish it before the activation resolves, with or without a
registered unit, an outbox, or any transport gate state (§8.8). Rows the outbox
pins stay pending, and every sync round retries them before its request. A
failed chunk rolls back its rows and revision while earlier chunks and the
pending marker remain durable. Failure to read, save, or delete a pending
marker MUST surface; it MUST NOT be treated as an empty cleanup queue.

This chunking applies to cache eviction. Permission revocation and security
purges retain their existing atomic deletion and availability rules.

- **E1 — Outbox pin.** A row referenced by any still-pending outbox
  commit MUST NOT be evicted. Its eviction is *deferred* and completes
  when the pinning commit drains (`applied` / `cached` / dropped). The
  pending commits themselves are untouched — the server authorizes
  against stored rows (§3.4), so they push normally after other rows in
  the unit are evicted. A deferred eviction is **cancelled** if the unit
  re-enters the window before the pin drains.
- **E2 — Version state dies with the row.** Eviction MUST delete the
  row's stored `server_version` (§2.2) with the row — no residual version
  cache. A `baseVersion` for an evicted-then-re-entered row comes
  exclusively from its re-delivery (segment `serverVersion` §5.6, or a
  `COMMIT` change's `rowVersion` §4.5). There is no legal way to hold a
  `baseVersion` for a row you do not hold.
- **E3 — Fusion with unregistration** is the MUST (above): a client MUST
  NOT keep a unit registered whose rows it partially evicted, and MUST NOT
  keep it live or keep a cursor for it (§4.5 C1: the invariant is never
  weakened, only narrowed to match the replica).
- **E4 — Local-only rows** (optimistic, never server-confirmed) are
  covered by E1: they exist only because a pending commit wrote them, so
  they are pinned until the commit drains, then evicted like any row.

**Re-entry is bootstrap.** A unit that re-enters after eviction registers
with cursor `-1` and fresh-bootstraps: pinned snapshot, image lane, §5.6
first-page clear (which sweeps any straggler whose E1 pin drained after the
eviction), segment `serverVersion` re-seeding optimistic concurrency. It is
correct at any distance, because a bootstrap snapshots current state (§4.7)
regardless of how much log was pruned since eviction. A client MUST NOT
resume a previously evicted unit from a parked cursor: the eviction
falsified that cursor's possession claim (§4.5 C2). Re-entry needs no new
protocol object.

**The window registry.** The client persists which units are registered per
window base. The registry is authoritative for two things: (i) which units
the window contributes to the registration list (so a shrink unregisters,
§4.1), and (ii) the window state `windowState(base)` reports. Query coverage
classifies each table's entry by the subset rule of §7.5 over the persisted
units, so a unit registered outside the window can prove it.
Registration alone is not completeness: a registered unit is **pending**
from `setWindow` until its bootstrap completes for every covered table,
that is, while it is bootstrapping (§4.1; a §4.6 reset re-enters this
state). A unit is **complete** iff it is registered, active and not
pending. A bootstrap that finishes with zero rows completes its unit: an
empty replica is a truthful one (emptiness ≠ pendency). A query is
answerable in full iff every scope value its predicate touches belongs to a
complete unit; otherwise the result is partial and the client MUST be able
to say so (never silently return partial data as complete). A client MAY
expose the per-unit verdict to the host; it MUST NOT represent a
windowed-out or still-pending unit's result as complete. The oracle lists
the values whose unit is `revoked` separately as well (a subset of the
pending values), so a host tells a refusal (reason code
`sync.scope_revoked`, §3.3) from a bootstrap still running. Because the
verdict can flip with no row changing (a zero-row bootstrap completing), a
client that exposes the local-observation seam (§7.5) MUST emit a
**window-domain** change for the base and unit when the unit's bootstrap
completes. It MUST NOT invent a row/table change for that transition.
Coverage-aware views re-read; unrelated table-only views do not, and no
oracle is polled. Because a unit registered outside a view's window can prove
that view's coverage (§7.5), every unit transition (registration, bootstrap
completion, reset, revocation, failure, echo change, removal) emits a
window-domain change for that unit, windowed or not: one per window value
that references the unit, or, for a unit no window references, one for the
base derived from its scope map (the variable first in code-point order is
the base variable, the others its fixed scopes) and that variable's value. A
view re-reads on a window change when the changed unit's scope variables are
a subset of one of its coverage entries' variables and its values equal the
entry's, the predicate of the §7.5 subset rule.

**Server view.** A widened unit is catching up, so the server registers no
realtime delivery for it until it joins (§8.1). A shrunk unit leaves the
stored list when the changed list travels, and a socket round's
registration replace (§8.7) applies a window change on the round that
carries it, with no reconnect and no socket cycle.

---

## 5. Bootstrap segments

One concept (§0): the **segment** — an
immutable, content-addressed, scope-bound container of snapshot rows for
one table at one `asOfCommitSeq`.

### 5.1 Identity, integrity, caching

- **`segmentId` = `"sha256:"` + lowercase-hex SHA-256 of the segment's
  uncompressed bytes.** Content addressing makes segments immutable,
  dedupable across clients with identical effective scopes, and safely
  CDN-cacheable.
- A client MUST verify the hash of downloaded segment bytes against the
  `segmentId` before applying, and reject on mismatch
  (`sync.integrity_rejected` is *not* in the SSP2 catalog — the client
  fails the round with `sync.invalid_request`, discards the segment, and
  re-pulls through a scheduled background retry (§7.7); a persistent mismatch is
  `sync.not_found` territory server-side).
- Segments are cache entries, not durable state: servers MAY expire them
  at any time (default TTL 24 h). An expired segment yields
  `sync.segment_expired` on download; the client recovers by re-pulling
  (the server will mint fresh descriptors).
- Servers SHOULD build segments once per (partition, table, scope digest,
  `asOfCommitSeq`, page window, schemaVersion) and share them across
  clients — this is the bootstrap-storm answer together with §5.4.
- **One stored entry per content address; one publication per context.**
  The `segmentId` hash does not cover the scope digest, so two scopes
  whose rows encode to identical bytes publish the same content address.
  A store keeps one entry per content address and records every
  **publication** of it: the full descriptor context (partition,
  `logEpoch`, table, `schemaVersion`, media type, scope digest,
  `asOfCommitSeq`, page cursors), each with its own creation time and
  expiry. `find` and download authorization select the publication
  matching the caller's own partition, live `logEpoch`, and freshly
  computed digest (§5.3, §5.5). A digest recorded under a different
  partition, epoch, table, or pin never authorizes, and one publication's
  refresh never extends another publication's expiry. A publication whose
  context already exists merges into that publication's own lifetime; a
  new context is appended. The bytes already stored under a content
  address MUST be identical to the bytes being published; a mismatch is a
  hash collision, and the server MUST fail loudly rather than overwrite.
  A store with conditional writes MUST make the merge conditional on the
  entry it read and retry instead of overwriting it, so two publishers
  racing to create an entry cannot both win and drop a publication. The
  conditional write must be keyed to the mutable record itself: an ETag
  over the immutable content-addressed bytes is a content hash, so it is
  identical for identical bytes and cannot separate two writers extending
  the same entry. A store that keeps the record inside the bytes object
  therefore cannot satisfy this and must store it as its own object.
  A record written before per-publication provenance existed is read as a
  single publication under its stored context for each recorded digest;
  segments are cache entries with a TTL, so an in-flight object loses
  nothing on upgrade.

### 5.2 Rows segments (`mediaType = rows`) — mandatory

A standalone binary format (own magic so a segment file is
self-identifying at rest and in caches):

```
offset  size  field
0       4     magic         0x53 0x53 0x47 0x32  ("SSG2")
4       2     formatVersion u16 — this document specifies 1
6       2     flags         u16 — MUST be 0
8       …     header, then row blocks, then end block
```

Header:

| Field | Type | Semantics |
|---|---|---|
| `table` | `str` | |
| `schemaVersion` | `i32` | Schema the rows are encoded for |
| `columns` | `u16` count × column record | Column record: `name str`, `type u8` (§2.4 tags), `flags u8` (bit 0 = nullable; other bits MUST be 0) |

The column table MUST match the receiver's generated schema for
(`table`, `schemaVersion`) — order, names, types, nullability. A mismatch
is a fatal decode error (`sync.schema_mismatch` semantics): the
descriptor exists to *validate*, never to *infer* (§0, schema-known
encoding).

Row blocks, repeated:

| Field | Type | Semantics |
|---|---|---|
| `rowCount` | `u32` | `0` = end-of-segment marker (no further fields; nothing follows it) |
| `byteLength` | `u32` | Byte length of `rows` |
| `rows` | bytes | `rowCount` consecutive **row records** (below) |

Row record, `rowCount` per block:

| Field | Type | Semantics |
|---|---|---|
| `serverVersion` | `i64` | The row's current `server_version` (§2.2) at `asOfCommitSeq`. MUST be ≥ 1 (a snapshot row has by definition been written at least once) |
| row | bytes | The row in row-codec encoding (§2.4: null bitmap + positional values) |

`serverVersion` leads the record so a streaming reader holds version and
row together; it exists so segment-applied rows participate in §6.2
`baseVersion` conflict detection identically to commit-delivered rows
(§5.6) — a bootstrap alone fully seeds optimistic concurrency.

Encoders SHOULD target blocks of ~1000 rows or ~256 KiB, whichever comes
first. Blocks make the format streamable: a reader applies each block in
its own local transaction, or its own savepoint of a coalesced apply
transaction (§1.4 rule 4), as it completes, holding only (header state +
current partial block) in memory — this is the §1.4 requirement carried
into segment application. The end marker (`rowCount = 0`) is mandatory;
a segment that ends without it is truncated.

**Error codes.** Structural decode failures of a rows segment — bad
magic, unsupported `formatVersion`, non-zero flags, reserved column
flag bits, an unknown column type tag, a block whose rows do not consume
exactly `byteLength`, a row `serverVersion` < 1, row-codec violations
(§2.4), truncation, a missing
end marker, or trailing bytes after it — are `sync.invalid_request`.
`sync.schema_mismatch` is reserved for the column-table-vs-generated-
schema comparison above, which only the receiver can perform: a
standalone segment decode (tooling, vectors) never produces it. Its message
is static, `rows segment columns do not match the generated schema (§5.2)`;
`details.table` names the local table, and `details.column` holds the index of
the first mismatching column, or `"count"` when the column counts differ (it
is absent when only the table name or `schemaVersion` differs).

### 5.3 SQLite segments (`mediaType = sqlite`) — premier path

The segment bytes are a complete, well-formed **SQLite database file**
(the motivating property: bootstrap becomes "import a database", not
"insert N rows").

**Range images.** A table's sqlite lane covers the unit's **entire**
effective-scope row set for the table at the table's scope pin (§4.7), the
same rows a complete sequence of §5.2 rows pages would deliver (same
matching rule), as one or more **range images**. Each range image holds a
contiguous run of the table's rows in row order (the order of §4.7 row
cursors), starting after the previous range's last row. The server bounds
each image's file size by `maxImageSegmentBytes` (reference default 32 MiB):
it measures the file while it inserts rows and cuts at a row boundary before
the row that could carry the file past the bound. A row larger than the bound
gets an image of its own. Consequences, all normative:

- The descriptor's `rowCursor` and `nextRowCursor` MUST be absent; the
  range's position lives in the resume token (§4.7). A client receiving a
  sqlite `SEGMENT_REF` with either present MUST reject it
  (`sync.invalid_request`, aborting per §1.4 rule 5).
- `limitSnapshotRows` does not constrain the image lane; against
  `maxSnapshotPages` each range image counts as one page, so a response
  carries at most `maxSnapshotPages` of them per unit and a resumed pull
  continues at the next range.
- The sqlite lane starts only at the **start of a table** (§4.7 resume
  position with a null row cursor). A bootstrap resumed on the rows lane
  MUST continue on the rows lane at the same pin. A position on the image
  lane continues with the next range image while more than one rows page
  remains there, and with rows pages to the table's end otherwise, or when
  the server has no image for the position and cannot build one.
- The first range image of a table is its first page and runs the §5.6
  clear; later ranges and rows pages of the table do not.
- Delivery is by `SEGMENT_REF` only; servers MUST NOT inline sqlite
  segments (§5.7).

**File contents.** Exactly two tables:

- One data table named as the target table: the schema-IR columns in
  declaration order (§2.4), **plus a `_syncular_version INTEGER NOT
  NULL` column last**, holding each row's `server_version` (§2.2, value
  ≥ 1) — the sqlite-image form of §5.2's per-row `serverVersion`, so
  both segment formats seed §6.2 conflict detection (§5.6). Declared
  column type affinities follow the §2.4 types (`string`/`json` →
  `TEXT`, `integer` → `INTEGER`, `float` → `REAL`, `boolean` →
  `INTEGER`, `bytes` → `BLOB`); non-nullable columns are declared `NOT
  NULL` and the primary-key column `PRIMARY KEY`. Cell encodings:
  `boolean` as `0`/`1`, `json` as the raw string preserved verbatim
  (already validated when the row entered the log — receivers do not
  re-validate it at image apply), NULL for null, everything else its
  natural SQLite type.
- A metadata table `_syncular_segment` with **exactly one row** and
  exactly these columns: `format INTEGER NOT NULL` (this document
  specifies format `1`), `"table" TEXT NOT NULL`, `schemaVersion
  INTEGER NOT NULL`, `asOfCommitSeq INTEGER NOT NULL`, `scopeDigest
  TEXT NOT NULL` (§3.5), `rowCount INTEGER NOT NULL` — the descriptor
  duplicated inside the file so a segment at rest is self-describing.
  (DECISION: the draft's `rowCursor`/`nextRowCursor`/`isFirstPage`/
  `isLastPage` columns are dropped. A range image is a valid format-1
  image of its own rows, `rowCount` counts them, and the resume token
  carries the position.)

**Application contract** (the §5.6 rules, specialized): the client
applies the image in **chunks**, one local transaction each. When the image
is the table's first page (§5.6), its first chunk holds 1,024 rows and its
second chunk the size the rule below last gave a chunk of the table, 65,536
rows when the client knows none; a first page that continues a committed
prefix (§5.6) starts at 1,024 rows and grows by the rule below. The first chunk of a later range image of
the table holds that last size (1,024 rows when the client knows none).
Each later chunk holds at least 1,024 rows, at most
twice the rows of the chunk before, and at most 65,536 rows. The second chunk
of a later range image holds twice the rows of the first. The two latest chunks of the
image whose row counts differ by at least half the smaller count split the
write time into a per-row part (the difference of their write times divided by
the difference of their row counts) and a fixed part (the rest of the latest
chunk's write time, at least 0); while row counts repeat, the latest split's
per-row part stays. A later chunk then holds the rows whose per-row time fills
the larger of 250 ms, the commit time of the chunk before and its fixed part;
without a positive per-row part it holds twice the rows of the chunk before.
Both times are measured on a monotonic clock: the write time from the chunk's
start to the start of its `COMMIT`, the commit time from there until its
transaction returns. While local writes
to the table need replay (§7.1), a chunk holds at most 1,024 rows. When the image is
the table's first page (§5.6), the fresh-bootstrap clear runs in its first
transaction, then primary-key upserts for every image row with
`_syncular_version` landing as the row's last-known `server_version`.
Mechanics are implementation detail (ATTACH + `INSERT INTO … SELECT`,
`sqlite3_deserialize`, or row copy); the contract is replace-all
semantics plus version seeding. Before applying, the client MUST:

1. verify the content address (§5.1) — this is the sole integrity check
   for the bytes themselves;
2. reject bytes that do not open as a SQLite database, a missing or
   multi-row `_syncular_segment`, or metadata that does not match the
   descriptor and the client's own state (`format` = 1, `"table"`,
   `asOfCommitSeq`, `scopeDigest`, `rowCount` each equal to the
   descriptor's fields; `schemaVersion` equal to the client's) — all
   `sync.invalid_request`, aborting per §1.4 rule 5 (the cursor and
   resume token stay unpersisted; re-pulling recovers);
3. validate the data table's column names **and order** against the
   generated schema for (`table`, `schemaVersion`) plus the trailing
   `_syncular_version` — a mismatch is fatal (`sync.schema_mismatch`),
   exactly the §5.2 column-table rule (validate, never infer); the message is
   static and `details.table` names the table. Declared
   affinities and NOT NULL constraints are producer conformance rules;
   receivers MAY additionally check them.

**Application.** Validate metadata, column order, the declared single primary key
against the generated schema, and total row count before
writing. Apply the image in primary-key order in the chunks above, with the
first-page clear in the first transaction of a table's first range (§5.6).
Each range image applies in its own chunks. Within a chunk, copy at most
1,024 rows per statement and report progress after each statement (§7.7).
Publish a revision after each committed chunk, preserving optimistic writes.
Each chunk records the image's applied rows in its own transaction (§5.6
applied-segment record). Yield between chunks; persist the unit's checkpoint
only at `SUB_END`. Failure rolls back the whole current chunk and leaves the
committed prefix, which a retry at the same position continues (§5.6, §7.8). An
image row whose primary key the client already holds at the same or a newer
`server_version` does not reach the table write; the copy filters it out
instead of a conditional upsert, so the client-local FTS projection guards
(§2.4) run only for rows that land. The TypeScript client checks each chunk
against the table in the chunk's transaction: a chunk whose rows' primary keys
the table holds none of, and that replays no local write, copies with plain
inserts, and the built-in FTS projections (§2.4) of the table take its rows
by set statements after the copy, their insert triggers dropped before it and
recreated after it in the same transaction. When the table held no row at the
start of the image, a later chunk with at least as many rows as the table
holds also drops the table's non-unique declared indexes before the copy and
creates them after it in the same transaction; unique indexes check every
row as before. Empty images still apply a required
first-page clear. NULL
primary keys MUST NOT be skipped by statement or chunk boundaries, and the
applied row count MUST equal the descriptor before a unit's checkpoint can
advance. After the last chunk commits outside any open transaction, the client
runs `PRAGMA wal_checkpoint(TRUNCATE)`: a WAL replica otherwise keeps the
largest chunk's pages in its `-wal` file.

**Client memory.** A client holds at most two image bodies at once, counting
the one it applies; rows bodies do not count against this bound. A client that fetches a response's
segment bodies before it applies them fetches at most two image bodies per
batch, applies them, and stops the unit section before the next image
without persisting its `SUB_END`; the next pull presents the same resume
token and continues with the §5.6 applied-segment rule. Peak memory then
follows `maxImageSegmentBytes`, never the table size.

The TypeScript client queues every segment download of a pull response and
holds at most eight bodies at once, the one it applies included. Inside that
window it starts an image only while it holds fewer than two image bodies.

DECISION (2026-11-27): a rows body does not hold back an image download. The
TypeScript client counted every held body against the two-image bound, so in
a web app's pull of image, image, rows, image and image segments the fourth
started only once the rows segment applied, and the pull downloaded nothing
for 1,995 ms. The Rust client downloads a response's segments one at a time.

DECISION (2026-11-17): an image copy filters held rows out of its `SELECT`.
The TypeScript client up to 0.78.1 copied with `ON CONFLICT … DO UPDATE … WHERE`
the image version is newer than the held one. For a row held at its own
version, the FTS projection's
`BEFORE INSERT` guard deleted the entry, the `WHERE` skipped the update, and
no `AFTER` trigger wrote the entry back. A Chromium replica that received one
release's two range images again after the server's range bound changed held
114,007 `catalogue_codes` rows and 74,737 projection entries; all 39,270 rows
of that release had none. The guard cannot see the upsert's outcome, so the
copy gives it only absent or newer rows. The Rust core writes its visible table
only for rows that landed in the base table, so it never took this path. The
open-time repair compares two
`count(*)` results: on that replica (Apple M5 Pro, Bun, warm file cache) the
check takes 7 ms, the whole same-version schema open 10 to 14 ms against 3 ms
before, and the one-time rebuild of the 114,007-row projection 4.2 s. Every
source row has one mapping row and every write path keeps both in one
transaction, so a lost entry always lowers the mapping count.

DECISION (2026-11-17): images are cut into ranges because a client holds an
image body whole. The TypeScript client reads the body into one buffer and
copies it into the SQLite heap for `sqlite3_deserialize`, so a 424 MB image
needs at least 848 MB at its peak, and a body that breaks off downloads the
whole image again. `bench/src/image-range-lane.ts` bootstraps 67,302 +
87,267 catalogue rows (351 MB of images) through the reference server and the
TypeScript client into an OPFS replica in Chromium on a persistent profile
(Apple M5 Pro). As one image per table, the renderer peaked at 1,310 to
1,351 MiB of resident memory with a 319 MiB SQLite heap. With 32 MiB range
images (9 + 3 images, three data rounds at the default four pages), it peaked
at 434 to 490 MiB with an 83 MiB heap. The import took 1.6 to 1.7 s against
1.5 s; before a later range continued its table's chunk size, every range
restarted at 1,024 rows, and the import committed 58 transactions instead of
16 and took 2.4 s. A 64 MiB bound saved about 0.4 s in one session and cost
100 to 150 MiB more memory; the 32 MiB default keeps three bound-sized
buffers within the memory of one 100 MB image.

DECISION (2026-11-12): image chunks grow because every commit rewrites the
table's index pages. A fresh table's secondary indexes take keys in an order
unrelated to the primary key, so each 1,024-row commit dirties most of their
leaf pages again. `bench/src/image-import-lane.ts` imports 67,302 + 87,267
rows (351 MB of images, string keys, two secondary indexes per table) through
the reference TypeScript client on an Apple M5 Pro. With 1,024-row
transactions, the OPFS SAH-pool replica in Chromium wrote 1.16 GB through the
VFS in 1,630 ms and synced 474 times in 1,430 ms; the import took 4,287 ms.
With growing chunks it wrote 317 MB in 477 ms and synced 72 times in 134 ms;
the import took 1,645 ms and committed 14 transactions instead of 152. A Bun
file replica (WAL, `synchronous=FULL`) went from 6,003 ms to 3,609 ms and
now ends with a 24 KB WAL instead of 2.25 MB. The first chunk stays at 1,024
rows, so the first committed revision arrives as early as before. A raw sqlite-wasm comparison on
the same VFS with one 87,267-row, 123 MB table settled the alternatives:
growing chunks took 1,010 ms, one transaction 1,093 ms, and one transaction
with the indexes built after the rows 649 ms. That last form holds the
worker for the whole image and leaves no committed prefix to keep. Turning
journaling and sync off on top of it saved 44 ms, while the same replica file
holds the outbox, outcomes and cursors; both stay unchanged. A replica cannot
adopt an image file as a table's storage: SQLite stores a table in its own
file's pages, and an attached file would split the atomic commit, the FTS
triggers and the outbox across files.

DECISION (2026-11-16): a chunk's duration bounds how long a local read waits,
so the chunk size follows the duration of the chunk before. The duration
includes the `COMMIT`, because FTS5 writes its pending terms when the
transaction commits. A web app's catalogue of 114,007 codes (a 424 MB image,
two secondary indexes and an FTS5 projection) and 87,442 relations was
imported through the app's own worker in headless Chromium with OPFS on disk.
Row-count doubling took 4.3 s and 1.8 s, with transactions of up to 1.79 s. A
100 ms budget with no floor took 6.0 s and 4.2 s: a commit costs tens of
milliseconds whatever its row count, so the rule shrank chunks to a few
hundred rows. A 250 ms budget with a 1,024-row floor took 3.0 s and 1.2 s,
with transactions of up to 345 ms and 446 ms. With OPFS in memory (an
ephemeral browser profile or a private window), each write slows as the file
grows: doubling took 19 s with transactions of up to 9.0 s, the 100 ms rule
took more than 140 s in chunks of 22 to 98 rows, and the 250 ms rule took
64 s with transactions of up to 881 ms. The floor bounds the commit count at
one per 1,024 rows on any storage. The 2026-11-19 decision below takes the
`COMMIT` out of the duration.

DECISION (2026-11-19): a chunk is sized from its write time, without its
`COMMIT`. A commit on the OPFS SAH-pool replica costs four
`FileSystemSyncAccessHandle.flush()` calls whatever its row count: two for the
rollback journal, one for the database, and one when the pool deletes the
journal. A web app's first load of 201,449 catalogue rows in 13 range images
took 151 to 358 s on five of 91 browser rounds (452 to 1,071 rows/s), and the
client asked for the next image only after one image's import ended, up to
103 s later. `bench/src/image-range-lane.ts` reproduces it by holding every
flush longer (`--sync-delay-ms`) on 154,569 rows in 12 range images (Apple
M5 Pro, Chromium). At 200 ms per flush, a 1,024-row chunk took more than
250 ms in its `COMMIT` alone, so the duration rule held every chunk at the
floor: 156 commits, 102 s, 1,510 rows/s. At 500 ms per flush the import took
252 s (614 rows/s). Smaller chunks cannot shorten a read's wait when the
commit alone exceeds the budget; they only add commits. Sized from write time,
the import commits 24 times at any flush cost: 22 s (6,953 rows/s) at
200 ms per flush, 53 s (2,924 rows/s) at 500 ms, and 2.1 s against 1.9 s
before without a delay. A CPU six times slower took 6.8 s before and 6.7 s
after, at 25 commits both times: the write time sees a proportional cost.
FTS5 writes its pending terms at `COMMIT`, which the 2026-11-16 decision
counted; with the codes' FTS5 projection the lane commits 24 times either
way, and its longest image took 140 ms before and 128 ms after.
Journal modes `TRUNCATE` and `PERSIST` flushed more (136 calls against
102), so the replica keeps `DELETE` with `synchronous=FULL`.

DECISION (2026-11-23): the write budget of the next chunk is the larger of
250 ms and the commit time of the chunk before. The 64 MiB page cache holds a
chunk's dirty pages until `COMMIT`, so most page and journal writes of the
replica happen inside `COMMIT`, and every commit rewrites the index pages its
chunk touched. On storage with slow writes the commits then dominate while the
write time stays small. A web app's Windows browsers on 0.103.0 and 0.105.5
spent 84.1 s and 33.6 s after the import callback against 4.2 s and 11.0 s of
writing on one 42,752-row relations image. `bench/src/image-range-lane.ts
--write-delay-ms 6 --sync-delay-ms 100` holds every `xWrite` 6 ms and every
`xSync` 100 ms longer on 154,569 rows in 12 range images (Apple M5 Pro,
Chromium) and splits the time after the callback. Sized from write time
alone, the import committed 135 times in 279.8 s: `COMMIT` took 114.6 s,
bookkeeping before it 4.9 s and publication 4 ms, and the relations images ran
in chunks of 1,024 rows. With the commit time as the budget it committed 21
times in 56.9 s with 356 MB of `xWrite` calls against 1.38 GB. At 2 ms per
write and 50 ms per flush the import took 22.1 s in 29 commits against 28.9 s
in 36. A read waits up to one chunk's write time plus its commit: the longest
wait of the 50 ms reader timer grew from 6.0 s to 7.6 s at 6 ms per write,
while the median fell from 3.2 s to 5 ms. A commit below 250 ms leaves the
2026-11-19 rule unchanged.

DECISION (2026-11-23, 0.105.9): the write time splits into a per-row and a
fixed part. In the rollback journal, the first change of a page in a
transaction copies the page into the journal during the transaction, so each
transaction journals every index page it touches once. A web app's relations
table has three secondary indexes that lead with set, availability and a code
id, so every chunk touches pages across all of them. Its production catalogue
(eight SQLite images, 67,372 codes and 87,442 relations), imported on 0.105.8
with every `FileSystemSyncAccessHandle` write held 2 ms and every flush
50 ms longer, journaled 335, 357 and 370 index pages and wrote for 3.1, 3.3
and 3.3 s in chunks of 3,860, 1,931 and 1,024 rows of its last 42,752-row
image. The write time did not fall with the rows, so the rule shrank the
chunks to 1,024 rows and the image took 33 transactions, 131.4 s of writing
and 55.7 s of `COMMIT`; it held no page spill and wrote no main-file page
outside `COMMIT` (`sqlite3_db_status` and per-file VFS counters). Sized by
the per-row part, a chunk's fixed cost counts as overhead to amortize: the
chunk grows until its per-row time matches the larger of its fixed part and
its `COMMIT`. When write time is all per-row, the split gives the 2026-11-19
rule; the second chunk of an image doubles so that a split exists.

DECISION (2026-11-25): a first page commits 1,024 rows, then continues at the
size its table's chunks reached. Until 0.107.3 every first page grew from
1,024 rows by doubling, and the first page of each unit started over. A web
app's first loads in production (catalogue codes with two indexes and a
built-in FTS5 projection over three columns, relations with three indexes,
32 MiB range images, OPFS) spent 47 % of a pull round's median and 84 % of
its longest in the image import, at 11 to 63 commits per round, and one
commit on a slow-flushing device took 1.4 to 3.7 s.
`bench/src/image-range-lane.ts --diego` reproduces the shape with 67,302
codes and 87,267 relations in 12 range images (Apple M5 Pro, Chromium, the
second of two runs) and holds every `xWrite` 6 ms and every `xSync` 100 ms
longer. The import is bound by VFS calls: on 0.107.3 it committed 21 times in
65.3 s, the replica's main file took 5,114 writes (335 MB) and 34 flushes for
a 245 MiB database, and its rollback journals took 3,803 writes (82 MB) and
68 flushes. One transaction per image committed 12 times in 55.4 s, and the
longest wait of the 50 ms reader timer stayed at one relations image (8.8 s,
against 6.5 to 8.8 s on 0.107.3), because the chunk rule had already grown to
whole images; the commits it saved were the doubling's. With the rule above
the import committed 14 times in 56.3 s, with 4,830 main and 2,937 journal
writes. Spread over seven release units, the way the app loads its
catalogue editions, 0.107.3 committed 44 times in 89.7 s and the rule above
25 times in 66.3 s; at 2 ms per write and 50 ms per flush 34.3 s against
25.4 s, and without delays 2.0 s both. The first committed codes chunk
arrived after 1.9 s on both, so the 2026-11-12 reason for a 1,024-row first
chunk stands: a reader sees the first rows of an empty table as early as
before. A first chunk of up to 65,536 rows saved 8 more commits (58.3 s) and
moved the first codes chunk to 3.8 s. The client keeps the FTS5
projection's triggers live during an image copy. Without the projection the
one-unit import took 60.0 s against 68.3 s in the same session (1,319
fewer writes, 26 MiB smaller). Copying with the triggers dropped and one
FTS5 `rebuild` after the load took 65.0 s, including 1.1 s of rebuild that
holds every read, and a search during the load found no row of the copied
images; filling the projection by set statements instead of the triggers
took 65.3 s.

DECISION (2026-11-29): a chunk of rows the table does not hold skips the
per-row upsert and the FTS5 triggers, and on a table that was empty the
per-row index maintenance. A web app's first loads on Windows 10 browsers
(Firefox 160, Chrome 158 and Edge 158 on 0.109.5) spent 2.0 to 5.7 times
longer in the image import than macOS and iOS: a 36,746-row codes image took
2,391 ms of writing and 586 ms of commits, an 87,267-row relations image
2,151 ms and 1,240 ms in three commits, at 250 to 450 ms per commit.
`bench/src/image-range-lane.ts --diego --small-rows` reproduces that cost on
an Apple M5 Pro in Chromium with the renderer slowed tenfold
(`--cpu-throttle 10`) and every flush held 30 ms longer, with 39,806 and
27,496 codes in two range images and 87,267 relations in one. Write plus
commit per image, two runs before and two after:

- first codes image: 3,002 and 3,092 ms before, 2,262 and 2,171 ms after;
- second codes image: 2,079 and 2,180 ms before, 1,544 and 1,547 ms after;
- relations image: 3,107 and 3,209 ms before, 2,366 and 2,373 ms after;
- whole import: 11.3 and 11.0 s before, 9.3 and 8.7 s after.

Over seven release units, where every later unit's first page lands in a
codes table that holds rows, the import took 16.3 and 15.7 s against 17.7 and
17.1 s, and a later codes image 929 to 1,129 ms against 1,037 to 1,234 ms.
Chunk sizes, commit counts and the first committed codes chunk (2.2 and 1.7 s)
stay as before. In this configuration the FTS5 projection takes about 55 % of
a codes image's write time, against 13 % in the 2026-11-25 configuration,
which is bound by VFS calls; the set statements save about half of it, the
trigger work per row. Measured alone, plain inserts saved 7 to 10 % on the
relations image and nothing on codes, dropping and creating the indexes
around the last chunk of an image cost the relations image 22 to 33 % more,
and a larger FTS5 `hashsize` changed nothing. The triggers and indexes come
back inside the chunk's transaction, so a reader never sees a row without its
index or projection entry, and a cut chunk rolls back whole with them; the
2026-11-25 load with dropped triggers left the copied rows unsearchable until
a 1.1 s rebuild. Applying the whole first page of an empty table in one
transaction saved one more commit (300 to 400 ms here; codes 1,751 and
1,854 ms, relations 1,642 and 1,650 ms), but it moved the first committed
codes chunk from 1.7 to 2.3 s to 3.1 to 3.6 s, made a cancel wait up to one
image and reverses the 2026-11-12 and 2026-11-25 first-chunk decisions, so the
1,024-row first chunk stays. What remains of a codes image is FTS5
tokenizing (about 600 ms) and one durable commit (300 to 400 ms of four
flushes); the replica keeps `DELETE` journaling with `synchronous=FULL`. The
Rust client copies row by row through its version-guarded upsert and keeps
that path.

A client whose replica lives in OPFS creates a new database with 64 KiB pages:
the TypeScript client in `openPersistentWasmDatabase`, the Rust client when it
opens a file replica on `wasm32-unknown-unknown`. A database that already
holds tables keeps its page size; neither client converts it, because SQLite
changes the page size of a populated database only with `VACUUM`. Native file
replicas keep SQLite's default. Both clients open an OPFS replica with a 64 MiB page
cache (`PRAGMA cache_size=-65536`) whatever its page size.

DECISION (2026-11-17): new OPFS replicas use 64 KiB pages. The `opfs-sahpool`
VFS writes one page per `FileSystemSyncAccessHandle` call. A web app measured
a call at about 0.27 ms in a private Chromium window (OPFS in memory) and
0.007 ms on disk, whatever its size, and 92 % of the worker's time inside
`write` while it applied an image. A Playwright lane bootstrapped 60,572
catalogue codes of about 2 KB and 78,540 relations, in 32 MiB range images,
through the reference server and the TypeScript client into a new replica at
each page size (Apple M5 Pro, Playwright 1.65.1 Chromium, two runs each). In an
ephemeral context (OPFS in memory) the import took 88.4 and 105.6 s at 4 KiB,
14.7 and 30.1 s at 16 KiB, 4.6 and 9.6 s at 32 KiB and 3.7 and 4.7 s at
64 KiB; on a persistent profile 4.9 and 4.2 s, 3.0 and 3.4 s, 2.9 and 2.7 s,
and 2.5 and 2.6 s. Small commits showed no consistent cost of the larger page:
the median 1-row local write with its outbox entry took 3.3 to 3.4 ms at
4 KiB and 3.3 to 6.5 ms at 64 KiB on disk, 12.8 to 13.7 and 10.7 to 16.2 ms in
memory; a pull that applies one commit took 8.6 to 9.9 and 8.5 to 9.6 ms on
disk, 18.8 to 21.4 and 16.3 to 25.7 ms in memory. The chunk rule stays: at
4 KiB in memory the 250 ms budget shrank the import to 136 to 139 commits, and
at 64 KiB it committed 27 to 28, the count on disk, so a read waits at most one
chunk on either storage.

DECISION (2026-11-18): OPFS replicas get a 64 MiB page cache. SQLite's default
cache of 2,000 KiB holds 31 pages of 64 KiB, and every miss costs a
`FileSystemSyncAccessHandle` call. A web app's cold private Chromium window
loaded seven catalogue release units (13 range images, 430 MB) in four wide
rounds in 196.9 and 219.2 s, against 89.7 and 99.4 s with one range per unit and
round. Its worker spent 62 to 70 s in each of two first-page clears of an empty
unit: the relations table held 87,267 rows of another unit, its indexes lead
with `catalogue_set_id` and none holds the unit's `release_id`, so each clear
read every row through a table lookup that missed the cache. One-range rounds
ran most of those clears before the relations arrived and one after, in 18 and
20 s. In both modes a later 42,752-row relations range took 34 to 42 s, mostly
in 1,024-row chunks. With the 64 MiB cache, wide rounds
loaded in 14.2 and 36.3 s and one-range rounds in 42.1 and 33.7 s; a clear took
0.5 to 0.9 s, and the visited edition answered a search right after the load
in every run. A 32 MiB cache left the clears at 24 to 34 s (wide 88.4 and
119.9 s). On a persistent profile wide rounds went from 20.5 and 16.2 s to 11.7 and
12.9 s, one-range rounds from 17.8 and 17.9 s to 11.7 and 15.1 s.
`bench/src/image-range-lane.ts --units 7 --fts` reproduces the layout with
67,302 codes over seven units and 87,267 relations in the first (Apple M5 Pro,
two runs each). In an ephemeral context wide rounds took 200.9 and 172.4 s
before and 39.4 and 46.0 s after, one-range rounds 183.0 and 196.7 s before and
41.5 and 37.8 s after; the longest wait of a local read fell from 30.7 to
70.2 s to 6.7 to 13.2 s. On a persistent profile wide rounds took 13.3 and
11.4 s before and 6.9 and 5.9 s after, one-range rounds 11.4 and 10.2 s before
and 7.4 and 4.8 s after. The lane's relations table is larger than the cache,
so its clears still lead the read waits: a clear reads every row whose leading
index columns match when no index holds all of the unit's scope columns, and
only such an index bounds it. The cache grows the worker's wasm heap by at most
64 MiB.

The TypeScript client opens its OPFS replica with `journal_mode=TRUNCATE` and
`synchronous=FULL`, and keeps the pool at four or more slots: the replica's
database and its kept journal, and a container's database and its journal
(RFC 0005 containers keep `DELETE` journaling, so removing one leaves no
journal in the pool). A commit then makes four
`FileSystemSyncAccessHandle.flush()` calls: two for the journal, one for the
database, and the journal's truncation, which is the commit point.

DECISION (2026-11-30): the OPFS replica truncates its rollback journal instead
of deleting it. Under `DELETE` journaling a commit made six flushes, not the
four the 2026-11-19 and 2026-11-29 decisions state: those counted SQLite's
`xSync` calls (three per commit), and the `opfs-sahpool` VFS adds three of its
own, one to record the journal in its slot header on create, one when SQLite
closes the journal, and one to clear the slot on delete. The 2026-11-19
comparison of `TRUNCATE` and `PERSIST` counted `xSync` calls only, where
truncation adds one; counted at the access handle they flush less. A web app's
Windows clinic PCs with endpoint protection on 0.110.0 spent 4.8 to 9.6 s in
one image's commits against 0.3 to 2.3 s of writing.
`bench/src/image-range-lane.ts --diego --small-rows` now
holds and counts every `flush()` call (`--sync-delay-ms`), with 39,806 and
27,496 codes in two range images and 87,267 relations in one (Apple M5 Pro,
Chromium, OPFS on disk; two runs at 30 and 100 ms, one otherwise). Import
time, `DELETE` against `TRUNCATE`:

- 30 ms per flush: 3.1 and 2.6 s against 2.5 and 2.0 s;
- 100 ms: 7.9 and 7.3 s against 5.7 and 5.1 s;
- 1,000 ms: 67.3 s against 45.2 s, with 66 against 44 flushes in the import;
- 2,000 ms: 133.2 s against 89.1 s;
- 1,000 ms per flush and 2 ms per write: 72.6 s against 50.6 s;
- no delay, OPFS in memory: 1.48 s against 1.47 s.

A one-row commit made six flushes against four. Both modes committed six
times in the same chunks and wrote the same bytes (132 MB to the database,
18 MB to journals). The longest wait of the 50 ms reader timer fell from 18.0
to 12.0 s at 1,000 ms per flush. Durability is unchanged: SQLite truncates and
syncs the journal only after the database sync, and a crash before that leaves
a hot journal that the next open rolls back. A journal of zero bytes is not
hot, so a client that journals in `DELETE` mode, such as an earlier release
after a rollback deploy, opens a `TRUNCATE` replica and deletes the journal,
and a `TRUNCATE` client rolls back a hot journal an earlier release left.
`PERSIST`, and `DELETE` under `locking_mode=EXCLUSIVE`, also make four flushes
but keep page images in the journal file after commit, which a purge's
`secure_delete` erasure does not reach. WAL under `locking_mode=EXCLUSIVE`
with `synchronous=FULL`, which needs no shared memory, made one flush per
commit, two per checkpoint and one more for the WAL header after each
checkpoint: the import took 1.8 and 1.3 s, 3.2 and 2.7 s, 21.2 s, 41.2 s and
32.9 s in the delayed cases above, with 20 flushes and a 6.1 s longest wait
at 1,000 ms. It wrote every page twice, 257 MB against 150 MB, took 2.00 s
against 1.48 s with OPFS in memory, and the WAL marker in the database header
makes a replica that earlier releases cannot open, because the VFS has no
shared memory: a rollback deploy would leave every replica unusable until its
storage is cleared. The replica therefore stays on a rollback journal. The
Rust client's `wasm32-unknown-unknown` replica runs on the `sqlite-wasm-vfs`
crate's SAH pool, whose flushes this lane does not measure; it keeps `DELETE`
journaling.

**Determinism and reuse.** Sqlite images are **not** required to be
byte-deterministic: SQLite files embed page-layout and library-version
detail that no cross-implementation canon can reasonably pin. The
content address pins exactly the bytes the server served (integrity and
cacheability per §5.1), not a canonical encoding — golden vectors
therefore never pin image bytes, and two conformant servers may produce
different `segmentId`s for the same logical snapshot. Cross-client dedup
consequently comes from server-side reuse, not hash convergence: a
server SHOULD serve one stored image per (partition, table,
schemaVersion, scope digest, `asOfCommitSeq`, range start) and MUST NOT
rebuild per client while an unexpired one exists for that key — the §5.1
build-once SHOULD made hard for the format where identical bytes cannot
be assumed. This is the bootstrap-storm answer: N clients holding the
same scopes at the same pin download one image (from the CDN, with
§5.4 signed URLs). Because a sqlite-lane bootstrap pins at its scope pin
(§4.7), a stored image stays the match for its key until a change reaches
its scope; a host without a SQLite engine serves images a publisher stored
under that key and serves the rows lane when none exists. A stored image larger
than the serving host's `maxImageSegmentBytes` that holds more than one row
does not match, so an image stored under a larger bound (or before range
images) is built again in ranges; a store returns the newest image stored
under a key.

The reference TypeScript server builds new images only when the host supplies
`sqliteImageBuilder` in its request context or server config. The neutral server
entry MUST NOT detect the runtime or import a runtime-specific SQLite builder.
Bun and Node hosts opt in with the builder from `@syncular/server/sqlite`.
Without a builder, the server serves matching stored images or the mandatory
rows formats according to the client's `accept` mask.

**Eligibility.** Servers SHOULD produce a sqlite segment when the
client advertises `accept` bit 2 (§4.2) and the table's snapshot
exceeds one rows page (more than the clamped `limitSnapshotRows` rows
at the pin — the reference server's rule); below that, inline rows
segments already avoid the extra round-trip. A client that does not
advertise bit 2 is served the rows lane (§5.2) by capability
negotiation — rows segments remain mandatory-to-implement, so this is
version-skew tolerance, not a second implementation path. At the start of
a table the reference server reads the pair's bound: the fewest row-scope
entries any variable of the effective scopes holds for its values, counted up
to one past a rows page. A row holds one entry per variable, so a bound within
one rows page holds the snapshot to one rows page, which cannot match a stored
image: the table starts on the rows lane, and a table with a filter variable
that holds at most one rows page of row-scope entries costs no lookup. A bound
past one rows page lets the server read the stored-image lookup first, as at a
later position on the image lane. There, a stored image holding more than one
rows page answers the position, and the server reads none of its rows;
otherwise the probe decides.

DECISION (2026-11-27): the extent count gates the lookup at the start of a
table. The reference server read the eligibility probe
(`limitSnapshotRows + 1` rows) at every table start and discarded it when a
stored image answered; a production server on warm stored images spent 770
to 1,739 ms handling a cold pull. On PGlite a cold pull of a published
3,000-row image ran 12 statements, one of them a discarded 1,001-row page
read, and now runs 11. A fresh pin already counts every pair for
`UNIT_EXTENT`, so the gate adds no statement; a table within one rows page
reads its first page after the count instead of beside it, one storage round
trip later.

DECISION (2026-11-29): the bound gates the lookup at the start of a table,
and the stored images state a fresh pin's extent of an image-lane table
(§4.7). The extent count of 2026-11-27 read every variable's row-scope range
and grouped them by row once the seek range held 4,096 entries, after up to
five probe rounds that choose the seek variable. A production server on
PostgreSQL spent a median of 266 ms and up to 2,559 ms per pull on these
statements while it served the tables from stored images. On PostgreSQL 17
with the production shape (three exact variables; 131,114 codes over eight
releases, 87,442 relation edges) one count took 46.7 ms (5,683 index blocks)
for a release of 39,530 codes and 36.2 ms for one of 87,267 edges; a merge of
the ordered ranges read the same blocks in 25.4 and 29.7 ms. The bound reads
at most one rows page per variable: 0.4 ms and 132 blocks for two tables of
three variables each. A cold pull of a unit with 20,000 codes in two range
images and a 400-row tail and 45,000 relations in five range images, four
pages per section, ran 16 statements in its first section, four probe rounds
and the count among them: in 83 ms on a storage whose `scanRows` seeks the
release, in 91 ms on `PostgresServerStorage`. It now runs 12 statements in
12 ms on the first and 16 in 21 ms on the second, whose rows tail scan still
chooses its seek variable in four probe rounds. The walk moves the image lookups of the section before
its first frame and reads the lookups of ranges a later section serves twice:
the first section read 8 stored-image lookups instead of 4. With each store
operation held 15 ms, the first section took 178 against 200 ms. A filter with
several variables that each hold more than one rows page of entries, while
fewer rows match all of them, costs one lookup that misses: one GET on a
bucket store. A table within its bound that the first section does not serve
is counted instead of read, so its first page is read once: a unit of 24
three-row tables at two pages per section ran 111 statements and read each
table's first page once, as on 0.109.5.

**Error codes.** No new codes: structural/metadata failures are
`sync.invalid_request`, the column check is `sync.schema_mismatch`,
download-side failures are §5.5's (`sync.not_found`,
`sync.segment_expired`, `sync.forbidden`).

The TypeScript server coalesces cold image builds within one process for a
storage/segment-store pair and the complete reuse key. Every request resolves
authorization before joining a build and obtains its signed URL afterward.
Closing one request does not cancel an artifact build awaited by another.
Builders consume keyset-ordered row batches while retaining the same pin and
row versions. Coalescing changes no SSP2 frames and supplies no distributed
lock across processes.

### 5.4 `SEGMENT_REF` frame — the descriptor

| Field | Type | Semantics |
|---|---|---|
| `segmentId` | `str` | §5.1 |
| `mediaType` | `u8` | `1` = rows, `2` = sqlite |
| `table` | `str` | |
| `byteLength` | `i64` | Uncompressed size: progress UI and the client's read cap (below) |
| `rowCount` | `i64` | |
| `asOfCommitSeq` | `i64` | MUST equal the table's pin: the unit's pin for a rows segment, the table's scope pin for a sqlite image (§4.7) |
| `scopeDigest` | `str` | §3.5 |
| `rowCursor` | `opt(str)` | Page start (absent = first page) |
| `nextRowCursor` | `opt(str)` | Page continuation (absent = last page of the table) |
| `url` | `opt(str)` | Short-lived signed URL (see below); present only if the client advertised `accept` bit 3 |
| `urlExpiresAtMs` | `opt(i64)` | MUST be present iff `url` is |

**Download resolution (capability negotiation, not fallback).** A
client advertises `accept` bit 3 (§4.2) iff it can fetch a bare URL;
the reference clients advertise it whenever their segment downloader
exposes a direct URL fetch. Which path a segment travels is decided at
issuance: a descriptor with a `url` MUST be fetched from that URL (zero
sync-server egress); a descriptor without one is downloaded via the
direct endpoint (§5.5) — the path for clients that did not advertise
bit 3. Three MUSTs pin the url path:

- **The URL is the entire grant.** The client MUST NOT attach host
  authentication, `X-Syncular-Scopes`, or any other sync-server
  credential to a signed-URL fetch — signed URLs point at CDN/object
  hosts that must never see host auth.
- **No fetch past expiry.** A client MUST NOT start a fetch at or after
  `urlExpiresAtMs` (client clock; the ≤ 60 s verify skew in the native
  scheme exists for clock error, not as a client allowance). An
  already-expired descriptor is a failed descriptor (next rule), with
  `sync.segment_expired` semantics (§10.2): re-pulling mints fresh
  descriptors.
- **Failure invalidates the descriptor.** A failed url fetch — expired
  before fetch, transport error, non-success status, a body longer than
  `byteLength`, or a §5.1 content-address mismatch — invalidates the
  whole descriptor. The
  client MUST NOT fall through to the direct endpoint (a second
  delivery attempt under a different auth story is exactly the fallback
  class SSP2 removes) and MUST abort the unit section per §1.4 rule 5;
  recovery is the next pull, which re-authorizes and mints fresh
  descriptors (§5.5 recovery contract).

**Transfer error privacy.** Client-generated HTTP, body-read, segment, blob,
and realtime transport errors MUST use static operation messages. Their
structured cause metadata MAY contain an allowlisted `causeKind` and numeric
`httpStatus`. They MUST NOT include a request URL, including its path, query,
fragment, or credentials, or copy a transport exception's message, formatted
value, debug value, or source chain. This rule applies to direct endpoints and
signed URLs. Authenticated server catalog responses are distinct from
client-generated transport exceptions. This privacy rule does not require a
transport adapter to decode the server's HTTP JSON error body.

**Read cap.** On both delivery paths the client enforces `byteLength`:
it MUST stop reading the body once more decoded bytes than `byteLength`
arrived and fail the descriptor with `sync.invalid_request` and the static
message `segment exceeds its byteLength`, before the §5.1 content-address
check. The cap bounds client memory without a host-configured response
limit.

A `url` on a descriptor when the client did not advertise bit 3 is a
broken server: reject as `sync.invalid_request`, aborting per §1.4
rule 5 (the §4.2 mask contract, applied to delivery capability).
Content-address verification (§5.1) applies to the transport-decoded
bytes exactly as on the direct endpoint (§5.8).

**Signed URL claims (native scheme).** When the host serves segments
itself (or via a store that delegates auth to it), the URL carries a
token query parameter `st`:

```
st = base64url(payloadJson) + "." + base64url(HMAC-SHA256(key, payloadJson))
payloadJson = {"v":1,"seg":"<segmentId>","sd":"<scopeDigest>",
               "aud":"<partition token>","exp":<unix seconds>,
               "ctx":"<authentication context>"}
```

`ctx` is the authentication context (§1.1) the pull resolved scopes under,
and is omitted when the pull had none. The MAC binds it to `seg` and `sd`,
so the grant covers only what that context resolved. A verifier that serves
an authenticated download MUST require `ctx` to equal that download's
context (both absent counts as equal); a headerless signed download (§5.4)
carries no context of its own and verifies the claims as minted.

`exp` is unix **seconds** (JWT convention) — the sole non-millisecond
timestamp in this spec. `aud` is an opaque host-chosen value that MUST
be stable per partition and MUST NOT let clients derive the internal
partition id (a keyed derivation such as `HMAC(key, partitionId)`
satisfies both); it is minted and verified by the same host, and clients
treat the whole `st` token as opaque — §2.1's "partitions never appear
on the wire" holds in the sense that no *client-interpretable* partition
field exists. The verifier MUST check the MAC, `exp` (with ≤ 60 s skew
allowance), `seg` equality with the requested segment, `sd` membership in
the scope digests of the segment's stored publications in the partition
that `aud` names (identical bytes are one content address, but a digest
recorded under another partition is not this host's grant: §5.1, §5.5),
and `aud` equality with the value derived from the selected publication's
partition. `sd` binds the token to the
effective scopes that were authorized at issuance — issuance happens
inside the pull, immediately after scope resolution, so a signed URL is
never minted for scopes the actor did not hold at that moment. TTL SHOULD be ≤ 15 minutes: the
revocation window for already-issued URLs equals the TTL, which is the
accepted trade for CDN offload (the pull itself re-authorizes every
time, so new URLs stop immediately on revocation).

**Delegated presign (S3/R2/GCS).** A server MAY instead emit provider
presigned URLs. Equivalence rule: the signed object key MUST embed the
`segmentId` (so the grant is bound to exactly one immutable object) and
the expiry MUST obey the same TTL guidance. Provider-presigned delivery
is behaviorally indistinguishable to the client. The native token's
`sd`/`aud` bindings are *intentionally* absent here: issuance happens
inside the pull, immediately after scope resolution, so authorization
is bound at issuance time and the object is immutable — the provider's
signature replaces the claim checks, not the authorization. Providers
enforce presign expiry with zero skew (the ≤ 60 s skew allowance above
is native-token-only); this changes nothing for clients, which MUST
NOT retry a URL past `urlExpiresAtMs` regardless of issuer.

**Segment store failures.** When a segment store call of a pull rejects (a
rows or sqlite image put, or the §5.3 reuse lookup), the server fails the
request with the retryable `sync.segment_store_unavailable` (§10.2), whose
`details.operation` names the call (`put` or `find`). Before the header frames
went out it answers HTTP 503 with `Retry-After: 5`; after them (§1.6) it writes
`ERROR` and `END`. It records the code as the client's round failure (§4.5)
and hands the store's own error to the host's observation hook (§10.2); the
message and `details` never carry it. With several puts in flight, the first
failed page's error ends the pull. A failure outside a store call (encoding a
segment, signing its URL, a storage read) keeps its own code or answers
`sync.internal_error`. The reference clients retry the code on their own
backoff and read no `Retry-After`.

DECISION (2026-11-19): only a rejected segment store call maps to
`sync.segment_store_unavailable`. Diego's R2 bucket refused 38 object writes of
segment puts with error 10043 within 90.6 s (34 record objects, 4 reuse
pointers), and each pull answered `sync.internal_error`, which reads as a server
bug in client reports. The store calls are the boundary because the server
cannot tell a transient outage from a broken store, and a client retry is
the right response to both; a fault in the server's own encoding stays
`sync.internal_error`.

### 5.5 Direct download endpoint and re-authorization

`GET <mount>/segments/{segmentId}` — the fallback path, and the only path
for clients without signed-URL support.

- The request carries normal host authentication plus the header
  `X-Syncular-Scopes`: the canonical JSON (§11.2) of the owning unit's
  scope map, each value as a one-element list.
- The server MUST re-authorize on **every** download: run
  `resolveScopes` for the actor under the request's authentication
  context (§1.1), compute effective scopes against the
  supplied requested scopes (§3.2), compute the scope digest (§3.5), and
  require that digest to belong to a stored publication whose partition
  equals the request's partition and whose `logEpoch` is the partition's
  live epoch. A `segmentId` is the hash of the segment bytes (§5.1), so
  byte-identical content published under two scopes is one stored segment
  that records both publications; either scope authorizes a download of
  it inside its own partition. An unknown segment, a segment whose only
  publications lie in another partition or an older epoch, a digest
  mismatch, revoked status, and a resolution failure all answer the same
  HTTP 403 `sync.forbidden` with the static message `segment not
  authorized (§5.5)`, so a caller cannot tell absent content from content
  it may not read. The server checks the `X-Syncular-Scopes` header
  before it reads the segment store, so a malformed header answers HTTP 400
  `sync.invalid_request` alike for a stored and an absent segment. A
  segment reference obtained earlier is not a bearer
  capability; only signed URLs are (deliberately, with short TTL).

  DECISION (denial opacity): an unknown segment answers `sync.forbidden`
  rather than `sync.not_found`. With two answers, an authenticated actor
  learns whether a digest it guessed or saw names stored content. The
  client already recovers from `sync.forbidden` without failing the round
  (below), so a legitimate caller whose segment was forgotten re-pulls on
  the next round.
- The re-authorization costs one `resolveScopes` call per download, so a
  bootstrap that references N segments resolves N times. The server passes
  the download's requested scopes and `phase: 'segment-download'` to the
  resolver, which MAY answer for those values only (§3.2 step 3). A host
  whose resolution is expensive issues signed URLs instead (§5.4): the pull
  mints them after its one resolution, and a download through a signed URL
  resolves nothing. A revocation then takes effect on those URLs only when
  their TTL elapses.
- A client whose download is refused with `sync.forbidden` MUST NOT fail
  the round for it: access changed after the server built the response.
  The client applies no further segment of that unit's section, does not
  persist the section's `SUB_END`, and applies the rest of the response.
  The unit stays catching up, so the drive runs another round, whose
  `SUB_START` settles the unit (`revoked` per §3.3, or a fresh bootstrap
  under the changed grant). A server that keeps refusing ends the drive on
  its round budget (§7.8).
- A server MAY eventually *forget* an expired segment entirely (object
  stores garbage-collect); from that point the segment is
  indistinguishable from never-existing and the refusal above applies.
  The expired→forgotten transition is legal; both recover by a re-pull
  that mints fresh descriptors.
- A rejected segment store read (`get` or `open`) ⇒ HTTP 503
  `sync.segment_store_unavailable` with `Retry-After: 5`, and the store's
  error reaches the host's observation hook (§5.4).
- A segment the caller's grant authorizes whose publication expired ⇒
  HTTP 404 `sync.segment_expired` (§10.2, retryable: re-pulling mints
  fresh descriptors).
- Response headers: `Content-Type: application/octet-stream`,
  `ETag: "<segmentId>"`, `Cache-Control: private, max-age=0`,
  `Vary: Authorization, X-Syncular-Scopes, Accept-Encoding`.
  `If-None-Match` with a matching ETag returns 304. `Content-Encoding`
  per §1.3 and §5.8.

### 5.6 Segment application contract (client)

- Segments for a table upsert by primary key under the §4.5 version guard:
  an absent row is inserted, an existing row with the same primary key is
  updated when the segment row's `serverVersion` exceeds the local row's
  `server_version`, and skipped otherwise. Constraints outside
  the primary key retain their ordinary database semantics. In particular, a
  client MUST NOT use replace-style conflict handling that can delete a
  different row after a secondary unique-index collision; the colliding
  segment application aborts and preserves the existing row. On the **first page** of
  each covered table in a unit's bootstrap, the client MUST first delete
  local rows of that table in the unit's scope (same matching rule as the
  purge contract, §3.3, against the effective scopes of the unit's echo for
  the table, §4.4) so removed rows don't survive re-bootstrap. The clear
  keeps rows another unit owns (§3.3 row ownership): that owner holds a
  cursor, or joins the scan at its pin when its bootstrap completes, so
  live sections deliver every change to those rows, and a row it owns is
  current whether or not this bootstrap delivers it.
- **First-page detection.** The client records, with the unit's resume
  token at each `SUB_END`, the tables that have received a segment in the
  current bootstrap; a bootstrap that starts from cursor `-1` begins with
  none. A segment of table `t` is a first page iff `t` has not yet received
  a segment in the current bootstrap. A resumed table never re-clears: its
  earlier pages already applied. Tables arrive in the unit's bootstrap
  order (§4.7), so a `SEGMENT_REF` first page also has `rowCursor` absent,
  and a `SEGMENT_INLINE`, which carries no descriptor, is a first page
  exactly when it is the first segment of its table in the bootstrap. A
  later range image of a table also has `rowCursor` absent and is not a
  first page.
- **A restriction ends at a foreign first page.** A unit that holds a
  restriction (§7.4.3) and receives a first page of a table outside its
  `RESTRICT` tables is served a whole bootstrap by a server that predates
  `RESTRICT` (§4.3). The client MUST discard the restriction before that
  first-page clear commits, at the latest in its transaction. The section's `SUB_END` then
  persists the whole bootstrap's pin and token, and the unit continues it
  without `RESTRICT`. A restriction that survived the clear would let a later
  restricted bootstrap skip the table the clear emptied.
- **Applied-segment rule.** A client records, with the unit in its replica
  database, how many rows of each `SEGMENT_REF` it applied at the unit's
  current cursor and resume token. A sqlite image records its applied row
  count in the transaction of each chunk (§5.3); a rows segment records its
  `rowCount` in the transaction of its last block. The record ends when the
  unit's cursor or token changes and when a reset rewinds the unit (§7.4.3).
  When the unit's next pull presents the same cursor and token, a
  `SEGMENT_REF` whose record holds its `rowCount` is neither downloaded nor
  applied again; an image whose record holds fewer rows is downloaded and
  applied from the row after that count in primary-key order. In both cases
  its table counts as having received a segment, so no first-page clear runs.
  A failed download, a round cut between chunks, a closed client and a
  restarted process therefore repeat only rows no transaction committed: a
  server serves the same stored images for the same position (§5.3 reuse),
  and the content address pins the bytes, so a row count names the same
  primary key on every attempt. A segment the record does not name applies
  in full; the version guard and the first-page clear keep that correct.

  DECISION (2026-11-17): the record counts rows and persists with each chunk.
  It held whole segments in memory until 0.78.0. A cold private Chromium
  window applied 32 MiB range images of a 114,007-row catalogue at about
  0.27 ms per OPFS call, and the drive's 60 s round bound (§7.8) cut rounds
  in the middle of a range. The record held only completed ranges, so each
  next round downloaded the cut range again and applied it from its first
  row: one range was fetched 117 s and 150 s into the load and cut both
  times. A record lost with the worker, or with the client an app recreates
  after a failure, sent the unit back to every range since its last
  `SUB_END`.
- **Fail closed at the clear too.** The first-page delete uses the §3.3
  matching rule *including its fail-closed clause*: with no local
  scope-column mapping for an effective key, the client MUST NOT clear
  the table, MUST mark the unit failed with
  `sync.scope_revoked` (a fatal configuration error — stop syncing the
  unit), and MUST NOT persist the unit's `SUB_END` values. The
  failure is unit-local: the rest of the response still applies, and the
  failed unit leaves the registration list.
- Rows-segment blocks are applied transactionally per §1.4/§5.2; a
  SQLite image applies in committed chunks (§5.3). The resume token is
  persisted only at `SUB_END`; a crash mid-image resumes after the image's
  last committed chunk, and a crash mid rows segment applies the segment
  again (the version guard skips every row of a re-applied block).
- **Segment rows carry their server version** (per-row `serverVersion`
  in SSG2, §5.2; the `_syncular_version` column in sqlite images, §5.3).
  A client MUST store it as the row's last-known `server_version`,
  exactly as it stores a `COMMIT` change's `rowVersion` (§4.5):
  segment-applied rows participate in §6.2 `baseVersion` conflict
  detection identically to commit-delivered rows — a bootstrapped
  client can push optimistic-concurrency writes immediately, with no
  commit delivery in between.

### 5.7 `SEGMENT_INLINE` frame

Payload = one complete rows segment (§5.2, including magic). A payload
that is not a structurally valid rows segment is a decode error
(`sync.invalid_request`, per §5.2's error-code rule; the column-table
schema check remains the receiver's, and the raw payload bytes are
preserved for re-encoding like any other binary field). Servers
SHOULD inline segments smaller than 256 KiB (uncompressed) to avoid a
second round-trip for small tables; servers MUST NOT inline sqlite
segments. Semantics are identical to a referenced rows segment.

### 5.8 Compression

Transport compression for segments is §1.3 applied to the §5 delivery
paths; this section pins the shipped posture. The invariants first —
each already normative elsewhere, restated because this is where they
bite:

- `segmentId` hashes **uncompressed** bytes (§5.1); nothing in this
  section is visible to identity, golden vectors, or cache keys.
- Clients MUST handle `Content-Encoding` transparently (native fetch
  decompression, §0 — no decompression code in the client bundle) and
  MUST verify the content address over the decoded bytes.
- Servers MUST NOT double-compress: segment bytes are stored and
  addressed uncompressed; compression is applied per response by the
  serving hop, never baked into the stored object. A serving hop that
  encodes the body itself MUST mark it as encoded where the runtime
  would encode a response that declares `Content-Encoding` again. On
  Cloudflare Workers the reference route sets `encodeBody: 'manual'`;
  without it workerd gzips the gzip body and a client that decodes once
  fails §5.1 verification.

Shipped defaults (reference server; decided 2026-07-03 on measured
data — 100k-row bench table, Bun 1.3):

- **Direct endpoint (§5.5): compress both formats**, negotiated from
  the request's `Accept-Encoding` — `zstd` preferred, `gzip` fallback,
  identity when the client offers neither. Measured: rows segments
  (7.2 MB) compress 6.2× in 8 ms (zstd) / 7.7× in 42 ms (gzip); sqlite
  images (7.8 MB) compress 3.4× in 14 ms (zstd) / 51 ms (gzip);
  client-side decompression ≤ 8 ms either way. The transfer saving
  dwarfs the CPU cost on any real network, and the latency-critical
  image lane keeps its §5.3 win: 14 ms of zstd against a 3.4× smaller
  multi-MB transfer. The 304 path is unaffected; `Vary` includes
  `Accept-Encoding` (§5.5).
- **Signed-URL path (§5.4): objects are stored and served
  uncompressed.** The content address pins the stored bytes and
  presigned GETs serve them verbatim (§5.4 equivalence rule); a host
  MUST NOT store pre-compressed bytes under the segment id. Transfer
  compression on this path is a deployment concern (CDN edge
  compression), deliberately out of protocol scope.
- **Inline segments and WS-delivered frames: no per-segment
  compression.** They ride inside the SSP2 stream, whose transport
  compression is §1.3's concern (§0: compression moves to the
  transport — there is no compression field anywhere in SSP2).

### 5.9 Blobs — file attachments

Blobs are opaque
byte payloads (images, documents, arbitrary files) too large or too binary
to ride inline in rows. A row **references** a blob through a `blob_ref`
column (§2.4 tag 7); the bytes live as **content-addressed objects** in the
same store family segments use, uploaded before the referencing row is
pushed and downloaded on demand — never in the pull stream. Blobs reuse the
codec (rides `json`), the content-address discipline (§5.1), the store
abstraction, and the signed-URL machinery (§5.4); the genuinely new
surfaces are the reference index, the download authorization rule, and the
client cache lifecycle.

**Explicit non-goals this rung** (deferred until evidence demands):
chunked/resumable upload, client-side encryption, blob versioning
(content addressing makes bytes immutable — a "new version" is a new blob
and a row update to the new ref), and inline-blob optimization (small
blobs still round-trip as an upload + a `blob_ref`, never embedded in the
row payload).

#### 5.9.1 The `blob_ref` value — canonical BlobRef

A `blob_ref` column value is a `str` carrying a **canonical BlobRef JSON
document**. The shape is pinned (so the digest, the codec round-trip, and
cross-implementation rendering all agree):

```json
{"blobId":"sha256:<64 lowercase hex>","byteLength":<int ≥ 0>,
 "mediaType":"<string>","name":"<string>"}
```

- `blobId` (**required**): `"sha256:"` + lowercase-hex SHA-256 of the blob
  bytes — the content address, identical in form to `segmentId` (§5.1).
- `byteLength` (**required**): non-negative integer within the i64
  safe-integer contract (§0), the blob's uncompressed size.
- `mediaType` (**optional**): an advisory MIME type; the server never
  parses or trusts it (content addressing is over bytes, not type).
- `name` (**optional**): an advisory display filename.

A `blob_ref` value is valid when three checks pass, in this order:

1. the text is a valid JSON document under the Conventions JSON validity
   rule;
2. the parsed value is an object with the shape above: no unknown keys,
   `blobId` well-formed, `byteLength` an integer in `[0, 2^53−1]`,
   `mediaType` and `name` strings when present;
3. the text is byte-identical to the **canonical serialization** of the
   parsed fields.

The canonical serialization writes the keys in the order `blobId`,
`byteLength`, `mediaType`, `name`, omits absent optional keys, has no
insignificant whitespace, writes `byteLength` as the shortest decimal
integer (no sign, fraction, exponent or leading zero), and escapes strings
as ECMAScript `JSON.stringify` does: `"` and `\` as `\"` and `\\`,
U+0008, U+0009, U+000A, U+000C and U+000D as `\b`, `\t`, `\n`, `\f` and
`\r`, every other code point below U+0020 as `\u00` plus two lowercase
hex digits, and nothing else. Reordered keys, duplicate keys, whitespace
and a `byteLength` written `1e2`, `3.0` or `-0` all fail check 3. A
failure is a **row-codec decode error** (`sync.invalid_request`, in §5.2's
closed list) on every decode path: `COMMIT` payloads, segments, conflict
`serverRow` and push payloads. The BlobRef is host-opaque beyond this
shape check: the codec preserves the raw string byte-for-byte for
re-encoding exactly as it does a `json` value.

A `blob_ref` column is nullable like any other; NULL means "no
attachment". Two rows MAY reference the same `blobId` (content dedup is
the point). A `blob_ref` column is never a primary key (`rowId` rendering
excludes it, the same rule as `bytes`).

#### 5.9.2 The blob store and existence model

Blob bytes are **content-addressed objects** keyed by `blobId`, held in
the same store family as segments (a `BlobStore` sharing the S3/R2 backend
and its presign machinery; the reference server ships an in-memory, a
SQLite, and an S3-backed store, mirroring segments). Unlike segments,
blobs are **durable**, not TTL cache entries: a blob referenced by a live
row must remain downloadable indefinitely (§5.9.5 B3).

Existence model for this rung (kept minimal and honest):

- **Upload-before-reference.** A client uploads blob bytes (§5.9.3)
  *before* pushing a row that references the `blobId`. The content address
  is known client-side, so the upload needs no server round-trip to
  discover the id.
- **A push referencing an absent blob fails loud** (§5.9.6): the commit is
  `rejected` with `blob.not_found`. This makes "referenced ⇒ present" an
  enforced invariant, not a hope.
- **Orphans are swept, not row-tied-deleted.** A blob uploaded but never
  referenced (an abandoned upload) becomes an orphan. Row-tied deletion
  ("delete the bytes when the last referencing row is deleted") is a hard
  distributed-GC problem — refcounting across partitions, races with
  in-flight uploads, replay — and is **deliberately out of scope this
  rung**. Instead: a blob unreferenced by any live row for longer than a
  host-configured grace period (default 24 h, comfortably longer than any
  upload→push window) is eligible for a **host-scheduled sweep**
  (`blobStore.sweepOrphans(olderThanMs)`), analogous to segment TTL
  expiry. The sweep consults the reference index (§5.9.4): a blob with
  zero index entries and an upload age past the grace period is deleted.
  Deleting a still-referenced blob is a host bug; the sweep never does it.
  The sweep MUST read the reference index for a candidate again right
  before deleting it, so a reference that lands while the sweep runs keeps
  its blob. A blob's upload age runs from its latest upload: the store's
  recorded upload time, or, for an object a presigned PUT wrote without
  Syncular metadata, the object store's last-modified time. An object with
  neither is never swept. An idempotent re-upload of an existing blob
  (§5.9.3) sets the recorded upload time to the re-upload time, which
  restarts its grace period.

#### 5.9.3 Upload — `PUT <mount>/blobs/{blobId}`

The fourth mounted route (§1.1). Request carries **normal host
authentication** (the same `authenticate(request)` as `/sync`); the body
is the raw blob bytes (`Content-Type: application/octet-stream`,
`Content-Encoding` per §1.3 handled by the serving hop — the server hashes
the *decoded* bytes).

- The server **MUST verify the content address**: SHA-256 of the received
  bytes, rendered `"sha256:"+hex`, MUST equal the `{blobId}` path
  parameter. A mismatch is HTTP 400 `blob.hash_mismatch` (non-retryable —
  the client computed the wrong id or corrupted the body). This is the
  whole trust model: a client cannot poison a content address, because the
  server recomputes it.
- A blob that already exists (same `blobId`) is an **idempotent success**
  (HTTP 200) — content addressing makes re-upload a no-op; the server MAY
  skip re-storing identical bytes.
- The upload's `Content-Type` is the blob's media type; the server records
  it unless it is `application/octet-stream`. A re-upload that declares a
  media type for a blob stored without one records it. A recorded media
  type never changes.
- The server MAY enforce a **maximum blob size** (host-configured); an
  over-limit body is HTTP 413 `blob.too_large` (non-retryable). The
  server enforces it on the declared `Content-Length` before reading the
  body and again on the decoded byte count while reading, so it never
  buffers an over-limit body.
- On success the response is HTTP 200 with an empty body; the blob is now
  present for reference by a subsequent push. Upload authorization is
  **host authentication only** — uploading bytes is not a scope-bearing
  act (the uploader already holds the bytes; content addressing means the
  id discloses nothing). Read authorization is enforced at *download*
  (§5.9.5), which is where a `blobId` could otherwise become a capability.

**Presigned upload — direct-to-storage (`POST <mount>/blobs/{blobId}/upload-grant`).**
A capability, not a fallback (the §5.4 doctrine): when the host configured
a presigned-upload store the client MAY skip the server bandwidth path and
`PUT` the bytes straight to the object store. The direct upload above
(`PUT <mount>/blobs/{blobId}`) **remains the path** when no presign config
exists — no server ever *requires* the grant flow, and a client that gets
no grant simply streams through the server (§5.9.7 B4 flushes either way).

The grant flow, three hops, no new trust model:

1. **Ask.** `POST <mount>/blobs/{blobId}/upload-grant` under **normal host
   authentication** (the same `authenticate(request)` as `/sync` and the
   direct PUT), body `{"byteLength":<int ≥ 0>,"mediaType":"<string>"?}` —
   the JSON envelope, not raw bytes. The `{blobId}` is the client-computed
   content address (the client holds the bytes; content addressing means it
   knows the id before any round-trip, §5.9.2).
2. **Authorize + presign.** Upload authorization is **host authentication
   only**, identical to the direct PUT — uploading bytes is not a
   scope-bearing act, because the id discloses nothing and the object
   store verifies the signed content address on the PUT. *Any
   authenticated actor may obtain a grant within the host size cap.* The
   server enforces the §5.9.3 size cap **here, up front**, against the
   declared `byteLength`: an over-cap request is HTTP 413 `blob.too_large`
   before any URL is minted (the direct path's streamed-byte cap check is
   gone from the object-store hop, so the cap MUST be applied at grant
   issuance). If the blob already exists (idempotent §5.9.3), the server MAY
   return no URL and a present marker — the client then skips the PUT. The
   server presigns a **single** PUT (never a multipart or chunk protocol —
   an explicit non-goal, this rung and the next; resumable upload, when it
   comes, is provider multipart behind this same grant, never our own chunk
   framing) whose signed object key embeds exactly the `{blobId}` and whose
   expiry obeys the §5.4 TTL guidance (≤ 15 min). The presign MUST bind
   the PUT to the declared `byteLength` and to the content address: an
   S3-compatible grant signs `content-length` (the declared `byteLength`)
   and `x-amz-checksum-sha256` (the `{blobId}` digest, re-encoded from 64
   lowercase hex digits to the base64 of its 32 raw bytes) beside `host`,
   so the object store rejects a PUT of any other size (signature mismatch)
   or any other bytes (checksum mismatch). Response:
   `{"url":"<presigned PUT>","urlExpiresAtMs":<i64>}` (the JSON envelope;
   `urlExpiresAtMs` present iff `url` is, the §5.4 pairing), or
   `{"present":true}` for the idempotent-skip case.
3. **PUT direct.** The client `PUT`s the raw bytes to `url` with **no host
   authentication attached** and with the `x-amz-checksum-sha256` header
   (the `{blobId}` digest in the step 2 encoding, taken from the blob id
   without hashing the body again; `Content-Length` comes from the body)
   — the presigned URL is the entire grant, the
   §5.4 rule verbatim: a signed URL points at an object host that must never
   see host auth. All §5.4 client URL MUSTs apply: no `PUT` at or past
   `urlExpiresAtMs`; a failed `PUT` (expired, transport error, non-success
   status) **invalidates the grant** — the client MUST NOT fall through to
   the direct `PUT` endpoint under the grant's authority (a second delivery
   under a different auth story is the fallback class SSP2 removes). Recovery
   is a *fresh* grant request (which re-authorizes and re-presigns), or — a
   client MAY, as a capability choice, stream the same bytes through the
   direct `PUT <mount>/blobs/{blobId}` endpoint instead, because that is a
   **different, host-authenticated capability**, not a fall-through of the
   grant (the direct endpoint was always the client's other path, §5.9.7 B4).

**The content address is still the whole trust model.** On the direct PUT
the sync server recomputes it; on a presigned PUT the object store
recomputes it from the signed checksum. Without that binding, an actor who
knows a file's `blobId` could PUT other bytes under it: the object would sit
at the honest key, the §5.9.6 push existence check (a HEAD/`has`) would
pass for every client referencing that file, those clients would skip their
own upload, and every download would fail the §5.1 check. Signing the size
and the checksum closes that: a mismatching PUT is refused by the object
store and leaves no object behind. The §5.9.5 download check still
re-verifies the content address over the received bytes on every consumer.

#### 5.9.4 The reference index

The server maintains a **blob reference index**: for each
(partition, `blobId`), the set of (table, rowId) rows that currently
reference it, derived from applied `blob_ref` column values. It is the
exact analogue of the §3.1 scope index — maintained on the write path, in
the same commit transaction as the row write (§6.4), never scanned for:

- On an applied **upsert** whose row has a non-NULL `blob_ref` column, the
  server inserts an index entry (partition, blobId, table, rowId). If the
  upsert *changes* the column from one blob to another (or to NULL), the
  old (rowId → old blobId) entry is removed in the same transaction.
- On an applied **delete**, all index entries for that (table, rowId) are
  removed.
- The index feeds two consumers: the **download authorization rule**
  (§5.9.5 — "is there a referencing row the actor may see?") and the
  **orphan sweep** (§5.9.2 — "does any live row reference this blob?").

This is additive to storage: it is the blob analogue of the mandated
commit→scope inverted index (§3.1), and Postgres/SQLite implement it as
one covering-indexed table.

#### 5.9.5 Download — `GET <mount>/blobs/{blobId}` and authorization

Blobs are fetched **on demand**, never delivered in the pull stream. The
download path is the segment path's twin (§5.5): re-authorization on every
request, native + presigned signed-URL issuance, no bearer-capability.

**The authorization rule — a `blobId` is never a capability.** The server
MUST verify the actor is authorized to see the blob, and authorization
**derives from the referencing rows, not the blob id**:

> The actor may download `blobId` iff **at least one row in the reference
> index for (partition, blobId) is one the actor may pull** under the read
> rule (§3.2): resolve the actor's allowed scopes once under the request's
> authentication context (§3.2 step 3, §1.1), and for each candidate
> referencing row, test whether some unit on one of the row's declared
> variables, requesting the row's stored value, is active (§3.2 rules 4–6,
> wildcard fence included) and its effective scopes match the row's stored
> scopes. The first row that passes authorizes the download; if none pass
> (or the index is empty, or `resolveScopes` threw), the download is
> **HTTP 403 `blob.forbidden`** (never 404 — leaking
> existence-vs-authorization is the same class of footgun §5.5 closes for
> segments).

A one-variable unit decides the rule: every row a unit over several
variables delivers, some one-variable unit on one of those variables
delivers too. Write sets (§3.4) play no part, so a read-only scope (a
declared variable outside every write set) downloads the blobs of the rows
it pulls. A blob is referenced by rows across potentially several scopes,
not built for one effective-scope set, so there is no single scope digest
to bind as segments do. The reference index makes the check a bounded
indexed lookup (candidate rows for the blob) followed by the per-row test.
DECISION (2026-11-25): until 0.107.1 the check was the §3.4 write-path
check, so an actor holding only a read-only scope pulled a row and its
`blob_ref` and then got `blob.forbidden` for the blob.

- **Inline delivery.** After authorization passes, the server reads the
  blob and streams it as stored with identity encoding and
  `Content-Length`. It answers them with the media type the blob store
  recorded for the blob (§5.9.3), so a
  browser element that points at the route (`<img src>`) renders them.
  The response always carries `X-Content-Type-Options: nosniff` and
  `Content-Security-Policy: sandbox; default-src 'none'`: the media type
  is uploader-declared, and a blob never runs as a page of the server's
  origin. A blob stored without a media type, or with one that contains
  `application/json`, is answered as `application/octet-stream`, because a
  JSON content type on a download response is reserved for the signed-URL
  envelope below. A client reads the body once and treats it as the
  envelope only when it is JSON with a string `url`.
- **Unknown blob.** An authorized download with no object in the blob
  store answers HTTP 404 `blob.not_found`. The server checks authorization
  before checking object existence for either delivery mode.
  A client MUST classify only an actual HTTP 404 from the blob download
  endpoint as `blob.not_found`. Network, TLS, body-read, and other HTTP failures
  retain their transport or authorization meaning. A failed signed-URL fetch
  invalidates that grant and MUST NOT establish that the blob is absent.
- **Signed URLs — always-issue (no capability negotiation).** When the host
  configured signed URLs, download **is** served as a signed URL: after the
  row-derived authorization above passes, the server returns
  `{"url":"<presigned GET>","urlExpiresAtMs":<i64>}` and **does not stream
  the bytes** (the whole point — the sync server exits the download egress
  path). Native HMAC token (payload
  `{"v":1,"blob":"<blobId>","aud":"<partition token>","exp":<unix
  seconds>}` — note it binds `blob` + `aud`, **not** a scope digest,
  because authorization was resolved against the referencing rows at
  issuance, immediately after the reference-index authorization check
  above; the object is immutable, so an issued URL is a
  short-TTL bearer grant to exactly those bytes) or delegated presign (the
  signed object key embeds the `blobId`). **Why always-issue, not accept-bit
  negotiation** (the pinned decision): segments gate URL issuance on accept
  bit 3 (§5.4) because a segment descriptor rides the *pull stream* to a
  client that may be unable to fetch a bare URL — so the server must know at
  descriptor-emission time whether to embed one. A blob download is a plain
  request/response on `/blobs/{blobId}`: the response envelope carries the
  URL, and a client that cannot consume it re-requests without any negotiated
  bit. Always-issue is *harmless* because the authorized endpoint is the same
  route — there is no descriptor stuck on a stream — and *simpler* because it
  needs no accept-bit plumbing on a non-pull path. The reference clients
  always consume the URL when present; a client that does not understand the
  field re-requests and the host MAY serve inline for a request that signals
  no URL capability, but that inline path is a host convenience, not a
  protocol negotiation. All §5.4 client MUSTs apply verbatim: the URL is the
  entire grant (no host auth attached), no fetch past `urlExpiresAtMs`,
  failure invalidates and recovery is a fresh download request — never a
  fall-through. TTL SHOULD be ≤ 15 minutes; the revocation window equals the
  TTL (a fresh download request re-authorizes every time).

**The recovery rule (mirrors §5.4, pinned).** A blob download URL is a
descriptor with exactly one delivery attempt. A client that received
`{url, urlExpiresAtMs}`:

- MUST fetch the bytes from `url` with **no host authentication** attached
  (§5.4: the URL points at a CDN/object host that must never see host auth).
- MUST NOT start a fetch at or past `urlExpiresAtMs` (client clock).
- MUST stop reading once more bytes than the BlobRef's `byteLength`
  arrived, when the caller supplied the BlobRef, and fail the fetch with
  `sync.invalid_request` before the content-address check (the §5.4 read
  cap; inline and url paths alike).
- MUST verify the §5.1 content address over the received bytes before
  caching — a mismatch is a failed fetch, exactly as on the inline path.
- On any failure (expired before fetch, transport error, non-success status,
  or content-address mismatch) MUST NOT fall through to a second delivery of
  the same download response. **Recovery is re-requesting the authorized
  endpoint** (`GET <mount>/blobs/{blobId}`), which re-authorizes against live
  rows (§5.9.5) and mints a *fresh* URL. Because a blob download is a single
  request (not a bootstrap stream), a failed URL simply means the client
  calls `fetchBlob` again — there is no cursor or resume token to leave
  unpersisted; the cache stays a miss until a fetch succeeds. This is the
  §5.4 rule 5 discipline reduced to its blob shape: failure ⇒ re-request,
  never fall-through.
- Response headers on the direct path: `Content-Type` per the inline
  delivery rule above; `ETag: "<blobId>"`;
  `Cache-Control: private, max-age=0`; `Vary: Authorization`. The
  signed-URL envelope carries the same `ETag`, `Cache-Control` and `Vary`.
  `If-None-Match` with a matching ETag returns 304. Blobs are opaque
  bytes; the server MUST NOT re-compress at rest (content address =
  stored bytes, §5.8 rule). Transport compression is optional; the
  reference server serves identity.

#### 5.9.6 Push-time existence check

The point where "referenced ⇒ present" is enforced (§6.6 restates it in
push terms). During push apply (§6.4), for every upsert operation whose
row carries a non-NULL `blob_ref` value, **the server MUST verify the
referenced `blobId` exists in the blob store before the commit is
applied**. An absent blob rejects the operation with **`blob.not_found`**
(non-retryable in the sense that *this* payload won't succeed until the
blob is uploaded; the client's recovery is to upload the blob and re-push,
which the outbox does automatically since the commit stays pending). The
check runs inside the commit transaction, so a commit that references any
absent blob is rolled back whole (§6.4). Delete operations carry no row
payload and reference no blob — they skip the check.

#### 5.9.7 Client cache lifecycle (constraints B1–B4)

The client stores blob bodies in its SQLite database under the following
normative constraints:

- **B1: Content-addressed cache.** `_syncular_blobs` keys each body by
  `blobId` and stores its bytes, byte length, media type, and creation time. The
  body row is immutable. The client does not store a derived reference count.
  When retention needs the current references, the client
  selects valid `blobId` values directly from the visible `blob_ref` columns.

  The client MAY enforce a cache size cap. It evicts bodies in
  ascending creation timestamp and then `blobId` until the total reaches the cap. A body is
  eligible only when it needs no upload, no pending commit dependency names
  it, and no visible row references it. If every body above the cap is
  retained by one of those conditions, the cache stays above the cap.
  Cache hits do not write blob metadata.
- **B2: Eviction and revocation.** Ordinary row deletion leaves an
  unreferenced body available for later cache eviction. Scope revocation
  deletes bodies that have no remaining visible reference, pending upload,
  or pending commit dependency. The client evaluates visible references
  after applying the purge and replaying its remaining outbox.
- **B3: BlobRefs remain resolvable.** A `blob_ref` value contains the complete
  download key. A cache miss uses that `blobId` to request an authorized
  download under §5.9.5. Retention bookkeeping adds no authority.
- **B4: Upload state and commit dependencies.** `_syncular_blob_uploads`
  carries one small durable row for each staged body. Keeping mutable upload
  state outside `_syncular_blobs` prevents upload completion from rewriting a
  large body row. When the client appends an outbox commit, it extracts the
  commit's local cached `blob_ref` values
  and writes `(commit_id, blob_id)` rows to `_syncular_blob_commit_refs` in
  the same transaction as the outbox row. A server-resident reference whose
  body is absent locally creates no local dependency and proceeds to the
  server existence check in §5.9.6.

  The sync loop validates and uploads staged bodies before pushing commits.
  Successful byte delivery deletes the upload row; it does not delete a commit
  dependency. Applied, cached, rejected, and revoked commits delete their own
  dependencies in the same transaction that deletes the outbox row. A sibling
  commit dependency continues to retain a shared body.

The client uses exactly `_syncular_blobs`, `_syncular_blob_uploads`, and
`_syncular_blob_commit_refs` for blob cache state. It MUST NOT derive commit
dependencies through SQLite triggers or startup backfill, and it MUST NOT
maintain stored refcounts. A client that finds an older local blob table layout MUST fail with
`sync.schema_mismatch`. The client does not migrate or interpret the older
layout.

Upload staging MUST snapshot and hash the supplied byte view, then atomically
insert or update `_syncular_blobs` and insert `_syncular_blob_uploads`. If that
transaction fails, the client MUST report the storage failure and preserve the
pre-call body, metadata, and upload state. A failed stage MUST NOT run cache
eviction. Retrying after repair MUST use the same content address and leave one
body row.

Before uploading a queued body or accepting an already-present upload grant,
the client MUST validate its local byte type, byte length, upload metadata, and
SHA-256 content address. A missing body, invalid stored value, or content
mismatch MUST fail the sync round with `sync.local_corrupt`. A storage read or
upload-state update failure MUST also fail the round. The client MUST NOT push
or drop the referencing commit, delete its dependency, or clear failed upload
state. Successfully uploaded earlier bodies may have no upload row; their
pending commit dependencies continue to retain them.

A server that refuses a staged body with a non-retryable error code (for
example `blob.too_large`) gives that body its final outcome. The client deletes
the body's upload row, drops every outbox commit that names the body in
`_syncular_blob_commit_refs` through the incompatible-commit path of §7.4.4
with the server's code as the rejection code, and continues the round without
those commits. A retryable refusal, or a failure that carries no server code
(the TypeScript `sync.transport_failed`, a Rust transport error whose details
lack the server's `retryable: false`), fails the round and keeps the upload
row and the commits.

Client download resolution: a query/read that surfaces a `blob_ref` value
gives the app the `blobId` + metadata; the app requests bytes through the
client's blob API, which returns a cache hit if present (no network) or
fetches via the blob transport (§5.9.5) and populates the cache. **A cache
hit MUST avoid re-download** — the conformance harness asserts this with a
download counter.

### 5.10 CRDT columns — opt-in collaborative state

A `crdt` column
(§2.4 tag 8) carries opaque CRDT bytes — a Yjs update, a state, an RGA log
— that the **server merges** on push instead of last-write-wins overwriting
or `baseVersion`-conflicting. This is the hybrid-consistency pillar:
a table mixes ordinary LWW/optimistic columns and CRDT columns freely, and
each column type gets the consistency model it needs, on the same row and in
the same commit. The merge function is **pluggable** (the core stays
dependency-light and Rust-portable), and the exact §6.2 interaction is
pinned below.

**Explicit non-goals this rung** (deferred until evidence demands): CRDT
state-vector hints on the wire (kept out of the SSP2 core, §0; a delta-request
optimization, not correctness), client-side merge (merging is server-side
this rung — see §5.10.4), presence/awareness (a §8.6 reserved extension, not
a column type), and more than one built-in `crdtType` (`yjs-doc` only;
the registry is open for hosts to add others).

#### 5.10.1 The schema-IR shape and `crdtType`

A `crdt` column declares, beyond the tag, a **`crdtType`** name — a string
selecting the server-side merger (this rung defines exactly one:
`'yjs-doc'`). `crdtType` is schema-IR metadata: it is **never encoded on
the wire** (the SSG2 column table carries only name/type-tag/nullable, and
`crdt` shares the `bytes` tag), so it neither appears in golden vectors nor
participates in the §5.2 column-table validation — a receiver validates a
`crdt` column as a `bytes` column by tag, and the `crdtType` is a local
concern of whichever side merges. A schema whose `crdt` column names an
unknown `crdtType` is a **compile-time server bug** (rejected before
serving), never a wire error.

A `crdt` column is nullable like any other; NULL means "no CRDT state yet"
(the empty document). A `crdt` column is never a primary key or a scope
column (`rowId` and scope rendering exclude it, the same rule as `bytes`).

#### 5.10.2 The merger registry (`CrdtMerger`) — pluggability

The server core MUST NOT hard-depend on any CRDT library. Merging is a host
capability supplied through the request context (§ server B2): a
**`CrdtMerger` registry** mapping `crdtType` → a merge function

> `merge(stored: bytes | null, incoming: bytes) → merged: bytes`

where `stored` is the column's current value (`null` if the row is new or
the column was NULL) and `incoming` is the pushed value. The result is the
new column value written to storage and emitted in the change. A merger MUST
be **commutative, associative, and idempotent** over the updates it consumes
(the CRDT contract — this is what makes concurrent-order-independent
convergence and idempotent replay hold); the reference `yjs-doc` merger
satisfies this because Yjs updates are a CRDT.

The registry is optional in the context. If a table has a `crdt` column but
**no merger is registered for its `crdtType`**, a push touching that column
fails the operation with the new code **`sync.crdt_merge_failed`**
(category `internal`, non-retryable, action `inspectServer` — a server
misconfiguration, fail loud) and rolls the commit back (§6.4). A merger that
**throws** produces the same rejection. `sync.crdt_merge_failed` never rides
the pull stream and is never a `SUB_START` reason — it surfaces only as a
push operation-result `error` record (§6.3).

The reference `yjs-doc` merger lives in a **separate package**
(`@syncular/crdt-yjs`), not in core or server — Yjs enters the dependency
tree there and nowhere else. `packages/server` and `packages/core` stay
Yjs-free; a host opts in by importing the merger and putting it in the
registry, exactly as it opts into a blob store (§5.9.2). Placement rationale:
the merger and the client Yjs helper (§5.10.4) are two faces of the same
Yjs binding, so one small package owns both.

#### 5.10.3 The §6.2 push interaction — the pinned merge semantics

This is the heart of the rung. On a push **upsert** against a row (§6.4
apply), after the §3.4 scope-column check and the §6.2 `baseVersion`
resolution, columns split by kind:

1. **`baseVersion` governs only the non-crdt columns.** The §6.2 conflict
   comparison runs over the operation's **present** non-crdt columns
   (`column_version > baseVersion` marks a conflict); `crdt` columns are
   **excluded from the comparison**. The row's single `server_version`
   still increments by 1 on every applied upsert (§2.2).

2. **On a clean apply** (no present comparable column moved past
   `baseVersion`, or `baseVersion` absent, or an insert), each **present**
   `crdt` column's stored value is replaced by `merge(stored, incoming)`
   (§5.10.2) — **never** the raw pushed bytes. An **absent** `crdt` column
   is unchanged. Present non-crdt columns write; absent columns are
   unchanged (§6.2). The merge runs inside the commit transaction (§6.4),
   so it is part of the atomic apply: a throwing/absent merger rejects the
   whole commit.

3. **On a conflict** (a present non-crdt column moved past `baseVersion`),
   the operation is rejected `sync.version_conflict` and the commit rolls
   back atomically (§6.4) — **no merge is applied**, preserving commit
   atomicity (a half-applied commit is impossible, §6.4). The crdt edit is
   not lost: the client rebases (§6.5) and re-pushes. The conflict record's
   `serverRow` carries the **current** (already-merged, from prior clean
   applies) crdt column state, so the rebasing client sees live collaborative
   state without another round-trip.

**A crdt-only operation merges cleanly, with or without `baseVersion`.** A
sparse operation (§6.1) that presents only `crdt` columns — plus the
immutable primary key every payload carries — has no comparable column and
therefore never conflicts, regardless of how far the row's other columns
have advanced. This is what makes concurrent collaborative editing
conflict-free: two clients editing the same `crdt` column concurrently each
push a crdt-only patch, both merge, and the merger's commutativity makes the
result independent of arrival order (Appendix B.14). A mutation that *also*
presents non-crdt columns gets optimistic concurrency on exactly those
columns — a concurrent change to any of them fires rule 3, with the crdt
state merged into the winner's row (rule 2 on the winning push) and surfaced
in the loser's `serverRow`.

Consequences, all normative:

- A `crdt` column **never** produces `sync.version_conflict` on its own
  account; conflicts are a non-crdt-column phenomenon.
- CRDT merges do **not** create a distinct commit shape: the merged column
  rides the ordinary upsert change (§4.5) with the row's incremented
  `server_version`. Subscribers receive the merged bytes as a normal row
  upsert — no CRDT-specific delta frame exists (§0: crdtStateVectors
  dropped; frame `0x18` stays reserved).
- **Idempotent replay is doubly safe.** A push replayed under the §2.3
  idempotency key returns the persisted result `cached` and is **not
  re-merged** (the merge already happened in the original apply). Even if a
  buggy client bypassed idempotency and re-pushed identical crdt bytes, the
  merger's idempotency (§5.10.2) makes the re-merge a no-op — Yjs updates
  are idempotent by CRDT nature. Offline outbox replay (§7.2) therefore
  converges regardless of how many times a crdt update is delivered
  (Appendix B.14 offline scenario).

#### 5.10.4 Client semantics — push updates, server merges

**Decision (pinned): clients push CRDT updates; the server merges; clients
apply the server-merged state on delivery.** The rejected alternative was
"push the full merged document state as the column value." Justification:

- **The pushed value is a Yjs update.** A client may push a delta computed
  against a state vector (a keystroke is then a few bytes) or the document's
  full state as one update; the merger accepts both. The shipped helpers push
  the full state (`Y.encodeStateAsUpdate(doc)`); a smaller delta is an
  application choice.
- **Server-side merge keeps the client thin and the core portable.** The
  merge (the only place a CRDT library is *required*) lives server-side in
  one pluggable function; the client only needs to *produce* updates and
  *apply* merged state — which a Yjs `Y.Doc` does natively, and which a
  native (Rust) app can defer entirely this rung (§5.10.5).
- **Idempotency covers the replay hazard.** The one risk of update-push
  over state-push is double-application of a replayed update; §5.10.3
  pins it closed twice over (idempotency-key `cached` + merger idempotency).

Mechanics for a Yjs client (reference TS path, `@syncular/crdt-yjs`):

- A `crdt` column is backed by a `Y.Doc` per (table, rowId, column). A local
  edit mutates the doc and yields a Yjs **update** (the bytes since the last
  push). The client writes those update bytes as the column value in a
  crdt-only sparse operation (§5.10.3), applies them to the local doc
  optimistically (§7.1), and pushes.
- On delivery of the server-merged column value (a pull `COMMIT` upsert, a
  segment row, or a conflict `serverRow`), the client applies the merged
  bytes into the local `Y.Doc` — idempotent, so a value that already
  incorporates the local edit is a no-op. The doc's text/map/array is the
  app-visible collaborative value; the raw column bytes are the transport.
- The stored column value is thus always "the latest server-merged bytes",
  and the local doc is "server-merged ⊕ local-pending". This mirrors the
  §7.1 outbox-replay-on-top model exactly, one layer down.

The reference row-value surface keeps the column a plain `Uint8Array` in
generated types (§ typegen); the `Y.Doc` accessor is a helper in the client
package (`@syncular/crdt-yjs`), **not** in generated code — codegen has no
Yjs dependency, matching the core/server rule.

#### 5.10.5 Native (Rust) clients

The Rust client does **not** merge (merging is server-side, §5.10.3). It
MUST round-trip `crdt` column bytes through push / pull / segments
byte-for-byte — a `crdt` column is a `bytes` column to the codec, so this is
free — and expose the bytes to the app. A native app integrating a CRDT
library (the `yrs` crate is the Rust Yjs port) applies and produces updates
in app code exactly as the TS client's helper does; the Rust core also ships
`yrs`-backed helpers behind the `crdt-yjs` feature of `syncular-client`
(`crdtApplyUpdate` and the related commands). The text helpers
(`crdtInsertText`, `crdtDeleteText`) count `index` and `len` in UTF-16 code
units, as `Y.Text` does in the TS helper; an offset outside `u32` is
`sync.invalid_request`. What this rung pins for the
native side is the **wire contract**: `crdt` = tag 8 = `bytes`, merged
server-side, exposed as opaque bytes. The conformance pairing (Appendix
B.14) proves this by having the Rust client push **fixture Yjs updates**
(generated by the TS side) and asserting the server-merged result equals the
expected merged bytes — byte-level convergence with no Rust-side merge.

#### 5.10.6 Error codes

One new code: **`sync.crdt_merge_failed`** (§10.2) — a `crdt` column was
pushed but no merger is registered for its `crdtType`, or the registered
merger threw (§5.10.2). Category `internal`, non-retryable, action
`inspectServer`; delivered only as a push operation-result `error` record
(§6.3), rolling the commit back (§6.4). No other new codes: a `crdt` column
that fails `bytes` decode is `sync.invalid_request` like any bytes column,
and there is no download/upload surface (CRDT state rides the row, never a
separate object).

---

### 5.11 Client-side encryption (E2EE) — opt-in per column

Selected columns may be **encrypted end-to-end**: the client encrypts the
value before it leaves the device and decrypts it after it arrives; the
server stores and serves **ciphertext** and never holds a key. This is the
one rung where a value's plaintext is invisible to the server, so its scope
is deliberately narrow and its constraints are hard.

**The architecture — encrypt at the wire boundary, plaintext locally.** The
local SQLite mirror stays **plaintext** (local queries, named queries, and
indexes keep working over real values). Encryption happens only at the
wire boundary: a configured column is encrypted when the outbox **encodes a
commit for send** (§6.1, §7.1) and decrypted when a `COMMIT` (§4.5) or a
rows segment (§5.2) **applies** to the local mirror. The row codec (§2.4) is
**unchanged** — it never encrypts. An encrypted column's **wire and stored
type is `bytes` (tag 6)** regardless of its declared app type; the codec
sees an ordinary `bytes` value carrying the ciphertext envelope below. Both
cores implement encrypt-on-encode and decrypt-on-apply symmetric to each
other; the golden vectors (§ Appendix A) are untouched because no wire tag
or frame is added.

**The schema IR marks the column.** A column's encryption is **app
configuration**, not DDL — it is declared in the generated-client manifest
(`syncular.json`, per-table `encryptedColumns`), not in a migration. The IR
records it as two additive per-column fields (like `crdtType`, never on the
wire): `encrypted: true` and `declaredType` (the pre-flip app type —
`string`, `json`, `integer`, …). The IR's `type` is set to `bytes` (the
wire type). Emitters keep typing the **app-side** value as `declaredType`;
the codec and local storage carry the ciphertext/plaintext per that type.
Columns without `encrypted` are byte-identical in the IR to before this
rung.

Named-query result inference follows the same application boundary. A direct
projection of an encrypted column is typed as its `declaredType` (including
nullability), because every supported query host reads the decrypted local
mirror. It MUST NOT expose the IR's `bytes` wire type in TypeScript, Swift,
Kotlin, or Dart query rows; ciphertext exists only across the wire and in
server storage.

**Hard generate-time errors (fail loud, §typegen).** A generated client
**MUST** reject at generate time:

1. an **encrypted scope column** — scope values are extracted server-side
   (§3.1) and MUST stay plaintext;
2. an **encrypted `crdt` column** — the server merges `crdt` bytes
   plaintext (§5.10.3), which is impossible over ciphertext;
3. an **encrypted primary key** — the pk renders the `rowId` (§2.2), a
   plaintext server-side identity;
4. an `encryptedColumns` entry naming a column the table does not declare;
5. an **encrypted index column**, unique or not: the server indexes
   ciphertext under a random nonce, so a `UNIQUE` index there never fires
   while clients enforce uniqueness on plaintext.

**Optional protected values in shared rows — the sidecar shape.** When a row
mixes shared operational columns with an optional **non-NULL** protected value
(a `NULL` encrypted value is not encrypted and needs no key), the supported
shape is two tables: a **plaintext primary** that carries the shared columns
and leaves `encryptedColumns` empty, and a **sidecar** table that carries the
protected value under its own `encryptedColumns` entry and its own scope
variable, keyed by the primary row id. The sidecar declares none of the
variables of the units that cover the primary: a unit covers every table that
declares all of its variables (§4.1), so a shared variable would put the
sidecar under the primary's units. The sidecar resolves its key by
the normal selection order (configured `keyIdColumns`, then the per-table
default `keyId = table`); the default is sufficient, and
`keyIdColumns` is optional. A client without the sidecar key registers units
that cover the primary and reads every primary column. It **MUST NOT**
register a unit that covers a sidecar it cannot decrypt: decrypt-on-apply runs at the whole-row boundary (§4.5,
§5.6), so an undecryptable sidecar row aborts the remainder of the sync round
and starves unrelated frames in the same response. Presence metadata inside the
encrypted sidecar row **MUST NOT** be the only presence signal for a no-key
client: that client cannot read **any** column of a row it cannot decrypt, so
a plaintext presence column beside the encrypted value is unreadable to
exactly the client that needs it. Such metadata remains valid for keyholders,
and a presence signal intended for no-key clients belongs to the plaintext
primary or to another plaintext shape whose own authorization already covers
the disclosure; otherwise the client reports `unknown` and claims nothing
about whether a value exists. Neither core emits a generate-time diagnostic
for an encrypted column that shares a row with plaintext columns: a correct
encrypted table necessarily mixes a plaintext primary key, scope columns and
key selector with the protected payload, so such a diagnostic would fire on
every correct design.

**The ciphertext envelope — byte-exact, cross-core.** An encrypted column's
`bytes` value is the following envelope. All fields are contiguous, no
padding; the whole thing is the `bytes` payload the row codec length-prefixes
(§2.4). A `NULL` value is **not** encrypted — it stays `NULL` (the null
bitmap already hides it; encrypting NULL would leak nothing and cost a
distinguishable envelope), so an encrypted column is exactly as nullable as
declared.

| Field | Bytes | Value |
|---|---|---|
| `version` | 1 | `0x01` (envelope version; any other byte is `client.decrypt_failed`) |
| `keyIdLen` | 1 | `u8` length of `keyId` in UTF-8 bytes |
| `keyId` | `keyIdLen` | UTF-8 key identifier (selects the key; see below) |
| `nonce` | 12 | AES-GCM nonce (96-bit, the GCM standard) |
| `ciphertext` | rest | AES-256-GCM ciphertext **with the 16-byte tag appended** (the standard "combined" GCM output) |

- **Cipher:** AES-256-GCM. The key is 32 bytes. The GCM **additional
  authenticated data (AAD)** is the empty string (no AAD): key scoping is by
  `keyId`, and binding to table/row is an app choice via the key it selects,
  not baked into the envelope.
- **The GCM plaintext is the declared-type value serialized to canonical
  bytes** by the value serializer below — *not* a re-run of the row codec.
  This makes the envelope self-describing per `declaredType` (both cores
  agree byte-for-byte), and it means a `string`/`json`/`integer` column
  encrypts and decrypts to exactly its declared JS/Rust value.

**Value serializer (declared type ⇄ plaintext bytes), byte-exact:**

| `declaredType` | Plaintext bytes fed to GCM |
|---|---|
| `string` | UTF-8 bytes of the string |
| `json` | UTF-8 bytes of the raw JSON document string (preserved verbatim, §2.4 tag 5) |
| `blob_ref` | UTF-8 bytes of the canonical BlobRef string (§5.9.1) |
| `integer` | 8 bytes, `i64` little-endian (the ±(2^53−1) contract, §Conventions) |
| `float` | 8 bytes, `f64` IEEE-754 little-endian |
| `boolean` | 1 byte, `0x00`/`0x01` |
| `bytes` | the raw bytes verbatim |

`crdt` is absent by rule 2 above. On decrypt, the plaintext bytes are parsed
back per `declaredType` (a `json`/`blob_ref` value is re-validated exactly as
the row codec would, §2.4). A parse failure or a resolved key whose
length differs from 32 bytes is `client.decrypt_failed`.

**Key selection — `keyId` and the keyring.** Every client host takes one
keyring shape, `{ keys, keyIdColumns }`: `keys` maps a `keyId` to its
32-byte key, and `keyIdColumns` maps a table name to one non-encrypted string
column whose row value is the active `keyId`. This supports
per-Practice/per-Facility keys and rotation via an explicit plaintext
key-grant identifier without deriving it from an opaque row id. The selection
order is configured `keyIdColumns`, then the default **per-table**
`keyId = table`. Key resolution runs only when the
sparse presence set holds an encrypted column with a non-NULL value: a patch
that presents no encrypted value encrypts nothing and needs no key. For a
sparse upsert the selector reads the present columns first, then the stored
local row: an absent selector slot falls back to the locally stored value,
while a present NULL never does (absent is not NULL). A missing, encrypted,
empty, or non-string selector with no usable stored value fails locally with
`client.encrypt_failed`; it never falls back to another key. An encode-time
selection or unknown-key failure is a durable client-local rejection for that
commit and never aborts the round. The client encodes, and so rejects, only the
commits the round pushes under its transport gate (§8.8): a commit a `closed`
or `pull` gate holds, or one after a `through` boundary, stays pending with
no outcome until a round pushes it, and the same holds for a persisted value
the current codec refuses.
On encode the client resolves `keyId`, embeds it in the envelope, and encrypts
with the keyring's key for that `keyId`. On apply the client reads `keyId`
**from the envelope** and decrypts with the keyring's key for it, so key
rotation and per-scope keys work without a schema change: the envelope is
self-describing. On apply, a `keyId` the keyring does not hold seals the
row (below); a wrong key (GCM tag mismatch) is `client.decrypt_failed`.

The direct TypeScript client, the remote client and Worker-hosted clients
install the keyring in the client core (inside the leader worker for a Worker
host). Tauri and React Native bridges encode raw keys into local IPC/FFI
commands and the Rust core installs them before encrypted rows are accessed.
The core validates the keyring whole when it installs it: a key that is not 32
bytes fails with `sync.invalid_request` and the details `{ keyId }`. Keys are
client-local configuration and MUST NOT enter SSP2 requests, server logs, or
application telemetry.

**Adding keys while active.** `addEncryptionKeys(keys)` installs keys that
arrive after activation, such as a key a member is granted while editing,
with the same `keys` shape. Every host offers it: the direct, Worker, Tauri
and React Native clients and the Rust command router (`addEncryptionKeys`,
params `{ keys }` in the `$bytes` form of `activateSecurity`). The call:

- is valid only while `securityLifecycle` is `active`. In preflight it fails
  with `client.security_preflight_required`; on a closed client with
  `client.closed`. It never activates the client or changes its lifecycle,
  and it leaves the gate, realtime, the round in flight, reads, units and
  writes as they are;
- is strictly additive. The core validates the whole input before it changes
  anything: a key that is not 32 bytes, or a `keyId` the keyring holds with
  different bytes, fails the call with `sync.invalid_request`, a static
  message and the details `{ keyId }`, and installs none of the keys. The core
  checks the keys in ascending `keyId` order, so `details.keyId` names the first
  offending key in that order on every core; a malformed `$bytes` key at the
  command router counts as a key that is not 32 bytes. A `keyId` held with identical bytes is a no-op.
  `keyIdColumns` does not change;
- runs serialized with the host's other key and lifecycle operations: on the
  TypeScript client's operation chain, on the Worker leader for every tab, on
  the native owner thread. A call that starts before `beginSecurityPreflight()`
  completes before the preflight barrier resolves, and the barrier then
  releases the whole keyring, added keys included. A call that starts after it
  fails with `client.security_preflight_required`;
- reveals in the same serialized step every sealed row whose envelope keys the
  keyring now holds (**Sealed apply** below), one change batch per table. A
  reveal that hits `client.decrypt_failed` fails the call with that code; the
  added keys stay installed.

Native key buffers the call does not install (a refused call, an identical
duplicate) are overwritten before they are dropped.

**Security preflight and key lifecycle.** A host that must authenticate the
device, evaluate a signed quarantine/revocation directive, or recover an
interrupted purge **MUST** be able to open the persistent replica without
exposing or transporting protected application data. Every shipped client host
therefore implements the same two-state lifecycle:

- `preflight`: local bookkeeping/schema open and migration are complete, but
  protected queries, mutations, unit registrations and windows, outbox inspection,
  sync, realtime/presence, blobs, and automatic host-loop work fail with the
  stable client-local code `client.security_preflight_required`;
- `active`: the accepted keyring is installed and the ordinary client surface
  and host loop are available.

`statusSnapshot().securityLifecycle` reports the state. Entering preflight
and activation each emit one change batch that carries the status snapshot
(§7.5), on every host. A reactive store entry whose read or window edit the
gate refuses keeps its last snapshot and reports no error: a live query keeps
its rows, phase and revision, and the outcome, conflict and window entries keep
their last value and loading state. The entry reads or edits again when a
status reports `active`. A refusal that arrives after the client reports
`active` (a native bridge clears its own gate when the activation reply
lands, after the host's status batch) reads again at once. An entry that failed
with any other error is not read again by activation.

Construction with `securityPreflight: true` MUST NOT accept an `encryption`
keyring in the same call. During preflight the host MAY inspect
`securityLifecycle`, `statusSnapshot`, and `localRevision`; it MAY execute the
bounded, application-authorized `purgeLocalData` primitive (§7.3.4); and it MAY
close/shut down the client, set the transport gate (§8.8), or call
`disconnectRealtime`. Entering preflight closes the socket, so that call only
confirms it is closed; it succeeds, as it does on a client that is closed or
not yet created. It MAY read the
creation-time authority policy through `authorityRead(requests)` as defined below.
No other application-data operation is permitted.

**Durable preflight.** The preflight is replica state. Entering preflight, at
construction with `securityPreflight: true` or through
`beginSecurityPreflight()`, writes the meta record `securityPreflightPending`
with the value `1`; the gate closes before the write, so a failed write fails
the call with the gate closed. `activateSecurity` deletes the record in the
step that opens the gate. A client that opens a replica holding the record
starts in preflight whatever its configuration requests, and holds no
configured keyring: keys install only through `activateSecurity`. A native
`create` also opens in preflight when the client it replaces is in preflight
or a preflight was pending at the preceding `shutdown`, and answers
`{ state }` with the lifecycle it opened in. A native `recreateWithSchema` runs
in preflight and keeps the lifecycle. Shutdown and close write no
record, so a client closed while active reopens active. `purgeLocalData`
keeps the record. A TypeScript replica from 0.106.1 or earlier holds no
record and opens in the lifecycle its configuration requests.

**Purge erasure.** After `purgeLocalData` applies its plan, the client MUST
merge every FTS5 index of the replica (`'optimize'`), rewrite the replica
file (SQLite `VACUUM` with `secure_delete` on) and truncate its WAL. SQLite
otherwise keeps a deleted value in freed pages and in WAL frames written
before the purge, and FTS5 keeps a deleted document's tokens in its index
segments, which `VACUUM` copies unchanged. After a truncating checkpoint
that no reader blocked, the client records the plan's erasure as complete. A
retry that finds the plan applied runs the erasure again unless that record
exists; a busy checkpoint or an interrupted erasure leaves no record. The
previous-version container (§9) holds a copy of earlier rows: a container
file that still exists after the erasure fails the purge with
`client.storage_failure` and leaves no record. A replica that applied a purge
before the merge existed (0.105.4 and earlier) can hold purged tokens: the
first open of a replica with any recorded purge plan and no repair record
runs the same merge, rewrite and checkpoint before the open completes and any
read runs, then records the repair; an interrupted or failed repair fails the
open and runs again at the next open. A fresh
`purgeId` always runs the erasure, whatever the purge matched: zero matching
rows proves nothing about freed pages, and a client cannot detect writes an
older core made without `secure_delete`. The journal entry of a commit the purge drops keeps its
`clientCommitId` and one `client.local_data_purged` result per operation
index, and omits the `operations` collection and every nested `operation`
(§7.2.1). In the same transaction the purge rewrites every journal entry
recorded before it that has an operation or a conflict row the purge reaches:
an operation on a target table whose row the purge removes or whose values
match a target, or a conflict whose `serverRow` matches. The entry keeps its
`clientCommitId`, status, resolution, and per result the operation index,
code, message and retryability, a conflict's `table`, `rowId` and
`serverVersion`, with an empty `serverRow` and no `conflictColumns`. It
loses the `operations` collection, every nested `operation` and rejection
`details`.
**Preflight authority queries.** `defineAuthorityReads(queries)` creates an
immutable opt-in policy for `authorityReads` at client creation. Each entry is
a generated authority query declaration (SYQL.md §13.3): `name`, the
positional `sql`, `params` (`name`, scalar `type`, `nullable`), `coverage`
(one `{ table, variable, units, fixedScopes? }` entry per read table, whose
`units` and fixed scope values name parameters), the read set `reads`
(`{ table: [columns] }`) and `resultColumns`. A declaration holds data only,
so it crosses `postMessage` and the native command boundary unchanged. The
TypeScript factory lives at `@syncular/client/authority`. Ordinary client and
worker graphs MUST exclude the authority reader implementation. Workers that
accept declarations MUST inject `createAuthorityReads: defineAuthorityReads`
into `startSyncWorker`; declarations without that factory MUST fail with
`client.authority_read_forbidden` before opening storage. No authority module
is dynamically loaded. The Tauri authority bridge is explicitly constructed
with `createTauriAuthoritySyncClient` from `@syncular/tauri/authority`.

At creation the client checks every declaration and fails with
`client.authority_read_forbidden`, with the details `{ query, reason }` and,
where one applies, `table` and `column`, when a name repeats, when the read
set names an unknown table or column, an internal name, a column of type
`blob_ref` or `crdt`, or `_sync_sealed_key` on a table without an encrypted
column (`reason: "column"`), when a parameter is not a plain scalar
(`reason: "param"`), or when the declaration is otherwise malformed
(`reason: "shape"`). The read set MAY name `_sync_version`, and on a table
with an encrypted column `_sync_sealed_key`, which is non-NULL while the row
is sealed under a key the keyring does not hold. An encrypted column, a
`bytes` column and `_sync_sealed_key` are protected columns; every other
readable column is a plain column. A request whose query reads a protected
column runs only while the lifecycle is active, so a preflight read sees plain
columns only; applications MUST keep clinical data and credentials out of
plain columns. Tauri
additionally requires a Rust-host `SyncularConfig.authority_columns` ceiling,
and the native host does not trust the webview's read set: at `create` it
prepares each authored statement on the replica connection it opens, under a
SQLite authorizer, and refuses the declaration with `reason: "ceiling"` when any read
names a table or column outside the ceiling, or when the statement performs
any action other than `SELECT`, a read, or a deterministic core function. A
protected column is subject to the ceiling like a plain one: the ceiling MUST
name every protected column a declaration reads. A
refused `create` leaves no client; the opened file stays a valid replica for
the next `create`. The
declared set is fixed at creation; a read MUST NOT redefine or extend it.

**Host-created Tauri clients.** When the Rust host sends `create` through
`app.syncular().command()`, the plugin records the host as the client's
creator; the schema, database and authority declarations are the host's, and
the ceiling check applies to them as to a webview's. A webview reaches that
client with the `attach` command, which carries its events channel, moves
event delivery to it and answers `{ state }` with the security lifecycle. The
plugin emits `{ type: "securityLifecycle", state }` after every successful
`activateSecurity` and `beginSecurityPreflight`, so an attached bridge
reports the host's lifecycle while the native gate decides every read.
Commands, queries, snapshots and authority reads from any webview then run as
on a webview-created client, and the security gate applies unchanged. The host owns the lifecycle: the plugin MUST refuse a webview
`create`, `recreateWithSchema`, `shutdown`, `activateSecurity` or
`beginSecurityPreflight` with `client.host_owned` (details
`{ method, webview }`) before the command reaches the client. A webview that
closes, reloads or sends `shutdown` leaves the client and the host's ownership
in place, and the next webview attaches to the same client. Only a successful
host `shutdown` ends host ownership; a webview `create` then opens a
webview-created client. `attach` before any `create` or on a webview-created
client fails with `sync.invalid_request`.

`authorityRead(requests)` runs one or more declared queries in one SQLite read
transaction. Each request is `{ query, params }`. The result is
`{ revision, results }`, where `revision` is the `localRevision` of that
transaction and each result is `{ query, rows, coverage, complete, intent }`.
A host
that needs several authority facts reads them in one call and MUST NOT compose
them from separate reads. A request naming an undeclared query fails with
`client.authority_query_unknown` and the details `{ query }`. A missing, extra
or mistyped parameter fails with `sync.invalid_request` and the details
`{ query, param }`. A native or worker call with any parameter other than
`requests` fails with `client.authority_read_forbidden`, and so does an
exposed authority reader without a declared policy. Ordinary Tauri bridges do
not expose the method.

**The accepted base.** An authority query reads each table's accepted base:
for every row, the last state the server accepted, without optimistic intent.
A row with a retained or acknowledged entry (§7.2) takes the base and version
of its earliest entry; otherwise a row with pending outbox intent takes the
before-image of the earliest pending operation on it; every other row takes
its visible row. A base with version `-1` or without values is a local
creation or a pending delete of a row the server never held, and is absent.
The client presents the base to the authored SQL by shadowing each read table
that holds intent or retained entries with a common table expression of the
same name, which selects the table's rows without intent from `main."<table>"`
and the base of every row with intent from the stored base JSON; booleans read
as `0` and `1`, and a `bytes` column (by its local type, so an encrypted
column reads its declared type) decodes the base's `{ "$bytes": hex }` with
`unhex(json_extract(value,'$[i]."$bytes"'))`. The base carries the row's
`_sync_sealed_key`; a pending before-image never belongs to a sealed row,
whose writes are refused, so its marker reads NULL. A table without intent or
retained entries is read directly.
Both cores build the same SQL text. The expression selects only the read-set
columns of its table, its primary key and `_sync_version`. Missing or corrupt
revision or base evidence MUST fail with `sync.local_corrupt`.

**Intent.** `intent` lists, at the same revision, every row of every read
table of the query that holds a retained, acknowledged or pending entry, as
`{ table, rowId, kind }` sorted by table and then row id in UTF-16 code-unit
order. It includes rows the result omits: a pending creation absent from the
accepted base, a pending delete, and a row whose intent changes its filter or
join membership, so a filter or a join never hides a new identifier or a
pending delete. `kind` follows the base precedence: `retained` when the row
has a retained entry, otherwise `acknowledged` when it has an acknowledged
entry whose row the pull has not delivered, otherwise `pending`. A query
whose read tables hold no intent has `intent: []`.

**Coverage.** For each request the client evaluates every coverage entry of
the declaration with the request's parameters and classifies each unit in the
read transaction by the subset rule of §7.5: `complete`, `pending` (an active
unit that has not finished its bootstrap of the table or whose echo
restricts the entry),
`missing` (no such unit) or `revoked` (the unit is `revoked` or `failed`).
`coverage` lists every entry with its table, unit and state, and `complete`
is true only when every entry is `complete`. Rows are returned in every case
and are never evidence while `complete` is false; incomplete coverage is a
result field and has no error code. A complete negative is `complete: true`
with rows that say no qualifying record exists. The application validates
actor, device, signed lease, trusted time, and independently accepted
authority pins; the SDK MUST NOT infer application authorization from
completeness.

The read MUST NOT write, register a unit, install keys, open transport,
or change lifecycle. A request whose query reads only plain columns runs in
preflight and while active. While the lifecycle is in preflight, a request
whose query reads a protected column fails the whole call with
`client.security_preflight_required` and the details `{ query }`; the client
checks the lifecycle inside the read transaction on the serialized owner, so
`beginSecurityPreflight` and every lock that enters preflight close protected
reads before the next read runs. Native reads run on
the serialized owner and MUST observe lock, purge, replacement and shutdown
ordering. A closed native command returns `client.closed`; a bridge MUST
discard a reply racing its local close. Ordinary query and write gates remain
engaged during preflight.

The host replaces the keyring and releases the gate only through
`activateSecurity({ encryption? })`; while active, `addEncryptionKeys` (above)
extends the installed keyring without a lifecycle change.

`beginSecurityPreflight()` closes the gate synchronously for new calls, closes
realtime, waits for already-started serialized/network/read-sidecar work to
settle, and releases the core's keyring reference before resolving. Activation
MUST NOT overtake that barrier. Entering preflight clears pending automatic
sync/retry intents; activation emits one startup intent when persisted active
units or outbox work exist. A Worker follower requesting preflight
applies it to the one shared origin leader, not merely to its local proxy.
Every tab of that replica then meets the gate until the tab that owns the
preflight activates (§7.1, browser security preflight ownership); the
TypeScript realtime supervisor waits for that activation (§8.4).

Native key buffers MUST be overwritten before replacement/drop where the
runtime permits deterministic memory ownership. JavaScript hosts release every
core-owned reference; the application remains responsible for zeroing/removing
its own key buffers and OS-secure-store entries. Tauri `close()` MUST dispose
the native client and keyring rather than only detaching a JavaScript listener.
React Native `close()` continues to release the FFI handle. The local SQLite
mirror remains plaintext by architecture, so platform storage encryption,
device lock policy, secure key storage, and the exact purge protocol remain
mandatory application responsibilities.

**`client.encryption_key_missing` and `client.decrypt_failed`
(client-local, §10.3).** A write to a row sealed under a `keyId` the
keyring does not hold fails with `client.encryption_key_missing`, with the
structured details `{ table, keyId }`: the table the row belongs to and the
sealing `keyId`. A `keyId` names a key and carries no key material; the
message is static text. The decrypt failures (unknown envelope version, GCM
authentication failure, malformed envelope, or a post-decrypt value-parse
failure) surface as `client.decrypt_failed`. Both codes are client-local
(never on the wire; the `client.` family is client-only per §10.3) and not
retryable: a wrong or missing key does not fix itself. The client raises
`client.decrypt_failed` at the apply seam (§4.5/§5.6), and the round fails
with that code. The code is the round's error identity on every host: the rejected `sync()`
call, the failed progress snapshot (`errorCode`), and the diagnostics
`lastRound.errorCode` all carry it, and a Worker or native bridge MUST
forward the code, `retryable` and details unchanged instead of replacing
them with a generic host failure code. A unit covers every table that
declares its variables (§4.1), so a reader that lacks the key of an
encrypted table receives that table's rows sealed with every unit on its
scope variable; an encrypted table that such a reader must not hold at all
takes its own variable (the sidecar shape above).

**Sealed apply.** A table that selects its key per row (`keyIdColumns`) can hold rows under keys a device never receives, and a reader
cannot list them before it registers the unit. A delivered upsert (§4.5 `COMMIT`, §5.6 rows
segment) with at least one encrypted envelope whose `keyId` the keyring does
not hold lands **sealed** and the round continues:

- every encrypted column of the row is NULL in the local mirror, whatever its
  declared nullability; the non-encrypted columns, `_sync_version` and the
  §4.5 version guard apply as for any row;
- the reserved column `_sync_sealed_key` holds the `keyId` of the first such
  envelope in column order, and the reserved column `_sync_sealed` holds the
  row's encrypted envelopes for a later reveal. Both are NULL on an unsealed
  row. Every table with an encrypted column carries them; a `SELECT *` strips
  them like `_sync_version` (§7.5), and an explicit alias reads the marker
  (`SELECT _sync_sealed_key AS sealed_key`);
- `client.decrypt_failed` still fails the round: a wrong key or a malformed
  envelope is never sealed.

The TypeScript client stores `_sync_sealed` as a JSON object whose keys
are encrypted column names and whose values are standard base64 envelopes.
Reveal also accepts the numeric byte arrays written by earlier TypeScript
clients. The retained base uses the same local encoding.

The client **reveals** sealed rows when `activateSecurity()` installs a
keyring, when `addEncryptionKeys()` extends it, and at the start of every sync
round: each sealed row whose envelope
keys the keyring now holds is decrypted from `_sync_sealed` into its columns,
both reserved columns are cleared, and the change publishes one revision per
table. A reveal that hits `client.decrypt_failed` fails the round (or the
`addEncryptionKeys` call). A later
delivery of the row replaces its sealed state like any other upsert. The
accepted base of a row with a retained or acknowledged entry (§7.2) keeps the
sealed state of the delivery that wrote it: restoring that base restores the
sealed state, and the reveal opens it with the visible rows.

A sealed row is read-only on the device: `mutate`, `patch` and delete of a
sealed row fail at once with `client.encryption_key_missing` and the details
`{ table, keyId }`, before anything enters the outbox. A write could
otherwise send NULL over ciphertext the device cannot see. Intent queued
before the row arrived sealed still replays over it (§7.1): the row stays
sealed with its marker and envelopes, the replay overlays the operation's
non-encrypted columns, and every encrypted column stays NULL whatever its
declared nullability. The operation stays in the outbox unchanged. The local mirror
declares encrypted columns nullable; a replica created with `NOT NULL`
encrypted columns or without the reserved columns is rebuilt once at open.
Generated read types (table rows, query results) type every encrypted column
nullable for the same reason, and generated write shapes keep its declared
nullability (SYQL.md §14.1, §14.6).

**Nonce discipline.** The 12-byte nonce **MUST** be from a cryptographically
secure RNG on every production encrypt (never reused with the same key —
GCM's one hard requirement). The nonce source of the `@syncular/core`
envelope primitive is **injectable** so golden
crypto vectors can pin a fixed nonce (Appendix A `crypto/*`); the fixed
nonce is a test-only injection and **MUST NOT** be reachable from a
production encode path; no client configuration carries a nonce source.

**Server consequences — honest about what the server sees.**

- **sqlite-image ineligibility.** A rows segment (§5.2) decodes and applies
  **per row**, so the client decrypts each encrypted value on apply. A
  **sqlite image** (§5.3) is copied into the local mirror **wholesale**
  (`INSERT … SELECT`) with no per-row codec pass, so its ciphertext would
  land undecrypted in a plaintext-typed local column. Therefore **a table
  with any encrypted column is excluded from sqlite-image eligibility**: the
  server MUST serve it via the **rows lane** only (it never mints or offers a
  `mediaType = sqlite` segment for such a table), regardless of the client's
  accept bit 2. The server knows this from the schema IR (the table has an
  encrypted column); it is a server-side eligibility rule, not a wire
  negotiation.
- **Write-validators see ciphertext (§6.7).** A §6.7 write-validator runs
  server-side and receives the row that will persist; for an encrypted
  column that value is the **ciphertext envelope** (`bytes`), which the
  server cannot decrypt. A validator therefore MUST NOT assert on the
  plaintext of an encrypted column — it can only see that a value is present
  and well-formed as `bytes`. This is the honest cost of E2EE: business
  rules over encrypted content live on the client, before the write.
- **Scopes and CRDT are unaffected** because encrypted scope/crdt columns
  are forbidden (the hard errors above): the server extracts scopes from
  plaintext scope columns (§3.1) and merges plaintext `crdt` bytes
  (§5.10.3) exactly as before.

**Asymmetric ("async") encryption — key-sharing utilities, not wire
protocol.** Sharing a table/scope key to another member is done with
**X25519 sealed-box key wrapping**, provided as **utilities on both cores**
(key generation, wrap, unwrap) — it is **not** part of the sync wire
protocol. To wrap a 32-byte symmetric key `K` to a recipient X25519 public
key `P`:

1. generate an ephemeral X25519 keypair `(e, E)`;
2. `shared = X25519(e, P)`;
3. `wrapKey = HKDF-SHA256(ikm = shared, salt = "", info = "syncular/e2ee/x25519-wrap/v1", len = 32)`;
4. `wrapped = AES-256-GCM(key = wrapKey, nonce = 12 random bytes, plaintext = K)` (tag appended);
5. the wrap output is the envelope **`0x01 | E (32 bytes) | nonce (12) |
   wrapped (K.len + 16)`** — a self-contained blob the recipient unwraps
   with their private key by recomputing `shared = X25519(recipientPriv,
   E)` and the same HKDF.

Wrap and unwrap reject an all-zero X25519 shared secret. Unwrap requires a
32-byte recipient private key and a 32-byte authenticated plaintext key.

Key **distribution** rides the app's own channel or a **synced table of
wrapped keys** (the recommended pattern): a table whose rows are
`(keyId, recipientPubId, wrappedKeyBytes)` — the `wrappedKeyBytes` column is
an ordinary `bytes` column (it is already ciphertext; it does **not** need
the §5.11 per-column encryption, and MUST NOT since it carries no plaintext
the server could see anyway). A member with the matching private key
unwraps to recover `K`, then installs it with `addEncryptionKeys({ [keyId]: K })`. The docs page
gives the full recipe.

**Conformance (§Appendix B, cross-core).** New scenarios prove both cores
agree: an encrypted round-trip (TS writes / Rust reads via a shared fixture
key and vice versa; a raw-driver assertion confirms the **server row holds a
ciphertext envelope, not plaintext**), a wrong-key apply surfacing
`client.decrypt_failed` in the sync result, progress and last round, a
missing-key apply that seals the row, completes the round, refuses a write
to the row with `client.encryption_key_missing` and reveals the row once the
key is installed, and committed crypto **test vectors** (fixed-nonce
AES-GCM encrypt vectors and X25519 wrap/unwrap vectors under
`spec/vectors/crypto/`) that both cores reproduce byte-for-byte.

---

## 6. Push, conflicts, results

### 6.1 `PUSH_COMMIT` frame

One frame per client commit, in client (outbox) order:

| Field | Type | Semantics |
|---|---|---|
| `clientCommitId` | `str` | Idempotency key (§2.3), non-empty, unique per client |
| `clientSeq` | `i64` | The commit's outbox sequence number (§6.3.2, §7.1); `0` for a sender without an outbox. A negative value is a decode error |
| `operations` | `u32` count × operation record | MUST be ≥ 1 (`sync.empty_commit`) |

Operation record:

| Field | Type | Semantics |
|---|---|---|
| `table` | `str` | |
| `rowId` | `str` | MUST NOT contain U+0000. The server rejects an operation whose `rowId` does with `sync.invalid_request` for that operation, before it reads the row. A `delete` carries no payload, so the sparse row codec (§2.4) never sees its `rowId` |
| `op` | `u8` | `1` = upsert, `2` = delete |
| `baseVersion` | `opt(i64)` | Optimistic-concurrency token (§6.2); absent = last-write-wins. Presence is deliberately **not** tied to `op`: a `delete` operation MAY carry a `baseVersion`, which the codec accepts and preserves and the server ignores (deletes perform no version check, §6.2) |
| `payload` | `opt(bytes)` | One **sparse row** (§2.4) encoded for the request's `schemaVersion`: the columns the operation writes — binary both ways per the §0 decision. MUST be present for `upsert` and absent for `delete`; a violation is a decode error (`sync.invalid_request`). Bytes that fail sparse-row decode, including a push admission value (§2.4), are rejected by the server as **commit-level** request validation (§1.7): the enclosing commit is `rejected` with one `error` result record (`sync.invalid_request`, §6.3) — the envelope codec carries the payload as opaque `bytes` |

**Sequence rules.** When `REQ_HEADER.outboxId` is present, every
`PUSH_COMMIT` carries `clientSeq ≥ 1` and the values strictly increase in
frame order; when it is absent, every `clientSeq` is `0`. A request that
breaks either rule fails request-level with `sync.invalid_request` before any
commit is attempted.

Servers MUST enforce an operation-count cap per request, counted as the
**total operations across all `PUSH_COMMIT` frames in the request**
(host-configured; the reference default is 500). Exceeding it is a
request-level validation failure (§1.7) rejected before any commit is
attempted: `sync.too_many_operations` with the whole batch unapplied —
the client splits and retries.

### 6.2 Conflict detection

Every stored column carries a **`column_version`** (§2.2): the row's
`server_version` at the column's last write. An upsert against an
existing row proceeds in this order:

1. Authorize against the stored row (§3.4 step 2).
2. A present scope column whose value differs from the stored row is
   `sync.invalid_request` (§3.4 rule 5); present and equal applies as a
   no-op.
3. `baseVersion > server_version` is `sync.invalid_request`: a client
   cannot hold a version the server never issued.
4. `baseVersion == 0` (lost-insert race): the server re-authorizes the
   winner's row against the actor's allowed scopes (§3.4 steps 2–3)
   **before** disclosing anything: if authorized, return **conflict**
   (`sync.version_conflict`) with the winner's version, row, and
   `conflictColumns` marking every present non-crdt column; if denied,
   reject with `sync.forbidden` — a conflict record must never leak a
   row from a scope the actor does not hold.
5. `baseVersion` present (and ≤ `server_version`): **conflict**
   (`sync.version_conflict`) when any present non-crdt column has
   `column_version > baseVersion`; `conflictColumns` (§6.3) marks
   exactly those columns. Otherwise apply. `crdt` columns are
   **excluded** from the comparison and merge on every clean apply
   (§5.10.3); the primary key is immutable and never marks.
6. `baseVersion` absent: apply (last-write-wins per column).

Apply writes the present non-crdt columns, merges the present `crdt`
columns (`merge(stored, incoming)`), leaves absent columns unchanged,
increments `server_version` by 1, and sets the `column_version` of each
present column except the primary key to the new `server_version`. The
stored payload is re-encoded full-row (§2.4): a sparse payload never
reaches storage, segments, or `COMMIT` frames.

For an upsert against an **absent** row, the tombstone table decides
(§2.2):

| `baseVersion` | Tombstone within horizon | Outcome |
|---|---|---|
| `0` | any | insert — explicit intent recreates, with `server_version` one above the delete floor (§2.2) |
| `> 0` | any | error `sync.row_missing` (after payload authorization, so absence is not disclosed to an actor without the scope) |
| absent | yes | reject `sync.row_deleted` — a delete beats a concurrent unversioned upsert (after payload authorization when the payload presents every scope column, below) |
| absent | no | insert when every column is present; otherwise `sync.row_missing` (§6.1 intent) |

An insert requires every column present: a partial payload names an
update, and there is nothing to update. A server-owned column (§6.7) counts
as present with NULL whether or not the payload carries it. The server cannot tell a stale
upsert from a deliberate recreate, so the `sync.row_deleted` row applies to
every unversioned upsert, including one from the client that issued the
delete; recreating takes `baseVersion = 0`.

An unversioned upsert whose payload presents every scope column is
authorized on the payload (§3.4 steps 2 and 3: the owner set) before the
server reads the tombstone table: a missing or empty scope value, or a denial, is
`sync.forbidden` whether or not a tombstone exists, so the answer never
discloses a deletion to an actor who could not write the row. The server
then authorizes the actor against the tombstone's stored scopes (§3.4 step
3). A tombstone the actor fails is treated as absent: the operation takes
the "absent, no tombstone" row, so a payload that omits a scope column gets
the same `sync.row_missing` as for a row id that never existed, and a full
payload inserts. A tombstone without stored scopes
(written before servers recorded them) answers `sync.row_deleted` to any
actor, and a partial upsert against it tells any actor that the row id was
deleted within the horizon.

Every insert starts one above the delete floor (§2.2), and every column's
`column_version` starts there too, so a `baseVersion` held from a previous
incarnation is below every column of the new one and yields the ordinary
conflict, whether or not the actor passes the tombstone and after the
tombstone is pruned. The start version discloses nothing about a row id: two
inserts in one partition with no delete between them start at the same
version. A recreated row clears its tombstone.

A registered command's `upsert` mutation is unversioned unless it sets
`insert`, which sends `baseVersion = 0` ([REMOTE.md](./REMOTE.md) §3).

`sync.row_deleted`: category `not-found`, not retryable, action
`fixRequest`. The client drops the operation on rebuild and journals it
(§7.2).

- `delete`: no version check. Deleting an **absent** row is `applied`
  (idempotent) with **no authorization check and no emitted change**:
  there is no stored row to select as the §3.4 authorization row, and
  an unconditional `applied` discloses nothing. Deleting an
  **existing** row authorizes against the stored row per §3.4; denial
  is `sync.forbidden` — which necessarily reveals that the row exists,
  the accepted cost of fail-loud authorization. Every applied delete,
  including a §6.11 cascaded delete, advances the row's `server_version`
  by 1 and carries it as the change's `rowVersion`. When the row is absent
  at the end of the commit, the delete raises the delete floor to that
  version and records a tombstone (§2.2). When the same commit writes the
  row again (the delete half of a §2.2 scope move, which carries the move's
  version, or a delete followed by a recreate), the row is live, no
  tombstone remains and the floor is unchanged.

### 6.3 `PUSH_RESULT` frame

One per `PUSH_COMMIT`, in request order:

| Field | Type | Semantics |
|---|---|---|
| `clientCommitId` | `str` | Echo |
| `status` | `u8` | `1` = `applied`, `2` = `cached`, `3` = `rejected` |
| `commitSeq` | `opt(i64)` | Present for `applied` and `cached`; absent for `rejected` — deliberately: a rejected commit is invisible to pulls, so its sequence number would mean nothing to clients |
| `results` | `u32` count × result record | See below |

Result record — tagged union:

| Field | Type | Semantics |
|---|---|---|
| `opIndex` | `i32` | Index into the commit's operations |
| `status` | `u8` | `1` = applied (no further fields), `2` = conflict, `3` = error |
| conflict: `code` | `str` | e.g. `sync.version_conflict` |
| conflict: `message` | `str` | |
| conflict: `serverVersion` | `i64` | Current server row version: the row as stored once the commit rolls back (§6.4) |
| conflict: `serverRow` | `bytes` | Current server row (the same rolled-back row) encoded with the generated **full-row** codec (§2.4) for the request's `schemaVersion` — the client resolves against this without another round-trip |
| conflict: `conflictColumns` | `bytes` | §6.2 evidence: a bitmap in the sparse-row presence-bitmap layout (§2.4) marking the present columns whose `column_version` exceeded `baseVersion`. A `baseVersion = 0` lost-insert conflict marks every present non-crdt column except the primary key |
| error: `code` | `str` | |
| error: `message` | `str` | |
| error: `retryable` | `bool` | |

Semantics:

- **`applied`**: every operation applied; `results` lists one `applied`
  record per operation.
- **`cached`**: idempotent replay of an **applied** commit — the
  persisted original results are returned unchanged with
  `status = cached`. A replayed **rejected** commit returns its
  persisted rejected result (`status` stays `rejected`, §2.3), subject to
  conflict-row reauthorization.
  If the server cannot read its own cached result it answers
  `sync.idempotency_cache_miss` (retryable) for that commit rather than
  re-applying. Encoding of that answer: a `PUSH_RESULT` with
  `status = rejected`, no `commitSeq`, and exactly one `error` result
  record at `opIndex = 0` carrying
  `code = "sync.idempotency_cache_miss"`, `retryable = true`. This
  result MUST NOT be persisted — it reports a serving failure, not the
  commit's outcome; a later retry may find the record readable again.
- **`rejected`**: `results` contains the record(s) of the terminating
  operation only (operations before it were rolled back; operations
  after it were never attempted).
- A `clientCommitId` duplicated **within one request** is processed once;
  subsequent occurrences return the persisted result per the replay rule
  (§2.3): `cached` if it applied, `rejected` if it rejected.
- A commit below its outbox's watermark without a retained result is
  refused with `sync.commit_expired` (§6.3.2). Encoding: a `PUSH_RESULT` with
  `status = rejected`, no `commitSeq`, and exactly one `error` result record
  at `opIndex = 0` carrying `code = "sync.commit_expired"`,
  `retryable = false`. The server MUST NOT persist this result.
- Every apparently new push is serialized by partition before any operation
  read, authorization, conflict check, row validation, CRDT merge, or staged
  write. The server then re-checks the idempotency key while holding that
  serialization boundary. It retains the boundary until the request's
  transaction (§6.4) commits every applied and rejected result. Thus
  two overlapping deliveries that both miss the optimistic lookup still run
  exactly one operation pipeline and return the first byte-equivalent result;
  callbacks, merges, row versions, commit-log entries, and realtime
  notifications are never duplicated. Hosts SHOULD retain cross-partition
  concurrency where their storage permits it (for example, one Durable Object
  per partition or independent PostgreSQL transactions); a single SQLite
  connection necessarily queues its transactions globally.

#### 6.3.1 `PUSH_RESULT_DETAILS` additive companion frame

A server MAY emit one `PUSH_RESULT_DETAILS` immediately after a rejected
`PUSH_RESULT` when at least one terminating error carries host-approved
recovery metadata. This is a new frame rather than an extension of the
`PUSH_RESULT` record so a client that predates this section treats it as an
unknown frame, preserves or skips it under §1.2, and still processes the
legacy result unchanged. A client that understands this frame MUST continue
to accept a response which omits it.

| Field | Type | Semantics |
|---|---|---|
| `clientCommitId` | `str` | Matches the immediately preceding rejected `PUSH_RESULT` |
| `entries` | `u32` count × detail entry | Non-empty; at most one entry for each terminating error operation |

Detail entry:

| Field | Type | Semantics |
|---|---|---|
| `opIndex` | `i32` | Unique, non-negative index of an `error` record in the companion result |
| `detailsJson` | `str` | UTF-8 JSON object conforming to the bounded shape below |

The normalized `detailsJson` object has only these optional members and MUST
contain at least one of them:

| Member | Shape | Semantics |
|---|---|---|
| `fieldPaths` | 1–32 unique schema paths | Fields the app may focus or explain; each path is at most 160 characters and matches `identifier(.identifier)*` |
| `reason` | stable token | Machine reason, at most 96 characters |
| `requiredAction` | stable token | Machine recovery action, at most 96 characters |
| `references` | 1–16 string entries | Explicitly approved, non-sensitive recovery identifiers; keys are stable tokens ≤ 64 characters and trimmed values contain no control characters and are ≤ 256 UTF-8 bytes |

`reason`, `requiredAction`, and reference keys use lowercase code-like tokens:
`[a-z][a-z0-9]*([._-][a-z0-9]+)*`. The encoded normalized JSON object MUST
not exceed 4,096 bytes. Unknown members, duplicates, empty members, malformed
paths or tokens, and over-limit values are decode errors. The details frame
MUST NOT carry diagnostic prose, stack traces, arbitrary host values, row
contents, protected health information, or authorization data; the single
exception is the bounded thrown message a §6.8 `sync.validator_error` carries
in `references.message`, which names a server fault instead of host-approved
recovery data. A host opts every reference into replication and is responsible
for classifying it as safe for the already-authorized client.

The server persists these details with the idempotency outcome, so a replayed
rejection emits the identical companion. The client persists accepted details
with its durable rejection journal (§7.2.1). Details are recovery hints, not
trusted display copy: an app SHOULD map known codes, paths, reasons, actions,
and references to its own localized UI and MUST ignore unknown values. The
legacy `message` remains diagnostic and MUST NOT be rendered directly to end
users.

#### 6.3.2 Per-outbox acknowledged watermark

A client replica numbers its outbox commits with a strictly increasing
sequence (§7.1) and names the sequence by `REQ_HEADER.outboxId`. The server
uses the first sequence of a request to delete the idempotency results the
replica can no longer ask for.

Let `W(p, c, o)` be the stored watermark for partition `p`, client `c` and
outbox `o`, `0` when absent. For a request with `outboxId = o` whose first
`PUSH_COMMIT` carries `clientSeq = s₀`, after authentication, envelope
validation, the clientId-actor binding (§1.5) and the `logEpoch` match
(§2.1), and inside the partition serialization of §6.3, the server:

1. sets `W ← max(W, s₀)` and stores the watermark row;
2. deletes every result of `(p, c, o)` whose sequence is below `W`;
3. for each commit with sequence `s`, in frame order: replays a retained
   result by its idempotency key (§2.3); otherwise answers a commit with
   `s < W` with the `sync.commit_expired` result of §6.3, unpersisted;
   otherwise processes the commit and stores its result with `o` and `s`.

Steps 1 and 2 commit with the request's transaction (§6.4), whatever the
outcome of its commits, including a serve-gate refusal. A result stored
without an outbox (`outboxId` absent) carries no sequence and is never
deleted by step 2.

**Invariant W1.** The replica holding outbox `o` of client `c` in partition
`p` never sends a commit with `clientSeq < W(p, c, o)` again. `W` is the
first sequence of a request the replica built. At build time that commit was
the oldest commit in the outbox (§7.1: a request carries a contiguous
prefix), so every commit with a smaller sequence had left the outbox, and a
commit that leaves the outbox never returns. Sequences under one `outboxId`
never repeat (§7.1), and `W` only grows.

Consequences:

- Step 2 never deletes a result the replica can still request: a lost-ack
  retry carries a commit that is still in the outbox, so its sequence is at
  least `W` and its result is retained.
- A commit with `clientSeq < W` and no retained result comes from a delayed
  copy of an abandoned request or from a copied replica. Refusing it never
  applies a commit twice.
- A delayed request with a lower `s₀` does not lower `W`.
- An actor raises only the watermark of a `clientId` bound to itself
  (§1.5); a higher value harms only that actor's own replica.

A replica copied with its database shares `clientId`, `outboxId` and the
sequence with its original. Its commits below the other copy's watermark
receive `sync.commit_expired`, and new commits that reuse sequences the
other copy passed are refused the same way. An app that restores or copies a
replica onto a second device MUST reset that replica: a new `clientId`, a new
`outboxId` and an empty outbox.

The server keeps one watermark row per (client, outbox) for as long as the
partition exists. A watermark row is the only proof that a commit below it
was settled, so no rule deletes it: the row count is bounded by the number
of outboxes that ever pushed. The
reference server's `admin.findWrite` reports, for a commit whose result the
watermark deleted, the outbox's watermark (`expired below sequence N`). A
`logEpoch` rotation (§2.1) deletes client records and leaves watermark rows
in place. A database-less
producer (§6.10) and an attach upload (§12.3) send no `outboxId`, so their
results stay until their partition is reset.

### 6.4 Atomicity and ordering

- Commits in a request are processed **sequentially in frame order**. A
  rejected commit does not stop the batch; later commits are still
  attempted (the client's outbox decides whether later commits depended
  on the rejected one — see §7.2).
- A commit is atomic: any non-`applied` operation result rolls back every
  write of that commit (savepoint or equivalent). Partially applied
  commits MUST be impossible, including their emitted changes and
  idempotency record content.
- A conflict record's `serverVersion` and `serverRow`, and the scopes of its
  persisted authorization snapshot (§2.3), come from the row as stored once
  the commit rolls back, never from candidate state an earlier operation of
  the same commit wrote. `conflictColumns` keeps the §6.2 evidence the
  operation was judged on. When the conflicting row exists only because an
  earlier operation of the same commit inserted it, the rolled-back state
  holds no row, and the server rejects the operation with `sync.row_missing`
  in place of the conflict.
- The idempotency record and result payload MUST be persisted in the same
  transaction as the commit's writes.
- The server applies the commits of one request in one storage transaction
  under one partition serialization (§6.3). It takes the partition lock,
  reads the serve gate (RFC 0007) and the idempotency records of every
  commit of the request, and runs §6.3.2 steps 1 and 2, once per request.
  A rejected commit rolls back only its own writes, and the request's
  earlier commits keep theirs. A storage may hold a commit's writes back
  until a later statement needs them; a write held back is discarded on
  rejection. A registered query needs them only when its generated table set
  names a table they change (a row of it, or a commit-log change to it), and a
  row scan, read-ahead or tombstone read only when its own table is one; any
  other read runs without them, takes no savepoint and sees the same rows.
  Before the first of a commit's writes reaches the database the server
  takes the commit's savepoint (or equivalent), which a rejection rolls back
  to. Every commit keeps its own result, its frame-order position
  and its own `commitSeq`.
- A storage may also hold back the writes of a commit that already closed
  with its result (its rows, its commit-log append and its result) and write
  them with a later statement of the request, outside every commit's
  savepoint. When a relational constraint fails on such a write, no commit
  can be rejected alone: the server rolls the request's transaction back and
  runs the request once more with every commit written behind its savepoint
  before it closes, as a client retry would. The rerun stores the constraint
  rejection of the failing commit (§6.3) and applies the others. The server sends no `PUSH_RESULT` of the request and
  notifies realtime (§8) of no commit before the transaction commits; it
  then notifies each applied commit in `commitSeq` order and never a
  rolled-back one.
- A failure that no commit's result expresses (a storage error other than a
  relational constraint violation, a lost connection, an exception thrown by
  a host hook) rolls back the request's transaction. No commit of the
  request applies, no result of it is stored, and the response carries no
  `PUSH_RESULT` for it. The client keeps its outbox and retries; the retry
  applies the commits as new.
- A storage whose transaction cannot read its own staged writes across
  commits persists each commit's writes and result as one atomic batch when
  the commit's result is recorded, still under the request's one
  serialization, gate read and idempotency read. The reference D1 storage
  works this way. On it, a failure after a commit's batch leaves that commit
  applied with its result stored, and the retry replays it as `cached`. The
  server notifies realtime of every such durable commit, in `commitSeq`
  order, once the failure is known and before the request fails; it never
  notifies the commit that failed or one after it. A durable commit is never
  left for peers to find at their next pull.

DECISION (2026-11-17): one request, one transaction. A PostgreSQL host
behind a connection pooler pays one network round trip per statement, and
every statement of a commit runs under the partition lock. With one
transaction per commit, a 10-commit request ran 10 `BEGIN`/`COMMIT` pairs,
took the lock and read the gate 10 times, and wrote each result as its own
statement: 82 Syncular statements for 10 one-row commits, about 13 ms each
over Cloudflare Hyperdrive. One transaction runs 37: `BEGIN`, the lock, the
two §6.3.2 statements, one admission read (gate, idempotency records, and
the read-ahead of every commit's rows), then `SAVEPOINT`, the row write and
the commit append per commit, one insert of all results, and `COMMIT`. A
PostgreSQL savepoint stays open until the transaction ends: `ROLLBACK TO`
targets the newest savepoint of its name, so a released savepoint buys
nothing and `RELEASE` would cost a round trip per commit. The cost is the
all-or-nothing failure above: a server fault in commit 9 discards commits
1 to 8, which per-commit transactions had kept. The client retries the same
commits under the same idempotency keys, so the outcome converges either way.
D1 keeps a batch per commit because its transaction buffers writes and
cannot answer a registered query over a table an earlier commit of the
request wrote (`sync.storage.query_over_staged_writes`); one batch per
request would refuse queries that one batch per commit answers.

DECISION (2026-11-18): fewer statements under the partition lock. The lock
is held for the statements under it times the round trip, so one partition
of a PostgreSQL host 4.7 ms from its database applied about 15 one-commit
requests a second. A one-row, one-commit request ran 10 Syncular statements
under the lock: `BEGIN`, the lock, the §9 settlement, the §6.3.2 watermark,
the admission read, `SAVEPOINT`, the row upsert, the commit append, the
results insert and `COMMIT`. It now runs 5: `BEGIN`, the lock, one
admission statement that also runs the §9 settlement and §6.3.2 steps 1 and
2, one write statement with the commit's rows, its commit append and its
result, and `COMMIT`. A request of 10 such commits ran 37 and now runs the
same 5. The lock stays its own statement, for the snapshot reason of §6.3.
Three changes make the rest possible. The settlement's writable CTEs share
the admission read's snapshot, so they touch disjoint rows and the read
leaves out the results they delete. The partition lock freezes
`max_commit_seq`, so the server knows each commit's `commitSeq` without a
statement, holds the commit append back with the commit's rows, and serves a
registered query's cursor from the lock read. A read by primary key answers
a held-back row from memory, so a validator's `getRow` adds its own
statement only. A read that must see the commit's held-back rows (a scan or a
registered query) still writes them first behind the commit's savepoint: a
one-row commit whose validator runs one registered query holds the lock for
7 Syncular statements and the query, down from 11 and the query (the cursor
read is gone). The cost is the rerun above, which only a relational
constraint failing on a commit's held-back rows triggers. SQLite and
D1 keep their statement sequences: SQLite pays no network round trip per
statement, and D1 writes each commit as one batch when it closes.

DECISION (2026-11-18): a read writes the held-back writes first only when it
reads a table they change. A one-row commit whose validator runs one
registered query held the lock for 8 statements: `BEGIN`, the lock, the
admission statement, `SAVEPOINT`, the row upsert, the query, the write of
the commit append and result, and `COMMIT`. A validator's query commonly
reads other tables than the commit writes (memberships, permissions); it then
runs 6: `BEGIN`, the lock, the admission statement, the query, the write
statement and `COMMIT`. A registered query's table set is exact: the
generated plan names every relation of its statement, registration checks
that the plan's relations and the declared tables match, and the storage
rewrites each relation to a derived relation over that one table, so a view,
join, subquery or CTE reads only tables in the set. A row scan, read-ahead
or tombstone read reads its named table, that table's scope-index entries and
its tombstones, which only rows and commit-log changes of that table write. A
held-back commit append counts for every table its changes name; it carries
the delete tombstones. Every other read in the transaction (the cursor read,
the admission statement) still writes everything first.
- Applied commits emit changes (§2.2) that become visible to pulls and
  realtime with their assigned `commitSeq`; a puller can never observe a
  commit's changes before its push response could have reported it
  (`commitSeq` ordering is the single consistency spine).

### 6.5 Conflict resolution contract (client)

The protocol reports conflicts; resolution is app policy. The client
contract:

- On `conflict`, the losing local operation MUST NOT be blindly retried
  with the same `baseVersion`.
- The app resolves via **keep-server** (apply `serverRow`, drop the
  operation), **keep-local** (re-push the same sparse operation with
  `baseVersion = serverVersion` from the conflict record — an explicit
  overwrite), or **custom merge** (compute new values for the columns in
  `conflictColumns`, push a sparse operation carrying those columns with
  `baseVersion = serverVersion`).
- Because the commit was rolled back atomically, sibling operations of
  the conflicted one are also unapplied; the client rebases the whole
  commit (see the conformance scenario in Appendix B).

### 6.6 Blob existence check

An upsert operation whose row carries a non-NULL `blob_ref` value
(§2.4 tag 7, §5.9.1) triggers a **blob existence check** during apply
(§5.9.6): the server MUST verify the referenced `blobId` is present in the
blob store *before* the commit is applied. An absent blob rejects the
operation with `blob.not_found` (a `rejected` commit result, §6.3),
rolling the whole commit back per §6.4. The check runs alongside the
§3.4 write-path scope check, on the same authorization row. The server
collects the distinct `blobId`s a commit's upserts reference, checks them
concurrently once per commit, and reuses the answers for every operation
of the commit. A delete carries no payload and
references no blob, so it never triggers the check. The client's recovery
is automatic: the rejected commit stays in the outbox only if the client
chooses to re-push after uploading the blob — but because upload precedes
push (§5.9.7 B4), a well-behaved client never hits this rejection; it
exists to make the "referenced ⇒ present" invariant enforced rather than
assumed (a corrupt or out-of-order client cannot smuggle a dangling
reference into the log).

### 6.7 Write-validation hooks

Scopes (§3.4) answer "may this actor write this row's scope?" — a
coarse, structural grant. They cannot express a **business rule** on the
row's contents: "title ≤ 200 chars", "amount ≥ 0", "status is one of a
fixed set", "a closed invoice's total is immutable". §6.7 is the optional
seam for exactly those rules, and for the values of server-owned columns
(below), which the server decides instead of the client.

**Shape.** A host MAY configure a per-table **validator**: a callback
keyed by table name. It is a **host callback, not wire protocol** — like
`resolveScopes` (§3.2), business rules live in the host process and never
appear on the wire or in any generated artifact. A server with no
validators configured behaves exactly as one that predates this section;
the feature is off by default and adds no per-operation cost when off.

**When it runs.** For each push operation on a table that has a
validator, the server runs the validator **after** two gates have already
passed — (1) the sparse-row decode (§6.1) and (2) the §3.4 scope
authorization (steps 2–5, including the scope-column immutability check
on update) — and **inside the commit transaction** (§6.4), immediately
before the row's write. Running after §3.4 means a validator never sees a row the
actor is not authorized to write; running inside the transaction means a
rejection rolls back atomically like any other operation failure. The
order for an upsert is fixed:

`decode → discard pushed server-owned values → scope authorization §3.4 →
conflict check §6.2 → CRDT merge §5.10.3 → validation → blob check §6.6 →
write`

A validator runs for every operation of a pushed commit and of a registered
command (REMOTE.md) on its table, for a rescope (§2.2, a delete under the old
scopes and an upsert under the new ones) and for a §6.11 cascade.

**What it sees.** The validator receives, per operation:

- `op` — `upsert` or `delete`.
- `table`, `rowId`.
- `row` — the row **that will persist**, keyed by column name: for an
  `upsert`, the merged full row (present columns over stored values),
  **post-CRDT-merge** (see below), with each server-owned column as stored
  (NULL on an insert); `undefined` for a `delete`.
- `stored` — the currently-stored row keyed by column name, or `undefined`
  when there is none (an insert). Present for an update or a delete, so a
  validator can enforce transition rules ("a `closed` invoice cannot
  reopen") and distinguish create from update.
- ambient `actorId` (§1.1), `partition` and request context.
- `read`: the §6.8 candidate-state reader of the push transaction, which
  sees every operation staged before this one, with the transaction-bound
  registered query `read.queryAuthoritative(request)` (below).

**Authority reads inside the transaction.** A validator that decides from
other rows (a membership, a role, a grant) runs a generated registered query
through `read.queryAuthoritative`. The request has the shape the
storage-level registered query takes: the generated relation plan, its bound
parameters, and its table set. The storage rewrites every relation to the
commit's partition, as it does for a registered query (REMOTE.md), and runs
the statement on the push transaction's own connection. The validator
therefore reads the transaction's snapshot, including every operation staged
before this one, sees no row of another partition, and never waits for a
second connection. A validator MUST NOT call the storage-level registered
query: on a single-connection executor it waits for the transaction the
validator is inside and the push never completes, and on a pooled executor it
reads committed state without the staged writes and waits indefinitely once
push transactions hold every pool connection.

D1 buffers writes until commit and cannot overlay them on generated SQL, so a
D1 transaction-bound query over a table the commit has already written fails
with the host storage error `sync.storage.query_over_staged_writes`; it never
returns committed state as if it were the candidate. A custom storage
transaction without the capability fails with
`sync.storage.transaction_query_unsupported`. Inside a validator either error
is an unexpected throw and rejects the commit with `sync.constraint_violation`.

**CRDT columns — the pinned choice.** For a `crdt` column (§5.10) the
validator sees the **merged** value (`merge(stored, incoming)`, §5.10.3) —
the state that will actually persist — **not** the raw pushed update. The
merged state is what the store holds and what every other client will
converge to, so it is the only honest thing to validate; validating the
raw incoming update would let a rule pass on bytes that never become the
row. A validator that needs to reason about a CRDT column's decoded
content decodes the merged bytes itself (the server hands it the bytes).

**A delete only validates an existing row.** Deleting an **absent** row is
an idempotent no-op that emits no change and performs no scope check
(§6.2); it likewise runs **no** validator — there is nothing to validate.
Deleting an **existing** row runs the validator with `stored` set and
`row` undefined, after the §3.4 delete authorization passes.

**Rejection and the host code.** A validator **accepts** by returning (or
resolving); it **rejects** by throwing (or rejecting its promise). A
rejection terminates the operation and rolls the whole commit back (§6.4),
exactly as a §6.6 `blob.not_found` or a §5.10 merge failure does — the
commit's `PUSH_RESULT` is `rejected` with the single terminating `error`
record (§6.3) carrying the **host-defined code** and message. The client
surfaces that code in its rejection record unchanged (§6.3, §7.2); it is
opaque to the client runtime, which applies the generic rejection
handling (drop the commit from the outbox; the app decides whether to
re-push a corrected write).

The server replaces each U+0000 in a rejection message with U+FFFD before it
records or sends the result, on every storage backend. PostgreSQL `JSONB`
cannot store U+0000, and a message that kept it would fail the push there
while SQLite recorded the rejection.

A deliberate host rejection MAY additionally attach the bounded
`RejectionDetails` object of §6.3.1. The server validates and normalizes it at
`ValidationRejection` construction time, persists it with the idempotent
result, and emits it only through the additive companion frame. Invalid or
over-limit details fail loudly as a host programming error; the server never
falls back to replicating arbitrary exception data. Details do not broaden
authorization and MUST contain only identifiers the host has explicitly
classified as safe for the actor that already passed the row write gate.

**Host codes MUST be distinguishable from protocol codes.** A host
validation code **MUST NOT** begin with any reserved protocol-family
prefix: **`sync.`**, **`blob.`**, **`operation.`**, **`presence.`**, or
**`client.`**. These
namespace the protocol's own error families (§10.2 and the client-local
codes of §10.3); reserving them guarantees a code appearing in a rejection
record is unambiguously either a protocol code or a host code, never a
collision. A host that throws a reserved-prefixed code is a **server
bug**: the server rejects it loudly at the point the code is constructed,
not silently at push time. A validator that throws something **other than
a chosen host code** (an unexpected error, not a deliberate rejection)
rejects the commit: the write did not happen. A §6.7 row validator answers
`sync.constraint_violation` (§10.2) with the static public message
`write validator failed`. A §6.8 whole-commit validator answers
`sync.validator_error` with `whole-commit validator failed` and hands the
original exception to the host's error hook (§6.8). An unexpected CRDT
merger error (§5.10.6) MUST use `CRDT merger failed` with
`sync.crdt_merge_failed`. Original exception stacks and thrown values MUST
NOT enter wire results, persisted push results, client outcomes, or support
diagnostics; the one exception text a result may carry is the bounded
message of a §6.8 `sync.validator_error` (§6.3.1). Deliberate host rejection
messages and validated details remain public host-authored content. Hosts may
capture original exceptions inside their callback using a private diagnostic
sink; diagnostic delivery MUST NOT change callback completion or retry
semantics. This rule applies to newly recorded results; existing idempotency
records retain their recorded messages.

**Events.** A validation rejection is an ordinary push rejection: it emits
the existing `push.rejected` operational event (the §6.3 rejection seam)
carrying the host code and `opIndex`. No validation-specific event exists —
the rejection already flows through the one seam.

**Non-goals.** A validator MUST NOT mutate the row (the server writes the
row it validated; a mutation would desync the persisted bytes from the
validated ones and from the client's optimistic copy). It returns
server-decided values of server-owned columns instead (below). Cross-row or
cross-table invariants use the distinct whole-commit seam in §6.8 — §6.7
remains one operation's row, not a transaction-wide assertion engine. This is
the deliberate small surface:
the reserved IR `extensions` slot (the typegen document/table passthrough)
is where a future rung MAY carry declarative validation metadata to
generate a validator skeleton, but §6.7 ships the runtime hook only — no
codegen wiring this rung.

**Server-owned columns.** A column the server decides, such as an author's
display label or a scope value derived from other rows, is declared
**server-owned**. The validator sets it inside the push transaction, so the
row is stored, indexed under its scopes and fanned out with the server's
values in the same commit. A client never authors the column.

The schema IR marks the column `serverOwned: true`. Like `crdtType` and
`encrypted` (§2.4), the flag is IR metadata and never on the wire; the row
codec, the SSG2 column table and the golden vectors are unchanged. `typegen`
reads it from the table's `serverColumns` list in `syncular.json`. Typegen,
the server and the §12 local authority refuse, where they compile the schema,
a server-owned column that is not nullable, is the primary key, is a `crdt`
column or is encrypted (§5.11); the client cores do not repeat the check. The
servers additionally refuse a server-owned column that is the column of a
variable in the owner write set (§3.4), so a validator can never change who
may insert or own the row. A scope variable outside the owner set MAY be
server-owned; since NULL leaves such a variable without a value (§3.4 step
2), an insert is authorized before the server sets it.

After sparse-row decode (§6.1) and before §3.4 authorization, the server
discards every pushed value of a server-owned column: on an insert the column
becomes NULL, on an upsert against a stored row it becomes absent. A
discarded value therefore never fails the §3.4 rule 5 immutability check,
never marks a conflict (§6.2) and never moves a column version. An older
client whose schema version predates the column, or whose schema version
still treated the column as client-written, stays valid; its optimistic value
is replaced by the server row on the next pull. A current client refuses a
mutation value that names a server-owned column, in either key casing, with
`sync.invalid_request` (static message, `details.table` and
`details.column`); a full-row insert presents the column as NULL. Its
optimistic row holds NULL on insert, and the stored value on update, until
the server row arrives. A persisted outbox commit that names the column,
queued before the column became server-owned, still encodes at send time
(§7.4.4), and the server discards the value.

On an insert or an update of a pushed commit or a registered command, the
validator MAY return values for server-owned columns. A returned column is
written and its `column_version` moves to the new `server_version`; a column
it omits keeps its value in the merged row, so a sparse patch leaves it as
stored. The blob check, the §6.8 whole-commit validator and the §6.9 reaction
planner see the completed row. On a delete, a rescope and a §6.11 cascade the
server ignores returned values: a rescope changes only scope columns (§2.2),
and a cascade only clears or deletes.

On an insert, the stored scopes and the change's scopes (§3.1) are extracted
from the completed row, so the row belongs to the units of a server-set scope
value in the same commit. On an update, a server-owned scope column keeps its
stored value: a validator that returns a different value fails as below.
Moving a row to another value of that variable is a server-emitted `rescope`
(§3.4 rule 5). §4.6.1 erasure runs no validator.

A returned value is a server fault, rejecting the commit (§6.4) with
`sync.constraint_violation` and `write validator failed`, when it names a
column that is not server-owned, holds a value the column's type refuses
(§2.4), changes a scope column on an update, or leaves a scope value empty on
an insert. Without a validator, a server-owned column keeps its stored value,
NULL on insert.

The §12 local authority has no validators (§12.2); it applies the
pushed-value rule above, so its server-owned columns stay NULL until a remote
server's validator sets them on attach (§12.3).

DECISION (2026-11-19): server-owned values come from the §6.7 validator.
0.94.0 added a separate per-table server column hook that ran before the
validator with the same inputs and the same failure codes; two per-row hooks
on one table split one decision across two registries. The validator now
returns the values, and the server applies them only where the hook applied
them (inserts and updates of pushes and commands).

### 6.8 Whole-commit validation hooks

Some server-authoritative invariants are aggregates rather than row rules: a
Surgery lifecycle transition and its immutable status-event append must land
together; deleting a parent may require deleting or reassigning its children;
a set of allocations may have a bounded total. A per-table §6.7 callback
cannot prove these safely because it sees only one operation. A host MAY
therefore configure one transaction-scoped **whole-commit validator**.

**Host seam, off by default.** `commitValidator` is a host callback, not a wire
feature and not generated schema metadata. With no callback configured the
server performs no candidate scan or callback; the ordinary §6.3 partition
serialization still applies to every push. The callback MUST NOT mutate storage
or its inputs; it accepts by returning (or resolving) and rejects by throwing a
deliberate validation rejection.

**Fixed order.** The server uses the ordinary §6.3 optimistic lookup,
per-partition push serialization, and locked idempotency re-check before
reading or staging any operation. If the locked lookup finds a result, the
callback does not run. Each new operation then proceeds through the ordinary
§6.1–§6.7 path,
including conflicts, authorization, CRDT merge, and per-row validation. If an
operation terminates, the whole-commit callback does not run. Otherwise every
operation is staged in the same storage transaction, and the callback runs
exactly once, after the final staged operation but before `appendCommit`, the
idempotency result, or transaction commit:

`optimistic idempotency → partition serialization → locked idempotency →
decode/auth/server columns/row validation/write × N → reference enforcement
§6.11 →
whole-commit validation → append log/idempotency → commit`

Reference enforcement (§6.11) reads the same candidate state after every
client operation is staged; its appended cascade operations join the staged
operation list before the callback runs.

Consequently the callback observes the final candidate state, including all
sibling operations regardless of their order in the pushed commit, and a
rejection rolls all staged writes back under §6.4. The storage MUST discard the
candidate writes and persist the rejected idempotency outcome **while retaining
the same serialization lock**, then finish the transaction. There is no unlock
gap between candidate rollback and rejection persistence. Replaying a commit
whose result was persisted returns the cached result and MUST NOT rerun the
callback, including when duplicate deliveries overlap in time.

**Operation evidence.** The callback receives `clientId`, `clientCommitId`,
ambient `actorId` and `partition`, plus an ordered `operations` array. Every
entry carries its original `opIndex`, `op`, `table`, `rowId`, the final `row`
(`undefined` for delete), the pre-operation `stored` row when present, and
`storedServerVersion` / `nextServerVersion` when defined. Rows use decoded
column-name keys and upserts contain the same post-scope-strip,
post-CRDT-merge value §6.7 validates. An idempotent delete of an absent row is
still operation evidence, with no stored/final row and no next version, even
though it stages no change.

**Candidate-state reader.** The callback receives a read-only transaction
reader:

- `getRow(table, rowId)` returns the final candidate row and server version,
  including a sibling's staged upsert or delete.
- `getRows(table, rowIds)` returns the candidate rows for the requested ids,
  keyed by `rowId`. An absent id is missing from the map and a repeated id
  reads once. It is the batch form of `getRow`: no scope declaration, no
  paging, and the same staged sibling upserts and deletes. Postgres answers
  any number of ids in one statement; SQLite and D1 issue one lookup per id.
- `scanRows({ table, scopeFilter, afterRowId?, limit? })` returns final
  candidate rows in ascending `rowId` order. `scopeFilter` is required;
  `afterRowId` is an exclusive keyset cursor; `limit` defaults to 100 and MUST
  be an integer from 1 through 1,000. At the storage boundary an empty or
  omitted scope map MUST fail with the privacy-safe host error
  `sync.storage.scan_requires_scope`; it MUST NOT return an
  indistinguishable empty result.
- `scanRowsByIndex({ table, index, values, afterRowId?, limit? })` returns
  the final candidate rows a declared relational index matches exactly, in
  ascending `rowId` order. `values` is the complete, order-sensitive index
  tuple; `afterRowId` is an exclusive keyset cursor; `limit` defaults to 100
  and MUST be an integer from 1 through 1,000. It takes no scope filter and
  no actor scope authorization: like `scanRows` it uses partition authority
  the host already holds at the commit boundary. Unknown indexes,
  non-materialized tables, value-count mismatches, and invalid bounds fail
  with the stable privacy-safe `sync.storage.*` host errors §6.8 defines; a
  storage transaction without the capability fails loudly before the read.
- `queryAuthoritative(request)` runs a generated registered query on the
  commit transaction with the §6.7 transaction-bound semantics: every
  relation is bound to the commit's partition and the result reflects the
  final candidate state (D1 refuses a query over a table the commit has
  written with `sync.storage.query_over_staged_writes`).

The reader is a server-host capability inside the already authenticated
partition, not client-derived authorization. A host MUST request only the
tables and scope values its invariant requires. Unknown tables, invalid bounds,
or a storage without candidate scans fail loudly; Syncular never substitutes a
stale out-of-transaction read.

**Serialization is mandatory.** Every push requires the §6.3 boundary, and
candidate-state validation additionally depends on it so two commits cannot
both validate against states that exclude one another. A storage MUST
serialize the partition from the pre-operation lock through commit/rollback:

- SQLite's write transaction already provides the serialization point.
- PostgreSQL locks the partition registry row (`FOR UPDATE`) before any row
  read or write.
- D1 has no interactive transaction lock. Every sync round that can push MUST
  pass through one explicit per-partition Durable Object request queue (or an
  equivalent coordinator). `D1ServerStorage` therefore requires an explicit
  `pushApplySerialized: true` assertion from that coordinator; its default
  fails closed before every push, whether or not §6.8 is configured.
- A custom storage MUST implement the equivalent transaction lock,
  locked idempotency re-check support, and atomic rejected-result finalization
  contract. Whole-commit validation additionally requires candidate-state
  scans. Missing support fails before app-row mutation; it MUST NOT silently
  weaken the invariant.

This is deliberately partition-wide rather than row-lock inference: the host
callback may read arbitrary aggregate members, so Syncular cannot know a
smaller safe lock set in advance. Applications SHOULD keep partitions bounded
and callbacks/queries indexed and short.

**Host-owned authority transactions.** A host that performs an authorized
read or a non-push command on a storage transaction MAY call
`prepareAuthorityTransaction(tx, schemaVersion, checkpoints)` before its first
authority, application-row, or version read. The call takes the same partition
serialization lock as a push, then evaluates the RFC 0007 serve gate on that
transaction. It requires no client id, commit id, or idempotency lookup. A
host MUST check the actor's authority under that lock; the preparation itself
does not authorize the actor. Every authority mutation it depends on MUST use
the same partition serialization boundary.
An authorization decision describes the state held through that transaction;
another writer may revoke authority after it finishes. A
closed gate fails with `sync.schema_not_ready`; a storage without the lock
capability fails with `sync.storage.partition_lock_unsupported`. The lock stays
held until commit or rollback, including after a gate refusal. The caller MUST
roll back a refused transaction and MUST hold the lock through every read and
write whose authorization depends on it. The host remains responsible for the
command's own idempotency, commit-log append, and external side effects.
The schema version MUST be an integer from 1 through 2,147,483,647; an invalid
value fails with `sync.invalid_request` before the helper calls the lock capability.

SQLite holds its `BEGIN IMMEDIATE` lock; PostgreSQL takes the same partition
row lock as push apply before reading the gate. D1 has no interactive
transaction or pinned snapshot and MUST reject this preparation. Its push
serialization assertion does not establish the separate schema and read
boundary an authority transaction requires.

**Host-owned read transactions.** A host that only reads, such as a
`resolveScopes` callback that reads its authority graph, MAY call
`prepareReadTransaction(tx, schemaVersion, checkpoints)` before the
transaction's first read. The call pins the transaction to one snapshot of
committed state without the partition serialization lock, then evaluates the
RFC 0007 serve gate on that transaction. A concurrent push neither waits for
the transaction nor becomes visible halfway through it. The schema version
rule and the closed-gate failure are those of an authority transaction. The
caller MUST NOT write in the transaction and rolls it back. PostgreSQL sets
`REPEATABLE READ READ ONLY` as the transaction's first statement, so a write
fails and a call after another statement fails. SQLite's `BEGIN IMMEDIATE`
already reads one snapshot. D1 has no pinned snapshot and MUST reject the
preparation with `sync.storage.snapshot_unsupported`; a custom storage without
the capability fails the same way.

The snapshot answers a read whose result the round uses at once. It is no
authority decision for a write: the push path authorizes writes under its own
lock (§3.4), and a §6.8 validator reads candidate state there.

DECISION (2026-11-17): a scope resolver reads under a snapshot instead of the
partition lock. Diego's resolver read its authority graph in an authority
transaction, so every round, pull-only rounds included, took the lock that
pushes hold through validation; its rounds queued behind pushes on one
partition. A resolver needs a consistent graph (several statements that agree
with each other), which `REPEATABLE READ` gives without the lock. Its answer
can be stale by the commits that land during the round, which the lock did not
prevent either once the transaction ended.

**Rejection attribution.** Throw
`CommitValidationRejection(opIndex, code, message?, details?)` to attribute the
aggregate failure to a chosen operation. `opIndex` MUST name an operation in
the commit. The code namespace, bounded `RejectionDetails`, event behavior,
privacy rules, client persistence, and atomic rollback are exactly §6.7 and
§6.3.1. Throwing a plain `ValidationRejection` attributes the failure to the
first operation. An invalid operation index is a host bug answered with
`sync.constraint_violation`.

A whole-commit validator may deny a proposed operation with
`CommitAuthorizationRejection(opIndex, message)`. The server rolls back the
commit and returns a non-retryable `sync.forbidden` result for that operation.
The message MUST be static and MUST contain no row, identifier, or authority
evidence. A host that conceals whether a delete target exists MUST use the
same message as the stored-row scope denial. An invalid operation index is a
host bug answered with `sync.constraint_violation`. This refusal grants no
authority and does not change the default idempotent absent-row delete.

**Unexpected throws.** Any other throw is a host fault, not a rule refusal.
The server rejects the commit with one `error` record at the first operation's
`opIndex` carrying the protocol code `sync.validator_error` (§10.2) and the
static public message `whole-commit validator failed`, and it hands the
original exception, stack included, to the host's error hook (`onError`,
`route = sync`) exactly once, even though the response is a rejection rather
than `sync.internal_error`. The §6.3.1 details carry `reason =
validator_threw` and `references = { validator: "commit", message: <text> }`,
where `<text>` is the thrown exception's message (or the stringified thrown
value), with control characters replaced by spaces, trimmed, and truncated to
256 UTF-8 bytes; the reference is omitted when no text remains. The result and
its details are persisted and replayed like any other rejection.

**Server-authoritative commands remain distinct.** §6.8 validates a commit a
client is already authorized to propose. It does not grant authority, connect
partitions/facilities, allocate globally unique resources, run privileged
workflows, or replace commands whose server must choose or transform the
write. Those remain explicit server-authoritative functions.

Such a command MAY use the server storage's trusted relational-index lookup to
find rows by an exact alternate key without declaring another client scope;
`RemoteCommandContext.scanRowsByIndex` performs that lookup on the command's
push transaction with the §6.8 candidate-state semantics and without an actor
scope filter.
`scanRowsByIndex` names one declared index, supplies exactly one value for each
index column, uses exclusive `rowId` keyset pagination, and limits every page to
an integer from 1 through 1,000. The table MUST be materialized. Transactional
lookups MUST observe the transaction's candidate writes and deletes. Unknown
indexes, non-materialized tables, value-count mismatches, and invalid bounds
MUST fail with stable privacy-safe host errors.

The values form the complete, order-sensitive index tuple. A caller MUST NOT
omit trailing values to request a leading-prefix lookup: a declaration over
`(workspace_id, state, id)` accepts exactly three values, and one value MUST
fail with `sync.storage.index_value_count_mismatch`. A host that needs an exact
Workspace-only lookup MUST declare a separate `(workspace_id)` index. This
capability does not define prefix or range scans.

The capability belongs to the trusted server storage object and is not an SSP2
operation. It MUST NOT create a declared scope variable, participate in
requested/allowed/effective scope evaluation, alter generated named-query
coverage, or be selectable by a client. A host MUST NOT expose arbitrary
table/index/value selection to an untrusted caller. Exact server lookups,
client-visible scope indexes, correlated multi-variable scopes, and explicit
materialized reverse-index/work-queue rows remain distinct mechanisms.

### 6.9 Durable server reactions

Operational events are a fire-and-forget observability seam. Application work
that must follow an accepted commit uses a durable server reaction. Reactions
are a server-host feature and add no SSP2 frame or client-visible authority.

**Planning order.** A host MAY configure one `reactionPlanner`. The server runs
it only for a new commit after every operation and §6.7/§6.8 validator has
accepted the final candidate state. It runs before commit-log append,
idempotency append, and transaction commit:

`optimistic idempotency → partition serialization → locked idempotency →
decode/auth/server columns/row validation/write × N → whole-commit
validation → reaction planning → append log/reactions/idempotency → commit`

The planner receives the same `clientId`, `clientCommitId`, `actorId`,
`partition`, ordered operation evidence, and candidate-state reader as §6.8.
It MUST be pure with respect to storage outside the transaction and every
external system. It MAY perform candidate reads and return data. It MUST NOT
send email, invoke a webhook, publish a message, start a job, or perform any
other user-visible side effect. TypeScript cannot prove callback purity, so
this is a host correctness requirement. A planner throw aborts the open
transaction and surfaces as a server failure. It does not persist a rejected
client outcome; a later delivery may run the planner again.

A conflict, protocol rejection, authorization rejection, row-validator
rejection, or whole-commit rejection MUST enqueue zero reactions. A locked
idempotency hit MUST skip the planner. Replaying an applied commit returns its
cached result and MUST NOT add a second reaction row.

**Planned record.** Each record contains:

- `key`: non-empty, unique within the source commit, at most 256 UTF-8 bytes.
- `type`: a code-like handler name at most 128 UTF-8 bytes.
- `version`: a positive signed 32-bit integer. A handler MUST branch on
  versions it supports and treat an unsupported version as a permanent
  failure.
- `payload`: plain JSON with finite numbers, at most 16 levels deep and at
  most 65,536 UTF-8 bytes after normalization. Functions, `undefined`,
  non-finite numbers, class instances, and cyclic values are invalid.
- `maxAttempts`: an integer from 1 through 100; the default is 10.

A commit may plan at most 100 records. Any invalid record fails the push
transaction before commit. The persisted handler idempotency key is the stable
JSON encoding of `[partition, clientId, clientCommitId, key]`. The tuple makes
a planner key local to its source commit and partition, and removes delimiter
ambiguity. A handler MUST pass this idempotency key to an external system when
that system supports idempotent requests.

**Atomic storage.** App rows, commit metadata and changes, reaction rows, and
the applied idempotency result MUST commit in one authoritative transaction.
The reaction table is partition-scoped and independent of commit-log/change
tables. `pruneCommitLog` MUST NOT delete pending, leased, completed, or
dead-lettered reactions. A missing transaction enqueue capability MUST fail
before app-row mutation when a planner is configured.

SQLite and PostgreSQL write reaction rows through the existing §6.3 push
transaction. D1 buffers them into the same atomic `D1Database.batch()` as the
source commit and requires the existing per-partition coordinator assertion.
D1 MUST fail closed before the push when that assertion is absent. A D1 claim
MUST use one write statement that both chooses due rows and returns their new
leases; a select followed by a later update cannot provide the required claim
guarantee. A D1 runtime that cannot execute that statement atomically MUST fail
closed for reaction delivery.

**Delivery state machine.** A host drives `ReactionRunner.runOnce()` from its
scheduler or queue wake. Rows move through `pending`, `leased`, `completed`,
and `dead-letter` states. A claim is one atomic storage operation over one
partition and the worker's registered handler types. It selects due pending
rows and expired leases, changes the owner/expiry, and increments `attempts`.
PostgreSQL uses row locks with `SKIP LOCKED`; SQLite and D1 use one atomic
`UPDATE ... RETURNING` statement. Concurrent workers therefore normally
receive disjoint leases.

Every runner call uses a fresh opaque lease-owner token. Before starting each
handler in a claimed batch, the runner renews that row using the token. If the
row expired and another worker reclaimed it while an earlier batch member was
running, renewal fails and the stale runner skips the handler.

Handlers execute after the authoritative push transaction has committed. A
handler receives its payload and version, source client/commit/sequence,
current attempt, maximum attempts, partition, and stable idempotency key. A
long handler MAY call `extendLease()` before expiry. Completion, lease
extension, retry, and dead-letter updates compare the current lease owner. A
stale worker cannot acknowledge or alter a lease that another worker has
claimed.

Delivery is at least once. If a process crashes after a handler performs its
side effect and before completion is recorded, the lease expires and another
worker may invoke the handler again with the same idempotency key. External
systems decide whether that repeated request collapses to one effect.
Syncular does not promise exactly-once execution for external side effects.

An ordinary throw and `RetryableReactionError` are retryable. The retry delay
is bounded exponential backoff:
`min(maxBackoffMs, initialBackoffMs × 2^(attempt − 1))`, with defaults of one
second and five minutes. `PermanentReactionError` dead-letters immediately;
a retryable failure dead-letters when `attempts >= maxAttempts`. Persisted
failure information contains a stable error code, failure time, and optional
plain JSON details bounded to 8,192 bytes. Raw exception text is not persisted.
An operator may reset a dead-lettered row through
`retryDeadLetterReaction`; the reset clears failure information and attempts
and makes the row immediately due.

**Terminal retention.** Reaction storage MUST provide a bounded,
partition-scoped cleanup operation over terminal rows. A cleanup pass MUST
delete only `completed` rows whose completion time is strictly older than its
completed cutoff and `dead-letter` rows whose failure time is strictly older
than its dead-letter cutoff. It MUST NOT delete `pending` or `leased` rows,
including expired leases. Cleanup is independent of commit-log pruning and
MUST NOT alter source commits, app rows, or idempotency results.

`pruneReactions` applies separate retention floors and a maximum row count per
pass. Defaults retain completed reactions for 30 days, dead-lettered reactions
for 90 days, and delete at most 1,000 rows per pass. A host schedules passes and
repeats while the result reports that more rows may remain. Manual retry and
cleanup may race; their storage operations MUST serialize so exactly one
terminal transition wins. Every pass MAY emit `reaction.prune_completed` with
the cutoffs, per-status removal counts, limit, and `mayHaveMore` flag.

**Observability and reads.** Lifecycle events are `reaction.queued` after the
source transaction commits, `reaction.started`, `reaction.retried`,
`reaction.completed`, and `reaction.dead_lettered`. They remain
fire-and-forget operational events and do not replace reaction storage.
`SyncularAdmin.listReactions` and the authenticated Hono
`GET /admin/reactions` route expose partition-scoped lifecycle state.

### 6.10 Database-less commit producers

A process MAY submit ordinary commits without maintaining a local replica.
It sends a push-only SSP2 request to `POST <mount>/sync`: `REQ_HEADER`, one or
more `PUSH_COMMIT` frames, and `END`. A `PULL_HEADER` is unnecessary. The
`REQ_HEADER` carries no `outboxId` and every `PUSH_COMMIT` carries
`clientSeq = 0`, so the watermark of §6.3.2 never deletes its results. The
server applies the same authorization, conflict, validation, atomicity,
idempotency, commit-log, and realtime rules as every replica-originated push.

The producer MUST supply a stable `clientId` for its service identity and a
stable `clientCommitId` for each logical operation. Losing the response does
not authorize a new id. A retry MUST resend the byte-equivalent commit under
the original `(partition, clientId, clientCommitId)` key (§2.3). The caller is
responsible for retaining or deterministically deriving that identity because
there is no Syncular outbox.

A database-less producer has no local rows, units, cursors, optimistic
state, rollback journal, or offline queue. It receives the terminal
`PUSH_RESULT` directly. A conflict record carries the authoritative row bytes
and version exactly as it does for a replica client. The caller decides
whether to issue a corrected commit under a new `clientCommitId`.

A local authority's attach upload (§12.3) is a database-less producer.

The application-facing remote operation protocol for authoritative queries,
commands, and live query watches is defined separately in
[`docs/REMOTE.md`](./REMOTE.md). Ordinary commits continue to use SSP2 so
there is one commit path.

### 6.11 Declared references

A synced table MAY declare one column constraint in its migration SQL:

```
REFERENCES parent_table(parent_pk) [ON DELETE RESTRICT | CASCADE | SET NULL]
```

`parent_pk` is the parent table's primary key column. Table-level
`FOREIGN KEY` syntax stays rejected: one syntax per concept. The generator
(`typegen`) enforces the subset at schema-compile time and refuses, with a
hard error, a reference to a non-primary-key column, a child column whose
type differs from the parent primary-key type, parent and child tables whose
scope patterns differ, `ON UPDATE`, `SET DEFAULT`, `NO ACTION`, and `SET NULL`
on a non-nullable child column. An absent `ON DELETE` clause means `RESTRICT`.
The generator records `{ column, parentTable, onDelete }` in the schema IR and
emits a non-unique index over the child column so the server reaches children
through `scanRowsByIndex` (§6.8). A reference whose child column has no
single-column index after every migration, for example after a `DROP INDEX`
of the generated one, is a generation error; the server schema compiler
refuses it too. The server schema compiler refuses a reference whose child
table is not materialized, because `scanRowsByIndex` reads the materialized
columns.

**The local replica DDL omits the clause.** Windowing (§4.8) evicts a parent
independently of its children, so local SQLite never enforces a reference and
never holds a row on account of one.

**Enforcement runs once per commit**, after every client operation is staged
and before whole-commit validation (the §6.8 pipeline). It reads candidate
state, so a commit that deletes a parent and its children together passes.
Enforcement folds the staged operations per row and judges each row by its
final write. An upsert that a later operation of the same commit deletes is
not checked for a missing parent. A staged delete is a row that existed
before the commit and ends the commit deleted; a parent deleted and
re-inserted in one commit, or inserted and deleted in one commit, triggers no
`RESTRICT`, `CASCADE`, or `SET NULL` action. A `SET NULL` child stays in
place, so enforcement does not visit the references of that child.

A reference column is present on a row when any staged upsert of that row in
the commit presents it; its value is the row's final value. A staged upsert
that leaves a reference column absent is not checked for a missing parent
through that column.

A parent row the writing actor cannot authorize under §3.4, judged on the
parent's stored scopes, counts as an absent parent. The rejection is
byte-identical to the one for a parent that does not exist, so
`missing_parent` discloses no row in a scope the actor does not hold, and an
actor cannot attach a child to such a parent and block its deletion.

Enforcement reads at most one child of a `RESTRICT` reference. For `CASCADE`
and `SET NULL` it reads children in pages no larger than the remaining cascade
cap plus one and stops as soon as the cap is exceeded.

| Situation | Outcome |
|---|---|
| Staged upsert whose present, non-null reference column names an absent parent, or a parent the actor cannot authorize | reject `sync.reference_violation` with `reason = missing_parent`, `fieldPaths = [column]`, and `references = { parent: <parentTable>, row: <parentRowId> }` |
| Staged delete of a parent with remaining children, `RESTRICT` | reject `sync.reference_violation` with `reason = restricted_delete` and `references = { child: <childTable> }` |
| Staged delete of a parent, `CASCADE` | the server authorizes each child under §3.4 and appends one `delete` operation per child to the same commit, recursively through further `CASCADE` references with a visited set |
| Staged delete of a parent, `SET NULL` | the server authorizes each child under §3.4 and appends one sparse upsert per child that presents only the reference column, set to `NULL` (§6.2: only that column's version moves) |
| Appended operations exceed the cascade cap (reference default 1,000 per commit) | reject `sync.reference_violation` with `reason = cascade_limit` |

Appended operations run the §6.7 row validators with `op` set to `delete` or
`upsert`, appear in the §6.8 staged operation list, and emit ordinary changes
(§2.2) carrying the child's stored scopes. A rejection attributes to the
`opIndex` of the originating client delete. The `PUSH_RESULT_DETAILS` frame
(§6.3.1) carries the `reason` and `references` tokens above; the `message`
stays static.

`sync.reference_violation`: category `invalid-request`, not retryable, action
`fixRequest`.

---

---

### 6.12 Fencing a commit

**`FENCE_COMMIT`** (request, `0x09`): `clientCommitId: str`, non-empty, the id
of a commit this client may have pushed. A request that carries
`FENCE_COMMIT` frames carries no other work frame: after `REQ_HEADER` it holds
only `FENCE_COMMIT` frames and `END`, with no `PUSH_COMMIT`, `PULL_HEADER`,
`UNIT`, `PROGRESS` or `RESTRICT`. A request that mixes them fails
request-level with `sync.invalid_request`. A client never folds a fence into a
push or pull round. A server that predates the frame skips it as unknown
(§1.2 rule 2) and refuses the remaining request for lacking `PUSH_COMMIT` and
`PULL_HEADER`; the client surfaces that refusal and keeps the commit pending.

**Processing.** The server processes the fences in frame order under the
partition serialization, transaction and idempotency read of a push (§6.4).
For each fence it reads the idempotency record of (partition, `clientId`,
`clientCommitId`):

- no record: it writes a **fenced** record and answers
  `COMMIT_FENCED { clientCommitId }` (response, `0x31`);
- a fenced record: it answers `COMMIT_FENCED` again;
- a stored result: it answers with the stored `PUSH_RESULT` exactly as a
  replay returns it (`cached` for an applied commit, the stored `rejected`
  result otherwise), followed by its `PUSH_RESULT_DETAILS` when the result has
  one.

`FENCE_COMMIT` carries no `clientSeq`, so the watermark (§6.3.2) does not
apply to it: a commit still in the client's outbox is never below its
watermark (§6.3.2 W1).

A fence writes no commit-log entry, emits no change, notifies no realtime
peer and does not count against the operation cap. The response holds
`RESP_HEADER`, one answer per fence in frame order, and `END`.

**`sync.commit_fenced`.** A `PUSH_COMMIT` whose id holds a fenced record is
refused with a `rejected` `PUSH_RESULT` whose one result is
`sync.commit_fenced` (not retryable), whose §6.3.1 details carry the
`references` `client_id` and `client_commit_id`. It applies nothing. The refusal is not
persisted, so the record stays fenced.

**Permanence.** A fenced record is permanent for the client id. It is exempt
from every idempotency prune (§6.3.2) and is deleted only when the server
deletes that client's records.

## 7. Offline writes and replay

A TypeScript client's local SQLite MUST be version 3.38 or newer: the client
core reads JSON through the `->>` operator. The shipped `bun:sqlite`,
`node:sqlite` and sqlite-wasm adapters meet it, and a custom
`ClientDatabase` adapter must too. The client runs no version check.

Sync storage MUST provide read-after-write consistency for commit sequences,
commit windows, current rows and authorization. A query cache that survives
writes is incompatible with this contract. A combined push/pull whose storage
maximum precedes a successful push's sequence MUST fail with
`sync.storage_stale_read` before any frame after the header frames and their
`KEEPALIVE` frames (§1.6) escapes. Its push remains
durable under the original idempotency key; the host must repair storage freshness.

### 7.1 The outbox

`mutate` accepts mixed full-row upserts, sparse `patch` operations and deletes in
one atomic local commit. Each patch carries its primary key in `values`; only
present columns are written. Omitted encrypted columns require no key and remain
byte-identical on the server. Single-row `patch` uses the same batch path.
A patch's base is its row as the batch's earlier operations leave it: the
values of the last earlier upsert of the row, absent after an earlier delete,
and otherwise the row in the local replica at call time. An absent base raises
`sync.row_missing` before the batch changes local rows or appends an outbox
commit. The §3.4 rule 5 scope-column equality check compares against the same
base. The server applies a commit's operations in order (§6.4), so an upsert
followed by a patch of the same row converges to the same row on both sides.
A `baseVersion` on a later operation is judged against the row the earlier
operations wrote (§6.2): a patch after an earlier write of its row in the same
commit omits `baseVersion`, and one carrying the pre-commit version conflicts
on every column the earlier write presented. Insert intent (below) and the
§5.11 sealed-row refusal read the replica at call time.

**Insert intent.** A `mutate` upsert of a row that is absent from the local
replica's visible state at call time records insert intent: its
schema-agnostic outbox operation carries `"insert": true`. Overlay replay and
send-time encoding treat an insert-intent operation as a full row under the
current schema: a column the operation does not carry is NULL and present. The
operation therefore reaches the server as an insert with every column present
(§6.2), including after a schema bump that appended nullable columns
(§7.4.4). Over an existing local row, the NULL columns overwrite their local
values exactly as the server applies them. A missing column the current
schema declares non-nullable makes the commit unencodable
(`sync.outbox_incompatible`), and overlay replay does not show that operation. A `patch` and a `mutate` of a visible row record
no insert intent, and an operation persisted without the marker keeps its
presence set.

**Authoring value validation.** `mutate` and `patch` validate every supplied
value against the column's declared type before the call records anything. A
value the generated row codec cannot encode is refused with
`sync.invalid_request` (native surfaces keep the static message and
`details.legacyCause` rule of §7.5): the call appends no outbox commit, writes
no local row, publishes no revision, and emits no observation event.

The schema-agnostic outbox form (§0) serializes values as JSON, so an
unrepresentable value is refused. Authoring refuses every push admission
value of §2.4, because the server would reject it: a `string` containing
U+0000, a `json` value outside the Conventions JSON validity rule, a
`float` that is `NaN`, `Infinity` or `-Infinity`, and a non-canonical
`blob_ref` (§5.9.1). The §2.4 `f64` wire encoding stays IEEE-754 binary64
and is unchanged. A `bytes` or `crdt` column accepts the canonical
envelope `{"$bytes": "<hex>"}`: exactly one `$bytes` key holding a string of
hexadecimal digit pairs, with uppercase digits accepted and lowercase digits
emitted. Any other envelope, including an odd digit count, a non-hexadecimal
digit, or an extra key, is refused. An explicit `null` stays a nullability question: a nullable column accepts it and a
non-nullable column reports the required-column failure.

Host-value normalization is per surface and stays as that surface documents it.
The browser core accepts a `bigint` within the safe-integer range for an integer
column and `0`/`1` for a boolean column, so a row read straight off the local
mirror feeds back into `mutate`. A native host passes the JSON form its bridge
documents: a JSON boolean for a `boolean` column.

- Local writes are recorded as commits in a durable **outbox** with
  client-generated `clientCommitId`s (unique forever per client; UUIDs
  recommended). The outbox is schema-agnostic (§0): it survives a schema
  bump and replays on top of the fresh re-bootstrap (§7.4).
- `mutate` takes no `clientCommitId` from the app; the client mints it. A
  browser worker handle crosses a boundary that can lose the reply while the
  page lives on (a worker failure, a leader handover), so the handle mints
  the ID before the call and the core records the commit under it. When the handle's `mutate` rejects, the error carries the ID in
  `details.clientCommitId`; the app reads that commit by ID: `pendingCommits`
  lists it while it is pending, `commitDelivery` reports `pending`, its
  final outcome, or `unknown` when the call recorded nothing. A native bridge
  (Tauri, React Native) and the in-process FFI wrappers lose a reply only
  together with the JS context or the process that made the call, so the
  native core mints the ID.
- Every core returns `pendingCommits` as the same JSON:
  per commit `{seq, clientCommitId, createdAtMs, operations}`, each operation
  its schema-agnostic local form `{table, rowId, op, baseVersion?, values?,
  insert?}` with bytes as `{"$bytes": hex}`. The ID travels in
  `PUSH_COMMIT.clientCommitId`.
- The outbox numbers its commits with a sequence `seq` that strictly
  increases in creation order and never repeats under one `outboxId`. A
  client generates a random `outboxId` when it creates its outbox and
  persists it in the same transaction; an operation that could restart the
  sequence (recreating the outbox table, losing its sequence counter) MUST
  replace `outboxId` in the same transaction. A replica sends `outboxId` in
  every `REQ_HEADER` and each commit's `seq` as `PUSH_COMMIT.clientSeq`
  (§6.3.2); encoding at send time (§7.4.4) keeps the sequence. A client
  handles `sync.commit_expired` as a rejection (§7.2): the commit leaves the
  outbox, the overlay rebuilds and the outcome journal records it. If the
  commit had applied, a later pull delivers its rows.
- The outbox is FIFO: commits are pushed strictly in creation order, and
  a client MUST NOT reorder or coalesce commits once a push containing
  them may have reached the server (the idempotency key pins their
  content). The chained-base rebase below is the only rewrite of a pending
  commit's content.
  Each request contains a contiguous prefix of the surviving outbox. A
  client MAY configure three per-request push budgets: whole commits, total
  operations, and the encoded request byte size. The default operation budget
  is 500; the commit and byte budgets are unbounded by default. When the next
  whole commit exceeds the remaining operation or commit budget, the client
  defers that commit and the complete suffix. A smaller later commit MUST NOT
  fill the remaining budget. Retries preserve this order and each commit's
  identity. A first commit that alone exceeds the configured operation cap is
  a typed capacity error (`client.push_request_too_large`, `kind:
  "operations"`) and stays queued; a client budget above the server's still
  receives the request-level `sync.too_many_operations` rejection.

  The encoded byte budget counts the complete encoded SSP2 request: the
  8-byte envelope, every frame header and payload (request header, push
  commits, pull header, unit and progress frames), and the 5-byte END frame, including
  any §5.11 ciphertext. The byte count and the transmitted request reuse the
  same encoded frame, so measuring a commit never re-encrypts it. The client
  admits whole commits in FIFO order while they fit the remaining byte
  budget. A later commit that does not fit is deferred with the complete
  suffix, and the admitted prefix is sent. When the first commit alone does
  not fit, the client MUST NOT send the request: it raises
  `client.push_request_too_large` with details
  `{ kind: "bytes", limit, size, clientCommitId? }` (non-retryable,
  client-local), keeps the commit in the outbox, and leaves its optimistic
  rows applied. `size` is the full projected request byte count including the
  request header, pull header, and unit and progress frames. The same error
  without `clientCommitId` reports a request whose fixed frames alone exceed
  the byte budget; a client MUST NOT silently ignore the configured budget on
  such a round.
- Local reads see outbox state applied optimistically. The overlay applies
  each pending operation's **present columns** over the current local row;
  when the local row is absent and the operation is partial, the overlay
  leaves the row absent — matching the server's `sync.row_deleted` and
  `sync.row_missing` outcomes (§6.2). Reconciliation
  is **outbox replay on top**: whenever server data has been applied (a
  pull response or a realtime delta, §8.2 — including one that aborted
  mid-way, §1.4 rule 5), the client re-applies every still-pending
  outbox commit over the fresh server state. An `applied`/`cached` acknowledgement drains the send queue atomically
  with recording protected acknowledged intent. The client MUST retain and
  replay that intent until an authoritative change for the same row has a
  `commitSeq` at least equal to the acknowledgement's `commitSeq`, or a
  completed bootstrap covers that row's scope at that sequence or later.
  A change for the row that the client applied before the acknowledgement,
  at the acknowledgement's `commitSeq` or later, already holds the commit's
  effect: the drain records no acknowledged intent for that row, returns it
  to the delivered row, re-takes the before-images of later pending commits
  on it and replays them, in the transaction that drains the commit.
  An empty live section and its cursor do not prove row delivery.
  Whole-replica schema, log-epoch and authorized rebootstrap resets discard
  acknowledged intent with the replicated data; only pending outbox intent
  survives those resets (§7.4).
  Acknowledged intent survives restart, stays beneath later pending writes,
  and never enters the send queue again. Revocation and security purge remove
  the affected aggregate, including acknowledged intent. Explicit window
  eviction discards acknowledged intent for the evicted row (§4.8). Acknowledgements
  without `commitSeq` are invalid host responses. The client MUST schedule
  an immediate following pull when acknowledged intent remains uncovered;
  this obligation does not depend on an origin realtime notification.
- **Chained base.** The local `_sync_version` of a row stays at the version
  the app read until the server delivers the row again, so an edit authored
  while an earlier own edit of that row is unacknowledged repeats the earlier
  edit's base. A pending upsert `L` is *chained* on an upsert `E` of an
  earlier commit when both write the same row, `L.baseVersion` equals
  `E.baseVersion` and is positive, and every column in `L`'s persisted
  values is a column in `E`'s persisted values (§7.2.1: the values map is
  the presence set).

  A request MUST NOT carry a commit with an operation chained on an
  operation of an earlier commit in the same request: that commit and the
  complete suffix are deferred to a later request, like a commit over a push
  budget. When the client applies a `COMMIT` whose `commitSeq` equals the
  acknowledged `commitSeq` of a commit holding `E` and changes `E`'s row,
  the client sets the `baseVersion` of every pending
  operation chained on `E` to the change's `rowVersion`. The rewrite is part
  of the transaction that applies the `COMMIT`, so it is durable with the
  outbox and survives restart. When that change deletes the row, the rebased
  upsert receives `sync.row_missing` as it would with its original base.

  The server applied `E` only after every column `E` presents had a
  `column_version` at or below `E.baseVersion`, and the apply set them to
  the change's `rowVersion` (§6.2). The rebased `L` therefore conflicts
  exactly when another writer changed one of its columns after `E`; a
  foreign write before `E` made `E` conflict. An upsert that also presents a
  column `E` did not present keeps its base, because the later version would
  hide a foreign write to that column before `E`; it conflicts on the
  columns `E` wrote. No rebase happens when `E`'s commit conflicts or is
  rejected, since the server never wrote `E`'s version, or when the client
  never applies the `COMMIT` of `E`'s `commitSeq` while it holds `E` as
  acknowledged intent (a delivery before the acknowledgement, a bootstrap,
  or a reset covers the row instead). Such an operation keeps its base and
  takes the ordinary §6.2 outcome. A rebased commit that already reached the
  server keeps its first result: the server answers its `clientCommitId`
  from the idempotency record (§2.3).
- Reconciliation MUST rebuild only tables whose server base or pending/retained
  operations changed. Unchanged visible tables and their FTS projections MUST
  remain untouched. An open and a schema reset rebuild exactly the tables
  that acknowledged, retained or pending operations name: a kept table
  (§7.4.3) without them already holds its server rows, and a table the reset
  recreated is empty in both halves. A commit spanning tables dirties every table
  in that commit, including when rejection, resolution or revocation removes it.
  Imports MUST restrict protected-journal reads and replay to affected rows or
  tables, including empty bootstrap clears. Unique constraints can require
  same-table peer reconciliation. Imports for unrelated units MUST NOT restore or
  rewrite protected rows. A committed import restores each affected base once
  and replays its intent once before publishing the observation batch.
- Overlay replay MUST propagate SQL reads, row decoding, writes, savepoint,
  and FTS maintenance failures. A failed rebuild MUST roll back every visible
  table and FTS change in that rebuild. When reconciliation accompanies a
  durable apply, the same observation transaction MUST roll back its base
  changes, cursors, acknowledgements, outbox changes, and local revision.
  The client MUST surface the failure and retain durable pending intent; it
  MUST NOT publish a successful observation batch for the failed apply.
  A successful read returning no row permits the partial-operation absence
  rule above. Read or decode failures MUST NOT be treated as row absence.
  During replay, an intended row that conflicts with a declared secondary
  unique index remains pending and invisible until a later replay admits it
  or the server answers its push. This deferral applies only to a confirmed
  secondary unique conflict; other replay failures abort the transaction.
  A locked replica's encrypted column can contain opaque ciphertext. Replay
  MUST preserve omitted ciphertext bytes while validating the supplied plain
  columns; missing keys do not make a plain-column patch a decode failure.
- A local commit that violates a declared secondary unique index against the
  current optimistic overlay MUST fail atomically with
  `sync.constraint_violation`. The client MUST leave no operation from that
  commit in the overlay or durable outbox and MUST NOT advance its local
  observation revision.

**Client storage durability boundary.** Durable in this section means that the
outbox is transactionally persisted in the client's selected local store while
that store exists. It does not protect against deletion of the whole local
store by the user, operating system, or browser. Browser OPFS belongs to the
origin's storage bucket, which is best effort by default and may be evicted
under storage pressure. A browser binding MUST expose whether the origin is
currently persistent and a Window-side operation that requests persistence.
The recommended browser setup SHOULD request persistence from a user action
near the first important offline write and MUST surface a best-effort result
when pending outbox commits exist. A denied request leaves the database usable
with best-effort durability. A second origin-local outbox store does not cover
origin eviction and MUST NOT be presented as an eviction backup.

**Browser leader lease.** A browser Worker handle elects its leader tab with an
exclusive Web Lock. When the host injects no leader lock and the document has
no `navigator.locks`, the handle MUST refuse before it spawns a worker with the
non-retryable client-local code `client.web_locks_unavailable`. It MUST NOT
grant an uncoordinated lease, because two tabs would then both run a core
against the same replica. A host that guarantees a single owner by other means
injects its own lock.

**Browser tab identity.** Every tab message that asks for or offers a core
(the follower's `hello` and `req`, the leader's `announce`) carries the tab's
identity: `MULTI_TAB_PROTOCOL_VERSION` and the application schema version,
ordered by protocol first. A leader MUST serve only requests with its own
identity and answer others with `client.leader_incompatible`. A follower MUST
NOT bind to, send requests to, or deliver events from a leader of another
identity; it reports `blocked` with reason `leader-incompatible` and
`leader: 'older' | 'newer'`. A leader that hears a `hello` from a newer
identity MUST close its core and release the leader lock, so the newer tab
promotes. The protocol version identifies the forwarded surface: the
`WorkerApi` methods with their argument and result types, the worker init
configuration, the worker events and the tab messages. Every change to that
surface MUST bump it. The TypeScript client enforces this with a test that pins
a fingerprint of the surface's declarations, and every type they name, to the
constant. Protocol 3 covered Syncular 0.59.0 to 0.91.0 although that surface
changed between them; protocol 4 covers 0.92.0 and 0.93.0, protocol 5 covers
0.94.0 and 0.95.0, protocol 6 covers 0.96.0, protocol 7 covers 0.97.0,
protocol 8 covers 0.98.0 and 0.99.0, protocol 9 covers 0.100.0, protocol 10
covers 0.101.0, protocol 11 covers 0.102.0, protocol 12 covers 0.103.0 and
0.103.1, protocol 13 covers 0.103.2 and 0.104.0, protocol 14 covers 0.105.x,
protocol 15 covers 0.106.0 and 0.106.1, protocol 16 covers 0.107.0 through 0.110.1, protocol 17 covers 0.111.0, and protocol 18 starts with 0.111.1.

**Browser leader promotion.** A follower tab that wins the leader lock starts
its own core and announces above every epoch it has seen. Epochs are per tab:
a tab that finds the lock free leads at epoch 0. While its own core starts, a
promoting follower MUST ignore announces at or below the departed leader's
epoch, because that leader posted them before its tab closed. The start ends
when the follower runs its own core and runs the calls it queued there, when
the start fails or the lock is lost and it waits for a leader again, or when it
accepts an announce. A permanent floor would hide a legitimate leader whose tab
saw fewer announces.

**Browser security preflight ownership.** The leader's core records which tab
owns its security preflight (§5.11). A core that starts with
`securityPreflight: true` is owned by the tab that starts it.
`beginSecurityPreflight` from a tab makes that tab the owner when the core is
active or when the preflight has no owner; while another tab owns it, the call
enters the same gate and leaves the owner unchanged. `activateSecurity` from
any tab other than the owner fails with the non-retryable client-local code
`client.security_preflight_owned` and the details `{ method }`, and the gate
stays closed. `activateSecurity` from a follower tab while the core is active
and no preflight is held (its own `beginSecurityPreflight` joined a preflight
another tab has since released) returns without a change, and the
activation's keys extend the keyring as `addEncryptionKeys` does. The owner
rule is unchanged; the leader's own tab still fails with
`sync.invalid_request` outside a preflight. When the owner tab closes or its page ends, the leader learns it
through the tab's lock; the preflight stays closed and has no owner, and a tab
releases it only after it calls `beginSecurityPreflight` and so becomes the
owner. A preflight outlives its leader tab: the promoted tab's core opens the
replica in preflight (§5.11, durable preflight), and the preflight has no
owner.

**Browser preflight handover.** `beginSecurityPreflight` only closes the gate,
so a follower call in flight when its leader departs runs again on the next
core: the promoted tab's own core, or the next leader's after the follower
binds to it. The follower becomes the owner there. A follower that opens with
`securityPreflight: true` therefore opens across a handover in preflight.
`activateSecurity` in flight at a handover does not run again by itself,
because the follower cannot tell whether the departed core released the gate.
The follower handle calls `beginSecurityPreflight` on the next core and then
`activateSecurity`, so the tab owns that core's preflight before it releases
it; a preflight another tab owns there refuses with
`client.security_preflight_owned`.

**Browser worker startup ownership.** A persistent worker MUST acquire an
exclusive Web Lock keyed by its physical OPFS pool directory before opening
SAHs. This lock belongs to the worker, so a replacement document waits until
its predecessor's handles are released even after the document's leader lock
ends. Close and leader handover close SQLite/sibling files, pause the VFS
without removing files, then release the physical lock. Window `pagehide`
terminates the worker even during bootstrap. Live competing tabs use the
leader/follower state and do not open a competing VFS.

A persistent worker MUST retry database
opening only for retryable `client.storage_busy`. It retains its leader lease
and retries the same directory after 50, 100, 200, 400, 800, and 1000 ms
(seven attempts, 2550 ms of scheduled delay). Browser scheduling and storage
operation time can extend elapsed startup time. Exhaustion MUST surface
`client.storage_busy` and release the failed worker and leader lease. Other
errors MUST fail immediately. Retries MUST NOT delete, rename, or replace the
replica. Direct database opens remain single attempts. This policy is specific
to browser OPFS ownership and does not alter either core's sync retry semantics.

`syncUntilIdle` continues while the core's sync-needed flag is raised,
including an epoch handshake with no registered unit. A persisted outbox can
therefore drain after startup without requiring a unit to trigger a
second request.

A pull response that ends without `LIVE_END`, that answers `unregistered` or
`reset`, or after which a unit is still catching up leaves sync-needed
raised. An idle drive MUST retry that pull; it cannot report idle while a
registered unit is catching up. A revoked or failed unit is reported as such
and is not evidence of an authorized current base.

**Send attempts.** Each outbox commit carries a durable send-attempt marker.
A client sets it in its own committed local transaction before any byte of a
request that carries the commit's `PUSH_COMMIT` frame leaves the device, over
HTTP or the socket. A crash, a lost reply or a failed send after that
transaction leaves the marker set: the commit counts as attempted whether or
not the server received it. The marker never clears. A `pull` round, a fence
round and a round whose encoding failed before the send set no marker. The
marker is client bookkeeping: it consumes no `localRevision`, emits no change
batch, and no read surface exposes it. A commit queued by a client version
that predates the marker counts as attempted.

### 7.2 Replay and idempotent retry

A client configured with `retainFailedCommits: true` keeps failed local rows
visible, bound to their active outcome. These rows leave the send queue and are
never retried implicitly. Incoming server state advances a separate base; reads
continue to show the retained present-column intent until explicit resolution.
`resolved_keep_server` discards retained intent for a conflict or rejection.
`superseded` links a reviewed replacement commit (keep mine or edit). Retention
survives restart and fresh bootstrap. Scope revocation and security purge remove
the affected retained aggregate; retained state grants no read authority.
The default policy remains rollback for existing server-authoritative consumers.
A retained sparse operation with an absent current base remains conflict
evidence without materializing a local row. A sparse intent never supplies
missing columns for an insert. Revocation still removes the affected aggregate.
A retained upsert whose intended secondary unique key belongs to a different
server primary key MUST remain protected journal intent without materializing
a colliding row or displacing the server winner. Each retained row exposes
`uniqueConflicts`, one entry per matching declared unique index: `index`,
`columns`, competing `rowId`, authorized `serverRow`, and `serverVersion`.
Equality follows the local unique index, including SQLite affinity and NULL
semantics. Only authorized server bases supply this evidence; optimistic rows
are never reported as server winners. Evidence advances with server imports,
survives restart, and is removed with retained intent on revocation or purge.
Revocation and security purge also erase the retained aggregate’s operation
envelope and row-bearing results from the journal and recovery collections.
Static outcome identity and status remain. Take-server discards the intent. Keep-mine targets the competing primary key
and current version in an explicit replacement commit; edit can choose a free
unique key. Both replacements link the original outcome through `superseded`.


- After reconnect, the client replays the outbox from the oldest
  unacknowledged commit. Lost acks are safe: replaying an already-applied
  commit returns `cached` with the original results (§6.3) and the client
  proceeds as if the ack had arrived.
- On `rejected`, the client MUST stop optimistic display of that commit,
  surface the terminating result, and decide (app policy) whether later
  outbox commits are still valid — commits that depended on rejected
  state SHOULD be rebased or dropped before continuing replay.
  Mechanically, "stop optimistic display" is: the commit leaves the
  outbox (exception: the `sync.idempotency_cache_miss` result of §6.3
  is a serving failure, not an outcome — the commit stays queued and
  retries). The visible state MUST then be rebuilt from the last
  server-delivered base plus every later still-pending commit, in FIFO order,
  so the rejected commit's effect disappears immediately while independent
  later offline work remains visible. Consequently a rejected optimistic
  insert disappears, a rejected update restores the last confirmed row, and a
  rejected delete restores the last confirmed row. For a conflict, the
  record's `serverRow` (§6.3) remains the authoritative resolution input.

  A client that materializes optimistic values directly into its visible
  tables MUST durably retain enough protected base state to perform that
  rebuild after a process restart. Per-commit before-images are sufficient:
  capture them atomically with the outbox append, remove them atomically with
  the outbox drain, restore the failed commit's images, rebase the images of
  later commits that touch the same rows, and replay those later operations.
  These images are client-internal protected data. They MUST NOT enter
  `PUSH_COMMIT`, durable public outcome envelopes, ordinary application
  preferences, telemetry, or generic diagnostics.
- Push and pull SHOULD ride the same combined request (§1.5): a replaying
  client gets its own changes back in the pull half, converging in one
  round-trip.

#### 7.2.1 Durable final-outcome journal

A client which exposes conflict or rejection recovery MUST persist every
final commit result in protected local bookkeeping. The journal write and the
removal of that commit from the durable outbox occur in the **same local SQLite
transaction**. A process crash therefore cannot leave an absent outbox item
without durable evidence explaining whether it was `applied`, `cached`,
`conflict`, or `rejected`. The retryable `sync.idempotency_cache_miss` serving
failure is not final and creates no journal entry.

If local final-outcome persistence fails, including the transaction's commit,
the client MUST abort response processing with the host-local error
`client.outcome_persistence_failed`. The failed transaction preserves its
outbox entry, optimistic state, outcome collections, and revision. It emits no
change batch or conflict callback. Earlier completed transactions remain
durable. A later sync retries the original commit ID and handles the server's
idempotent answer. The error does not travel on SSP2 and does not authorize
dropping the pending commit. Conflict callbacks run after local commit; a
callback exception cannot undo the persisted outcome or restore its outbox entry.

**Successful acknowledgement transaction.** A client MUST process each maximal
consecutive run of `PUSH_RESULT` frames with status `applied` or `cached` in one
local transaction. Each rejected result, including a retryable serving failure,
forms a separate transaction boundary. Every other frame ends the run; companion
`PUSH_RESULT_DETAILS` metadata remains pre-indexed under §6.3.1. Runs never span
responses. Unknown, unsent, already-drained, or locally purged commit IDs have no
outcome effect; duplicate results cannot drain a commit twice.

The run preserves wire order and individual journal entries. Its journal writes,
outbox removals, retention changes, and one §7.5 revision commit together. A run
which drains at least one commit emits one change batch with the final outbox
status and the union of changed domains. A run with no observer-visible change
emits no batch and consumes no revision. Hosts forward that batch without
manufacturing intermediate per-commit progress events. Rejection rollback and
conflict callbacks retain their separate durability boundary.

A failed run restores every affected pending commit and emits no acknowledgement
batch. A crash before local commit retries every original ID in the run; a crash
after commit recovers all its durable outcomes. A later response error preserves
completed runs. Clients MUST NOT include a server row `COMMIT`, unit or live
section, lease, purge, reset, or network wait in this transaction. Server commit
atomicity, authorization, partition locks, and realtime notifications remain
per server commit as specified in §6.4.

Each journal entry contains the `clientCommitId`, local recording time,
newest-first local sequence, final status, and every operation result. A
conflict retains its stable code and message, `serverVersion`, decoded
`serverRow`, decoded `conflictColumns`, and the losing schema-agnostic local
operation. An error retains
its stable code, message, retryability, accepted §6.3.1 details when present,
and local operation. For a final `conflict` or `rejected` result, the entry also
retains the complete ordered schema-agnostic local operation envelope from the
failed commit, stored only in its canonical shape. A client-local drop of a
commit whose envelope the journal cannot store (§7.4.4
`invalid_stored_values`) omits the `operations` collection and the nested
`operation`, and keeps the durable `clientCommitId`, the rejection code, and
the bounded `details.reason` as its record. A commit a local data purge drops
omits them too (purge erasure, §5.11). For server rejections, the envelope
is required because the server reports only the terminating operation while every sibling rolled back; without it an
application cannot safely reconstruct atomic aggregate intent after the
outbox drains or the process restarts. Historical entries and successful
outcomes MAY omit the envelope. The same rule applies to client-local terminal
drops such as `sync.outbox_incompatible` and an outbox commit proven to be
inside a revoked effective scope.

The complete failed envelope is protected local payload. It MUST NOT be added
to protocol frames, copied into ordinary application preferences or telemetry,
or exposed in generic diagnostics. It follows the same active-failure-safe
retention and explicit resolution lifecycle as the rest of the outcome entry.
An application may inspect it only inside an authorized, domain-specific
recovery surface; presence of the envelope does not make full-row edit intent
known or authorize an automatic merge.

The retained schema-agnostic operation envelope carries the sparse operation
itself: the columns a `patch` wrote are exactly the keys of its persisted
`values` map, so recovery UI derives edit intent from the presence set — no
parallel intent metadata exists or may be reconstructed. full-row `mutate` upserts mark every
column present; clients MUST NOT narrow intent by diffing against a mutable
local base.

With retained intent enabled, outcomes also expose protected `retainedRows`:
complete intended `localRow`, latest authorized `serverRow` and `serverVersion`
per affected row (null for deletion or an absent server base). Changes to those
server bases publish `outcomesChanged` with the row transaction.

The retained server base is the latest delivered base. A rejection notification
can precede the pull section of the same round, so the base is not evidence of
the row current at rejection. To obtain a base at least as recent as a
rejection, an application waits for the active sync drive to finish, then runs
a new `syncUntilIdle` drive. It requires a non-exhausted successful drive with
no schema floor and verifies that an active unit that completed its
bootstrap covers the row under its echo. It reads the active outcome again after the
drive; failure, offline transport, missing coverage, or revocation cannot prove
the base. The server can accept another write after the pull, so a replacement
still uses the domain's normal version check.

`proveCurrentBase(outcome)` owns this recovery sequence. It accepts the
client commit id and journal sequence of an active conflict or rejection,
waits for an earlier drive, and completes a new bounded idle drive. It reads
unit catch-up and outcome delivery from one §7.5 snapshot, then
re-reads the retained outcome for the same journal entry. A covering
unit must have been registered before the drive and still be registered after
it, be active and bootstrap-complete, and cover the row under its echo. The client checks every retained row and every returned
unique-conflict row. A deletion with neither a local nor a server row has no
scope evidence and cannot be proven. An absent authorized base is not proof
that a row with the same primary key does not exist outside the actor's scopes.
The client refuses the proof if unit registrations change during the
drive, including removal and recreation of the same unit.
It also refuses a proof if the transport gate or security preflight changes
during the drive.

On success the result contains every retained row from that outcome. On any
failure the result contains no row data and a reason: `offline`, `sync_failed`,
`schema_floor`, `budget_exhausted`, `snapshot_failed`, `missing_coverage`, `revoked`, or
`outcome_unavailable`. The client refuses an incomplete retained envelope or a
changed, resolved, or pruned outcome. The proof describes the authorized local
base after the completed drive; it does not reserve the row against later
writes. Native and TypeScript clients and their worker and bridge surfaces
expose the same contract.

The client exposes `commitDelivery(clientCommitId)` (§7.5) and
`commitOutcomes({ limit?, activeOnly? })`. Active conflict/rejection entries
are restored into the conflict surfaces on restart. Resolution is explicit,
durable, and one-way:

- a conflict becomes `resolved_keep_server` or `superseded`;
- a rejection becomes `resolved_keep_server` or `superseded`;
- an applied/cached history entry may become `dismissed`;
- `superseded` requires a distinct `replacementClientCommitId`;
- an `active` conflict or rejection carries a `replacementClientCommitId`
  only while a decision is pending (§7.2.2).

Resolved evidence is retained until ordinary journal retention removes it.
Retention prunes old applied/cached or resolved entries first and MUST NEVER
silently delete an active conflict or rejection; active failures may therefore
temporarily exceed the configured cap. The default cap is 1,000 entries and
clients expose it as `outcomeRetentionMaxEntries`.

A replaced commit (§7.2.3) is journaled as status `rejected` with resolution
`superseded`, the replacement's id as `replacementClientCommitId`, and one
`client.commit_replaced` result per operation index, as a purge journals
`client.local_data_purged`. `commitOutcomes()` and `commitDelivery(id)` report
an entry whose results are `client.commit_replaced` and that carries a
replacement link with status `replaced`, by one predicate in each core, for the
retention period of any outcome. Every other journal surface treats the entry
as a decided rejection: the active lists, conflict and rejection queries,
resolution and replacement calls, and retention pruning. The replacement's own
delivery is `pending` until it settles. Every client reads and reports a
`replaced` outcome, with or without the replacement implementation. The
send-attempt marker is added to an existing outbox by one `ADD COLUMN` with the
default `1`.

#### 7.2.2 Replacement on a proven base

`replaceCommitOutcome({ clientCommitId, sequence, replacement? })` records a
decision against an active conflict or rejection as a durable replacement
commit. Without `replacement` it keeps the local intent ("keep mine"); with
`replacement`, a list of mutations, it records that payload. The call needs no transport
and returns the replacement's client commit id. It accepts the outcomes
`proveCurrentBase` accepts: the same journal sequence, `active`, `conflict` or
`rejected`, and a complete retained envelope (as many retained rows as
operations, at least one). A missing entry fails with `sync.outcome_not_found`;
any other state fails with `sync.invalid_request`.

**Recording.** In one local transaction the client appends the replacement to
the outbox, applies it to the optimistic overlay like any local commit, and
stores its id as the outcome's `replacementClientCommitId`. The outcome's
resolution stays `active`. An active outcome that carries a replacement id is
a **pending decision**. While a decision is pending, `resolveCommitOutcome`
and a second `replaceCommitOutcome` for that outcome fail with
`client.replacement_pending`. The retained aggregate keeps its place below the
replacement in the overlay and keeps receiving server bases (§7.2.1).

**Payload and base versions.** Retained row `i` belongs to envelope operation
`i`. Keep mine copies the envelope operation by operation: the operation kind,
the insert intent, and the presence set of `values`. A column the local
operation wrote keeps the local value; every other column keeps the value the
server holds when it applies the replacement. Each copied operation's
`baseVersion` is its retained row's `serverVersion`, or 0 when the retained
`serverRow` is null. A supplied payload is validated as `mutate` validates it.
An operation of the payload on a retained row (same table and primary key)
takes that row's base version by the same rule, and a caller `baseVersion` on
such an operation fails with `sync.invalid_request`. Operations on other rows
keep the caller's `baseVersion`. The recorded base versions name the server
base the decision was made against.

**Hold.** A pending replacement is held. A push request carries outbox commits
in FIFO order up to the first held commit and excludes it and every later
commit (§7.1 order). A held commit is not deferred work: it does not raise the
sync-needed flag, and a drive reaches idle while it stays queued. A later local
commit on a row of the replacement queues behind it; when the replacement is
acknowledged, the §7.1 chained base moves that commit's version.

**Proof.** When an idle drive (§7.8) reaches idle, the client evaluates every
decision that was pending when the drive started. It applies the proof of
§7.2.1 to the decision's outcome, with the units, epochs and report of this
drive in place of the drive `proveCurrentBase` runs. A decision recorded during
a drive waits for the next drive. A drive that fails, exhausts its budget,
ends offline, or during which unit registrations change evaluates nothing. The evaluation ends each decision in one of
three ways:

- The proof succeeds and every replacement operation on a retained row carries
  that row's proven base version (`serverVersion`, or 0 for a null
  `serverRow`). The client **writes** the decision: in one local transaction
  the outcome becomes `superseded` with the replacement id and its retained
  aggregate is released as an explicit resolution releases it. The
  replacement is no longer held, and the drive continues with another round,
  which pushes it. The server judges it with the ordinary version check; a
  write that lands after the proof produces a new conflict, which is the
  replacement's own outcome.
- The proof succeeds and an operation carries another base version: the client
  **refuses** the decision with reason `base_moved`. A proof that fails with
  `schema_floor`, `missing_coverage`, `revoked`, or `outcome_unavailable` is
  refused with that reason. A drive that ends at a schema floor refuses every
  decision pending at its start with `schema_floor`.
- The proof fails with `offline`, `sync_failed`, `budget_exhausted`, or
  `snapshot_failed`: the decision stays pending.

A refused replacement leaves the outbox as a client-local terminal drop
(§7.4.4) with code `sync.replacement_refused`, `retryable` false, and
`details.reason` set to the reason. Its journal entry keeps its operation
envelope and, with retained intent enabled, its retained aggregate, so the
payload stays visible and the replacement becomes the active outcome to decide
again. The same local transaction makes the original outcome `superseded`
with the replacement id. A pending decision whose replacement is no longer in
the outbox (a revocation drop under §3.3) becomes `superseded` at the next
evaluation; the replacement's own journal entry records what happened.

An explicit or automatic resolution that releases a retained aggregate restores
the server base of its rows, replays the remaining retained intent and pending
commits on those rows, and takes their before-images again over the restored
base, so a later rollback cannot restore the released intent.

The decision's state is read from the outbox and the journal and survives a
restart:

| State | Original outcome | Replacement |
|---|---|---|
| pending | `active` with `replacementClientCommitId` | in `pendingCommits()`; `commitDelivery` is `pending` |
| written | `superseded` | queued or delivered; its own §7.2.1 outcome |
| refused | `superseded` | journal entry `rejected` with `sync.replacement_refused` |

Each transition publishes `outcomesChanged` in the change batch of its
transaction, and outbox changes publish the outbox status. `proveCurrentBase`
keeps its contract for callers that need the proof before they write.

#### 7.2.3 Replacing a pending commit

`replacePendingCommit(clientCommitId, operations)` replaces the operations of
a pending outbox commit and returns the replacement's client commit id. The
TypeScript implementation is opt-in: creation takes
`outboxControl: defineOutboxControl()` from
`@syncular/client/outbox-control`, and a worker takes
`startSyncWorker({ createOutboxControl })`. Ordinary client and
worker graphs MUST exclude it. Without it the call fails with
`client.outbox_control_unconfigured`. Native hosts contain it
unconditionally.
`operations` is validated as `mutate` validates it. The call applies to a
commit in the send queue; a retained failed commit uses `replaceCommitOutcome`
(§7.2.2), and an unknown or acknowledged id fails with
`sync.outcome_not_found`. The page mints the replacement id before the call,
as it mints `mutate` ids (§7.1). A repeated call whose original is already
`replaced` by that same id returns that id, so a retry after a lost reply is
idempotent.

When the commit's send-attempt marker is not set, the call needs no
transport. When it is set, the client first fences the commit (§6.12) in a
fence round, serialized with sync rounds. A `closed` transport gate fails the
call with `sync.offline` before the fence. The fence's answer decides:

- `COMMIT_FENCED`: the server will never apply the original, and the client
  replaces it as below.
- the stored result: the server holds the original's idempotent receipt. The
  client processes that receipt as the push result it lost (acknowledgement,
  overlay, journal), and the call fails with `client.commit_settled` and the
  details `{ clientCommitId, status }`, where `status` is the receipt's
  `applied` or `rejected`.

In one local transaction the client then:

- swaps the commit's operations and client commit id in place, so the commit
  keeps its outbox position;
- keeps the per-row base versions: an operation on a row the original touched
  takes that row's base version from the original, and an operation on
  another row takes the base version `mutate` would assign;
- reverts the original's optimistic overlay, applies the replacement's, and
  re-derives every later pending commit's overlay, as a rollback re-derives
  them (§7.2);
- journals the original as replaced (§7.2.1): status `rejected`, resolution
  `superseded`, one `client.commit_replaced` result per operation index, and
  the replacement's id as `replacementClientCommitId`.

The transaction publishes one revision and one change batch. The replacement
starts with its send-attempt marker cleared. A crash after the fence and
before this transaction leaves the original pending and attempted; calling
again fences again, gets `COMMIT_FENCED` again, and replaces.

### 7.3 Auth leases

An **auth lease** is a server-issued, time-bounded grant recording the
actor's resolved scopes at issuance. Its purpose is twofold: (a) the
server MAY authorize a round's push and pull against the lease **during a
host-authorization outage**, when the host opts in and its
`resolveScopes` is unreachable; and (b) the client knows how long its
offline work remains trustworthy — the lease's remaining validity is a
UX surface (`leaseState`, below).

This section specifies the lease **lifecycle** — issuance, refresh,
expiry, revocation — as the parity rung. Three things are explicit
non-goals here, noted so the skeleton stays a skeleton:

- **Client-side cryptographic verification.** A lease is *server*-issued
  and *server*-verified. Clients treat the lease as **opaque state**:
  they persist it, surface its expiry, and echo its `leaseId` back, but
  they never parse, validate, or trust its contents. (There are no
  client-verified signed tokens — the server holds the lease store and
  is the only authority.)
- **Cross-device lease transfer.** A lease is bound to
  `(partition, clientId, actorId)`; it is not portable to another device
  or client.
- **Fine-grained per-scope TTLs and per-operation grants.** The lease
  carries the actor's whole resolved allowed-scope map and one TTL — no
  per-unit operation grants, no per-scope coverage checks. A
  future rung MAY narrow this; the skeleton does not.

The lease is **not a fallback path** in the §0 no-fallback sense. When
the host opts a request into lease authorization, the lease **is** the
authorization for its validity window — there is no second wire path, no
retry-with-different-credentials, no client-visible mode switch. The
opt-in is a host/server decision made behind the `resolveScopes` seam
(§7.3.3), invisible on the wire.

#### 7.3.1 The lease record

A lease is the tuple:

| Field | Type | Semantics |
|---|---|---|
| `leaseId` | `str` | Server-chosen unique id, non-empty. The revocation handle (§7.3.4) and the client's echo key |
| `actorId` | `str` | The actor the lease authorizes |
| `context` | `opt(str)` | The authentication context (§1.1) the round that issued the lease resolved scopes under; absent when it had none |
| `allowedScopes` | `map` of `str` → `list(str)` | The actor's resolved allowed scopes at issuance (§3.2 step 3 shape; `'*'` means "any value"). This is what the server authorizes against during an outage |
| `issuedAtMs` | `i64` | Server clock at issuance (epoch ms) |
| `expiresAtMs` | `i64` | `issuedAtMs + ttlMs`; the lease is invalid at or after this instant |

The record is **host-signed** at rest (an implementation concern of the
lease store — the server verifies its own signature on read); the
signature never appears on the wire, and clients never see it. A lease is
**valid** at time `now` iff `now < expiresAtMs` and the lease has not been
revoked (§7.3.4).

#### 7.3.2 Wire carriage — the `LEASE` frame

A lease is delivered to the client in a new response frame, `LEASE`
(`frameType 0x19`), carried in the pull/round response after
`RESP_HEADER` and before the first `PUSH_RESULT` or section.
Per §9 (new data = new frame type, never a field appended to an existing
frame), the lease is **not** an added `RESP_HEADER` field; it is its own
frame, so a feature-off client skips it by length (§1.2 rule 2) with zero
awareness.

**`LEASE` payload:**

| Field | Type | Semantics |
|---|---|---|
| `leaseId` | `str` | §7.3.1, non-empty |
| `expiresAtMs` | `i64` | §7.3.1 — the client's expiry-warning input |

Only `leaseId` and `expiresAtMs` cross the wire: the client needs the id
to echo (so the server can match its stored record) and the expiry to
surface. `allowedScopes`, `issuedAtMs`, and the signature stay
server-side (the client is not an authority — §7.3, non-goal 1). At most
one `LEASE` frame per response; a second is a decode error.

There is **no request-side lease frame in wire version 1.** The client
does not present the lease on the wire; the server holds the lease store
and consults it by `(partition, clientId)` when the host opts a request
into lease authorization (§7.3.3). Reserved for a future rung that needs
the client to *assert* a specific `leaseId` on the request: frame type
`0x1A` (registered, no layout in wire version 1 — skippable per §1.2).

#### 7.3.3 Issuance, refresh, and the enforcement seam

Leases are a server feature behind a config: `leases` **absent ⇒ the
feature is off** and no `LEASE` frame is ever emitted (zero-config
discipline, the blob/segment-store pattern). When configured with a TTL:

- **Issuance and refresh (sliding).** On a successful round whose
  `resolveScopes` resolved (§3.2 step 3, `ok`), the server issues (or
  refreshes) the actor's lease: it stores a record (§7.3.1) with
  `allowedScopes` = the just-resolved allowed map, `issuedAtMs` = now,
  `expiresAtMs` = now + `ttlMs`, keyed by `(partition, clientId)`, and
  emits a `LEASE` frame. Refresh is sliding: every authorized round
  extends the window and re-captures the current allowed scopes, so a
  client that keeps syncing keeps a fresh lease. A round that does not
  resolve scopes (schema floor §1.6, or a throwing resolver §3.2 rule 3)
  issues **no** lease and emits no frame. Issuance reuses the stable
  `leaseId` for the `(partition, clientId)` pair across refreshes — a
  refresh slides the same lease, it does not mint a new handle — so the
  revocation handle (§7.3.4) stays stable.

- **The enforcement seam.** `resolveScopes` stays the source of truth
  whenever it is reachable — leases never override a live resolver. The
  host opts a request into lease authorization by signalling, through the
  resolver seam, that the live authority is **unavailable** (an outage)
  rather than throwing: a thrown resolver still fails the request
  (§3.2 rule 3). On that signal the server loads the stored
  lease for `(partition, clientId)` and, if the lease is **valid**
  (§7.3.1) and its `actorId` and `context` match the request's, uses its `allowedScopes` as the
  request's resolved allowed map — the request's pull filtering (§3.2)
  and write authorization (§3.4) then run **exactly as if the resolver
  had returned those scopes.** The lease is thus not a bypass: §3.4's
  stored-row authorization, scope-column immutability, and fail-loud
  denials all still apply against the leased allowed map. During
  lease-authorized service the server does **not** refresh the lease (it
  cannot re-resolve — that is the whole point of the outage); the window
  ticks down toward `expiresAtMs`.

- **No valid lease during an outage.** If the host signals the outage
  but there is no stored lease, or the stored lease is expired, or its
  `actorId` or `context` does not match the request's (a lease issued
  under one authentication context never authorizes another), the request fails **request-level** with
  `sync.auth_lease_required` (§10.2) — the "you need a lease and don't
  have a live one" surface. A revoked lease fails with
  `sync.auth_lease_revoked` (§7.3.4).

#### 7.3.4 Revocation

The host revokes a lease by `leaseId` through a server API
(`revokeLease(partition, leaseId)` on the lease store). Revocation marks
the stored record revoked; it is durable and survives refresh attempts
(a refresh for a revoked `(partition, clientId)` mints a fresh id only
after the host clears the revocation — a revoked handle never silently
resurrects).

Revocation is about **continued sync, not local data.** A revoked lease
means: the next round that would be *lease-authorized* fails
request-level with `sync.auth_lease_revoked` (§10.2, category
`auth-required`, action `refreshAuth`). It does **not** by itself purge
the client's local rows — that is the scope-revocation contract (§3.3),
which fires per revoked pair (§3.3) when the
live resolver narrows. The two are distinct: `sync.scope_revoked` is
"this scope is no longer yours, purge it" (§3.3); `sync.auth_lease_revoked`
is "your offline grant was pulled, you cannot sync on it anymore — get a
live authorization." A client that hits `sync.auth_lease_revoked` stops
syncing on the lease and surfaces the state (below); when the live
resolver is reachable again, a normal authorized round re-issues a fresh
lease and the client resumes — its local data was never touched. If the
live resolver has *also* narrowed the actor's scopes, the ordinary §3.3
purge runs on that recovered round, as always.

**Local purge targets.** The host's `purgeLocalData({ purgeId, targets })`
accepts table targets `{ table, selectors }` and whole-projection targets
`{ projection }` in the same plan. A plan carries 1 to 1,024 targets
(DECISION: 64 refused a directive over 12 workspaces of 17 tables, and a
host that split it lost atomicity), and every target runs in the one purge
transaction. A projection target has no selectors.
An unknown name fails with `client.projection_unknown` and its `name` detail.
Projection targets are permitted during security preflight. The client
clears the index with FTS5 `delete-all`, clears content and mapping, gives
every existing source row a fresh pending token, and advances the epoch in
the same transaction. Withheld entries become pending. Projection targets
contribute their deleted content rows to `purgedRows` and preserve source
rows and outbox commits. The purge receipt and the plan commit together.
The client runs purge erasure (§5.11) after the transaction and on a retry
that finds its plan already applied.

**Units over purged rows.** In the purge transaction, the client moves to
catching up with cursor `-1` every unit with status `active` whose
current bootstrap has begun (a cursor other than `-1`, or a resume token)
and whose effective scopes (§4.4) on a target table match a row the purge
removes. The purge removed rows the unit's cursor would otherwise claim
(§4.5 C1), so the unit's coverage (§7.5) is pending until the next
authorized round bootstraps it again. A unit whose effective scopes match
no removed row keeps its state. A projection target rewinds no unit. The
purge sends no request; a client in security preflight bootstraps the unit
after activation. The rewind keeps the unit registered, so a host that
withdraws the rows for good releases or gates the unit before the purge.

A replica that applied a purge before 0.105.13 has no rewind record. The
first open by a later client moves to catching up with cursor `-1` every
such unit that covers the table of a recorded table target, then records the
repair (`localPurgeRepair:refill`). The removed rows are gone, so the repair
matches the plan: a unit stays when a selector on one of the table's scope
columns names none of the unit's effective values for that variable. A
target whose selectors name no scope column rewinds every covering unit of
its table, which covers more units than held the purged rows; those units
download their rows again. A revoked unit and a released unit are never
rewound.

#### 7.3.5 Client `leaseState`

A client persists the current lease (`leaseId`, `expiresAtMs`) from the
last `LEASE` frame and exposes it in `statusSnapshot().leaseState`, alongside
`statusSnapshot().schemaFloor` (§1.6):

- `leaseState.leaseId` / `leaseState.expiresAtMs`: the held lease, if any.
- `leaseState.remainingMs(now)`: `expiresAtMs − now`, the expiry-warning
  surface — an app shows "offline session expires in N minutes."
- The lease error codes are **stop-and-surface, not silent retry.** On
  `sync.auth_lease_required` or `sync.auth_lease_revoked` (request-level,
  so the whole round fails), the client records the code in `leaseState`
  and stops syncing on the lease; it does **not** auto-retry the same
  round into a guaranteed failure (the schema-floor discipline). The app
  drives recovery (reconnect to a live resolver). The client never purges
  local data on these codes (§7.3.4).

A client with no `LEASE` frame ever received has an empty `leaseState` —
the feature is invisible until a lease-issuing server sends one.

### 7.4 Schema-bump flow — wipe, re-bootstrap, replay

**No client-side migration engine.**
A client never transforms its local tables from schema `N` to schema
`N+1`. When the schema version increases, it **wipes its local tables,
re-bootstraps from the server at the new version, and replays the
outbox on top** (§7.1). A table whose `typegen` generation is unchanged is
kept instead of wiped (§7.4.3). Bootstrap-from-segment (§5, the image lane
especially, §5.3) makes a fresh bootstrap cheap enough that carrying a
migration subsystem — a rarely-exercised second apply path — is not
worth its cost, and every upgrade drills the bootstrap path instead.
The server keeps N-version codec support for transition windows if it
chooses (§9); the reference server serves its configured window and
answers the floor (§1.6) for any other, which is sufficient for both
triggers below.

A schema version's migration set is fixed once its migrations are locked.
The generator (`typegen`) records each migration's version in the migration
lock and refuses a migration appended to a locked version, and a locked
migration moved to another version. A client resets only when the version
increases, so a change folded into a deployed version never reaches the local
tables of a client already at that version.

#### 7.4.1 The persisted schema-version marker

A client persists its **local schema version** — the `schemaVersion` of
the generated artifacts that last wrote the local tables — in durable
client state (the `_syncular_meta` bookkeeping row, alongside `clientId`
and `leaseState`). It is written once when the local tables are first
created and rewritten only at the end of a successful reset (§7.4.3).
A client that has never persisted a marker is treated as already at its
generated version (fresh install — the tables it just created match the
running code; nothing to reset).
If the marker is absent while `localSchemaDescriptor` remains, the client
MUST refuse with `sync.local_corrupt` before writes. The descriptor proves
the replica previously persisted the paired marker; its version cannot be
guessed from the requested schema.

The marker is written together with the persisted schema descriptor
(§7.4.6.1) in the same transaction; §7.4.1 and §7.4.6.1 describe the two
`_syncular_meta` keys that always travel as a pair.

#### 7.4.2 The two triggers, one flow

The reset flow (§7.4.3) fires on either of two triggers; both mean "the
local tables no longer match the schema this client can codec," and both
converge on the identical wipe-re-bootstrap-replay:

1. **Local generated-version increase (on boot).** Before creating or
   updating bookkeeping or synced tables, the client reads the persisted
   marker (§7.4.1) and compares it to its generated schema version. An
   upgrade `N → N+1` runs the reset **before its first sync round**. This
   is the ordinary upgrade path: the app ships new code plus a new
   generated schema `vN+1`; the client boots on top of `vN` local
   tables, detects the change locally with no server involvement, and
   resets. The next sync bootstraps at `vN+1` against a server that
   already serves `vN+1`.

   Every replica constructor, open, and recreation MUST refuse a persisted
   marker newer than the requested generated version with the non-retryable
   typed error `client.schema_downgrade`. The error message is static; the
   details carry `persistedVersion` and `requestedVersion` as integers on every
   host, so a caller can open the persisted version next. Refusal
   MUST precede bookkeeping writes, schema replacement, previous-version
   container cleanup or capture, and outbox replay. The
   database, outbox, and an existing client remain unchanged.

   A requested generated version outside the marker's range (1 through
   2147483647) MUST be refused with `sync.invalid_request` before the replica
   is created or opened, so a client can never persist a marker its own next
   open rejects.

   An absent metadata table or absent marker is a fresh/legacy replica. A
   present marker MUST be a text value containing a canonical positive decimal
   `i32` (1 through 2147483647). An unreadable metadata table or marker, an
   invalid marker value, or more than one marker row MUST fail with
   `sync.local_corrupt` before mutation; clients MUST NOT reinterpret a read or
   parse failure as an absent marker, and MUST NOT resolve a duplicated marker
   by picking one row. Equal versions retain ordinary same-version startup
   behavior.

   The marker guard and every write it authorizes (bookkeeping, schema
   replacement, previous-version capture, outbox replay, unit pruning)
   MUST run under one transaction whose first statement is the marker read, so
   the version the writes commit under is the version the guard validated. A
   concurrent upgrade that commits after that read leaves the writing
   transaction on a stale snapshot; the transaction MUST fail with the
   storage-busy classification, and MUST NOT commit the older schema. A
   refused open MUST NOT change the replica's journal mode.

2. **Server schema floor (`requiredSchemaVersion`, §1.6).** A running
   client whose generated schema does not match the server receives the
   schema-floor response and enters the `schemaFloor` stop state (§1.6) —
   it processes nothing and surfaces the upgrade requirement. A
   live-round floor **always stops**; it never resets on its own.
   Resetting while still generating `vN` payloads would only bootstrap
   into another floor (and if the client is *ahead* of a lagging server,
   no local reset changes the version it sends). The reset for this
   direction is deferred until the app updates — which recreates the
   client with the matching generated schema, at which point trigger 1
   fires on the next boot: the persisted marker still reads the old
   version, the generated schema reads the new one, and the boot check
   runs the reset. The floor and the boot trigger thus converge through
   the app update, not through a floor-driven reset.

   Native clients MAY persist the stop so it survives process death. On a
   later open, when the running generated version already satisfies the
   persisted `requiredSchemaVersion`, the client MUST discard that stale stop
   and schedule its ordinary startup pull without resetting local data. This
   covers an app that was ahead of a temporarily lagging server: once the
   server deployment catches up, reopening re-negotiates and resumes. If the
   server remains incompatible it simply returns the floor again. A persisted
   floor whose required version is still newer than the running generated
   version remains stopped.

Both triggers are local decisions keyed on versions the client already
holds; neither adds a wire field. `requiredSchemaVersion` /
`latestSchemaVersion` (§1.6) are unchanged.

Local query snapshots and reactive reads MUST remain available in a schema-floor
stop, including queries opened after the stop. Their availability still reports
the schema stop; their completeness describes the retained local coverage.
Leadership and security gates continue to refuse unauthorized or unavailable
local reads. Applications may pause edits to avoid incompatible outbox replay.

#### 7.4.3 The reset — scope and order

The reset preserves three things: the **outbox**, the **client identity**
(`clientId`), and the **auth lease** (`leaseState`). It also keeps every
**kept table** and the state of every **kept unit** (both defined below).
Everything else is destroyed and rebuilt:

- **Dropped and recreated:** every synced table that is not kept, and the
  unit-derived state of every unit that is not kept: its cursor, bootstrap
  resume token (`bootstrapState`), the tables that received a segment in its
  current bootstrap (§5.6), its restriction, and its
  `active`/`revoked`/`failed` status. The unit *registrations*
  themselves (scope maps) are **kept only when compatible** — they are the
  app's declared intent, not synced data — and each unit that is not kept is
  reset to catching up with cursor `-1`, no resume token,
  `status = active`, so the next round bootstraps exactly the units whose
  tables changed: a unit that takes a restriction (below) only its
  bootstrap tables, every other one whole. Every unit keeps its persisted
  echo (§4.4): a kept table still holds the rows it keys, so a revocation
  before the unit's next bootstrap completes purges them (§3.3), as after a
  §4.6 unit reset. Compatibility requires every variable of the
  unit to exist with the same
  declared prefix and column mapping on every table it covered, and the
  unit to cover at least one table under the new schema. Incompatible
  units, their windows and pending evictions are deleted atomically; values
  MUST NOT be translated. A pending eviction (§4.8) survives only when the
  new schema declares every variable of its stored scopes on its table with
  the same prefix and column mapping; otherwise the reset deletes it with
  its unit's windows and pending evictions, because the eviction would later
  delete rows by the outdated scope rule. The app registers units for its current schema.
  Clients persist declaration evidence alongside the schema marker. A
  replica written by a binary without that evidence requires
  re-registration on its next version bump. Same-version opens retain
  compatible cursors unchanged.
  Blob bodies and pending commit dependencies (§5.9.7) remain durable;
  retention reads references directly from the re-bootstrapped rows.
- **Preserved:** the outbox (schema-agnostic by construction, §0 /
  §7.1 — pending commits survive verbatim and replay on top, §7.4.4);
  `clientId` (§1.5 — the device identity is not schema state, and
  changing it would strand the server's idempotency cache); and
  `leaseState` (§7.3.5 — the grant's validity window is independent of
  the schema, distinct from §3.3 revocation which *does* purge).

**Declared indexes.** At every open and at the end of every reset, the client
reconciles each table's declared indexes in place. It creates a declared index
that is missing, drops and recreates one whose columns or uniqueness differ,
and drops an index it created earlier that the schema no longer declares. It
records the names it created in the `_syncular_meta` key `localIndexes`, a
JSON object from table name to index names, and never drops an index it did
not create: application indexes and internal indexes stay. An index change
resets no table and no unit. The server schema compiler's index requirements
(§6.11) are unaffected.

**Table generations.** A generated schema MAY give each table a
`generation`: an opaque non-empty string. `typegen` derives it as the first
16 bytes, in lowercase hex, of SHA-256 over the table's serialized
declaration (columns with name, order, type, nullability, `crdtType`,
encryption and `declaredType`; the primary key; every scope pattern with
its variable and column; references; extensions) and the names of every
migration with a statement that names the table. Declared indexes and local
projections are not part of it: an index change reconciles in place (below),
and a projection has its own generation. For the same reason a statement that
only creates or drops an index (`CREATE [UNIQUE] INDEX`, `DROP INDEX`) or
declares a local FTS5 projection (`CREATE VIRTUAL TABLE … USING fts5`) names
no table.
A statement names a table when one of its identifiers or string literals
equals the table name, compared case-insensitively; the match is lexical,
so a column that shares a table's name also names that table. Migration
SQL is schema-only: `typegen` refuses `UPDATE`, `INSERT` and `DELETE` in a
migration, so every data change reaches clients through the commit log.
A locked migration never changes (§7.4), so a table whose declaration is
unchanged and that no newer migration names keeps its generation across a
version, and any change to the table, including a statement that names it
and changes nothing, changes its generation.

A generated table MAY also carry `equivalentGenerations`, an array of
strings, which the client reads only at a bump; it never enters a frame or
any generation. `typegen` 0.101.0 and earlier also hashed declared indexes
and FTS5 projections and counted the statements that declare them, so a
replica those versions wrote persisted generations that differ for an
unchanged table. For each table, `typegen` replays the locked migrations,
rebuilds the table at every earlier schema version with today's manifest,
and lists the generation that version had under the 0.101.0 formula
whenever the version's generation under the current formula equals the
table's, without duplicates and without the table's own generation; it
omits the key when the list is empty. The lock records neither which
`typegen` wrote a version nor the manifest of that version, so `typegen`
lists every earlier version and relies on the exact match: a version
rebuilt with a manifest it did not have yields a string no replica holds.

Clients persist the generation of every table that has one in the
`_syncular_meta` key `localTableGenerations`, a JSON object from table name
to generation, at every site that writes the declaration evidence (fresh
creation, same-version open, the end of a reset). A same-version open
therefore backfills the key for a replica created before generations
existed. A value that is not a JSON object of strings MUST fail the reset
with `sync.local_corrupt` before mutation.

- **Kept table:** a table of the new schema whose generation is present and
  the generation the replica persisted for that name equals it or is in the
  table's `equivalentGenerations`. Its rows,
  its §4.5 version column, its base mirror where the client keeps one, its
  declared indexes (reconciled below), and its row-level bookkeeping (acknowledged rows awaiting their
  commit, delivery records) stay as they are. Its FTS projections hold the
  kept rows after the reset; a client MAY rebuild them from those rows. A table
  without a generation in either schema is never kept, so a hand-written
  schema without generations, or a replica that persisted none, resets
  every table.
- **Kept unit:** a registration that remains compatible and covers only kept
  tables, both under the declaration evidence the replica persisted and
  under the new schema. It keeps its cursor, resume token, restriction,
  segment record, echo, status and reason code.
- **Restriction:** a unit that is not kept takes a restriction when it is
  compatible and `active`, is live, post-bootstrap or already restricted,
  and has at least one bootstrap table but not every table it covers under
  the new schema. Its **kept cursor** `C` is the cursor of its existing
  restriction, else its post-bootstrap cursor `P`, else the replica cursor
  `R` it was live under. Its **bootstrap tables** are the tables it covers
  under the new schema that are not kept, together with the tables of its
  existing restriction that the new schema still covers, in ascending
  code-unit order. The unit keeps the rows of its other covered tables,
  sends `RESTRICT` (§4.3) after every `PROGRESS`, and bootstraps only its
  bootstrap tables (§4.7). A restricted unit owns the rows of its covered
  tables outside its bootstrap tables (§3.3 row ownership) and proves their
  coverage (§7.5), as a post-bootstrap unit does. The restriction ends when the unit's bootstrap
  completes, at a `reset` (§4.6), when the unit is revoked or failed, when
  a revoked fenced record turns active again (§3.3), and at a foreign first
  page (§5.6). Every other unit that is not kept bootstraps whole, kept
  tables included, and the version guard (§4.5) makes re-applying an
  unchanged row a no-op: a unit that was bootstrapping whole at the bump has
  no cursor through which its kept tables are complete.
- **Replica state:** the replica cursor is kept while at least one kept unit
  is live, and becomes `-1` otherwise. C1 (§4.5) constrains live units only,
  and a reset unit is bootstrapping, outside the scan. A restricted unit
  carries its kept cursor in `RESTRICT` and needs no replica cursor. The persisted echo
  digest and the stored registration digest are cleared at every reset, so
  the next pull carries the registration list (§4.1) and the server answers
  every unit's echo again.

DECISION (2026-11-17): a reset keeps a table whose generation is unchanged.
Before this, the reset dropped every synced table at every version
increase, and two deploys that changed one table made every client of a
public catalogue download 424 MB and 177 MB again. A per-table reset is
safe only when no data change escapes the decision: a migration that
backfilled rows with SQL, without touching the table's layout, would leave
a client holding the old rows and a cursor that claims it holds the new
ones. The generation closes that gap in `typegen`, which reads every
migration: any statement that names the table changes the generation, and
migration SQL cannot change data. Generations come only from `typegen`; a
schema written by hand has none and keeps the full reset, because nothing
proves its unchanged tables carry unchanged data. A table whose scope
pattern or column mapping changed (a re-key) has a new generation and
re-bootstraps; keeping its rows under the new stored scopes is out of scope.

DECISION (2026-11-18): a unit that covers changed and unchanged tables
bootstraps only the changed ones. The decision of 2026-11-17 reset such a
unit whole, because a unit has one cursor across its tables. A unit that
covered 24 tables, one of them changed, made every client download its
whole private replica again: about 26,000 rows in 25 segments and 19 MB
decoded, and a browser reported `upgrading` for 41 s. The unit keeps the
cursor its kept tables are complete through and joins the scan there after
bootstrapping the changed tables (§4.7), so it needs no per-table cursor.
`RESTRICT` is a request frame of its own: a server that predates it skips
it and serves the whole bootstrap that the client's cursor `-1` asks for,
which the client applies by the ordinary rules, so the frame ships inside
wire version 4 (§9). A kept cursor below the horizon cannot join, and the
unit takes the `reset` round trip to a whole bootstrap (§4.6).

DECISION (2026-11-19): a re-key raises the horizon of the re-keyed table only
(§4.6). Before this, a re-key raised `horizonSeq` of every partition to its
`maxCommitSeq`, and every unit of every client bootstrapped again: a bump
that added a second scope pattern to one table of one app made every device
download its whole replica, including clients of an earlier schema version
that the schema window declared compatible. The table horizon resets the
units with an active pair for the re-keyed table and no other. A client that
takes the bump bootstraps the re-keyed table, whose generation changed,
through a restricted bootstrap and keeps its other tables: the scan serves
the re-keyed table only above its table horizon, so the restriction needs no
log below it. A unit of an earlier schema version that covers the re-keyed
table bootstraps whole, because it holds the table's rows under the previous
patterns and has no restriction to replace them with.

**Order (all in one durable step where the storage allows):**

1. Detect (the boot-time marker check, §7.4.2 trigger 1). Clear any
   `schemaFloor` stop state carried over — the client now ships a schema
   the server serves.
2. Determine the kept tables, kept units and restrictions. Drop every synced
   local table that is not kept, with its FTS projections and row-level
   bookkeeping, and recreate it from the *new* generated schema; reset the
   state of every unit that is not kept to the fresh-bootstrap defaults,
   keeping the registration and the echo, and give each unit its
   restriction; settle the replica cursor and clear the digests.
3. Rewrite the persisted marker (§7.4.1) to the new generated version,
   with the declaration evidence and table generations.
4. Surface the `upgrading` state (§7.4.5) across steps 1–3; clear it
   when the first post-reset bootstrap round completes. When the step 2
   transaction commits with at least one kept table, raise
   `upgradeKeptTables` (§7.4.5) in that same transaction.

The outbox is never touched by the reset. If the process dies mid-reset,
the marker still reads the old version, so the next boot re-runs the
reset — it is idempotent by the marker. A kept table stays kept on the
re-run, because the generations persisted with the old marker are
unchanged until step 3.

#### 7.4.4 Outbox replay after the bump — encode at send time

The reset preserves the outbox; the client replays it on top of the
fresh bootstrap exactly as §7.1/§7.2 already specify. The §0 rule pays
off here: outbox commits are persisted in schema-agnostic local form and
**encoded with the new generated codec at send time**, so a commit
recorded under `vN` pushes under `vN+1` by re-encoding — the server
never accepts a retired encoding.

The replay covers kept tables (§7.4.3) too. A kept table holds the server
rows and the optimistic overlay the outbox wrote before the bump, as it does
at a same-version open, and the reset rebuilds its overlay from the outbox
the way a same-version open does. A kept table's columns are unchanged, so
its pending operations encode exactly as before the bump.

A pending insert-intent operation (§7.1) encodes the columns the bump
appended as NULL, so the server inserts it. A pending operation without
insert intent leaves the appended columns absent, so an update keeps their
stored values.

Re-encoding under the new schema can *fail* when a pending commit
references a column the new schema no longer has (or newly requires and
the commit lacks): the value has nowhere to go, and there is no
migration to fill or drop it. This is not silent. The client MUST
surface it as a **rejection-like local outcome** — the same surface as a
server `rejected` (§7.2): the un-encodable commit leaves the outbox, its
purely-optimistic rows are undone (§7.2), and a rejection record is
raised carrying a client-local code `sync.outbox_incompatible`
(schema-mismatch class; the commit cannot be expressed under the new
schema and retrying it unmodified never succeeds). Later outbox commits
that *do* encode continue to replay — one incompatible commit does not
wedge the queue, matching the §7.2 rule that dependents are app policy.

The send-time classification MUST complete before collecting blob uploads for
pending commits. Dropping an incompatible commit removes its blob dependencies;
an independent staging pin or a surviving commit can still require that body.

An operation that names a table the new schema removed has no local mirror to
replay into, so the overlay replay skips it. That skip is structural and never
a replay failure. A value-free delete remains encodable and takes ordinary
server validation; an upsert cannot be encoded under the new schema and is
classified at send time as `sync.outbox_incompatible`. A storage or
persisted-value failure during replay still fails the transaction and rolls it
back.
A commit an earlier version persisted with a value the current codec refuses
(an envelope whose digits or shape that version accepted, or a type its model
allowed) is recovered at the **full startup or reset reconciliation boundary**:
after the schema and identity guards, inside that boundary's transaction, the
commit leaves the outbox with a durable rejection whose code is
`sync.outbox_incompatible`, whose message is the static
"the persisted commit carries values the current codec refuses", and whose
`details.reason` is `invalid_stored_values`. Both cores run that recovery before
any replay, so the legacy commit is observable as rejected immediately after
open. A commit naming a table the current
schema removed keeps the send-time classification above, and an unresolved
§5.11 encryption key, a transport failure, and a storage failure keep their own
classifications at their own seams: hosts may configure keys after open, so key
resolution stays with the send seam.

`sync.outbox_incompatible` is a **client-local** code (§10.3 — never a
wire code; it is produced entirely client-side at encode time, like
`transport.failed`), surfaced through the same rejection channel the app
already watches.

#### 7.4.5 What the app sees — the `upgrading` state

The reset is observable so an app can show an "upgrading…" affordance
and know when it is safe to render:

- `upgrading` — true from the moment the reset begins (§7.4.3 step 1)
  until the first post-reset bootstrap round completes (every
  unit past its fresh or restricted bootstrap, or the round reaching idle,
  §4.5). A restricted unit (§7.4.3) clears it after its bootstrap tables. It is the schema-bump mirror of `schemaFloor` / `leaseState`:
  a small, queryable client state, not a wire concept.
- `upgradeKeptTables`: true while `upgrading` is true and the reset's
  step 2 transaction committed with at least one kept table (§7.4.3). It
  is false before that commit, for a reset that kept no table (a schema
  without generations, a bump that changed every table, the §2.1 log-epoch
  reset, a local rebootstrap), and whenever `upgrading` is false. Both
  fields are part of the status snapshot (§7.5).
- Availability: a client that classifies its status into an availability
  state reports `migrating` only while `upgrading` is true and
  `upgradeKeptTables` is false, because no synced table is readable yet. A
  reset that kept a table reports `ready`: the kept tables answer with
  their rows, and a query whose required coverage (§7.5) names a unit the
  reset rebuilt stays incomplete until that unit's bootstrap completes. The
  rule holds offline, where `upgrading` stays true until a round completes
  the rebuilt units online.
- A completion signal fires when `upgrading` clears — the app's cue to
  re-run its live queries against the rebuilt tables. In the worker
  transport it rides the existing event channel
  as an `upgrading` event `{ upgrading: boolean }`, so the UI thread
  learns of the reset and its completion without polling.
- While `upgrading` is true, local reads see the kept tables, the
  (possibly empty, mid-bootstrap) rebuilt tables, and the optimistic
  outbox overlay (§7.1) — pending offline writes stay visible across the
  bump, since the outbox was preserved.

DECISION (2026-11-19): availability follows the readable tables, and
`upgrading` stays the status detail of the rebuild. Before this, a bump that
kept tables still reported `migrating` for the whole client until every
rebuilt unit completed. A bump that changed 2 tables kept a Mac app on its
start screen for minutes with every other table on the device, and offline
the screen never cleared. Per-unit progress and query coverage already show
the rebuild where it matters, so the classifier needs only one more bit: whether
the reset kept a table.

The `upgrading` state is purely client-local; nothing about it crosses
the wire. A server sees a post-reset client as an ordinary fresh
bootstrapper at the new `schemaVersion`.

#### 7.4.6 Previous-version context — an opt-in pre-reset cache

The §7.4.3 reset wipes the local tables before the replacement bootstrap
has restored anything, so an app can observe a moment where its own rows
are gone. A client MAY retain a **bounded, typed, read-only copy** of the
pre-reset rows for the duration of that window. This is a **feature flag,
default off**, and never a security control (§7.4.6.6).

- **Default off.** `previousVersionContext` is absent or has
  `enabled: false` in the ordinary case. With the flag off a schema bump
  behaves exactly as §7.4.3 describes, with two exceptions that always
  run: the descriptor write (§7.4.6.1) and the unconditional orphan
  sweep (§7.4.6.5). The read surface answers `not-configured`.
- **Host capability.** The container is a SECOND database file beside the
  replica, opened through the host's sibling-database capability (a
  non-creating existence probe plus an open that never creates the file).
  A host without that capability resolves the feature as not configured
  rather than pretending to capture.
- **No wire behaviour.** Nothing about this feature crosses the wire: no
  frame, field, error code or version change. A server sees a client that
  used it as an ordinary client, and no state it holds is visible to the
  server.
- **Configuration.** `previousVersionContext: { enabled, maxBytes?,
  maxRows?, maxTables?, maxRowBytes?, maxAgeMs? }`. Every numeric bound
  MUST be a positive safe integer; a violation is
  `sync.invalid_request`. `enabled` is a feature flag and MUST NOT be
  described as a security control. The TypeScript client takes the budgets
  through `definePreviousVersionContext()` from the opt-in
  `@syncular/client/previous-version` entry, which is its `enabled`; a
  worker takes the budgets in its handle config and the factory as
  `startSyncWorker({ createPreviousVersionContext })`. Any other
  `previousVersionContext` value, `{ enabled: true }` included, and
  budgets for a worker without the factory fail construction with
  `client.previous_version_unconfigured`.

**7.4.6.1 The persisted schema descriptor — the only source of semantic
types.** A client persists the semantic local type of every table and
column in the `_syncular_meta` key `localSchemaDescriptor`:

```json
{ "v": 1, "version": 4, "tables": [
  { "name": "tasks", "primaryKey": "id",
    "columns": [ { "name": "id", "type": "string" },
                 { "name": "done", "type": "boolean" },
                 { "name": "meta", "type": "json" } ] } ] }
```

`type` is the semantic local column type — `string`, `integer`, `float`,
`boolean`, `bytes`, `json`, `blob_ref`, or `crdt` — as the client's own
local column mapping defines it, never a SQLite storage class. The
descriptor MUST be written in the SAME transaction as the persisted
schema-version marker (§7.4.1) at every site that writes the marker,
including the same-version open path, so an aware client backfills it for
a database created by an earlier build without needing a schema bump.

**The descriptor is authoritative and semantic types are NEVER inferred
from SQLite affinity.** Affinity cannot recover them: `boolean` and
`integer` are both `INTEGER`; `string`, `json` and `blob_ref` are all
`TEXT`; `bytes` and `crdt` are both `BLOB`. At reset the capture reads
the STORED descriptor. If it is absent, if its `version` differs from the
persisted marker, or if it fails strict decode, the capture MUST be
refused with `no-previous-descriptor`. There is no fallback and no
inference. The consequence is normative: a database last opened by a
build without the descriptor that bumps straight to a new schema gets
`available: false, reason: 'no-previous-descriptor'`; only after one
aware boot at the unchanged schema version does a later bump capture.

**7.4.6.2 Storage and the exact read guarantee.** The captured rows live
in a SECOND database file in the replica's own storage directory, never
in the replica database and never on the replica's query connection. The
file holds one non-reserved row table, `syncular_prev_context`, with
columns `(tbl, row_id, payload)` and a primary key on `(tbl, row_id)`,
plus one container-local metadata table holding the capture record.
`payload` is a JSON object keyed by the OLD descriptor's column names,
encoded per semantic type (`bytes` and `crdt` as base64, `boolean` as a
JSON boolean, `json` as the TEXT string it is stored as locally, numeric
types as JSON numbers). Reserved `_sync_*` columns are not copied.

The guarantee this buys is EXACTLY: **the normal replica query connection
does not attach this file, so no SQL an unaware client runs on that
connection reaches the container.** It is NOT confidentiality against
same-origin storage access and NOT protection against native filesystem
access. The container filename is code-derived and is not persisted in
the replica; that is data-minimisation hygiene, not a control, because
same-origin storage access and native filesystem access can enumerate
names regardless. Nothing about the container is secret.

**7.4.6.3 Bounded capture — measured before materializing,
all-or-nothing.** The bounds are `maxBytes` (default 8 MiB), `maxRows`
(default 20,000), `maxTables` (default 32) and `maxRowBytes` (default
1 MiB). Every bound MUST be measured before any row is materialized, in
this order, aborting at the first violation:

1. table count, from the same `sqlite_master` discovery the reset uses;
2. row count per table with an early-abort probe —
   `SELECT COUNT(*) FROM (SELECT 1 FROM <t> LIMIT maxRows + 1)` — not a
   full `COUNT(*)`;
3. a single-row oversized probe before any row is materialized:
   `SELECT 1 FROM <t> WHERE <sum of length(CAST(<col> AS BLOB)) >
   maxRowBytes LIMIT 1`;
4. the byte total over a bounded scan only:
   `SELECT SUM(...) FROM (SELECT <cols> FROM <t> LIMIT maxRows + 1)`;
5. the copy itself, in batches, inside the container's own transaction.

`CAST(<col> AS BLOB)` is required so TEXT is measured in bytes, not
characters. Any violation means capture NOTHING: no partial copy, no
truncated table, no silent subset, and no container file left behind.
The refusal is recorded durably as `capture-exceeded-budget` with the
measured table, row and byte totals — counts only, never row content.
That durable refusal is what the read surface reports as
`available: false`.

The capture runs inside the §7.4.3 reset, before the wipe, in this order:
(1) the orphan sweep (§7.4.6.5), unconditionally; (2) the capture into the
container file, or the durable refusal when the capture is refused;
(3) the reset transaction, whose LAST writes are the schema-version marker
(§7.4.1) and the descriptor (§7.4.6.1). A crash before the reset commits
leaves the old marker, so the next boot re-runs the whole reset and the
sweep discards any container: the reset is idempotent by the existing
marker, with no cross-file transaction and no new idempotency token. A failed
reset transaction has the same boundary: it restores the replica but does
not restore a container discarded by the pre-reset sweep. A container for
an uncommitted version is unavailable and discarded at the next read or
boot. The
§2.1 log-epoch reset is not a schema bump: it performs the orphan sweep
and captures nothing.

The capture reads every table of the stored descriptor, kept tables
(§7.4.3) included, so the container's content and bounds do not depend on
which tables the reset keeps. A kept table's rows also remain in the
replica.

The capture reads every table of the stored descriptor, kept tables
(§7.4.3) included, so the container's content and bounds do not depend on
which tables the reset keeps. A kept table's rows also remain in the
replica.

**7.4.6.4 Read surface.** `previousVersionSnapshot({ table, rowIds?,
limit? })` returns `state: 'previousVersion'` — always, never
`'complete'` — with `available`, `currentVersion`, the captured rows of
ONE table decoded back to local values through the stored descriptor,
and `truncated` for a clipped read. `limit` defaults to 50 and is capped
at 200; a named table that is not in the capture is
`sync.invalid_request`. `previousVersionAudit()` returns the pre-reset
audit described below and `previousVersionDiscard()` the executable
discard.
`previousVersionSnapshot()` and `previousVersionAudit()` run through the
same preflight gate as `query()` (§5.11). `previousVersionDiscard()` is
**authorized cleanup, not a read**: it is gated only on `start()`, like
`purgeLocalData()`, so the discard consumer an update path runs inside the
quiesced security-preflight window (after the `beginSecurityPreflight()`
barrier, before any reactivation) physically removes the container instead
of being turned into a skip; it never activates the client. The container
MUST NOT contribute to `querySnapshot().coverage` — a previous-version
read never makes coverage complete.

The reasons are a closed set: `not-configured`, `no-previous-descriptor`,
`capture-exceeded-budget`, `coverage-complete`, `expired`,
`lease-inactive`, `scope-revoked`. A host bridge MUST strictly decode
every reply: `available: true` is valid only with a named previous
version, no `reason`, and rows that are valid SQL values; any other shape
is an invalid host response. A version-drifted host therefore cannot
present a reply outside this closed shape.

The pre-reset **compatibility audit** is one `_syncular_meta` record,
`previousVersionAudit`, written before the wipe:
`{ v, atMs, fromVersion, toVersion, pending, encodable, truncated,
incompatible: [{ commitId, table, reason, column? }] }`, where `reason`
is `unknown-table`, `unknown-column` or `missing-required-column`.
`unknown-table` names a table the new schema lacks. `unknown-column` names
a persisted value key the new schema lacks, with that column.
`missing-required-column` names an insert-intent operation (§7.1) that lacks
a column the new schema declares non-nullable, with that column: the
operation cannot present a full row, so the §7.4.4 send-time drop removes
the commit as `sync.outbox_incompatible`. A non-insert (sparse) upsert may
omit any column and is not flagged. Within one operation the checks run in
the order table, value keys, then required columns (schema order), and the
first match names the commit, so the audit and the §7.4.4 drop classify
every commit identically. It records the commit id, table,
typed reason and offending column ONLY. It MUST NOT contain operations,
row values, or any part of the commit envelope: the envelope stays in the
outbox and, on a terminal drop, goes to the §7.2.1 journal unchanged. It
is bounded at 200 entries with `truncated: true`. The audit is advisory —
it drops nothing. The §7.4.4 send-time drop remains the only path that
removes a commit, and a commit the audit names still replays if it
encodes.

**7.4.6.5 Discard and lifetime.** The container file and both
`_syncular_meta` records (the refusal and the audit) are dropped — the
file removed, the records deleted in one transaction — on ANY of:

- **replacement coverage complete** — the §7.4.5 predicate: every
  `active` unit is live or post-bootstrap (§4.1). An empty
  active set is not completion;
- **lease stop state or expiry** (§7.3.5) or **scope revocation** (§3.3 —
  any revoked pair);
- **`purgeLocalData`** — always and unconditionally, as a fixed step
  before any mirror row is touched. The container cannot be expressed as
  a purge target (its name is not in the running schema and its table is
  not on the replica), so it is dropped as a step of the purge, not as a
  compiled selector;
- **TTL exceeded** — `maxAgeMs`, default 24h, checked at boot and at
  every read;
- **orphan/stale** — missing or undecodable metadata, or a container whose
  `currentVersion` differs from the running generated version, discarded
  at boot and at every read before returning any captured rows;
- **explicit `previousVersionDiscard()`** — returns
  `{ present, discarded }`. A no-op is a success: the discard is
  idempotent by construction and never fails for absence.

`statusSnapshot()` reports
`previousVersionContext: { present, createdAtMs? }`, probed without
creating the file, so a host update or rollback path can require the
discard.

**7.4.6.6 The downgrade residue — a stated limitation.** The TTL is
**aware-binary-only hygiene**: it is enforced only by an aware client, at
boot and at read, and it does **NOT** bound the unaware-rollback residue.

A code rollback to a build without this feature leaves the container file
in place in BOTH cases. An unaware same-schema rollback runs no reset at
all, and such a client cannot purge the container (its purge selector
rejects a name that is not in its schema) and never opens the file. An
unaware schema-changing rollback to a binary predating the downgrade guard
is no better: its historical reset drops
replica tables only and cannot see a file it does not know about. This is
a regression from a container stored in the replica, and it is recorded
here, not retired.

Consequently **the core has NO unaware purge path for the container:**
absent an aware discard or the host's own storage GC (which is neither
prompt nor promised), the residue is **unbounded in time**. This MUST be
stated as a limitation and never as safe or bounded. Nothing in this
section is confidentiality or secrecy, and no downgrade is claimed to be
safe.

The container discard does not authorize opening a newer replica with an
older schema. Hosts must keep a compatible build or explicitly discard the
replica through their own storage lifecycle before using an older schema.

The supported container cleanup procedure before rollback is executable: before
rolling a build back, the host MUST call `previousVersionDiscard()` and
verify the returned `{ present, discarded }`; a rollback path that cannot
run it MUST call `purgeLocalData`. A host that enables the feature is
required to wire this into its own update/rollback path, or to refuse the
rollback while `statusSnapshot().previousVersionContext.present` is true.
A manual binary replacement that bypasses that path is unsupported and
MUST NOT be described as safe or bounded.

### 7.5 Local observation revisions and atomic reactive reads

**Application read surface.** `querySnapshot`, `statusSnapshot`,
`diagnosticsSnapshot`, `conflicts`, `rejections`, `commitDelivery`,
`commitOutcomes`, and `resolveCommitOutcome` are methods on direct and hosted
clients. Direct TypeScript reads return values; worker and JavaScript native
bridges return promises. `schemaFloor`, `leaseState`, `upgrading`,
`upgradeKeptTables`, and
`syncNeeded` are fields of one status snapshot. Hosts MUST preserve the
snapshot boundary and MUST NOT reconstruct those fields from separate calls.
The native command dispatcher uses the same method names. Runtime-specific
security activation and database ownership remain host capabilities.

Asynchronous observation adapters MUST order publications by the initiating
read or event. A newer refresh, including one that fails, invalidates every
older pending read. An authoritative status event invalidates pending status
reads. Presence adapters MUST subscribe before their initial read, invalidate
pending reads on cleanup, and clear peers immediately when the client or
scope changes. These rules apply equally to direct and promise-based client
surfaces.

This section specifies the client-local observation contract. It adds no
SSP2 frame and no server behavior. A conforming client which exposes reactive
local reads MUST implement this contract identically on every host binding.

**Observer lifetime.** Client-scoped query and window caches retain no inactive
results after microtask cleanup. The last unsubscribe removes an entry from
change dispatch immediately. A render that never subscribes receives the same
cleanup. Later subscriptions through an older entry reference MUST reacquire
or join the current shared entry for that identity. Equal active queries share
one read per revision. Cleanup invalidates pending reads and releases rows;
resubscription after eviction reads a fresh atomic snapshot. Empty window-claim
groups remain owned until their release and waiters settle. Final disposal
clears retained observations; provider restart reestablishes them.

**Revision.** Each client database persists an unsigned 64-bit `localRevision`
in durable bookkeeping state. It starts at zero and increases exactly once in
the same SQLite transaction as each committed observer-visible change. Such a
change includes materialized or optimistic rows, unit/window
registration or completeness, deferred eviction, outbox/status state exposed
by the client, conflicts/rejections/outcome-resolution state, auth-lease or schema-floor state, and
schema-reset/upgrading state. A transaction which rolls back consumes no
revision and emits no change. A coalesced apply transaction (§1.4 rule 4)
increases the revision once per frame or block it holds and publishes those
revisions in order after its `COMMIT`. The revision survives restart and schema reset;
it is destroyed only with the client database. JavaScript APIs expose it as
`bigint`; JSON bindings encode it as a decimal string so no `u64` passes through
an unsafe JSON number.

**Atomic query snapshot.** A reactive local read returns its SQL rows, required
window coverage, and `localRevision` from one SQLite read transaction. Coverage
names each required entry `{ table, base, units }` and classifies each unit
value of it. A coverage entry `{ variable, fixedScopes }` for a table and a
value is complete when an active unit for the table exists that has
finished its bootstrap or holds a restriction (§7.4.3) excluding the table,
whose scope variables are a subset of `{ variable, ...fixedScopes }`, whose
values equal the entry's values on those variables, and whose persisted echo
restricts none of the entry's other variables. It is pending when such a
unit exists but none of them is complete, and missing when none exists. A
pending value whose unit is `revoked` is listed as revoked too.

DECISION (2026-11-27): a restricted unit proves coverage of the tables
outside its restriction. Its rows of those tables are complete through its
kept cursor, as a post-bootstrap unit's are through `P`, and it already owns
them (§3.3). Before this, every query over a kept table of the unit read
pending until the restricted bootstrap finished: after a bump that added one
table to a facility unit, a native app's workspace gate over the kept
`facilities` table waited 6.3 s for a round that downloaded nothing, and
could not open offline.
A window claim still registers exactly the units of its base (§4.8); the
subset rule only decides which registered units prove an entry. A client MUST NOT compose
rows from one read with coverage or revision from another. A result at revision
`r` cannot be published as current after a matching change at revision `> r`,
except an answer that deferred batches overtook during an import (§7.8);
promise completion order, IPC order, frame scheduling, and render timing never
override revision order.

**Snapshot read request.** A host read over the shared read-only sidecar
resolves one request in a single SQLite read transaction and returns its
`localRevision`, the rows of every requested read-only statement, the
requested window coverage, the requested unit catch-up states, and
the requested commit deliveries. Every statement passes the read-only
guard, and any statement's failure rolls the whole read back and releases
the connection. The guard accepts leading and trailing whitespace, comments
and empty statements around a single read-only statement. A host that needs
several statements uses this one request and MUST NOT compose them from
separate reads.

**Unit catch-up state.** A catch-up read reports, for one unit id, the
state persisted in the same snapshot, never the mutable owner cache. It
serializes with a `state` discriminant:

- `state: "unknown"`: the client does not currently hold the unit.
  This covers an id that was never registered and one that was forgotten
  or removed. It carries the id and no fabricated cursor.
- `state: "known"`: the persisted `status` (`active`, `revoked`, or
  `failed`; a reset stays `active` and catches up from cursor `-1`),
  whether the unit is live, its cursor while it catches up (the replica
  cursor while it is live), whether a resume token is held, and two derived
  booleans.

For a known state:

- `bootstrapComplete` is true only for an `active` unit that is live or
  post-bootstrap. A failed, revoked, or reset unit is never complete.
- `knownPendingPages` is true only for an `active` bootstrapping unit
  (cursor `-1` or a resume token). A reset unit stays `active` with cursor
  `-1` (reason `sync.cursor_expired`), so it reads `knownPendingPages: true`
  while it bootstraps. A failed or revoked unit reads false.

These fields name local bootstrap progress. A completed bootstrap never
proves that the unit reached the server head: a live section cut by
`limitCommits` leaves later commits for the next round. Nothing in the read asserts server freshness. The existing
atomicity rule still holds: rows, coverage, and revision come from one
read, so a host that needs those together reads them together.

**Commit delivery.** A delivery read reports, for one client commit id,
`pending` while the id still has an outbox entry, otherwise the full
retained `CommitOutcome` (status `applied`, `cached`, `conflict`, or
`rejected`, with every operation result, rejection code, conflict, and
resolution preserved), otherwise an explicit `unknown`. `unknown` covers
both an id the client never held and one whose outcome retention pruned.
The read never reduces a multi-error outcome to one code, and the existing
outcome-retention policy bounds what a later read can still resolve. `commitDelivery(clientCommitId)` is the
application's single-commit read: it is this delivery read, and the owning
core attaches its retained-row images (§7.2.1) to a `known` outcome. A
native host routes `commitDelivery` to the owning core; a read-only sidecar
`snapshotRead` reports the persisted outcome fields without retained rows. Persisted outcome readers validate SQL field types, integral
indexes and safe-integer versions and timestamps, conflict-column arrays,
and rejection details against their existing bounds. Applied and cached outcomes
contain only applied results; conflict outcomes contain at least one conflict;
rejected outcomes contain an error and no conflicts. A security purge clears
results and omits retained operations while preserving the outcome status; that
redacted journal entry remains readable. Stored operations, including
those nested in results, require row values for upserts and omit them for
deletes. Effective catch-up scopes are absent or maps of string arrays.
A persisted unit (§4.1) holds its scope map as JSON text of an object with
string values, its status as the text `active`, `revoked` or `failed`, its
cursor as an integer or NULL, its reason code and resume token as text or
NULL, its seeded tables as JSON text of a string array, and its echo as NULL
or JSON text of an array of records, each with a string `table`, a `status`
of `active` or `revoked` and `scopes` as a map of string arrays.
Malformed journal or unit
metadata fails with `sync.local_corrupt`; recognized SQLite storage errors
retain their storage classification.

**Snapshot read failure.** The revision read is fallible. A missing
revision marker is the legacy zero; `+1`, `01`, a negative value,
whitespace, or an overflow is `sync.local_corrupt`. A recognized SQLite
storage failure preserves its `client.storage_*` classification, code,
retryability, and any secondary `rollbackFailure`. The stricter authority
snapshot keeps its own missing-marker contract.

**Read failure.** A read request MAY name its owning query as
`owner: {id, tables}`: an application-owned, stable, PHI-free id and the
generated table names the query depends on. Reactive integrations pass the
observation's query id and dependency tables. A snapshot read that fails with
SQLite primary result code `SQLITE_CORRUPT` (11) or `SQLITE_NOTADB` (26)
raises non-retryable `client.storage_corrupt`; primary code `SQLITE_IOERR`
(10) raises non-retryable `client.storage_io`. Both carry fixed message text.
Primary code `SQLITE_FULL` (13) raises non-retryable `client.storage_full`.
The browser binding on the `opfs-sahpool` VFS adds one rule. That VFS
returns plain `SQLITE_IOERR` for every exception a
`FileSystemSyncAccessHandle` `write`, `flush`, or `truncate` throws, so
the binding records the name of a `DOMException` thrown during the failing
statement and the failure details carry it as `vfsErrorName`. The exception
message is not recorded. `QuotaExceededError` raises `client.storage_full`
and `sqliteCode` keeps the VFS's `SQLITE_IOERR` code; any other name keeps
`client.storage_io`. The binding clears the recorded name before each
statement, so an exception from an earlier statement never names a later
failure. Bun, Node, Rust, and native clients do not use OPFS; their disk
exhaustion arrives as `SQLITE_FULL`.
Reads and writes, including segment/image imports and transaction commits,
retain the first storage failure. Its error details carry `sqliteCode` and
`sqliteMessage`; a failed rollback adds secondary `rollbackFailure` details
(`sqliteCode`, `message`) and never replaces that failure. The transaction
owner reconciles its state before another import or transaction. Nested
scopes whose transaction SQLite automatically ended cannot commit, even when
an inner caller catches the storage error. Failed-round progress names the
local storage code. Storage failures never become segment fetch refusals.
The core classifies by the numeric result code the SQLite driver exposes,
never by message text, and records the extended result code in the owner's
diagnostics entry (§7.6). Every other read failure keeps its existing host
error code. The boot-time schema-marker read follows the same classification:
a recognized storage failure, including BUSY/LOCKED contention, keeps its
code and retryability, and only an invalid marker or an unclassified
unreadable read is `sync.local_corrupt`. A reactive observation whose latest read failed publishes phase
`error` with that error and keeps the rows and revision of its last successful
read. It publishes `ready` again only after a read succeeds, so `ready` with
zero rows always means an answerable empty result.

**Write failure.** Primary result codes `SQLITE_BUSY` (5) and `SQLITE_LOCKED`
(6), including every extended code, raise retryable `client.storage_busy`:
retry the operation after resolving lock contention. `SQLITE_LOCKED` can
involve another statement on the same connection or a shared-cache connection.
The storage codes above stay non-retryable.

The native authoring APIs that return a `Result` (`mutate` and `patch` in the
Rust core, and the command route that fronts them) MUST return a structured
failure: a stable `code`, a `message`, optional `details`, and `retryable`.
Both cores guarantee that a classified SQLite storage failure preserves its
`code`, `retryable`, `sqliteCode`/`sqliteMessage`, and any secondary
`rollbackFailure` in `details`. A native failure with a known code identity
keeps that code; a failure with no code identity uses the stable default
`client.failed`. The native APIs use a static `message` that carries no table,
row, column, or other dynamic value. A `patch` that changes the primary key,
writes a differing scope column, or nulls a non-nullable column fails with
`sync.invalid_request` and details `{ table, column }` (`{ table }` for the
primary key) in both cores. Other failures preserve a legacy cause string with
dynamic values in `details.legacyCause`. Hosts of the native API MUST read
the structured fields and MUST NOT parse a `"<code>: "` prefix from a rendered
string.

Each authoring call classifies its own failure. A storage failure retained by
an earlier operation MUST NOT classify a later call: an unrelated validation
failure reports its own code, and a later storage failure reports its own
`code` and `details`. A failed authoring call leaves no outbox entry, no
visible row from the failed commit, and no local revision publication; once
the fault clears, a retry enqueues the commit once.

**Failed transfer.** A reactive observation whose latest successful read has
incomplete coverage waits on sync attempts (§7.7 progress). When the latest
attempt ends `failed`, the observation publishes phase `error` with a
`ClientSyncError` whose `code` is the attempt's `errorCode`, whose
`attempt` is the attempt number, whose `retryable` is true exactly when the
failed attempt carries `retryDelayMs`, and whose `retryDelayMs` is that value
(absent otherwise). `retryable: false` means the client scheduled no automatic
attempt; the next attempt starts only when the host or application calls
`sync`. The observation keeps the rows and revision of its last
successful read, so an incomplete result with rows moves from `partial` to
`error`. A later read that is still incomplete keeps that error. When progress
reports any other attempt, the observation returns to `loading` (no rows) or
`partial` (rows) and reads again. A read with complete coverage publishes
`ready` regardless of attempt state, and an observation that is already
`ready` ignores attempt failures. An observation that starts after a failed
attempt reports the failure on its first incomplete read, because progress
delivers its latest snapshot on subscription.

DECISION (2026-11-18): the revision of an empty first answer with pending
coverage notifies observers only when the query sets `publishFirstAnswer`
(default `false`). Every consumer of every query otherwise re-rendered for it,
and only a host that tells an answered empty read from an unread one needs it.
The observation moves to that revision either way, with phase `loading`, so a
snapshot read after any other publication reports it. This is host-side
reactive-store behavior with no Rust counterpart.

**Change batch.** After an observer transaction commits, the core emits exactly
one batch carrying its revision and the domains changed by that transaction:

- table changes associate every optional `prefix:value` scope key with its
  table; an omitted scope-key set means honestly table-wide;
- window changes identify the canonical base and the changed unit values;
  a base names no table (§4.8);
- status carries the complete post-commit client status when status changed;
- conflict/rejection flags identify their collection domains;
- `outcomesChanged` identifies durable journal insertion, resolution, or
  retention changes.

When a transaction applies a `COMMIT` frame, its change batch also carries
`appliedCommits`: entries containing the affected tables, `commitSeq`, and
source (`delta` or `pull`). An entry identifies a committed
local transaction, not completion of the enclosing response. A later frame can
fail the round while earlier transactions remain committed (§1.4). A rolled
back transaction publishes no entry. Snapshot segments, cursor advances,
wake-ups, push results, and local writes do not manufacture commit entries.
Hosts forward these entries with the batch and use round progress separately
to identify response failure. The entries carry no row values or credentials.

An empty scope-key set never means global. Scope-changing row updates record
the union of the row's before and after scope keys; deletes record before keys
and inserts record after keys. Bulk formats without row scope facts remain
table-wide. A window completeness change may occur without a table change.
Host bindings forward batches produced by the core; they MUST NOT reconstruct
them from command names, outbox/conflict counts, polling, or another proxy.

**Command sync intent.** A local command that creates network work reports one
of `none`, `interactive`, or `background(delayMs)` to its owning host loop.
Local mutations and window widening are interactive. Retry deadlines are
background. An automatic host consumes interactive intent through an
event-driven, coalescing wake and consumes background intent through one real
deadline; it does not poll a fixed interval. A `background(delayMs)` intent is
an obligation to run a sync round after `delayMs`, independent of the realtime
state. A server that answers a round with a retryable in-band error
(`sync.schema_not_ready`, `sync.internal_error`) leaves the socket
`connected`, so a socket reconnect never satisfies the intent; only a round
does. The failed round's `retryDelayMs` (§7.7) carries the same delay for a host
that reads it after the intent was drained. The cores own no timer: the host
owns the deadline, and a host that drops the intent leaves the client idle until
the next wake-up. Realtime reconnect/catch-up jitter
required by §8.4 remains a background deadline. User-initiated local writes and
window changes are not delayed by that jitter. Manual-sync hosts may expose but
not consume the intent.

**Persistent-open sync intent.** Opening a client on durable state with at
least one active unit or pending outbox commit MUST expose
`syncNeeded = true` and one coalescible interactive intent. This guarantees a
catch-up pull after process restart; realtime covers only changes after its
connection, and an idempotent re-declaration of the same unit/window
does not manufacture command work. Automatic hosts consume the startup intent
through the same owner loop as command effects. Manual-sync hosts preserve it
for observability until the application runs sync.

### 7.6 Privacy-safe client diagnostics

This section specifies a client-local support contract. It adds no SSP2 frame,
server authority, telemetry upload, or permission to inspect application rows.
Every direct, Worker leader/follower, Tauri, and React Native host MUST expose
`diagnosticsSnapshot()` with `version: 2` and an `onDiagnostics`
change signal. React integrations SHOULD expose the same evidence through a
hook. A host wrapper changes only topology facts (`kind`, `role`, connectivity,
realtime); the underlying evidence remains equivalent.

The optional development registry exposes live client references to scripts on
the page. A host MUST explicitly configure the registry and supply a
development environment signal. The absence of a Node `process` global does
not establish development mode.
Production bundles MUST NOT install the registry. Omitting the registry does
not disable the bounded diagnostics contract in this section.

The snapshot is one bounded observation containing:

- capture time; host kind/role/connectivity/realtime; security lifecycle.
  The realtime entry carries the configured policy (`required`, `optional`,
  or `off`), the availability state (`connected`, `connecting`,
  `disconnected`, `lost`, `refused`, `disabled`, or the TypeScript-only
  `unsupported`), the stable reason code for a `lost` or `refused` state,
  and `realtimeRetryDelayMs` when a retry is scheduled;
- generated schema version, migration state, and any required/latest floor;
- decimal local revision, sync-needed state, and pending outbox commit count;
- lease health (`none`, `active`, `expired`, or `stopped`), expiry, and a
  stable error code, never the lease id;
- `units`: the registered units as counts per state (`bootstrapping`,
  `complete`, `reset`, `revoked`, or `failed`) with the stable reason codes
  present, ascending; `activeUnits`: every unit the registration list
  carries (the §1.7 `maxSubscriptionsPerRequest` limit applies to this
  count); and `replicaCursor` (§4.5). A unit id is derived from scope values
  (§4.1), so no unit id enters diagnostics;
- the last sync round as bounded counters or a stable failure code with the
  optional transport evidence below, and the last revisioned change as
  generated table/window names plus changed-domain booleans;
- aggregate SQLite/outbox/outcome/blob-cache byte estimates and storage state
  (`healthy`, `pressure`, or `unreadable`). Failure to open storage remains the
  stable startup error `client.storage_unavailable`; no snapshot can be read
  from a replica which did not open; and
- `queryFailures`: one entry per owner id (§7.5) whose latest owned snapshot
  read failed, carrying the id, the owner's distinct tables in ascending
  order, the stable `code` (`client.storage_corrupt`, `client.storage_io`, `client.storage_full`, or
  `client.query_failed` for any other read failure), the SQLite extended
  result code as `sqliteCode` when the driver exposed one, and `atMs`, the
  time of the first failure since that owner's last successful read. A
  successful owned read removes the owner's entry. A repeated failure with
  the same code, SQLite code, and tables leaves the entry unchanged; any
  other failure replaces it and moves it last. Entries are ordered by
  `atMs` insertion, at most 256 are retained, and the oldest entry is
  dropped first. Hosts which run snapshot reads on a separate read
  connection report each owned failure, and the first success after it, to
  the owning core.

Last-change table and window domains are independently capped at 256
and set `domainsTruncated` when clipped.

Diagnostics MUST NOT contain requested/effective scope values, row ids, row
values, clinical/domain row counts, SQL, database paths or filenames, client
ids, actor ids, lease ids, auth headers/tokens, encryption keys, mutation or
rollback bodies, stack traces, arbitrary server/transport prose, or
application-defined metadata. Error/reason fields are bounded code-like
values of a protocol family: `sync.`, `blob.`, `client.`, `operation.`,
`presence.` (§6.7), `realtime.`, `transport.` or `storage.` (§10.3). Any
other value, a host-defined code a server or host transport answered
included, becomes `client.unknown_failure`: a code-like value can carry
application data such as a patient name. The client checks the family only,
not the suffix: a server or proxy that puts text into a code of a reserved
family, such as `sync.jane_doe`, still reaches the published field. Query owner ids
are returned by design, so applications MUST keep them stable, code-like, and
free of patient/user data.

The core emits diagnostics only after the state it describes is committed.
Native hosts fingerprint snapshots without `capturedAtMs` and emit only when
evidence changes; read-only calls do not create noise. Worker and native
bridges forward core evidence and MUST NOT reconstruct it from command names.
Diagnostics remains a protected operation during security preflight because
table and unit evidence belongs to the quarantined replica.

A failed round's `lastRound` and terminal progress MAY carry `causeKind`
from §1.8, `cause`, and `httpStatus`. The client copies `causeKind` only when the
failure's structured details contain a member of the closed §1.8 vocabulary.
It copies `cause` only for `sync.auth_required` with `causeKind`
`header_source` and a cause code that meets §1.1.
It copies `httpStatus` only for `status`, `body`, or `redirect` and only when
the value is an integer from 100 through 599. Other detail keys, invalid
causes, raw exceptions, and response bodies do not enter either snapshot.
The next attempt clears progress failure evidence; a successful round replaces
the failed `lastRound`. These fields report the transport's classification,
including a custom transport's declared classification; they do not prove
device connectivity or server health.

`lastRound` carries the round's identity in two fields. `epoch` is an opaque
random string the client core generates once when it is constructed; it
carries no client, actor, or device data, is not persisted, and never goes on
the wire. `attempt` is the §7.7 progress attempt that ran the round. Every
progress snapshot of the core carries the same `epoch`. The pair (`epoch`,
`attempt`) is the round's identity: repeated snapshots of one round carry an
equal pair, and no two rounds share a pair. Observers dedupe rounds and
correlate `lastRound` with progress by this pair; `startedAtMs` and
`completedAtMs` are clock readings, and two rounds can share them. Each new
core gets a new `epoch`: a Worker leader's core after a handover, a reopened
client, a native client in a restarted process. Worker and native bridges
forward both fields from the core.

Every progress attempt ends in exactly one `lastRound` carrying that attempt,
including an attempt that fails before its request is sent (security
preflight, local storage, realtime required but unavailable). A round the core
abandons mid-flight (realtime loss or disconnect, security teardown, a schema
upgrade, a local purge) ends its attempt as failed: progress turns `failed`
and `lastRound` records the round. A late reply to an abandoned round changes
neither. A call the core refuses before it starts an attempt (a closed
transport gate, `sync.offline`; a round already in flight) changes neither
progress nor `lastRound`.

DECISION (2026-11-18): rounds are identified by (`epoch`, `attempt`) instead of
by time. An app counted rounds by `completedAtMs`; two rounds that completed in
the same millisecond, or under a frozen clock, counted as one, and a snapshot
taken while attempt 2 ran showed attempt 1's round with nothing tying it to
progress. The attempt alone restarts at 1 with every new core, so the epoch
scopes it. Until this decision the TypeScript core recorded a `sync.offline`
refusal as a failed `lastRound` without an attempt, while the Rust core
recorded nothing; both now record nothing. The Rust core left the attempt of an
abandoned round `running` without a `lastRound`; it now ends it as failed, as
the TypeScript core did.

The core reports host connectivity as `offline` when the transport is disabled
or the last failed round has cause `network` or `connect`. It reports `online`
after a successful round or a failure with a valid HTTP status. It reports
`unknown` for other failures and before the first round. `online` for an HTTP
failure means an endpoint answered, not that the sync server is healthy.
Hosts can replace connectivity with their own platform observation. A retry
delay does not classify the failure.

---

### 7.7 Live sync progress

TS and Rust clients expose a client-local progress snapshot and a listener API.
Progress is ephemeral, bounded to the latest snapshot, and independent of the
revisioned post-commit change stream. Listening immediately delivers the latest
snapshot when one exists. A snapshot equal field by field to the latest one
is no change: the latest snapshot keeps its identity and no listener is
called, on either side of a bridge. Listener failures must not fail a sync
operation.
Bridges forward progress while the operation is running, without waiting for
its command response. Unsubscribing stops observation and does not cancel sync.

Each `sync` round starts a new monotonically increasing `attempt` scoped to the
client core, starting at 1. `syncUntilIdle` starts an attempt for each round.
Every snapshot carries the core's `epoch` (§7.6); a new core restarts
`attempt` at 1 under a new `epoch`, so (`epoch`, `attempt`) identifies one
attempt across a Worker handover or a process restart. `state` is
`running`, `complete`, or `failed`; `phase` is `request`, `download`, or `import`.
A new attempt resets counters and failure state. `unitId`, `table`, and
`segmentId` identify the current payload when present. Payload counters reset
when the current payload changes. They are not an aggregate percentage across
units or rounds. Unknown totals remain absent. A response's `SUB_START` moves
progress to `import`, sets `unitId` to the section's unit (absent for a
section the client skips), and clears `table`, `segmentId`, `bytesTotal`,
`rowsTotal`, `downloadMs` and the import timings; `bytesReceived` and
`rowsProcessed` restart at 0, the work done for the new section so far. Its `SUB_END` clears
`unitId`, `table` and `segmentId` and keeps the counters and totals of the
section's last payload, which `complete` and `failed` report. No snapshot
names the unit, table or segment of a section that already ended.

`unitRowsTotal` and `unitRowsProcessed` count a whole unit's bootstrap
across its payloads, sections and rounds. A section's `UNIT_EXTENT` (§4.4)
sets `unitRowsTotal` to `rowsTotal` and `unitRowsProcessed` to `rowsDone`
in the same snapshot that its `SUB_START` starts, so every snapshot that
names a unit with a stated extent carries both. Each rise of `rowsProcessed`
within the section raises `unitRowsProcessed` by the same amount.
`unitRowsTotal` never falls below `unitRowsProcessed`: when writes during
the bootstrap (§4.7) deliver more rows than the count, it rises with
`unitRowsProcessed`. A `SUB_END` that completes the bootstrap sets
`unitRowsTotal` to `unitRowsProcessed`, so a completed bootstrap ends with
both equal. `SUB_START` clears both; a section without `UNIT_EXTENT` leaves
them absent, and `SUB_END` keeps them like the payload counters. The
starting point comes from the resume token, so the counters continue over a
resumed round without client state. An attempt that fails part-way restarts
its section at the token's `rowsDone`, and a restarted bootstrap (§4.7)
starts again at 0.

`bytesReceived` counts decoded response-body bytes, with optional `bytesTotal`.
HTTP segment transports report intermediate bytes at 64 KiB boundaries (or
larger transport chunks). A custom buffered transport can report only its final
byte count. Both direct and signed-URL downloads follow this contract.
`rowsProcessed` counts imported rows, with optional `rowsTotal`. Import reports
intermediate updates every 1,024 rows and the final count. These are work counters:
rows within the current chunk remain uncommitted until that chunk commits.
Progress MUST NOT advance a cursor. Rows blocks commit in coalesced apply
transactions (§1.4 rule 4); SQLite images commit in growing chunks (§5.3,
§7.8). Earlier committed transactions survive a later interruption.

A `SEGMENT_REF` payload carries `downloadMs` from the snapshot that moves
it to `import` until the payload changes: the whole milliseconds from the
start of its segment request to its last body byte, before the content
address check (§5.1). A download that began ahead of its payload (§5.3
client memory) counts from its own start. An inline segment and a payload an
earlier attempt imported carry none. Comparing `downloadMs` with the import
counters below tells a slow network from a slow import.

A payload's `import` progress carries `importWriteMs` and
`importCommitMs` once its first image chunk or rows block has committed:
the whole milliseconds the payload's chunks or blocks spent before their
COMMIT (row statements, index maintenance, the first-page clear and replay
of local writes) and in committing them and publishing their revisions. A
rows block inside a coalesced apply transaction commits by releasing its
savepoint; the COMMIT of the coalesced transaction belongs to no payload.
Each counter sums its chunks or blocks and resets with the payload. Index
maintenance is part of the row statements, so no separate index time exists.
The browser binding on the `opfs-sahpool` VFS adds `importFile` beside
them: `writeMs` and `writeCalls` are the whole milliseconds spent in, and
the number of, `FileSystemSyncAccessHandle` `read`, `write`, `flush` and
`truncate` calls during the time `importWriteMs` counts; `commitMs` and
`commitCalls` cover the time `importCommitMs` counts. The calls include the
replica's rollback journal and the SAH pool's own slot bookkeeping. The
transaction is synchronous, so no other database's calls fall inside it. A
memory database reports zeros. Bun, Node, Rust and native clients do not use
OPFS and omit `importFile`; the Rust progress surface has no such field.

`complete` is emitted only after the round has applied its section trailers
and reconciled the optimistic read model. It means the round completed, not that
all units have finished bootstrap. `failed` carries a static `errorCode`
and retains the last observed counters; processed rows may have rolled back.
It also carries the bounded `causeKind`, `cause`, and `httpStatus` described above when
the failed round provides them.
When the failed round scheduled a background retry intent, `failed` also
carries `retryDelayMs`, the intent's `delayMs`: 250 ms after the first
consecutive retryable failure, doubling per further failure up to 30,000 ms,
and back to 250 ms after a successful round. The value is a delay because the
host scheduler owns the timer and may start the attempt earlier (a wake-up, an
interactive sync) or later (a suspended process); an absolute time would claim
a deadline the core does not control, and it would cross worker and native
bridges whose clocks the core does not share. A failure without a scheduled
retry omits `retryDelayMs`.
A failed unit makes the progress attempt failed even when the ordinary
sync summary returns that unit failure without throwing. Progress does
not claim cancellation or recovery when a worker or process disappears.


### 7.8 Responsive local reads

Reactive queries request a local snapshot while their window claim is registering.
They MUST retain security/availability checks, revision ordering, and the snapshot's
coverage result. Claim registration is an ownership operation, not proof of data
completeness. Claim success refreshes an incomplete snapshot; failure remains observable
even when a prior snapshot contained rows. Unmounted or replaced observers MUST
ignore late registration results. A rejected claim MUST NOT persist for the
observer's lifetime: the store claims again when a committed row change of one
of the observer's dependency tables arrives, when a sync attempt starts (once
per attempt, so the client's retry schedule of §7.7 paces it), when a leader
serves the tab again, and when the application calls `refresh`. A window-only
change batch does not claim again, because a failed window edit can produce
one. Reads keep reporting the rejection until a claim succeeds.

A snapshot whose coverage reports a revoked unit (§7.5) publishes an error
with code `sync.scope_revoked` naming the revoked base/unit pairs in its
details, and keeps the rows of the snapshot. The observation reads again on
its usual triggers and publishes the answer once a re-arm (§3.3) made the unit
pending again. The store does not claim again for a revoked unit: the core's
re-arm rules decide when the server is asked again. On a `scopes` event
(§8.7) the store applies every claimed window again, once, with the same
units, so the core re-arms their revoked values.

A retained window belongs to its explicit owner. Adding an observer whose units
are already acknowledged MUST NOT wait for an unrelated widening operation.
An in-flight removal or reset MUST NOT be acknowledged as retained ownership.
A failed window edit can have committed a prefix. The ownership coordinator MUST
invalidate its cached acknowledgement and reconcile later claims through the core.

The ownership coordinator reads the base's window state before its first edit of
the base. It MUST keep every unit registered at that read until one of its claims
names the unit; from then on the unit leaves the window when no claim names it.
Disposal releases the claimed units and keeps the rest. A window observer reports
whether its first read of the window state has returned (`loaded`); before it,
its empty unit list says nothing about the window. A window observer reads the
window state for a change batch that names its base only after every observed
query that is reading has answered at the batch's revision or stopped. A batch
that changes a window starts the reads that an import deferred. A completed
unit therefore never reaches a render before the query answers that include
the unit's rows, whether they arrived in the same batch or an earlier one.
Conflict and commit-outcome observers read after the same query reads, so a
resolution never reaches a render before the query answers that show the row
it restored.
A query without coverage ([SYQL.md §13.1](./SYQL.md#131-ordinary-query)), whose completeness the application
takes from a window, depends on this order.

DECISION (2026-11-23): the reactive store orders a batch's window read after
its query reads. It read both at once, and the window read could answer first.
A web app takes the rows of a cross-release relation read from a server answer
until the relation window completes, then from the local query; it rendered
`ready` with zero rows while the query's re-read of the imported rows was in
flight. The query cannot claim coverage, because it reads every retained
release, and a comparison of revisions in the application would be a second
readiness gate. A slow query read now delays the window state of the same batch
by that read. The 0.105.7 order covered only the queries that the window batch
itself named; the app's import wrote the rows in table batches whose reads the
import deferred, and a later batch that only completed the window read the
window first: 160 of 162 relations rendered for about 120 ms (0.105.8).

DECISION (2026-11-17): a claim never evicts a unit the window held before the
coordinator's first edit. After a reload, a web app's query claimed its one
catalogue release before the app's retained claim of all seven held releases
reached the store, and the coordinator applied the query's claim alone: the
window dropped from seven units to one and downloaded six releases again
(430 MB). A unit nobody claims after a restart stays registered; the app drops
it by claiming it once and releasing the claim.

A client core that yields to local reads during a sync round (the TypeScript
client) MUST NOT hold a widening window change until the round ends. The widen
registers its units the way `subscribeMany` does (§4.1), all added values of
one call in one transaction, so a claim that adds a unit whose bootstrap
finished reads complete coverage before the import's next transaction. A widen
that fails registers none of its values. A shrink waits for the round, because
eviction yields between its chunks (§4.8). A later change of the same base
supersedes a shrink that has not started. The Rust client runs window changes on
its serialized owner, which holds the whole round, so a native claim that widens
waits for the round.

DECISION (2026-11-27): the TypeScript worker handle sends the `setWindow` calls
of one page task as one message, and the worker commits their widens in one
transaction; each call keeps its savepoint, its revision and its change batch,
published after the COMMIT, and a failed COMMIT rejects every call of the
message. On a cold browser sign-in a web app's retained windows and query
coverage issued 11 widens within 6 ms; each committed on its own in the OPFS
worker (rollback journal, about 48 ms per commit, 526 ms before the first
`POST /sync`).

DECISION (2026-11-17): a widen does not wait for the round. A web app's reader
whose claim added an already complete unit stayed `loading` until the round
importing another unit's 36 MB range image ended. In headless Chromium with an
ephemeral profile (OPFS in memory), a query over 2,000 complete rows whose claim
widened the window became `ready` after 7,147 ms and 29 import chunks while the
TypeScript client held the widen behind the round, and after 178 ms and 2 chunks
with the widen applied at once. With OPFS on disk it took 504 ms and 10 chunks
against 64 ms and 2 chunks. A query whose units the window already held was
`ready` after one chunk either way (274 and 299 ms in memory, 45 and 47 ms on
disk).

The reference clients use the same automatic import behavior for rows segments
and SQLite images. Rows blocks commit in coalesced apply transactions of at
most 1,024 rows (§1.4 rule 4) and image chunks in their own transactions; the
TypeScript client yields to local reads after each such COMMIT and never holds a
transaction across an await.

While the latest sync attempt's progress (§7.7) is `running` in phase
`download` or `import`, a reactive observation does not read again for the
import's own row writes. A matching change batch that carries no status
snapshot, changes no conflict, rejection or commit outcome, names no window
value and applies no server COMMIT (no `appliedCommits`) starts no read for
any observation. A batch that changes conflicts, rejections or outcomes is a
local write like one with status: `resolveCommitOutcome` with
`resolved_keep_server` restores the server row in a batch without status, and
a query that deferred it rendered the local row after the outcome observer had
dropped the conflict, until the import ended (0.105.11). A local batch that
matches no observation, such as an outcome-only batch after the restored row
arrived in a batch of its own, ends that observation's deferral like a batch
that names a window value (0.105.12). The client core emits
such batches for bootstrap rows blocks and image chunks, whose rows belong to
units that are still bootstrapping, and for the other table-only writes
(evicting a departed unit's rows, revealing sealed rows under a key that
arrived). An observation whose latest successful read has incomplete coverage
also starts no read for a matching batch that is no local write and
either names no window value or leaves a unit unnamed that the last read
reported pending or missing, so it waits on server COMMITs of the round too.
An observation reads again when progress leaves those phases (phase `request`,
state `complete` or `failed`), on `refresh`, on the other triggers of this
section and §7.5, and on a matching batch it does not defer: one that carries
a status snapshot (a local write carries one); for an incomplete answer, one
whose window changes have named every unit the last read reported pending or
missing; for a complete answer, one that applies a server COMMIT or names a
window value, such as the end of a unit's bootstrap. A read
that deferred batches overtook publishes its answer at its own revision
instead of reading again, and the observation reads once more when progress
leaves the import. This is the only exception to the revision rule of §7.5: an
answer is never published older than a matching batch that its own coverage
does not defer. The client core still yields to every queued read after each
import COMMIT. This is host-side reactive-store behavior with no Rust
counterpart, because the Rust client holds the whole round on its serialized
owner.

DECISION (2026-11-19): an incomplete observation waits for the import that
completes it. On 0.92.0 an observation with incomplete coverage read again
after every import COMMIT. A web app's first load in an OPFS worker (56,020
rows, 54 segments, a Vite dev build) sent 225 reads to the worker during one
pull's import, one `UNION` read 56 times at about 98 ms each, while that
import's own transactions took 331 ms before COMMIT and 18 ms in it. The next
pull waits for the import, so the pull started 1.7 s after the one before and
the app's plan appeared at 4.3 to 4.5 s. Letting an incomplete observation
read at most every 300 ms cut those reads to 9, the gap to 0.2 s and the plan
to 3.7 to 4.2 s; a timer-based limit also delays a read the import does not
compete with, so the observation keys on progress and window changes instead.
With this rule the same load showed the plan at 3.6 to 3.9 s in three runs
(4.4 to 4.9 s on 0.92.0), and the largest import ran under 90 to 143 reads instead of 259 to
283, most of them first answers of observations that mounted during it.
`bench:apply-rows --case planLive` runs the 87-section plan round under four
live `UNION` queries over all its units in Chromium on an Apple M5 Pro: the
queries read 20 times during the round and the round took 153 to 188 ms on
0.92.0; they now read 4 times and the round takes 115 to 131 ms, against 106 to
122 ms without the queries.

DECISION (2026-11-19): every observation waits for the import's own row
writes. A complete answer that reads a half-imported unit shows it block by
block, so the observation keys on batch shape: a batch without status
snapshot, window change and server COMMIT is an import row write or a
table-only maintenance write, and it waits for the import end; a server
COMMIT, a local write and a window change still read at once. A per-unit
trigger for units outside the observation's coverage would need the units a
batch wrote, which batches do not carry, and would read once per finished
unit. `bench:apply-rows --case planComplete` adds four complete live queries
over the same tables to `planLive`: the eight queries read 24 times during the
round and the round took 133 to 136 ms on 0.93.0; they now read 8 times and
the round takes 119 to 124 ms. The rule does not shorten the first load of
the decision above when its bootstrap of about 80 other units lands in
the second pull: that import ran under 146 to 157 reads on 0.93.0 and under
146 with the rule, and the third pull started 1.1 to 1.4 s after the second
in both. Of 119 reads logged in that import, 3 followed an import row write;
91 were first answers of observations that subscribed during the import and
the refresh after their claim settled, and 25 followed window changes.

DECISION (2026-11-19): the TypeScript client coalesces rows blocks. A web app's
plan round on 0.90.0 applied 2,800 rows in 87 sections of about 11-row blocks in
1,055 ms (2,650 rows/s) in its OPFS worker: one transaction per block, per
`SUB_END` and per claimed window value, each about 25 sync-access-handle
writes, 8 reads and 7 size calls at about 120 µs per call whatever its size;
those calls took 65 % of the round. `journal_mode=PERSIST` and 4 KiB pages did
not help. `bench:apply-rows --case plan` reproduces the shape (87 sections over
16 tables, 2,799 rows, one 87-value `setWindow`) in Chromium on an Apple M5 Pro:
with coalesced apply transactions the round commits 7 transactions instead of
352 and applies 19,000 to 22,000 rows/s instead of 1,600 to 2,600, and the
widen commits 1 transaction instead of 87. Each block keeps its savepoint and
its revision, so readers observe the same change batches in the same order;
they observe them after the coalesced COMMIT. The Rust client already coalesced
under rule 4 and is unchanged except that its widen also commits once. Pending optimistic edits MUST be reapplied before the chunk's
revision becomes observable. A secondary unique index MUST NOT cause every import
chunk to rebuild unrelated tables. The Rust reference client restores the chunk's
rows and pending row identities from the authoritative local base, then replays
pending operations in order. Reconciliation MUST reconsider edits on other rows
when a server row frees or occupies their unique value. Coverage remains pending
until `SUB_END` commits; readers never see an open transaction's writes. A local
reset invalidates the remaining chunks of the older response. Image attachment lifetime spans all
chunks, with no write transaction held across a yield.

An interrupted import retains its committed prefix and the unit's previous
checkpoint. A retry at the same position continues after the committed prefix
(§5.6 applied-segment rule); a retry that receives other segments clears that
table's unit scope with its first chunk and reapplies the snapshot; a
checkpointed rows-page retry resumes through the existing token. A failing chunk rolls back its rows, FTS maintenance,
and revision. Metadata and total image row count are validated before any writes.
The existing content address, authentication, scope checks, and server-version
rules remain mandatory.

Chunk size bounds row-processing work, not elapsed SQL time: a large individual
row, a first-page scope clear, constraints, and disk I/O can extend one
transaction. Native hosts that serialize reads with sync commands need a
separate read connection to serve reads concurrently with native sync.

Without an explicit round limit, `syncUntilIdle` permits continued bootstrap
while nonempty pages advance durable resume state. A round without such progress
consumes its 20-round budget. A caller-supplied round limit remains a hard cap.
Exhaustion returns a distinct non-error partial-success result: the aggregate
report of every round that ran is retained, and the result explicitly indicates
budget exhaustion. It MUST NOT report the run as idle and MUST NOT be presented
as a protocol failure. A transport or protocol failure remains a failure. The
round limit MUST be an integer in `1..=4294967295` (`u32::MAX`); a zero,
fractional, negative, or larger value is `sync.invalid_request`.

The aggregate
report accumulates historical
counters and outcome lists, while readiness state (`bootstrapping`,
`deferredCommits`, `schemaFloor`) describes the latest round. An empty
`bootstrapping` list alone does not establish readiness: a pending pull, a
pending reset, a deferred commit, or a schema floor leaves the run unfinished.
This rule lets large paged imports finish without an application-specific round
count while bounding stalled responses.

One drive also has a total deadline across every round, because the round
budget does not bound elapsed time. `syncUntilIdle` takes an optional
`timeoutMs` (default 60,000 ms; `Infinity` disables the bound). The client
checks the deadline against its clock before each round after the first. A
drive whose deadline elapsed after at least one of its rounds completed ends
like an exhausted round budget: it resolves with `budgetExhausted: true` and
the aggregate report, records no failed round, leaves progress at the state of
its last completed round, and schedules no further rounds. Each round is also
bounded by `timeoutMs` on its own. The bound runs from the round's start and
restarts whenever the round applies segment rows or receives response or
segment bytes (the transports that report them are named below), so it measures
time without progress: a round that keeps importing, or whose server keeps writing
`KEEPALIVE` frames (§1.6), is never cut, and a round that waits `timeoutMs` on
its transport with nothing received and no rows applied reaches it. A round that
reaches the bound fails with the client-local, retryable `sync.idle_timeout`
(details `timeoutMs`; `rounds`, the rounds the drive ran before it; and
`elapsedMs`, the round's duration when the bound ended it). The drive
rejects with it, `lastRound` records the failed round, progress turns `failed`
with it, and the client emits its retryable-failure background intent (§7.7).
A transport that never answers therefore ends in `sync.idle_timeout`. The code
never goes on the wire and is never a §1.5 round failure code.

The TypeScript client hands every transport call of a round one abort signal
(the `signal` argument of `SyncTransport`, `SegmentDownloader` and the
`BlobTransport` upload calls); the round bound aborts it and a socket round,
and the aborted round fails with `sync.idle_timeout`. It restarts the bound
after each image statement (at most 1,024 rows) and every 1,024 rows of a rows
segment, on every `0x01` chunk of a socket round's response, and whenever a
segment download reports received bytes (the `onProgress` of a
`SegmentDownloader` request or of its `fetchUrl`). Its
`SyncTransport` delivers a response body whole, so an HTTP round restarts the
bound only on applied rows. A transport that ignores
the signal keeps its round outstanding until it answers. The Rust client
exposes the same bound as `sync_until_idle_with_deadline` (`sync_until_idle`
defaults to 60 s) and scopes it onto the transport with
`Transport::set_idle_bound` as a bound on time without progress of the
round's network calls: over HTTP every socket read and write restarts it, over
the socket every `0x01` chunk received or request chunk flushed does. It
applies a round's segments after the round's network calls end, so the bound
covers those calls and never the import. A call that reaches it fails the round
with `sync.idle_timeout`, and the Rust client's `elapsedMs` runs from the
round's first network call. The transport's own whole-round deadline (§1.8)
stays absolute and keeps its `transport.timeout`. Over the socket the fixed
30 s silence bound of §1.8 is shorter than the default bound, so a socket round
that receives nothing ends with `sync.transport_failed` first. A host that
drives rounds itself sets the bound with `PreparedSyncRound::set_idle_deadline`;
a custom `Transport` that does not implement `set_idle_bound` ignores it, as
with `set_round_deadline`. Every host loop, the Tauri plugin's owner thread
included, drives with the 60 s default.

DECISION (2026-11-27): received segment bytes restart the TypeScript round
bound, as every socket read does in the Rust client. A browser on a link of
about 270 KB/s downloading a 27 to 36 MB catalogue image received 16.4 MB in
60 s and was cut at 60,012 ms with `sync.idle_timeout`, discarding the bytes
and starting the download again on the next round.

DECISION (2026-11-19): a received `KEEPALIVE` restarts the round bound, and the
default stays 60 s with no host setting. A server whose build hangs keeps the
round open while it writes keepalives until the server's 300 s build deadline
(§1.6) ends it with `sync.segment_build_timeout`, and a dead link or a dead
server still ends the round on the silence bounds of §1.8 or
on `timeoutMs`. Diego's native client cut working pulls of 65 s to 120 s at
60,006 ms.

DECISION (2026-11-17): the round bound measures time without progress. Until
0.78.0 the TypeScript client measured it from the round's start, and an app's
host loops drive with the default 60 s. A round that imports several 32 MiB
range images in a private Chromium window (0.27 ms per OPFS call) runs longer
than that while it commits a chunk every few hundred milliseconds; every such
round failed with `sync.idle_timeout`, showed a failed load and waited for the
retry backoff. Removing the bound from a round that applies rows keeps both
properties the bound exists for: a transport that never answers still fails
after `timeoutMs`, and the drive deadline still ends a drive between rounds.
It also matches the Rust client, whose import runs outside its network bound. A
round cut anyway loses only its uncommitted chunk (§5.6).

Every host loop (`installSyncScheduler`, the worker core, the Tauri plugin's
owner thread and the React Native auto-sync loop) queues its next drive at once
after one of its drives resolves with `budgetExhausted`; that drive resumes
from persisted state. The TypeScript host loops answer a retryable drive
rejection that left no background intent pending with one background intent of
their own: 250 ms, doubling per further rejection up to 30,000 ms, and back to
250 ms after a drive resolves. A rejection whose `causeKind` is `network` or
`connect` is excluded (§1.8). A round after which a unit is still catching up
keeps sync-needed raised. A caller-supplied deadline MUST be a positive finite
number or `Infinity`; anything else is `sync.invalid_request`.

Client FTS projections address deletion through an indexed source-identity to
FTS-rowid mapping. TS and Rust maintain that mapping in the same transaction as
source rows and FTS writes. Existing projections acquire the derived mapping
without deleting application data, outbox entries, or changing their public
source-identity projection. Rebuild/reset keeps the mapping and projection aligned.

## 8. Realtime

### 8.1 Channel and handshake

WebSocket at `GET <mount>/realtime?clientId=<id>`. Host authentication
runs at upgrade; the connection keeps the authentication context (§1.1) it
yields for its lifetime. The server resolves the actor's effective scopes
under that context for the client's live units and registers the connection against the matching
scope keys.

**Registrations** come from the client record (§4.5): the stored
registration list minus the units still catching up, each live unit
contributing its active (unit, table) pairs with their effective scopes
(§3.2). A catching-up unit has no registration; it joins realtime delivery
when it joins the live set. The server loads the record at WebSocket
upgrade and resolves the scopes once. A client that has never pulled has no
registrations: it receives `hello` with `requiresSync: true` and no deltas
until a pull registers its units — which, for a socket-syncing client, is its
first sync round on this very connection (§8.7), so connect-then-sync is
the reference boot order. Deltas use the codec of the schema version the
record stores (§9).
A sync round completed **on the connection itself** replaces the
registrations at round end (§8.7), the reference client path. A pull over
`POST /sync` whose list traveled or whose units joined or left the live set
re-registers the client's connections on the hub that served the pull, with
the round-end rule's semantics (§8.7). A deployment whose sockets live on a
different node than the pull applies the change at that connection's next
round or connect.
This is what lets a **window change** (§4.8) take effect promptly: the
socket round whose list dropped a shrunk unit stops its deltas on that same
round, and a widened unit begins receiving deltas on the round it joins,
with no reconnect or socket cycle.

Control messages are JSON text frames. Binary WebSocket messages carry
a one-byte **channel tag** followed by their payload (§8.7): tag `0x00`
is a standalone, complete SSP2 **response** message (§1.6) — a delta —
one envelope grammar for HTTP and socket (§0 decision); tag `0x01` is a
chunk of an in-flight sync round's byte stream. A client MUST tolerate
and ignore unknown JSON control
events (forward compat mirror of the frame-skip rule). "Unknown" is
scoped to the **event name**: a JSON object whose `event` value is not
defined by this section is tolerated, never a parse error. A *known*
event whose `data` is missing or of the wrong shape is malformed — a
parse error, not a tolerated variant. All numeric fields in control
messages (`protocolVersion`, `cursor`, `latestCursor`, `timestamp`, the
ack `cursor`, …) are **integers within the ±(2^53−1) `i64` contract**
(Conventions); a fractional or non-finite number in a known event is
malformed. Direction is carried by the
discriminator key: server→client events carry `event`; client→server
control messages carry `type` (§8.2).

Server → client on connect:

```json
{"event":"hello","data":{"protocolVersion":1,"sessionId":"…",
 "actorId":"…","clientId":"…","cursor":<recordCursor>,
 "latestCursor":<serverLatest>,"requiresSync":<bool>,"timestamp":<ms>}}
```

`cursor` is the client record cursor (§4.5) and `latestCursor` the
partition's `maxCommitSeq`. `requiresSync: true` ⇒ the client MUST run a
sync round (a socket round per §8.7, or `POST /sync`) before trusting the
socket for continuity.

### 8.2 Delta delivery and acks

- After a commit, the server pushes to each registered connection whose
  registrations match any change of the commit a binary delta
  (`0x00`-tagged, §8.7): an SSP2 response of `RESP_HEADER`, `LIVE_START`
  (`active`), one `COMMIT` holding every change of the commit that matches
  a registration of the connection, once each, in change order, and
  `LIVE_END` with `throughSeq` = the commit's `commitSeq` and an empty
  `echoDigest`. A commit touching three tables of one unit is one frame.
- Deltas MUST be cursor-contiguous per connection: a delta starting past
  the client's last delivered cursor is forbidden — the server sends a
  wake-up (§8.3) instead when it cannot bridge the gap. The other
  direction is harmless: a delta whose `LIVE_END.throughSeq` is ≤ the
  replica cursor is a duplicate and is skipped (re-applying it changes
  nothing under the §4.5 version guard); it advances nothing and is
  **not** a drop, so it MUST NOT set the sync-needed signal. A per-connection
  replay buffer is an OPTIONAL optimization; the reference server keeps
  **none**: a session that is behind at connect
  (`cursor < latestCursor`) or that dropped a delta (flow control,
  oversize) suppresses further deltas and answers each subsequent
  matching commit with a coalescible `catchup-required` wake-up, until
  an ack reaches the highest `commitSeq` the connection has observed —
  then deltas resume.
- Post-commit notifications can arrive out of commit order. The server MUST
  track the highest observed notification sequence and send a catch-up wake
  when the next notification is non-adjacent. Notifications outside the
  registered scopes still advance this sequence. A catch-up acknowledgment
  MUST advance the notification sequence to at least its cursor.
- Acknowledgment persistence MUST update only the existing client record's
  cursor and timestamp, monotonically and atomically. It raises the record
  cursor to the acked value, capped at the lowest cursor among the record's
  catching-up units (§4.5). It MUST preserve the registration list,
  catching-up ids, actor, and wire version written by a concurrent sync
  round. A full sync round remains authoritative for the record cursor; a
  round that registers new units can lower it.
- The client acknowledges applied deltas:
  `{"type":"ack","cursor":<highest contiguously applied commitSeq>}`.
  The ack is the sole client→server control message and is recognized
  by its `"type":"ack"` field (client→server messages carry `type`,
  not `event` — §8.1). The server ignores acks with negative cursors.
  An ack beyond the session's observed sequence must be within the
  partition's committed log for the session's epoch before it advances
  session state or the client record.
  The server uses acks to trim its per-connection replay buffer (if it
  keeps one) and to update the client cursor record (§4.5) without an
  HTTP pull. The storage update MUST atomically advance the cursor and
  activity timestamp with their respective maxima, preserve registration
  fields (actor, wire version, registration list), and require the session's
  actor and current partition log epoch. It MUST NOT create a missing client
  record. A delayed ack from before an epoch rotation cannot update a newly
  registered client. HTTP registration retains its existing cursor rules.
- **Client-side application.** A delta applies exactly like a live
  section (§4.5), including the rule that skips changes matching no live
  unit, and sets the replica cursor to `throughSeq`. A catching-up unit
  receives no delta, because the server registers only live units. A
  delta that arrives while the replica cursor is `-1` (no live unit) is
  not applied. A received delta the client does not apply (no live unit,
  a pull in flight over the same database, a decode or apply failure) is a
  **drop**. The client MUST treat every drop as a wake-up (§8.3: run a pull
  soon). A server without a replay buffer never resends, and later deltas
  would otherwise apply over the gap silently. A delta's `RESP_HEADER` means
  what a pull response's header means (§1.6): with `requiredSchemaVersion`
  present the client records the floor, applies nothing and stops syncing,
  and the delta is not a drop.
- **Ack points.** After applying a delta, the client acks its
  `throughSeq`. After a pull round — a socket round (§8.7) or an HTTP pull
  — while the connection is live, the client acks the replica cursor when
  it is at least `0`: the contiguity-safe value, and the ack that lifts the
  reference server's delta suppression after a catch-up pull. A replica
  cursor of `-1` sends no ack.
- Flow control: the server bounds in-flight unacked deltas and per-window
  message counts (host-configured); when exceeded, or when a delta would
  exceed the host's max message size, it drops to a wake-up. The reference
  server counts the deltas it sent to a connection above the connection's
  highest ack, and their bytes. When another delta would take the count past
  `maxUnackedDeltas` (default 256) or, with at least one delta outstanding,
  the bytes past `maxUnackedDeltaBytes` (default 4 MiB), it sends
  `catchup-required` instead and suppresses deltas as for a dropped delta.
  The client's ack after its catch-up round lifts the suppression.

### 8.3 Wake-ups

The single JSON data-plane event:

```json
{"event":"sync","data":{"cursor":<serverLatest>,"requiresPull":true,
 "reason":"delta-too-large"|"catchup-required"|"reset-required",
 "timestamp":<ms>}}
```

| Reason | Meaning | Client action |
|---|---|---|
| `delta-too-large` | The delta exceeded message limits | Sync round (pull) |
| `catchup-required` | Gap not bridgeable from the replay buffer (reconnect, drops, flow control), or a host refresh that removed or narrowed a registration (§8.7) | Sync round (pull) |
| `reset-required` | Server-declared discontinuity (schema rollover, horizon, forced resync) | Sync round (pull); expect `reset`/`requiredSchemaVersion` there |

Wake-ups are idempotent and coalescible; the client MUST treat any
wake-up as "run a pull soon", never as data.

The three reason strings are a **closed set**: a `sync` event whose
`reason` is not one of them is malformed (a parse error under §8.1's
known-event rule), not an unknown-event case. Forward compatibility for
the realtime channel means new *event* names (tolerated per §8.1),
never new reason strings on an existing event. The `scopes` notice
(§8.7) is such an event.

`requiresPull` MUST be the literal `true`; a `sync` event carrying
anything else is malformed (a parse error). The field is redundancy,
not signal — wake-ups always require a pull — and redundant fields are
pinned, never interpreted.

### 8.4 Reconnect and catch-up

- Reference-client connection ownership is idempotent and single-flight. A
  repeated or concurrent connect while connecting/connected MUST NOT open a
  second socket. Disconnect/close invalidates an in-flight result before it
  can become the owned socket, releases exactly the current socket, and permits
  one later deliberate reconnect. A TypeScript connect invalidated before
  activation fails with the sanitized client-local code
  `client.realtime_cancelled`.
- Client reconnect uses exponential backoff (suggested: initial 1 s, ×2,
  cap 30 s) **with jitter**; after `hello.requiresSync` or any wake-up,
  the client MUST apply jitter (suggested uniform 0–2 s, host-tunable)
  before the recovery pull. Jittered coalescing is normative-SHOULD
  because reconnect storms are a first-class design input (measured:
  13 ms server fanout, ~2 s client-side wake-contention tail at
  250+ clients).
- Multiple wake-ups and local triggers MUST coalesce into one pull.
- An asynchronous host helper that drives rounds until idle MUST NOT fail
  because another such drive is in flight. The later call waits for the
  in-flight drive, then runs one follow-up drive; every call that arrives
  during the same drive shares that single follow-up. The follow-up is
  required, not defensive: the caller may have written to the outbox after the
  in-flight drive captured it. This applies to the aggregate drive-to-idle
  helper only. A single-round `sync()` keeps rejecting a concurrent `sync()`.
- A mailbox-driven client host MUST keep serving local mutations and reads
  while a sync response or segment download is pending. The mutable owner
  captures the request, an I/O executor performs uploads, the round exchange
  and downloads, and the owner applies the completed response with the normal
  version, cursor, schema and content-address checks. Only commits captured in
  that request can be acknowledged by that round. Later local commits remain
  in the outbox for the next round. Apply replays them over the server base.
  Teardown, security preflight, purge and released unit contexts
  invalidate their in-flight result. A local purge or rebootstrap that rolls
  back MUST preserve the captured round so its response can still apply.
  Socket deltas buffered during a round
  follow its response. Hosts MUST use completion notifications and existing
  sync intents, without introducing a polling loop. Synchronous core APIs
  drive the same lifecycle on their calling thread.
- **Scheduling is host policy.** Timers — reconnect backoff, wake
  jitter, when the coalesced pull actually runs — live in the app
  shell, not the protocol core. The core exposes one coalesced
  **sync-needed signal**: set by `hello.requiresSync`, by every
  wake-up, and by every client-side delta drop (§8.2); cleared when a
  pull round *begins*, so a wake-up landing mid-round survives the
  round and triggers another pull. Aggregate drive-to-idle helpers
  (e.g. a conformance driver's `syncUntilIdle`) are part of the
  driver/host contract, not the protocol.
- **Empty replicas and coalescing in the TypeScript host loops.**
  `installSyncScheduler`, the browser worker's `autoSync` loop and the
  realtime supervisor run host drives, which the client surface does not
  offer an app. A host drive ends without a round, and clears sync-needed, when the replica has
  no unit record, no outbox commit, no retained row awaiting its server
  version, no pending eviction, and no unit list the server may still hold
  (no log epoch yet, or a stored registration digest equal to the empty
  list's). Every other drive runs its rounds as before: an app's
  `syncUntilIdle()`, a single `sync()` and the conformance driver always send
  a request, and the native bridge runs every drive as an app drive. Such a round has no
  duty left: §8.1 `requiresSync` protects continuity of registered units and
  there are none; a lease (§7.3) protects offline work and there is none; the
  log-epoch adoption or acquisition (§2.1) runs as the first round of the
  drive that carries the first unit or commit. A replica that releases its last unit
  still runs the round that sends the empty list. In both host loops a
  drive queued by an intent starts 50 ms later, and every intent in between
  joins it. Background deadlines are unaffected. A host drive holds a
  round for the same 50 ms: the round that follows a round which applied
  rows, commits or resets, and left no unit bootstrapping, no deferred commit
  and sync-needed clear. That round only confirms idle, so claims and writes
  made in reaction to the applied data ride in it. A round that continues a
  bootstrap, or that a claim arriving during the previous round made owed,
  starts at once. DECISION (2026-11-19): the window is fixed at 50 ms. A view
  registers its queries over one React commit and its effects, a few to a few
  dozen milliseconds apart; 50 ms gathers them and stays under the 100 ms a
  person notices. It is the value the only app that set the former
  `coalesceMs` option ran in production. `activateSecurity` queues a drive only when the replica holds
  an outbox commit, a retained row awaiting its server version, a pending
  eviction or an active unit.
- **The TypeScript realtime supervisor** (`installRealtimeSupervisor`, used
  by the browser, Tauri and React Native hosts) owns one attempt at a time.
  An attempt connects, then runs `syncUntilIdle`; only a socket still open
  after that catch-up round publishes phase `connected`, and a socket lost
  during the catch-up retries. A suspension (offline, background without
  `sharedTransport`, protected) disconnects and voids the attempt in flight.
  No successor attempt starts until that attempt and its disconnect have
  settled, and a socket the voided attempt opens late is disconnected first.
  A failed, lost or interrupted attempt counts one retry. The retry count and
  its pending delay survive a suspension, so connectivity flaps resume on the
  same backoff, and loss reports beside a pending retry do not count again; a
  completed catch-up resets both. Initialization reads the client diagnostics
  once and survives host signals that arrive meanwhile. `stop()` returns a
  promise that settles after the attempt, its disconnect and any driven round
  have settled; repeated and reentrant calls share it, and so do calls of the
  installed `close()`.
- **A native host loop holds its own drives in the background.** The Tauri
  plugin runs drives on intent without the webview (`auto_sync`), and a
  mobile OS suspends the app's network within seconds of a move to the
  background. A request that the OS suspends fails on return as a dead
  connection (`transport.failed`, cause `io` or `connect`). The
  supervisor therefore reports its lifecycle signal to a client that offers
  `setHostLifecycle('active' | 'background')`, unless it runs with
  `sharedTransport`. It reports `background` before it releases the socket,
  because the release ends the round the socket carried, and `active`
  before its foreground drive. Reports run one at a time and each sends the
  state current when it runs; `stop()` reports `active`. In `background`
  the plugin starts no drive on intent or background deadline and ends the
  round in flight as `client.round_cancelled`, whose late reply applies
  nothing. The intents and the cancelled round's drive wait for `active`.
  A drive the app requests (`sync`, `syncUntilIdle`) still runs.
- **A refused disconnect does not latch.** When `disconnectRealtime()`
  rejects, the supervisor counts the socket as released and counts one retry
  on the ordinary schedule. The snapshot carries the rejection's Syncular code
  (`unknown` otherwise, never its message) as `disconnectCauseCode` until
  the next phase `connected`. A socket the client kept open reports
  `connected` in the client diagnostics, and the supervisor adopts it after
  the catch-up round, or releases it again while suspended.
- **A held security gate is a wait.** Tabs of a shared Worker replica share
  one core, so another tab can hold its gate with `beginSecurityPreflight()`
  (§5.11) while this tab's supervisor starts or connects. A diagnostics read,
  connect or catch-up round that rejects with
  `client.security_preflight_required` therefore latches nothing and counts
  no retry. The supervisor publishes phase `protected`, makes no attempt and
  drives no round. The client emits diagnostics only while the gate is open,
  and activation emits one (§7.5), so the next diagnostics report ends the
  wait: after a refused read the supervisor reads the snapshot again, and
  after a refused attempt it starts the next attempt without a retry delay. A
  report that arrives while the refused call is in flight means the gate
  opened meanwhile; the supervisor then reads again at once, or counts the
  attempt's ordinary retry.
- **Supervisor failures latch.** A diagnostics read that rejects with a stable
  code marked `retryable` (`client.leader_handover`,
  `client.follower_timeout`) latches nothing: it counts one retry on the
  ordinary schedule, the supervisor starts without the snapshot, and `stop()`
  does not surface it. A routine leader handover therefore never ends realtime
  in a follower tab. A diagnostics read that rejects without a retryable
  stable code (other than the held security gate above), or a host timer
  cancel that throws, latches phase
  `unsupported` with `failureCode` `realtime.diagnostics_unavailable` or
  `realtime.cleanup_failed` (§10.3). The supervisor then makes no further
  attempt and releases any open socket; `online` and foreground reports still
  drive HTTP rounds. `stop()` rejects with the latest latched code, or with
  `realtime.cleanup_failed` when only a subscription or cancel threw during
  stop. The rejection also names every failure of the lifetime in its own
  field (`cleanupFailureCode`, `diagnosticsFailureCode`). A host recovers by
  closing the client and creating a new one. The installed `close()` closes
  the client after a failed stop too; when both fail it rejects with the stop
  code plus `stopFailureCode` and `closeFailureCode`.
- **Catch-up replays the log.** A recovery pull whose replica cursor lies
  at or above `horizonSeq` is answered from the log in live sections of at
  most `limitCommits` changes, one round after another; only a replica
  cursor below the horizon, and a unit cursor below a table horizon of the
  unit's tables, re-bootstrap (§4.6). A backlog in one unit
  therefore delays newer changes of every live unit until it drains (§0).

### 8.5 Heartbeat

Server sends `{"event":"heartbeat","data":{"timestamp":<ms>}}` on a host
interval (suggested 30 s). A client that hears nothing (any frame counts)
for 2× the interval SHOULD reconnect. No client→server ping is specified.

The reference hub sends the event to every connection when the host calls
`RealtimeHub.heartbeat()`; the host owns the interval. The Workers Durable
Object host sends it from the object's alarm while sockets are connected
(`heartbeatIntervalMs`, default 30 000). Both reference clients take the
interval from the config key `realtimeHeartbeatMs` (default 30 000; the native
Rust transport reads it from its transport config). Silence detection arms
when a connection receives its first `heartbeat` event; before that no silence
bound applies, so a server that sends no heartbeats keeps idle sockets open.
Once armed, a connection that receives no inbound frame (text, delta or round
chunk) for twice the interval is lost with `transport.timeout` and `causeKind`
`heartbeat`: the native Rust transport ends it with `Inbound::Disconnected`
(§8.8 unsolicited termination), and the TypeScript client closes the socket,
marks the state `lost` with that code, and fails an in-flight socket round with
the same error. Every new connection starts unarmed.

### 8.6 Presence

Scope-keyed **ephemeral** presence: a connected client publishes a small
host-shaped JSON document tagged to a scope key it holds, and every other
connection registered on that scope key receives join/update/leave events.
Presence is the realtime who's-online-and-doing-what surface:
ephemeral cursors/activity per scope, never the commit log.

Presence rides the realtime channel as JSON control events under the
reserved `presence` event name in **both** directions (§8.1's
tolerate-unknown discipline: a feature-off peer ignores the whole event by
its name, so presence ships with **no wire-version bump** — it is new
*event names*, never new frames or reason strings). The binary frame types
`0x20`–`0x2F` stay reserved for a possible future high-throughput binary
presence encoding; wire version 1 carries presence as text only.

#### 8.6.1 Model — the invariants

- **Ephemeral.** A presence document lives only for the life of the
  publishing connection. It is **never persisted to durable storage**,
  **never written to the commit log**, and **never delivered on a pull or
  delta** (§4/§8.2). It is not part of any cursor, horizon, or segment. A
  server restart loses all presence; a client learns the new truth by
  re-publishing and by the snapshot it receives when it re-registers
  (§8.6.4). A host whose process can be evicted while its connections stay
  open (a hibernating Durable Object) MUST keep each connection's documents
  in state bound to that connection and restore them with it, so the leave
  and snapshot rules hold across the eviction. The restore fans nothing
  out, because peers already saw those documents; a restored key the
  reloaded registrations no longer cover leaves (§8.6.3). Such a host
  refuses a connection whose identity does not fit that state beside a
  full presence budget (§8.6.2) with `sync.limit_exceeded`.
- **Scope-addressed.** Every presence document is tagged to exactly one
  **scope key** — a `prefix:value` string (§3.1), the same addressing unit
  the fanout index uses. A connection may hold presence on several scope
  keys at once (one document per key); publishing to a different key does
  not disturb the others.
- **Lost on disconnect ⇒ leave.** When a publishing connection closes
  (clean or not), the server MUST emit a `leave` for every scope key that
  connection was present on, to the remaining registered peers. A dropped
  socket and an explicit leave (§8.6.2, `doc: null`) are observationally
  identical to peers.
- **Identity is (actor, client).** A presence document is attributed to the
  publishing connection's `(actorId, clientId)` pair — the **peer identity**
  (§8.6.3). Two connections of the same actor (two devices, two tabs behind
  distinct `clientId`s) are two distinct peers, each with its own document;
  the same `clientId` reconnecting **replaces** its own prior document for
  the key (last publish wins per `(scopeKey, actorId, clientId)`). A publish
  removes the document another connection of the same identity holds on the
  key without a `leave`, so a stale connection of a reconnected client
  announces nothing when it closes.

#### 8.6.2 Wire

**Client → server** (publish or leave):

```json
{"event":"presence","data":{"scopeKey":"project:p1","doc":{…}}}
```

```json
{"event":"presence","data":{"scopeKey":"project:p1","doc":null}}
```

`doc` is a host-defined JSON **object** (or `null` to leave). `scopeKey` is
a non-empty string. A `presence` client→server message whose `data` is
missing, whose `scopeKey` is absent/empty/non-string, or whose `doc` is
neither a JSON object nor `null` is **malformed** — a parse error under
§8.1's known-event rule (a *known* event with wrong-shape `data` is never a
tolerated variant). `doc` being any JSON value other than an object or
`null` (a scalar, an array) is likewise malformed: the document shape is
host-defined but its container is pinned to `object` so the identity fields
the server injects (§8.6.3) cannot collide with a top-level scalar.

**Server → client** (fanout — one peer's presence changed on a key the
receiver holds):

```json
{"event":"presence","data":{"scopeKey":"project:p1","kind":"join"|"update"|"leave",
 "actorId":"…","clientId":"…","doc":{…}|null,"timestamp":<ms>}}
```

- `kind` is a **closed set** of three: `join` (the peer's first document on
  this key for the receiver's view), `update` (a subsequent document from an
  already-present peer), `leave` (the peer cleared the key or disconnected).
  A `presence` server→client event whose `kind` is not one of the three is
  malformed (mirrors the §8.3 closed-reason rule).
- `doc` is the peer's document for `join`/`update`, and `null` for `leave`.
  The `doc`-present-iff-not-`leave` tie is pinned: a `leave` MUST carry
  `doc: null`, and a `join`/`update` MUST carry a `doc` object.
- `actorId`/`clientId` identify the peer (§8.6.3). `timestamp` is the
  server clock (epoch ms) when the change was fanned out.

**Snapshot on register (§8.6.4).** When a connection acquires a scope-key
registration and other peers are already present there, the server delivers
the current set as a burst of `join` events (one per already-present peer),
so a newly-registered connection sees who is already there without waiting
for the next change. There is no distinct `snapshot` kind: the snapshot IS
a burst of `join`s (fewer shapes to specify and conformance-test).

**Size cap → fail loud, in-band.** A host caps the presence a connection
holds: the sum over its scope keys of the UTF-8 bytes of the scope key plus
the UTF-8 bytes of the serialized `doc` stays at or under the cap (default
8,192, host-tunable). A publish counts against the cap as if stored, so a
republish on a key replaces that key's charge and a leave frees it; a
document the rate cap holds back (§8.6.4) is checked again when it is
stored. A
connection may hold thousands of scope keys, so the cap bounds presence
memory per connection. An over-cap publish is
**rejected loudly on the same channel** — the server answers the publisher
(only) with:

```json
{"event":"presence","data":{"scopeKey":"…","error":"presence.too_large","timestamp":<ms>}}
```

and does **not** fan it out or change the publisher's stored document for
the key (a rejected publish is a no-op on state, per the fail-loud doctrine:
never a silent drop, never a silent truncation). `presence.*` are
**client-runtime** codes, not §10 wire codes — presence is a realtime
control surface, not a request/response with an `ERROR` frame — so they are
carried in the `error` field of a server→client `presence` event, a known
shape a feature-off peer still ignores by event name. The closed set is
two: `presence.too_large` (over the size cap) and `presence.forbidden`
(publish/subscribe to a key the connection does not hold — §8.6.3).
A client MUST hand the rejection to the application on the same channel
that reports presence changes, carrying the server's code and the
`scopeKey`, and MUST leave its peer map unchanged.

#### 8.6.3 Authorization and identity

Presence rides the **same registration** as delta fanout (§8.1/§8.7): the
connection's registered effective scope keys ARE its presence grant — there
is no separate presence grant, token, or resolver call.

- **Publish authorization.** A client→server publish for `scopeKey` is
  honored only if the connection is currently registered on that scope key
  (the key appears in some registration's effective scopes, §3.2). A publish
  to an unheld key is rejected loudly to the publisher with
  `presence.forbidden` (the §8.6.2 error shape) and fans out nothing — a
  connection can never inject presence into a scope it cannot see.
- **Receive authorization (the privacy floor).** A peer's presence for
  `scopeKey` is delivered to a connection only if that connection is itself
  registered on `scopeKey`. Presence for a key is visible **exactly** to
  the current scope-mates of that key and no one else — never to a
  connection holding a different scope, never partition-wide. This is the
  hard privacy boundary the cross-scope conformance probe pins (§8.6.5).
- **Identity exposed.** The fanout exposes the peer's `(actorId, clientId)`
  and its `doc`. It does NOT expose the peer's connection/session id, its
  other scope keys, or any presence on keys the receiver does not hold. A
  scope-mate already, by construction, may see that actor's rows on that
  scope (§3.2), so revealing the actor on a shared key leaks no authority
  boundary; `clientId` distinguishes that actor's devices/tabs, which
  collaborative presence (two cursors from one user) requires.
- **Registration change re-derives presence.** When a socket round replaces
  a connection's registrations (§8.7) or a reconnect re-registers (§8.1),
  the connection's presence grant follows: keys it no longer holds emit a
  `leave` of its own published documents to the remaining peers **and** stop
  delivering peers' presence to it; keys it newly holds deliver the snapshot
  (§8.6.4). A revoked scope (§3.3) drops presence on that key exactly as a
  disconnect would for that key alone. Presence never survives loss of the
  scope that authorized it.

#### 8.6.4 Server responsibilities

- A hub-level **presence registry**, keyed per `(partition, scopeKey)` →
  the set of currently-present connections and their documents. It is pure
  in-memory ephemeral state alongside the session set; it MUST NOT touch
  `ServerStorage`.
- On publish (authorized, within cap): store/replace the connection's
  document for the key and fan a `join` (first document from this peer
  identity on this key) or `update` (replacement, also of a document another
  connection of the same identity held) to every **other** connection
  registered on the key. A publisher does not receive its own fanout.
- On leave (`doc: null`, or disconnect, or losing the key's registration):
  remove the connection's document for the key and fan a `leave` to the
  remaining registered connections.
- On a connection acquiring a key's registration: deliver the snapshot
  (§8.6.4 join-burst) of the already-present peers to that connection only.
- **Rate cap (MAY-throttle, observable).** A host MAY bound the rate of
  client→server presence publishes per connection (default: a MAY, off in
  the reference server unless configured). When a publish exceeds the cap
  the server MUST use the **latest-wins coalesce** behavior: it keeps the
  connection's most recent in-window document as the pending state and
  drops the intermediate ones, then fans out at most one `update` per window
  carrying that latest document — never an error, never a stale document,
  never silent total loss of the latest state. Observable behavior: peers
  see the newest document at a bounded rate, and no publish is answered with
  `presence.too_large` merely for arriving quickly (the size cap and the
  rate cap are distinct surfaces). This keeps a chatty cursor-stream from
  fanning out unboundedly without dropping the truth.
- **Event seam.** Presence reuses the existing `realtime.*` ops discipline
  with no new op types in the tight catalog: presence join/leave counts are
  surfaced through the existing `realtime.opened`/`realtime.closed` events'
  session accounting where relevant, and a presence publish is not itself an
  ops event (it is ephemeral chatter, deliberately below the ops floor — the
  catalog stays tight, §4-server ops posture).

#### 8.6.5 Conformance

Presence is exercised by driver-interface scenarios (Appendix B, presence
group), both pairings:

- **Two clients, same scope, full lifecycle.** A and B register the same
  scope key over the socket; A publishes → B sees `join`; A republishes → B
  sees `update`; A publishes `doc: null` → B sees `leave`; A publishes
  again then **disconnects** → B sees `leave` (disconnect-implies-leave). A
  late-joining C receives the snapshot join-burst of whoever is present.
- **Cross-scope isolation (privacy probe).** A holds `project:p1`, D holds
  only `project:p2`. A's publish on `p1` never reaches D; D's publish on
  `p2` never reaches A; neither can publish onto the other's key
  (`presence.forbidden`). No leakage to non-scope-mates on any lifecycle
  event.
- **Feature-off silence.** A peer that never publishes and ignores
  `presence` events (the tolerate-unknown path, §8.1) is undisturbed:
  presence traffic among others changes nothing observable for it, and its
  own sync rounds/deltas are unaffected.
- **Survives a sync round on the same socket.** A is present on a key,
  interleaves a §8.7 sync round on the same connection (push + pull), and
  its presence — and the presence it observes — survives the round intact
  (presence state is independent of round state; the round's registration
  replace re-derives the same grant, §8.6.3).
- **A reconnect replaces the stale socket.** Two connections of one
  `(actorId, clientId)` publish in turn on a key; the peer observes a `join`
  then an `update`, and the first connection's close sends no `leave`.
- **The size cap is per connection.** A connection holding two keys
  publishes a document on each that fits the cap alone; the second publish
  is answered with `presence.too_large` and fans out nothing. After a leave
  on the first key, the same document on the second key fans out a `join`.

### 8.7 Sync rounds over the socket

The realtime channel is a **second, full transport binding** of the
sync handler (§1.1): a connected client runs its combined push+pull
rounds (§1.5/§1.6) over the socket instead of `POST /sync`. Semantics
are identical by construction — one handler, two framings; nothing in
§§4–7 distinguishes the bindings. The reference clients sync
**exclusively** over the socket once it is connected (Direction
decision 1: one loop, no polling mode); `POST /sync` remains fully
conformant for any client that chooses it. Segment downloads stay on
HTTP (§5.5) — the CDN bulk path — and that bounds socket traffic
naturally: bootstrap bulk SHOULD ride segments (§5.7), so a round's
response stays small even when the data it describes is not.

**Channel tags.** Every binary WebSocket message on the channel is a
one-byte **channel tag** followed by its payload:

| Tag | Direction | Payload |
|---|---|---|
| `0x00` | server → client | One complete, standalone SSP2 response message — a delta (§8.2) |
| `0x01` | both | One chunk of the in-flight sync round's byte stream (request client→server, response server→client) |

Tags are a closed registry per wire version. A client MUST ignore a
server→client binary message with an unknown tag (forward-compat
mirror of §8.1's unknown-event rule); a server MAY close the
connection on a client→server tag other than `0x01` (a broken client,
surfaced loudly). Text messages are unaffected: JSON control traffic
(§8.1–§8.3, §8.5) interleaves freely at message boundaries in both
directions, mid-round included.

Why a tag rather than bare no-interleave: a delta emitted just before
the server sees a round's first byte can reach the client after it
sent the request — no ordering rule prevents that race, and deltas and
round responses are both SSP2 response messages, indistinguishable by
content. One byte makes attribution stateless. The tag is
transport-binding framing, not part of any SSP2 message — golden
vectors are unaffected.

**Round framing.** A round is:

1. The client sends the complete SSP2 **request** message (§1.5) as
   one or more `0x01` messages. Chunk boundaries are arbitrary and
   carry no meaning; the concatenated payloads form the request byte
   stream. The envelope grammar is self-delimiting (§1.2): the request
   ends when its `END` frame is consumed. Bytes past `END` in the
   stream are a pipelining violation (below).
2. The server answers with the SSP2 **response** byte stream, produced
   per §1.4 (no full-response buffering) and sent as one or more
   `0x01` messages at arbitrary chunk boundaries — the reference
   server sends one message per encoded frame. A streaming client
   applies frames as they arrive (§1.4); reassembly is concatenation,
   nothing more. The stream ends when the response's `END` frame is
   consumed; the final chunk MUST end exactly at the `END` frame's
   last byte.
3. The round is **complete** at the response's `END`. The next `0x01`
   message in either direction belongs to a new round.

**Failures.** A request-level failure that the HTTP binding reports as
JSON with an HTTP status (§1.1 — a decode error of the request
message, or request-level validation per §1.7) is delivered on the
socket as a minimal response stream: `RESP_HEADER`, `ERROR`, `END`.
The client treats it exactly like an in-band `ERROR` (§1.6): the whole
round failed with that error. A client→server byte stream whose 8-byte
envelope header is not a valid SSP2 request header is
connection-fatal: the server MUST close the socket (an unframed stream
has no findable end). A round's `REQ_HEADER.clientId` MUST equal the
connection's `clientId` (§8.1); a mismatch fails the round with
`sync.invalid_client_id` — registration identity would otherwise be
ambiguous.

**A failed round closes the connection.** A round carries no identifier,
so response bytes of a round the client stopped waiting for would be read
as the response of the next one. A client whose round ends without the
response's `END` (a timeout, a malformed or over-long stream, or a lost
connection) MUST close the socket and treat the connection as lost; the
next round runs on a new connection or on `POST /sync` (§8.8). The server
needs no counterpart: it discards the response stream of a closed
connection.

**One round in flight.** A connection carries at most one sync round
at a time: the client MUST NOT begin a new request before the current
response's `END` (no pipelining — coalescing wake-ups into the next
round is already required by §8.4). A server receiving round bytes
while a response stream is in flight MUST NOT process them and MAY
drop the connection; the reference server closes it. HTTP rounds are
not serialized against socket rounds by the server — but a client
driving both bindings concurrently against one database is outside the
reference design (one loop, §8.4).

**Interleaving.** While a response stream is in flight, the server
MUST NOT send `0x00` (delta) messages on that connection. A commit
matching the connection's registrations during that window is queued as a
bounded delta and sent after the response's `END` and registration refresh.
Queued deltas retain notification order. If the queue exceeds its byte bound,
notifications are non-contiguous, or the registration changes before delivery,
the server discards the queue and sends a `catchup-required` wake-up (§8.2).
It MUST NOT send queued data authorized by an earlier registration after a
registration change. A response can already cover a queued delta; duplicate
sections are idempotent (§8.2). A client queues a delta received while its
round is applying and applies it after the round completes.

**Backpressure.** Per-connection server send buffering MUST be
bounded: when the socket cannot drain (implementation signal, e.g.
`bufferedAmount` above a host threshold), the server pauses consuming
the response stream instead of buffering it whole — §1.4's anti-goal
applies to this binding too. Observable behavior: response delivery
slows to the socket's pace; the stream is never truncated, reordered,
or interleaved with other binary traffic. Mechanics (drain events,
thresholds, chunk sizes) are host concerns. Together with the
segments-for-bulk rule above, this bounds both memory and message
sizes without a protocol-level flow-control scheme.

**Registration at round end.** On completion of a socket round whose
request carried a `PULL_HEADER`, the live units of the client record the
round wrote (§4.5) **replace** the connection's registrations, effective
scopes re-resolved, effective immediately for subsequent fanout. This is
the socket-native form of §8.1: the same record the server persists per
(partition, `clientId`) registers on the connection that ran the round,
with no reconnect. A round that fails
(request-level failure or in-band `ERROR`) or carries no `PULL_HEADER`
leaves registrations unchanged — matching §4.5/§8.1 persistence, and
the reference server implements it exactly that way: it reloads the
persisted client record at round end, which only advances on success.
Consequence: **connect-then-sync is the reference boot order**. A
client that connects the socket before its first-ever pull starts with
zero registrations (§8.1) and acquires them from its first socket
round; the "connected but silently unregistered until the next
reconnect" failure mode of an HTTP-pull-only client cannot occur.

**Host-initiated refresh.** A host that changes an actor's grants, whether
they shrink or grow, or a connection's state MAY call the hub's
`refreshScopes(partition, actorId?)`. The hub re-resolves the matching
sessions' registrations immediately instead of waiting for each client to
run a round, and then sends each matching session one `scopes` event. The
re-resolution fails closed: a session
whose resolver call fails or whose client record cannot be read loses
every registration, so it receives no further deltas until it
re-registers. This differs from the round-end rule above, which keeps the
previous registrations when a round fails. When the refresh removes a
registration of a session or narrows its effective scopes (a scope value
the previous registration allowed is no longer allowed), the server MUST
send that session a `catchup-required` wake-up (§8.3), so its client runs
the round whose §3.3 revocation purge drops the rows it lost. Sessions
whose registrations kept or widened their scopes receive no wake-up.

The same wake-up is due when a round-end reload, or the reload after an
HTTP pull (§8.1), removes or narrows a registration of a unit the client
record still lists as live: the round may have answered the unit active
before the grant changed, and the client purges only in a later round. A
unit the client dropped from its own list wakes nothing.

**The `scopes` event.** Re-resolution covers the units a client already
registered; it cannot tell the client that units it does not know became
readable. The `scopes` event that ends every host refresh does:

```json
{"event":"scopes","data":{"timestamp":<ms>}}
```

The event carries no scope values, no units and no cursor. The client
surfaces it to the app as a scopes-changed event (TypeScript
`onScopesChanged`, Rust `drain_scopes_changed`, a `scopes-changed` event
on the native bindings) and changes no sync state: it raises no
sync-needed signal and runs no round. It clears the client's memory of
refused window units, so the next `setWindow` re-arms their values (§3.3).
The app asks its own discovery which
units the actor may read and registers the new ones; their first round
delivers their rows. A session receives the event whether its grant shrank
or grew, because the hub cannot tell which units the actor may newly read; an
app whose discovery finds nothing new registers nothing.

Delivery is best effort per connected session. A session on the hub when
the call runs receives the event once per call; a client that is
disconnected receives nothing and gets no replay on connect, so an app that
discovers units runs its discovery when its realtime connection becomes
`connected` (§8.8). Several hosts of one partition deliver it per §8.9. A
`scopes` event whose `data` is missing or whose `timestamp` is not an
integer is malformed (§8.1). A client that predates the event ignores it as
an unknown event name (§8.1) and keeps its own discovery triggers.

DECISION (2026-11-19): one host call covers shrinking and growing grants.
0.95.0 had a separate `announceScopes(partition, actorIds)` that sent the
`scopes` event without re-resolving; a host had to know which direction a
change went and call one or both. `refreshScopes` now re-resolves and
announces, so a host calls it after any grant change.

DECISION (2026-11-18): the announcement is a new event name instead of a
fourth wake-up reason. The reason set of §8.3 is closed, so a client that
predates a new reason fails to parse the `sync` event, while every client
ignores an unknown event name (§8.1). A wake also means "run a pull", and a
pull cannot deliver units the client has not registered: the app's
discovery has to run first, and the round that registers the new units
follows from it. Diego's schedule saw a new theatre created on another
device only at its next five-minute discovery; the one-minute discovery
poll it replaced took half of production's coordinator time.

### 8.8 Realtime policy and connectivity state

**Transport gate.** Each client holds one transport gate with four states:
`closed`, `pull`, `open` and `{ through: clientCommitId }`. Construction takes
`closed`, `pull` or `open` as `transportGate` (default `open`), and
`setTransportGate(state)` changes it (native Rust:
`set_transport_gate(TransportGate)` with `TransportGate::Through(String)`; the
command `setTransportGate { state }` with `state: { through }`).
The gate is independent of security preflight and is never persisted: each new
client instance starts in its construction state. Security activation,
header-source answers, owner-loop rounds and schema resets MUST NOT change the
gate.

- `open`: rounds push and pull.
- `pull`: rounds run, realtime connects, presence sends and uncached blob
  downloads work. A round's request carries no `PUSH_COMMIT` frame and uploads
  no staged blob, and the round leaves every outbox commit as it was. Automatic
  hosts consume sync intents; a pending outbox raises no push intent while the
  gate is `pull`. An application that holds pending commits it may still
  replace creates the client in `pull`. A `pull` gate also admits fence
  rounds (§6.12).
- `{ through: clientCommitId }`: rounds pull as in `pull` and push the outbox
  commits up to and including `clientCommitId`, in outbox order, with the
  staged blobs those commits reference; no commit after it is sent and no other
  staged blob is uploaded. The state covers exactly the commits that were
  pending at or before `clientCommitId` when it was set. Setting it for a
  `clientCommitId` that is not pending fails with `sync.outcome_not_found`
  (`details.clientCommitId`) and leaves the gate as it was. A pending
  replacement decision (§7.2.2) and the request caps (§6.1) bound the prefix as
  they bound an `open` push. A local write raises no push intent. The
  TypeScript implementation lives in the opt-in outbox control (§7.2.3); a
  client without it refuses the state with
  `client.outbox_control_unconfigured`. Native hosts contain it.
- `closed`: new sync rounds, realtime connects, presence sends and uncached
  blob downloads fail with client-local `sync.offline` before invoking
  transport, and automatic hosts consume no sync or retry intent. Cached blob
  reads remain local.

In every state, authorized local reads, keys, units, mutations and staged blob
uploads stay available, and commits remain durable and ordered.
A blob flush the host requests outside a round uploads what a round in the
current state would upload: nothing under `closed` or `pull`, the staged blobs
of the prefix under `through`, every staged blob under `open`. A
non-retryable refusal of a staged blob (§5.9.7) rejects only the commits the
state lets a round push; a held commit that references the same blob stays
pending with no outcome, and the blob stays staged until a round pushes that
commit.

A round whose network exchange already started MAY finish its captured request,
segment downloads and atomic response application after the gate changes. Its
ordinary acknowledgement, version, revocation and security-context checks still
apply. A change MUST NOT cancel that reply or start a follow-up round; it
applies from the next round. On `closed`, the host releases the socket when
that round settles and sends no queued realtime controls. Security preflight
still invalidates an in-flight authorization context.

**Through fallback.** A `through` gate falls back to `pull` by itself, and the
change is observable as a gate change:

- when `clientCommitId` is acknowledged;
- when a commit of the prefix leaves the outbox other than by its
  acknowledgement: a rejection, a replacement (§7.2.3), a local purge, a
  scope-revocation drop or an incompatible-commit drop. The fallback commits
  with the transaction that removes the commit, and a transaction that rolls
  back leaves the gate as it was. A replacement has a new identity and never
  inherits the state;
- when a request that carried a commit of the prefix gets no response: the
  attempt is recorded and the commit stays pending (§7.1).

Acknowledgements of the earlier commits of the prefix keep the state. A round
already in flight finishes the request it captured; the next round is a
`pull` round, and the application sets a new `through` for what it has
verified. Commits queued after `clientCommitId` stay held in every case.

Moving to `open` emits one interactive wake, and its round asks the header
source (§1.1); the existing automatic scheduler drains queued work and performs
its own pull. Moving from `closed` to `pull` emits one interactive wake for the
pull, and setting `through` emits one for its push. Realtime reconnect uses
the host's existing lifecycle policy. Setting the current state again is
idempotent.


A client configures how a sync round treats the realtime binding with one
`realtimePolicy` value:

| Policy | Sync-round behavior |
|---|---|
| `optional` | A connected socket carries the round (§8.7). A round entered while the socket is not connected uses `POST /sync`. The default. |
| `required` | A connected socket carries the round. A round entered while the socket is not connected fails with `sync.realtime_unavailable` and MUST NOT use `POST /sync`. |
| `off` | Sync rounds always use `POST /sync`, and an explicit connect fails with `sync.invalid_request`. |

`optional` preserves the behavior of every deployment that treats the
socket as an enhancement. A host that treats realtime as the designated sync
path selects `required`, and a socket that is down then becomes a visible
state. `required` with no realtime connector configured is a configuration
error the TypeScript client refuses at construction with
`sync.invalid_request`; the Rust core cannot observe a connector before its
transport attempts a connect, so it reports the attempt's failure as
`refused` instead.

**Availability states.** Both reference clients track the realtime binding
through the same state names.

| State | Meaning |
|---|---|
| `connected` | The socket is open and owned; rounds ride it. |
| `connecting` | A connect attempt is in flight. |
| `disconnected` | Configured without a policy restriction, and no connection attempt is in flight or has ended deliberately. |
| `lost` | A connection existed and ended without a deliberate disconnect. |
| `refused` | A connect attempt failed. |
| `disabled` | The policy is `off`. |
| `unsupported` | TypeScript hosts only: no realtime connector is configured. The Rust core leaves the state at `disconnected` for a transport it never connects. |

`lost` and `refused` carry a stable reason code: the transport or
client-local code that reported the failure (`transport.failed`,
`sync.websocket_connection_limit`, …), with `client.realtime_lost` when the
close path supplies no code. Both states also expose the next retry delay as
`realtimeRetryDelayMs` when the client has scheduled one. A successful
connect returns the state to `connected` and clears the reason and delay.

**Required-policy round refusal.** Under `required`, a sync round entered
while the state is not `connected` fails before any sync request reaches a
transport. The failure is a distinct typed state, never one of the §10 wire
codes: TypeScript raises `RealtimeUnavailableError` and Rust returns
`SyncOutcome::RealtimeUnavailable`, and both surface the availability state,
an optional reason code, and the retry delay. The client schedules one
`background(delayMs)` retry intent (§7.4.4) with that delay and does not
schedule another for the same refusal.

**Loss detection.** A realtime round whose transport call fails marks the
state `lost` with the transport's code as the reason, and the client stops
treating that socket as usable for rounds. A later round under `required`
fails with `sync.realtime_unavailable`; under `optional` or `off` it uses
`POST /sync`. A host that observes the socket close reports it by
disconnecting, which returns the state to `disconnected`; the TypeScript
connector's close callback performs the same transition as `lost` before a
deliberate disconnect clears it.

**Unsolicited termination.** A socket that ends without a deliberate
disconnect (a peer close while idle, a read or write error, a failed send
including a delta acknowledgement whose result the client ignores) MUST reach
the host, because an idle replica has no round to fail. The native Rust
transport buffers `Inbound::Disconnected(TransportError)` in the inbound queue
and notifies the host mailbox before it wakes any in-flight round or send
waiter, so the host drains the termination before it can reconnect. A
deliberate shutdown enqueues nothing. The host reports the event with
`SyncClient::realtime_lost(transport, error)`: a `connected` state moves to
`lost` with the transport's code as the reason, the transport is released, and
one `background(delayMs)` intent (§7.5) asks the host to reconnect and run a
catch-up round. The call is a no-op in any other state, so a second report of
the same loss schedules nothing.

**Inbound bound.** The native transport holds at most 16 MiB of undrained
inbound text and delta payload. A frame that takes the buffer past the bound
stays buffered; the reader then closes the socket and buffers
`Inbound::Disconnected` with `transport.failed`, `causeKind`
`inbound_overflow`, and `limit`. The host reports that loss like any other, so
a host that drains late reconnects and pulls what the closed socket would have
delivered. The C ABI host queues one `realtime-wake` event while undrained
inbound traffic exists and applies it on the next command; `drainRealtime` is
the command that does nothing else.

**Establishment bounds.** The native transport establishes the socket under one
absolute ten-second deadline that spans DNS resolution, TCP connect, TLS and
the upgrade response; bytes arriving slowly do not renew it. A failure is
`transport.timeout` or `transport.failed` with `causeKind`, and a 3xx upgrade
response is `transport.redirect`. The handshake never follows a redirect, so a
transport configured with `redirects: "follow"` fails `realtime_connect` with
`transport.redirect` instead of ignoring the policy. The deadline adds no retry
and no HTTP fallback.

### 8.9 Several hosts of one partition

A partition's rounds and sockets MAY be served by several hosts (processes,
Worker isolates, Durable Objects) over one storage, under these rules.

**Rounds.** Push serialization (§6.3) is a storage property. A storage that
locks partitions in the database (PostgreSQL takes a row lock on the
partition, §6.3) lets any host apply pushes, and a pull-only round takes no
lock at all, so every stateless host MAY run HTTP rounds, segment downloads
(§5.5), blob routes and scope resolution. A storage without such a lock (D1, a
SQLite connection per process) MUST route every round that carries
`PUSH_COMMIT`, and every command, through the one serialization point of its
partition; on Workers that is the partition's Durable Object FIFO. A host's
scope resolver reads under §6.8 read transactions, so a pull on any host
never waits on a push.

**Commit delivery.** Every host that holds sockets of a partition MUST receive
every commit of the partition, from whichever host applied it, and every
registration change a round makes (§8.1). A host delivers a received commit
exactly like a local one (§8.2): matching sessions get a delta, a non-adjacent
commit gets a `catchup-required` wake. A bridge that sends a wake in place of
the commit (`PostgresFanout` over LISTEN/NOTIFY) is conformant; its sessions
then pull. A bridge whose listener reconnects wakes every local session with
`catchup-required`, because the database dropped the notifications of the gap.
A bridge MUST repair a failed delivery without waiting for a later commit. A
bridge that keeps the hosts it delivers to retries until the host answers or
no longer holds sockets, and the retry wakes with `catchup-required` every
session that has not observed the lost commit. A bridge that cannot keep a
retry record retries a bounded number of times and then reports the loss to
the host's events.

**Host refresh.** A host-initiated registration refresh (`refreshScopes`,
§8.7) after a grant changes MUST reach every host that holds sockets of the
partition, through the same bridge and with the same retry, so a session on
another host stops receiving deltas for scopes its actor lost and receives its
`scopes` event. A retried refresh reaches the sessions connected when the
retry lands.

**Presence.** Presence (§8.6) is per host: a peer's `join`, `update` and
`leave` reach only sessions on the same host. A host that spreads one
partition's sockets chooses its spread so that peers sharing a presence key
connect to the same host.

**The Workers form.** On Workers the storage fixes the topology. On D1 the
partition's Durable Object (named by the partition) runs every `/sync` and
`/operations` request on its FIFO and holds every socket of the partition;
the Worker forwards those requests to it. On PostgreSQL the Worker runs every
round, command, segment and blob request itself, and no round enters a
Durable Object. A host refuses a wiring of the other topology with
`workers.topology_mismatch`, a host configuration error that never reaches
the wire. The rest of this section describes the PostgreSQL form.

On PostgreSQL, sockets live in shard objects, one per value of a
key the host chooses at upgrade, named `JSON.stringify([partition, shard])`.
The partition's object (named by the partition) holds no socket: it keeps
the names of the shards that registered with it in its durable storage and
relays every message to each of them. A message carries one commit (or one
client's changed registrations) as a u32 header length, the commit as UTF-8
JSON with each change payload replaced by its byte length, and the payloads in
change order. A shard registers with a fresh random token after it accepts a
socket and before its hub reads the partition's latest sequence, so a commit
relayed after that read reaches the session and one relayed before it lies at
or below the session's starting sequence. A shard that holds no socket answers
a relay with 404, and the partition's object then removes it unless its stored
token changed meanwhile (the shard registered again). A shard's own socket
rounds send their commits through the partition's object too (the hub's
`fanout`), so every shard, the applying one included, receives each
commit once. Each commit costs the applying host one request to the partition's
object and that object one request per registered shard.

`refreshScopes(partition, actorId?)` on the Worker's notifier sends a refresh
message the same way; every object runs `RealtimeHub.refreshScopes` on its
sessions. The call fails when the partition's object did not take it.

A relay to a shard that fails (a thrown request, any status but 2xx and 404)
leaves a record in the partition object's storage of what the shard owes: the
highest commit sequence it missed, a refresh, or changed registrations.
Later failures merge into the record. The object's alarm retries each record every
second and sends the shard one message carrying it. The shard then runs a
host refresh (§8.7) of every session for an owed refresh, wakes every session
with `catchup-required` for owed registrations (the client's round reloads
them), and wakes every session whose last observed sequence lies below the
owed one. A delivered record that no failure changed meanwhile is deleted; a
shard that answers 404 is removed with its record.

The request from the applying host to the partition's object never fails the
push, whose commit is durable. When it throws or answers anything but 204 or
404, the notifier retries it in the host's `waitUntil` after 250 ms, 1 s and
4 s. After the third failed retry it emits `realtime.relay_failed` (partition,
the commit's sequence, 4 attempts) to the events it was given; a session that
missed the commit then sees the next one non-adjacent.

DECISION (2026-11-17): on PostgreSQL the Worker applies pushes under the
database lock instead of forwarding rounds that carry pushes to the
partition's object. Diego's production object served 1,172 requests in three
hours on one thread; private segment downloads waited 3.3 s on average (27 s
at most) and `/sync` rounds 1.0 s (13 s at most). The object's FIFO adds
nothing on PostgreSQL: `preparePushApply` takes the partition row lock whether
the round runs in the object or in a Worker, so a forwarded push would pay a
second hop and still queue in the database. A round that carries both pushes
and pulls therefore needs no routing decision either.

DECISION (2026-11-19): one topology per storage on Workers. The PostgreSQL
form that forwarded every round into the partition's object is removed. It
put every round of a partition on one object's thread (the bottleneck the
2026-11-17 decision measured) and bought no ordering, because the database
lock serializes pushes in either place. D1 keeps the object's FIFO because it
has no database lock.

DECISION (2026-11-17): the partition's object relays the commit itself to the
shards instead of a wake. A wake makes every socket of the partition run a
round per commit; the commit lets each shard's hub deliver deltas to the
matching sessions only, with no database read. The relay lives in the
partition's object because shards come and go with their sockets and the
registry must survive eviction: Durable Object storage keeps it, and the
object's single thread orders a registration before or after each relay.

---

## 9. Versioning and evolution

- **Wire version** (`u16` in the envelope): incremented for any change to
  frame layouts, record fields, primitive encodings, or frame grammar.
  Readers reject unknown versions (§1.2). There are no minor versions:
  vectors pin exact bytes.
- **Frame types are append-only**: new capabilities are new frame types;
  existing frame payload layouts are frozen per wire version. Unknown
  frame types are skipped by length — so a reader pinned at the current
  wire version survives a
  server that emits optional new frames, and features can ship without a
  version bump when ignoring them is safe. If ignoring a frame is *not*
  safe, that is by definition a wire-version bump.
- **Segment format version** (`u16` in SSG2) evolves independently under
  the same rules; the `mediaType` byte in descriptors names formats, so
  new media types are additive.
- **Schema versioning** (application-level):
  `schemaVersion` flows client→server in `REQ_HEADER`; the server answers
  with `requiredSchemaVersion` (hard floor — client must upgrade) and/or
  `latestSchemaVersion` (informational) in `RESP_HEADER` (§1.6). Segments
  and row codecs are minted per schema version; a server MAY serve older
  schema versions it still has codecs for, and signals the floor when it
  no longer can.
  The reference host MAY pass `schemaWindow`, compiled schemas ordered from the
  current version to the oldest served version. Its first entry MUST be the
  current compiled schema. Versions MUST decrease strictly. Existing tables,
  columns, codecs, primary keys, references and scope patterns MUST remain
  identical in the current schema, with two exceptions for server-owned columns
  (§6.7): the current schema MAY mark an existing column server-owned, and it
  MAY append a scope pattern over an appended server-owned column. Appended
  columns MUST be nullable. A column relaxed to nullable is a changed column, so
  the window cannot hold a version that declares it required (Relaxing a
  required column, §2.4). The host
  MUST shorten the window when a semantic or authorization change invalidates
  older clients, even when the row codec is unchanged. Invalid windows fail
  before storage or serving starts.

  Storage, write fences, authorization and validators always use the current
  schema. Pull rows, incremental changes, conflict rows, rows segments and SQLite
  images use the requesting version's codec and version stamp. The client
  record stores the schema version of the client's latest completed round
  (§4.5), and realtime projects each delta through that version's codec. A
  unit covers the tables of the requesting schema version (§4.1); tables
  absent from the client schema receive no changes. Old pushes decode with the client codec; new nullable
  columns are null on insert and absent on update. Current validators inspect
  the resulting canonical row. A floor response names the window's oldest
  served version as required and the current version as latest.

- **Breaking change definition**: anything that changes the bytes of an
  existing golden vector, removes an error code, or changes normative
  MUST behavior. Non-breaking: new frame types, new error codes, new
  segment media types, new JSON control events. `PUSH_RESULT_DETAILS`
  (§6.3.1) and `UNIT_EXTENT` (§4.4) are frames of this kind inside wire
  version 4: a peer that predates one skips it, and a server that predates
  one never emits it. `KEEPALIVE` (§1.6) is another; a server writes it only
  after the header frames, where every wire version 4 decoder skips an
  unknown frame. `RESTRICT` (§4.3) is the request-side frame of this
  kind: a server that predates it skips it and answers the restricted unit
  with a whole bootstrap, which the client applies (§5.6). `ADOPT_EPOCH`
  (§2.1) is another: a server that predates it answers epoch acquisition.
  `FENCE_COMMIT` and `COMMIT_FENCED` (§6.12) are frames of this kind only
  because a fence request carries no other frame: a server that predates them
  skips the fence and refuses the request for lacking `PUSH_COMMIT` and
  `PULL_HEADER`, so it can never answer a fence with a reply the client reads
  as success.
- Every wire-visible change lands **in the same commit** as its updated
  golden vectors (CI-enforced in this tree).

Wire version 4 replaces per-table subscriptions with units (§4.1), per-subscription
cursors with the replica cursor and one live section (§4.5), and adds
registration by digest (§4.1) and the per-outbox watermark (`outboxId`,
`clientSeq`, §6.3.2). A reference server reads only version 4; reference
clients write version 4. Earlier versions are rejected as unknown (§1.2):
serving two subscription models side by side was rejected (§0).

The reference codec publishes its ordered compatibility window as
`SUPPORTED_PROTOCOL_WIRE_VERSIONS`. A reference server MUST decode every
version in that window and encode the response with the request's version.
The current window has N = 1 version, `[4]`. Adding a version extends the
window and its golden vectors before a later release can advance the minimum.

**Migration from wire version 3.** These rules exist only to recognize a
version 3 peer or state written before the upgrade:

- A version 3 request fails decoding (§1.2) and receives the HTTP-level
  `sync.invalid_request` (§1.1); a version 3 client stops syncing until it
  updates.
- A client that opens a replica written under version 3 keeps its outbox,
  outcome journal, acknowledged intent, rows, row versions, `clientId`,
  `logEpoch` and pending evictions, creates its `outboxId` (§7.1), and
  deletes its version 3 subscription registrations, cursors, effective-scope
  echoes, resume tokens and window registry entries in the same
  transaction. Its replica cursor is `-1`. The app registers its units, and
  each unit bootstraps once; its first-page clears (§5.6) replace the rows
  of its scope. Units left from an earlier version 4 life of the replica
  (opened by a version 4 build, then by a version 3 build) restart in the
  same transaction: each becomes `active` without a reason code and catches
  up from cursor `-1` with no resume token, first-page record or echo, and
  the replica cursor, echo digest and stored registration digest are
  cleared.
- A client record written under version 3 holds no registration list. The
  server answers a pull that refers to a list for it `unregistered` (§4.1)
  and registers no realtime delivery for it until a version 4 round writes
  the record.
- A delete logged before version 4 carries no row version, so no `COMMIT`
  frame (§4.5) can carry it. The storage migration to version 4 sets each
  partition's `horizonSeq` (§4.6) to its last commit at the upgrade, so a
  cursor into that history receives the §4.6 reset and the next pruning pass
  deletes it.
- An idempotency result stored under version 3 carries no outbox sequence.
  When a request with `outboxId = o` carries `PUSH_COMMIT` frames and client
  `c` holds such results, the server, inside the serialization of §6.3.2 and
  before its step 1: (a) assigns `o` and the matching `clientSeq` to each
  such result of `c` whose `clientCommitId` names a commit of the request;
  (b) when the request's last commit matched no such result in (a), deletes
  every remaining such result of `c`. The outbox commits that hold a stored
  result always form a prefix of the outbox, because every request carried
  a prefix and a commit leaves the outbox only after its result. When the
  last commit of a request holds no pre-upgrade result, every outbox commit
  that holds one is in the request and was matched in (a); an unmatched
  result belongs to a commit that left the outbox for good. A request that a
  push budget (§7.1) cut before the end of that prefix matches its last
  commit and defers (b) to a later request. The pre-upgrade results of a
  client that sends no further commit stay.

---

## 10. Error catalog

### 10.1 Shape

Every protocol error — HTTP JSON body (§1.1) or `ERROR` frame (§1.6) —
carries:

| Field | Semantics |
|---|---|
| `code` | Stable machine identifier from the table below |
| `category` | Coarse class, for generic client handling |
| `retryable` | May the *same* request succeed later without modification? |
| `recommendedAction` | The client-runtime action verb (below) |
| `message` | Human-readable; MAY be overridden per instance; never parsed |
| `details` | Optional JSON object, code-specific |

`category`, `retryable`, `recommendedAction` for a given `code` are fixed
by this table — clients MAY hardcode them.

Recommended actions: `refreshAuth`, `checkPermissions`, `fixRequest`,
`resetClientId`, `regenerateClient`, `upgradeClient`, `resolveConflict`,
`rebootstrap`, `forceResync`, `retryLater`, `splitBatch`,
`inspectServer`.

### 10.2 Codes (wire version 4)

| Code | Category | Retryable | Action | Produced when |
|---|---|---|---|---|
| `operation.unknown` | not-found | no | regenerateClient | A registered query or command ID is absent or has the wrong kind ([REMOTE.md](./REMOTE.md)) |
| `operation.forbidden` | forbidden | no | checkPermissions | Registered query scope coverage or an operation authorizer denies access ([REMOTE.md](./REMOTE.md)) |
| `operation.invalid_request` | invalid-request | no | fixRequest | A remote operation message, generated query coverage, or command mutation plan is invalid ([REMOTE.md](./REMOTE.md)) |
| `operation.result_too_large` | invalid-request | no | fixRequest | A registered query returns more than its configured `maxRows` ([REMOTE.md](./REMOTE.md)) |
| `operation.storage_unsupported` | internal | no | inspectServer | Configured storage lacks authoritative query support ([REMOTE.md](./REMOTE.md)) |
| `operation.query_failed` | internal | no | inspectServer | Registered authoritative SQL execution or result decoding fails ([REMOTE.md](./REMOTE.md)) |
| `operation.execution_failed` | internal | no | inspectServer | Registered operation code or infrastructure fails unexpectedly ([REMOTE.md](./REMOTE.md)) |
| `sync.auth_required` | auth-required | yes | refreshAuth | Host authentication absent/failed (HTTP 401; WS close) |
| `sync.auth_lease_required` | auth-required | yes | refreshAuth | The host opted the request into lease authorization (a live-resolver outage) but no valid lease exists for `(partition, clientId)` — expired, actor-mismatched, or never issued (§7.3.3) — *new in SSP2*; request-level |
| `sync.auth_lease_revoked` | auth-required | yes | refreshAuth | A lease-authorized round was attempted on a lease the host revoked by `leaseId` (§7.3.4) — *new in SSP2*; request-level. Distinct from `sync.scope_revoked` (§3.3): the grant was pulled, but no local data is purged |
| `sync.forbidden` | forbidden | no | checkPermissions | Write-path scope denial (§3.4); every segment download refusal before the grant is established, an unknown segment included (§5.5) |
| `sync.invalid_request` | invalid-request | no | fixRequest | Malformed envelope/frame, bad content type, missing required fields |
| `sync.invalid_client_id` | invalid-request | no | resetClientId | `clientId` bound to a different actor or uses the reserved server-command namespace (§1.5) |
| `sync.invalid_subscription` | invalid-request | no | fixRequest | A unit with an empty scope map, a requested `'*'`, a variable no table declares, or no covered table; a scope map listed twice; a registration digest that differs from a traveling list (`details.reason = "registration_digest"`); a `PROGRESS` id that names no registered unit or appears twice (§4.1); an undeclared resolved scope key (§3.2) |
| `sync.empty_commit` | invalid-request | no | fixRequest | `PUSH_COMMIT` with zero operations |
| `sync.unknown_table` | schema-mismatch | no | regenerateClient | A push operation (commit-level, §1.7) names a table the server doesn't handle |
| `sync.row_missing` | not-found | no | forceResync | Upsert with `baseVersion ≠ 0` targeting an absent row, or a partial payload targeting an absent row without a tombstone (§6.2) |
| `sync.row_deleted` | not-found | no | fixRequest | An unversioned upsert targeting a row deleted inside the tombstone horizon (§6.2) — the delete wins; the client drops the operation on rebuild — *new in wire version 3*; a push operation-result `error` record only |
| `sync.version_conflict` | conflict | no | resolveConflict | `baseVersion` mismatch (§6.2) — appears as a conflict result, not a request error |
| `sync.constraint_violation` | invalid-request | no | fixRequest | Server-side data constraint (unique/FK/not-null) rejected the write; also a §6.7 write-validator that threw a non-host-code error (an unexpected throw, not a deliberate host rejection) or returned an invalid server-owned value |
| `sync.validator_error` | internal | no | inspectServer | A §6.8 whole-commit validator threw an unexpected exception. A push operation-result `error` record with the static message `whole-commit validator failed`, `reason = validator_threw`, and the bounded thrown message in `references.message` (§6.3.1); the original exception reaches the host's `onError` |
| `sync.reference_violation` | invalid-request | no | fixRequest | A declared reference (§6.11) failed: an absent parent, a `RESTRICT` delete with live children, or the cascade cap — *new in SSP2*; a push operation-result `error` record with `reason`/`references` in its §6.3.1 details |
| `sync.missing_scopes` | internal | no | inspectServer | Handler emitted a change without stored scopes (§3.1) |
| `sync.crdt_merge_failed` | internal | no | inspectServer | A `crdt` column (§2.4 tag 8) was pushed but no merger is registered for its `crdtType`, or the merger threw (§5.10.2) — *new in SSP2*; a push operation-result `error` record only |
| `sync.idempotency_cache_miss` | internal | yes | retryLater | Cached push result unreadable on replay (§6.3) |
| `sync.commit_fenced` | invalid-request | no | resetClientId | A push of a commit id the client fenced earlier (§6.12): the server will never apply it — *new in 0.102.0*; a push operation-result `error` record with `references` `client_id` and `client_commit_id` in its §6.3.1 details, never persisted |
| `sync.commit_expired` | invalid-request | no | resetClientId | A commit whose `clientSeq` lies below its outbox's watermark and that has no retained result (§6.3.2): a delayed copy of an abandoned request or a copied replica — *new in wire version 4*; a push operation-result `error` record only, never persisted |
| `sync.internal_error` | internal | yes | retryLater | An exception outside this catalog (host code, storage, network) ended the request or socket round (HTTP 500 or an in-band `ERROR` before the first response byte). The message never carries the exception text; the host receives the original through its error hook |
| `sync.storage_stale_read` | internal | no | inspectServer | Storage maximum precedes a push accepted in the same request; disable query caching for sync storage |
| `sync.schema_not_ready` | internal | yes | retryLater | The server refuses a request while a declared backfill checkpoint for the running schema version is not activated, or the stored schema version is newer than the running build (§2.4) — *new in SSP2*; request-level. Structure in `details` names the projection; the message never interpolates it |
| `sync.authority_unavailable` | internal | no | inspectServer | A local authority is attaching or attached (§12.3) and serves no sync or segment request; `details.state` is `attaching` or `attached` |
| `sync.too_many_operations` | invalid-request | no | splitBatch | Push exceeds the operation cap (§6.1) |
| `sync.limit_exceeded` | invalid-request | no | fixRequest | A request exceeds a configured server limit: decoded request bytes or `UNIT` frames per request (§1.7); request-level, HTTP 413. A registered-query watch session past its watch cap receives it as a `watch_error` ([REMOTE.md](./REMOTE.md)). `details.limit` names the limit and `details.max` its value — *new in SSP2* |
| `sync.not_found` | not-found | no | forceResync | Unknown sync resource (an unknown segment answers `sync.forbidden`, §5.5) |
| `sync.segment_build_timeout` | internal | yes | retryLater | A pull response was still building at the 300 s build deadline (§1.6); written in-band as `ERROR` after the header frames and `KEEPALIVE` frames, or as HTTP 503 before them — *new in SSP2* |
| `sync.segment_store_unavailable` | internal | yes | retryLater | A segment store call rejected during a pull or a segment download (§5.4, §5.5); HTTP 503 with `Retry-After: 5`, or an in-band `ERROR` after a pull's header frames (§1.6). `details.operation` names the call: `put`, `find`, `get` or `open` — *new in SSP2* |
| `sync.segment_expired` | not-found | yes | retryLater | Segment TTL elapsed (§5.1); re-pull mints fresh descriptors — *new in SSP2* |
| `sync.cursor_expired` | reset-required | no | rebootstrap | Replica cursor or unit cursor behind the pruning horizon, or a unit cursor behind the table horizon of a re-keyed table (§4.6) — *new in SSP2*; delivered as `LIVE_START` or `SUB_START` reason code |
| `sync.scope_revoked` | scope-revoked | no | checkPermissions | Unit revoked (§3.3) — delivered as `SUB_START` reason code; a revoked (unit, table) pair travels as a revoked fenced record (§4.4) |
| `sync.rate_limited` | rate-limited | yes | retryLater | Request or connection rate cap |
| `sync.schema_mismatch` | schema-mismatch | no | regenerateClient | Generated client artifacts incompatible with the server (e.g., segment column-table mismatch, §5.2) |
| `sync.client_schema_unsupported` | schema-mismatch | no | upgradeClient | `schemaVersion` below the server floor (accompanies `requiredSchemaVersion`) |
| `sync.websocket_connection_limit` | rate-limited | yes | retryLater | Realtime connection cap (global or per client) |
| `blob.not_found` | not-found | no | fixRequest | Blob download for an unknown blob (§5.9.5), or a push referencing an absent blob (§5.9.6, §6.6) — *new in SSP2* |
| `blob.forbidden` | forbidden | no | checkPermissions | Blob download where no referencing row is authorized for the actor (§5.9.5) — *new in SSP2* |
| `blob.hash_mismatch` | invalid-request | no | fixRequest | Uploaded bytes' content address ≠ the `{blobId}` path (§5.9.3) — *new in SSP2* |
| `blob.too_large` | invalid-request | no | fixRequest | Uploaded blob exceeds the host size cap (§5.9.3) — *new in SSP2* |

The `blob.*` codes form a closed set of four: two on the download path
(`not_found`, `forbidden`), two on the upload path (`hash_mismatch`,
`too_large`). `blob.not_found` doubles as the push-time
reference-existence rejection (§6.6). No `blob.*` code is delivered as a
`SUB_START` reason or a pull `ERROR` frame — blobs never ride the pull
stream; they surface only on the dedicated `/blobs/{blobId}` routes and,
for `blob.not_found`, as a push operation-result `error` record.

**Host adapter errors.** By default, an adapter that catches an exception
outside this catalog MUST answer `sync.internal_error` (HTTP 500, or an in-band
`ERROR` before the first response byte on a socket round). It MUST hand the
original exception to the host's observation hook exactly once, and a throwing
hook MUST NOT change the response. A `SyncError` is answered unchanged and
bypasses both hooks. The host MAY also install a synchronous mapping hook:
after the observation hook runs, the mapping hook may translate the exception
to a catalog `SyncError` (including structured `details`, for example a
`retryAfterMs` value) that the adapter answers instead. The mapping hook
returns a catalog `SyncError`, or nothing for the default `sync.internal_error`.
A throw, a non-`SyncError` return, a code that is not an own catalog entry, or
`details` that is not a JSON document MUST be contained as
`sync.internal_error`. The mapping hook applies to adapter exceptions on the
sync, operations, segments, blobs, admin, and realtime routes. It does not
change the remote-operation `operation.*` failure envelope, which the operation
handler produces itself. On realtime it maps a failure before the first
response chunk; a failure after the first chunk keeps the existing loud-close
behavior. A mapped `retryAfterMs` is delivery metadata only; it does not by
itself change the client's retry schedule.

### 10.3 Reserved and out-of-scope codes

Outside the wire catalog: all client-local codes
(`sync.offline`, `sync.transport_failed`, `sync.outcome_not_found`
[§7.2.1 — an explicit resolution named no retained journal entry],
`sync.outbox_incompatible`
[§7.4.4 — a pending commit cannot re-encode under the new schema after a
bump], `sync.attach_rejected` [§12.3 — the remote server did not apply an
attach commit, answered with a schema floor, an `ERROR` frame or a log reset,
or a reference cycle exceeds one commit, or attach found an unfinished
abandon rollback (`reason = undo_pending`); non-retryable, with the structured
`reason` in details], `client.encrypt_failed` [§5.11 — an encrypted column failed to
encode at the push seam: the key id resolved to no usable value or the
selected key is unknown; category `crypto`, non-retryable, raised at the
encode seam as a durable per-commit rejection, never on the wire], `client.encryption_key_missing` [§5.11 — an
write names a row sealed under a `keyId` the keyring does not hold;
category `crypto`, non-retryable, raised by `mutate`/`patch` with details
`{ table, keyId }`, never on the wire], `client.decrypt_failed` [§5.11 — an
encrypted column failed to decrypt on apply: unknown envelope version, GCM
authentication failure (wrong key), a malformed envelope, or a post-decrypt
value-parse failure; category `crypto`, non-retryable, raised at the apply
seam, never on the wire], `sync.local_corrupt` [protected client-local state or a
durable local-recovery receipt is malformed or unreadable; non-retryable and
sanitized before application code], `client.invalid_host_response` [a Worker or native
command bridge returned a malformed value for a strictly decoded public
result; non-retryable and sanitized before application code],
`realtime.diagnostics_unavailable`,
`realtime.cleanup_failed` [§8.4: the TypeScript realtime supervisor latched an
unreadable diagnostics snapshot, or a host timer or subscription cancel that
threw; client-local, non-retryable, raised by
`stop()` and published as the snapshot's `failureCode`],
`realtime.supervisor_already_installed` [§8.4: a second supervisor was
installed on one client], `client.realtime_cancelled` [§8.4 — disconnect or close invalidated an
in-flight TypeScript realtime connector before its socket could become active;
client-local, non-wire, and sanitized], `client.realtime_lost` [§8.8 — a
connected socket ended without a deliberate disconnect and the close path
carried no transport code; the diagnostics reason for state `lost`],
`sync.realtime_unavailable` [§8.8 — a round under the `required` realtime
policy was refused because the socket is not connected; client-local,
retryable, and never on the wire],
`sync.idle_timeout` [§7.8 — one round of an idle drive reached the drive's
round bound; client-local, retryable, and never on the wire],
`client.worker_failed` [a browser worker failed outside wire semantics],
`client.push_request_too_large` [§7.1: the first queued commit alone
exceeds the configured operation or encoded byte budget, or the fixed
request frames exceed the byte budget; non-retryable, client-local, with
structured kind/limit/size/commit details],
`sync.replacement_refused` [§7.2.2: a pending replacement could not be
written on a proven base; a client-local terminal drop with `details.reason`
`base_moved`, `schema_floor`, `missing_coverage`, `revoked`, or
`outcome_unavailable`; non-retryable], `client.replacement_pending`
[§7.2.2: an outcome with a pending decision accepts no other resolution;
non-retryable], `client.commit_replaced` [§7.2.1/§7.2.3: the journal result
of each operation of a commit `replacePendingCommit` replaced; non-retryable,
never on the wire], `client.commit_settled` [§7.2.3: the fence found the
commit's stored result, so it can no longer be replaced; details
`{ clientCommitId, status }`; non-retryable],
`client.outbox_control_unconfigured` [§7.2.3, §8.8: the TypeScript
client was created without `outboxControl`, so `replacePendingCommit` and
`setTransportGate({ through })` are unavailable; non-retryable],
`client.previous_version_unconfigured` [§7.4.6: a TypeScript client or
worker got a `previousVersionContext` without the
`@syncular/client/previous-version` implementation; non-retryable],
`client.storage_corrupt` [§7.5 — a local snapshot read hit SQLite
`SQLITE_CORRUPT` or `SQLITE_NOTADB`; non-retryable], `client.storage_io`
[§7.5 — a local snapshot read hit SQLite `SQLITE_IOERR`; non-retryable],
`client.storage_full` [§7.5 — local SQLite storage hit `SQLITE_FULL`, or an OPFS sync access handle threw `QuotaExceededError`; non-retryable],
`client.storage_busy` [§7.5 — a local write hit SQLite `SQLITE_BUSY` or
`SQLITE_LOCKED`, including extended codes; retryable],
`client.web_locks_unavailable` [§7.1 — a browser Worker handle without an injected leader lock found no Web Locks; non-retryable],
`client.security_preflight_owned` [§7.1: a tab called `activateSecurity` on a
shared Worker core whose security preflight another tab owns, or whose owner
closed before it activated; details `{ method }`; non-retryable],
`client.host_owned` [§5.11: a Tauri webview sent `create`,
`recreateWithSchema`, `shutdown`, `activateSecurity` or
`beginSecurityPreflight` for a client the Rust host created; details
`{ method, webview }`; non-retryable],
`client.query_failed` [§7.6 — the diagnostics code for any other failed
owned snapshot read; never raised as an error],
`client.worker_restart_required` [a browser worker module
graph refers to a retired bundler chunk and the page must reload without
deleting its local replica], `storage.*`, `worker.*`, `runtime.*`) — client
SDKs may keep such codes internally but they are not protocol. Reserved
without a producer: `sync.integrity_rejected`,
`sync.websocket_not_configured`, and `sync.unsupported_operation` (no
SSP2 producer — the wire `op` byte admits only upsert/delete and SSP2
defines no per-table operation restriction; reserved if such a capability
lands); `console.*`, `proxy.*` (post-gate features). The `blob.*` family
is specified as four codes in §10.2 (§5.9, the blobs rung); any future
`blob.*` code stays within that family's semantics. The native host
transport also raises `transport.failed` and the typed
`transport.timeout`, `transport.redirect`, `transport.request_too_large`,
and `transport.response_too_large` (§1.8); these are host transport codes
and never on the wire.

In the `sync.auth_lease_*` family (§7.3), exactly **two codes have a
producer and are specified in §10.2** — `sync.auth_lease_required`
(§7.3.3) and `sync.auth_lease_revoked` (§7.3.4). Five further names are
**reserved without a producer** (the §10 discipline: a code with no
producer is not in the catalog): `sync.auth_lease_invalid` and
`sync.auth_lease_scope_mismatch` (SSP2 leases are server-issued,
server-held, and client-opaque — §7.3 non-goal 1 — so there is no client
token to reject and no per-operation grant to mismatch);
`sync.auth_lease_schema_mismatch` (SSP2 already enforces the schema floor
via `requiredSchemaVersion`, §1.6 — a stale-schema round never reaches
lease authorization, so the code has no distinct producer);
`sync.auth_lease_missing` (the same "you need a lease and have none"
surface as `sync.auth_lease_required`, which names the action it
implies); and `sync.auth_lease_business_rejected` (a leased write that
violates a business rule rejects through the ordinary §3.4/§6 codes, not
a lease-specific one). The five reserved names must not be reused for
other meanings, should a future rung introduce client-presented leases or
per-scope grants.

**Host codes are outside this catalog by design.** A §6.7 write-validator
rejects with a **host-defined** code that is deliberately *not* a catalog
code — it is opaque to the client runtime, which applies generic rejection
handling and never hardcodes its `category`/`retryable`/`recommendedAction`
(those fields are catalog-fixed only for the codes in §10.2). A host code
MUST NOT begin with the reserved protocol-family prefixes `sync.`,
`blob.`, `operation.`, `presence.`, or `client.` (§6.7), so a code in a rejection record
is always unambiguously either a protocol code (this catalog, its fixed
metadata applies) or a host code (opaque, app-defined). This keeps the
wire catalog closed while letting hosts mint their own business-rule
codes — the same "protocol codes are closed, host codes are open" split
that lets `message` be host-overridden (§10.1) without weakening the
machine identifiers.

---

## 11. Canonical JSON debug rendering

**Non-contractual for the wire; contractual for golden vectors.** No
implementation may parse JSON renderings in production paths; every
implementation SHOULD ship a `render(bytes) → json` developer tool, and
the vectors CI keeps it honest (unexercised debug tooling rots
silently).

### 11.1 Rendering rules

1. One JSON document per SSP2 message:
   `{"magic":"SSP2","wireVersion":4,"msgKind":"request"|"response",
   "frames":[…]}` — frames as an array in wire order, each
   `{"type":"<FRAME_NAME>", …fields}`; `END` is omitted.
2. Field order within a frame object follows the field tables in this
   document, top to bottom.
3. Absent `opt()` fields are **omitted** (never `null`).
4. Binary fields (`row`, push `payload`, `serverRow`, segment payloads —
   including the whole `SEGMENT_INLINE` frame payload, which renders as
   `{"type":"SEGMENT_INLINE","payload":"<base64>"}`, never as a nested
   rule-8 object) are standard **base64** strings; hashes and
   `segmentId` stay in their native hex/string form. The 32-byte
   `registrationDigest` and `echoDigest` are hashes: they render as 64
   lowercase hex characters, and an empty digest renders as `""`.
5. Enums render as their spec names (`"upsert"`, `"active"`,
   `"sqlite"`, …), not their byte values. Bitmask fields (`accept`) are
   not enums and render as their numeric value.
6. `i64` renders as a JSON number (safe by the ±2^53−1 contract);
   timestamps stay numeric epoch ms.
7. `json`-typed fields are embedded as parsed JSON objects, not
   re-escaped strings.
8. Rows segments render as `{"magic":"SSG2","formatVersion":1,
   "table":…,"schemaVersion":…,"columns":[…],"blocks":[[…row
   records…]]}` with each row record as
   `{"serverVersion":…,"values":{…name→value…}}` (`values` keyed by the
   column-table names — nested so a column literally named
   `serverVersion` cannot collide; columns as
   `{"name":…,"type":…,"nullable":…}` with the type
   name, not the tag). NULL column values render as JSON `null`;
   `bytes` values are base64; `json`-typed column values render parsed
   (rule 7).
9. Unknown frames preserved by the skip rule (§1.2 rule 2) render as
   `{"type":"UNKNOWN","frameType":<byte value as number>,
   "payload":"<base64>"}`.
10. Non-finite `f64` values (NaN, ±Infinity) render as JSON `null` —
    JSON has no representation for them, and this is what JavaScript's
    JSON serialization produces. The wire bytes are unaffected (the
    codec carries any IEEE-754 bit pattern); only the debug rendering
    collapses them.
11. A sparse row payload (§2.4, vector kind `push`) renders as
    `{"columns":[…],"values":{…name→value…}}` with the rule-8 column
    objects and value rules; `values` carries only the present columns
    (an absent column has no key), and a present NULL renders as JSON
    `null`.

### 11.2 Canonical JSON (for digests)

Where this spec hashes JSON (unit id, registration digest and echo digest
§4.1 and §4.4, scope digest §3.5, `X-Syncular-Scopes` §5.5): UTF-8, no
insignificant whitespace, object keys sorted by code-unit, scope value lists
sorted and deduplicated, every other array in its stated order, numbers in
shortest-round-trip form. This sub-format IS contractual (digests must
match across implementations).

---

## 12. Local authority

### 12.1 Definition

A **local authority** is a server that runs in the client's process over its
own database, serves exactly one partition, and is reached through the
client's transport seam. No client rule in this specification distinguishes a
local authority from a remote server. The authority's database MUST be
separate from the client replica: it holds server tables named like the
replica's synced tables, and the §7.4.3 reset drops every replica table
outside `_syncular_*` that it does not keep.

A JavaScript host MAY select a remote-only worker or native bridge that omits
local-authority commands. The remote-only worker MUST refuse an initialization
request for local authority before opening storage and MUST reject an absent
worker method with `client.worker_method_unavailable`. The authority-enabled
entries retain the §12 lifecycle and existing command behavior. Both profiles
use the same replica, authorization, observation, and transport contracts.

### 12.2 Profile

A local authority follows every server rule of §2.1 to §2.3, §4.1 to §4.7,
§5.1, §5.2, §5.6 to §5.8, §5.10, §6.1 to §6.4, §6.11 and the server-owned
column rules of §6.7 for its
partition:
it answers units with one live section, stores its client's registration
list, digest and record cursor (§4.5), and keeps the per-outbox watermark
(§6.3.2), so it retains the results of at most one push request of its one
replica. It MAY produce SQLite segments (§5.3). It authenticates every request to
partition `local` and actor `local`, resolves every declared scope variable to
all values, and issues no lease. It applies no live byte budget (§4.6). It has no realtime channel (§8), blob routes
(§5.9), write or commit validators (§6.7, §6.8),
reactions (§6.9) or remote operations.

Before it serves, the authority migrates its own tables to the running schema
version: added tables, appended nullable columns (§9), required columns
relaxed to nullable (Relaxing a required column, §2.4), and changed scope
patterns, which it re-keys as §3.1 describes. It refuses a same-version scope
pattern change, and a re-key of a row without a value for a new pattern, with
`sync.schema_mismatch` (`reason` `layout_changed_without_version_bump` and
`scope_value_missing`). A client's §7.4
reset then bootstraps from the authority, and every acknowledged row survives
the bump. At open the authority prunes its commit log under the §4.6 floors.

### 12.3 Attach

Attach moves the authority's rows to a remote server. The authority's state
is `local`, `attaching` or `attached`, persisted in the authority database.

1. Entering `attaching`, the authority stops admitting requests, waits for
   admitted requests to finish, and persists the state with a random
   `attachId` in one transaction. From then on it answers every sync and
   segment request with `sync.authority_unavailable` and MUST NOT change its
   rows.
2. The authority uploads every live row as a §6.10 database-less producer
   with `clientId = "authority-" + attachId`. It acquires the remote
   `logEpoch` (§2.1), then sends one `PUSH_COMMIT` per request. Every
   operation is an upsert with `baseVersion = 0` and every column present, so
   the remote inserts it (§6.2) and refuses an existing row ID with
   `sync.version_conflict`. Attach never overwrites a remote row.
3. The authority visits rows in (table name, row ID) binary order and builds
   the graph whose edges lead from a row to each parent row named by its
   non-null declared references (§6.11), in declaration order. It computes
   strongly connected components with Tarjan's algorithm over rows and edges
   in that order and emits them in completion order, which places every
   parent before its children; members of a component keep visit order.
   Consecutive components share a commit up to 500 operations, the reference
   server's request cap (§6.1). A component is never split, because §6.11
   judges a commit's candidate state. A component larger than 500 operations
   stops attach before any upload with `sync.attach_rejected`,
   `reason = cycle_too_large`.
4. Commit `n` (0-based) carries `clientCommitId = attachId + ":" + n`. The
   frozen rows make the plan reproducible, so a restarted attach resends
   byte-equivalent commits and receives `cached` for every commit the remote
   applied (§2.3). Before it sends commit `n` the authority persists
   `sent = n`, and after an `applied` or `cached` result it persists
   `applied = n`.
5. A transport failure stops attach with the transport's error; the state
   stays `attaching`, and the next attach resumes unless the undo marker of
   step 6 is set. A schema-floor response, an
   `ERROR` frame, a `resetRequired` response, or a commit result other than
   `applied` or `cached` stops attach with `sync.attach_rejected`. A rejected
   commit is terminal for its `attachId`: the remote retains the rejection
   under the idempotency key (§2.3) and replays it on resume.
6. Abandon returns an attaching authority to `local`. When `sent` is
   persisted, abandon needs the remote transport and first rolls back: it
   resends commit `sent` when `sent > applied` to learn that commit's
   outcome. Before the first rollback commit it persists the undo marker
   `undo = u`, where `u` is 0 on the first rollback attempt of the `attachId`
   and the stored value plus one on every later attempt. The rollback deletes
   every row of commits `0` through `applied` in reverse plan order, children
   before parents, in commits of at most 500 operations with
   `clientCommitId = attachId + ":undo:" + u + ":" + k`. A retried abandon
   therefore never receives a result the remote stored for an earlier
   attempt (§2.3), and deleting a row an earlier attempt already deleted is
   `applied` (§6.2). A transport failure stops abandon with the transport's
   error, and a rollback commit other than `applied` or `cached` stops it
   with `sync.attach_rejected`, `reason = commit_rejected`; the state stays
   `attaching`, and a persisted marker stays set. While the marker is set, attach
   refuses before any request with `sync.attach_rejected`,
   `reason = undo_pending`: a resumed upload would receive `cached` for
   commits whose rows the rollback deleted, and retiring on those results
   loses the rows on both sides. When every rollback commit of one attempt is
   `applied` or `cached`, the authority persists `local` and removes
   `attachId`, `sent`, `applied` and the marker in one transaction. The
   remote keeps a tombstone per deleted row; the next attach uses a new
   `attachId`, so no result stored under the abandoned one replays, and its
   `baseVersion = 0` inserts recreate those rows (§6.2).
7. When every commit is `applied` or `cached`, the authority persists
   `attached`, drops every table except its state, and serves no further
   request. Reopening an attached authority keeps that state.

The remote's scope resolver MUST grant the attaching actor every scope value
the rows carry; a denied row rejects its commit with `sync.forbidden`.

### 12.4 Rebinding the client

The app reopens its client against the remote server over the same replica.
The remote `logEpoch` differs from the stored value, so the first round runs
the §2.1 reset: the client discards synced rows, cursors and acknowledged
intent, keeps `clientId`, the outbox and outcomes, and bootstraps from the
remote. Commits queued while attaching push after the reset. A queued
commit's `baseVersion` names an authority version, and every attached row
starts at version 1, so a `baseVersion` above 1 is refused with
`sync.invalid_request`. Apps queue only unversioned writes while attaching.

---

## Appendix A. Golden vectors

Location and per-case requirements are defined in
[`spec/vectors/README.md`](../spec/vectors/README.md): for each case a
canonical `.bin`, its §11 JSON rendering as `.json`, and a per-kind
`manifest.json`. `invalid/` cases carry descriptive slug names (several
share an error code, so names describe the violation); the expected
error code is declared per case in `manifest.json`. Decode, byte-exact
re-encode, and negative-case checks are CI-blocking for every
implementation in this tree.

Directory layout (message kind = top-level directory):

```
spec/vectors/
  request/    response/    segment/    realtime/    crypto/    push/
  registration/
    <case>.bin  <case>.json  manifest.json  invalid/…
```

Initial vector set (binaries are generated deterministically by the
reference codec via `packages/core/scripts/generate-vectors.ts`, never
hand-hexed; a second implementation regenerating them must produce
byte-identical output):

| # | Case | Covers |
|---|---|---|
| 1 | `request/pull-minimal` | Smallest legal pull: header + `PULL_HEADER` that refers to the list by digest, with a replica cursor and an echo digest; no `UNIT` frame |
| 2 | `request/pull-bootstrap` | A traveling list of two units + two `PROGRESS` frames: a fresh bootstrap (`cursor = -1`) and a resumed bootstrap (`cursor` at the §4.7 pin, `bootstrapState` round-trip); `accept` bits incl. sqlite + signed URLs |
| 3 | `request/push-multi-commit` | `outboxId` + two commits with increasing `clientSeq`: upsert with `baseVersion`, delete, sparse-row payload edge cases (presence and NULL bitmaps, empty string, non-BMP unicode, `json`-typed column raw-string round-trip) |
| 4 | `request/combined` | Push + pull in one envelope (§1.5 ordering) |
| 5 | `response/pull-empty` | Quiet replica: `LIVE_START` active, no `COMMIT`, `LIVE_END` with `throughSeq` advanced (§4.5) |
| 6 | `response/commits-incremental` | A live section of two `COMMIT` frames, one spanning two tables; row codec exercising every column type incl. NULLs, `bytes`, non-BMP strings; scope map on changes; a delete carrying its `rowVersion` (§4.5) |
| 7 | `response/bootstrap-segments` | One unit section with `SEGMENT_REF` (sqlite, with signed URL) + `SEGMENT_REF` (rows, no URL) + `SEGMENT_INLINE` across two tables; incomplete `bootstrapState` in `SUB_END`; then an empty live section |
| 8 | `response/push-applied` | All-applied result with `commitSeq` |
| 9 | `response/push-conflict` | `rejected` commit; conflict record with `serverVersion`, full-row `serverRow`, and the `conflictColumns` bitmap (§6.3) |
| 10 | `response/push-cached` | Idempotent replay: `status = cached`, original results |
| 11 | `response/unit-revoked` | `SUB_START` status `revoked`, reason `sync.scope_revoked`, no fenced record; an active unit whose echo carries one active and one revoked fenced record |
| 12 | `response/cursor-reset` | A unit section with `SUB_START` status `reset` and `LIVE_START` status `reset`, both reason `sync.cursor_expired` (horizon signal), `throughSeq = -1` |
| 13 | `response/error-mid-stream` | `RESP_HEADER` + `SUB_START` + `ERROR` + `END`: partially streamed failure (§1.4 abort rule) |
| 14 | `response/unknown-frame-skip` | A reserved/unknown frame type between known frames — MUST decode with the frame skipped (§9) |
| 15 | `response/schema-floor` | `requiredSchemaVersion` present |
| 16 | `segment/rows-two-blocks` | SSG2 with two row blocks + end marker, all column types, nullable columns, varied per-row `serverVersion` incl. the i64 safe-integer boundary |
| 17 | `realtime/wake` + `realtime/hello` | JSON control vectors (`.json` only — no binary form) |
| 18 | `segment/crdt-column` | SSG2 for a table with a `crdt` column (§2.4 tag 8): the crdt value rides the `bytes` machinery (opaque bytes, incl. NULL and empty), pinning the new tag without touching existing fixtures |
| 19 | `response/commit-crdt-merge` | A `COMMIT` upsert whose row carries a merged `crdt` column (§5.10.3): the merged bytes ride the ordinary change payload, no CRDT-specific frame |
| 20 | `response/lease-issued` | `RESP_HEADER` + `LEASE` (§7.3.2) + an empty live section: pins the `0x19` frame (`leaseId`, `expiresAtMs`) in its grammar position |
| 21 | `realtime/presence-publish` + `realtime/presence-fanout` | JSON control vectors (`.json` only — no binary form): a client→server publish (§8.6.2 `{scopeKey, doc}`) and a server→client `join` fanout (`{scopeKey, kind, actorId, clientId, doc, timestamp}`). Pins the new `presence` event shape in both directions; a feature-off peer ignores it by event name (§8.6), so no binary vector or wire-version bump |
| 22 | `crypto/aes-gcm-*` | §5.11 ciphertext envelope, byte-pinned per `declaredType` with a **fixed** key and nonce (test-only injection): one case per value type (`string`, `json`, `blob_ref`, `integer`, `float`, `boolean`, `bytes`) — plaintext value, key, nonce, and expected envelope bytes. Both cores reproduce the envelope byte-for-byte and round-trip decrypt. A separate `crypto/` kind (not a wire message; the envelope is a codec-level value, exercised directly, not inside an SSP2 frame) |
| 23 | `crypto/x25519-wrap` | §5.11 X25519 sealed-box key wrap: a fixed recipient keypair, a fixed ephemeral secret and nonce, a fixed 32-byte symmetric key, and the expected wrap envelope; both cores wrap to the same bytes and unwrap back to the key. Proves the async-encryption utilities are cross-core byte-compatible |
| 24 | `request/epoch-bound` | Request header with the client's stored partition `logEpoch` |
| 25 | `response/epoch-reset` | Header-only response with a new `logEpoch` and `resetRequired = true` |
| 26 | `push/sparse-row` + `push/sparse-row-full` | Sparse row push payloads (RFC §6.1), exercised at the codec level (not inside an SSP2 frame): a partial row with a present-NULL column, and the full-row case with every presence bit set. Nine columns covering every §2.4 type, so the presence bitmap spans two bytes and both bitmaps carry padding bits |
| 27 | `request/round-failure-report` | A request with the optional `ROUND_FAILURE` frame (§1.5) directly after `REQ_HEADER`, followed by a pull: pins the `0x05` frame and its grammar position |
| 28 | `request/json-boundaries` | The Conventions JSON validity rule at its accepting edge: `PROGRESS.bootstrapState` nested exactly 64 containers deep, and a second one with whitespace, a duplicate key, the largest finite binary64 and escapes |
| 29 | `push/admission-*` | Push admission values (§2.4) over a five-column table the manifest carries per case: `json` nested 64 deep, `json` with whitespace and a duplicate key, a `float` holding the largest finite binary64, and a canonical `blob_ref` whose `name` exercises every escape class of §5.9.1 |
| 30 | `segment/full-row-admission-values` | A full row keeps decoding a `string` holding U+0000 (the push admission values apply to sparse rows only) next to the canonical `blob_ref` of case 29 |
| 31 | `request/empty-registration` | A pull whose `registrationDigest` is the empty list's digest and which carries no `UNIT` frame: the empty list travels (§4.1) |
| 32 | `response/unregistered` | `LIVE_START` status `unregistered`, `LIVE_END` with `throughSeq = -1` and an empty `echoDigest` (§4.1) |
| 33 | `request/producer-push` | A database-less producer push: no `outboxId`, `clientSeq = 0` (§6.10) |
| 34 | `response/realtime-delta` | A delta: `LIVE_START`, one `COMMIT` spanning three tables, `LIVE_END` with `throughSeq` = its `commitSeq` and an empty `echoDigest` (§8.2) |
| 35 | `registration/digests` | JSON only, one object `{"units":[{"scopes","canonicalJson","id"}],"registrations":[{"units","canonicalJson","digest"}],"echoes":[{"units","canonicalJson","digest"}]}`: scope maps with their unit ids, lists with their registration digests (the §4.1 golden example plus non-BMP keys and an integer-text value), and effective lists with their echo digests (§4.4). Digests render as 64 lowercase hex characters |
| 36 | `response/bootstrap-unit-extent` | Two unit sections: a fresh bootstrap whose `UNIT_EXTENT` states `rowsDone = 0` and a resumed one with `rowsDone` above 0, each immediately after its `SUB_START` (§4.4) |
| 37 | `request/pull-restrict` | Two restricted units (§4.3 `RESTRICT`, §4.7): a first round with `PROGRESS` cursor `-1` and the kept cursor in `RESTRICT`, and a resumed round at the join cursor with a token over the bootstrap tables |
| 38 | `request/epoch-adopt` | A fresh replica's first request: no `logEpoch`, `ADOPT_EPOCH`, a pull with one `UNIT` and its `PROGRESS` at cursor `-1` (§2.1) |
| 39 | `response/keepalive` | `RESP_HEADER`, `LEASE`, two `KEEPALIVE` frames (§1.6) and an empty live section. `response/invalid/keepalive-*` rejects a `KEEPALIVE` after `LIVE_START`, after `SUB_START`, with a one-byte payload, and in a request |
| 40 | `request/fence` + `response/fence-answers` | A fence request: `REQ_HEADER` and `FENCE_COMMIT` frames only (§6.12); its response answers each fence in order with `COMMIT_FENCED` or the stored `PUSH_RESULT`. `request/invalid/fence-*` rejects a fence mixed with a `PUSH_COMMIT`, a fence mixed with a `PULL_HEADER`, and an empty `clientCommitId` |
| — | `request/invalid/*` | Truncated envelope (no END), bad magic, wireVersion 3, non-zero flags, overlong frame length, unknown enum byte (`op = 3`), upsert without payload, `ROUND_FAILURE` duplicated, after a `PUSH_COMMIT`, or with a code outside the dotted grammar, `PROGRESS.bootstrapState` holding `1e999` or nested 65 deep, a 31-byte `registrationDigest`, a 16-byte `echoDigest`, `PULL_HEADER.cursor = -2`, an uppercase `PROGRESS.id`, `UNIT` after `PROGRESS`, `UNIT` without `PULL_HEADER`, an empty `outboxId`, `clientSeq = -1`; `RESTRICT` not immediately after `PROGRESS`, `RESTRICT.cursor = -1`, an empty `RESTRICT.tables`, `RESTRICT.tables` out of order; `ADOPT_EPOCH` with a payload byte, twice, or after `PULL_HEADER` or before `ROUND_FAILURE` |
| — | `response/invalid/*` | Bool byte > 1 (`SUB_START.bootstrap` = `0x02`), `ERROR.details` with a U+0000 key, `SUB_END.bootstrapState` that is an unpaired surrogate escape, `COMMIT` inside a unit section, a `COMMIT` delete change with `rowVersion` 0, `SUB_START` after `LIVE_START`, a second `LIVE_START`, `LIVE_START` without `LIVE_END`, fenced records out of table order, a 31-byte `LIVE_END.echoDigest`, `UNIT_EXTENT` after a non-bootstrap `SUB_START`, after a segment frame, or with `rowsTotal = -1` |
| — | `segment/invalid/*` | Null bit on non-nullable column, rows segment without end marker, json column value that does not parse (§2.4 tag 5), row `serverVersion` 0 (must be ≥ 1), and every non-canonical `blob_ref` of the `push/invalid/admission-blob-ref-*` cases on the full-row path (§5.9.1) |
| — | `realtime/invalid/*` | Malformed known events (JSON-only): `requiresPull` not the literal `true` (§8.3), fractional numeric field (§8.1), a `presence` fanout with an unknown `kind` (§8.6.2 closed set), a client→server `presence` with a non-object non-null `doc` (§8.6.2) |
| — | `push/invalid/*` | Sparse row violations (RFC §6.1): a set presence padding bit, a null bit for an absent column, a null bit for a non-nullable column, an absent primary-key column. Push admission values (§2.4): a `string` with U+0000; `json` nested 65 deep, holding `1e999` or `1.7976931348623159e308`, an unpaired surrogate as value or key, U+0000 as value or key, and `1e999`, an unpaired surrogate, a `\u0000` escape, nesting 65 deep or nesting 128 deep inside a value that a later duplicate key shadows; a NaN, `Infinity` or `-Infinity` `float`; a `blob_ref` with reordered keys, `byteLength` written `1e2`, `3.0` or `-0`, whitespace, a duplicate key, or an unpaired surrogate or U+0000 in `name` |

---

## Appendix B. Conformance scenarios

`conflict/retained-distinct-id-unique-insert` pins §7.2 and §7.2.1 across
TypeScript and Rust: a distinct-primary-key race on a composite unique key,
NULL-key non-collision, authorized winner evidence, restart, take-server,
keep-mine against the winner, edit to a free key and scope revocation.


Implementation-agnostic scenario definitions executed by
`packages/conformance` against any (client, server) pairing over the
loopback transport, with fault injection at the transport interface.
Each is a driver-interface script, not a prose test.

1. **Two-client convergence.** Clients A and B register the same unit;
   A pushes interleaved upserts/deletes while B pulls (and vice versa);
   after quiescence both local databases are row- and version-identical to
   the server. Exercises §4.5 replica-cursor advancement, §2.2 versioning,
   and commit atomicity under concurrency.

2. **Offline replay.** Client A goes offline, accumulates a multi-commit
   outbox (including writes to rows B concurrently modifies), reconnects,
   and replays FIFO through a combined push+pull. Ends converged with all
   non-conflicting offline writes applied in order and optimistic state
   reconciled (§7.1–7.2).

3. **Idempotent retry under ack loss.** Transport fault injection drops
   the response of a successful push; the client retries the identical
   commit. Server returns `cached` with the original results; no double
   apply, no duplicate `commitSeq`, and a concurrent observer sees the
   commit exactly once (§2.3, §6.3).

4. **Scope revocation purge.** Client syncs a project unit; the host
   revokes membership; next pull returns `revoked` with reason
   `sync.scope_revoked`. Client purges exactly the scoped rows of every
   covered table (other scopes' rows untouched), drops the unit from its
   registration list, and drops pending outbox writes into the revoked
   scope; a fence revocation of one table purges that table only; a table
   without a local scope-column mapping fails closed instead of clearing
   (§3.3).

5. **Bootstrap resume mid-stream.** A large multi-table unit bootstrap is
   interrupted (transport cut) after N pages; the client re-pulls with
   the last persisted `bootstrapState`. The server resumes at the pinned
   `asOfCommitSeq` from the recorded table/row cursor; no rows are lost
   or duplicated versus an uninterrupted bootstrap, every covered table
   runs its first-page clear exactly once, and completion joins the live
   section at the pin (§4.5, §4.7, §5.6, §1.4 abort rule).

6. **Conflict resolve and rebase.** Clients A and B edit the same row
   from the same `baseVersion`; the loser receives a `rejected` commit
   with a conflict record carrying `serverVersion`/`serverRow`, rebases
   (keep-local, keep-server, and custom-merge variants), re-pushes with
   the new `baseVersion`, and converges. Sibling operations in the
   rejected commit are verified rolled back and re-applied by the rebase
   (§6.2–6.5).

7. **Reconnect catch-up.** A client disconnects while the server
   advances the log far past `limitCommits` (but not past the horizon);
   on reconnect the realtime channel answers `requiresSync` /
   `catchup-required`, the recovery pulls replay the log in cut live
   sections round after round, the client converges and resumes
   cursor-contiguous deltas (§8.4, §4.5).

8. **Horizon-forced re-bootstrap.** The server prunes past an absent
   client's replica cursor (respecting the §4.6 retention floors); the
   returning client receives a `reset` live section with
   `sync.cursor_expired`, moves every live unit to cursor `-1`,
   re-bootstraps, and converges — while a second client whose replica
   cursor is at the horizon boundary (`R = horizonSeq`) still pulls
   incrementally (§4.6 boundary condition).

9. **Bootstrap-seeded optimistic concurrency.** A fresh client
   bootstraps a table via segments only; its local row versions equal
   the server's. Without any commit delivery in between, a
   `baseVersion`-carrying upsert using the segment-delivered version
   applies cleanly, and a stale `baseVersion` yields
   `sync.version_conflict` with the current `serverVersion`/`serverRow`
   (§5.2, §5.6, §6.2).

10. **SQLite-image bootstrap.** (a) Equivalence: a client advertising
    `accept` bit 2 bootstraps an image-eligible table within one range
    image in a single pull (`bootstrapState` never emitted) and ends
    row-, value- and version-identical to a rows-lane control client, with
    incremental handoff at the pin (§5.3, §5.6, §4.7). (b) Descriptor
    shape and reuse: the sqlite `SEGMENT_REF` carries no
    `rowCursor`/`nextRowCursor`, and a second client with the same
    unit at the same scope pin receives the **same** `segmentId` (server
    reuse, §5.3 determinism rule). (c) Integrity: corrupted image bytes
    fail the content address, abort per §1.4 rule 5 with
    `sync.invalid_request`, persist nothing, and the re-pull converges.
    (d) Capability gating: without bit 2 the same table bootstraps via
    paged rows segments (§4.2 negotiation). (e) Lane pinning: a
    bootstrap resumed mid-table stays on the rows lane even when the
    resuming pull advertises bit 2 (§5.3, §4.7). (f) Range images: a
    table past `maxImageSegmentBytes` arrives as at least three range
    images across at least two pulls; the client ends with every row,
    the first-page clear runs once, every committed prefix ends at a
    whole range, and an interrupted image download repeats only that
    image (§5.3, §5.6).

11. **Sync rounds over the socket.** (a) Equivalence: a client syncing
    over the socket binding (§8.7) and a control client syncing over
    the transport binding end state-identical — rows, versions,
    cursors, outbox drained. (b) Registration at round end: a client
    that connects realtime BEFORE its first-ever pull, registers a unit,
    and runs its rounds over the socket receives deltas once the unit
    joins, with no reconnect (the §8.1 silent-no-fanout footgun is
    structurally dead). (c) One round in flight: round bytes arriving
    while a response stream is in flight are not processed and drop
    the connection. (d) Interleaving: a commit landing during an
    in-flight round produces a delta after the response and registration
    refresh, never a mid-stream `0x00` message (§8.2/§8.7).

12. **Signed-URL delivery.** (a) Issue→fetch→verify: a bit-3 client
    bootstraps through descriptor-carried URLs (native HMAC scheme) —
    every external segment is fetched from the URL host with no
    sync-server credentials attached, zero direct downloads, content
    addresses verified, state converged (§5.4). (b) Expiry: a URL
    already at `urlExpiresAtMs` is never fetched; the sync aborts with
    `sync.segment_expired` semantics, nothing persists, and a re-pull
    under a fresh TTL recovers (§5.4, §1.4 rule 5). (c) Tamper:
    corrupted bytes from the URL host fail the §5.1 content address
    with the named error and never fall through to the direct
    endpoint; the re-pull converges. (d) Gating: without bit 3
    descriptors carry no `url`/`urlExpiresAtMs`; with bit 3 they do
    (raw surface, §4.2). Delegated presign (S3/R2) is pinned by
    server-package tests against the S3 stub (§5.4 equivalence rule) —
    behaviorally indistinguishable to the client, so the pairing
    scenarios run the native scheme.

13. **Blobs / file attachments.** (a) Upload→reference→push→fetch: client
    A uploads a blob (`PUT /blobs/{blobId}`, content address verified),
    pushes a row whose `blob_ref` column references it, and client B —
    subscribed to the same scope — pulls the row and fetches the blob
    bytes on demand, converging on identical bytes; the blob never rides
    the pull stream (§5.9.3, §5.9.5, §5.9.7). (b) Push referencing a
    missing blob fails loud: a push whose row references a `blobId` never
    uploaded is `rejected` with `blob.not_found`, the commit rolls back
    whole, and no dangling reference enters the log (§5.9.6, §6.6). (c)
    Unauthorized fetch denied — the cross-scope probe: client C, holding a
    *different* scope, requests the same `blobId` (which C could learn
    from a leaked ref) and is denied with `blob.forbidden` because no
    row it may see references the blob; the blobId alone is never a
    capability (§5.9.5 authorization rule). (d) Revocation purges cache
    refs: when A's scope is revoked, the purge (§3.3) drops the blob-cache
    references for the purged rows and deletes the now-unreferenced cached
    body (evicted ≠ revoked, B2). (e) Cache hit avoids re-download: a
    second read of the same blob on the same client serves from the
    content-addressed cache without a network fetch — asserted via the
    harness blob-download counter (B1, §5.9.7). (f) Presigned download
    consumed: with the server configured for presigned blob URLs, a
    consumer's `fetchBlob` receives `{url, urlExpiresAtMs}` and fetches the
    bytes from the URL host with no sync-server credentials — the harness
    counts a CDN hop, **zero** authorized-endpoint byte downloads, content
    address verified (§5.9.5 always-issue). (g) Expiry → fresh-URL recovery:
    a download URL already at `urlExpiresAtMs` is never fetched; the client
    re-requests the authorized endpoint, which re-authorizes and mints a
    fresh URL, and the second attempt converges — no fall-through (§5.9.5
    recovery rule). (h) Presigned upload grant→PUT→reference→fetch: with the
    server configured for presigned uploads, the uploader obtains a grant
    (`POST /blobs/{blobId}/upload-grant`), PUTs the bytes direct to storage
    with no host auth, pushes the referencing row (the §5.9.6 existence check
    passes via HEAD), and another client fetches the bytes — the harness
    counts a direct-storage PUT, not a server upload (§5.9.3 grant flow). (i)
    Cache persistence across restart: a client uploads/fetches a blob, is
    closed and reopened on the SAME local database, and `fetchBlob` serves
    from cache with no network — the harness download counter proves the
    body survived the restart (B1 storage model). (j) Cache-cap eviction
    respects references and pins: with a small cache cap, staging bodies past
    the cap evicts unreferenced bodies by creation timestamp while a referenced body and a
    pending-upload-pinned body are retained (B1 cap + eviction). Both
    pairings (TS×TS, Rust×TS).

14. **CRDT fields / collaborative convergence.** A `crdt` column (§2.4 tag
    8) merged server-side (§5.10). (a) Concurrent-edit convergence, both
    orders: clients A and B each apply a distinct Yjs update to the same
    row's `crdt` column and push baseVersion-less (§5.10.3); after
    quiescence both local databases hold the **same merged bytes**, and the
    result is identical whichever push the server saw first (merger
    commutativity, §5.10.2). (b) crdt merge does not bump conflicts: neither
    baseVersion-less push produces a `sync.version_conflict` record — a crdt
    column never conflicts on its own account (§5.10.3). (c) baseVersion
    conflict on non-crdt columns still fires with the crdt column merged in
    the winner: A and B edit both a non-crdt column (from the same
    `baseVersion`) and the crdt column; the loser gets `rejected` /
    `sync.version_conflict` whose `serverRow` carries the **merged** crdt
    state, and after the loser rebases (§6.5) both converge. (d) Offline crdt
    edits replay idempotently (§2.3, §5.10.3): A accumulates offline crdt
    updates, reconnects, and replays FIFO — a dropped-ack retry delivers an
    update twice, and convergence is unaffected (idempotency-key `cached` +
    merger idempotency). Rust pairing (§5.10.5): the Rust client pushes
    **fixture Yjs update bytes generated by the TS side** and asserts the
    server-merged result equals the expected merged bytes — byte-level
    convergence with no Rust-side merge. Both pairings (TS×TS, Rust×TS).

15. **Auth leases / offline authorization.** The lease lifecycle (§7.3),
    feature enabled with a TTL. (a) Issued and refreshed on authorized
    rounds: an authorized round delivers a `LEASE` frame the client holds
    (`leaseId`, `expiresAtMs` = issuedAt + ttlMs); a later authorized
    round slides the **same** `leaseId` and extends the window (§7.3.2,
    §7.3.3, §7.3.5). (b) Outage-served then expired: with the live
    resolver in an outage (§7.3.3, a signal not a throw), an offline write
    applies under lease authorization; past the TTL the round fails
    request-level with `sync.auth_lease_required`, the client records the
    code in `leaseState` and stops-and-surfaces, no local data is purged
    (§7.3.4), the write stays queued, and recovery to a live resolver
    clears the error and drains the write (§7.3.5). (c) Revocation
    invalidates continued sync, not local data: the host revokes the
    lease, a leased round fails with `sync.auth_lease_revoked`, the synced
    rows survive (distinct from the §3.3 scope-revocation purge), and
    recovery mints a **fresh** lease id — the revoked handle never
    resurrects (§7.3.4). (d) Feature-off emits nothing: a server with no
    `leases` config never emits a `LEASE` frame and the client's
    `leaseState` stays empty (zero-config discipline, §7.3.3). Both
    pairings (TS×TS, Rust×TS); the Rust client treats the lease as opaque
    state (§7.3 non-goal 1).

16. **Presence (§8.6).** Ephemeral scope-keyed presence over the socket.
    (a) Two clients, same scope, full lifecycle: A and B register
    `project:p1` over the socket; A publishes a document → B observes a
    `join`; A republishes → B observes an `update`; A publishes `null` → B
    observes a `leave`; A publishes again then **disconnects** → B observes
    a `leave` (disconnect-implies-leave, §8.6.1); a late-joining C receives
    the snapshot join-burst of whoever is present (§8.6.4). (b) Cross-scope
    isolation — the privacy probe (§8.6.3): A holds `project:p1`, D holds
    only `project:p2`; A's publish on `p1` never reaches D, D's publish on
    `p2` never reaches A, and neither can publish onto the other's key
    (`presence.forbidden`) — no leakage to non-scope-mates on any lifecycle
    event. (c) Feature-off silence: a peer that never publishes and ignores
    `presence` events (the §8.1 tolerate-unknown path) is undisturbed —
    presence chatter among others changes nothing observable for it, and
    its own deltas/rounds are unaffected. (d) Survives a socket sync round:
    A is present on a key, interleaves a §8.7 round on the same connection
    (push + pull), and both its published presence and the presence it
    observes survive the round intact (presence state is independent of
    round state; the round's registration replace re-derives the same
    grant, §8.6.3). (e) A reconnect replaces the stale socket: two
    connections share `client-a`; the first publishes (B observes a
    `join`), the second publishes (B observes an `update`), the first
    disconnects, and the second publishes again; B observes no `leave` and
    holds one peer with the latest document (§8.6.1). (f) The size cap is
    per connection: with a 64-byte cap, A holds `project:p1` and
    `project:p2` and publishes a 28-byte document on each; the second
    publish is answered with `presence.too_large` and B observes nothing,
    and after A leaves `p1` the same publish on `p2` reaches B as a `join`
    (§8.6.2). Both pairings (TS×TS, Rust×TS).

17. **Reconnect storm (§8.4).** ~20 sessions on the same scope connect,
    a burst of commits fans out, and all sessions churn (disconnect +
    reconnect) while the log advances; the hub stays correct under the
    fanout — every session ends registered exactly once (no leaked
    sessions in the set), each reconnecting session gets `hello` with the
    right `requiresSync`, behind sessions receive coalescible
    `catchup-required` wake-ups rather than gap deltas (§8.2), and after a
    recovery pull + ack every session converges to the server's rows. The
    scenario is deterministic (seam-observed readiness, no timers) and
    exercises the hub's per-connection accounting at N-session scale
    without a load harness. Both pairings (TS×TS, Rust×TS).

18. **Windowed sync (§4.8).** A client holds a partial replica keyed by
    window units (scope values), the family managed through `setWindow`.
    (a) **Widen bootstraps only the new unit**: a client windowed on
    `{p1}` widens to `{p1, p2}`; the p2 unit fresh-bootstraps every
    covered table while p1 stays live; after sync, p2's rows are present,
    p2 joined the live set, and the widen applied segment rows for p2
    only (no re-download of p1, asserted on the bootstrap-rows-applied
    counter). (b) **Shrink evicts exactly the departed unit**: windowed on
    `{p1, p2}`, the client shrinks to `{p2}`; p1's rows are deleted in
    every covered table, p1's registration, cursor state and echo are
    discarded, p2's rows and every other unit are untouched, and the
    eviction emits an invalidation for the evicted table (I1). A live
    query over p1 re-runs and returns empty; the registry reports p1 as a
    window miss (oracle truthfulness) while p2 stays complete. (c)
    **Outbox pin defers eviction, drain completes it (E1/E4)**: with a
    pending offline write to a p1 row, shrinking `{p1, p2}→{p2}` keeps
    the pinned p1 row (and only it) local; after the write pushes and the
    outbox drains, the deferred eviction completes and the row is gone —
    while a still-pinned sibling p2 write is unaffected. (d)
    **Re-entry is a fresh bootstrap with writable versions (E2)**:
    evict p1, then re-enter `{p2}→{p1, p2}`; p1's unit
    fresh-bootstraps, its rows and `server_version`s equal the server's,
    and an immediate `baseVersion`-carrying write on a re-entered row
    using the segment-seeded version applies cleanly (no commit delivery
    in between) — proving E2's "version from re-delivery only". (e)
    **Value-sharded replace touches only the delta**: `{p1, p2}→{p2, p3}`
    evicts p1, bootstraps p3, and leaves p2 entirely alone: p2 stays live
    and zero segment rows re-applied for p2 (the sharding proof;
    the naive "new window = re-download everything" cost is dissolved by
    the unit grain). (f) **Re-entry across a pruned horizon converges**:
    evict p1, advance and prune the server log past the replica cursor p1 last held, then
    re-enter p1; the fresh bootstrap (snapshotting current state, §4.7)
    converges with no dependence on the pruned log. (g) **Completeness is
    pending until bootstrap, and zero rows still complete**: immediately
    after `setWindow` registers new units, the oracle reports them
    registered but *pending* (not complete — the gap where a naive
    registry-membership verdict renders a false "empty" state); after the
    bootstrap round finishes, every unit is complete — including a unit
    with zero server rows (emptiness ≠ pendency). Throughout, the server
    is never told of any eviction and tombstones nothing (evicted ≠
    revoked — no `revoked` status, no server-side purge). Both pairings
    (TS×TS, Rust×TS).

19. **Declared references (§6.11).** (a) A staged child insert whose present,
    non-null reference column names an absent parent rejects with
    `sync.reference_violation` and `reason = missing_parent`, and the commit
    rolls back whole. (b) `RESTRICT`: a parent delete and a concurrent child
    insert, in each arrival order, produce the documented outcome
    (`restricted_delete` for the delete, `missing_parent` for the insert)
    and both clients converge. (c) `CASCADE`: a parent delete emits one child
    `delete` per child inside the same commit, and subscribers of the child
    scope remove the rows. (d) `SET NULL`: a parent delete emits a child
    upsert that sets the reference column to `NULL`. (e) A cascade that
    exceeds the 1,000-operation cap rejects with `reason = cascade_limit`.
    (f) A single commit that deletes a parent and its children together
    passes `RESTRICT`. Both pairings (TS×TS, Rust×TS).

20. **Delete precedence (§6.2).** (a) A delete followed by a stale
    unversioned patch rejects `sync.row_deleted`, and the row stays absent
    on the server and on both clients. (b) An explicit insert
    (`baseVersion = 0`) over a fresh tombstone recreates the row one above
    the deleted `server_version`, and a patch carrying a `baseVersion` from
    the deleted incarnation conflicts with `sync.version_conflict`.
    (b2) A client's own delete followed by one commit
    that upserts the row unversioned and an unrelated row rejects the whole
    commit: the report lists it as `rejected`, the round removes both rows
    locally, and the server stores neither; the same commit with
    `baseVersion = 0` applies. (c) After pruning advances the horizon past the
    delete (§4.6), an unversioned full-row upsert inserts again — the
    ordinary insert rule is restored. Both pairings (TS×TS, Rust×TS).
    (d) A patch that omits its scope column, from an actor outside the
    deleted row's scope, gets the same result record as for a row id that
    never existed (`sync.row_missing`), while an actor inside the scope gets
    `sync.row_deleted`. Servers with scope authorization only.

21. **Column-granular writes (§2.4, §6.1–§6.3).** (a) Disjoint unversioned
    patches to different columns both land. (b) Disjoint patches carrying
    the same `baseVersion` both land: a column a patch does not present
    keeps its `column_version`. (c) Two patches of the same column from one
    base conflict, and `conflictColumns` marks exactly that column.
    (d) A crdt-only patch with a stale `baseVersion` applies clean while a
    concurrent non-crdt patch also applies (§5.10.3). (e) A partial
    payload on an absent row without a tombstone rejects
    `sync.row_missing`. (f) A present scope column with a changed value
    rejects `sync.invalid_request` (§3.4 rule 5). (g) The optimistic
    overlay applies a pending patch's present columns over the current
    local row and leaves untouched columns at their synced value; a
    concurrent server change to an untouched column survives the pending
    sparse patch (§7.1). (h) The Rust and TS clients emit byte-identical
    sparse payloads for the same patch, pinned against the reference
    encoding. (i) A patch reads its row as the commit's earlier operations
    leave it: an upsert followed by two patches of the same row applies
    locally and on the server as one commit with the merged row, a scope
    column compares against the upserted value, a patch after a delete in
    the same batch raises `sync.row_missing`, and a pre-commit
    `baseVersion` on a patch after an upsert of its row rejects the commit.
    Both pairings (TS×TS, Rust×TS).

22. **Local mutation during a captured round (§7.1, §8.4).** Prepare a request
   containing one commit, author a second commit while its reply is pending,
   and read both optimistic rows. Applying the captured response acknowledges
   only the first commit and preserves the later intent. The next round drains
   it. The Tauri owner and web worker additionally verify mailbox responses
   before releasing a delayed network barrier.

23. **Scope-value erasure (§4.6.1).** A client holds rows of two bindings;
    the host erases one binding with one row per erasure commit. The client
    deletes exactly the erased rows on its next sync, a fresh bootstrap of
    both bindings returns only the other binding's rows, and an incremental
    pull of the erased binding from cursor 0 returns only the erasure
    deletes. Both pairings (TS×TS, Rust×TS).

24. **Local authority (§12).** (a) A client syncs against a local authority:
    the outbox drains, rows carry authority versions, and deleting a parent
    cascades and nullifies through declared references. (b) The authority and
    the client reopen at a version that appends a nullable column and a
    table; every row survives with the column NULL, a queued update
    replays, and a queued insert replays with the column NULL (§7.1 insert
    intent). (c) An authority holding a reference chain and a two-row cycle
    attaches to the reference server; a lost response stops attach, the
    client's round fails with `sync.authority_unavailable`, a restarted
    attach completes with the applied commit `cached`, and the client
    rebinds through the §2.1 reset and converges, including a write queued
    during attach. (d) A remote scope denial rejects the second upload
    commit after the first applied; resuming replays the rejection, abandon
    deletes the applied rows, and a new attach recreates them and converges.
    (e) A client holding a §5.11 key writes encrypted columns through the
    authority and attaches; the remote stores the authority's ciphertext byte
    for byte, the rebound client and a second client with the key read the
    plaintext from the remote, and a client without the key fails its round
    with `client.decrypt_failed` and applies no row. (f) Two local edits of a
    `crdt` column merge in the authority; attach stores the merged state on
    the remote unchanged (§5.10.2), and concurrent edits from the rebound
    client and a second remote client merge into it without a conflict and
    converge. Both pairings (TS×TS, Rust×TS).

25. **Units and the replica cursor (§4.1, §4.5).** (a) A unit covers every
    table declaring its variables, and a commit touching three covered
    tables arrives as one `COMMIT` frame, in pulls and in deltas. (b) A
    unit registered while others are live bootstraps over several rounds,
    completes with a pin below the replica cursor, and joins in the same
    response with no lost change. (c) With `limitCommits` forcing a cut
    below the replica cursor, a completed unit stays catching up and joins
    in the next round, converged. (d) Two units share a row; evicting one
    keeps the row, and the survivor receives its next change. (e) A
    change for a unit unregistered while its round was in flight never
    re-creates its rows. (f) A request whose `PROGRESS` names an
    unregistered id, or whose list repeats a scope map, fails with
    `sync.invalid_subscription`; the `UNIT` cap counts units. Both
    pairings (TS×TS, Rust×TS), every server storage.

26. **Registration by reference (§4.1, §4.4).** (a) A quiet replica pulls
    with no `UNIT` frame and receives only `LIVE_START` and `LIVE_END`.
    (b) A server whose stored digest differs (a fresh server record, a
    second copy of the replica) answers `unregistered`; the resend in the
    next round restores sync. (c) A traveling list whose digest differs
    from the units fails with `sync.invalid_subscription`. (d) A resolver
    change that alters a fence list reaches the client through a changed
    echo digest, and a fence revocation followed by a regrant
    re-bootstraps the unit. (e) The empty list travels by digest alone.
    Both pairings (TS×TS, Rust×TS).

27. **Idempotency watermark (§6.3.2, §9 migration).** (a) Lost
    acknowledgement: push A, drop the response, push again with A still
    first; A replays `cached`, and its result survives until a request
    whose first commit follows A. (b) Late duplicate: push [A, B], then
    [C]; replay the first request; A and B return `sync.commit_expired`
    and no row changes. (c) A new outbox under an old `clientId` (a
    restarted in-memory replica with a new `outboxId`) pushes from
    sequence 1 and applies. (d) Pre-upgrade results: results stored
    without a sequence are assigned sequences by the first request that
    carries their commits and deleted once a request's last commit holds
    none. (e) After N pushes from one replica the server holds the results
    of the last request plus one watermark row, on SQLite, PostgreSQL, D1
    and the Rust authority. Both pairings (TS×TS, Rust×TS).
28. **Scope pattern re-key (§3.1, §4.6).** A client of the old variable
    holds rows and a cursor; the server restarts at a bump whose pattern
    maps the table to another variable. A unit of the new variable
    bootstraps every row, a pull with the old cursor gets
    `sync.cursor_expired`, and no change logged before the bump reaches a
    unit of the new variable. Both pairings and the Rust authority.
    (b) **A re-key resets only its units**
    (`schema-bump/rekey-resets-only-units-over-the-table`): a client holds
    a live unit over table A and a live unit over table B, both at
    `maxCommitSeq`; a bump re-keys B. The next pull answers the unit over B
    `reset` and bootstraps it, the live section stays `active` and
    delivers a change of A written after the bump, and the unit over A keeps
    the replica cursor. A client that takes the bump downloads B only and
    resets no unit. Both pairings and the Rust authority.
    (c) **A restriction over a re-keyed table**
    (`schema-bump/rekey-restricts-a-unit-to-the-rekeyed-table`): a unit over
    A and B holds a cursor below a bump that adds a pattern to B; the client
    that takes the bump restricts the unit to B at its kept cursor and
    downloads B only. A second bump maps B's variable to another column; a
    restricted pull at a cursor below it bootstraps B, and the live section
    carries no change of B logged before the bump, although that change names
    the unit's scope value. Both pairings and the Rust authority.
