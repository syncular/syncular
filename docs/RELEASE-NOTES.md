# Syncular release notes

## 0.112.0 release notes

**Native client shutdown wakes blocked polls.** `rust/ffi.h` and `syncular-ffi`
add `syncular_client_begin_close` so bindings wake indefinite event and header
waits, release commands waiting for headers, and drain in-flight calls before
freeing the handle. Every `extern "C"` entry point contains Rust panics. Swift
and Kotlin bindings call `syncular_client_begin_close` on close, block while
idle on headers, and cap event waits at 200 ms so `pause()` stops the event
pump. Swift guards handle state with one lock.

**Generated native query runners fail on row decode errors.** Dart query
runners throw `FormatException` on missing or invalid result columns. Swift
throws `SyncularError` and Kotlin throws `SyncularException`, both with code
`client.query_result_decode_failed` and `details.query`.

**Server, crypto, and adapter fixes.** Blob downloads authorize before checking
object existence. Scope erasure holds the partition write lock through blob
reference checks and deletion. Erased conflicts replay through older schema
windows and expose an empty row map on both client cores. Write validator
server-owned outputs run through push admission checks. `PostgresFanout` wakes
with `wakeBehind` and resets listener state after listen failures. Realtime
bounds acknowledgment cursors and releases empty presence partitions; Workers
tightens `/realtime` and `admin.path` route matching; Admin SSE streams clean
up subscriptions on abort; SigV4 deduplicates mixed-case headers; and
`@syncular/server` removes `Buffer` usage. `@syncular/crypto` rejects low-order
X25519 shared secrets and invalid key lengths, and both cores validate
decrypted `blob_ref` values against the canonical codec. SQLite adapters accept
leading empty statements across Rust and TypeScript, and Rust query guards
preserve non-reserved column aliases.

**Client and codec performance.** Both row codecs borrow transient wire bytes
and write rows directly into segment blocks; Rust validates JSON with a discard
visitor instead of building a `serde_json::Value` tree. On an Apple M5 Pro,
Rust SSP2 25,000-row JSON segment encoding fell from 1.073 to 0.438 ms and
decoding from 11.970 to 5.532 ms; Rust 25,000-row segment apply fell from
38.071 to 25.671 ms and 500-commit replay from 21.559 to 18.427 ms. The
TypeScript client caches upsert SQL, skips empty-journal overlay queries during
commit apply, avoids parameter array copies when no boolean is present, and
evicts only the oldest cached statement in the WASM adapter; `bench:ci`
25,000-row rows-lane bootstrap rose from 227,462 to 288,689 rows/s while
keeping the raw own-JS bundle at 174.1 KiB.

**Rust and Tauri dependency updates.** Bumped `rusqlite` to `0.43` across the
Rust and Tauri workspaces, `serde_json` to `1.0.157` (fixing
`RUSTSEC-2026-0649`), `pin-project-lite` to `0.2.19`, `uuid` to `1.29.3`,
`ureq` to `3.5.2`, `yrs` to `0.28.2`, `js-sys` to `0.3.107`, `tauri` to
`2.13.0`, and `tauri-plugin`/`tauri-build` to `2.8.0`.

**Upgrading.** Regenerate Swift, Kotlin, and Dart query files with
`syncular generate` to pick up decode-failure exceptions. The TypeScript client
now writes new `_sync_sealed` envelopes as base64 strings while continuing to
reveal byte-array envelopes from earlier replicas. The wire protocol and
multi-tab protocol (version 18) are unchanged.

## 0.111.2 release notes

`syncular-client` 0.111.1 did not compile in a crate that depends on it with
the `native-transport` feature, with or without `e2ee`. In such a consumer,
rustls resolves to aws-lc-rs, whose two `impl From<()>` made the error type of
a closure in the local scope predicate ambiguous (E0282, E0283). The closure
now names its return type. Syncular's own workspace never pulls aws-lc-rs in,
so its CI compiled the crate; CI now also checks an isolated consumer of
`syncular-client` with `native-transport` and `e2ee`.

## 0.111.1 release notes

Browser import progress splits OPFS file time from the rest. A payload's
`import` progress on the `opfs-sahpool` replica carries `importFile`:
`writeMs`, `writeCalls`, `commitMs` and `commitCalls`, the milliseconds of
`importWriteMs` and `importCommitMs` spent in
`FileSystemSyncAccessHandle` `read`, `write`, `flush` and `truncate` calls,
and the number of those calls. A first load whose `importWriteMs` is mostly
`importFile.writeMs` waits on file writes; one with a small share spends its
time decoding and inserting rows. With every handle `write()` held 2 ms
longer (`bench/src/image-range-lane.ts --scale 0.1 --write-delay-ms 2`),
`importWriteMs` rose by 168 ms and `importFile.writeMs` by 164 ms;
`importCommitMs` and `importFile.commitMs` both rose by 813 ms. The bench's
`--write-delay-ms` now holds `FileSystemSyncAccessHandle.write()` instead of
the VFS `xWrite`, so the stall falls inside the timed call.

**Upgrading.** The multi-tab protocol moves to 18, because progress forwarded
between tabs carries `importFile`. A 0.111.0 tab and a 0.111.1 tab refuse
each other's link until every tab runs 0.111.1; reload older tabs after
deploying. Rust, Tauri and native clients are unchanged.

## 0.111.0 release notes

Header sources can attach a fixed cause code to a retryable
`sync.auth_required` error. The error carries it in `details.cause`,
including for a refused refresh or native realtime handshake. Failed round
progress and `lastRound` diagnostics expose the code as `cause`.

**Upgrading.** In Rust and Tauri, return `Ok(headers)` for a successful
`HeaderSource::new` callback and `Err(HeaderRefusal::unavailable())` where the
callback returned `None`. Use `HeaderRefusal::cause(code)` to construct a
refusal with a validated code. Read `TransportError` fields from
`SyncClient::connect_realtime` failures. `SyncProgress` and
`DiagnosticLastRound` gain the public field `cause: Option<String>`; code that
builds either with a struct literal adds `cause: None`. `TransportCauseKind`
gains the variant `HeaderSource`; an exhaustive `match` on it adds that arm.
The multi-tab protocol moves to 17, because progress and round diagnostics
forwarded between tabs carry `cause`. A 0.110.x tab and a 0.111.0 tab refuse
each other's link until every tab runs 0.111.0; reload older tabs after
deploying. In TypeScript, throw
`new HeaderRefusal(code)` to attach a cause. Across the C ABI, answer with
`{"refused":{"cause":"<code>"}}` or use `null` for a causeless refusal.

## 0.110.1 release notes

**The OPFS replica commits with four flushes instead of six
(SYNCULAR-WINDOWS-SQLITE-IMPORT-001).** Under `DELETE` journaling a commit on
the `opfs-sahpool` replica made six `FileSystemSyncAccessHandle.flush()`
calls: three `xSync` calls, plus the SAH pool's flush of the journal's slot
header on create and on delete and its flush when SQLite closed the journal.
SPEC §5.3 stated four, counting `xSync` only. A web app's Windows clinic PCs
with endpoint protection on 0.110.0 spent 4.8 to 9.6 s in one image's commits
against 0.3 to 2.3 s of writing. `openPersistentWasmDatabase` now opens the
replica with `journal_mode=TRUNCATE` (`synchronous=FULL` unchanged), which
keeps the journal open and truncates it at commit: four flushes per commit,
the commit point being the journal's synced truncation. With every flush held
longer (`bench/src/image-range-lane.ts --diego --small-rows`, Apple M5 Pro,
Chromium), the import took 2.5 and 2.0 s against 3.1 and 2.6 s at 30 ms,
45.2 s against 67.3 s at 1 s and 89.1 s against 133.2 s at 2 s, with 44
against 66 flushes and the same commits, chunks and bytes; 1.47 s against
1.48 s with OPFS in memory. WAL under exclusive locking made one flush per
commit (21.2 s at 1 s) but writes every page twice and changes the database
header so earlier releases cannot open the replica; it stays out. The SAH
pool keeps at least four slots (the replica, its kept journal, a container
and its journal); an open grows a pool created at the old floor of three.
RFC 0005 containers keep `DELETE` journaling. The Rust browser client keeps
its journal mode. SPEC §5.3 states the journal mode with a DECISION note that
corrects the 2026-11-19 flush count. Tests:
`packages/web-client/test/opfs-sibling.browser.test.ts` (a one-row commit
makes four flushes, six on 0.110.0; the replica keeps a zero-length journal
that a reopen ignores and a DELETE-mode client deletes; a pool created at
three slots grows to four on open and carries a writing container, three on
0.110.0; a DELETE-mode transaction cut by worker termination rolls back under
TRUNCATE), the pool file lists in that file and
`local-authority.browser.test.ts`, and the crash test's journal mode in
`opfs-bootstrap.browser.test.ts`.

No public Rust item changes.

**Upgrading.** Nothing to do. An existing replica switches to TRUNCATE on its
next open; an earlier release opens it again and deletes the zero-length
journal. An app that passes `initialCapacity` below 4 gets a pool of 4 slots.

## 0.110.0 release notes

**Stored images state a table's extent without a scope-index count
(SYNCULAR-IMAGE-PULL-ROW-COUNT-001).** A fresh bootstrap counted each
table's rows on the row-scope index for `UNIT_EXTENT` before its first
frame, also for a table that stored images served whole. For a unit of three
exact variables the count chose its seek variable in up to five probe rounds
and then grouped every variable's range by row; a production server on
PostgreSQL spent a median of 266 ms and up to 2,559 ms per pull on these
statements. At the start of a table the server now reads the pair's bound:
the fewest row-scope entries any filter variable holds, counted up to one
past a rows page (one statement for all tables of a pull on PostgreSQL). A
table past the bound states its extent from the `rowCount` of the stored
images it serves and the rows tail after them, read before the first frame
and served from those reads. A table within the bound starts on rows with no
store lookup, and its first page states its extent when the section serves
it; one a later section serves is counted, so its rows are read once. A
table past one rows page without stored images, and a table off the image
lane, is counted as before. `UNIT_EXTENT` stays exact. On PostgreSQL 17 a
cold pull of a unit with 65,000 rows in seven range images and a rows tail
ran 16 statements in 83 ms in its first section, a count and four probe
rounds among them; it runs 12 in 12 ms on a storage whose `scanRows` seeks
the release, and 16 in 21 ms on `PostgresServerStorage`, whose rows tail
scan keeps its four probe rounds. A unit of 24 small tables runs 111
statements across its sections, as on 0.109.5. A table that a later section
serves repeats its image lookups there, and a filter of several variables
that each hold more than one rows page of entries, while fewer rows match all
of them, costs one lookup that misses. SPEC §4.7 and §5.3 state the rules
with a DECISION note. Tests: `packages/server/test/image-publishing.test.ts`
(a pull served from published images states its extent without counting the
scope index, which counts the two tables on 0.109.5 and none now; a fresh pin
counts the small tables its first section does not serve without reading
their rows; a fresh pin walks the stored image of a table its first section
does not serve), `packages/server/test/bootstrap.test.ts` (the extent of a
table on the sqlite lane equals its scope-index count in every layout; a cold
build counts the table once and builds its range images; a filter variable
within one rows page spares the lookup of a wider table), and the storage
contract (boundScopedRows caps the fewest entries of any filter variable).
The Rust authority serves inline rows only and has no image lane; its count
is unchanged.

**Image rows the table does not hold skip per-row upserts and triggers
(SYNCULAR-WINDOWS-SQLITE-IMPORT-001).** The TypeScript client copied every
SQLite image chunk through the version-guarded upsert, filled built-in FTS5
projections from triggers one row at a time and maintained every index row by
row. On Windows 10 browsers a 36,746-row codes image took 2,391 ms of writing
and 586 ms of commits, and an 87,267-row relations image 2,151 ms and
1,240 ms. A chunk whose rows the table holds none of, and that replays no
local write, now copies with plain inserts; the table's built-in FTS5
projections take its rows in three set statements after the copy, their
insert triggers dropped and recreated in the same transaction; and when the
table held no row at the start of the image, a chunk with at least as many
rows as the table builds the non-unique declared indexes after the copy.
Unique indexes check every row as before. A chunk that holds any key of the
table takes the upsert as before. On `bench/src/image-range-lane.ts --diego
--small-rows` with the renderer slowed tenfold and every flush held 30 ms
longer, a 39,806-row codes image imports in 2,171 to 2,262 ms against 3,002
to 3,092 ms, an 87,267-row relations image in 2,366 to 2,373 ms against 3,107
to 3,209 ms, and the whole import in 8.7 to 9.3 s against 11.0 to 11.3 s.
FTS5 tokenizing (about 600 ms) and one durable commit (300 to 400 ms) per
codes image remain. Chunk sizes, commit counts and the first committed chunk
are unchanged. SPEC §5.3 states the rule with a DECISION note. Tests:
`packages/web-client/test/indexes.test.ts` (a first page into an empty table
copies with plain inserts and rebuilds only its non-unique index; a chunk that
holds a key of the table takes the upsert), both failing on 0.109.5, and (a
chunk cut mid-copy leaves the committed prefix whole after a reopen, and the
import resumes), plus `packages/web-client/test/fts.test.ts` (an image into
an empty table with integer keys fills the projection by set statements).

No public Rust item changes.

**Upgrading.** A custom `ServerStorage` implements
`boundScopedRows(partition, { table, scopeFilter, limit })`. It returns the
fewest row-scope entries any variable of `scopeFilter` holds for its values,
counted up to `limit` (0 when a variable holds none or has no values), so it
never exceeds `limit` and never falls below `min(countScopedRows(...),
limit)`. It reads the scope index only, at most `limit` entries per variable.
`PostgresServerStorage`, `SqliteServerStorage` and `D1ServerStorage`
implement it, and a subclass of one of them inherits it. Nothing else to do.

## 0.109.5 release notes

The TypeScript client's `syncUntilIdle` round bound restarted when the round
applied segment rows or received a socket chunk, and not when a segment
download received bytes (SYNCULAR-IDLE-TIMEOUT-DOWNLOAD-PROGRESS-001). A
browser on a link of about 270 KB/s downloading a 27 to 36 MB catalogue image
received 16.4 MB in 60 s and was cut at 60,012 ms with `sync.idle_timeout`;
the next round downloaded the image again from the start. Every `onProgress`
report of a segment download, inline or prefetched, through a
`SegmentDownloader` or its `fetchUrl`, now restarts the bound. A download
that receives nothing for `timeoutMs` still aborts with `sync.idle_timeout`.
SPEC §7.8 states the rule with a DECISION note. The Rust client already
restarted its bound on every socket read of a segment download. Tests:
`packages/web-client/test/idle-deadline.test.ts` (received segment bytes
restart the round bound), where a 300-row image that arrives in four chunks
600 ms apart under a 1,000 ms bound fails with `sync.idle_timeout` on 0.109.4
and completes now, and (a segment download silent for the bound fails with
sync.idle_timeout).

No public Rust item changes.

**Upgrading.** Nothing to do. A custom `SegmentDownloader` keeps a long
download alive by calling the request's `onProgress` as bytes arrive; one
that reports only at the end is still cut after `timeoutMs`.

## 0.109.4 release notes

At the start of a table, the server read its first rows page
(`limitSnapshotRows + 1` rows, the §5.3 eligibility probe) before it looked
up a stored image, and discarded those rows when the image answered
(SYNCULAR-TABLE-START-IMAGE-SCAN-001). A production server on warm stored
images spent 770 to 1,739 ms handling a cold pull. A fresh bootstrap already
counts each table's rows for `UNIT_EXTENT`; a table counted past one rows
page now looks up the stored image first and reads none of its rows when the
image holds more than one rows page. A table counted within one rows page
costs no lookup, as before, and reads its first page after the count instead
of beside it. A resumed section that reaches a new table holds no per-table
count and keeps the probe-first order. Frames are unchanged, and no
statement is added: on PGlite a cold pull of a published 3,000-row image runs
11 statements instead of 12. The selectivity probe and the count's own
statements stay, so a pull whose time goes to the count gains less. Tests:
`packages/server/test/bootstrap.test.ts` (a client reusing stored range
images reads only the rows tail after them), which counts 2 row scans on
0.109.3 and 1 (the tail) now, and `packages/server/test/image-publishing.test.ts`
(the §5.3 reuse lookup runs only for a snapshot past one rows page), where
two cold pulls of a published image read no rows on PostgreSQL. The Rust
authority serves inline rows only and has no image lane.

No public Rust item changes.

**Upgrading.** Nothing to do.

## 0.109.3 release notes

**The Rust client rebuilds only the overlay that intent names
(SYNCULAR-SCHEMA-RESET-OVERLAY-001).** At a schema bump, and at a
same-version open with one pending, retained or acknowledged write, the Rust
client rebuilt the optimistic overlay of every table: it deleted each visible
table, copied it back from `_syncular_base_*` and refilled every FTS5
projection, inside `SyncClient::open_path`. On a 420 MiB replica with 67,372
catalogue codes, 67,372 FTS rows and 87,267 relation edges, a bump that kept
140 of 142 tables took 2,188 ms and a reopen with one pending write on one
table took 2,426 ms, against 48 ms for a plain reopen. The open and the reset
now rebuild exactly the tables that the outbox, retained failed commits and
acknowledged rows name. A kept table without such writes already shows its
base rows, and a table the reset recreated is empty in both halves, so
neither is copied and no FTS projection of them is refilled. A pending commit
the open or the send-time prepass drops rebuilds the tables it touched
instead of the whole replica. SPEC §7.1 states the rule. Test:
`rust/crates/client/src/client/units_tests.rs` (an open rebuilds the overlay
of the tables intent names only), which fails on 0.109.2: a reopen with one
pending `notes` write copies `tasks` and `notes`. The TypeScript client
already replayed only the tables with intent.

**Restricted units prove coverage of their kept tables
(SYNCULAR-RESTRICT-COVERAGE-001).** A unit that covers a changed and an
unchanged table takes a restriction at a bump and bootstraps only the changed
table, keeping its other rows complete through its kept cursor. Both client
cores reported its window coverage `pending` for every table until the
restricted bootstrap finished, so a query over a kept table, such as an app's
workspace gate, waited for a sync round that downloaded nothing, and could not
complete offline after an app update. Coverage now counts an active unit with
a persisted echo as complete for a table its restriction excludes; tables in
the restriction stay `pending` until their bootstrap completes. SPEC §7.5
carries the rule and a DECISION note, and §7.4.3 links it. Tests: the
conformance scenario `schema-bump/restricted-unit-bootstraps-changed-tables-only`
now reads coverage right after the bump on every pairing (red on 0.109.2), and
`units_tests.rs` (a restricted unit owns and completes the tables outside its
restriction).

No public Rust item changes.

**Upgrading.** Nothing to do. After the upgrade, a query over a table that a
bump kept reads `complete` before the first sync round when its unit holds a
restriction; an app that waited for `upgrading` to clear before reading kept
tables can drop that wait.

## 0.109.2 release notes

A PostgreSQL transaction pinned by `prepareReadTransaction` read
`max_commit_seq` from `sync_partitions` again for every
`tx.queryAuthoritative`, although its `REPEATABLE READ READ ONLY` snapshot
holds one value (SYNCULAR-SNAPSHOT-MAX-COMMIT-SEQ-001). A maintenance job that
ran 7 registered queries in one pinned transaction sent 7 identical cursor
reads over the connection. The pinned transaction now reads the cursor once,
with its first registered query, and concurrent queries share that read. An
unpinned transaction reads committed state per statement and still reads the
cursor beside each query; a transaction that holds the partition lock still
reads none. SQLite reads the cursor in process, and D1 sends it in the
query's own batch, so both are unchanged. Test:
`packages/server/test/push-round-trips.test.ts` (a pinned read snapshot reads
the cursor once for all its registered queries), which counts 4 cursor reads
for 4 queries on 0.109.1 and 1 on 0.109.2.

No public Rust item changes.

**Upgrading.** Nothing to do. A host that pins its read transaction by sending
`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY` on the connection
itself gets one cursor read per query; call `prepareReadTransaction(tx,
schema.version)` or `tx.pinSnapshot()` instead.

## 0.109.1 release notes

In 0.109.0 a window claim whose first `windowState` read rejected scheduled
itself again in the same turn, without end (SYNCULAR-WINDOW-FLUSH-SPIN-001).
The read of the units the core held before the group's first edit had moved
ahead of the loop that clears the group's pending request, so the request
survived the rejection and the group ran again at once. A worker handle
refuses `windowState` with `client.security_preflight_required` until
`activateSecurity()`, so an app that claimed a window during the security
preflight kept a browser tab above 100 percent CPU, read the window state on
every microtask and added one activation callback per pass. The client now
clears the request before that read. A refused read waits for activation and
runs once more then; another failure rejects the claim's `ready` once, and the
next claim reads again. Window claims of one page task still commit together.
Tests: `packages/web-client/test/reactive-store.test.ts` (a claim whose window
state read the gate refused reads once and again on activation; a claim whose
window state read failed rejects once and the next claim reads again), which
hang on 0.109.0.

No public Rust item changes.

**Upgrading.** Nothing to do.

## 0.109.0 release notes

### Bootstrap extent counts follow the narrowest variable

`countScopedRows` ran the scan's selectivity probe, dropped its pick and read
every filter variable's whole scope-index range, so a small release under a
broad availability and content set paid for both broad ranges on every fresh
bootstrap pin (SYNCULAR-COUNT-SCOPED-ROWS-VARIABLE-001). The count now takes
the seek variable. While that variable holds fewer than 4,096 entries for its
values, the count reads its range and looks each candidate up in every other
variable by the full primary key; from 4,096 on it reads one range per
variable as before, because a lookup per candidate costs more at that size
(174,000 lookups took 400 ms against 70 ms for the ranges on PostgreSQL 17).
The probe starts at 1,024 entries instead of 64, and a scan and a count of one
filter that start together share one probe. On PostgreSQL 17, with a fresh
storage per count as on a per-request host:

| Filter | Entries per variable | 0.108.2 | 0.109.0 |
|---|---|---|---|
| A small release's relations | 233 against 87,300 and 87,500 | 36.5 ms, 3 statements | 1.3 ms, 2 statements |
| A small release's codes | 1,000 against 140,000 and 150,000 | 63.4 ms, 4 statements | 6.5 ms, 2 statements |
| A release's codes | 7,000 against 140,000 and 150,000 | 61.8 ms, 6 statements | 58.0 ms, 4 statements |
| A large release's codes | 87,000 against 140,000 and 150,000 | 140.6 ms, 8 statements | 103.9 ms, 6 statements |
| A large release's relations | 87,267 against 87,300 and 87,500 | 71.9 ms, 8 statements | 72.4 ms, 6 statements |

Repeated runs of one version varied by up to 25 percent. Tests:
`packages/server/test/postgres-explain.test.ts` (the extent count looks up a
narrow seek range and reads broad ones once, checking which plan ran) and
`packages/server/test/storage-query.test.ts` (a scan and a count of one filter
started together share one probe). The Rust local authority already counts
from its seek column and is unchanged.

[Server storage reference](https://syncular.dev/server-storage-reference/)

### Stored range images answer a pull without row reads

From a table's second range image on, and at a resumed position on the image
lane, the pull read a 1,001-row page before it looked up the stored range
image and discarded the page on a hit (SYNCULAR-IMAGE-REUSE-SKIP-SCAN-001).
It now looks the image up first; an image holding more than one rows page
answers the position, and no row is read. The first range of a table keeps
its probe-first order, so a table on the rows lane costs no store lookup
(SPEC §5.3). A second client bootstrapping a stored 120-row table in range images
read 10 rows pages and now reads 2: the first range's probe and the
rows tail. Test: `packages/server/test/bootstrap.test.ts` (a client reusing
stored range images reads rows only at the start of the table), which fails
on 0.108.2.

The extent count still runs for a bootstrap that stored images serve. The
`UNIT_EXTENT` frame precedes the unit's segments and counts every covered
table, so deriving it from image records would look up every range of every
table before the first frame and fall back to the count whenever one range is
missing; the count above reads the narrow range instead.

[Publishing images](https://syncular.dev/concepts-bootstrap/#publishing-images-from-another-host)

### Window claims of one page task commit once

On a cold browser sign-in a web app mounted 11 retained windows and query
coverage claims within 6 ms, and the OPFS worker committed each widen in its
own SQLite transaction: about 48 ms per commit, 526 ms before the first
`POST /sync` (SYNCULAR-SET-WINDOW-COALESCE-001). The reactive store now issues
the window edits of one page task together, the worker handle sends that
task's `setWindow` calls as one message, and the worker commits their widens
in one transaction. Each call keeps its own savepoint, revision and change
batch, published after the COMMIT, so a call that fails registers none of its
values and the other calls keep theirs; a failed COMMIT rejects every call of
the message (SPEC §7.8). A multi-tab follower's calls still reach the leader
one by one, and claims spread over several page tasks commit once per task.
Native handles go to the Rust core, which commits the same 11 widens in about
25 ms. Tests: `packages/web-client/test/worker-rpc.test.ts` (window claims of
one turn commit in one worker transaction: 10 commits on 0.108.2, 1 now; window
edits of a batch that fails to commit all reject and register nothing).

[Windowing](https://syncular.dev/concepts-windowing/)

### A rows segment no longer holds back an image download

The TypeScript client counted every held segment body against its two-image
memory bound and topped up its download window before it took the applied
body out, so in a pull of image, image, rows, image and image segments the
fourth started only once the rows segment applied; a web app's pull
downloaded nothing for 1,995 ms (SYNCULAR-SEGMENT-PREFETCH-ORDER-001). The
client now starts an image while it holds fewer than two image bodies,
counting the one it applies, and rows bodies count only against the
eight-body window. The fourth image downloads while the second applies; the
client still holds at most two image bodies (SPEC §5.3). The Rust client
downloads one segment at a time and is unchanged. Test:
`packages/web-client/test/bootstrap.test.ts` (a rows body does not hold back
the next image download), which fails on 0.108.2.

[Parallel downloads](https://syncular.dev/concepts-bootstrap/#parallel-downloads)

Bundles: the client lane is 169,028 B (+213) and the worker lane 190,481 B
(+425); the ceilings are unchanged.

No public Rust item changes.

**Upgrading.**

- `countRowsSql`, exported from `@syncular/server`, binds the seek variable
  and its values next to the filter: PostgreSQL records are
  `{i, tbl, var, vals, vars}`, and SQLite binds
  `[partition, tbl, var, vals, vars]`. A custom storage that calls it passes
  the variable it seeks in `scanRows`.
- The worker protocol's `call` message carries `calls`, an array of calls,
  and the exported type `WorkerCallMessage` is renamed `WorkerCall` without
  its `t` field. Only a hand-written worker fake sees it.

Nothing else to do.

## 0.108.2 release notes

A follower tab whose `activateSecurity()` was in flight when the leader tab
reloaded or closed rejected with `client.leader_handover`, so an app that
opens a second tab behind `securityPreflight: true` failed its startup when
the first tab reloaded (SYNCULAR-HANDOVER-ACTIVATE-SECURITY-001). The next
leader opens the durable preflight with no owner, and the follower's earlier
`beginSecurityPreflight()` had run on the departed core only. The follower
handle now calls `beginSecurityPreflight()` on the next core and then
`activateSecurity()`, so the tab owns that preflight before it releases it. A
preflight another tab owns on the next core still refuses with
`client.security_preflight_owned` (SPEC §7.1). Test:
`packages/web-client/test/multi-tab.test.ts` (a follower whose activation
outlives the leader activates promoted, and rebound), which fails on 0.108.1.
The Tauri and native hosts have one owner per client and no handover.

No public Rust item changes.

**Upgrading.** Nothing to do. An app that caught `client.leader_handover`
around `activateSecurity()` and re-entered the preflight itself can drop that
handling.

## 0.108.1 release notes

The segment download endpoint read the segment store before it checked the
`X-Syncular-Scopes` header, so a malformed header answered 403
`sync.forbidden` for an absent segment and 400 `sync.invalid_request` for a
stored one in the caller's partition and epoch, which still told the two apart
after 0.108.0 (SYNCULAR-SEGMENT-EXISTENCE-HEADER-001). The server now checks
the header first on the buffered and the streaming path, and a malformed
header answers 400 `sync.invalid_request` for both (SPEC §5.5). Test:
`packages/server/test/segment-download.test.ts` (a malformed scopes header
answers alike for a stored and an absent segment). The Rust authority serves
no segment endpoint.

No public Rust item changes.

**Upgrading.** Nothing to do. A request with a malformed `X-Syncular-Scopes`
header for an absent segment now answers 400 `sync.invalid_request` instead
of 403 `sync.forbidden`.

## 0.108.0 release notes

The segment download endpoint answered 404 `sync.not_found` for an unknown
digest and 403 `sync.forbidden` for a stored segment the caller may not read,
so an authenticated actor could test whether a digest names stored content
(SYNCULAR-SEGMENT-EXISTENCE-001). Every refusal before the caller's grant is
established now answers 403 `sync.forbidden` with the message
`segment not authorized (§5.5)`: an unknown digest, a segment whose
publications lie in another partition or log epoch, a digest mismatch, a
revoked scope and a resolver failure. The buffered and the streaming path
share the check. SPEC §5.5 already has both clients skip a segment refused
with `sync.forbidden` without failing the round and settle its unit in the
next round. The conformance scenario
`scopes/segment-download-reauthorizes-every-time` asserts that a foreign and an
absent segment answer the same error (SPEC §5.5).

`diagnosticsSnapshot().lastRound.errorCode`, `SyncProgress.errorCode`, unit
reason codes and the lease error code now publish only a code of a protocol
family: `sync.`, `blob.`, `client.`, `operation.`, `presence.`, `realtime.`,
`transport.` or `storage.`. A host-defined code a server, proxy or host
transport answered, such as `patient.jane_doe`, becomes
`client.unknown_failure`; the error the call rejects with keeps the answered
code (SYNCULAR-DIAGNOSTIC-CODE-PRIVACY-001). The clients check the family
and not the suffix, so a server that puts text into a `sync.` code still
reaches these fields. Both clients change alike (SPEC §7.6).

The server replaces each U+0000 in a rejection message with U+FFFD before it
records or returns the result. PostgreSQL `JSONB` cannot store U+0000, so a
validator message that echoed client text failed the whole push there with
`22P05` while SQLite recorded the rejection (SYNCULAR-REJECTION-NUL-001,
SPEC §6.7).

`useRetainedWindow().error` now carries the failed attempt's
`SyncRoundFailedError` while one of the hook's units is incomplete, and returns
to `undefined` when the next attempt starts or the units complete, as a live
query's `error` does. A view that reads through a retained window no longer
needs a probe query to state a failed transfer
(SYNCULAR-RETAINED-WINDOW-FAILURE-001).

A follower tab whose `activateSecurity()` arrives after the leader's tab
released a shared preflight failed with `sync.invalid_request`, and two tabs
that opened together left one unable to open the replica until a reload. The
leader now answers such a call on an active client without a change, and the
keys the follower passes extend the keyring as `addEncryptionKeys` does. The
tab that owns a held preflight still alone releases it, and the leader's own
tab still activates only out of a preflight
(SYNCULAR-FOLLOWER-ACTIVATION-RACE-001, SPEC §7.1).

A follower whose leader lock request the browser rejects reports
`handle.leadership` as `waiting` with reason `leader-start-failed` and code
`client.worker_failed`, counted against the same three attempts as a failed
core start. A follower still bound to its leader returns to `follower` and
keeps serving calls. The rejection was unhandled before
(SYNCULAR-FOLLOWER-LOCK-REJECTION-001).

A progress snapshot equal field by field to the latest one keeps the latest
snapshot's identity and calls no listener, in both clients and across worker
and native bridges, so `useSyncProgress` renders no repeated progress
(SYNCULAR-PROGRESS-EQUAL-001, SPEC §7.7).

Three items of the batch did not reproduce on 0.107.4 and change nothing but
tests. `mutate()` and `patch()` already refuse a fraction in an integer column
in both clients (SYNCULAR-INTEGER-ENCODE-001). A reload whose first window
claim omits a held unit keeps the unit, its cursor and its rows for the later
claim, the SPEC §7.8 decision of 2026-11-17 (SYNCULAR-WINDOW-STARTUP-EVICT-001).
A round no longer fails with `client.encryption_key_missing`: since 0.73 both
clients seal such a row (SYNCULAR-DIAGNOSTICS-FAILURE-DETAILS-001).

No public Rust item changes signature. `ProgressObserver` subscribers receive
no callback for an equal snapshot; that is a behavior change of an existing
item and semver-compatible.

**Upgrading.**

- A host, proxy or test that matched `sync.not_found` or HTTP 404 for an
  unknown segment now sees 403 `sync.forbidden` with the message
  `segment not authorized (§5.5)`. A segment whose publication expired still
  answers 404 `sync.segment_expired` to a caller its grant authorizes.
  Tests: `packages/server/test/segment-download.test.ts` (an unknown segment
  is refused like a foreign one; a segment from another partition is refused
  like an unknown one; a rotated log epoch denies the descriptor minted under
  the old one), `packages/server-hono/src/index.test.ts` (GET /segments/:id
  refuses a foreign and an absent segment alike).
- Support displays that showed a host-defined round failure code from
  diagnostics or progress now show `client.unknown_failure`; read the code of
  the rejected call when the app needs it. Tests:
  `packages/web-client/test/diagnostics.test.ts` (publishes a protocol code
  and replaces a host code an HTTP server answered) and the Rust test
  `diagnostics_publish_a_protocol_code_and_replace_a_host_code`.
- A rejection message that contained U+0000 is now recorded and returned with
  U+FFFD on every backend. Test: `packages/server/test/write-validation.test.ts`
  (a NUL in a rejection message records the same rejection, SQLite and
  PGlite).
- Code that treated `useRetainedWindow().error` as a registration failure
  only now also receives `SyncRoundFailedError` for a failed transfer; branch
  on `instanceof SyncRoundFailedError` to tell them apart. Test:
  `packages/react/test/hooks.test.tsx` (a failed round surfaces as error while
  a retained unit is incomplete).
- A listener that counted progress events to detect activity receives no
  event for an equal snapshot. Tests: `packages/web-client/src/progress.test.ts`
  (an equal snapshot keeps its identity and notifies no one) and the Rust
  test `an_equal_update_notifies_no_one`.

## 0.107.5 release notes

`purgeLocalData` accepts a plan of up to 1,024 targets in the TypeScript and
Rust clients (SYNCULAR-PURGE-TARGET-LIMIT-001). Until 0.107.4 both refused
more than 64 targets with `sync.invalid_request`, so a directive over 12
workspaces of 17 tables (204 targets) had to be split across calls, and a
crash between two calls left the device partly purged. Every target of a plan
still runs in the one purge transaction with its receipt. The conformance
scenario `window/local-purge-carries-a-plan-of-1024-targets` purges 288 rows
through 1,024 targets in one call on every client and authority pairing, and
checks that a plan of 1,025 targets fails before it removes a row (SPEC
§7.3.4).

No public Rust item changes.

**Upgrading.** Nothing to do. A host that splits a plan into batches of 64
targets can pass the whole plan in one call. A selector holds up to 128
values, so one target per table can also name every workspace of a
directive.

## 0.107.4 release notes

The first page of a unit's SQLite image now commits 1,024 rows and then
continues at the chunk size its table reached, 65,536 rows when the client
knows none (SYNCULAR-IMAGE-IMPORT-FTS-AND-BATCH-001). Until 0.107.3 every
first page grew from 1,024 rows by doubling, so a client that loads a
catalogue one release unit at a time paid that ramp's commits once per unit,
and on a slow-flushing device each commit costs seconds.
`bench/src/image-range-lane.ts --diego --units 7` (67,302 codes with an FTS5
projection and 87,267 relations in 32 MiB range images, Chromium, OPFS, every
write held 6 ms and every flush 100 ms longer) imports in 25 commits and
66.3 s against 44 and 89.7 s; in one unit in 14 commits and 56.3 s against 21
and 65.3 s. The first committed chunk of an empty table still holds 1,024
rows and arrives after 1.9 s as before, and the longest wait of a local read
stays one image chunk. A chunk still holds at most 1,024 rows while local
writes to its table need replay. The TypeScript and Rust clients change
alike; the conformance scenario
`bootstrap/live-progress-intermediate-import-sqlite` now imports 4,097
rows and expects two revisions (SPEC §5.3).

The client keeps the triggers of a built-in FTS5 projection live while it
copies an image. Dropping them for the copy and rebuilding the index once
afterwards saved 5 % of the import, held every read for the 1.1 s rebuild,
and returned no search hit for the copied rows until then; the SPEC §5.3
decision of 2026-11-25 records the numbers.

No public Rust item changes.

**Upgrading.** Nothing to do. A replica written by an earlier release
imports with the new sizes on its next first page.

## 0.107.3 release notes

A schema bump that appends nullable columns to a table re-encoded the table's
stored rows under the new columns but left its logged changes in
`sync_changes` in the previous layout. The live section and the schema window
decode logged payloads under the current columns, so a client upgrading
across the bump (its kept tables at the old replica cursor, the bumped table
in `RESTRICT`) and a schema-window client at the previous version both failed
with `sync.invalid_request` (`truncated input`) on the first pre-bump change
of the table, every round, without advancing their cursor
(SYNCULAR-SERVER-CHANGE-LOG-SCHEMA-MIGRATION-001).

The SQLite and PostgreSQL storages now re-encode the logged changes of every
table that appended columns in the upgrade transaction, after its rows; D1
does it in its rewrite phase, up to 32 changes per batch. A change at or below the
table's horizon is never served and keeps its bytes, so a table healed as
below takes later column appends cleanly. The Rust authority already
re-encoded both. The conformance scenario
`schema-bump/appended-column-serves-pre-bump-changes` holds the server to it
with a restricted client at the new version and a schema-window client at the
previous one; the storage test runs on SQLite, PostgreSQL and D1 (SPEC §2.4,
schema upgrade writer fence).

A restricted bootstrap still scans its restricted tables from the kept cursor:
the scan re-delivers the changes up to the pin and the version guard skips
them (SPEC §4.7). That scan is not changed.

**Upgrading.**

- A bump that runs on 0.107.3 or later needs nothing.
- A database already bumped by 0.107.2 or earlier holds the old-layout
  changes and the new marker, so 0.107.3 does not rewrite it. For each table
  whose columns grew in such a bump, while the log still held changes of the
  table logged before it, give the table a table horizon once, with every
  writer stopped (PostgreSQL, SQLite and D1 accept the same statements; replace
  `docs` with the table name):

  ```sql
  UPDATE sync_partitions SET max_commit_seq = max_commit_seq + 1;
  INSERT INTO sync_table_horizons(partition, tbl, commit_seq)
    SELECT partition, 'docs', max_commit_seq FROM sync_partitions
    ON CONFLICT(partition, tbl) DO UPDATE SET commit_seq = excluded.commit_seq;
  ```

  The live section then serves the table only above the horizon. A unit over
  the table whose cursor lies below it is answered `reset` with
  `sync.cursor_expired` and bootstraps again (SPEC §4.6), which also frees a
  client stuck on the old-layout change. Pruning removes the old changes
  later.
- The wire, the client packages and the storage schema do not change.

## 0.107.2 release notes

The server authorized a blob download with the write-path check (§3.4): a
referencing row passed only when the actor held a write set of its table. On
a table with `scopes: ['workspace:{workspace_id}',
'sieve-read:{sieve_read_facility_id}']` and `writeScopeVariables:
['workspace_id']`, an actor allowed only `sieve_read_facility_id: ['host']`
pulled the row and its `blob_ref` and then got `blob.forbidden` from
`fetchBlob` (SYNCULAR-BLOB-READ-SCOPE-001).

A download now passes when the actor may pull a referencing row: some unit on
one of the row's declared variables, requesting the row's stored value, is
active under §3.2 and its effective scopes match the row (SPEC §5.9.5). The
conformance scenario `blobs/read-only-scope-fetches-pulled-row-blob` holds
the server to it with both client cores; the server test runs it on SQLite and
PostgreSQL.

**Upgrading.**

- A read-only scope downloads the blobs of the rows it pulls. An app that
  added the read-only variable as a second write set only to admit those
  downloads can drop that set, and the commit validator that refused the
  writes it allowed.
- The §3.2 wildcard fence now applies to downloads. An actor allowed `'*'` on
  the owner variable and a list on another declared variable downloads only
  the blobs of rows inside that list, as a pull delivers only those rows.
  Before, the write check admitted every row of the owner variable.
- The wire, the storage schema and the client packages do not change.

## 0.107.1 release notes

The TypeScript server keyed the live scan of every unit on its alphabetically
first scope variable. Units that share that variable's value, such as every
catalogue unit `{ catalogue_availability: 'offered', catalogue_content_set_id,
catalogue_content_release_id }`, shared one key, so one commit that expired a
release (188,831 deletes, 21.16 MiB of row ids and scopes) passed
`maxLiveSectionBytes` for every replica, including replicas that hold no unit
of that release. A live unit named oversized then reset the whole live section,
and every live unit of the replica, workspace units included, bootstrapped
again (SYNCULAR-LIVE-WINDOW-SELECTIVE-KEY-001).

Each unit now seeks the change log by the scope variable whose value has the
fewest entries in `sync_change_scopes`, picked by the capped probe
`scanRows` already uses and memoized per scope map, and the storage sizes a
change for a unit only when its scopes carry the unit's whole scope map. A
commit past the budget resets only the units it reaches, each with
`SUB_START.status = reset` and `sync.cursor_expired`, and the live section
stays `active` for the other units. A replica that holds no reached unit
reads the commit as any other commit outside its units. The Rust authority
applies no live byte budget and matches every unit's whole scope map already;
it does not change. The conformance scenarios
`units/oversized-commit-resets-the-units-it-reaches` and
`units/oversized-commit-spares-units-sharing-a-variable` hold the server to
it with both client cores (SPEC §4.6, live byte budget).

**Upgrading.**

- A live unit that an oversized commit reaches gets a unit reset instead of
  `LIVE_START.status = reset`. Clients already handle a live unit answered
  `reset` (a re-keyed table resets live units the same way), so clients of
  any supported version need no change. The SSP2 wire, the storage schema and
  the client packages do not change.

## 0.107.0 release notes

On a shared Worker replica, any tab's `activateSecurity()` released the
security preflight another tab had entered. A tab that needs a quarantine
across tabs, such as a rights-loss check, could not keep the gate closed while
a second tab activated after its own startup. The leader's core now records the
tab that owns the preflight: the tab whose handle started the core with
`securityPreflight: true`, or the tab whose `beginSecurityPreflight()` closed
an open gate or entered a preflight without an owner. Another tab's
`beginSecurityPreflight()` enters the same gate and leaves the owner as it is,
and its `activateSecurity()` fails with the
new non-retryable code `client.security_preflight_owned` (details
`{ method }`) while the gate stays closed. When the owner tab closes or
crashes, the preflight stays closed until a tab calls
`beginSecurityPreflight()`, which makes it the owner, and then activates
(SYNCULAR-FOLLOWER-PREFLIGHT-ACTIVATION-001; SPEC §5.11, §7.1).

A handle that opened with `securityPreflight: true` as a follower failed to
open with `client.leader_handover` when the leader tab closed before it
answered the follower's `beginSecurityPreflight`. The call now runs again on
the next core, the tab's own after it promotes or the next leader's after it
binds, so the handle opens in preflight and owns it
(SYNCULAR-FOLLOWER-PREFLIGHT-HANDOVER-001; SPEC §7.1).

The preflight is now replica state in both cores. The TypeScript client kept
it in memory only, so a quarantine reopened when the leader tab closed or
crashed: the promoted tab started its core in the lifecycle its own
`securityPreflight` named. Entering preflight now writes the meta record
`securityPreflightPending`, and `activateSecurity` deletes it. A client that
opens a replica holding it starts in preflight whatever its configuration
requests and installs no configured keyring; keys install only through
`activateSecurity`. The Rust core already kept the record, but its `create`
command refused a create without `securityPreflight: true` over such a replica
with `client.security_preflight_required`. It now opens that create in
preflight, as the TypeScript client does, and every `create` answers
`{ state }` with the lifecycle it opened in; the Tauri and React Native
bridges adopt it. The conformance scenario
`encryption/preflight-survives-recreation` holds both cores to it (SPEC
§5.11, durable preflight).

The Tauri plugin was not affected: it refuses `activateSecurity` and
`beginSecurityPreflight` from webviews on a host-created client with
`client.host_owned`, and a webview-created client serves only the webview
that created it. The SSP2 wire does not change.

**Upgrading.**

- `activateSecurity()` from a tab that does not own the shared preflight
  fails with `client.security_preflight_owned` instead of releasing the gate.
  A tab that waited for its own activation to open the replica waits for a
  status with `securityLifecycle: 'active'` instead, or enters the preflight
  with `beginSecurityPreflight()` once the owner tab has closed.
- A TypeScript client that opens a replica left in preflight starts in
  preflight even when its configuration omits `securityPreflight`, and holds
  no configured keyring until `activateSecurity`. Replicas from 0.106.1 and
  earlier hold no record and open as configured.
- A native `create` over a replica in preflight succeeds in preflight instead
  of failing with `client.security_preflight_required`; a host that retried
  with `securityPreflight: true` no longer needs to. Its reply is
  `{ state }` instead of `{}`.
- `MULTI_TAB_PROTOCOL_VERSION` moves from 15 to 16. A tab still running an
  older build reports `leader-incompatible` and must reload. The replica
  storage, the server and the SSP2 wire do not change.

## 0.106.1 release notes

The TypeScript client left a drained commit's local values in a row for good
when a pull or realtime delta delivered the commit's change, and a newer write
to the same row, before the commit's `applied` or `cached` acknowledgement
arrived. This happens when the acknowledgement is lost and the commit is
resent after a pull. The drain kept no acknowledged intent for the delivered
row, but it also never removed the commit's layer, so the row showed the
commit's values at the newer version until another write. A later pending edit
of the row took those values as its before-image: a rejection without
`retainFailedCommits` rolled the row back to them, and with
`retainFailedCommits` the retained `serverRow` named them and
`resolved_keep_server` restored them. The acknowledgement now returns the row
to the delivered server row, re-takes the before-images of later pending
commits on it and replays them, in the transaction that drains the commit. An
acknowledgement whose rows were not delivered yet still reconciles nothing
(SYNCULAR-ACK-ALREADY-DELIVERED-OVERLAY-001; SPEC §7.1). The Rust core rebuilds
drained rows from its server base and was not affected; the conformance
scenarios `conflict/ack-after-delivery-restores-the-delivered-row-*` now hold
both cores to it.

Upgrading: no API or schema change. A row an earlier version already left stale keeps those values until the server delivers that row again; 0.106.1 prevents new cases and repairs none.

## 0.106.0 release notes

An `authority query` may read encrypted columns, `bytes` columns and, on a
table with an encrypted column, `_sync_sealed_key`, the marker that names the
missing key of a sealed row. Those are protected columns: a request whose
query reads one runs only while the security lifecycle is active, and in
preflight it fails the call with `client.security_preflight_required` and the
details `{ query }`. Both cores check the lifecycle inside the read
transaction on the serialized owner, so `beginSecurityPreflight` closes
protected reads before the next read. A query over plain columns runs in
preflight and while active as before. An app needs one accepted revision of an
encrypted name and a binary seal before it signs, and has to tell pending,
retained and acknowledged-not-pulled intent apart
(SYNCULAR-ACCEPTED-PROTECTED-READ-001; SPEC §5.11, SYQL §13.3).

Every authority result carries `intent`: each row of the query's read tables
with local intent as `{ table, rowId, kind }`, sorted by table and row id, at
the revision of the rows and coverage. It includes rows the result omits, so a
pending creation, a pending delete or an edit that moves a row out of the
filter or the join is always visible. `kind` is `retained`, `acknowledged` or
`pending`, in that order of precedence. A `bytes` column reads as bytes from
the accepted base in both cores; the Rust core failed such a read with
`sync.local_corrupt` before.

The TypeScript client also keeps the sealed state of a retained or
acknowledged base: restoring that base kept its values and dropped
`_sync_sealed_key`, so the visible row came back unsealed with NULL encrypted
columns. The base now keeps the sealed state of the delivery that wrote it,
and the reveal opens it with the visible rows, as the Rust core already did.

A pending write queued before its row arrived sealed no longer breaks the
round. The TypeScript client replayed it over the sealed row and failed the
round with `sync.local_corrupt` when an encrypted column was `NOT NULL`; with
a nullable column, and in the Rust core always, the replay cleared
`_sync_sealed_key`, so the row read unsealed and accepted writes over
ciphertext the device could not see. Both cores now keep the row sealed,
overlay the write's non-encrypted columns and leave the encrypted columns
NULL; the write itself goes to the server unchanged
(SYNCULAR-SEALED-REPLAY-NOTNULL-001; SPEC §5.11).

**Upgrading.**

- A declaration that reads an encrypted column, a `bytes` column or
  `_sync_sealed_key` was refused with `client.authority_read_forbidden` and is
  accepted now; `blob_ref`, `_sync_sealed` and internal columns stay
  refused, and so does `_sync_sealed_key` on a table without an encrypted
  column. `SYQL6009_INVALID_AUTHORITY_QUERY` follows the same rule.
- A preflight read of such a declaration fails with
  `client.security_preflight_required`; call `activateSecurity` first. Plain
  declarations are unaffected.
- On Tauri the `authority_columns` ceiling must name every protected column a
  declaration reads; `create` refuses the declaration with `reason: "ceiling"`
  otherwise.
- Each result has a new `intent` array. In Rust, `AuthorityQueryResult` gains
  the public field `intent: Vec<AuthorityIntent>` and the new public struct
  `AuthorityIntent { table, row_id, kind }` serializes as
  `{ table, rowId, kind }`; code that builds `AuthorityQueryResult` with a
  struct literal must set it.
- The multi-tab protocol moves to 15, because the forwarded
  `authorityRead` result gains `intent`. A 0.105.x tab and a 0.106.0 tab
  refuse each other's link until every tab runs 0.106.0; the older tabs stay
  `blocked` with reason `leader-incompatible` until they reload. Reload older
  tabs after deploying.
- The TypeScript client adds a `sealed` column to `_syncular_failed_rows`
  when it opens a replica an older version wrote; its retained and
  acknowledged rows keep their bases and read with a NULL marker.

## 0.105.13 release notes

`purgeLocalData` now moves every unit that held a purged row back to catching
up with cursor `-1`, in the purge transaction, in both cores. Before, the
purge deleted the rows and left the unit at its cursor, so the unit's query
coverage stayed `complete` over rows the replica no longer had, and after
fresh authorization the server held the rows while the device had none and
never asked for them again. An app reported it after a key-loss purge of
one table during security preflight (SYNCULAR-PURGE-UNIT-REFILL-001; SPEC
§7.3.4, the §3.3 rule for a revoked scope that turns active again). The purge
itself sends no request: the unit bootstraps on the next authorized round,
and its coverage reports `pending` until then. A unit whose effective scopes
match none of the purged rows keeps its cursor, and a projection target moves
no unit. Other units, their rows, pending commits and the outcome journal are
unchanged. `rebootstrapLocalData` is not involved.

**Upgrading.** No API changes. The first open of a replica that applied a
purge with 0.105.12 or earlier moves every active unit covering a table any
recorded purge targeted back to catching up, once, and records the repair as
`localPurgeRepair:refill`; the next sync downloads those units again. A
selector on a scope column limits the repair to the units whose values it
names; a target with no scope-column selector moves every covering unit of
its table, so some units download rows they still hold. Revoked and released
units stay closed, and rows, pending commits and outcomes are kept. A unit
that still covers rows you mean to withdraw for good must be released or
gated before the purge, as before.

## 0.105.12 release notes

0.105.11 counted a batch that changes conflicts, rejections or outcomes as a
local write only when it also changed a table a query reads. When the restored
row arrived in a table-only batch during an import and the resolved outcome in
a later batch of its own, the query still deferred the row, the outcome batch
matched no query, and `useCommitOutcomes` dropped the conflict while the query
showed the local row. Such a local batch now ends the deferral of every
observation, like a batch that names a window value. A web app's nine mounted
cases on the real store (resolve and dismiss, combined and separate batches,
with and without a running import, and a rejection) pass on 0.105.12; on
0.105.11 the two separate-batch import cases fail, on 0.105.10 all four import
cases (SYNCULAR-OUTCOME-QUERY-HANDOFF-001; SPEC §7.8). No API changes.

## 0.105.11 release notes

A change batch that changes conflicts, rejections or commit outcomes now counts
as a local write for the reactive store's import rule. While a sync attempt
imports, a live query does not read again for batches without status, because
the import writes rows of units that are still bootstrapping. A keep-server
resolution restores the server row in such a batch, so a query deferred it and
kept the local row until the import ended, while `useCommitOutcomes` (ordered
after the query reads in flight since 0.105.10) found no read to wait for and
dropped the conflict. A web app's mounted tests on the real 0.105.10 store
fail in all four of its planning variants when a statusless resolution arrives
while progress reports a running import, and pass on 0.105.11
(SYNCULAR-OUTCOME-QUERY-HANDOFF-001, follow-up; SPEC §7.8). The app's real
worker trace of the same flow had finished its import before the click and
showed the correct order, so this change is not yet proven to explain every
earlier failure of that flow. No API changes.

## 0.105.10 release notes

Conflict and commit-outcome observers of the reactive store (`useConflicts`,
`useCommitOutcomes`) now read after the query reads of the same change, the
order window observers keep since 0.105.8. `resolveCommitOutcome` with
`resolved_keep_server` restores the server row and resolves the outcome in one
change; the store read the journal at once, so an outcome list could drop the
conflict while a subscribed query still showed the local row. A web app's
plan showed its own 09:00 entry for 116 ms after the resolution before the
query answered with the winning 09:05 (SPEC §7.8). An app that marks an outcome
resolved from the value `resolveCommitOutcome` returns bypasses this order;
read the resolution from `useCommitOutcomes` instead. No API changes.

## 0.105.9 release notes

Image import no longer shrinks its transactions to 1,024 rows when write time
does not fall with the row count. In the rollback journal, a transaction copies
each page it changes into the journal once, so a transaction into a table with
secondary indexes over spread keys journals most of their pages whatever its
size. A web app's production catalogue on 0.105.8, with every storage write
held 2 ms and every flush 50 ms longer, wrote for 3.1 to 3.3 s in chunks of
3,860, 1,931 and 1,024 rows of its last 42,752-row relations image (335 to
370 journal pages each, no cache spill), and the sizer shrank it to 33
transactions with 131.4 s of writing and 55.7 s of `COMMIT`
(SYNCULAR-BROWSER-IMPORT-TAIL-001, follow-up). Both cores now split a chunk's
write time into a per-row and a fixed part from the two latest chunks whose
row counts differ by at least half the smaller, and size the next chunk to the
rows whose per-row time fills the larger of 250 ms, the previous `COMMIT` and
the fixed part (SPEC §5.3). The second chunk of an image doubles, so a split
exists. When write time is all per row, the sizes equal 0.105.8's. A
transaction that amortizes a large fixed cost runs longer, so a local read
during such an import waits up to about its fixed cost, its per-row time and
its commit. No API changes.

## 0.105.8 release notes

A window observer now also waits for query reads of rows that earlier changes
wrote. 0.105.7 ordered the window read after the reads that the completing
change itself started. During an import the client writes rows in table
changes and defers the query reads behind the import, and the unit completes
in a later change that names only the window. That change matched no query,
so the window still read first: a web app rendered 160 of 162 relations for
about 120 ms (SYNCULAR-QUERY-WINDOW-HANDOFF-001, reopened). A change to a
window now starts the deferred reads, and the window waits until every query
read in flight has answered at that change's revision or stopped (SPEC §7.8).
No API changes.

## 0.105.7 release notes

`useWindow` and every other window observer of the reactive store now report
a unit complete only after the queries that the same change made read again
have answered. The store read both at once, and the window read could answer
first: a query without coverage still held its answer from before the unit's
rows arrived while the window already said complete. A web app that took
relation rows from a server answer until the relation window completed
rendered `ready` with zero rows in between (SYNCULAR-QUERY-WINDOW-HANDOFF-001).
Its reproduction, which holds the query answers after the change, fails on
0.105.6 and passes on 0.105.7 (SPEC §7.8). A slow query read now delays the
window state of the same change by that read. No API changes.

## 0.105.6 release notes

An image import now commits less often when its commits are slow. Both cores
sized each chunk from its write time alone, while the replica's page and
journal writes happen inside `COMMIT` (the 64 MiB page cache holds them until
then). On storage with slow writes a chunk therefore stayed near 1,024 rows
and the import paid for many slow commits: a web app's Windows browsers spent
84.1 s and 33.6 s after the import callback against 4.2 s and 11.0 s of
writing on one 42,752-row image (SYNCULAR-BROWSER-IMPORT-TAIL-001). The next
chunk now writes for the larger of 250 ms and the commit time of the chunk
before (SPEC §5.3). `bench/src/image-range-lane.ts` gains `--write-delay-ms`
and splits the time after the callback into bookkeeping, `COMMIT` and
publication. With every write held 6 ms and every flush 100 ms longer,
154,569 rows imported in 56.9 s and 21 transactions against 279.8 s and 135;
`COMMIT` took 114.6 s of the 119.5 s after the callback, publication 4 ms.
A local read waits up to one chunk's write time plus its commit: the longest
wait grew from 6.0 s to 7.6 s in that run. A commit under 250 ms keeps the
earlier sizing. No API changes.

## 0.105.5 release notes

A local data purge in the TypeScript core now removes a purged row's words
from the full-text index of the replica file. FTS5 keeps a deleted document's
tokens in its index segments until a merge, and `VACUUM` copies those
segments unchanged, so since 0.70.2 a purged row of a table with a full-text
projection left its words, lowercased and split, readable in the raw file of
the browser worker and of Bun and Node replicas. The 0.70.x marker tests missed
it because they searched for the mixed-case marker, which the index stores
only as lowercase tokens. The Rust core rebuilds the projection after a purge,
so its index held no purged token; its test passes with and without the merge.
Both cores now merge every FTS5 index (`'optimize'`) before the rewrite
(SPEC §5.11, "Purge erasure"). Found while assessing SYNCULAR-PURGE-CLEAN-001.

A retry of an applied purge plan no longer repeats a finished rewrite. The
client records the erasure as complete after a truncating checkpoint that no
reader blocked; a busy checkpoint or an interrupted erasure leaves no record,
and the next retry of that plan rewrites. A fresh `purgeId` always rewrites,
whatever it matched: zero matching rows says nothing about freed pages, and a
client cannot detect writes an older core made without `secure_delete`, so
the proof of a clean file that SYNCULAR-PURGE-CLEAN-001 asked for is declined.
A retry of an applied id returns before any logical deletion, so it removes
no row written since; use a new `purgeId` whenever matching rows can have
arrived since the last purge (for example one per exposure period of a key).

The first open of a replica that applied a purge with 0.105.4 or earlier runs
the same merge, rewrite and checkpoint before the open completes and before
any read, and records the repair. This covers purges the app already
acknowledged and signed-out replicas that never purge again. A failed or
interrupted repair fails the open and runs again at the next open; rows that
were not purged stay. A replica that never applied a purge records the repair
at its first open without a rewrite.

A previous-version container that the client could not delete now fails the
purge with `client.storage_failure` and leaves no record. The container holds
a copy of earlier rows, and its removal was best-effort; Rust ignored a failed
removal.

Tests in both cores write marker rows into an indexed column and check that
the lowercase token is in the raw file before the purge and in no file after
it. The TypeScript test checks that a retry of the applied plan runs no
`VACUUM` while the record exists and runs one once the record is gone, and
that a container that still exists fails the purge with no record. The Rust
test checks the retry by its effect: a probe value written and deleted after
the erasure stays in the file while the record exists and leaves once it is
gone. A Rust test puts a directory at the container path, which cannot be
removed as a file: the purge fails with `client.storage_failure` and no
record, and a retry after the directory is gone records the erasure.

A migration test in each core builds a pre-0.105.5 replica: rows removed from
the full-text index and the tables, `VACUUM` without a merge, a purge plan
recorded and no repair record, with the token still in the file. Reopening it
with 0.105.5 leaves the token in no file, keeps the remaining row searchable
and records the repair. Both tests fail without the repair.

**Upgrading.** No API changes. The first open of a replica that applied a
purge before 0.105.5 takes one rewrite (its cost grows with the replica size).
A purge of a replica with full-text indexes takes longer by the FTS5 merge. A host that retries an applied plan after a
finished rewrite no longer pays the rewrite.

## 0.105.4 release notes

`useRetainedWindow` no longer commits a content-equal state after a claim
replacement that is ready at once (SYNCULAR-RETAINED-WINDOW-EQUAL-RENDER-001).
On a unit change the effect set a pending state and the resolved
`retention.ready` set a fresh `{ isPending: false, error: undefined }` object.
When the browser batched both updates, the component committed again with the
same content, which a render-trace budget counts as a redundant commit. The
hook now holds one frozen object for pending and one for ready, so
pending-then-ready ends on the object the component already rendered and React
finds no change. A pending state that renders on its own and every error stay
observable.

A React test replaces a ready claim with one that resolves at once and checks
that the completed state keeps its identity and that no content-equal state of
a new identity renders; it fails on 0.105.3. The test `act` environment
commits the pending update on its own, so the test checks identity rather than
the batched browser commit, which the consumer's render trace checks.

**Upgrading.** No API changes.

## 0.105.3 release notes

A native `create` with `authorityReads` and a host ceiling
(`SyncularConfig.authority_columns`) no longer builds the schema twice
(SYNCULAR-NATIVE-CREATE-CEILING-COST-001). The command built a disposable
in-memory `SyncClient` of the whole schema to prepare the declared statements
under the ceiling authorizer, then opened the file replica. It now opens the
replica and runs the same check on that connection; a refusal drops the client,
so no client remains, and the file opens again on the next `create`
(SPEC §5.11). Refusal codes and details are unchanged.

Measured on an Apple M5 Pro Mac, the command crate dispatching `create` with
an application's 116-table schema, 7 authority queries and a ceiling over every
column, six creates on one file (the first on a fresh file):

| Build | Before | After |
|---|---|---|
| debug, reopened file | 204 to 237 ms | 64 to 71 ms |
| debug, fresh file | 291 ms | 145 ms |
| release, reopened file | 80 to 86 ms | 28 to 32 ms |
| release, fresh file | 106 ms | 61 ms |

These figures are from the Mac, not the iPhone; the in-memory client was
118 to 132 ms of the debug create and the ceiling check under 1 ms. A
regression test refuses a declaration on a file replica, checks the refusal
details and that no client remains, then creates within the ceiling on the
same file and runs an authority read. A Tauri plugin test does the same through a host-created
client in security preflight with the transport gate closed: after the
refusal a webview `attach` is refused and its `authorityRead` and `query` find
no client; the next host `create` within the ceiling opens the file, attaches
in `preflight` and serves the authority read. The client is not reachable
until the ceiling check passes, because the command stores it only after the
check.

**Upgrading.** No API changes. Tauri and FFI hosts pick the change up through
the `syncular-command` crate.

## 0.105.2 release notes

### Blob uploads follow the transport gate

The TypeScript `flushBlobUploads()` uploaded every staged blob whatever the
transport gate. A non-retryable refusal of a body, such as `blob.too_large`,
rejected every pending commit that referenced it, so a commit held behind
`pull` or after a `through` boundary got a terminal outcome before any round
sent it. The same fan-out reached a held commit in an ordinary round in both
clients when it shared a content address with a commit the round pushed.
`flushBlobUploads()` now uploads what a round in the current state would:
nothing under `closed` or `pull`, the prefix's bodies under `through`, every
staged body under `open` (SPEC §8.8). A refusal rejects only the commits the
gate lets the round push. A held commit that references the same body stays
pending with no outcome and an unchanged attempt marker, and the body stays
staged until a round pushes that commit; it is then uploaded again and the
commit settles once. A due commit whose body is refused is rejected with the
server's code, as before.

[Blobs](https://syncular.dev/concepts-blobs/)

## 0.105.1 release notes

### A held commit without its key waits until it is due

Before every round the Rust client checked every outbox commit against the
current keyring and codec, whatever the transport gate let that round send. A
commit held behind `pull` or after a `through` boundary whose key was not
loaded was dropped with `client.encrypt_failed`: its rows were undone and a
rejection was journaled for a commit no round had tried to send. The Rust
client now checks only the commits the round pushes: none under `closed` or
`pull`, the prefix through the boundary under `through`, the whole outbox
under `open`. The same scoping covers the drop of a persisted value the
current codec refuses and of a commit the current schema cannot encode. A held
commit keeps its place, its attempt marker and its rows, and has no outcome.
Once its key is loaded and a round pushes it, it settles once. A commit the
round pushes that cannot encode still drops with `client.encrypt_failed`, as
before. The TypeScript client already encoded only the commits a round pushes.
Open-time recovery of codec-refused values still covers the whole outbox in
both clients.

[Encryption keys](https://syncular.dev/concepts-encryption/#encryption-keys)

## 0.105.0 release notes

### A bump keeps the unchanged tables of a 0.101.0 replica

`typegen` 0.101.0 and earlier hashed declared indexes and FTS projections into
the table generation, so the first schema bump on a replica those versions
wrote reset every table with an index or FTS, even with an unchanged
declaration. `typegen` now emits `equivalentGenerations` on such tables: the
generations the 0.101.0 formula gave the table at earlier schema versions where
it equals today's table (SPEC §7.4.3). The TypeScript and Rust clients keep a
table at a bump when the persisted generation equals `generation` or is in
that list, with its rows, its units and its FTS, and send no request for it.
`typegen` derives the list from the locked migrations and the manifest; it
takes no archived IR and no flag. A real change still resets the table: a
column relaxed to nullable at an intermediate version resets it on a replica
from before that version and keeps it on one from after.

[Schema upgrades](https://syncular.dev/concepts-schema-upgrades/#replicas-written-by-typegen-01010-and-earlier)

### Upgrading

- Upgrade `@syncular/typegen` and the client packages to 0.105.0 and run
  `syncular generate`. The manifest, the migrations and the migration lock do
  not change. No app-side bridge is needed; remove any code that rewrote
  `localTableGenerations`.
- The IR and every generated schema (TypeScript, Swift, Kotlin, Dart) gain
  `equivalentGenerations: string[]` after `generation` on each table that has
  one, which changes the IR hash. The key is absent when the list is empty, so
  a table without an index or FTS stays byte-identical. The field is local
  metadata: it never goes on the wire and never reaches the server, so a
  wire-shape comparison strips it with `generation` and `localProjections`.
- Both clients refuse to compile a schema whose `equivalentGenerations` is not
  an array of strings.
- Rust: `syncular_client::schema::TableIr` and `TableSchema` gain the public
  field `equivalent_generations: Vec<String>`. Code that builds either struct
  with a struct literal adds `equivalent_generations: Vec::new()`; code that
  parses or compiles a schema needs no change. This is why the release is
  0.105.0 and not a patch.
- The multi-tab protocol moves to 14, because the worker init configuration
  carries the schema and its tables gain `equivalentGenerations`. A 0.104.0
  tab and a 0.105.0 tab refuse each other's link until every tab runs
  0.105.0. The first 0.105.0 tab takes the lock from a 0.104.0 leader, and
  each 0.104.0 tab stays `blocked` with reason `leader-incompatible` and
  `leader: 'newer'`, its calls rejecting with `client.leader_incompatible`,
  until it reloads. Reload older tabs after deploying.

## 0.104.0 release notes

### A follower that wins the lock keeps its calls

When the tab holding the database closed, the follower that won its lock could
fail calls with `client.worker_failed` "the follower link was closed". While the
follower's own core started, an announce the closing leader had posted could
still arrive. The follower bound to that leader again and sent its queued and
new calls to it, and those calls failed when the follower's core took over. A
follower now drops an announce at or below the departed leader's epoch while
its core starts, so the calls run on its own core. Calls in flight to the
departed leader keep their behavior: `replayOnHandover` methods replay, and
the others fail with the retryable leader-handover code. The multi-tab protocol
does not change.

[Multi-tab](https://syncular.dev/platform-web-specifics/#multi-tab)

### An image import replays only a table with its own intent

A pending local commit anywhere in the outbox put every SQLite image import
into replay mode: chunks of at most 1,024 rows, each read into JavaScript and
checked row by row (SPEC §5.3). An import now replays only a table that holds a
pending operation or a retained row of its own, as SPEC §7.2 requires. A commit
that spans tables counts for each table it touches. An image of another table
imports in bulk, and the pending rows stay visible and pending.

[Bootstrap concepts](https://syncular.dev/concepts-bootstrap/)

### The Rust client names both versions when it refuses a downgrade

`client.schema_downgrade` carries `details: { persistedVersion,
requestedVersion }` from the Rust core, as the TypeScript client already did. The
command envelope passes the details on, so the FFI, Tauri and React Native hosts
can read the persisted version and open that version next. A refused open or
recreate writes neither the schema marker nor the descriptor.

### A refused Tauri create keeps webview reads open

A Tauri `create`, `shutdown` or `beginSecurityPreflight` closes the plugin's
read gate while it runs. When the core refused it, for example a create that
failed with `client.schema_downgrade`, the previous core stayed but the gate
stayed shut, so webview reads failed with `client.security_preflight_required`.
The plugin now reads the kept core's `securityLifecycle` and opens the gate
again when that core is active; a core in preflight keeps reads shut.

[Tauri specifics](https://syncular.dev/platform-tauri-specifics/)

### Upgrading

- `syncular-client`: `SyncClient::open_path`, `SyncClient::open_path_with_identity`
  and `SyncClient::recreate_with_schema` return `ClientError` instead of
  `String`. Read `error.code`, `error.details` and `error.retryable`;
  `client.storage_busy` stays retryable.
- Command and FFI hosts: an open or recreate error carries a static message, and
  the rendered cause moves to `details.legacyCause`, the shape every other
  command error already has. `client.schema_downgrade` carries
  `persistedVersion` and `requestedVersion` instead.

## 0.103.2 release notes

### A pull lands a unique-key winner over a pending insert

A pending insert held in the outbox, for example under the `pull` transport
gate, could hold the secondary unique key of a row another client had
committed. The pull that delivered that row in a `COMMIT` or a later range
image failed the round with `UNIQUE constraint failed` in the TypeScript
client. The client now lands the server row, keeps the pending commit in the
outbox in its order, and keeps its row out of physical reads until the key is
free or the push settles the commit (SPEC §7.2). A pull with no pending row on
the table runs the same statements as before. With P pending rows on a table
that has a unique index, every transaction that writes server rows into it
restores and replays those P rows; an image import in that state commits chunks
of at most 1,024 rows (SPEC §5.3), so the restore costs P deletes and P upserts
per chunk, because any chunk can bring a winner. In headless Chromium on an
OPFS replica, a 67,302-row table imported in 67 chunks; the restore added 0.3
ms per chunk with one pending row and 1.3 ms with 100 (median chunk callback
8.9 against 8.5 ms and 9.8 against 8.3 ms). The Rust client already behaved
this way; conformance now covers both.

[Unique-index collisions](https://syncular.dev/reference-outbox-outcomes/#unique-index-collisions)

### Previous-version capture is an opt-in entry

`@syncular/client/previous-version` exports
`definePreviousVersionContext(budgets)`. The RFC 0005 capture, read and audit
code moved there from the client core. With the fix above included, the
ordinary client bundle is 6,275 B and the worker bundle 6,017 B smaller than in
0.103.1 (minified). `statusSnapshot()`,
`previousVersionSnapshot()`, `previousVersionAudit()` and
`previousVersionDiscard()` keep their shapes. Without the entry the snapshot
answers `not-configured`, and a boot discards a container an earlier build left
behind. The Rust core and the Tauri and React Native bridges change nothing.

[Previous-version context](https://syncular.dev/concepts-schema-upgrades/#advanced-previous-version-context)

### Upgrading

- Replace `previousVersionContext: { enabled: true, ...budgets }` with
  `import { definePreviousVersionContext } from '@syncular/client/previous-version'`
  and `previousVersionContext: definePreviousVersionContext({ ...budgets })`.
  A worker handle keeps `previousVersionContext: { ...budgets }` without
  `enabled`, and the worker starts with
  `startSyncWorker({ createPreviousVersionContext: definePreviousVersionContext })`.
  Any other value, `{ enabled: true }` included, and budgets for a worker
  without the factory fail construction with
  `client.previous_version_unconfigured`.
- The TypeScript client needs SQLite 3.38 or newer for its `->>` JSON reads.
  `bun:sqlite`, `node:sqlite` and the `@sqlite.org/sqlite-wasm` 3.53
  dependency meet it; a custom `ClientDatabase` adapter must too.
- The worker handle's `previousVersionContext` takes budgets, so
  `MULTI_TAB_PROTOCOL_VERSION` moves from 12 to 13. A tab still running an
  older build reports `leader-incompatible` and must reload. The replica
  storage, the server and the SSP2 wire do not change.

## 0.103.1 release notes

### A memory path opens an in-memory Rust client

`SyncClient::open_path_with_identity` with the path `:memory:` or an empty path
now opens an in-memory replica without WAL. Before 0.103.1 it refused both
paths with `sync.invalid_request: file-backed client requires WAL journal
mode`, so a Tauri host configured with `database_dir` for named actor databases
and `db_path: Some(":memory:")` for the signed-out slot could not create its
client before sign-in. The signed-out client holds none of an actor's rows, and
a named actor database still opens on WAL. A file replica that cannot enter WAL
still fails with that error.

[Rust install](https://syncular.dev/platform-rust-install/)

## 0.103.0 release notes

### A transport gate that pushes a verified prefix

`setTransportGate({ through: clientCommitId })` pulls as `pull` does and pushes
the pending commits up to and including `clientCommitId`, with the staged
blobs they reference; later commits stay held. The gate falls back to `pull`
by itself when `clientCommitId` is acknowledged, when a request carrying the
prefix gets no response, and when a prefix commit leaves the outbox other than
by its acknowledgement, a `replacePendingCommit` included. A commit that is not
pending is refused with `sync.outcome_not_found`. In TypeScript the state ships
in the opt-in outbox control, next to `replacePendingCommit`. Rust:
`TransportGate::Through(id)`; the native command takes
`setTransportGate { state: { through } }`. Creation still takes `closed`,
`pull` or `open` (SPEC §8.8).

[The transport gate](https://syncular.dev/platform-web-realtime/#transport-gate)

### Bootstrap extent counts read each scope variable once

A fresh bootstrap pin counts the unit's rows per covered table (SPEC §4.7).
`countScopedRows` used to range the scope index for one variable and seek every
other variable once per candidate row; on PostgreSQL the planner answered each
seek through the by-row index with a heap filter, about 175,000 seeks for an
87,000-row release under two more variables. Every shipped storage now reads
one index range per variable of the filter, index-only, and counts the rows
that hold an entry for every variable. The count stays exact.

[Server storage reference](https://syncular.dev/server-storage-reference/)

### Tauri clients the Rust host creates

When Rust host code sends `create` through `app.syncular().command()`, the
plugin records the host as the client's creator. The schema, database and
authority declarations are the host's, so native code can rely on what an
`authorityRead` reads; a configured `authority_columns` ceiling still
applies. A webview reaches the client with `attachTauriSyncClient()` from
`@syncular/tauri` and runs commands, queries, snapshots and authority reads on
it under the unchanged security gate. The host owns the lifecycle: the plugin
refuses a webview `create`, `recreateWithSchema`, `shutdown`,
`activateSecurity` or `beginSecurityPreflight` with `client.host_owned`
(details `{ method, webview }`). A webview that closes or reloads leaves the
client open; after the host shuts it down, a webview `create` succeeds again.
A client a webview created behaves as before.

[A client the Rust host creates](https://syncular.dev/platform-tauri-specifics/#a-client-the-rust-host-creates)

### Upgrading

- The opt-in replacement entry is now the outbox control: replace
  `import { definePendingCommitReplacement } from '@syncular/client/pending-commit-replacement'`
  and `pendingCommitReplacement: definePendingCommitReplacement()` with
  `import { defineOutboxControl } from '@syncular/client/outbox-control'` and
  `outboxControl: defineOutboxControl()`; a worker takes
  `startSyncWorker({ createOutboxControl })`. The unconfigured code is now
  `client.outbox_control_unconfigured`. Native hosts change nothing.
- The forwarded `setTransportGate` takes the new state, so
  `MULTI_TAB_PROTOCOL_VERSION` moves from 11 to 12. A tab still running an
  older build reports `leader-incompatible` and must reload. The replica
  storage, the server and the SSP2 wire do not change.
- Rust: `set_transport_gate` returns `Result<(), ClientError>`, and
  `TransportGate` is `Clone` without `Copy`. Handle the result; the three
  string states never fail. A split-round host that set `Closed` again only to
  release the socket calls `disconnect_realtime`.
- Tauri: a webview `create` after a host `create` used to replace the host's
  client; it now fails with `client.host_owned`. Webview commands on a
  host-created client used to fail with
  `sync.client_owned_by_another_webview`; they now run. Switch such webviews to
  `attachTauriSyncClient()`.

## 0.102.0 release notes

### A transport gate that pulls without pushing

The transport gate now has three states: `closed`, `pull` and `open`. In
`pull`, rounds pull, realtime and presence work, and no round sends a commit
or uploads a staged blob; a local write schedules no round. An app that holds
pending commits it may still replace creates the client in `pull` and opens
the gate once it has decided. The client never stores the gate, so each new
instance starts in its construction state (SPEC §8.8).

[The transport gate](https://syncular.dev/platform-web-realtime/#transport-gate)

### Authority queries over the accepted base

Declare preflight evidence as `authority query` declarations in `.syql`
files. `typegen` emits each as a data-only declaration with its positional
SQL, parameters, coverage entries and read set. `authorityRead(requests)`
runs one or more declared queries in one SQLite read transaction over the
accepted base, the last state the server accepted, so a pending local
creation never answers positively. Joins, subqueries, `GROUP BY` and
aggregates are allowed, so one bounded row answers whether a qualifying
record exists across three relations. Each result carries one coverage entry
per table and unit (`complete`, `pending`, `missing` or `revoked`), and
`complete` tells a complete negative from coverage the device does not hold
yet. A native host prepares each declared statement under a SQLite authorizer
at creation and refuses it when it reads a column outside
`SyncularConfig.authority_columns` (SPEC §5.11, SYQL §13.3).

Coverage uses the subset rule everywhere: a unit proves an entry when its
scope variables are a subset of the entry's and its echo restricts none of the
others. Window claims register the same units as before. A joined table's
unit dimension is its sole proven dimension, else the one matching the
anchor, else a later `by` entry; sync queries that failed with
`SYQL6005_INVALID_SYNC_QUERY` because a joined table proved one dimension on
other parameters now compile and report coverage on that unit.

[Authority evidence before activation](https://syncular.dev/platform-tauri-specifics/#authority-evidence-before-activation)

### Replace a commit before it is pushed

`replacePendingCommit(clientCommitId, operations)` swaps a pending commit's
operations in place, keeps its outbox position and base versions, re-derives
later commits, and journals the original as `replaced` with the new id. A
durable send-attempt marker tells whether the commit may have reached the
server. An attempted commit is first fenced with the new `FENCE_COMMIT`
frame: the server either guarantees it never applies the original, or answers
with the original's stored result, which the client processes and reports as
`client.commit_settled`. A later push of a fenced id is refused with
`sync.commit_fenced`. Create the client in `transportGate: 'pull'` while
decisions are open. The TypeScript implementation is the opt-in entry
`@syncular/client/pending-commit-replacement`; the Rust core includes it
(SPEC §6.12, §7.2.3).

[Replace a pending commit](https://syncular.dev/reference-outbox-outcomes/#replace-a-pending-commit)

### One projection mechanism for local search

Built-in FTS search is now a built-in local projection: typegen turns a
`CREATE VIRTUAL TABLE … USING fts5` declaration into a `localProjections`
entry whose columns name their `source` columns, and the client stores it in
the external-content form app-filled projections use. The owner table's
triggers fill the content row in the same statement, so a built-in projection
has no pending work, tokens or epoch. Query lowering for `MATCH` and the
generated query SQL are unchanged.

[Local full-text search](https://syncular.dev/tooling-local-search/)

### Index changes without a table reset

Declared indexes and local projections no longer feed the table generation,
and a migration that only creates or drops an index or declares an FTS
projection names no table. The client creates, recreates and drops the
declared indexes it created at every open and after every reset, and never
drops an index the app created.

[Schema upgrades](https://syncular.dev/concepts-schema-upgrades/)

### Upgrading

- **Upgrade without a schema bump to avoid any reset.** Declared indexes, FTS
  projections, and migration statements that only create or drop an index or
  an fts5 table left the table generation, so most tables with an index or FTS
  carry a new generation in 0.102.0. The client compares generations only on a
  schema version bump (§7.4.3). The first open of 0.102.0 at the app's current
  schema version resets no table. It drops each old contentful FTS table and
  rebuilds it in the external-content form from the source rows, creates or
  drops the declared indexes in place, and stores the new generations. A
  later schema bump then resets only the tables it really changes.

  Ship 0.102.0 in an app release that keeps its schema version. An app release
  that combines the upgrade to 0.102.0 with a schema bump compares against the
  0.101.0 generations, so every table that has an index or FTS, or that a
  migration names only in a `CREATE INDEX`, `DROP INDEX` or fts5
  `CREATE VIRTUAL TABLE` statement, resets once, bootstraps again and replays
  the outbox on top. Since 0.105.0, `typegen` lists the 0.101.0 generations of
  unchanged tables, and such a bump keeps them.
- **TypeScript apps with FTS add the projection implementation.** FTS search is
  a projection, so a schema with FTS needs it, like app-filled projections:

  ```ts
  import { compileLocalProjections } from '@syncular/client/projections';
  new SyncClient({ ...config, createProjections: compileLocalProjections });
  startSyncWorker({ createProjections: compileLocalProjections });
  ```

  Without it, construction fails with `client.schema_invalid` and
  `{ reason: "projections_unavailable" }`. Rust, Tauri and FFI hosts need no
  change.
- Regenerate with typegen: `ftsIndexes` is gone from the IR and the generated
  schema.
- `transportEnabled: false` becomes `transportGate: 'closed'` on the direct
  client, worker handles, Tauri and the native `create` command.
- `setTransportEnabled(true)` and `setTransportEnabled(false)` become
  `setTransportGate('open')` and `setTransportGate('closed')`.
- The worker handle's and the Tauri bridge's `setOffline(true)` and
  `setOffline(false)` are removed; call `setTransportGate('closed')` and
  `setTransportGate('open')`.
- Rust: `set_transport_enabled(transport, bool)` becomes
  `set_transport_gate(transport, TransportGate)`, and `transport_enabled()`
  becomes `transport_gate()`.
- The native command `setTransportEnabled { enabled }` becomes
  `setTransportGate { state }`.
- `authoritySnapshot()` and the `{ table, columns, scopes }` declaration are
  removed. Write each declaration as an `authority query` that selects the same
  columns with the scope as a bound equality, alias `_sync_version` where you
  used the row version, pass the generated declarations to
  `defineAuthorityReads`, and call `authorityRead` with one request per scope
  value. `snapshot.complete` becomes the conjunction of the results'
  `complete`, and `hasLocalIntent` and `localIntentRowIds` have no replacement.
- The client adds a send-attempt column to the outbox at open. Commits queued
  before the upgrade count as attempted. The outcome journal keeps its table:
  a replaced commit is stored as rejected with one `client.commit_replaced`
  result per operation and a link to its replacement, and
  `commitOutcomes()` and `commitDelivery()` report it as `replaced`. Fencing needs a 0.102.0 server: an older
  server refuses the fence request, and the replacement fails without changing
  the commit.
- Coverage entries carry their table: `querySnapshot` and `snapshotRead` take
  `{ table, base, units }`. Regenerate the queries file; hand-written coverage
  adds `table`.

## 0.101.0 release notes

### App-filled local projections

Declare `localProjections` on a synced table to store values your app
derives from its rows. Pending work survives restarts. When a write affects
a source row or a matching dependency, the client clears the derived row in
the same transaction.

Use `projectionPending` to fetch work and `writeProjection` to submit the
results. The client uses the batch epoch and each row's token to skip stale
results. Call `invalidateProjection` to clear selected rows and invalidate
outstanding batches for the projection. List the string columns to index in
`fts.columns`.

Direct TypeScript clients and browser workers register the projection
implementation from `@syncular/client/projections`. The Rust client loads
the projection from the generated schema. Derived values stay in local
SQLite as plaintext.

The `projectionPending` event names a projection with newly queued work.
In a Tauri Rust host, use `app.syncular()` to read sealed source rows and
fill projections in Rust. During security preflight, pass a projection
target to `purgeLocalData` to erase derived plaintext from the replica file
and WAL. The purge preserves source rows and pending commits.

[App-filled local projections](https://syncular.dev/tooling-local-search/#app-filled-local-projections)

## 0.100.0 release notes

### Add an encryption key while the client runs

A Diego device that received a newly granted, verified key while the user was
editing could install it only through `beginSecurityPreflight()` and
`activateSecurity()` with the old and new keys. Worker, Tauri and React Native
clients took a static `{ keys, keyIdColumns }` keyring that only activation
installs. During that window writes failed with
`client.security_preflight_required`, realtime closed and the barrier waited
on the rounds in flight.

`addEncryptionKeys(keys)` now extends the active keyring on every host: the
direct `SyncClient`, worker handles (the leader runs it for every tab), Tauri
and React Native (the native owner runs it in order), and the Rust command
router. In the same serialized step the client reveals the rows sealed under
the new keys and publishes one change per table. The lifecycle stays
`active`; reads, live queries, units, realtime and pending writes keep
running.

The call only adds. A key id held with the same bytes is a no-op. A key id
held with different bytes, or a key that is not 32 bytes, fails the whole call
with `sync.invalid_request` and the details `{ keyId }`, and installs none of
its keys. In preflight it fails with `client.security_preflight_required`, on
a closed client with `client.closed`. A call that starts before
`beginSecurityPreflight()` finishes first, and the preflight then releases
the whole keyring, the added keys included (SPEC §5.11, "Adding keys while
active").

The direct TypeScript client now reports `client.closed` for every call after
`close()`, as the native bridges do; it reported `sync.invalid_request`.

### The transport asks for headers, the host answers

In a Diego production trace a Mac app that was hidden in the background sent
native `/sync` requests with an expired bearer for 4 minutes. The page pushed
headers into the native client with `setHeaders`, and the hidden webview ran
that code throttled, so the renewal arrived late.

The transport now asks a header source at the moment it needs headers: before
every host-authenticated HTTP request (sync, remote operation, direct segment
download, blob upload, download and upload grant) and every WebSocket
handshake that sends headers. Signed URLs never ask. Concurrent requests share
one question. An HTTP 401 or a 401 upgrade asks once more with the refused headers and resends that
one request; a second refusal surfaces the retryable `sync.auth_required`, and
the next attempt asks again. A source that fails or gives no headers fails the
request with `sync.auth_required` and `causeKind` `header_source` (SPEC §1.1,
"The transport asks, the host answers").

Each question carries `{ clientId, round, target }`. `round` is the round's
`attempt` as progress snapshots and `lastRound` diagnostics report it, or
`null` outside a round; `target` is `sync`, `segment`, `blob` or
`realtime`. Requests of one `(clientId, round)` share a question, and
concurrent replicas never do. This lets a host propagate a trace per round:
its source creates or looks up the round's trace parent on the first
question for that `(clientId, round)` and returns the same `sentry-trace` and
`baggage` headers for the round's later requests, segments and WebSocket
handshake included. The app's UI correlates through `lastRound.attempt` and
asks its host for that round's parent; it sets no headers from JavaScript.
Signed URLs carry no headers, so trace propagation stops at the app's own
server.

- Browser and direct TypeScript: the `headers` option of the HTTP transports
  takes a function `(rejected?) => headers | Promise<headers>`, called per
  request and with the refused headers after a 401. A fixed record still works
  and is not retried.
- Worker-hosted clients: the source runs in the worker. Pass it to
  `startSyncWorker({ headers })` in your worker entry.
- Tauri: the host app's Rust code passes the source in `SyncularConfig`; no
  JavaScript runs on that path.
- FFI hosts (Swift, Kotlin, Flutter, React Native): the core asks through a
  header channel, `syncular_client_poll_headers` and
  `syncular_client_provide_headers`, and waits up to 30 s for the answer.
  Each binding answers from the source the app passes at construction.

### Upgrading

- `setHeaders` is gone on every host: the worker handle, Tauri, React Native,
  Swift, Kotlin, Flutter, the Rust command router (`setHeaders` command) and
  the native transport. So are the `headers` option of
  `createSyncClientHandle` and of the native `activateSecurity`, and the
  `headers` field of the native create config. Pass a header source instead:
  `startSyncWorker({ headers })` in the worker entry, the Rust source in the
  Tauri `SyncularConfig`, or the source argument of the Swift, Kotlin, Flutter
  and React Native clients. A worker source that needs per-tab values reads
  them from the worker URL (`self.location`) or asks the page itself.
- `createTransport` and `createRealtime` in `SyncWorkerOverrides` receive the
  worker's header source instead of a header reader.
- FFI hosts that drive `libsyncular` directly poll
  `syncular_client_poll_headers(handle, timeout_ms)` and answer with
  `syncular_client_provide_headers(handle, request_id, headers_json)`.
- Flutter: the header source is a sendable top-level or static function. The
  client runs it in an auth isolate it spawns, so the source keeps its token
  state there (secure storage, its own refresh call) and cannot read
  main-isolate state. The command and query surface stays synchronous.
- The direct `SyncClient` and `SyncRemoteClient` take the keyring every other
  host takes. `encryption: { keyProvider, keyIdFor }` becomes
  `encryption: { keys, keyIdColumns }`, and so does the `encryption` option
  of `activateSecurity`. A `keyIdFor` that read a row column becomes a
  `keyIdColumns` entry naming that plaintext column. A key that arrived later
  through a provider function goes through `addEncryptionKeys`.
- `encryptionConfigFromKeyring`, the `EncryptionConfig` type and the row
  helpers `encryptRowValues`, `decryptRowValues` and
  `decryptOrSealRowValues` are no longer exported from `@syncular/client`;
  `EncryptionKeyringConfig` remains. The client validates the keyring when it is
  constructed and in `activateSecurity()`.
- `addEncryptionKeys` joins the forwarded multi-tab surface, so
  `MULTI_TAB_PROTOCOL_VERSION` moves from 8 to 9. A tab still running an older
  build reports `leader-incompatible` and must reload. The replica storage, the
  server and the SSP2 wire do not change.
- Update `@syncular/client`, `@syncular/tauri`, `tauri-plugin-syncular`,
  the React Native binding and the Rust crates together. An older native core
  refuses `addEncryptionKeys` as an unknown method.

## 0.99.0 release notes

0.99.0 sizes only the commits a far-behind live page delivers
(SYNCULAR-LIVE-WINDOW-SIZING-001) and holds the Tauri host loop's rounds while
the app is in the background (SYNCULAR-NATIVE-BACKGROUND-ROUND-001). SSP2, the
wire version and the multi-tab protocol are unchanged.

### A far-behind live page sizes the commits it delivers

A production pull on PostgreSQL (Neon) from a replica cursor 1,816 commits
behind, with 293 unit keys, spent 8,236 ms in the live-section candidate
read and then delivered 2 commits; each later pull of that replica advanced
2 to 7 commits in 9 to 10 s. The candidate read sized up to max(64,
`limitChanges`) candidates, 1,000 by default, though the change budget cut
the page after a few of them. Each size matched every change of a commit
against every unit key through jsonb expressions: 779 candidates times 129
keys took 100,491 loops and 10.8 s, where the candidate index scan took
8.3 ms.

The candidate read now sizes candidates one at a time in commit order and
stops after the one that reaches the change budget or passes the byte
budget. A page sizes the commits it delivers and, under the byte budget, the
one commit that would pass it. A page the change budget stopped reads on
from its last loaded commit, as before. Each change's scopes expand once and
find their unit key in one lookup: PostgreSQL reads a jsonb object keyed by
variable and value, SQLite and D1 an automatic index on the key list. The
change read matches keys the same way. The delivered commits, the cut, the
`oversized` reset and the advance past vanished commits are unchanged.

On a fixture of 400 commits of 200 changes each across 120 unit keys, the
first page of a pull with `limitChanges` 1,000 sized 400 candidates to
deliver 5. It now sizes 5:

- PostgreSQL 17: the candidate read took 1,612 ms and takes 16 ms; the page
  took 1,633 ms and takes 23 ms.
- PGlite: 2,781 ms, now 25 to 31 ms.
- SQLite: 8,875 ms, now 5 to 6 ms.

A page that sizes all 400 candidates, as when most changes fall outside the
units' tables, takes 183 ms on PostgreSQL 17, where it took 1,615 ms, and
106 ms on SQLite. No schema or index changes.

### The Tauri host loop starts no round in the background

In a Diego production trace on iOS (20 November 2026), the replica's
connectivity turned `unknown` as the app went to the background, the round
in flight ended as `client.round_cancelled`, and the next round began 1 to
12 ms later. The server answered its pull after about 7 s. When the app
returned 3.5 and 6.5 minutes later, that round failed within 9 to 38 ms as
`transport.failed` with cause `io` or `connect`. The realtime supervisor
held its own drives in the background, but its disconnect ended the round
the socket carried, and the plugin's host loop, which had no lifecycle
input, ran the pending intent over HTTP at once.

The supervisor now reports its lifecycle signal to a client that offers
`setHostLifecycle('active' | 'background')`, which `TauriSyncClient` does.
It reports `background` before it releases the socket and `active` before
its foreground drive, and `stop()` reports `active`. In `background` the
plugin's owner loop starts no drive on intent or background deadline and
ends the round in flight as `client.round_cancelled`; the round's late reply
applies nothing. The held intents and one drive for the cancelled round run
on `active`. Drives the app requests still run. A supervisor with
`sharedTransport` reports nothing (SPEC §8.4).

Upgrade notes: update `@syncular/client`, `@syncular/tauri` and
`tauri-plugin-syncular` together. An older plugin refuses
`setHostLifecycle` as an unknown method, which the supervisor ignores, and
keeps starting rounds in the background. An
app that installs the supervisor with a lifecycle signal needs no change. An
app without the supervisor calls `client.setHostLifecycle` from its own
lifecycle evidence.

## 0.98.0 release notes

0.98.0 reports a full browser quota as `client.storage_full`
(SYNCULAR-OPFS-QUOTA-AS-IOERR-001), re-reads every store entry the security
preflight refused once the client activates
(SYNCULAR-STORE-JOURNAL-PREFLIGHT-001), re-arms a held window value whose unit
was revoked (SYNCULAR-WINDOW-REVOKED-RECLAIM-001), and fails a request whose
`resolveScopes` throws instead of revoking every unit. SSP2 and the wire
version are unchanged; the multi-tab protocol moves to 8, so reload older tabs
after deploying.

A host whose `resolveScopes` throws now gets failed rounds instead of revoked
units, so its error monitoring should watch `scopes.resolve_failed`.

### Upgrading

- **Window coverage.** A window value whose unit the server revoked used to
  read as pending only. It now also appears in TypeScript
  `WindowState.revoked` (`client.windowState(base)`, `useWindow()`) and in
  `CoverageSnapshot.revoked` (`querySnapshot(...).coverage`,
  `snapshotRead(...).coverage`, as `{ baseKey, unit }` pairs), and in Rust
  `WindowState::revoked` (`SyncClient::window_state`) and
  `CoverageSnapshot::revoked`. The reason is `sync.scope_revoked`, the
  unit's `reasonCode` in `client.unit(id)` (Rust `UnitRecord::reason_code`).
  The value stays in `pending`, so `windowComplete` and the Swift, Kotlin
  and Flutter `WindowState` keep reporting it incomplete. A reactive query
  over a revoked unit now has phase `error` with code `sync.scope_revoked`
  where it stayed `loading`. `setWindow` re-arms a revoked value on the
  first claim that contains it, on the first claim after a `scopes` event
  (scope refresh), after a reload, and after the value was dropped from the
  window and added again; a claim repeated after the server refused the unit
  again sends nothing. Test doubles that build `WindowState` or
  `CoverageSnapshot` add `revoked`.
- **Resolver throw.** A `resolveScopes` that throws anything other than a
  `SyncError` now fails the sync request with `sync.internal_error`
  (retryable; HTTP 500 or an in-band `ERROR`) where it revoked every unit of
  the request and rejected its writes with `sync.forbidden`. Clients keep
  their units, rows and outbox and retry on their backoff. The server still
  emits `scopes.resolve_failed` with `type`, `atMs`, `partition`,
  `actorId`, `phase` (`'request'` for a sync request) and `message` (the
  thrown error's message), and passes the original error to the adapter's
  `onError`. A host subscribes through the `events` sink of
  `SyncServerConfig`, which the adapters pass through, and the realtime
  hub's own `events` option. Segment and blob downloads and realtime
  registrations still deny on a throw.
- **Multi-tab protocol 8.** Reload tabs of 0.97.0 or older after deploying.

### A claimed window value re-arms its revoked unit

A web app's 67 membership window units stayed pending after a round had
revoked them, although the app's discovery authorized all 67 again; the
diagnostics showed 232 revoked units, no failed or bootstrapping unit and
successful rounds, and a reload with the same claim did not recover
(SYNCULAR-WINDOW-REVOKED-RECLAIM-001). `setWindow` registered only values
absent from the window registry, so a value whose unit was revoked never
reached the code that re-arms a revoked unit, in the TypeScript and the Rust
client alike.

`setWindow` now re-arms the revoked unit of every value it names, once per
claim. Each client remembers the units `setWindow` registered or re-armed
until a round accepts them; a remembered unit that the server refused again
stays revoked, and repeating the same window sends no further round. Reopening
the client, a `scopes` event, and dropping and re-adding the value clear the
memory. The reactive store applies every claimed window again on a `scopes`
event. Two conformance scenarios cover the rule in the TypeScript and Rust
pairings. The TypeScript client bundle grows by 281 bytes to 170,881.

### A throwing resolver fails the request

A host's `resolveScopes` hit a planning limit, threw, and the server revoked
all 277 units of the request; the client purged their rows although no
permission had changed. `handleSyncRequest` turned any non-`SyncError` throw
into an empty authorization, so every unit revoked and every write rejected
with `sync.forbidden`.

The server now emits `scopes.resolve_failed` and rethrows the error. No unit
is revoked, no write applies or rejects, pushes stay in the outbox, and no
lease is issued; no data leaves the server, so the request still fails closed.
The adapter answers `sync.internal_error` as for any exception outside the
catalog. A resolver that keeps throwing costs one request per client drive,
paced by the client's retry backoff. The conformance scenario
`scopes/resolver-failure-fails-the-request` covers it in the TypeScript and
Rust pairings. The Rust crates have no resolver path, and the local authority
resolves with a constant allowed map that cannot throw.

### OPFS quota exhaustion reports client.storage_full

Two Windows browser replicas at 433 MB and 521 MB failed an image import with
`client.storage_io`. `FileSystemSyncAccessHandle.write` threw
`QuotaExceededError`, and sqlite-wasm's `opfs-sahpool` VFS returned plain
`SQLITE_IOERR` (10) for it, as it does for every exception from `write`,
`flush`, and `truncate`. The application dropped and rebuilt the replica,
which refilled to the same size and failed again
(SYNCULAR-OPFS-QUOTA-AS-IOERR-001).

The browser binding now records the name of a `DOMException` the access
handle throws during a statement. `QuotaExceededError` raises
`client.storage_full`; any other name stays `client.storage_io`. Both carry
the name as `details.vfsErrorName` beside `details.sqliteCode`, which stays
10. The binding clears the name before each statement, so it never names a
later, unrelated failure. Bun, Node, Rust, and native clients are unchanged:
their disk exhaustion arrives as `SQLITE_FULL` (13).

The binding gets the name by wrapping `write`, `flush`, and `truncate` on
`FileSystemSyncAccessHandle.prototype` in the sync worker, at the first
persistent open. The wrapper records the exception's name and rethrows it
unchanged. sqlite-wasm 3.53.0-build1 offers no other way: the pool keeps its
stored error private, and SQLite pops it through `xGetLastError` on
`SQLITE_IOERR` before the failure reaches JavaScript. A browser test against
a real `opfs-sahpool` pool throws a synthetic `QuotaExceededError` during an
image import and fails if a sqlite-wasm upgrade stops writing through the
handle.

### Store entries refused in preflight read on activation

On an iOS Simulator host the reactive store read the outcome and conflict
journals before `activateSecurity`. Both entries stored
`client.security_preflight_required` and kept it after activation, so
`useCommitOutcomes().error` stayed set until the app called
`store.outcomes.refresh()` (SYNCULAR-STORE-JOURNAL-PREFLIGHT-001). Live
queries and window claims already waited for activation; the journal entries
and the window state behind `useWindow()` did not.

Every store entry the gate refuses now registers with one store-level
activation wait, which live queries and window claim groups also use. A
refused entry keeps its last snapshot and loading state and reports no error.
When the store's status reports `active`, every waiting entry reads or edits
once more. An entry refused after the client already reports `active` reads
again at once. A native bridge needs this: the host emits the `active` status
batch before the activation reply, and the bridge clears its own gate only when
the reply lands. An entry that failed with any other error is not read again.
The multi-tab protocol is unchanged.

## 0.97.0 release notes

0.97.0 answers a segment store outage as retryable unavailability
(SYNCULAR-SEGMENT-STORE-OUTAGE-001), bounds a rows-lane page read by the
page (SYNCULAR-ROWS-PAGE-READ-001), and sizes image transactions by their
write time with a download time per segment in progress
(SYNCULAR-IMAGE-IMPORT-THROUGHPUT-001). SSP2 and the wire version are
unchanged; the error catalog gains one code, and the multi-tab protocol moves
to 7.

On PostgreSQL 17 a cold first rows-lane page of a 200,000-row release read in
163 ms instead of 12.7 s, and a scan over tied scope variables took 6
statements instead of 206. An OPFS import of 154,569 rows with a 200 ms flush
finished in 22 s instead of 102 s.

Upgrade notes: after deploying, reload tabs of 0.96.0 or older (multi-tab
protocol 7). A segment store refusal now answers `503
sync.segment_store_unavailable` with `Retry-After: 5`; clients retry it.

### A segment store outage is retryable

R2 refused 38 object writes of segment puts with error 10043 within 90.6 s,
and each pull answered HTTP 500 `sync.internal_error`, which three clients
reported as a server error. A rejected segment store call now fails the
request with the new retryable code `sync.segment_store_unavailable`: a pull's
rows or image put and its image reuse lookup, and the segment download's
reads. Before the header frames went out the server answers HTTP 503 with
`Retry-After: 5`; after them it writes an in-band `ERROR` and `END`, as it
does for `sync.segment_build_timeout`. The client's record stores the code as
its round failure. `details.operation` names the call, the store's own error
reaches `onError` and never the message, and `mapError` no longer sees it.
A fault in the server's own segment encoding still answers
`sync.internal_error`. Both clients retry the code in the background on
their own backoff; neither reads `Retry-After`.

### A rows-lane page reads one page of the scope index

A bootstrap page of Diego's public catalogue spent 0.5 to 2.1 s per
1,000-row `sync_row_scopes` read on PostgreSQL, and a round 13 reads for
5,060 rows. Measured on PostgreSQL 17 with a copy of the catalogue tables
(a 200,000-row release among 880,000 catalogue rows and 300,000 other rows),
it had two causes.

The batched page statement matched the scope value with `value = ANY(...)`
over a JSON array. The planner cannot know that array holds one value, so it
read every index entry after the cursor, sorted them (on disk past 4 MB) and
then applied the LIMIT. A page cost grew with the entries left, which made a
bootstrap quadratic. Each page now reads one LIMITed index range per value and
merges them. The first page of the release took 12.7 s after a restart with
the page cache dropped and 160 ms warm; it now takes 163 ms cold and 13 to
14 ms warm. The page at row 150,000 took 4.5 s cold and 69 ms warm; it now
takes 0.73 s cold and 13 ms warm. SQLite and D1 also read every entry after
the cursor, for one value as for several; they now end the read at the page.
With 1,000,000 entries their first page took 58 to 84 ms and now takes 0.5 to
0.7 ms. No index changes.

The scan seeks the scope variable with the fewest index entries, and its
count stopped at 65,536 entries. Every variable of a catalogue unit has more,
so they tied and the alphabetically first won: `catalogue_availability`, which
covers every offered release. The scan then read the other releases' entries
and discarded their rows. The first page of an 80,000-row release took 206
statements and 17.1 to 18.0 s; it now takes 6 statements, 935 ms cold and 60
to 81 ms warm. The count keeps growing fourfold while variables tie and stops
at the first cap above the smallest count. The Rust local authority sought
the alphabetically first variable without counting; it now picks the
variable the same way, once per bootstrap section. Its page statement already
read one index range in `_sync_row_id` order, with no sort.

### Image transactions are sized by their write time

On five of 91 browser first loads of Diego's public catalogue (201,449 rows
in 13 SQLite range images), Firefox, Edge and Chrome on Windows and one
Android device imported 452 to 1,071 rows/s and took 151 to 358 s. The pull
answered within 3.5 s; the gaps between the segment requests were import
times, up to 103 s. A commit on the OPFS replica flushes the file four times
whatever its row count, and the SPEC §5.3 rule sized the next transaction by
the whole duration of the one before, COMMIT included. Once a flush takes
100 ms or more, a 1,024-row transaction exceeds the 250 ms budget in its
COMMIT alone, so every transaction stayed at the 1,024-row floor: the most
commits, each paying the same flushes. Both clients now size the next
transaction by the time before its COMMIT. `bench/src/image-range-lane.ts`
holds every flush longer with `--sync-delay-ms` (154,569 rows in 12 range
images, Apple M5 Pro, Chromium): at 200 ms per flush the import took 102 s in
156 commits and now takes 22 s in 24; at 500 ms it took 252 s and now takes
53 s. Without a delay, with a CPU six times slower and with an FTS5
projection, the commit count stays the same and the import time moves by
0.2 s at most. On a slow-flush device a transaction holds the worker for
250 ms of writing plus its commit; before, its commit alone took as long, and
there were six times as many.

Progress carries `downloadMs` on a `SEGMENT_REF` payload: the milliseconds
from its segment request to its last body byte, set when the payload moves to
`import` and kept beside `importWriteMs` and `importCommitMs` until the
payload changes. An app reports per segment whether the download or the
import took the time. `SyncProgress` crosses the worker boundary, so the
multi-tab protocol moves to 7, and tabs of a 0.96 build and a 0.97 build do
not serve each other.

## 0.96.0 release notes

0.96.0 stops a table re-key from resetting every device
(SYNCULAR-REKEY-PARTITION-HORIZON-001), reports a schema bump that kept tables
as `ready` (SYNCULAR-BUMP-MIGRATING-WHOLE-REPLICA-001), lets the realtime
supervisor wait for another tab's activation
(SYNCULAR-SUPERVISOR-PREFLIGHT-LATCH-001), keeps a pull alive while the server
builds segments (SYNCULAR-PULL-SILENT-SEGMENT-BUILD-001), and removes options
and duplicate APIs: one fixed default or one way for each. The wire version
stays 4; SSP2 gains the optional `KEEPALIVE` response frame (0x30).

Upgrade order: servers first, then clients. A 0.95.0 or older client skips
`KEEPALIVE`, which arrives only where every wire-4 decoder skips unknown
frames.

Breaking changes, each with its subsection below:

- Multi-tab protocol 6: the first tab of this release makes an older leader
  with the same schema version step down. Reload the older tabs.
- A custom `ServerStorage` implements `getHorizons(partition)` returning
  `{ seq, tables }`, and `pruneCommitsThrough` deletes table horizons.
- Removed options: `limits.maxConcurrentSegmentPuts` (fixed 6),
  `limits.segmentPrefetch` (fixed 8), `coalesceMs` (host drives hold 50 ms),
  `skipEmpty` (internal to host drives), `missingKey` (a row under a missing
  key always lands sealed), and the app-supplied commit id on `mutate`.
- Merged APIs: `announceScopes` folds into `refreshScopes`; handle events are
  listener methods only (the `SyncClientHandleConfig` callbacks are gone);
  `commitOutcome` gives way to `commitDelivery`; the `serverColumns` hook
  becomes the row validator's return value, for push and command writes.
- Workers: D1 runs rounds in the partition's Durable Object, PostgreSQL in the
  Worker with sharded sockets; a mismatched setup throws
  `workers.topology_mismatch`.

### Availability during a schema bump

A bump keeps every table whose `typegen` generation is unchanged, but both
clients still raised `upgrading` for the whole client, and availability
mapped `upgrading` to `migrating` until every rebuilt unit completed. A bump
that changed 2 tables kept a Mac app on its start screen for minutes with the
rest of its replica on the device; offline, `upgrading` never clears and the
screen stayed. The status snapshot now carries `upgradeKeptTables`: `true`
while `upgrading` is `true` and the reset kept at least one table. Availability
reports `migrating` only while `upgrading` is `true` and `upgradeKeptTables`
is `false`, that is before the reset transaction commits and for the whole
rebuild of a reset that kept no table. A reset that kept a table reports
`ready`, online and offline. Queries over kept tables answer `ready` with
their rows, and a query whose window coverage names a rebuilt unit stays
`loading` until that unit's bootstrap completes. `upgrading` keeps its
meaning and still clears after the first post-reset round with no unit
catching up. SPEC §7.4.3 and §7.4.5 define the rule; both cores emit the field,
and the `schema-bump/unchanged-generation-keeps-table-and-unit` and
`schema-bump/no-generations-resets-every-table` conformance scenarios lock it.

Upgrade notes:

- An app that waits for availability `ready` (or renders a `migrating`
  boundary) before it reads now opens during a bump that kept tables. Render
  rebuilt tables from the query phase (`loading`, `partial`, `ready`), and
  use `upgrading` for an "updating" indicator.
- A hand-built `SyncStatusSnapshot` (a test double, a custom host) must set
  `upgradeKeptTables`.
- Multi-tab protocol 6: the first tab of this release makes a 0.94.0 to 0.96.0
  leader with the same schema version step down. Reload the older tabs.

### The realtime supervisor waits for another tab's activation

Tabs of a shared replica share one core and its security gate
(SYNCULAR-SUPERVISOR-PREFLIGHT-LATCH-001). When two tabs bootstrap at once, the
tab whose `beginSecurityPreflight()` runs last holds the gate until its
`activateSecurity()`. The other tab's realtime supervisor read
`diagnosticsSnapshot()` once, met `client.security_preflight_required`
(non-retryable), and latched phase `unsupported` with
`realtime.diagnostics_unavailable`. That tab never connected realtime
again, though its client was ready.

`RealtimeSupervisor` now treats `client.security_preflight_required` from
its diagnostics read, a connect, or a catch-up round as a wait. It publishes
phase `protected`, counts no retry, and makes no attempt. The client emits
diagnostics only while its gate is open, and activation emits one, so that
report makes the supervisor read again and connect without a retry delay. Any
other non-retryable read failure still latches
`realtime.diagnostics_unavailable` (SPEC §8.4).

0.96.0 makes a schema bump that re-keys a table reset only the units over that
table (SYNCULAR-REKEY-PARTITION-HORIZON-001). SSP2 and the wire version are
unchanged, and clients need no update.

Breaking changes:

- `ServerStorage` has a new method, `getHorizons(partition)`, which returns
  `horizonSeq` and the table horizons in one read; a pull calls it instead of
  `getHorizonSeq`. `pruneCommitsThrough` deletes the table horizons at or
  below the new horizon. A custom storage implements both (SPEC §4.6).
- A re-key raises `maxCommitSeq` of every partition by one without writing a
  commit, so `maxCommitSeq` can exceed the newest `commit_seq` in
  `sync_commits` by one per re-keying bump.

### Table horizons

A bump that changes a table's scope patterns re-keys the table's stored rows
(SPEC §3.1). Until now the re-key also raised `horizonSeq` of every partition
to its `maxCommitSeq`, so every client's replica cursor fell below the horizon,
and the next pull answered the live section and every unit `reset` with
`sync.cursor_expired`. Every unit bootstrapped again, including units over
tables the bump did not touch and clients of an earlier version that the
schema window kept. One app's bump added a second scope pattern to one table,
and every device downloaded its whole replica again.

The re-key now takes a commit sequence number of its own: in the upgrade
transaction the storage raises `maxCommitSeq` of every partition by one and
records the new value in `sync_table_horizons` as the horizon of each re-keyed
table. `horizonSeq` stays where pruning left it. The server never serves a
change of a table logged at or below that table's horizon:

- A live or post-bootstrap unit over the table with a cursor below its table
  horizon gets `SUB_START` `reset` with `sync.cursor_expired` and bootstraps
  again. The live section stays `active`, and the other live units keep the
  replica cursor.
- A restricted bootstrap (`RESTRICT`, SPEC §4.7) over the re-keyed table joins
  at its kept cursor, and the live section serves the re-keyed table only
  above its table horizon. A client that takes the bump therefore downloads
  the re-keyed table and keeps its other tables. Its cursor below the table
  horizon of a covered table outside the restriction resets the unit.
- A resume token pinned below the table horizon of a bootstrap table restarts
  the bootstrap, and the sqlite-lane scope pin never lies below it, so no
  image read before the re-key is reused after it.
- A realtime connection whose cursor lies below the table horizon finds no
  commit at it, receives `catchup-required` for the next commit and pulls.

The re-key takes its own sequence number because a replica at `maxCommitSeq`
during the bump holds the table's rows under the old patterns, and its cursor
would otherwise equal the pin of a bootstrap completed after the bump. Before
this release such a replica of an earlier schema version kept its cursor and
its rows under the old patterns.

The TypeScript server (SQLite, D1, PostgreSQL) and the Rust local authority
implement the rule. The conformance scenarios
`schema-bump/rekey-resets-only-units-over-the-table` and
`schema-bump/rekey-restricts-a-unit-to-the-rekeyed-table` run against both, with
both client cores.

Upgrade notes:

- Upgrade the server; no client change is needed. Both client cores handle a
  `reset` section for a live unit.
- `SqliteServerStorage` creates `sync_table_horizons` on construction,
  `D1ServerStorage` on the first open of each instance, in `migrate()` and in
  the core phase of a schema migration, and `PostgresServerStorage` in
  `migrate()`, which `ensureSchema` runs.
- Partitions re-keyed before 0.96.0 had their horizon raised then; nothing to
  repair.

### KEEPALIVE frames while a pull builds

SYNCULAR-PULL-SILENT-SEGMENT-BUILD-001. SSP2 gains one additive response
frame, `KEEPALIVE` (`0x30`, empty payload); the wire version is unchanged.

A pull builds and stores every external segment before it writes a push result
or section, because the serve-gate check runs after the response's last read.
Diego's Worker finished cold private pulls in 119.7 s, 67.9 s and 65.5 s, and
its native client gave up first: after 30,009 ms of socket silence
(`sync.transport_failed`) and at its 60,006 ms round bound
(`transport.timeout`).

When a response is not built after 10 s, the server now writes `RESP_HEADER`
and its `LEASE` with one `KEEPALIVE` frame, then one `KEEPALIVE` every further
10 s, then the rest of the response once it is built (SPEC §1.6). A response
built within 10 s keeps its bytes. Over the socket each `KEEPALIVE` is its own
`0x01` message. On `POST /sync` the response streams without
`Content-Encoding`. After the header went out, a failed build (a serve-gate
refusal, a failed segment put) arrives as an in-band `ERROR` frame instead of
an HTTP error status; a failure outside the error catalog reaches `onError`
and answers `sync.internal_error`. The interval is fixed.

The build has a fixed 300 s deadline, 2.5 times the slowest measured cold build.
A response still building then, for example over a segment store whose puts
never resolve, ends with an in-band `ERROR` carrying the new retryable code
`sync.segment_build_timeout` (HTTP 503 before the header went out), and its
keepalives stop. The server abandons the build as after a failed put: puts in
flight finish unobserved, and a build that finishes later writes no client
record. Both clients retry the code in the background.

`createSyncResponseStream` now resolves to a `SyncResponseStream` (an
`AsyncIterable` with a `live` flag), and its first chunk arrives once the
response is built or its first `KEEPALIVE` is due. The new
`createSyncResponseBody` returns the whole body or, for a live response, a
`ReadableStream`; `createSyncularHono` and the Workers Durable Object use it.
A custom adapter that calls `handleSyncRequest` keeps working but buffers the
whole response, so its clients receive no keepalive until the end: switch it to
`createSyncResponseBody`.

### The round bound restarts on received bytes

The round bound of `syncUntilIdle` (`timeoutMs`, default 60 s, unchanged and
still the only setting) measures time without progress in both clients, and
received response bytes now count as progress:

- The TypeScript client restarts it on every `0x01` chunk of a socket round,
  besides applied rows. Its `SyncTransport` delivers an HTTP body whole, so an
  HTTP round restarts it only on applied rows.
- The Rust client scopes it onto the transport with the new
  `Transport::set_idle_bound`: over HTTP every socket read and write restarts
  it, over the socket every round chunk does. Its expiry reports
  `sync.idle_timeout` over HTTP and over the socket. Before, an HTTP round cut
  by it reported `transport.timeout` with `causeKind` `timeout`, which
  Diego's 60,006 ms rounds show. The host's `roundDeadlineMs` stays an
  absolute deadline and reports `transport.timeout` with `causeKind`
  `round_deadline` on both paths.
- `sync.idle_timeout` details gain `elapsedMs`, the round's duration.

A custom Rust `Transport` implements `set_idle_bound` to honor the bound; the
default ignores it. A server whose build hangs keeps a round open while it
writes keepalives; a dead link still ends on the silence bounds.

Upgrade servers first. A client before 0.96.0 skips `KEEPALIVE` as an unknown
frame, which the server writes only after the header frames, where every wire
version 4 decoder accepts one. Older native clients over the socket gain at
once: they restart their 30 s silence bound on every received chunk. A 0.96.0
client against an older server sees no keepalives and behaves as before.

The multi-tab protocol moves to 6 (SPEC §7.1): the forwarded response frame
union gained `KEEPALIVE`.

`MULTI_TAB_PROTOCOL_VERSION` is 6: tabs of 0.96.0 never serve or follow tabs of
an earlier build (SPEC §7.1). During a deploy the first tab of the new build
takes the leader lock, and older tabs stay `blocked` until they reload.

### `limits.maxConcurrentSegmentPuts` removed

A pull keeps six segment puts in flight; the server limit is gone. Delete
`maxConcurrentSegmentPuts` from the sync config's `limits`. Six is the
connection limit of a Workers invocation, and a host above it gains nothing
from R2. A custom `SegmentStore` that cannot take concurrent puts serializes
them itself.

### `limits.segmentPrefetch` removed

The TypeScript client runs eight segment downloads of a pull response at once,
of which at most two are SQLite images. Delete `segmentPrefetch` from the
client's `limits`; a client that passes it fails to typecheck. The default
was four; eight is what the apps that set the limit ran, because a cold load
brings dozens of rows segments and took 3.3 s for eight small ones in two
waves of four. A client that kept the default holds up to eight rows bodies
instead of four.

### `announceScopes` folds into `refreshScopes`

`RealtimeHub.refreshScopes(partition, actorId?)` now re-resolves the matching
sessions and then sends each of them one `scopes` event (SPEC §8.7). The hub's
`announceScopes(partition, actorIds)` and the Workers notifier's
`announceScopes` are removed. Replace each call with `refreshScopes`, once per
actor:

```ts
// 0.95.0
await hub.refreshScopes(partition, actorId); // grant shrank
hub.announceScopes(partition, [actorId]);    // grant grew

// 0.96.0
await hub.refreshScopes(partition, actorId); // grant shrank or grew
```

A host that called only `announceScopes` now also re-resolves the sessions,
which fails closed when the resolver throws. A partition object's stored
retry record from 0.95.0 that owes only an announcement is delivered as
nothing; one that also owes a refresh delivers the refresh and its event.

### Handle events through listener methods only

`SyncClientHandleConfig` no longer has `onSynced`, `onConflict`,
`onSyncNeeded`, `onUpgrading`, `onPresence`, `onDiagnostics`,
`onRoleChange`, `onLeadershipChange` or `onLeaderUnreachable`. The handle
has a listener method of the same name for each; `onSyncNeeded`,
`onConflict` and `onUpgrading` are new. Move each callback to a call on the
resolved handle:

```ts
const handle = await createSyncClientHandle({ worker, schema, database, endpoints });
handle.onSynced(({ error }) => { /* … */ });
```

The listeners fire in every tab, followers included; the config callbacks
fired in the leader tab only. An event the worker raised before the handle
resolved reaches no listener: read `statusSnapshot().syncNeeded` and
`statusSnapshot().upgrading` once after creation for the startup wake and a
schema reset already under way. `SyncClientConfig` of a direct `SyncClient`
is unchanged.

### mutate takes no commit ID from the app

The `clientCommitId` option of `mutate` is removed from the browser client,
the worker handle, `useMutation`, the Tauri and React Native bridges, the
`clientCommitId` parameter of the native `mutate` command, and the
`clientCommitId` argument in Kotlin, Swift and Flutter. The Rust client drops
`mutate_with_commit_id`; `mutate` mints the ID. The `client.commit_id_reused`
error is gone from both cores (SPEC §7.1, §10).

The worker handle now mints the ID before it calls the worker. When its
`mutate` rejects, the error carries the ID in `details.clientCommitId`, so a
page whose reply was lost reads the commit through `commitDelivery`. A
native bridge loses a reply only with the JS context that
made the call, so the native core mints the ID there.

To upgrade, drop the second argument of `mutate` and read the ID it returns.
Code that recovered a lost reply by its own ID reads
`error.details.clientCommitId` from the rejection instead. The command bridge
ignores a `clientCommitId` parameter on `mutate`. SSP2 and the wire version
are unchanged; `PUSH_COMMIT.clientCommitId` still carries the ID.

### Encryption: a row under a missing key always lands sealed

The keyring option `missingKey` is removed from the browser client, the
worker keyring, the Rust core and the native `encryption` command parameter.
A delivered row whose envelope names a key id the keyring does not hold
lands sealed, as `missingKey: 'seal'` did: its encrypted columns are NULL,
`_sync_sealed_key` names the key, the round continues, writes to the row
fail with `client.encryption_key_missing`, and the row is revealed once the
key is installed (SPEC §5.11). A round no longer fails with
`client.encryption_key_missing`; a wrong key or a corrupt envelope still
fails it with `client.decrypt_failed`. Delete `missingKey` from every
keyring. An app that relied on the failed round to notice a missing key
reads `_sync_sealed_key` instead
(`SELECT id FROM patients WHERE _sync_sealed_key IS NOT NULL`), and renders
the NULL encrypted columns of a sealed row as locked.

### `coalesceMs` removed: host drives hold for 50 ms

`installSyncScheduler`, the browser worker handle and `syncUntilIdle` no
longer take `coalesceMs`. The scheduler and the worker's `autoSync` loop
start a queued drive 50 ms after the first intent, and a `skipEmpty` drive
(the scheduler's, the `autoSync` loop's and the realtime supervisor's catch-up)
holds the round that confirms idle for 50 ms (SPEC §8.4). Delete
`coalesceMs` from `installSyncScheduler`, `createSyncClientHandle` and
`syncUntilIdle` calls. 50 ms is the value Diego ran since 0.86.0: a view
registers its queries over one React commit and its effects, a few to a few
dozen milliseconds apart, and 50 ms gathers them while staying under the
100 ms a person notices. An app that kept the default 0 now sees its
automatic drives start 50 ms after a write; `sync()` and an app's
`syncUntilIdle()` start at once and hold no round. `installSyncScheduler`
also drops its `queueMicrotask` option, which only the immediate start used;
tests inject `schedule`.

### `skipEmpty` removed from `syncUntilIdle`

`SyncIdleOptions.skipEmpty` is gone. The scheduler, the worker's `autoSync`
loop and the realtime supervisor still end their drives without a request on
a replica with no unit, no outbox commit and no unit list to clear (SPEC
§8.4); an app's `syncUntilIdle()` and `sync()` always send one. Delete
`skipEmpty` from `syncUntilIdle` calls. An app that passed it to avoid an
empty round leaves the drive to the scheduler or the `autoSync` loop, or
checks `units()` and `pendingCommits()` before it calls.

### `commitOutcome` removed: `commitDelivery` reads every commit state

`commitOutcome(id)` is removed from `SyncClient`, the worker handle, the
Tauri and React Native bridges, the native command dispatcher and the
Kotlin, Swift and Flutter wrappers. The Rust `SyncClient::commit_outcome` is
private. `commitDelivery(id)` replaces it on every surface and answers
`pending` while the outbox holds the commit, `known` with the final outcome,
or `unknown` when neither the outbox nor the journal holds the ID (SPEC
§7.5). The core that owns the database attaches `retainedRows` to a `known`
outcome; the Tauri `snapshotRead` sidecar still omits them. Kotlin, Swift and
Flutter gain `commitDelivery`, which returns the delivery JSON, and the
native command `commitOutcome` is renamed `commitDelivery`; its reply is the
delivery object instead of `{ outcome }`. Rust callers use
`SyncClient::commit_delivery`.

To upgrade, replace `commitOutcome(id)` with `commitDelivery(id)` and read
`delivery.outcome` when `delivery.status` is `known`; an `undefined` or
`null` outcome check becomes a `status` check. `commitOutcomes`,
`resolveCommitOutcome`, `replaceCommitOutcome`, `proveCurrentBase` and
`pendingCommitIds` are unchanged.

### The `serverColumns` hook folds into the row validator

`SyncServerConfig.serverColumns` and the `ServerColumnsHook`,
`ServerColumnsInput`, `ServerColumnsContext` and `ServerColumnsRegistry`
types are removed, with the testkit option of the same name. The §6.7 row
validator of a table now returns the values of its server-owned columns on
an insert or update of a pushed commit or a registered command; a column it
omits keeps its value in `row` (SPEC §6.7, which absorbs §6.12). The rules
of 0.94.0 hold: the values are set inside the commit, before the whole-commit
validator and the fan-out; on an insert a server-owned scope column decides
the units the row reaches in that commit; the server discards pushed values
of those columns; clients refuse to author them; an update that changes a
server-owned scope column fails with `sync.constraint_violation`, like a
hook failure, and a `ValidationRejection` keeps the host's code. The server
ignores returned values on a delete, a rescope and a §6.11 cascade. The
`syncular.json` `serverColumns` declaration is unchanged.

The validator's context loses `queryAuthoritative`: it carries the §6.8
candidate reader as `read`, so a registered query runs as
`ctx.read.queryAuthoritative(query)`. The validator now sees each
server-owned column as stored, NULL on an insert; the whole-commit validator
and reactions see the completed row.

A registered command's writes run the table's validator too, so a command no
longer computes server-owned columns itself.

```ts
// 0.95.0
export const domainEventServerColumns: ServerColumnsHook = async ({ row, stored }, { read }) => {
  if (stored) return {};
  return eventServerColumns(async (table, id) => (await read.getRow(table, id))?.row, row);
};
const validators: ValidatorRegistry = { domain_events: () => undefined /* , … */ };
return { validators, commitValidator, serverColumns: { domain_events: domainEventServerColumns } };

// 0.96.0
export const domainEventServerColumns: Validator = async ({ op, row, stored }, { read }) => {
  if (op !== 'upsert' || stored || !row) return;
  return eventServerColumns(async (table, id) => (await read.getRow(table, id))?.row, row);
};
const validators: ValidatorRegistry = { domain_events: domainEventServerColumns /* , … */ };
return { validators, commitValidator };
```

A host that calls its validators from its own commit validator passes
`read: input.read` in place of
`queryAuthoritative: (query) => input.read.queryAuthoritative(query)`. Diego's
`activity-window-push` and `activity-window-grant` tests pass on this shape.

### Workers: one topology per storage

On Workers the storage fixes the topology (SPEC §8.9). D1 runs every `/sync`
and `/operations` round in the partition's Durable Object, which also holds
the sockets. PostgreSQL runs every round in the Worker and keeps sockets in
shard objects (`WorkersRealtimeOptions.shard`, 0.79.0). The third form,
`SyncularRealtimeHost` over PostgreSQL serving forwarded rounds in the
partition's object, is removed: it ran every round of a partition on one
thread, and the database lock already serializes pushes in the Worker.

`SyncularRealtimeHost` over a storage other than D1 now requires
`RealtimeDOConfig.namespace` and takes no `operations`, and refuses a
forwarded `/sync` or `/operations` request and an upgrade without a shard. A
D1 host refuses `namespace` and a sharded upgrade. Each refusal throws
`WorkersTopologyError` (code `workers.topology_mismatch`, `details` names the
storage and the wiring); the handler's existing refusal of `shard` beside a
`coordinator` or without the relay notifier throws the same error.

A PostgreSQL deployment that forwarded rounds to its Durable Object moves to
the sharded form: pass `durableObjectRealtimeNotifier` as the Worker
config's `realtime`, set `shard` in the `realtime` options, pass
`namespace` to the host, and move `operations` from `RealtimeDOConfig` to
the Worker config. The Durable Object class and its migration stay.

## 0.95.0 release notes

0.95.0 stores a cold pull's segments concurrently
(SYNCULAR-SEGMENT-BUILD-SERIAL-001). SSP2 and the wire version are unchanged.

### Concurrent segment puts

A pull waited for each rows segment's `put` before it scanned the next page,
so a cold pull took the sum of its puts. A pull after a schema bump on
`R2SegmentStore` stored 16 segments of about 875 KB one after another, and
17.6 s of its 19.0 s went to R2. The pull now keeps up to
`limits.maxConcurrentSegmentPuts` puts in flight (default 6) across every unit
it bootstraps, and scans and encodes the next page meanwhile. Pages are still
scanned in order. The pull writes its unit sections once every put has
completed, with the same frames in the same order as a pull with one put in
flight. A failed put fails the pull with the error of the first failed page,
and the pull scans no further page. Puts still in flight finish unobserved;
each store writes a segment's bytes before its record. The pull holds the
encoded bytes of its puts in flight, about 5 MB at the default with 875 KB
segments.
SQLite range images are still built and stored one at a time, because the next
range starts after the last row the builder took.

Sixteen segments to a store with 1,000 ms per put take 3.0 s instead of
16.1 s (`bench/src/segment-put-lane.ts`). A custom `SegmentStore` must
accept concurrent `put` calls, including two of the same bytes under
different scope digests.

## 0.94.0 release notes

0.94.0 lets the server set columns of a pushed row inside the push
(SYNCULAR-PUSH-SERVER-COLUMNS-001), lets a migration relax a required column
to nullable (SYNCULAR-SCHEMA-COLUMN-RETIRE-001, required-to-nullable part),
and keeps complete live queries from re-reading on every import batch
(SYNCULAR-READ-STARVES-IMPORT-001, part 2). SSP2 and the wire version are
unchanged.

Breaking changes:

- The multi-tab protocol is 5: the first tab of this release makes a 0.92 or
  0.93 leader with the same schema version step down. Reload the older tabs.
- Current TypeScript and Rust clients refuse to write a server-owned column
  with `sync.invalid_request`. Older clients may still push it; the server
  discards the value.
- Relaxing a column to nullable raises the schema floor: clients on the
  earlier schema version must upgrade, because they reject a NULL in a column
  they know as required.

The Rust client also stops keeping an acknowledged patch over the row a
same-round schema-bump reset bootstrapped.

### Server-owned columns

A table's `serverColumns` in `syncular.json` lists columns only the server
decides, such as an author's display label or a scope value derived from other
rows. The IR marks them `serverOwned` (metadata, never on the wire). A
`serverColumns` hook on the sync config, keyed by table, returns their values
for every accepted upsert of a client push or a registered command. It runs
inside the push transaction after scope authorization and before the row
validators, and reads the commit's candidate state through the same reader the
whole-commit validator receives. The server stores and fans out the completed
row in the same commit. On an insert it takes the row's scopes from the
completed row, so a row whose scope value the server sets reaches that scope's
units in the same commit. On an update the hook may not change a server-owned
scope column. A failing hook rejects the commit with `sync.constraint_violation`
(`server column hook failed`); a `ValidationRejection` keeps its host code
(SPEC §6.12).

The server discards every pushed value of a server-owned column: NULL on an
insert, unchanged on an update. Apps built before the column existed, or
before it became server-owned, stay valid. A schema window (§9) now admits two
changes without a floor: marking an existing column server-owned, and a scope
pattern over an appended server-owned column. Both client cores refuse a
server-owned column in mutation values with `sync.invalid_request`; the
optimistic row holds NULL until the server row arrives. Persisted outbox
commits that name such a column still send. The local authorities, TypeScript
and Rust, discard pushed values the same way and have no hook. `@syncular/testkit`
forwards `serverColumns` to its test server.

The Rust client no longer keeps an acknowledged patch over the row a completed
bootstrap imported when a §7.4.3 reset dropped the patch's base row in the
same round; it now proves the pair from the intent or the imported row, as the
TypeScript client does.

Upgrade notes:

- Upgrade the server before the clients whose schema declares
  `serverColumns`. A 0.93.0 server stores whatever a client pushes for those
  columns and runs no hook.
- Generated TypeScript `<Table>Insert` and `<Table>Update` types omit
  server-owned columns; the row type keeps them as nullable.
- Multi-tab protocol 5: the first tab of this release makes a 0.92.0 or 0.93.0
  leader with the same schema version step down. Reload the older tabs.
- `typegen` refuses a server-owned column that is unknown, the primary key,
  `NOT NULL`, a CRDT column or encrypted (`typegen.server_column_*`). The
  server additionally refuses one in the owner write set at schema compile.

### A required column can become nullable

A migration can turn a required column nullable
(SYNCULAR-SCHEMA-COLUMN-RETIRE-001, the required-to-nullable part):

```sql
ALTER TABLE surgeries ALTER COLUMN starts_at_ms DROP NOT NULL;
```

`typegen` accepts the statement in a new migration and refuses it for the
primary key, an unknown column and an already nullable column. The generated
row type becomes `number | null` in TypeScript, `Option<i64>` in Rust, and
the nullable form in the Swift, Kotlin and Dart emitters. The table takes a new
generation.

At the schema bump the server keeps every stored row, payload, stored scope
and column version. The row codec carries a null bit for every column, so no
payload is rewritten. PostgreSQL runs `ALTER COLUMN … DROP NOT NULL`. SQLite,
D1 and the local authority (TS and Rust) rebuild the table without the
constraint and recreate its indexes and triggers, operator-added ones
included; D1 runs the rebuild in the DDL phase of its resumable migration.
A nullable column still never becomes required: the server refuses that bump.

Upgrade notes:

- The relaxation raises the schema floor to its version. A client of an
  earlier version would refuse a NULL in the column at decode, so a
  `schemaWindow` that lists an earlier version fails at startup with
  `sync.schema_window.incompatible_schema`, and such a client receives the
  floor (`requiredSchemaVersion`) until the app updates.
- An updated client downloads the relaxed table again; kept tables and units
  stay (SPEC §7.4.3). Writes queued under the earlier version carry a value for
  the column or leave it out, and replay unchanged.
- Deploy the server before the clients, as for any bump.

SSP2, the wire version and the multi-tab protocol are unchanged. SPEC §2.4
"Relaxing a required column" states the rule; the conformance scenario
`schema-bump/required-column-relaxed-to-nullable` runs it for the TS and Rust
clients.

0.94.0 stops complete live queries from re-reading after every rows block of
a bootstrap import (SYNCULAR-READ-STARVES-IMPORT-001, part 2, which stays
open). SSP2, the wire version and the multi-tab protocol are unchanged.

### Live queries wait for the rows a bootstrap import writes

While a round downloads or imports, `ReactiveClientStore` no longer reads a
live query again after a change batch that carries no status snapshot, names
no window value and applies no server COMMIT: the batches of bootstrap rows
blocks and image chunks, whose rows belong to units still bootstrapping. A
query whose last answer was complete reads again on a server COMMIT or a local
write into its tables, when a unit of its coverage changes state, when the
import ends, and on `refresh()`. A complete read that such batches overtook
publishes its answer at its own revision and reads once more when the import
ends. Queries with incomplete coverage keep the 0.93.0 rule.

In `bench:apply-rows --case planComplete` (the 87-section round under four
incomplete and four complete live queries) the queries read 8 times instead of
24 and the OPFS round takes 119 to 124 ms instead of 133 to 136 ms. On Diego's
first load, when the large bootstrap of other units lands in the second pull,
the change leaves that import's reads at 146 (148 to 157 on 0.93.0) and the
third pull 1.1 to 1.3 s after the second: 3 of 119 logged reads followed an
import row write, and most of the rest were first answers of queries that
mounted during the import and the refresh after their window claim settled.

## 0.93.0 release notes

0.93.0 stops incomplete live queries from re-reading after every import commit
(SYNCULAR-READ-STARVES-IMPORT-001). SSP2, the wire version and the multi-tab
protocol are unchanged; complete queries behave as before. On Diego's first
load the plan became visible in 3,600 to 3,912 ms instead of 4,386 to
4,858 ms, and four live queries over 87 importing units read 4 times instead
of 20.

### An incomplete live query waits for the import that completes it

A live query whose last answer has incomplete coverage no longer reads again
after every import COMMIT (SYNCULAR-READ-STARVES-IMPORT-001). While a round
downloads or imports, `ReactiveClientStore` reads such a query again when
every unit its last answer reported pending or missing has finished or changed
state, when a local write changes one of its tables, when the round's import
ends, and on `refresh()`. A read the import overtook publishes its `partial`
answer at its own revision, and the query reads once more when the import
ends. A query whose last answer was complete reads after every change of its
tables, as before. SSP2, the wire version and the multi-tab protocol are
unchanged.

On a production-size first load in an OPFS worker, 0.92.0 sent 225 reads to
the worker during one pull's import, and the next pull started 1.7 s after
the one before; with this change the same load shows the plan at 3.6 to 3.9 s
instead of 4.4 to 4.9 s. In `bench:apply-rows --case planLive` (an 87-section round
under four live `UNION` queries over its units) the queries read 4 times
instead of 20 and the OPFS round takes 115 to 131 ms instead of 153 to 188 ms.

## 0.92.0 release notes

0.92.0 changes the multi-tab protocol, cuts write transactions during
bootstrap, takes a fresh replica's first sync in one round trip, and names a
segment download's requested scopes to `resolveScopes`. It closes
SYNCULAR-MULTI-TAB-BUILD-IDENTITY-001, SYNCULAR-APPLY-ROWS-RATE-001,
SYNCULAR-ROUND-CLAIM-COALESCE-001 and SYNCULAR-SEGMENT-DOWNLOAD-AUTH-001, and
explains SYNCULAR-REALTIME-083-ON-090-SERVER-001. The wire version stays 4;
SSP2 gains the optional `ADOPT_EPOCH` request frame (0x08).

Upgrade order: upgrade servers first, then clients. A 0.91.0 or older server
skips `ADOPT_EPOCH` and answers with the extra acquisition round, so clients
on this release work against it, one round trip slower on a fresh replica.

Breaking changes:

- Multi-tab protocol 4: the first tab of this release makes a 0.59.0 to 0.91.0
  leader with the same schema version step down. Reload the older tabs.
- A custom `ServerStorage` returns `checkpointSchemaVersion` from
  `touchPartition`; the type checker flags a missing field.
- A failed `setWindow` widen now registers none of its values; before, the
  values applied before the failure stayed registered.

Tabs of a new build no longer follow an older leader
(SYNCULAR-MULTI-TAB-BUILD-IDENTITY-001). Syncular 0.59.0 to 0.91.0 announced
multi-tab protocol 3 although the API a follower forwards changed between
them, so a tab of a newer build with the same schema version was served by an
older tab's core and showed its failed rounds. `MULTI_TAB_PROTOCOL_VERSION` is
4, and a test pins a fingerprint of the forwarded surface to it. Upgrade note:
during a deploy, the first tab of this release makes a 0.59 to 0.91 leader with
the same schema version step down; that older tab stays blocked
(`leader-incompatible`) and its calls reject with `client.leader_incompatible`
until it reloads. A frozen older leader leaves the new tab blocked until the
old tab runs or closes.

A 0.83 client's socket rounds complete on the current server
(SYNCULAR-REALTIME-083-ON-090-SERVER-001): the client skips `UNIT_EXTENT` as
SPEC §1.2 rule 2 requires, and a server test now pins a 0.83-shaped round with
it. The production closes came from a 0.83 core that also served a newer tab
(the protocol skew above); no server or wire change was needed.

The TypeScript client commits a bootstrap round of many small unit sections
in a few transactions (SYNCULAR-APPLY-ROWS-RATE-001). SSP2 and the wire
version are unchanged.

The client runs the rows blocks and `SUB_END` frames of consecutive unit
sections as savepoints of one coalesced apply transaction of at most 1,024
rows (SPEC §1.4 rule 4) and yields to local reads after each COMMIT. Segment
downloads, decryption, SQLite images and `COMMIT` frames are awaited after
the open transaction commits; every frame outside a unit section runs in its
own transaction. Each block keeps its own revision and change batch, published
in order after the COMMIT. In a plan-shaped round of 87 sections and 2,799
rows the OPFS worker commits 7 transactions instead of 352 and applies 19,000
to 22,000 rows/s instead of 1,600 to 2,600.

`setWindow` registers all added values of a call in one transaction, in
both cores. A widen that fails registers none of its values; 0.91.0 kept
the values before the failing one. Call `setWindow` again with the same set
either way.

Rows payloads report `importWriteMs` and `importCommitMs` in progress,
summed over their blocks, in both cores (SPEC §7.7). A block inside a
coalesced apply transaction commits by releasing its savepoint; the COMMIT of
the coalesced transaction belongs to no payload.

An encrypted rows segment decrypts all its rows before its first block
writes; the first failing row in segment order decides the error, and no
block of that segment writes.

A live query whose read is running when change batches arrive reads again
only when its snapshot predates the newest batch, so a coalesced commit costs
each affected query one read.

Upgrade note: code that relied on a failed `setWindow` keeping the values
before the failing one, or on one change batch arriving per committed
transaction, sees all values unregistered after a failure and several batches
after one commit.

A fresh replica's first sync takes one round trip
(SYNCULAR-ROUND-CLAIM-COALESCE-001, part 4). The wire version stays 4; SSP2
gains the optional `ADOPT_EPOCH` request frame (0x08, empty payload).

A replica without a stored log epoch sent its first pull without `logEpoch`,
received a header-only `resetRequired` response with the epoch, and repeated
the pull. The TypeScript and Rust clients now send `ADOPT_EPOCH` in every
request without `logEpoch` (SPEC §2.1). The frame states that the replica
holds no cursor, resume token, server row or pushed commit. The TypeScript
server and the Rust authority serve such a request under the current epoch
with `resetRequired: false`, and the client stores the epoch before it applies
the response's sections. The request still carries no `PUSH_COMMIT`; the outbox
pushes in the next, epoch-bound round. That round's report counts the withheld outbox in
`deferredCommits`, so `syncUntilIdle` runs the epoch-bound round even when the
adoption round applies no row. A request that carries `ADOPT_EPOCH`
and a `logEpoch` fails with `sync.invalid_request`. A stored epoch that
differs from the server's still resets the replica.

Upgrade notes: upgrade servers before clients. A 0.91.0 or older server skips
`ADOPT_EPOCH` as an unknown frame and answers epoch acquisition, which the new
clients handle as before, at the cost of the extra round trip. Old clients
never send the frame and receive acquisition from new servers. The conformance
harness fault `skipRestrict` is now `skipRequestFrames`, a list of request
frame types to drop.

### A segment download names its requested scopes to `resolveScopes`

SYNCULAR-SEGMENT-DOWNLOAD-AUTH-001. Every `GET /segments/:id` re-authorizes
(SPEC §5.5) and called `resolveScopes` for the actor's whole scope set; a
bootstrap of 59 segments ran it 59 times. `ResolveScopesArgs` gains
`phase: 'segment-download'` and `requested`, the download's
`X-Syncular-Scopes` map, on that call only. A resolver may answer for the
requested values only (SPEC §3.2 step 3): `'*'` for a requested variable
exactly when the full answer holds it, otherwise the requested values the
actor holds, and every other variable in full when it grants `'*'`. The
effective scopes, the digest and the 200/403/404 outcome are those of the
full answer. Signed URLs (`signedUrls`, `s3PresignedUrls`, SPEC §5.4)
remove the per-download call; a revocation reaches them when their TTL
elapses.

A segment download read the partition registry and then, in a second
statement, every backfill checkpoint of the partition. `touchPartition` now
returns `checkpointSchemaVersion`, the highest declared checkpoint version,
read in the registry statement: a PostgreSQL download issues 1 storage
statement instead of 2. SQLite reads it in the same atomic unit; D1, which
declares no checkpoints, returns `undefined`.

Upgrade notes:

- `resolveScopes` receives two optional fields; existing resolvers keep
  working.
- A custom `ServerStorage` returns `checkpointSchemaVersion` from
  `touchPartition` (type `PartitionTouch`): the highest `schemaVersion`
  among the partition's backfill checkpoints, `undefined` when it has none.
  A storage that wraps an in-tree storage passes it through.

## 0.91.0 release notes

0.91.0 applies encrypted rows segments faster and lets `coalesceMs` hold the
round that confirms idle (SYNCULAR-APPLY-ROWS-RATE-001,
SYNCULAR-ROUND-CLAIM-COALESCE-001). SSP2 and the wire version are unchanged.

Applying a rows segment imported the key into WebCrypto for every encrypted
value and decrypted a block's rows one after another. `@syncular/core` now
imports each key array once and reuses the `CryptoKey` until the array
changes, and a block's rows decrypt concurrently; the first failing row in
block order still decides the error. With 34 columns of which 17 are
encrypted, a segment applies at 9,600 rows/s in the OPFS worker (7,300 in
0.90.0) and 15,500 rows/s on Bun (5,600). Unencrypted tables apply as before:
39,000 to 42,000 rows/s at 12 columns and 2 indexes, 22,000 at 41 columns and
4 indexes, in the OPFS worker through a `SyncClient`.

`SyncIdleOptions.coalesceMs` holds the round that confirms idle after a round
that applied data and left nothing pending (SPEC §8.4), so units an app claims
in reaction to that data ride the next pull. `installSyncScheduler`, the
worker's `autoSync` loop and the worker's `skipEmpty` host drives pass the
handle's `coalesceMs`. Explicit `sync()` and `syncUntilIdle()` without the
option are unchanged. A negative or non-finite value fails with
`sync.invalid_request`. The Tauri and React Native bridges do not send
`coalesceMs` or `skipEmpty`: both are host policy, and the Rust host loops
schedule their own rounds.

Upgrade note: with `coalesceMs` set, a drive that applied data ends
`coalesceMs` later.

## 0.90.0 release notes

0.90.0 collects the work prepared as 0.87.0 to 0.89.0, which were not
published separately. The wire version stays 4; SSP2 gains the optional
`RESTRICT` request frame (0x07). It closes SYNCULAR-CURRENT-BASE-PENDING-001,
SYNCULAR-NATIVE-PENDING-COMMITS-001, SYNCULAR-COMMIT-DELIVERY-REACT-001,
SYNCULAR-BUMP-UNIT-GRANULARITY-001 and SYNCULAR-LIVE-WINDOW-RELOAD-001.

Breaking changes:

- On the Tauri and React Native bridges, `pendingCommits()` returns
  `OutboxCommit[]` instead of commit IDs; read `commit.clientCommitId`.
- `resolveCommitOutcome` on an outcome with a pending decision fails with
  `client.replacement_pending`.

Upgrade servers before clients to get the restricted bootstrap after a schema
bump.

### A live page loads only the changes it delivers

The live-section read loaded every candidate commit its 16 MiB budget
admitted, delivered `limitCommits` (1,000) changes, dropped the rest, and the
next round read them again: a client 290 commits behind read 420,807 change
rows to receive about 18,000. The candidate read on SQLite, D1 and PostgreSQL
now counts each candidate's changes per unit key, and the change read loads
candidates only until those counts reach the rest of the page. The cut and the
delivered commits are unchanged. With 290 commits of 62 changes on SQLite, a
client reads 17,980 change rows instead of 162,378 over the same 18 rounds.
No API or wire change. A custom `ServerStorage` that implements
`readLiveWindow` itself is unaffected; one that calls `readLiveWindowPages`
with its own candidate reader returns `changes` per key.

### A decision on a conflict waits for a proven base

`replaceCommitOutcome({ clientCommitId, sequence, replacement? })` appends a
held replacement commit for an active conflict or rejection and returns its id.
Without `replacement` it keeps the failed operations; with it, it records that
payload. The client sets each replacement operation's `baseVersion` on a
retained row to that row's retained `serverVersion` (0 when the server row is
absent). At the end of each completed sync drive it runs the `proveCurrentBase`
check for every decision pending when the drive began. A proven decision whose
rows are still at the recorded versions is written: the outcome becomes
`superseded` and the drive pushes the replacement. Any other result named in
SPEC §7.2.2 refuses the decision with the new client-local code
`sync.replacement_refused` and `details.reason`; the replacement becomes the
active rejected outcome with its retained intent. Offline, failed or exhausted
drives leave the decision pending. SPEC §7.2.2 specifies the state machine.

**Upgrade notes.**

- An `active` outcome may now carry `replacementClientCommitId`: that marks a
  pending decision. Code that treated the field as proof of `superseded` must
  check `resolution`.
- `resolveCommitOutcome` on an outcome with a pending decision fails with the
  new code `client.replacement_pending`.
- Resolving an outcome now takes the before-images of later pending commits on
  its rows again over the restored server base. Before, a later commit that was
  rejected after a resolution could restore the released intent.
- Replace an `await proveCurrentBase(outcome)` followed by `mutate` and
  `resolveCommitOutcome(..., 'superseded')` with one `replaceCommitOutcome`
  call, and render the pending state from `replacementClientCommitId`.

### `pendingCommits` returns outbox commits on every surface

The Tauri and React Native bridges returned bare commit IDs from
`pendingCommits()`, typed `unknown[]`, while the in-process client and the
worker handle returned `OutboxCommit` objects. All four now return
`OutboxCommit[]`: `seq`, `clientCommitId`, `createdAtMs` and `operations`,
each operation in its schema-agnostic local form with bytes as
`{ "$bytes": "<hex>" }`. The Rust core adds `pending_commits()` and the
command bridge a `pendingCommits` command, both emitting the TypeScript JSON;
conformance scenario `offline/pending-commits-shape` pins it on both cores.
The Rust outbox gains a `created_at_ms` column; a commit queued before the
upgrade reports `createdAtMs: 0`. `pendingCommitIds` stays for the Kotlin,
Swift and Flutter bindings. The Rust core orders the keys inside an
operation's `values` alphabetically and TypeScript in column order; compare
the objects, not their JSON text.

Upgrade note: code on the Tauri or React Native bridge that treated
`pendingCommits()` entries as strings reads `commit.clientCommitId` instead.
`SyncClientLike.pendingCommits` is now typed
`OutboxCommit[] | Promise<OutboxCommit[]>`; a custom client passed to the
React provider must return that shape.

### `commitDelivery` on every surface and `useCommitDelivery`

`commitDelivery(id)` is now on `SyncClientLike`, the browser worker handle and
the Tauri and React Native bridges, with the same three states as the
in-process client and the Rust core: `pending` while the outbox holds the
commit, `known` with its final outcome, and `unknown` when neither the outbox
nor the outcome journal holds the ID. `unknown` separates an outcome that
retention removed from a commit still waiting for the server. The bridges read
it through `snapshotRead`, as the Rust core's `commit_delivery` does. The
Kotlin, Swift and Flutter bindings do not expose it.

`useCommitDelivery(ids)` returns `{ deliveries, isLoading, error }`. It reads
every listed commit in one `snapshotRead` and re-reads on change batches that
carry the outbox count or an outcome-journal change; it does not poll. An app
that waited for the server acknowledgement by hand can read the hook instead.

### A schema bump re-bootstraps only a unit's changed tables

A unit that covers tables a bump changed and tables it kept used to reset as a
whole: it dropped its cursor and downloaded every covered table again. SPEC
§7.4.3 records the new decision (2026-11-18). The client keeps the unit's
cursor `C` and its kept tables' rows, and sends the new `RESTRICT` request
frame (`0x07`, `{cursor, tables}`) right after the unit's `PROGRESS`. The
server bootstraps only the listed tables at its snapshot `S`; the unit then
joins live at `C`, and the row-version guard turns the changes in `(C, S]`
into no-ops for rows it already holds. A cursor below the pruning horizon gets
`SUB_START` reset with `sync.cursor_expired`, and the unit bootstraps whole.

A server that predates `RESTRICT` skips it as an unknown frame (SPEC §1.2
rule 2) and serves the whole unit. The client drops the restriction at the
first segment of a table it kept and applies the bootstrap by the ordinary
rules. Upgrade servers before clients to get the restricted bootstrap.
Replicas gain a `restriction` column in `_syncular_units`, added on open.

A bump reset now keeps every unit's echo, so a revocation answered before the
re-bootstrap still purges the kept tables' rows. 0.86.0 dropped the echo and
could leave those rows in place.

## 0.86.0 release notes

0.86.0 reports a whole unit bootstrap in progress
(SYNCULAR-PROGRESS-UNIT-TOTAL-001), applies rows segments next to retained
failed rows about eight times faster (SYNCULAR-APPLY-ROWS-RATE-001), widens
segment downloads and drops empty rounds on a cold start
(SYNCULAR-SEGMENT-PREFETCH-001, SYNCULAR-ROUND-CLAIM-COALESCE-001), and gives
the browser worker a blob-cache cap (SYNCULAR-WORKER-BLOB-CACHE-CAP-001). The
wire version is unchanged; SSP2 gains one additive frame.

**Breaking: blob-cache cap.** `SyncClientConfig.blobCacheMaxBytes` moved to
`limits.blobCacheMaxBytes`, the key the Rust core already reads. Move the
option into `limits`; the top-level field is gone. `createSyncClientHandle`
forwards `limits` to its worker core, so a browser worker's blob cache now
honors the cap. Before, a worker could not set one and its cache had no bound.

**Unit progress.** A fresh bootstrap counts its unit's rows on the row-scope
index and states them in the additive `UNIT_EXTENT` frame (0x1E) after each
bootstrap `SUB_START`. `SyncProgress.unitRowsTotal` and `unitRowsProcessed`
carry the count across segments, rounds and a retried round through the resume
token. The processed count only rises, the total never falls below it, and a
completed bootstrap ends with both equal. Against a server that predates the
frame, both fields stay absent. Both cores, the Rust local authority and
`ServerStorage.countScopedRows` on SQLite, D1 and PostgreSQL implement it; a
custom storage adds `countScopedRows`.

**Apply rate.** A rows or image segment applied to a table holding retained
failed rows wrote the failure journal for every landing row and re-read every
retained intent's unique conflicts per row. Each 1,000-row block now writes the
server base only of rows that have a retained row and refreshes those conflicts
once. With ten retained rows on a table with a unique index, a 10,000-row
segment of a 12-column table applies at 48,356 to 49,358 rows/s in the OPFS
worker, up from 6,015 to 6,092 in 0.85.0; updates went from 4,757 to 40,486
rows/s or more. Tables without retained rows apply at the same rate as before.

**Downloads and rounds (TypeScript client).** `limits.segmentPrefetch` sets how
many segment downloads of one pull response run at once (default 4); SQLite
images stay at two. `installSyncScheduler` and the browser worker handle accept
`coalesceMs`: a queued drive waits that many milliseconds, so claims and writes
made in one burst ride in one pull. The scheduler, the worker's `autoSync`
loop and the realtime supervisor drive with `syncUntilIdle({ skipEmpty: true })`,
which ends without a request on a replica with no unit, no outbox commit and no
unit list left to clear (SPEC §8.4 host policy). `syncUntilIdle()` without the
option and `sync()` still send a request. The Rust core is unchanged: it
downloads segments one at a time and its host loops keep their rounds.

## 0.85.0 release notes

0.85.0 adds alternative write sets (SYNCULAR-ALTERNATIVE-SCOPE-WRITE-001) and
lets a scope column outside the owner set be NULL (SYNCULAR-SCOPE-NULL-001).
SSP2 and the wire version are unchanged.

`writeScopeVariables` accepts a list of alternative sets, such as
`[['facility_id'], ['centre_window_id']]`. The first set is the owner set. Any
set that matches the stored row admits an update or a delete; only the owner
set admits an insert or a `rescope`, so a holder of another set edits only rows
that already carry its value. Clearing that column through a server-side
`rescope` or command removes the holder's read and write access together. The
single-set form `writeScopeVariables: ['facility_id']` keeps its meaning.

A scope column of a variable outside the owner set may be NULL. The row then
has no stored scope for that variable: no unit over it receives the row, no
set containing it admits a write, and the row stays readable through its other
scopes. A schema bump re-keys such rows without
`sync.storage.scope_value_missing`. A NULL in an owner-set column is still
refused with `sync.forbidden`. The TypeScript server and the Rust local
authority apply the same rules (SPEC §3.1, §3.4).

## 0.84.0 release notes

0.84.0 removes duplicated and unused code: 45 files, 465 lines fewer. SSP2
and the wire version are unchanged. It breaks Rust transport implementations
and removes several exports.

**Rust transport.** `Transport::realtime_connect(&mut self, client_id: &str)`
replaces both `realtime_connect` without arguments and
`realtime_connect_for_client`. `HostTransport::new_from_config` is removed;
use `HostTransport::from_config`. Host glue moved into `syncular-command`,
which no longer exports `bytes_to_hex`, `hex_to_bytes`, `parse_limits`,
`parse_encryption` or `parse_previous_version_context`, and `syncular-ffi` no
longer re-exports `transport`.

**TypeScript.** `SyncClient.leaseRemainingMs`, `isBlobRef`, `d1Storage` and
`queryNameFromFile` are removed. The SQLite and PostgreSQL server storages and
the D1 storage share one copy of the stored-row decoders.

**Schema check.** SQLite and PostgreSQL storage refuse a database whose stored
schema is newer than the configured one with `sync.storage.schema_changed`, as
D1 already did.

**Upgrade.** Rename each `impl Transport` method to
`realtime_connect(&mut self, client_id: &str)`; an implementation that had
both methods keeps the `_for_client` body under the new name. Pass the client
id at each `.realtime_connect()` call, and replace `new_from_config` with
`from_config`.

## 0.83.0 release notes

0.83.0 lets a patch follow an upsert of its row in one commit
(SYNCULAR-PATCH-AFTER-CREATE-001) and gives each sync round an identity
(SYNCULAR-ROUND-IDENTITY-001). SSP2 and the wire version are unchanged.

`mutate` resolved each sparse patch against the local row as it stood before
the batch, so `mutate([upsert, patch])` of one new row threw
`sync.row_missing`, although the server applies both operations in order.
The TypeScript and Rust clients now judge a patch's existence and its
scope-column equality against the row the batch's earlier upserts and
deletes leave. A patch after a delete of its row in the same batch still
raises `sync.row_missing`. SPEC §7.1 and B.21(i) state the rule; the
conformance scenario `sparse-rows/patch-reads-earlier-operations-of-its-commit`
covers both cores. Upgrade note: omit `baseVersion` on a patch that follows an
earlier write of its row in the same commit; the server judges it against the
row that write left.

Diagnostics `lastRound` carries `epoch` and `attempt`, and every progress
snapshot carries the same `epoch` (SPEC §7.6, §7.7). `attempt` is the
progress attempt that ran the round; `epoch` is a random string each client
core generates when it starts, so attempts restart at 1 under a new `epoch`
after a Worker handover or a process restart. Count rounds by
`(epoch, attempt)`: `completedAtMs` repeats under an equal or frozen clock.
Every progress attempt now ends in exactly one `lastRound`. The TypeScript
client no longer records a failed round for a `sync()` refused with
`sync.offline` before it starts, matching Rust. The Rust client ends a round
it abandons mid-flight (realtime loss, disconnect, security teardown, reset,
local purge) as failed with `client.round_cancelled` instead of leaving
progress `running`, matching TypeScript. The conformance scenario
`observation/round-identity` covers both cores.

## 0.82.3 release notes

A live section's change read visits only its candidate commits
(SYNCULAR-LIVE-WINDOW-SCAN-001). The candidate read already found the commits
above each unit key's bound, but the first change read of a pull bound its
lower commit at -1, so it walked every change of the partition up to the last
candidate. On SQLite it also parsed the bound key array again for every
change it visited.

- `readLiveWindow` on SQLite, D1 and PostgreSQL storage loads changes only
  for the candidate commits the byte budget admits, by `(partition,
  commit_seq)`. SQLite materializes the key list once per statement.
- Diego's shape on SQLite (160,000 changes in commit 1, 84 unit keys with
  bound 25, live window over commit 26): 3,910 ms -> 0.4 ms. The server
  answers nothing else while the read runs, so pushes no longer wait on it.
- The delivered commits are unchanged.

**Upgrade notes.** None.

## 0.82.2 release notes

A registered query under the partition lock writes held-back rows only when
it reads their table (SYNCULAR-PUSH-QUERY-SAVEPOINT-001, SPEC §6.4). Since
0.82.0 PostgreSQL storage holds a commit's writes back; before any registered
query it took the commit's savepoint and wrote them. Diego's day-note
validator reads memberships, facilities, workspaces, participants and
connections, none of which the commit writes, and still paid both statements.

- A read flushes held-back writes, and takes the savepoint, only when one of
  the tables it reads has a held-back row or a held-back commit append whose
  changes name it (the appends carry delete tombstones). Otherwise it runs
  directly.
- `queryAuthoritative` uses the query's declared tables. That set is exact:
  the plan's relations must match the declared tables one to one, and every
  relation occurrence reads a derived relation over one of them. `scanRows`,
  `scanRowsByIndex`, `prefetchRows` and `getTombstone` use their named
  table. The check runs per statement, so a row staged between scan pages
  still flushes.
- Statements under the lock for a one-row commit with one registered-query
  validator over unwritten tables: 8 -> 6 (`BEGIN`, lock, admission, query,
  one write, `COMMIT`). A query over a written table runs as in 0.82.0.

**Upgrade notes.** None.

## 0.82.1 release notes

A `json` column reads as JSON text on every storage
(SYNCULAR-QUERY-JSON-TYPE-001, SYQL §6, REMOTE §2).

- Registered queries: `queryAuthoritative` (storage-level and
  transaction-bound) and remote registered queries run through one derived,
  partition-filtered relation. On PostgreSQL a json column is `jsonb`, and
  every driver returned it parsed; SQLite and D1 return text, as do `getRow`,
  pulls and the generated row type. The derived relation now selects a json
  column as `CAST(col AS TEXT)`. PostgreSQL renders the `jsonb` form
  (`{"b":1,"a":2}` reads as `{"a": 2, "b": 1}`); SQLite and D1 return the text
  verbatim. Inside a registered query a json column is text on PostgreSQL as on
  SQLite, so `jsonb` operators do not apply to it.
- Row writes: Bun.sql JSON-encodes a string bound to a `jsonb` column, so row
  upserts and the schema-bump rewrite stored every json column and
  `_sync_scopes` as a JSON string. Both now bind as text before the JSONB cast,
  as do the reaction payload and failure columns. node-postgres and PGlite
  were not affected.
- The remote-query json normalizer requires a string and validates it; it no
  longer stringifies other values, and a JSON string document such as
  `"sieve"` reads correctly.

**Upgrade notes.** Remove a `cast(... as text)` on json columns in registered
queries. A deployment on Bun.sql keeps its double-encoded projections until a
schema bump rewrites the table from the payload.

## 0.82.0 release notes

PostgreSQL pushes hold the partition lock for fewer statements
(SYNCULAR-PUSH-LOCK-STATEMENTS-001, SYNCULAR-PUSH-QUERY-CURSOR-001, SPEC §6.4).
Each statement under the lock costs one round trip; Diego's coordinator pays
4.7 ms per statement, so a one-row push held the lock for 10 of Syncular's
statements, about 47 ms.

- The lock read returns `max_commit_seq`, and the storage numbers each commit
  from it without a statement. The append advances the cursor by the commit
  count and fails the transaction if the database disagrees.
- The admission statement after the lock also runs the §9 settlement and the
  §6.3.2 watermark.
- A commit's rows, blob references and commit append are held back in memory;
  closed commits and their results go to the database with the transaction's
  next statement or before `COMMIT`, bound as JSON text.
- A commit takes its savepoint only when its writes must reach the database
  before it closes (a scan, a registered query, a delete, a unique-index
  upsert, a reaction insert). `getRow` and `getRows` answer held-back rows from
  memory.
- A registered query under the lock takes its cursor from the lock read; the
  separate `SELECT max_commit_seq` is gone.
- Statements under the lock, `BEGIN` and `COMMIT` included: one one-row commit
  10 -> 5; ten one-row commits in one request 37 -> 5; Diego's day note with
  one registered-query validator 11 -> 7 plus the query.
- Ceiling benchmark, reference app with a 4-read validator, PostgreSQL 17:
  below 1 ms round trip, one-commit requests 20.9 -> 50.9 commits/s with one
  pusher and 65.8 -> 141.1 with ten; at 3 to 5 ms, 9.7 -> 13.5 and
  24.4 -> 40.8.
- A relational constraint that fails on a closed commit's held-back rows
  aborts the transaction, so no commit can be rejected alone. The server then
  rolls back and runs the request once more with every commit written behind
  its savepoint before it closes, and validators run again, as on a client
  retry. Only a constraint on a table without a unique index (for example a
  host `CHECK`) reaches this path.
- SQLite and D1 are unchanged.

**Upgrade notes.** Custom storage adapters: `preparePushApply` takes an
optional `{ closeEagerly }`, and a storage that holds closed commits' writes
back throws `ClosedCommitConstraintError` when a constraint fails on them. The
shipped storages need no change.

## 0.81.0 release notes

The revision of an empty first answer notifies only queries that ask for it
(SYNCULAR-QUERY-FIRST-ANSWER-RENDER-001, SPEC §7.5). Since 0.72.2 a live query
published an empty answered read with pending coverage once, for its revision
alone, with its phase still `loading`. Every consumer of every query
re-rendered for it: on a cold start of Diego's plan 39 of 42 render commits,
for one view 21 of 24.

- `publishFirstAnswer` (default `false`) on `ReactiveQuerySpec` and on the
  `useRawSql` options, which `useQuery` inherits. With it, a query behaves as
  in 0.72.2 to 0.80.0. Without it, the first answer's revision is stored and
  `getSnapshot` returns it, but observers are not notified, like any other
  revision-only change.
- The Tauri and React Native bridges use the same hooks and store, so they
  take the option the same way. The Rust client has no live-query layer.

**Upgrade notes.** A query that distinguishes an empty answered read from an
unread one by its revision, while its phase is still `loading`, must now pass
`publishFirstAnswer: true`.

## 0.80.0 release notes

A host announces grown scopes to connected clients
(SYNCULAR-SCOPE-GROWTH-NOTICE-001, SPEC §8.7, §8.9). `refreshScopes` stops
the scopes a narrowed grant lost; a grown grant had no counterpart. A client
registers only the units it knows, so an app with discovered units had to
poll its discovery, and in Diego a one-minute poll cost half of production's
coordinator time.

- Wire: a new server-to-client realtime event
  `{"event":"scopes","data":{"timestamp":<ms>}}`. It carries no scopes, units
  or cursor, re-resolves nothing, raises no sync-needed signal and starts no
  round. It is an event name, not a wake reason, because §8.3 closes the wake
  reason set; every client ignores an unknown event name (§8.1), so clients
  that predate it skip it.
- Host: `RealtimeHub.announceScopes(partition, actorIds)`, and
  `durableObjectRealtimeNotifier(...).announceScopes`, which relays through
  the partition object to every shard like `refreshScopes`; a failed shard
  relay is retried on the alarm.
- Client: `onScopesChanged(listener)` on `SyncClient`, the worker handle
  (every tab), `NativeBridgeClient` (Tauri and React Native) and React's
  `SyncClientLike`; `SyncClient::drain_scopes_changed()` in Rust; the FFI and
  the Tauri plugin emit `{"type":"scopes-changed"}`, which the Swift, Kotlin
  and Flutter event channels pass through.
- Delivery is best effort per connected session with no replay on connect, so
  run discovery when realtime becomes connected as well.

**Upgrade notes.** None required. A Worker and its Durable Object classes
deploy from the same release, as before.

## 0.79.3 release notes

OPFS replicas cache 64 MiB of pages (SYNCULAR-PRIVATE-WIDE-ROUND-001, SPEC
§5.3). A cold private Chromium window loaded Diego's catalogue (7 release units,
13 image ranges, 430 MB) in 89.5 and 100.6 s with wide rounds, against 39.1
and 55.3 s with one range per round, and the visited edition found nothing
afterwards. The client never held more than two image bodies and loaded the
visited unit first. SQLite's 2,000 KiB default cache holds 31 pages of 64 KiB,
and every miss is an access-handle call of about 0.27 ms in a private window.
Two first-page clears of empty units on an 87,267-row table, whose indexes did
not lead with the units' scope columns, took 62 to 70 s each.

- Both cores open an OPFS replica with `PRAGMA cache_size=-65536`
  (TypeScript `openPersistentWasmDatabase`, the Rust wasm32 file replica).
  Native storages keep SQLite's default.
- A rows segment's first-page clear lists the cleared rows only when the
  outbox holds commits or the failed overlay retains rows of the table, as the
  image path already did, and writes retained bases only when the table has
  retained rows. An empty unit's clear walks the table twice instead of four
  times.
- Diego's measurement script against production, cold private window, two
  runs each: wide rounds 196.9 and 219.2 s with no search hits before, 14.2
  and 36.3 s with all 16 hits after; one range per round 89.7 and 99.4 s
  before, 42.1 and 33.7 s after. Persistent window, wide: 20.5 and 16.2 s
  before, 11.7 and 12.9 s after. A 32 MiB cache still took 88 to 120 s.

**Upgrade notes.** Give each windowed table an index whose first columns are
the scope columns of its units; a table larger than the cache is otherwise
read from OPFS for every unit that starts. A `maxSnapshotPages: 1` that only
worked around this can go.

## 0.79.2 release notes

PostgreSQL list parameters bind as JSON text on every driver. Since 0.78.0 the
push admission read bound the request's client commit ids as a JS array
against `client_commit_id = ANY($4::text[])`. node-postgres, Bun.SQL 1.4.4 and
PGlite encode a JS array as a PostgreSQL array; Bun.SQL 1.4.0 sends it as
plain text (`['a', 'b']` becomes `'a,b'`), so every push on that driver
failed with `malformed array literal`. The admission read, the bulk row read
and the two commit-summary reads now bind `JSON.stringify(list)` and expand it
with `jsonb_array_elements_text`, as the rest of the storage already did. The
PGlite storage contract refuses a JS array parameter, so a regression fails
the gate on any driver.

Concurrent `PostgresServerStorage.migrate()` calls are safe. Several server
processes migrating an empty database at once failed with `type
sync_partitions already exists`, because concurrent `CREATE TABLE IF NOT
EXISTS` races in `pg_type`. When the fingerprint probe finds the schema
stale, `migrate()` now applies the DDL in a transaction that first takes
`pg_advisory_xact_lock(hashtext('syncular.migrate'))` and probes again under
the lock; the processes that lose find the schema current and return. A
current schema still costs one probe and no lock.

The partitions page publishes measured ceilings of one partition on
PostgreSQL (SYNCULAR-PARTITION-CEILINGS-001): PostgreSQL 17.12, Apple M5 Pro,
a one-row commit with a commit validator doing four reads, round trips below
1 ms and of 13 ms, 1 to 200 pushers and 20 pull-only readers. At 13 ms a
one-commit request holds the partition lock for 12 statements, about 150 ms,
so one partition applies 6 to 7 commits a second; ten-commit requests reach 10
to 11. Pull-only rounds take no lock and are unaffected by saturated pushes.
`bun run load:ceiling --app <module>` reruns the matrix with an app's own
server and validator (`load/README.md`).

**Upgrade notes.** None.

## 0.79.1 release notes

A new OPFS replica uses 64 KiB pages (SYNCULAR-OPFS-WRITE-CALLS-001, SPEC §5.3).
In a private window each `FileSystemSyncAccessHandle` call costs about 0.27 ms
(0.007 ms on disk) whatever its size, and `opfs-sahpool` writes one page per
call, so an image import spent 92 % of the worker's time in `write`.

- `openPersistentWasmDatabase` sets `PRAGMA page_size=65536` on open. SQLite
  applies it only to a database without tables, so existing replicas keep
  their page size; there is no migration. The Rust wasm32 file replica, also on
  `opfs-sahpool`, does the same. Native Rust storages keep SQLite's default.
- Apple M5 Pro, Chromium, 60,572 codes of about 2 KB and 78,540 relations in
  32 MiB range images, two runs each. Ephemeral context: 4 KiB 88.4 and
  105.6 s, 16 KiB 14.7 and 30.1 s, 32 KiB 4.6 and 9.6 s, 64 KiB 3.7 and 4.7 s.
  Persistent context: 4 KiB 4.9 and 4.2 s, 64 KiB 2.5 and 2.6 s.
- Small writes show no consistent amplification at 64 KiB: a one-row mutation
  with its outbox entry took 3.3 to 3.4 ms at 4 KiB and 3.3 to 6.5 ms at
  64 KiB on disk; a pull applying one commit 8.6 to 9.9 ms against 8.5 to
  9.6 ms.
- The 250 ms chunk rule is unchanged: at 64 KiB the import commits in 27 to 28
  chunks in both contexts, where 4 KiB in memory shrank it to 136 to 139.

**Upgrade notes.** An app that set `page_size` itself in an `openDatabase`
override can drop it; replicas it created keep their page size.

## 0.79.0 release notes

A Workers topology on PostgreSQL that keeps rounds out of the partition's
Durable Object (SYNCULAR-WORKERS-PULL-TOPOLOGY-001, SPEC §6.8, §8.7, §8.9). The
documented setup forwarded every `/sync` request to the partition's object,
which also held every realtime socket; in Diego's production one object
carried 1,172 requests in three hours, and private segment downloads waited
3.3 s on average.

- `WorkersRealtimeOptions.shard(identity, request)`: with it, `/sync` and
  `/operations` run in the stateless Worker. Pushes stay serialized by the
  PostgreSQL partition lock (§6.3) wherever the round runs. Realtime sockets
  live in shard objects named by the partition and the shard key; the
  partition's object holds no socket, keeps the registered shards in its
  storage and relays each commit to them. Each commit costs one request plus
  one per shard that holds sockets. D1 together with sharding is refused.
- Delivery: a relay to a shard that fails with anything other than the shard's
  404 is retried by the partition's object on its alarm, and the shard wakes
  the affected sessions with `catchup-required`. The hop from the applying
  Worker to the partition's object runs inline and is retried three times in
  `waitUntil` (250 ms, 1 s, 4 s); after the last failure the server emits
  `realtime.relay_failed`, and the push stays successful.
- `refreshScopes(partition, actorId?)` on the notifier reaches every shard,
  so a revoked grant stops deltas to sessions in every object.
- `prepareReadTransaction(tx, version, checkpoints)` and the optional
  `StorageTransaction.pinSnapshot`: one consistent read without the push
  lock (PostgreSQL `REPEATABLE READ READ ONLY`). A scope resolver should read
  its authority graph this way, so a pull never waits on a push. D1 answers
  `sync.storage.snapshot_unsupported`.
- §8.7 fix, all realtime hosts: a registration reload at the end of a round or
  after an HTTP pull that removes or narrows a unit the client still lists now
  wakes the session with `catchup-required`. Before, the session kept the
  rows until some later pull.

**Upgrade notes.** `durableObjectRealtimeNotifier(namespace, { waitUntil,
events?, retryDelay? })` requires `waitUntil` (pass `ctx.waitUntil` bound
to the request context, or the Durable Object state's). The
`/__syncular_realtime/wake` path is gone; a Worker deployed with this
release must deploy its Durable Object classes from the same release.
`DurableObjectStateLike` gains `waitUntil` and storage
`get`/`put`/`delete`/`list`, which real Durable Object state already has.

## 0.78.3 release notes

A reapplied image keeps the FTS entries of the rows it does not replace
(SYNCULAR-FTS-IMAGE-REAPPLY-001, SPEC §2.4, §5.3). The TypeScript client copied
image rows with `ON CONFLICT DO UPDATE ... WHERE excluded version > held`.
The projection's BEFORE INSERT guard fires before conflict resolution and
removed the entry of every held row; for a row at the same version the update
was skipped, so no AFTER trigger wrote the entry back. Any range received again
for held rows lost their search: a changed range size, a re-bootstrap whose
rows another unit keeps, overlapping units.

- The image copy filters out rows the replica holds at the same or a newer
  version, and the upsert for the remaining rows is unconditional. Only rows
  that land reach the table write, and the existing triggers keep their
  entries. The Rust client was not affected: its triggers sit on the visible
  table, which the image path writes only for rows that landed.
- Both cores compare the entry count of each FTS projection's mapping table
  with the row count of its table on open and rebuild the projection when they
  differ. On Diego's damaged replica (114,007 rows, 74,737 entries) the
  rebuild restored all 114,007 entries in 4.2 s once; the check costs about
  7 ms per open for a 114k-row table.

**Upgrade notes.** None. Affected replicas repair on their first open.

## 0.78.2 release notes

A bootstrap round cut between the chunks of a range image resumes after them
(SYNCULAR-BOOTSTRAP-DEADLINE-RESUME-001, SPEC §5.3, §5.6, §7.8). The §5.6
applied-segment record lived in memory and named only segments applied
completely. A cold private Chromium window applies 32 MiB ranges at about
0.27 ms per OPFS call; the 60 s round bound cut rounds in the middle of a
range, and each next round fetched and applied that range from its first row
again. A recreated client or worker lost the record and reapplied every range
since the last `SUB_END`.

- Both cores keep the record in `_syncular_units.applied`, added on open: per
  segment, the rows the unit applied at its current cursor and resume token.
  An image records its count in the transaction of each chunk; a rows segment
  records its `rowCount` with its last block.
- When the next pull presents the same cursor and token, a segment whose
  record holds its `rowCount` is neither downloaded nor applied, and an image
  whose record holds fewer rows continues after that count in primary-key
  order without a first-page clear. A cursor or token change and a local reset
  end the record; the in-memory record used to survive a local reset.
- TypeScript: the per-round bound of `syncUntilIdle` restarts after each image
  statement (at most 1,024 rows) and every 1,024 rows of a rows segment, so it
  measures time without progress. A round that keeps importing is never cut; a
  transport that never answers still ends in `sync.idle_timeout` after
  `timeoutMs`. The Rust client applies after a round's network calls and
  needed no change there.

**Upgrade notes.** Drop a `maxSnapshotPages: 1` that only kept rounds under
the deadline.

## 0.78.1 release notes

A reload never evicts a held window unit before the app could claim it
(SYNCULAR-WINDOW-RELOAD-CLAIM-001, SPEC §4.8, §7.8). The reactive store's claim
group for a window base started with no knowledge of the core's window, and
`setWindow` names the whole window. After a reload the first claim to flush
therefore released every persisted unit it did not name: on a catalogue with
seven held releases, a query's coverage claim for one evicted the other six.

- A claim group reads `windowState(base)` once before its first edit and keeps
  the units it finds as unclaimed. Each flush sends the claimed units plus the
  unclaimed ones. A unit leaves the unclaimed set the first time a claim names
  it and is evicted from then on when no claim names it.
- Disposing the store releases only its own claims; units it never claimed stay
  held. A unit that no claim names after a restart stays registered until the
  app claims and releases it once.
- `useWindow(base)` and `store.window(base)` carry `loaded`: false until the
  first window read returns, so `units: []` before it no longer looks like an
  empty window.
- Core `setWindow` is unchanged, so the Rust client and the native bindings
  are unaffected; the claim coordinator exists only in the TypeScript reactive
  store that the React, Tauri and React Native bindings use.

**Upgrade notes.** Remove a `windowState` read before the first claim and a
`claimCoverage: false` that only guarded against reload eviction.

## 0.78.0 release notes

One push request applies in one storage transaction (SYNCULAR-PUSH-ROUNDTRIPS-001,
SPEC §6.4). Each commit of a request ran its own transaction with its own
partition lock, serve-gate read and idempotency read. Over Hyperdrive at about
13 ms a statement, a 10-commit request held the lock for over a second.

- PostgreSQL and SQLite: one transaction and one partition lock per request.
  One statement reads the serve gate, the idempotency record of every commit
  and the row read-ahead of every commit. Each commit runs behind its own
  savepoint (savepoint, row upsert, commit append), so a rejected commit rolls
  back only itself and keeps its stored result; the other commits keep their
  order and consecutive commit sequences. The results reach `sync_push_results`
  in one statement before `COMMIT`.
- PGlite, 10 one-row commits: 82 statements in 10 transactions before, 37 in
  one after. An idempotent replay of the request: 22 statements before, 4 after.
- PUSH_RESULT frames, realtime notifications and `reaction.queued` events
  leave after the request commits, in commitSeq order, and never for a
  rolled-back commit. The first PUSH_RESULT used to arrive after the first
  commit.
- A failure that is not a commit's own rejection (lost connection, storage
  error other than a constraint violation, hook exception) rolls back the whole
  request without a PUSH_RESULT; the client retries it.
- D1 cannot read its own staged writes across commits, so it keeps one
  `db.batch` per commit under the request's single serialization, gate read
  and idempotency read. After a later failure the server notifies realtime of
  the commits already persisted, and the retry replays them as cached.

**Upgrade notes.** Custom storage adapters: `StorageTransaction.preparePushApply`
takes every commit of the request (`PushApplyCommit[]`) and returns
`persisted` as a function of the client commit id;
`commitRejectedPushResult` is replaced by `rejectPushCommit`, which rolls
back to the commit's savepoint and leaves the transaction open;
`putPushResult` closes a commit. A storage that persists each commit when it
closes sets `persistsCommitsOnClose`. The shipped storages need no change.

## 0.77.4 release notes

A claim that widens a window no longer waits for the running sync round
(SYNCULAR-READ-DURING-APPLY-001, SPEC §7.8). Local reads in the browser worker
already ran between import chunks. `setWindow` did not: it ran on the operation
chain that `#runSync` holds for the whole round, segment downloads and image
imports included. A reactive claim that added an already complete unit
therefore left its query `loading` until another unit's 36 MB range image
finished importing.

- A widen registers its units at once, each value in its own transaction, the
  way `subscribe` does. A shrink still waits for the round, because eviction
  yields between its chunks. A later change of the same base supersedes a
  shrink that has not started, so a unit removed and re-added keeps its rows.
- Headless Chromium, 32 MiB range images, 60,000 rows importing for another
  unit, a new query over 2,000 complete rows: ephemeral profile 7,147 ms and
  29 chunks before, 178 ms and 2 chunks after; persistent profile 504 ms
  before, 64 ms after.
- The Rust client runs window changes on its serialized owner, which holds
  the whole round; a native claim that widens still waits for the round.
  Native reads go through the snapshot reader and do not wait.

**Upgrade notes.** None.

## 0.77.3 release notes

`scanRows` seeks the scope variable with the fewest index entries
(SYNCULAR-SCAN-SELECTIVE-VARIABLE-001). A scan whose filter carries two or more
scope variables sought `sync_row_scopes` with the alphabetically first one and
checked the others per row. For a catalogue with one availability and 20
releases, the bootstrap of one release therefore read the index entries of all
100,000 rows.

- Every shipped storage (PostgreSQL, its batched pull path, SQLite on Bun and
  Node, D1) counts each variable's index entries for its values in one
  statement, capped at max(64, `limit`) and growing fourfold up to 65,536 while
  several variables tie at the cap. It seeks the variable with the fewest;
  ties go alphabetically.
- A variable with no entry for its values ends the scan after that statement
  with no rows. A single-variable filter needs no count.
- The storage remembers the choice for up to 1,024 filters, so the later pages
  of a bootstrap count nothing. The choice changes which index range a scan
  reads, never its rows or their order.
- PostgreSQL 17, 100,000 rows in 20 releases: one release's bootstrap went from
  100,000 index entries in 101 statements (1,525 ms) to 57,000 in 9 (117 ms);
  a release without rows from 1,563 statements (75.7 s) to one (0.8 ms).

**Upgrade notes.** None; results and paging are unchanged.

## 0.77.2 release notes

A drive deadline that elapses across completed rounds ends the drive as budget
exhaustion (SYNCULAR-DRIVE-DEADLINE-001, SPEC §7.8). A bootstrap whose rounds
each took 40 % of the 60 s deadline failed in its third round with
`sync.idle_timeout`, a failed `lastRound` and failed progress, although every
round had applied rows.

- Both cores check the deadline on the client clock before each round after
  the first. A drive past it resolves with `budgetExhausted: true` and the
  aggregate report, records no failed round and leaves progress at its last
  completed round.
- Each round is bounded by `timeoutMs` from its own start. A round that
  reaches the bound fails with the retryable `sync.idle_timeout` (details
  `timeoutMs`, `rounds`), so a transport that never answers still ends the
  drive. A drive therefore ends at most one round bound after its deadline.
- The Tauri plugin's owner thread and the React Native auto-sync loop now
  start the next drive at once after an exhausted drive, as
  `installSyncScheduler` and the worker core already did. The Tauri
  `syncUntilIdle` command accepts `timeoutMs`.
- Rust: `PreparedSyncRound::set_idle_deadline` sets the bound for a host that
  drives rounds itself; Rust now emits the 250 ms background intent after
  `sync.idle_timeout` like TypeScript.

**Upgrade notes.** A caller that treated `sync.idle_timeout` as the signal
to drive again receives `budgetExhausted` in the progress case instead.

## 0.77.1 release notes

Row and commit validators receive the authentication context
(SYNCULAR-VALIDATOR-CONTEXT-001, SPEC §1.1, §6.7). Since 0.75.0 the context
`authenticate` returns reached `resolveScopes`, grants and leases, but a
validator saw only the actor, so a host could not refuse the pushes of one
session while the same person pushed from another device. `ValidateCommitInput`
and the row validators' `ValidateContext` now carry `context`, on HTTP and
socket pushes alike.

**Upgrade notes.** None; the field is optional and absent without a context.

## 0.77.0 release notes

A schema bump keeps the tables it did not change (SYNCULAR-SCHEMA-BUMP-KEEP-ROWS-001,
SPEC §7.4.3). The §7.4.3 reset dropped every synced table on every client at
every schema version change, so two deploys made every visitor of a public
catalogue download 424 MB and then 177 MB again.

- Typegen gives every table a `generation`: a hash of its columns, primary
  key, scopes, references, indexes and FTS projections plus the names of
  every migration that names the table. Typegen already refuses data
  statements in migrations, so no migration changes rows outside the commit
  log.
- Both cores persist the generations with the schema marker. Across a bump a
  table whose generation is unchanged keeps its rows, indexes and acknowledged
  retained rows; its FTS projection is rebuilt locally from the kept rows. A
  unit whose covered tables are all kept keeps its cursor, resume token and
  echo, and the next round continues from it. Every other table and unit
  resets and re-bootstraps as before, and the outbox replays as before.
- A table whose scopes changed counts as changed and re-bootstraps. A unit
  that covers a kept and a changed table re-downloads both: give a large,
  stable table its own scope variable.
- A schema without generations (hand-written) keeps the full reset. A replica
  written before 0.77 persists its generations when 0.77 opens it at the same
  schema version; a bump in the same deploy as the upgrade still resets fully.

**Upgrade notes.** Regenerate with typegen so the client schema carries
generations. Ship 0.77 without a schema version change first, so clients
persist the generations before the next bump. The public
export `dropAndRecreateSyncedTables` is replaced by `resetLocalReplica`.
Keep tables you do not change out of migrations: a migration that names a
table changes its generation.

## 0.76.0 release notes

A table's SQLite image is built and served as bounded primary-key range
images (SYNCULAR-IMAGE-SEGMENT-SIZE-001, SPEC §4.7, §5.3, §5.6). The server
published one image per table however large: a 424 MB catalogue image made a
browser client hold the body and its copy in the wasm heap, and a body that
broke off was downloaded again in full.

- The server cuts each image at `limits.maxImageSegmentBytes` (default
  32 MiB, measured on the SQLite file) and serves the ranges in primary-key
  order as successive bootstrap pages; each counts as one page against
  `maxSnapshotPages`. A single row larger than the bound gets an image of its
  own. Ranges are built once and reused per range start.
- Both clients clear the table on the first range only, commit each range in
  its own chunks and start a later range at the chunk size the previous one
  reached. They hold at most two image bodies at once, and a range applied
  before a failed round is not downloaded or applied again on the retry.
- Measured on 351 MB of catalogue images (67,302 + 87,267 rows) in Chromium
  with OPFS on a persistent profile: one image per table peaked at
  1,310 to 1,351 MiB renderer memory and imported in 1.5 s; 32 MiB ranges
  peak at 434 to 490 MiB and import in 1.6 to 1.7 s.
- `client.storage_io` already carries SQLite's extended result code in
  `details.sqliteCode` on both cores.

**Upgrade notes.** Breaking for hosts that build or store images themselves:
a `SqliteImageBuilder` takes `maxBytes` and returns `{ bytes, rowCount }`;
`publishSqliteImage` returns `segmentIds` instead of `segmentId`; a custom
segment store keys on the new required `SegmentFindKey.rowCursor` (the range
start, `null` for the first range). Republish images after upgrading, with
the publisher's `maxImageSegmentBytes` equal to the serving host's. A stored
image over the bound with more than one row is no longer served; the server
rebuilds it in ranges, or serves rows until it is republished. Clients need no
change.

## 0.75.0 release notes

`authenticate` can return an authentication `context` (SYNCULAR-SERVER-SCOPE-CONTEXT-001,
SPEC §1.1, §5.4, §7.3, §8.1). `resolveScopes` received only `partition`,
`actorId` and `clientId`, so a person's kiosk session, signed in for one
facility, and their own device session resolved the same scopes. The host now
returns `context`, an opaque string of at most 256 UTF-8 bytes, beside
`actorId` and `partition`, and the server passes it unchanged to
`resolveScopes` on HTTP and socket rounds, remote operations, segment and
blob downloads, realtime registrations (`hub.connect` takes it) and admin
reads. A signed segment URL carries it as the `ctx` claim; a verifier that
serves an authenticated download passes its context to `verifySegmentToken`
and refuses a token minted under another one, while a headerless signed
download verifies the claims as minted. An auth lease records its context and
authorizes no request under another; that request fails with
`sync.auth_lease_required`. A context over 256 bytes is reported to
`onError` as `sync.auth_context_too_large`. Without a context every path
behaves as before.

A window claim made during security preflight now waits for activation
(SYNCULAR-WINDOW-PREFLIGHT-001). `retainWindow`, `setWindowClaim`,
`useRetainedWindow` and `useWindow` called `setWindow` at once; the client
refused it with `client.security_preflight_required`, the claim rejected, and
`useRetainedWindow` kept the error after a later round applied the claim. The
reactive store keeps the claim's `ready` promise pending and applies the edit
on the status change that ends the preflight.

**Upgrade notes.** Return `context` from `authenticate` where a session's
reach differs from its actor's, and read it in `resolveScopes`. A host that
opens its own realtime door passes the context to `hub.connect`. A host that
verifies signed segment URLs on an authenticated route passes that route's
context to `verifySegmentToken`. The SQLite lease store adds a `context`
column on open. A hold or retry that an app built around a refused window
claim in preflight can go.

## 0.74.0 release notes

Generated read types now carry the sealed state of encrypted columns
(SYNCULAR-TYPEGEN-SEALED-COLUMNS-001, SPEC §5.11, SYQL §14). Under
`missingKey: 'seal'` a sealed row holds NULL in every encrypted column, while
typegen typed a non-null encrypted column as present, so a reader got `null`
where its type promised a value.

- Every encrypted column reads nullable in generated table row types, query
  result types, `resultColumns` and `mapRow` output, in TypeScript, Rust,
  Kotlin, Swift and Dart. Insert and update types keep the declared
  nullability: a write still provides the value.
- A `.sql` or SYQL query can select `_sync_sealed_key` from a table with an
  encrypted column, aliased to a name without the `_sync_` prefix
  (`p._sync_sealed_key AS sealed_key`); it types as a nullable string and
  can filter (`where p._sync_sealed_key is null`). On a table without an
  encrypted column the reference fails with `typegen.sealed_key_unencrypted`.
- A result column whose name starts with `_sync_` fails with
  `typegen.reserved_result_column`; clients strip such keys from query rows,
  so the column read as missing before.

**Upgrade notes.** Regenerate. Code that reads an encrypted column from a
generated row now sees `T | null` (`Option<T>`, `T?`) and handles the
sealed case, typically by selecting `_sync_sealed_key` and rendering the row
as locked. A query that aliased a column to a `_sync_` name renames it.

## 0.73.0 release notes

A keyring can seal rows under a key it does not hold instead of failing the
round (SYNCULAR-ENCRYPTION-SEALED-APPLY-001, SPEC §5.11). A table that selects
its key per row can carry imported or rotated rows under keys a device never
receives. One such row failed every round of that device with
`client.encryption_key_missing`, and no table or unit of the round applied.

`missingKey: 'seal'` on the keyring (worker, Tauri and React Native
keyrings, and a direct client's `encryption` config) lands such a row sealed:
every encrypted column is NULL, the non-encrypted columns hold their values,
the reserved column `_sync_sealed_key` holds the missing key id, and the round
continues. `SELECT *` strips the reserved columns; read the marker with an
alias (`SELECT _sync_sealed_key AS sealed_key`). `mutate`, `patch` and delete
of a sealed row fail at once with `client.encryption_key_missing` and
`{ table, keyId }`. The client keeps the row's envelopes locally and decrypts
them when `activateSecurity()` installs a keyring that holds the key, or at the
start of the next round with the key available. `client.decrypt_failed`
still fails the round. The default, `'fail'`, keeps the 0.72 behaviour.

**Upgrade notes.** Tables with encrypted columns gain two reserved columns and
nullable encrypted columns in the local mirror. Both cores rebuild such a
table once when they open a replica created by an earlier version, keeping its
rows. Opt in with `missingKey: 'seal'` and render a NULL encrypted column of
a row whose `_sync_sealed_key` is set as locked, never as empty.

## 0.72.2 release notes

An image import transaction now holds at least 1,024 rows and is sized to
250 ms (SYNCULAR-WORKER-READ-BEHIND-APPLY-001, SPEC §5.3). 0.72.1 sized each
transaction after the first to the rows the one before applied in 100 ms. A
commit costs tens of milliseconds whatever its row count, so that rule shrank
transactions to a few hundred rows, and with OPFS in memory to 22 to 98 rows.
Measured through a web app's own worker in headless Chromium, on a catalogue of
114,007 codes (a 424 MB image with two secondary indexes and an FTS5
projection) and 87,442 relations:

| Rule | OPFS on disk | OPFS in memory |
|---|---|---|
| 0.72.0, doubling | 4.3 s + 1.8 s, transactions up to 1.79 s | 19 s for the codes, up to 9.0 s |
| 0.72.1, 100 ms | 6.0 s + 4.2 s, up to 185 ms | more than 140 s for the codes |
| 0.72.2, 250 ms, 1,024-row floor | 3.0 s + 1.2 s, up to 446 ms | 64 s for the codes, up to 881 ms |

OPFS sits in memory in a private window and in an ephemeral browser profile,
such as a Playwright `browser.newContext()`; there each write slows as the file
grows. Measure import throughput with a persistent profile
(`chromium.launchPersistentContext`).

A live query whose first read answers with no rows while coverage is pending
now publishes that answer with its revision and `phase: 'loading'`. The store
kept the unread snapshot instead, with `revision` undefined, so a host could
not tell an answered empty read from one still waiting.

**Upgrade notes.** None. A live query renders once more when its first read is
empty and incomplete.

## 0.72.1 release notes

A local read during a SQLite image import now waits for about one 100 ms
transaction (SYNCULAR-WORKER-READ-BEHIND-APPLY-001). Both cores imported an
image in transactions that doubled from 1,024 to 65,536 rows. A catalogue whose
codes table carries an FTS5 projection imports 1,024 rows in about 550 ms in
headless Chromium, because the projection's triggers tokenize every row, so
its later transactions held the browser worker for 1.1, 2.3 and 4.5 s and a
`querySnapshot` sent during the import waited up to 7.4 s. Each transaction
after the first now holds at most twice the rows of the one before, at most
65,536, and at most the rows the one before applied per 100 ms from its start
to its `COMMIT` (SPEC §5.3). That catalogue's second transaction holds 186
rows. Cheaper rows double until a transaction reaches 100 ms.

During `download`, `bytesReceived / bytesTotal` of the progress snapshot is
the payload's share; `rowsProcessed` stays 0 until `import`.

**Upgrade notes.** None. An image of cheap rows commits a few more
transactions than before; a status that reads only `rowsProcessed` shows no
share while a segment downloads and can read the byte counters there.

## 0.72.0 release notes

A live query refused during security preflight no longer stays `error` after
activation (SYNCULAR-QUERY-PREFLIGHT-REREAD-001). The reactive store published
`phase: 'error'` with `client.security_preflight_required` for a read or
window claim that met the closed gate, and only a committed change of one of
its tables or `refresh()` read again, so an entry over quiet tables stayed in
error after `activateSecurity()`. The entry now keeps its last snapshot
(rows, phase, revision) without an error and reads and claims again when the
status reports `active` (SPEC §5.11). A `ready` query stays `ready` through the
gate; a query first subscribed in preflight stays `loading`.

`SyncStatusSnapshot` gains `securityLifecycle` (`preflight` or `active`) in
both cores, and entering preflight and activation each emit one change batch
that carries the status. The browser worker forwards it to the reactive store,
and the native bridge passes the Rust core's batch through.

**Upgrade notes.** Code that builds a `SyncStatusSnapshot` itself (test
doubles, custom hosts) adds `securityLifecycle`. A refresh-on-activation
workaround can go. Availability and `renderBoundary` are unchanged: preflight
is not a `blocked` reason.

## 0.71.1 release notes

A member who loses access while a bootstrap runs now ends with the unit
`revoked` instead of a failed drive (SYNCULAR-UNIT-REVOKED-STATUS-001). The
server builds a response with a segment reference, the access changes, and the
segment endpoint refuses the download with `sync.forbidden` because it
re-authorizes every download (SPEC §5.5). Both cores failed the drive with that
code and scheduled no further round, so the app showed a failed sync until
something else drove one. They now apply nothing of that unit's section, leave
its `SUB_END` unpersisted, and run the next round in the same
`syncUntilIdle` drive; the server revokes the unit there and the client purges
it as for any revocation (§3.3). A server that keeps refusing ends the drive on
its round budget. A conformance scenario runs the case on both cores.

A unit with status `failed` and `sync.scope_revoked` comes only from the
fail-closed rule of §3.3 and §5.6: the generated schema has no local scope
column for one of the unit's scope variables. Access changes never produce it.

**Upgrade notes.** None. A drive that failed with `sync.forbidden` from a
segment download now resolves and reports the unit in `revoked`.

## 0.71.0 release notes

A refused `disconnectRealtime()` no longer ends realtime for the page
(SYNCULAR-SUPERVISOR-LATCH-001). The realtime supervisor latched phase
`unsupported` with `realtime.disconnect_failed` on such a refusal and then
made no further connect attempt; only a host `online` or foreground report
still drove a round. A page that stayed visible and online sat on stale data,
or behind its splash during a first load, until it was reloaded. The supervisor
now counts the socket as released and counts one retry on the ordinary
schedule: the next connect and its catch-up round follow after the retry delay.
A socket the client kept open reports `connected` in the client diagnostics
and is adopted after the catch-up round (SPEC §8.4).

The snapshot of a supervisor whose disconnect was refused carries
`disconnectCauseCode`, the rejection's Syncular code or `unknown`, until the
next phase `connected` (SYNCULAR-SUPERVISOR-LATCH-CAUSE-001).

Two refusals came from normal operation and are gone. The native command layer
(Rust, used by Tauri, React Native, Swift, Kotlin and Flutter) and the
TypeScript native bridge refused `disconnectRealtime` during security
preflight with `client.security_preflight_required`, so a supervisor that
released its socket when the session locked latched. Entering preflight closes
the socket, and `disconnectRealtime` is now permitted then (SPEC §5.11). The
native command layer refused it with `client.failed` while no client existed
(after `shutdown`, before a replacing `create`); it now succeeds. The native
bridge and the browser handle resolve it after `close()`. A conformance
scenario runs the preflight case on both cores.

**Upgrade notes.** `realtime.disconnect_failed` is removed from
`RealtimeSupervisorFailureCode`, and `RealtimeSupervisorError` no longer has
`disconnectCauseCode`; `stop()` and the installed `close()` no longer
reject for a refused disconnect. Drop any branch that matched the code. A host
that wrapped `disconnectRealtime` to record the refusal's code reads
`realtimeSupervisorSnapshot(client).disconnectCauseCode` instead. Phase
`unsupported` with a `failureCode` now means only
`realtime.diagnostics_unavailable` or `realtime.cleanup_failed`.

## 0.70.3 release notes

`purgeLocalData` now also rewrites the outcome journal entries recorded before
the purge (SYNCULAR-PURGE-FREED-PAGES-001, the gap 0.70.2 left open). An entry
with an operation on a target table whose row the purge removes or whose
values match a target, or with a conflict whose server row matches, keeps its
commit id, status, resolution, and per result the operation index, code,
message and retryability; a conflict keeps its table, row id and
`serverVersion` with an empty `serverRow` and no `conflictColumns`. The entry
loses its `operations`, every nested `operation` and rejection `details`
(SPEC §5.11, "Purge erasure"). Both cores apply the rule in the purge
transaction, before the file rewrite. The marker tests now also seed an
earlier rejected outcome of a purged row and find no marker byte in any file.

**Upgrade notes.** An app that showed the values of an earlier rejection or
conflict of a purged row now reads only its ids and codes.

## 0.70.2 release notes

`purgeLocalData` leaves no purged value readable in the replica file
(SYNCULAR-PURGE-FREED-PAGES-001). SQLite kept a deleted value in freed pages
of the database file and in WAL frames written before the purge; a raw scan of
an OPFS sahpool file found the name of a purged row after the purge reported
zero remaining rows. Both cores now rewrite the replica file after the purge
commits (`VACUUM` with `secure_delete` on) and truncate the WAL, and run the
rewrite again when a retry finds the plan applied (SPEC §5.11, "Purge
erasure"). Tests write 200 marker rows and a pending edit, purge, close, and
find no marker byte in any file of the replica: the OPFS worker pool in
Chromium, a Bun file replica, and a native file replica.

A commit the purge drops is now journaled with its `clientCommitId` and one
`client.local_data_purged` result per operation, without the `operations`
envelope or the nested `operation` (SPEC §7.2.1). Outcomes journaled before
the purge keep their operations and conflict rows.

**Upgrade notes.** The purge now costs a `VACUUM`: its time grows with the
size of the remaining replica. An app that read the operations of a purged
commit from its outcome or rejection reads only the commit id and codes.

## 0.70.1 release notes

The Postgres live read of 0.70.0 compared `sync_changes.scopes` as a JSON
object, so it skipped changes that historical Bun SQL bindings stored with
their scopes as a JSON string, and a replica behind such a change never
received it. The read now decodes both forms, as the change decoder already
did. SQLite and D1 storages are unaffected. Upgrade from 0.70.0 directly;
nothing else changes.

## 0.70.0 release notes

A commit too large for one pull no longer stalls every replica behind it
(SYNCULAR-LIVE-WINDOW-MEMORY-001). The live section read joined every change
of up to 64 candidate commits, all tables and all payloads, before it filtered
them by unit, and a section never split a commit. A 154 MB import therefore
loaded the whole commit on every pull of a replica whose cursor lay behind it,
and a 128 MB Durable Object reset on each attempt. The storage now sizes
candidate commits in SQL without reading a payload and loads only the changes
of covered tables that carry a unit's first scope value; a unit that matches
one row of the commit reads that row. The new server limit
`limits.maxLiveSectionBytes` (default 16 MiB) cuts a section before the
commit that would pass it. A commit whose changes for the request pass the
budget on their own resets the units it reaches with the existing
`sync.cursor_expired` reset; they bootstrap from the stored rows or a SQLite
image at a pin above the commit (SPEC §4.6, "Live byte budget"). Local
authorities apply no budget. SSP2, the wire version and both clients are
unchanged.

`RealtimeHub.refreshScopes` now sends a `catchup-required` wake-up to each
session whose registrations it removed or narrowed
(SYNCULAR-REALTIME-SCOPE-REVOCATION-WAKE-001). The refresh stopped the
session's deltas but sent nothing, so an idle client never ran the round whose
revocation purge drops the revoked rows (SPEC §8.7).

**Upgrade notes.** A custom `ServerStorage` implements the new
`LiveWindowQuery.limitBytes` and returns `LiveWindow.oversized`; the
reference storages build on `readLiveWindowPages`, which now takes a
candidate read and a change read. A host on a small heap sets
`limits.maxLiveSectionBytes` well below it. Units that share their first
scope value share one index range, so a commit past the budget resets all of
them together.

## 0.69.0 release notes

An edit authored before the client's previous edit of the same row is
acknowledged no longer conflicts with that edit. Both edits read the same
local version, so a quick undo of a confirmed row reached the server with a
`baseVersion` the first edit had already passed, and the server answered
`sync.version_conflict` against the client's own write. Both clients now hold
such a chained upsert out of the request that carries the edit it chains on,
and move its `baseVersion` to the version that edit wrote when its change
arrives (SPEC §7.1, "Chained base"). A write by another client after the first
edit still conflicts. An upsert that also writes a column the first edit left
absent keeps its base. SSP2 and the wire version are unchanged.

`mutate` takes an optional caller-supplied `clientCommitId` in both clients
and on every binding surface: `mutate(mutations, { clientCommitId })` in the
browser client, the worker handle, the Tauri and React Native bridges and
`useMutation`, a `clientCommitId` argument in Kotlin, Swift and Flutter, and
the `clientCommitId` parameter of the native `mutate` command. An app that
loses the reply of a `mutate` call reads its commit by that ID through
`pendingCommits` and `commitOutcome`. A call with an ID the replica still
holds throws `client.commit_id_reused` and writes nothing (SPEC §7.1). The ID
already travelled in `PUSH_COMMIT`, so the wire is unchanged. The browser
client now reports `sync.outbox_incompatible` with the static message the
native client uses. A patch that changes the primary key, writes a differing
scope column or nulls a non-nullable column fails with a static message and
carries the table and column in `details` in both clients; the Rust client
previously put them in `details.legacyCause`.

## 0.68.0 release notes

0.68.0 refuses a browser Worker handle on a page without Web Locks and a
second native client in one page, finishes interrupted window evictions
offline, reports a retention release, and ends progress payloads at unit
section boundaries. SSP2 and the wire version are unchanged.

**Web Locks.** `createSyncClientHandle` granted every tab the leader lease when
the page had no `navigator.locks` and the host injected no `leaderLock`, so
two tabs could both run a core against the same replica
(SYNCULAR-WORKER-WEB-LOCK-FALLBACK-001). The handle now rejects with
non-retryable `client.web_locks_unavailable` before it spawns the worker.

**Window eviction.** A release that a crash interrupted between eviction
chunks finished only at the next sync round, so an offline or
transport-closed replica kept the released rows readable after a restart
(SYNCULAR-WINDOW-UNSUBSCRIBE-001). The TypeScript and Rust cores now finish
the pending eviction when an active replica opens, and in `activateSecurity`
for a replica in security preflight. Rows the outbox pins stay until their
write drains. `WindowRetention.release()` returns a promise that settles
after the core applies the release and its eviction and rejects with the
window edit's error (SYNCULAR-RETAINED-RELEASE-FAILURE-001).

**Progress sections.** `SUB_START` and `SUB_END` left progress untouched,
so a snapshot after a section ended still named the previous unit's segment
and totals (SYNCULAR-PROGRESS-SEGMENT-LIFECYCLE-001). Both cores now set
`unitId` and clear `table`, `segmentId`, the totals and the import timings
at a section's start. At its end they clear `unitId`, `table` and
`segmentId` and keep the last payload's counters, which `complete` and
`failed` report. `bytesReceived` and `rowsProcessed` stay required numbers
and restart at 0 at a section's start, the work done for the new section so
far; totals stay absent until a payload reports them.

**One native client per page.** A second `createTauriSyncClient` or
`createNativeSyncClient` in the same page replaced the first client's native
core, with its pending writes and security state
(SYNCULAR-NATIVE-MULTI-INSTANCE-001). The bridges now reject it with
`client.native_client_exists` before the native `create` runs, until the
first client's `close()` settles. A page reload starts without a client and
takes the core over as before. Two live native replicas remain unsupported.

**Upgrade notes.** Upgrade all 12 npm packages and 7 crates together. Pages
served from an insecure origin (plain `http:` other than `localhost`) and test
runtimes such as Bun and Node have no Web Locks. Serve the app from a secure
origin, or, where the host guarantees one owner per replica, pass
`leaderLock: singleOwnerLock()` or another `LeaderLock`. Current browsers expose
Web Locks on a secure origin. Code that calls `retention.release()` and then
`store.dispose()` without awaiting the release receives a
`client.reactive_store_disposed` rejection; await or handle it. Tauri and
React Native code that creates a new client before the previous one closed
awaits `close()` first.

## 0.67.3 release notes

0.67.3 reports a requested drive to every tab. SSP2 and the wire version are
unchanged.

`handle.onSynced` (0.67.2) heard only automatic drives. A drive a tab
requested through `handle.syncUntilIdle()` resolved in that tab alone, so after
a refused endpoint recovered through a follower's drive, the leader tab stayed
unconfirmed: the leader schedules no automatic drive after a network refusal
until connectivity resumes. The worker now posts the end of every drive to
idle, automatic or requested, as a `synced` event. Every handle's
`onSynced` and the leader tab's configuration `onSynced` receive it; the
requesting tab also receives the outcome from its call.

## 0.67.2 release notes

0.67.2 makes the end of each automatic drive observable in every browser tab.
SSP2, the wire version and the multi-tab protocol are unchanged.

The worker posts a `synced` event with the summary or error of each automatic
`syncUntilIdle` drive, and the leader tab relays it to its followers. Only the
leader tab's configuration `onSynced` received it, so a follower could not
tell a recovered replica from one whose drive was still failing.
`SyncClientHandle.onSynced(listener)` delivers it in the leader and every
follower tab and returns an unsubscribe function. A follower receives the
drives of the leader it is bound to and drops a relayed event stamped with a
previous leader's epoch; a drive that ended before the tab bound is not
replayed. A listener stays registered when its tab promotes. The Tauri and
React Native hosts do not expose `onSynced`.

## 0.67.1 release notes

0.67.1 records how a window change applies when it fails part-way, runs the
server-limits conformance scenarios against the Rust local authority, and
makes that authority build and prune its scope-column indexes at every open.
SSP2 and the wire version are unchanged.

Both clients apply a `setWindow` call value by value: the entering values in
the order the caller lists them, then the leaving values, each in its own
transaction. SPEC §4.8 now states the consequence: a failure at one value
returns the error and keeps the values applied before it, and the same call
repeated converges on the requested set with one registration per unit. A
test in each core fails a widen at the third of four values and repeats the
call.

The Rust local authority takes the §6.11 cascade cap through
`set_max_cascade_operations_per_commit` (default 1,000). The conformance shim
forwards `maxSubscriptionsPerRequest` and `maxCascadeOperationsPerCommit` to
the authority and refuses any other server limit with
`harness.unsupported_limit`. The rust-authority driver declares
`server-limits`, so `units/progress-and-list-validation`,
`references/cascade-limit-rejects` and
`window/shrink-beside-many-one-row-units` run with both client cores against
it.

A schema bump that changed a table's scope patterns kept the `sync_sx_` index
of a column no pattern maps any more, and an authority created before 0.67.0
never built its scope indexes without a bump, so its bootstraps read every
row. The authority now ensures the scope indexes of every table at each open:
it drops the index of an unmapped column, and an existing local-authority
database builds its scope indexes once at the first open.

## 0.67.0 release notes

0.67.0 makes thousands of one-row units sync in linear time in both cores
(SYNCULAR-EXACT-ROW-RETENTION-001) and pins a multi-variable unit's stored
image on all of its values (SYNCULAR-UNIT-PIN-FIRST-VARIABLE-001). SSP2 and
the wire version are unchanged.

A window over a variable mapped to a table's primary key keeps an explicit
set of rows, one unit per row, such as the catalogue codes a device's own
data references. Both clients excluded other units' rows from a bootstrap
clear, a purge or an eviction with one SQL term per owning unit and read
every unit for each section and segment. A first sync grew with the square
of the unit count, and past about 1,000 units SQLite refused the statement
(`Expression tree is too large`). The TypeScript client threw; the Rust
client marked every further unit `failed` with `sync.scope_revoked` while
`sync_until_idle` returned `Ok`. Owners now bind one JSON parameter per
variable set, owners holding another value of a cleared variable drop out, a
pair with no matching local row reads no units, and SQLite failures in a Rust
clear are storage errors. The Rust local authority bootstraps through an index
per scope column instead of reading every row, and takes the unit cap through
`set_max_subscriptions_per_request`. At 10,000 units a first sync takes
1.5 s in TypeScript and 0.7 s in Rust (154 s in Rust before, with 9,003 units
failed). SPEC §4.8 records the decision against a set-valued unit; the
pitfalls page has the measured cost per unit. Raise
`maxSubscriptionsPerRequest` past 500 only after both cores run 0.67.0.

The §4.7 scope pin followed only a unit's first scope variable in key order,
so a write under that value in any other scope moved the pin and made the
stored image unreachable. It is now the newest commit whose changes to the
table carry every value of the unit. Each half of a scope move carries the
row's whole scope map, so a move out of the unit through any variable still
moves the pin. The SQLite, D1 and Postgres storages leapfrog between the keys'
index ranges: one seek per key and per jump, 9 µs on SQLite with 100,000
newer commits under the first value.

## 0.66.1 release notes

0.66.1 lets a bounded SYQL query join a table by its primary key
(SYNCULAR-SYQL-BOUNDED-LEFT-JOIN-001) and fixes the `minimal` template of
`create-syncular-app`. SSP2, the wire version and the Rust core are unchanged.

A query such as `left join codes p on p.id = c.parent_id` failed with
`SYQL6006_INVALID_SORT` when it was bounded, because `typegen` proved no result
identity for any `LEFT JOIN` or for a table read twice. SYQL §14.2 now binds a
relation when an `ON` equality equates its primary key with a parameter, a
literal, a column of a relation earlier in the `FROM` clause, or a column of a
CTE reference. Each row before it matches at most one row of a bound relation,
so a `LEFT JOIN` of it keeps the rows, identity and total order of the
relations before it, and an inner join of it removes rows without duplicating
one. A bound relation contributes its key to the result identity only when the
scope projects it, so the query neither projects nor orders the joined key.

The proof refuses these cases, and a bounded query that contains one still
fails with `SYQL6006_INVALID_SORT`:

- a `LEFT JOIN` on a non-key column;
- an `ON` clause that binds the key and contains `OR`, `NOT`, `CASE`,
  `BETWEEN`, `COLLATE` or a subquery;
- a `RIGHT` or `FULL` join, `DISTINCT`, `GROUP BY`, an aggregate, a compound
  operator, `WITH RECURSIVE` or a CTE column list;
- one column of a two-column CTE identity as the join key, because a CTE
  reference is never bound.

A statement without CTEs now goes through the same per-scope proof. The rule
that a scope reads each table at most once is gone: the compiler matches each
instance by its alias, so a self-join that projects each instance's key under
its own alias gets that pair as its row key. Some existing queries therefore
gain row keys in generated code. In the `basic` typegen fixture,
`taskPriorityPeers` now has the row key `(taskId, peerId)` in the TypeScript,
Rust, Swift, Kotlin and Dart output. A query without a row key uses unkeyed
reconciliation.

SYQL §14.2 has the full rule and a worked `searchCodes` example. See
[Result identity](https://syncular.dev/syql/#result-identity).

The `minimal` template of `create-syncular-app` set `lib` to `["ES2023"]`.
Under the `bun` condition the published packages resolve to their `.ts`
sources, so the user's `tsc` checks them with the template's compiler options,
and without the DOM lib it failed on `LockManager` and `BodyInit`. A fresh
minimal app's `bun run typecheck` reported 8 errors in the 0.66.0 packages. The
template now uses `["ES2023", "DOM", "DOM.Iterable"]`, like the other
templates, and reports 0. The scaffold typecheck test now counts diagnostics in
the linked package sources too.

**Upgrade notes.** Upgrade all 12 npm packages and 7 crates together. No API is
removed. Run `syncular generate` to pick up the new row keys: a query that
gains a row key changes its generated code. An existing minimal app adds `"DOM"` and
`"DOM.Iterable"` to `lib` in its `tsconfig.json` to clear the errors.

## 0.66.0 release notes

0.66.0 imports SQLite images in growing transactions in both cores
(SYNCULAR-IMAGE-IMPORT-COST-001). SSP2 and the wire version are unchanged.

Each image chunk used to commit 1,024 rows, and every commit rewrote the pages
of the table's secondary indexes. An OPFS replica that imported 67,302 + 87,267
catalogue rows (351 MB of images, two secondary indexes per table) wrote 1.16 GB
through the VFS in 152 transactions. The client now commits the first chunk at
1,024 rows and doubles the chunk after each commit, up to 65,536 rows. While
local writes to the table await replay, every chunk stays at 1,024 rows. Row
statements inside a chunk still copy at most 1,024 rows, progress still updates
after each statement, and each chunk commits before the client yields. A WAL
replica runs `PRAGMA wal_checkpoint(TRUNCATE)` after the last chunk, so the
`-wal` file no longer keeps the largest chunk's pages. Journaling,
`synchronous=FULL` and the sync protocol are unchanged.

The `bench:image-import` lane measured this import through the reference
TypeScript client on an Apple M5 Pro:

- OPFS SAH-pool replica in Chromium: 4,287 ms before, 1,645 ms after; 152
  transactions before, 14 after; 1.16 GB written before, 317 MB after.
- Bun file replica (WAL, `synchronous=FULL`): 6,003 ms before, 3,609 ms after;
  the WAL ends at 24 KB instead of 2.25 MB.

An image payload's `import` progress now carries `importWriteMs` and
`importCommitMs` once its first chunk has committed: the milliseconds the
payload's chunks spent before `COMMIT` and in committing and publishing. Both
cores report them, and rows payloads omit them. The conformance catalog now
expects 2 revisions for 2,049 image rows (1,024 + 1,025).

Four web-client error messages are now static, and their dynamic values live in
`details`. A rows segment whose columns differ from the generated schema
(`sync.schema_mismatch`, SPEC §5.2) carries `table` and `column`, the index of
the first mismatching column or `"count"` when the column counts differ. A
SQLite image whose columns differ (`sync.schema_mismatch`, SPEC §5.3) carries
`table`, and the Rust core produces the same message and details for both. The
OPFS storage-busy error carries `directory` and `cause`. The invalid-image
error no longer names which `_syncular_segment` field disagreed with the
descriptor. A host that parsed the table, column list or directory out of the
message text reads `details` instead.

SPEC §5.3 records the chunk sequence and the measurements behind it, §7.7 the
new progress fields, and §7.8 the rollback of the current chunk on failure. See
[SQLite image import](https://syncular.dev/concepts-bootstrap/#the-segment).
`bench/README.md` describes the lane.

**Upgrade notes.** Upgrade all 12 npm packages and 7 crates together. No API is
removed. A host that reads `SyncProgress` sees two new optional fields on image
payloads. A host that counted one revision per 1,024 image rows now sees fewer,
larger revisions.

## 0.65.2 release notes

0.65.2 rewrites `RealtimeSupervisor` as one state machine and fixes six
lifecycle faults reported against the 0.65.1 supervisor
(SYNCULAR-REALTIME-LIFECYCLE-001). SSP2 and the wire version are unchanged, and
the Rust core is unchanged. The browser, Tauri and React Native hosts install
the same supervisor and get the same behavior.

The supervisor now runs one attempt at a time, and a suspension (offline,
background without `sharedTransport`, protected) voids the attempt in flight.
The fixes:
- Initialization survives host signals that arrive during the first
  `diagnosticsSnapshot()` read. Before, the supervisor could stay idle.
- A socket lost during the catch-up round schedules a retry. Before, the
  attempt ended without one.
- The successor attempt waits until the previous attempt and its
  `disconnectRealtime()` have settled, including an asynchronous disconnect. A
  socket the voided attempt opens late is disconnected first, so two sockets
  never overlap.
- The retry count and its pending delay survive offline, background and
  protected phases. Connectivity flaps resume on the same backoff instead of
  reconnecting at zero delay, and loss reports beside a pending retry do not
  count again. A completed catch-up resets both.
- `stop()` returns a promise that settles after the attempt, its disconnect and
  any driven round. Repeated and reentrant calls share it, and the installed
  `close()` waits for it before it closes the client.
- A non-retryable disconnect failure, an unreadable first diagnostics read, or
  a timer or subscription cancel that throws latches phase `unsupported` with
  `failureCode` `realtime.disconnect_failed`, `realtime.diagnostics_unavailable`
  or `realtime.cleanup_failed`. The supervisor makes no further connect
  attempt and releases any open socket. `stop()` and `close()` reject with a
  `RealtimeSupervisorError` of that code, which carries Syncular codes and
  never a transport message. Recovery means closing the client and creating a
  new one.

A failure with a stable code marked `retryable: true`, such as
`client.leader_handover` when another tab closes, latches nothing and counts
one retry on the ordinary schedule, so a routine leader handover does not end
realtime in a follower tab.

Driven HTTP rounds are single-flight: reports that arrive during a round add
one round after it. `online` reports and foreground returns drive no round
while a socket is connected. Installing a second supervisor on one client
throws `realtime.supervisor_already_installed`; the first install is kept.

SPEC §8.4 states the supervisor's attempt, retry and latch rules, and §10.3
lists the three new codes and `realtime.supervisor_already_installed`. See
[Install the supervisor](https://syncular.dev/platform-web-realtime/#install-the-supervisor)
and [Close and handle teardown failures](https://syncular.dev/platform-web-realtime/#close-and-handle-teardown-failures).

**Upgrade notes.** Upgrade all 12 npm packages and 7 crates together. A host
that called `stop()` and ignored the result must await it and handle a
rejection with `RealtimeSupervisorError`; an app that calls the installed
`close()` handles the same rejection there. An app that installs the
supervisor grows by 1,218 B minified (551 B gzip), measured on the
`installRealtimeSupervisor` entry against 0.65.1.

## 0.65.1 release notes

0.65.1 fixes a client behind a proxy that refuses WebSockets: it stopped
syncing after one refused `/sync` request and stayed idle until a reload.
SSP2 and the wire version are unchanged, and the Rust core is unchanged.

A fetch refused with `causeKind` `network` or `connect` schedules no retry,
and the realtime supervisor ran the next round only on an `online` report or
after a socket connected. Such a proxy leaves the browser online and the
socket never connects, so no round followed. The supervisor now runs
`syncUntilIdle()` once over HTTP on each `online` report, on each failed
connect attempt of its backoff schedule, and on each return to the foreground
while its phase is `retrying` or `unsupported`. A host that suspends the
supervisor (offline, background, protected preflight) gets no round. The
Tauri and React Native hosts install the same supervisor and get the same
behavior.

SPEC §1.8 names the three drives and states that only phase `connected` means
a socket carries the rounds; in every other phase the rounds go over HTTP. An
`attempt` of 1 or more tells a host that the last socket attempt failed, so a
status line can say that sync runs without realtime. See
[Install the supervisor](https://syncular.dev/platform-web-realtime/#install-the-supervisor).

**Upgrade notes.** Upgrade all 12 npm packages and 7 crates together. No API
change.

## 0.65.0 release notes

0.65.0 adds `@syncular/client/dev`, a development profiler that records what an
app's Syncular usage costs, and budget assertions that fail a test when a
number regresses. SSP2 and the wire version are unchanged.

**The profiler.** `createSyncProfiler()` wraps the database, the sync
transport, the realtime connector and the client (a `SyncClient`, a worker
handle or a native handle) an app already constructs. `profiler.report()`
returns:
- `queries`: per live query, `runs`, `identicalRuns` (a run whose rows equal
  the previous run's), `totalMs`, `maxMs`, the rows of the last run and the
  runs per triggering table, plus `mount` and `refresh`;
- `statements`: per SQL text, `runs`, `totalMs`, `maxMs` and `rows`;
- `rounds`: the last 256 rounds with `via`, `requestBytes`, `responseBytes`
  and `ms`, and `deltas` with the count and bytes of realtime deltas;
- `units`: active, peak and limit (`unitLimit`, 500 by default, the server's
  `maxSubscriptionsPerRequest`), and the bootstrap bytes, rows and time per
  unit;
- `writes`: `mutateCalls`, `operations` and the single-operation write bursts
  that could have been one commit (`burstWindowMs`, 16 ms by default).

`profiler.reset()` starts a fresh measurement. The profiler keeps SQL text in
memory, so `createSyncProfiler` throws `client.profiler_in_production` unless
the build carries a development or test signal (`import.meta.env.DEV`, or
`NODE_ENV` set to `development` or `test`) and no production one, the signals
the `__SYNCULAR__` registry reads. No production entry imports the module; the
bundle tests assert that the production client, worker and native graphs
exclude it.

**Budget assertions.** `assertBudgets(report, budgets)` checks
`maxActiveUnits`, `maxRoundBytes`, `maxRunsPerQuery`, `maxIdenticalRuns` and
`maxWriteBurst`. It throws `client.profile_budget_exceeded` with every
exceeded budget in `details.exceeded`, each with `budget`, `limit` and
`measured`.

**Testkit.** `createTestSync(...).client(id, { profiler })` and
`buildTestClient({ profiler })` in `@syncular/testkit` wrap that client's
database, loopback transport, realtime connector and `api` in the profiler.
Pass `now: () => sync.clock.now()` to the profiler for deterministic times.

**Worker handles.** A development worker entry wraps its database and
transport in a profiler created with a `BroadcastChannel`; the page creates a
profiler on the channel of the same name and wraps the handle. The page's
report merges the worker's `statements` and `rounds`, and `reset()` on the page
resets the worker's profiler.

**Tauri and React Native.** `profiler.client()` fills `queries`, `units` and
`writes` for these clients, with query times that include the IPC hop. The
Rust core executes statements and rounds natively, so `statements`, `rounds`
and `deltas` stay empty. Swift, Kotlin and Flutter have no profiler.

**Public signature change.** `SyncWorkerOverrides.createTransport` receives a
second argument, `http`, the reader of the host's current auth headers
(`http.headers()`), the one the default transport uses. A token set with
`setHeaders` reaches the requests of a profiled or custom transport. An
existing one-argument override compiles and runs unchanged.

**Shorter custom-mode message.** The error the worker raises for
`database.mode: 'custom'` without an `openDatabase` override now reads
`database mode 'custom' requires startSyncWorker({ openDatabase })`. Its code,
`client.worker_failed`, is unchanged; an app that matched the old text
matches the code.

**Upgrade notes.** Upgrade all 12 npm packages and 7 crates together. A custom
`createTransport` override may now read `http.headers()`. Import
`@syncular/client/dev` only in development builds; see
[Profiling your app](https://syncular.dev/tooling-profiler/).

## 0.64.0 release notes

0.64.0 supports a scope pattern change in a schema-version bump and gives a
row without its encryption key a stable error code.

**Re-key on a bump.** 0.63.0 refused every changed scope pattern. A
schema-version bump that changes a table's patterns now re-keys the table in
the upgrade transaction (SPEC.md §3.1): the storage recomputes every stored
row's scopes from its own column values (decoding the payload, so
`materialize: false` tables are covered), rebuilds the table's row scope
index, deletes the table's tombstones, raises every partition's horizon to its
last commit (§4.6), and records the new patterns. A client cursor into the old
history receives the ordinary `sync.cursor_expired` reset, and a unit of the
new variable bootstraps every row. SQLite, Postgres, D1 and the Rust local
authority behave alike, and conformance scenario B.28 runs in every pairing.
The re-key of 100,000 rows took 684 to 689 ms on a SQLite file and 2.45 to
2.67 s on PGlite under the migration lock; writes wait for it. A row whose
newly mapped scope column is NULL or empty refuses the bump with
`sync.storage.scope_value_missing` (`table`, `variable`, `rowId`), and the
bump rolls back. A pattern change at the same schema version is still refused
with `sync.storage.scope_patterns_changed`.

**Missing encryption key.** A row whose envelope names a key id the keyring
does not hold fails the round with `client.encryption_key_missing`, with
`table` and `keyId` in its details, in the TypeScript and the Rust client
(SPEC.md §5.11, §10.3). The code reaches the rejected `sync()` call, the
failed progress snapshot and `lastRound.errorCode`. A wrong key or a corrupt
envelope still fails with `client.decrypt_failed`. The worker and the tab
relay now forward the code, `retryable` and details of every error with a
stable code; before, a worker handle rejected decrypt, encrypt and decode
errors as `client.worker_failed`.

**Upgrade notes.** Upgrade all 12 npm packages and 7 crates together.
- An app that matched `client.decrypt_failed` for a missing key matches
  `client.encryption_key_missing`.
- A table encrypted with a key not every reader holds needs its own scope
  variable: a unit covers every table that declares its variables.
- To change a table's scope patterns, bump the schema version; an app data
  step that recommitted rows under the new scopes is no longer needed and
  stays harmless. A database last opened before 0.63.0 records no patterns,
  so open it once on 0.64.0 at its current version before a bump that changes
  patterns. A changed pattern cannot map to a column the same bump appends:
  append the column in one bump and change the pattern in the next.
- After a re-key bump, an unversioned upsert of a row deleted before the bump
  inserts it again above the delete floor instead of answering
  `sync.row_deleted`, as after pruning.

## 0.63.0 release notes

0.63.0 refuses a changed scope pattern instead of serving rows under the old
one. The server stores each row's scopes keyed by the scope variables of the
patterns the row was written under, in `sync_row_scopes`, `_sync_scopes`,
`sync_tombstones`, `sync_changes` and `sync_change_scopes`, and no schema
change re-keys them. A table whose pattern changed from `log:{log_scope}` to
`history:{history_scope}` kept every existing row under `log_scope`, and a
`history_scope` unit bootstrapped none of them, with no error. Server storage
now records each table's scope patterns beside the schema version marker and
refuses to open, at the same version and across a bump, when a table declares
other patterns: `sync.storage.scope_patterns_changed` with `table`, `stored`
and `configured` in its details (SPEC.md §3.1). SQLite, D1 and Postgres check
alike. SSP2 and the wire version are unchanged.

**Upgrade notes.** Upgrade all 12 npm packages and 7 crates together. The
first open of an existing database records the configured patterns in the
marker, so a pattern change made before 0.63.0 stays undetected: compare the
variables in `sync_row_scopes.var` per table with the declared patterns once.
A table whose scope patterns must change is a new table.

## 0.62.1 release notes

0.62.1 fixes a browser tab that won the leader lock while its own worker
started. The tab's follower link re-armed its follower deadlines while the
worker opened the database, so a start longer than `followerCallTimeoutMs`
(10 s by default) blocked the link with `leader-unreachable`:
`createSyncClientHandle` returned a blocked follower whose calls rejected with
`client.follower_timeout`, and with `securityPreflight: true` the handle failed
to start. A full navigation to another page of the same replica reaches this
path: the new page waits for the old page's lock, and the OPFS drain after the
navigation lengthens the start. The link now runs no follower deadline until
its own core starts or fails; after a failed or lost start it waits for another
leader under the deadlines again. Listeners registered on a follower handle
keep receiving progress, diagnostics and change events after promotion; new
multi-tab and Chromium tests pin both. SSP2, the storage layout, and the wire
version are unchanged.

**Upgrade notes.** Upgrade all 12 npm packages and 7 crates together. The
Rust crates are unchanged apart from the version.

## 0.62.0 release notes

0.62.0 lets a query that only the server runs leave the client plan check.
`syncular generate` plans every query against the client schema database
(SYQL.md §14.5), which says nothing about a registered query the server plans
with its own indexes or on Postgres. The acknowledgement `allow plan
'<reason>'` (`-- allow plan: <reason>` in `.sql`) acknowledges every finding
of its query. It is the query's only acknowledgement, and on a query without
findings it fails with `typegen.query_acknowledgement_unused`. SSP2, the
storage layout, and the wire version are unchanged.

**Upgrade notes.** Upgrade all 12 npm packages and 7 crates together. A
server-only query that carries one `allow` line per finding can replace them
with one `allow plan` line.

## 0.61.0 release notes

0.61.0 gives the native bridge the unit reads of the other clients.
`NativeBridgeClient` (`@syncular/client/native-bridge`, the base of
`@syncular/tauri`'s `TauriSyncClient` and the React Native `NativeSyncClient`)
gains `units()`, `unit(id)` and `unitCatchup(id)`, typed like `SyncClient`'s.
`units` and `unit` call the native commands of the same name, and
`unitCatchup` reads the unit through `snapshotRead`; `unit(id)` returns
`undefined` for an id the client does not hold. `@syncular/client`, its
`native-bridge` entry, `@syncular/tauri` and the React Native binding
re-export `unitId` and `UnitScopes`, so an app computes a unit id without a
direct `@syncular/core` dependency. SSP2, the storage layout, and the wire
version are unchanged.

**Corrections to 0.58.0 and 0.59.0.** 0.58.0 moved the Rust crates to
libsqlite3-sys 0.39, and Cargo resolves one package that links `sqlite3` per
lockfile: a workspace that also depends on diesel 2.3.14 with the `sqlite`
feature, even optionally, fails to resolve. Since 0.59.0 `mutate` and `patch`
in both clients throw `sync.invalid_request` for a value push admission
rejects (a `json` value that does not parse, a non-canonical `blob_ref`, a
non-finite `float`, a string with U+0000) and record nothing; earlier releases
queued the write and reported a `rejected` outcome. Both upgrade notes now say
so.

**Upgrade notes.** Upgrade all 12 npm packages and 7 crates together. A Tauri
or React Native app that sent the raw `unit` or `units` command through
`syncular_command` calls the bridge methods instead.

## 0.60.1 release notes

0.60.1 fixes the reconcile of server-only indexes on Postgres
([#125](https://github.com/syncular/syncular/issues/125)) and a JS client
memory regression, and a worker handle that could not start under security
preflight. At an unchanged
schema version, `PostgresServerStorage` created a newly declared
`serverIndexes` entry only on a table that already had another index: its
index introspection lists no row for a table whose only index is its primary
key, and `serverIndexDdl` skipped every table missing from that list. A
missing table now counts as having no indexes, so the next open of an existing
database creates the index. `SqliteServerStorage` and `D1ServerStorage` were
not affected.

The JS client reads a segment, blob or response body into one allocation of
the body's size again. Since 0.59.0 it assembled the chunks through a `Blob`
and its `arrayBuffer()`, which kept one more full copy of every body resident
until garbage collection: a 100k-row bootstrap held 151 to 153 MB during the
segment download, against 138 to 140 MB on 0.58.0.

Since 0.60.0, `createSyncClientHandle({ securityPreflight: true, onDiagnostics })`
pulled a diagnostics snapshot during start, which security preflight refuses,
so the handle failed to start with `client.security_preflight_required`. The
start now accepts that refusal, and the callback receives its first snapshot
when `activateSecurity()` completes. SSP2, the storage layout,
and the wire version are unchanged.

**Upgrade notes.** Upgrade all 12 npm packages and 7 crates together. A
Postgres deployment that declared a server index on such a table creates it
on the first open after the upgrade, under the migration lock, so writes wait
for the index build.

## 0.60.0 release notes

0.60.0 moves SSP2 to wire version 4 (`docs/rfcs/RFC-REPLICA-SUBSCRIPTIONS.md`,
`docs/rfcs/RFC-IDEMPOTENCY-RETENTION.md`). The server reads version 4 only and the
clients write version 4 only: a version 3 request receives
`sync.invalid_request`. Deploy the server and the clients together; the
[upgrade guide](https://syncular.dev/upgrade-wire-4/) lists every change per
SDK.

**Units.** A subscription is a unit: a scope map with one value per scope
variable, covering every table that declares those variables.
`subscribe(scopes)` returns the derived unit id; `subscribeMany`,
`unsubscribe(id)`, `units()`, `unit(id)` and `unitCatchup(id)` replace the
per-table subscription API in TypeScript, Rust, Swift, Kotlin, Flutter, React
Native and Tauri. A replica holds one cursor, and a pull sends the
registration list only when it changed. `maxSubscriptionsPerRequest` counts
units (default 500); `maxScopeValuesPerSubscription` is removed.
Manifest subscriptions are unit templates (`{ name, scopes: { v: "{p}" } }`).
`diagnosticsSnapshot()` returns version 2, with `units`, `activeUnits` and
`replicaCursor`.

**Row versions.** Every applied write advances a row's `server_version` by 1,
including a delete and a scope move, and an insert starts above the
partition's delete floor. Both clients apply a delivered change only when its
version exceeds the local row's.

**Idempotency.** Each push carries the replica's outbox id and a sequence per
commit. The server keeps one watermark per outbox and deletes stored results
below it. A commit below the watermark without a stored result receives
`sync.commit_expired`; `admin.findWrite` reports the watermark. A copied or
restored replica is refused with `sync.commit_expired`; reset it.

**Typegen.** `syncular generate` runs `EXPLAIN QUERY PLAN` on every emitted
statement and fails on `typegen.query_scan`, `typegen.query_automatic_index`,
`typegen.query_unbounded` and `typegen.query_many_tables` unless the query
acknowledges the finding. A computed result column takes its type from a
whole-expression `CAST` or `count()`, otherwise generation fails with
`typegen.computed_column_type`.

**Performance.** `client.query()` on Bun and Node runs a text that completed
once under `PRAGMA query_only` without the pragma, so prepared writes survive
a raw query. A presigned blob upload takes its checksum from the blob id. `BlobTransport.uploadToUrl` takes the blob id as its first
parameter: `(blobId, url, bytes, mediaType?, signal?)`.
Both regressions were measured in 0.59.0.

**Minimums.** The Node client adapter needs Node 22.16 (the server's
`node:sqlite` storage still runs on 22.13). The Kotlin binding needs JDK 22
and drops the preview flags.

**Correction to 0.59.0.** Since 0.59.0 the Rust client's `query()` drops an
unaliased `_sync_version` column from its results. Alias the column to read
the row version.

**Upgrade notes.** Upgrade all 12 npm packages and 7 crates together, deploy
the server first and release the clients in the same window. The server's
storage migrates in place. A replica written under version 3 keeps its
outbox, rows and row versions, drops its version 3 subscription records, and
bootstraps each registered unit once. Run `syncular generate` once per
manifest before upgrading and index or acknowledge every query plan finding.

## 0.59.0 release notes

0.59.0 ships the core review recorded in `docs/rfcs/RFC-CORE-REVIEW.md`: fixes to
the wire codec, the server request path, storage, realtime, both clients, the
C ABI and typegen, and several removals. SSP2 stays at wire version 3. The
multi-tab protocol moves to version 3 and the migration lock to format 3.

**Authorization.** A requested scope that passes through an allowed `'*'` is
narrowed by the actor's other non-wildcard lists (SPEC.md §3.2). A scope
column must be a `string` or an `integer`: typegen, the server, the Rust
authority and both clients refuse `float`, `boolean`, `json`, `bytes`,
`blob_ref` and `crdt`, because those types rendered differently per
implementation or never matched. Push answers stay inside the writer's
scopes, and tombstones record the deleted version and scopes, so a recreated
row starts above the version its tombstone ended at.

**Limits.** `ServerLimits` gains `maxRequestBytes` (16 MiB),
`maxSubscriptionsPerRequest` (500), `maxScopeValuesPerSubscription` (1,000)
and `maxWatchesPerSession` (100). An over-limit request is answered with
`sync.limit_exceeded`. Push admission rejects U+0000 in strings, row ids and
scope values, non-finite floats, invalid `json` values and non-canonical
`blob_ref` text on every backend and in both cores.

**Realtime.** `RealtimeHub.heartbeat()` sends the §8.5 heartbeat, and both
clients reconnect when heartbeats stop. A hub bounds unacknowledged deltas
(256 deltas, 4 MiB) and sends a catch-up wake past the bound. Presence
survives Durable Object hibernation: the Workers host keeps each socket's
documents in its attachment. `maxPresenceBytes` caps what one connection
holds across all its scope keys (default 8,192 bytes, previously 16 KiB per
document). A refused presence publish reaches the app through
`onPresence(scopeKey, error)` and the native `presence` event.

**Clients.** `client.query()` runs one statement that SQLite reports as
read-only and refuses `PRAGMA`. A rejected edit rolls back to the latest
server row. Overlapping subscriptions keep their shared rows through a window
shrink or a revocation. Sync resumes after an outage, a silent fetch or a
refused blob. A follower's `takeOver()` succeeds against an unresponsive
leader tab. Swift, Kotlin, Flutter and React Native apps apply realtime
traffic while idle: the C ABI emits a `realtime-wake` event.

**Typegen.** Native schema constants embed the schema IR, so native clients
create local indexes and enforce local `UNIQUE`. The emitted SQL is the SQL
SQLite prepared at generate time. A computed query column takes its type from
a whole-expression `CAST(... AS <type>)` or `count(...)`; any other
expression fails with `typegen.computed_column_type`.

**Tauri and React.** Tauri and React Native share one native bridge
(`@syncular/client/native-bridge`). The Tauri plugin sends sync events only
to the webview that created the client and refuses commands from any other
webview with `sync.client_owned_by_another_webview`. `useRawSql` requires
`dependencies` or `tables`, and a query with `enabled: false` reports phase
`disabled`.

**Storage.** SQLite and D1 share one SQL implementation. Scope scans seek the
index, D1 pushes batch their reads, and idempotency results survive pruning.
An interrupted local-authority abandon blocks attach until it completes.

**Upgrade notes.** Upgrade all 12 npm packages and 7 crates together.

- Run `syncular migrations upgrade-lock` once; generation refuses a format 2
  lock with `typegen.migration_lock_outdated`.
- Change a `float`, `boolean` or `json` scope column to `integer` or `string`
  before upgrading.
- Handle authoring refusals at the call: `mutate` and `patch` in both clients
  throw `sync.invalid_request` for a value push admission rejects (a `json`
  value that does not parse, a non-canonical `blob_ref`, a non-finite
  `float`, a string with U+0000) and record nothing, where earlier releases
  queued the write and reported a `rejected` outcome.
- Wrap each computed query column in `CAST(... AS INTEGER|REAL|TEXT|BLOB|BOOLEAN)`.
  `count(*)` columns change from a float to an integer type in Rust, Kotlin,
  Swift and Dart.
- Pass `dependencies` or `tables` to every `useRawSql` call, and handle the
  `disabled` phase where code switches on `phase`.
- Raise `limits.maxSubscriptionsPerRequest` on the server before upgrading an
  app whose clients hold more than 500 subscriptions; a client sends its full
  subscription list on every pull.
- Keep one connection's presence under 8,192 bytes across all scope keys, or
  raise `maxPresenceBytes` (at most 9,785 on Workers).
- Replace `PRAGMA` in `client.query()` with the table-valued form
  (`SELECT * FROM pragma_table_info('tasks')`).
- Reload every tab of a web app after deploying. A tab on the new multi-tab
  protocol takes leadership from an older leader, and an older tab then
  blocks with `client.leader_incompatible` until it reloads.
- Tauri code that injects its own `TauriApi` double replaces `listen` with
  `channel`. Open the client in one webview.
- Rebuild the native library for the Tauri, Swift, Kotlin, Flutter and React
  Native bindings, and regenerate with `syncular generate`.

## 0.58.0 release notes

0.58.0 moves the Rust crates to rusqlite 0.41.1 and libsqlite3-sys 0.39.1,
which bundle SQLite 3.54.1. The SQLite 3.53.2 bundled through rusqlite 0.40
is affected by CVE-2026-119375 (RUSTSEC-2026-0459): SQLite before 3.54.0 can
return uninitialized page-cache memory when it opens a database together with
a `-wal` file whose page size differs from the database's. Exposure needs a
crafted database and `-wal` pair on the device. The scheduled `cargo deny`
audit reported it on 9 November 2026 for both cargo workspaces. SSP2, the
storage layout, the wire version, and the npm packages are unchanged.

**Upgrade notes.** Upgrade all 12 npm packages and 7 crates together. A Rust
app that passes its own `rusqlite::Connection` to `SyncClient::with_connection`
moves to rusqlite 0.41, which needs Rust 1.89. rusqlite 0.41 takes `&mut self`
for `trace_v2`, `commit_hook`, `rollback_hook`, and `busy_handler`, and
`trace_v2` returns a `Result`. Cargo resolves one package that links
`sqlite3` per lockfile, so every other libsqlite3-sys consumer in the
workspace, optional dependencies included, moves to libsqlite3-sys 0.39
first; diesel 2.3.14 with the `sqlite` feature requires a version below 0.39.
The Tauri, Swift, Kotlin, Flutter, and React Native bindings pick up SQLite
3.54.1 when they rebuild their native library.

## 0.57.0 release notes

0.57.0 lets a server-authoritative command recreate a row it deleted. A
command `upsert` mutation was always unversioned, so within the tombstone
horizon the server refused it with `sync.row_deleted` (SPEC.md §6.2), and a
command that deleted a row with a stable, derived id could not write it back.
The upsert mutation takes a new `insert: true` flag that sends it as an
explicit insert (`baseVersion = 0`): the server recreates the row at
`server_version = 1` and clears the tombstone. An explicit insert of an
existing row answers `sync.version_conflict`. SSP2, the storage layout, and
the wire version are unchanged.

**Upgrade notes.** Upgrade all 12 npm packages and 7 crates together. Command
upserts without the flag behave as before. A command that kept a placeholder
row to avoid `sync.row_deleted` can delete the row and recreate it with
`insert: true` when `getRow` returns `undefined`.

## 0.56.1 release notes

0.56.1 fixes two Rust client defects. `syncular-client` with
`native-transport` failed to compile against ureq 3.5, which added fields to
`NextTimeout`; the native transport now edits ureq's timeout in place, keeps
its per-read and per-write caps, and requires ureq 3.5. A CI step checks the
Rust workspace against the newest semver-compatible dependencies.
`SyncClient::reset_replica` failed with `client.storage_io` when a sidecar did
not exist, which is the state after a clean close of a WAL replica, and left
the main file in place. A missing file now counts as deleted. SSP2, the
storage layout, and the wire version are unchanged.

**Upgrade notes.** Upgrade all 12 npm packages and 7 crates together. Cargo
moves ureq to 3.5 or later on upgrade; remove any `ureq = "=3.4.x"` pin added
to work around the build failure. Code that deletes replica files itself after
a failed `reset_replica` can call `reset_replica` alone.

## 0.56.0 release notes

0.56.0 replays a follower tab's realtime calls across a leader handover. A
`connectRealtime()` or `disconnectRealtime()` call that the departing leader
had not answered runs again on the next leader, the promoted follower
included, and settles with that core's result. Before, it rejected with
`client.leader_handover`, so a follower that stopped realtime while the
leader tab signed out had to reissue the call. Other follower calls in flight
still reject with `client.leader_handover`. `createTabCoordinator` takes a new
`replayOnHandover` option that lists the methods to replay; the worker handle
sets it to the two realtime methods. SSP2, the storage layout, the wire
version, and `MULTI_TAB_PROTOCOL_VERSION` are unchanged.

**Upgrade notes.** Upgrade all 12 npm packages and 7 crates together. Code
that retries `connectRealtime()` or `disconnectRealtime()` after
`client.leader_handover` can drop the retry.

## 0.55.1 release notes

0.55.1 makes client teardown join one outcome. `close()` on the Tauri,
React Native, and browser worker clients returns the same promise to every
caller: a concurrent or repeated call settles when the first shutdown settles
and rejects with its error. Before, a second call resolved at once, while the
native shutdown was still running. `createSyncClientResource().dispose()` and
the testkit's `dispose()` follow the same rule, including a dispose that waits
on initialization. SSP2, the storage layout, and the wire version are
unchanged.

**Upgrade notes.** Upgrade all 12 npm packages and 7 crates together. No API
change. Code that keeps its own close promise to join concurrent closes can
call `close()` or `dispose()` directly.

The first `v0.55.1` workflow run published the crates and stopped in the npm
job: under Bun 1.4.0, the materialized checkout failed to resolve
`@syncular/client` from the Tauri tests once they ran after the bundle tests.
The CI check lane passed the same order under Bun 1.4.4. The release workflow
now pins Bun 1.4.4 for the resumed run.

## 0.55.0 release notes

0.55.0 adds bounded native WebSocket receipt observation and identifies
applied server commits in client change batches. The receipt channel reports
message timestamps, byte counts, and kinds, including socket round chunks,
and counts records lost to a full or closed channel. WebSocket fragmentation
is reassembled before observation. Applied commit entries name the
subscription, table, sequence, and delta or pull source. A later round failure
can follow a successfully committed entry; round progress reports the failure.

The server queues matching deltas produced during a socket round and sends
them after the response and registration refresh. A full queue, notification
gap, or changed registration discards the queue and requests a catch-up pull.
The browser client queues a delta until an in-progress round finishes applying.
SSP2 and the storage layout are unchanged.

**Upgrade notes.** Upgrade all 12 npm packages and 7 crates together, including
the server for deferred delta delivery. Rust code constructing
`ClientChangeBatch` adds the `applied_commits` field. Hosts that install the
receipt observer must drain its bounded channel and check the dropped count.

## 0.54.0 release notes

0.54.0 adds `@syncular/client/worker/remote` and `@syncular/tauri/remote`
entries for hosts that use a remote authority. The worker entry excludes the
local-authority lifecycle and refuses `localAuthority: true` before opening
storage. Its shared handle returns `client.worker_method_unavailable` for a
local-authority call. The Tauri entry omits those methods from the JavaScript
bridge. Both retain the existing replica, coverage, recovery, diagnostics, and
transport behavior. The original entries retain local-authority support.

**Upgrade notes.** Upgrade all 12 npm packages and 7 crates together. Select
the remote-only imports when the application has no local authority; leave the
native plugin's `local_authority_path` unset. No wire or storage migration is
required.

## 0.53.1 release notes

0.53.1 prevents the development console registry from exposing client handles
in production browser and webview builds. The registry requires an explicit
`devtools: registerDevtools` configuration and a development or test signal.
A missing Node `process` global no longer enables it. Bounded client
diagnostics remain available in every build.

**Upgrade notes.** Upgrade all 12 npm packages and 7 crates together. Hosts
that use the console registry must configure it and provide a development signal.
No wire or storage migration is required.

## 0.53.0 release notes

0.53.0 carries bounded transport evidence on failed progress and last-round
diagnostics. Browser worker leaders and followers, Tauri, and native hosts
receive an optional `causeKind` and numeric `httpStatus`. The client excludes
raw exception text, URLs, response bodies, and unrecognized detail values.
A new attempt clears progress failure fields; a successful round replaces the
failed last round. The transport's existing retry policy is unchanged.
Rust segment downloads now retain their transport classification, so the
existing no-retry policy for `network` and `connect` also applies there.

Host connectivity now reports an HTTP response as `online`, a `network` or
`connect` failure as `offline`, and other failed rounds as `unknown`. A
response proves an endpoint answered; it does not prove server health or a
device-wide network state.

**Upgrade notes.** Rust code constructing `SyncProgress` or
`DiagnosticLastRound` adds the optional `cause_kind` and `http_status` fields.
TypeScript consumers can read the optional `causeKind` and `httpStatus` fields.
Upgrade all 12 npm packages and 7 crates together. No wire or storage migration
is required.

## 0.52.0 release notes

0.52.0 adds a partition lock and schema gate for host-owned authority
transactions and exposes retained-base proof through the React client type.
SSP2, the storage layout, and the wire version are unchanged.

`prepareAuthorityTransaction(tx, schemaVersion, checkpoints?)` takes the same
partition lock as push apply, then checks the schema and checkpoint gate on
that transaction. It requires no push identity or idempotency lookup. SQLite
and PostgreSQL support the helper; D1 and custom adapters without the optional
`lockPartition()` capability fail with `sync.storage.partition_lock_unsupported`.
The caller commits or rolls back, including after a gate refusal.

`useSyncClient()` now exposes `proveCurrentBase(outcome, maxRounds?)` with the
same typed result as the direct, worker, Tauri, and React Native clients.

**Upgrade notes.** Custom `SyncClientLike` implementations must provide
`proveCurrentBase`; Syncular's client hosts already do. Custom server storage
adapters implement the optional `lockPartition()` capability before calling
`prepareAuthorityTransaction`. Upgrade all 12 npm packages and 7 crates
together.

## 0.51.0 release notes

0.51.0 adds partial-scope query coverage, a retained-base proof, and a whole-commit authority refusal. SSP2, the
storage layout, and the wire version are unchanged.

A multi-scope SYQL `sync query` can select a bound unit using `by` without
binding every independent table scope. Typegen emits the proven scopes only;
additional bound scope dimensions remain an intersection. The server authorizes
the requested values. Scoped remote query registration still requires every
declared table scope.

When a response omits a completed section for a subscription in the request,
both client cores keep sync needed and an idle drive retries the pull. A
validator rejection is delivered before its response's pull sections. Call
`proveCurrentBase(outcome)` before building a reviewed replacement. The call
drives a fresh pull, checks complete authorized coverage, and returns every
retained row together or a typed failure with no rows. A concurrent write can
arrive after proof; use domain version checks on the replacement.

A whole-commit validator can throw `CommitAuthorizationRejection(opIndex,
message)` to return `sync.forbidden` while rolling back the commit. Use the
existing static delete-denial message when an absent target must be
indistinguishable from a foreign target.

**Upgrade notes.** Regenerate queries that should claim a partial-scope window.
Replace app-local freshness orchestration with the proof
call and handle every failure reason. Replace the equivalent server patch with
the exported `CommitAuthorizationRejection`. Upgrade all 12 npm packages and
7 crates together. The Bun 1.4.0 minified browser client and worker graphs
measure 165,940 and 185,177 bytes; their ceilings rise to 167,000 and 186,000
bytes.

## 0.50.0 release notes

0.50.0 adds a server table policy for independent read and write scopes.
SSP2, the storage layout, and the wire version are unchanged.

`writeScopeVariables` names a non-empty set of declared scope variables that
must all match the actor's allowed scopes for a write. Omit it to require every
declared variable. A facility grant can authorize a new offline row while an
independent exact-ID pattern provides historical reads. The policy also governs
registered-command row reads and blob downloads. Every scope value remains
required on a stored row and scope columns remain immutable on client updates.

The server records the scope values of conflict snapshots in the idempotency
result and reauthorizes them on replay. A replay after scope loss returns
`sync.forbidden` without the snapshot. If access returns at the same schema
version, the original conflict replays unchanged. Replays after a schema version
change and cached conflicts written before this release return `sync.forbidden`:
the server cannot verify their snapshot scopes against the current schema.
Reference cascades authorize each
child before changing it; a denied child rolls back the parent commit.

**Upgrade notes.** Configure `writeScopeVariables` on the server's schema
when needed. Existing tables keep their previous write scope intersection.
Audit registered-command reads, blob downloads, and reference cascades against
the policy. Custom `ServerStorage` adapters must persist and restore the optional
`conflictAuthorization` field of `StoredPushResult`. Upgrade all 12 npm packages
and 7 crates together.

## 0.49.2 release notes

0.49.2 lets a follower tab take over from a leader tab that stopped
responding. SSP2, the storage layout, the wire version, and
`MULTI_TAB_PROTOCOL_VERSION` are unchanged; the TypeScript API is additive.

A follower that has been `blocked` with reason `leader-unreachable` for
`takeOverAfterMs` (default twice `followerCallTimeoutMs`) may call
`handle.takeOver()` or `TabCoordinator.takeOver()` from a user action. The
call steals the leader's Web Lock and starts the core in this tab on a higher
epoch; `lead` receives `context.takeover`. The handle's worker then steals the
storage lock the old worker holds for its OPFS pool. OPFS sync access handles
are exclusive, so the new worker opens the database only after the old worker
closed it. The old worker's database refuses every statement with
`client.storage_fenced` from the moment its storage lock is gone, closes its
sibling files and its handles, and the new worker's open retries for about
2.5 s before it rejects with `client.storage_busy`. The old tab's lease reports
`lost`; when that tab runs again its state becomes `blocked` with reason
`leadership-taken` (`client.leadership_taken`), the coordinator closes its
core, and its calls reject. A leader that answers its probes, hidden or not,
keeps its lock: `takeOver()` rejects with `client.takeover_refused` and
`details.reason` `not-unreachable`, `too-early` (with `takeOverAt`),
`in-progress`, or `unsupported`.

`onLeaderUnreachable`, on the handle and the coordinator config, reports
`{ phase: 'started', at, takeOverAt }` when a follower enters
`leader-unreachable` and `{ phase: 'ended', at, durationMs, outcome }` when it
leaves, with `outcome` `rebound`, `promoted`, `taken-over`, `incompatible`, or
`closed`. `LeaderLock` gains an optional `steal`, `LeaderLease` an optional
`lost`, and `SyncAvailability` the blocked reason `leadership-taken`.

**Upgrade notes.** No migration and no wire change. A custom `leaderLock`
without `steal` makes `takeOver()` reject with reason `unsupported`. Upgrade
all 12 npm packages and 7 crates together; `syncular-authority` still awaits
its first crates.io publish.

## 0.49.1 release notes

0.49.1 adds a local authority that lets a client start without a server,
keeps queued inserts across a schema upgrade that appends columns, and exposes
the browser's leader/follower machinery as `createTabCoordinator` for cores
that are not a `SyncClientHandle`. It adds the `syncular-authority` crate and
SPEC §12; the conformance catalog gains eight scenarios.

`openLocalAuthority({ database, schema })` from `@syncular/server` runs the
reference server inside the app's process over its own SQLite file, on Bun,
Node 22.13 or newer, and in the browser worker through
`startSyncWorker({ openLocalAuthority })` with `localAuthority: true` on the
handle. Its `sync` and `downloadSegment` functions plug into `SyncClient` as
`transport` and `segments`. `authority.attach(transport)` uploads every live
row to a remote server as inserts, parents first, under stable commit IDs that
make a crashed upload resumable; the client then reopens against the remote
server over the same replica. A refused upload commit stops attach with
`sync.attach_rejected`, and `abandonAttach(transport)` deletes the rows the
remote server already applied; a client that reaches an attaching or attached
authority receives `sync.authority_unavailable`. The native cores get the same
through `syncular-authority`: a client config with `localAuthorityPath` syncs
against it, and every binding exposes `localAuthorityState`,
`attachLocalAuthority`, and `abandonLocalAuthorityAttach`. The catalog's six
`local-authority/*` scenarios pass with both client cores against the
TypeScript and the Rust authority.

`mutate` marks an upsert of a row the replica does not show as an insert. After
a schema bump that appends nullable columns, replay shows that row with the new
columns NULL and the push sends them as NULL, so the server inserts the row
where it refused the partial insert with `sync.row_missing` before. Both cores;
covered by `schema-bump/queued-insert-survives-appended-column`.
`previous-version/audit-names-missing-required-column` covers the audit of an
insert that lacks a required column.

`createTabCoordinator({ name, version, lead })` from `@syncular/client` elects
one leader tab per Web Lock name and runs the core that `lead` starts there.
Every other tab forwards `call(method, args)` to that core and receives its
events. The core receives each call with the calling tab's id,
`send(tabId, event)` targets one tab, `broadcast(event)` reaches every tab, and
a core that defines `tabClosed` learns when a tab that called it closes through
a `<name>:tab:<tabId>` Web Lock that every tab holds for its lifetime. A
follower promotes on a higher epoch when the leader tab closes; a leader steps
down for a tab with a higher `version`. `createSyncClientHandle` runs on the
coordinator; its behavior is unchanged.

**Upgrade notes.** `MULTI_TAB_PROTOCOL_VERSION` is 2. A 0.49.1 tab and a tab
of an older release on the same origin do not serve each other: the newer tab
takes over the database and the older tab is `blocked` with reason
`leader-incompatible` until it reloads. A custom `leaderLock` must grant locks
per name, as Web Locks does, because each multi-tab handle also holds its tab
lock. No storage migration. Upgrade all 12 npm packages and 7 crates together;
`syncular-authority` is new on crates.io.

## 0.49.0 unpublished tag

v0.49.0 tagged, not published; superseded by 0.49.1. Its npm gate stopped on
the client bundle ceiling (163029 bytes under the workflow's Bun 1.4.0, 29 over),
and its crates gate could not resolve the client's `syncular-authority`
dependency, whose table form kept the `0.0.0` constraint through
materialization. The run published no npm packages or Rust crates. The remote
tag remains unchanged.

## 0.48.0 release notes

0.48.0 adds an index-backed scan to both push-transaction readers and batches
the parent reads of declared-reference enforcement. SSP2, the storage layout,
and the wire version are unchanged; the TypeScript API is additive, and the
conformance catalog gains one scenario.

`CommitValidationReader.scanRowsByIndex({ table, index, values, afterRowId?,
limit? })` and `RemoteCommandContext.scanRowsByIndex(...)` return the rows one
declared `TableSchema.indexes` entry matches exactly, on the commit's own
storage transaction. The page is the final candidate state: a staged sibling
upsert is present and a staged delete is absent. `values` is the complete,
order-sensitive index tuple, `afterRowId` is an exclusive keyset cursor, and
`limit` defaults to 100 with the same 1 through 1,000 bound as `scanRows`.
Neither reader applies an actor scope filter, exactly as `scanRows` and
`queryAuthoritative` do not; a registered command's `authorize` callback gates
the lookup. Unknown indexes, non-materialized tables, value-count mismatches,
and invalid bounds fail with the storage's stable `sync.storage.*` codes.
SQLite, Postgres, and D1 already implemented the transaction scan; this release
exposes it where a host's invariants run.

Push apply now reads the parent rows a commit's declared references name in
one candidate-state statement per parent table instead of one per reference. A
fight start that writes a chronicle row, the fight row, and three combatants
against one fight spends one read-back for that table, where it spent four.
SQLite and D1 answer the batch with one primary-key lookup per distinct parent.
The rejection behavior, the codes, and the rollback contract are unchanged.

The conformance catalog adds
`commit-validators/index-scan-matches-scope-scan`: a validator pages a declared
index in two-row pages while a sibling upsert is staged and compares the result
with the same rows read through `scanRows`.

**Upgrade notes.** No migration and no wire change. Upgrade all 12 npm
packages and 6 crates together. Rust hosts are unaffected: the readers are
server-side TypeScript APIs.

## 0.47.0 release notes

0.47.0 gives a throwing whole-commit validator its own error identity. SSP2,
the storage layout, and the wire version are unchanged; the TypeScript API is
unchanged, and the conformance catalog gains one scenario.

A `commitValidator` that throws anything other than `CommitValidationRejection`
or `ValidationRejection` is a host fault. The commit still rolls back
atomically, but the error record now carries `sync.validator_error` (category
`internal`, not retryable, action `inspectServer`) with the static message
`whole-commit validator failed` instead of `sync.constraint_violation`. The
server hands the original exception, stack included, to `onError` with route
`sync`, so a Worker host sees the throw in its error reporter.

The §6.3.1 details carry `reason = validator_threw`,
`references.validator = commit`, and the thrown message in
`references.message`: control characters replaced by spaces, trimmed, and
truncated to 256 UTF-8 bytes. The reference is omitted when the message is
empty. The result and its details persist with the idempotency record and
replay unchanged, and the validator does not run again.

Row validators keep `sync.constraint_violation` and `write validator failed`.
A row validator's or a CRDT merger's original exception still never reaches the
wire, and no stack or thrown value does.

**Upgrade notes.** A client that matched `sync.constraint_violation` for a
whole-commit validator fault now receives `sync.validator_error`; deliberate
rejections (`ValidationRejection`, `CommitValidationRejection`) are unchanged.
No migration and no wire change. Upgrade all 12 npm packages and 6 crates
together.

## 0.46.3 release notes

0.46.3 republishes 0.46.2. The packages, the crates, SSP2, the storage layout,
the wire version, and the conformance catalog are unchanged.

The 0.46.2 npm job passed the gate and published the crates, then the registry
refused the first npm package: `@syncular/core` failed with
`TLOG_CREATE_ENTRY_ERROR`, "(409) an equivalent entry already exists in the
transparency log". The registry holds no 0.46.x version of that package, so the
entry comes from an earlier attempt of the same tarball. A new version string
gives every package a new tarball and a new transparency-log entry, and the
publish step skips what is already on the registry.

**Upgrade notes.** Nothing changes for a host. Upgrade all 12 npm packages and
6 crates to 0.46.3 to stay in lockstep.

## 0.46.2 release notes

0.46.2 republishes 0.46.1. The packages, the crates, SSP2, the storage layout,
the wire version, and the conformance catalog are unchanged.

The 0.46.1 workflow published the crates and then failed in its npm job:
`server-side schema migration (the subset) > Postgres rewrites a page of rows
with one UPDATE` exceeded bun's 5 s per-test default on the runner (5401 ms,
with 2740 other tests passing). The test drives PGlite and needs no 5 s budget;
`test:main` runs with `--timeout 20000`, so a WebAssembly Postgres instance and
a real-database scenario have room on a loaded runner.

**Upgrade notes.** Nothing changes for a host. Upgrade all 12 npm packages and
6 crates to 0.46.2 to stay in lockstep.

## 0.46.1 release notes

0.46.1 republishes 0.46.0. The packages, the crates, SSP2, the storage layout,
the wire version, and the conformance catalog are unchanged.

The 0.46.0 release workflow failed in its npm job before publishing: its gate
stopped with `Cannot find module '@syncular/client'` in
`packages/tauri/test/authority.test.ts`, `native-bridge.test.ts` and
`bridge.test.ts`. The tree and the toolchain are unchanged from 0.45.1, where
the same tests passed, so the failure came from the fresh runner's workspace
link rather than from the packages.

`check:code` builds the packages before it runs the tests (7 s). A
cross-package import resolves through the `bun` condition to `src/` and through
`browser`/`import` to `dist/`; with `dist/` built, a missing workspace link no
longer turns into an unresolvable import, and the gate also proves that the
tsconfig.build projects compile.

**Upgrade notes.** Nothing changes for a host. Upgrade all 12 npm packages and
6 crates to 0.46.1 to stay in lockstep.

## 0.46.0 release notes

0.46.0 adds a batch primary-key read to both commit readers. SSP2, the storage
layout, the wire version, and the conformance catalog are unchanged; the
TypeScript API is additive.

`CommitValidationReader.getRows(table, rowIds)` returns a map of
`CommitValidationRow` keyed by row id. `RemoteCommandContext.getRows(table,
rowIds)` returns the same batch of decoded rows for a command. Both observe the
final candidate state inside the push transaction: a staged sibling upsert is
present and a staged delete is absent, exactly as with `getRow`. Absent ids are
missing from the map, repeated ids read once, and the call takes no scope
filter or page bound. A command read applies the same actor-scope
authorization as `getRow`, so a row outside the actor's scopes is missing.

`PostgresServerStorage` binds the ids as one `text[]` and issues one statement
for any number of ids, where each `getRow` cost a round trip. SQLite and D1
issue one primary-key lookup per id. A custom storage transaction that omits
the `getRows` capability answers with one `getRow` per id.

**Upgrade notes.** No migration and no wire change. Upgrade all 12 npm
packages and 6 crates together.

## 0.45.1 release notes

0.45.1 bounds one idle sync drive and stops retrying a dead endpoint. SSP2, the
storage layout, the wire version, and the conformance catalog are unchanged;
the TypeScript argument and the Rust methods are additive.

`syncUntilIdle` accepts `{ maxRounds, timeoutMs }` and keeps the numeric
`maxRounds` overload. `timeoutMs` bounds the whole drive across rounds and
defaults to 60,000 ms; `Infinity` disables it. A drive that reaches the
deadline rejects with `sync.idle_timeout` (`{ timeoutMs, rounds }` in the
details) and aborts a socket round in flight. Before this release the round
budget was the only bound, so a transport that stopped answering held one
call for as long as the rounds did.

A round that fails with `causeKind` `connect` (the native transport's
classification for DNS failure and a refused, reset, or aborted connection) or
`network` (a browser `fetch` rejection) is a refused or unreachable endpoint:
the client no longer schedules the background retry intent or grows the
backoff. Nothing about repeating the request makes the endpoint reachable; a
host re-arms the drive from its own connectivity signal.

`syncular-client` adds `sync_until_idle_with_deadline(transport, max_rounds,
timeout_ms)` and `SYNC_IDLE_TIMEOUT_MS`; `sync_until_idle` uses the 60-second
default and checks the deadline between rounds, so one blocking transport call
remains bounded by the transport's whole-round deadline. The `syncUntilIdle`
command accepts `timeoutMs`, which the FFI and the native bindings forward.
The native transport's `connect` classification now also suppresses the
background retry, matching the TypeScript client.

**Upgrade notes.** No migration and no wire change. A host that relied on a
dead transport eventually returning through repeated background retries
re-arms `syncUntilIdle` on its own connectivity transition. Upgrade all 12 npm
packages and 6 crates together.

## 0.45.0 release notes

0.45.0 splits a sync round into owner-side and network phases for hosts that
cannot block. SSP2, the storage layout, the wire version, and the conformance
catalog are unchanged; the public Rust API is additive.

`PreparedSyncRound` exposes `next_operation`, `submit`, and `finish`.
`next_operation` names the one network operation the round needs:
`UploadGrant`, `UploadPut`, `Upload`, `Sync { request, realtime }`, or
`Downloads(fetches)`. The host performs it with its own async I/O and returns
the result as a `RoundReply`; `finish` yields the `CompletedSyncRound` for
`apply_sync_round`. `request_bytes` returns the encoded round message. A
browser worker prepares on its owner, awaits `fetch`, and applies on the owner
without blocking its event loop.

`exchange` keeps its signature and now drives the same operation sequence
internally, so a blocking host and an async host make identical upload,
segment, schema, and cursor decisions. A failed reply behaves like a failed
blocking transport: a realtime round marks the socket `Lost`, the failure code
rides the next request, and a retryable code schedules the background retry.
An upload completes one exchange; apply removes the pin before the metadata
request.

Tests compare a round driven through `next_operation`/`submit` with `exchange`
for a pull, a push with an upload, a segment download, a transport failure, and
a failed realtime round. The Rust client guide has an "Async hosts" section with
the call sequence.

**Upgrade notes.** No migration and no wire change. The Rust API is additive;
upgrade all 12 npm packages and 6 crates together.

## 0.44.0 release notes

0.44.0 cuts the Postgres push commit to a handful of round trips. SSP2, the
storage layout, the wire version, and the conformance catalog are unchanged.

A 7-operation commit over two tables now costs 7 statements inside its
transaction, down from 11; a refused commit costs 3, down from 8. On a remote
Postgres behind a network hop the statement count is the commit's latency, so
a host that measured ~45 storage statements per command sees the commit's
share drop to single digits.

The statement set changed in five ways. The partition lock is its own
statement, and the statement after it reads the serve gate, the idempotency
record, and the commit's targeted rows in one pass, with one UNION ALL branch
per table. Upserts, scope-index entries, and blob references write in one
statement per table instead of two or more per row. Sequence allocation, the
commit row, the change rows, their scope entries, and their tombstones share
one statement; a commit that a later upsert revives in the same statement
leaves no tombstone, so the separate delete pass is gone. The candidate
savepoint lands before the first candidate write, so a commit refused before
that write skips it and its rejection insert returns the canonical outcome
instead of reading it back. Registered queries inside the push transaction
read the partition cursor once.

`StorageTransaction` replaces the optional `lockPartitionForPush` (and its
deprecated `lockPartitionForCommitValidation` bridge) and the optional
transaction-scoped `getPushResult` with one required
`preparePushApply(clientId, clientCommitId, runningSchemaVersion, targets?)`
that returns the serve gate and the persisted outcome. `commitRejectedPushResult`
returns the canonical `StoredPushResult` it persisted, and `prefetchRows`
takes every table's row ids in one call. SQLite and D1 keep their local
per-row paths and implement the same method. The push layer no longer reads
idempotency on the pool before opening the transaction.

The server contract suite, the push tests, and a new
`packages/server/test/push-round-trips.test.ts` count the statements of an
applied, a refused, and a replayed commit against PGlite.

**Upgrade notes.** A custom storage adapter implements `preparePushApply` and
returns the canonical rejection outcome from `commitRejectedPushResult`; the
`prefetchRows` signature changed. No consumer code changes and no migration.
Upgrade all 12 npm packages and 6 crates together.

## 0.43.0 release notes

0.43.0 adds the explicit scope move the SPEC promises. SSP2, the storage
layout, and the wire version are unchanged; the public API is additive.

A registered command can return a `rescope` mutation with the complete row
and its new scope values. The server authorizes the stored and the new
scopes, emits the delete under the old scopes and the upsert under the new
ones in one commit, keeps the row's `server_version`, and writes no
tombstone. The same row can move repeatedly and move back without a
`baseVersion = 0` insert. Only scope columns may differ from the stored row.

Readers that hold the old and the new scope in one or two subscriptions keep
the row. Both clients already coalesce one commit's delete and upsert pair,
so the rescope operation needed no client change. The conformance catalog
adds `scopes/rescope-moves-twice-and-back`, which moves the row twice, moves
it back, and checks one- and two-subscription readers on both pairings. The
storage contract pins the absent tombstone on SQLite, Postgres, and D1.

**Upgrade notes.** No migration. A host that narrows `CommandMutation` with an
exhaustive switch adds the `rescope` arm. Upgrade all 12 npm packages and 6
crates together.

## 0.42.2 release notes

0.42.2 fixes browser-worker replica corruption after iOS terminates a worker
mid-commit. SSP2, the storage layout, and the public API are additive only.

A `wasm32-unknown-unknown` client opens its replica on the host's
`opfs-sahpool` VFS. `sqlite-wasm-vfs` 0.2.0 reports a reserved lock
unconditionally, so SQLite treated a hot rollback journal as owned by another
process and skipped rollback; the next writer could commit over a
half-rolled-back image and fail with `client.storage_corrupt`. The client now
wraps the installed VFS's `xOpen` before the first connection opens its file
and replaces the file method table's `xCheckReservedLock` with a callback that
reports no foreign writer, matching the sqlite-wasm JS binding and
`@syncular/client`. File opens also pin `PRAGMA synchronous=FULL`.

The new `SyncClient::reset_replica(path)` deletes a corrupt replica and its
`-journal`, `-wal`, and `-shm` sidecars through the SQLite VFS. A host that
still sees `client.storage_corrupt` closes the client and any
`FileQuerySnapshotReader`, calls it, and opens a fresh replica. It no longer
deletes the OPFS pool directory behind SQLite.

The browser OPFS harness kills a worker mid-import and reopens the database
with `PRAGMA integrity_check` = `ok`; without the reserved-lock callback it
reopens with a malformed FTS index. A native test covers the VFS method-table
wrapper, and a native Rust test covers `reset_replica`. A Rust browser host
still needs the cross-context Web Lock that its own app owns; the core does not
acquire one.

**Upgrade notes.** Rebuild a wasm host against `syncular-client` 0.42.2. No
consumer code changes and no migration. Upgrade all 12 npm packages and 6
crates together.

## 0.42.1 release notes

0.42.1 fixes the wasm identity constructor. SSP2, the storage layout, and the
public API are unchanged.

`SyncClient::open_path_with_identity` applied `PRAGMA journal_mode=WAL` and
refused the open with `sync.invalid_request` when SQLite returned any other
mode. A `wasm32-unknown-unknown` build runs on sqlite-wasm inside a browser
worker, where the VFS has no WAL, so every web client that opened a replica
through that constructor stopped syncing. The constructor now requires WAL on
native targets only. On wasm it leaves the worker's journal mode in place and
opens the replica. Native file replicas still require WAL because their
independent snapshot reader depends on it, and an empty path or `:memory:`
still fails on native.

The test at `rust/crates/client/tests/wasm_identity_open.rs` exercises the
public constructor in a wasm host. A native test executes the non-WAL branch so
the acceptance path stays covered outside a wasm host.

**Upgrade notes.** Rebuild a wasm host against `syncular-client` 0.42.1. No
consumer code changes, and no migration. Upgrade all 12 npm packages and 6
crates together.

## 0.42.0 release notes

0.42.0 closes two integration reports. SSP2, the storage layout, and the
wire version are unchanged.

1. **A scope move is one change on the reader.** The server emits a moved
   row as a delete under the old scope and an upsert under the new one in one
   commit. A reader that holds both scopes receives them in two subscription
   sections, and the section order decided whether the row survived: applying
   the insert first and the delete second removed a row the server still
   holds. Both clients now coalesce the pair for one `(commitSeq, table,
   rowId)` and keep the upsert's values in either section order. A section
   that carries both changes itself keeps its change order. The new
   conformance scenario `scopes/scope-move-keeps-the-row-in-either-section-order`
   runs both orders against both clients. This also closes the delivery gap
   in the reported scope move; the explicit `rescope` operation remains open.
2. **An HTTP refusal keeps the server's error body.** A `POST /sync` refused
   with HTTP 400 `sync.invalid_client_id` arrived as a bare transport failure.
   The native Rust transport read the status only, and both clients dropped
   `recommendedAction` and `details`. A transport now preserves `code`,
   `category`, `retryable`, `recommendedAction`, `message`, and `details` from
   an authenticated JSON error body, with `httpStatus` in the cause details.
   `ClientSyncError.recommendedAction` (TypeScript) and
   `SyncOutcome::Failed.recommended_action` (Rust) expose the action. An
   in-band `ERROR` frame carries its `recommendedAction` and `details` the
   same way. A non-JSON body keeps the previous transport classification.
3. **A client id can be rotated.** `SyncClient::resetClientId()` (TypeScript,
   worker host, Tauri bridge) and `SyncClient::reset_client_id(&mut transport)`
   (Rust) persist a new id, close a live socket, and make the next round carry
   it. The command router accepts `resetClientId` and returns `{ "clientId" }`.
   Call it after `sync.invalid_client_id` with `recommendedAction:
   resetClientId`. The replica and outbox stay in place; a host that switches
   accounts still wipes data. A replica's bound id was already readable through
   the `clientId` getter.

**Upgrade notes.** A Rust host that constructs `SyncOutcome::Failed` adds
`recommended_action: None`; a host that destructures every field adds `..` or
reads the new member. Most hosts only match `error_code`. TypeScript callers
read `ClientSyncError.recommendedAction`; the field is optional and absent on
client-local failures. Upgrade all 12 npm packages and 6 crates together.

## 0.41.2 release notes

0.41.2 fixes a gap in registered remote operations. A `ValidationRejection`
thrown by a query or command carries its `details` (SPEC §6.3.1) on a push
refusal, but `handleRemoteOperation` dropped them when it encoded the
`kind: 'error'` response, and neither client read the member. The response now
carries `details` when the rejection has them. `ClientSyncError.details`
(TypeScript) and the new `RemoteClientError.details: Option<Box<RejectionDetails>>`
(Rust) expose them, parsed and bounded like a push rejection's. Malformed
details fail as `client.invalid_host_response`. A response without `details`
parses as before, so a 0.41.2 client works against an older server and the
reverse. SSP2, the storage layout, and the other public APIs are unchanged.

**Upgrade notes.** A Rust host that builds `RemoteClientError` with a struct
literal adds `details: None`; most hosts only read the new field. Upgrade all
12 npm packages and 6 crates together.

## 0.41.1 release notes

0.41.1 fixes the 0.41.0 behavior Nori reproduced with a 40 s stall inside a
segment download over a shaped link. SSP2, the storage layout and every public
API are unchanged.

1. **`transport.timeout` is retryable.** The Rust client listed only
   `transport.failed`, `transport.unavailable` and `sync.transport_failed` as
   retryable transport codes, so a segment download that went silent past
   `requestTimeoutMs` left the client in `Failed` with no Background intent
   until a command, a realtime frame or a new subscription started a round.
   It now schedules the same intent as `transport.failed` (250 ms, doubling to
   30 s). `transport.redirect`, `transport.request_too_large` and
   `transport.response_too_large` stay non-retryable. SPEC §1.8 states the
   classification.
2. **A failed segment fetch is reported.** The round's own response was
   complete, so the server recorded it as completed and the failure never
   reached `ROUND_FAILURE`. The client now keeps the code of a failed segment
   fetch (direct or signed URL) and sends it on the next request, like a
   socket-round failure (§1.5). The server records it as `lastErrorCode` with
   the streak; the next request that reports nothing clears it.

The TypeScript client needed no change: its transports raise retryable
`sync.transport_failed`, and a failed segment download propagates through the
same path that keeps the round failure code. A new test locks both.

**Upgrade notes.** A Rust host that scheduled its own retry for
`transport.timeout` can drop it; the Background intent now covers it. Upgrade
all 12 npm packages and 6 crates together.

## 0.41.0 release notes

0.41.0 answers Nori's third round of integration feedback: on a phone behind a
relay (about 100 KB/s, 80 ms round trip) the Rust client 0.40.0 never finished
a bootstrap. The socket round and every segment fetch were bounded by total
transfer time, so a page whose transfer outlasted 30 s failed on each retry,
the retry asked for the same page, and the server recorded each round as
completed. SSP2 stays at wire version 3 and gains one optional request frame;
the storage layout is unchanged.

1. **Deadlines follow progress.** `requestTimeoutMs` is a silence bound. DNS
   resolution, connection, the request head and the wait for the response head
   each have that long from the start of their phase, and once bytes flow no
   socket read or write may wait longer than the bound; every byte restarts
   it. A custom `ureq` connector enforces this per read and write, so a
   segment that keeps arriving completes however long it takes. A realtime
   round fails after 30 s without a progress event in either direction: the
   transport now sends a request as `0x01` chunks of at most 64 KiB and
   restarts the bound on each flushed request chunk and each received
   response chunk. `roundDeadlineMs` keeps its meaning and is now the only
   bound on total transfer time. SPEC §1.8 states the three bounds.
2. **A failed round closes the socket.** A round carries no identifier, so the
   tail of a response the client stopped waiting for was read as the next
   round's response (`bad envelope magic (expected SSP2)`). A socket round
   that ends without its response END (silence timeout, malformed stream,
   whole-round deadline) now closes the socket and queues
   `Inbound::Disconnected` with the round's code; `realtime_lost` handles it
   like any lost socket. SPEC §8.7 makes this a client rule. The TypeScript
   client closes the socket on a malformed or over-long response stream; it
   has no round deadline, so a timeout cannot occur there.
3. **The server learns about client-side round failures.** A request can carry
   the new optional `ROUND_FAILURE` frame (type `0x05`, directly after
   `REQ_HEADER`, payload `code`), the code of the client's last round that
   ended without a complete response. A client keeps the code and sends it on
   every following request until a round receives a complete response. The
   server records it on the client's existing record before the round runs
   (`lastErrorCode`, `consecutiveFailures`) and the round's own completion
   leaves it in place; the next request without the frame clears it. In-band
   `ERROR` frames and request-level rejections are not reported because the
   server already recorded them. A server that predates the frame skips it as
   an unknown frame (§1.2 rule 2). Both cores implement the frame and share
   golden vectors under `spec/vectors/request/`.

Not changed: the client does not size pages or tune segment concurrency from
measured bandwidth, and `ClientLimits` stay fixed after open. With progress
bounds a slow page finishes, so neither is needed to avoid the retry loop. A
host that wants smaller pages for earlier cursor commits still reopens the
client with other limits.

**Upgrade notes.** Rust hosts: remove a `roundDeadlineMs` set to bound a
single transfer (it now fails a transfer that is still progressing) or raise
it to the longest transfer you will wait for; keep `requestTimeoutMs`, whose
meaning moved from "whole request" to "silence". Drop any code that closes the
socket after a round timeout. A custom `Transport` implementation is
unaffected. A custom `ServerStorage` implements the new optional third
argument of `putClientRecord(partition, record, options)`: with
`options.keepRoundOutcome` it leaves `lastErrorCode` and `consecutiveFailures`
unchanged instead of clearing them. A storage that ignores the option stores
each report and clears it in the same round. The bundled SQLite, D1 and
Postgres storages honor it. Upgrade all 12 npm packages and 6 crates together.

## 0.40.0 release notes

0.40.0 answers Nori's second round of integration feedback. SSP2 and the
storage layout of every table except `sync_clients` are unchanged.

1. **The Rust realtime reader reports an unsolicited end.** An idle server
   close, a read or write error, and a failed send (including a delta
   acknowledgement whose result the client ignores) used to fail only an
   in-flight round. An idle replica stayed `Connected`, never reconnected and
   never caught up. The native transport now buffers
   `Inbound::Disconnected(TransportError)` and notifies the host mailbox before
   it wakes any round or send waiter; a deliberate shutdown enqueues nothing.
   The new `SyncClient::realtime_lost(transport, error)` moves a `Connected`
   client to `Lost` with the transport code as the reason, releases the
   transport, and schedules one `Background` intent. The FFI and Tauri hosts
   call it. `tests/realtime_disconnect.rs` covers graceful and abrupt closes
   over a real loopback WebSocket.
2. **Realtime establishment has a deadline.** `realtime_connect` runs under one
   absolute ten-second deadline across DNS, TCP, TLS and the upgrade, and
   fails with `transport.timeout` or `transport.failed` (`causeKind` names the
   stage). A 3xx upgrade is `transport.redirect`; a transport configured with
   `redirects: "follow"` fails with `transport.redirect` instead of ignoring the
   policy. No retry and no HTTP fallback were added. The `establishment_tests`
   cover a withheld upgrade and TLS response, slow upgrade bytes and a
   saturated TCP accept queue.
3. **The Background retry intent is a stated contract.** A retryable in-band
   failure (`sync.schema_not_ready`, `sync.internal_error`) leaves the socket
   `Connected` and asks for a round after `delay_ms`. SPEC §7.5 and the Rust
   realtime guide now state that the host runs that round whatever the socket
   state is, and that a reconnect never satisfies it. The cores own no timer;
   a new unit test locks that the socket stays `Connected` and the intent is
   scheduled. Nori's host fix (schedule the round at the client's delay while
   connected) is the supported shape.
4. **The server records each client's last round.** `sync_clients` gains
   `last_round_at_ms`, `last_error_code` and `consecutive_failures`. A failed
   round, on HTTP or on a socket, whether thrown or answered in-band, sets the
   code and time and increments the streak on the client's existing record. A
   completed round clears them in the same write that stores the cursor. The
   cursor and the pruning timestamp are untouched. `ClientRecord` and the admin
   `listClients` view carry `lastRoundAtMs`, `lastErrorCode` and
   `consecutiveFailures`. `onError` never saw these rounds because it receives
   only exceptions outside the catalog; a `SyncError` such as
   `sync.schema_not_ready` bypasses it by design, and the guide now says so.
   The `request.handled` event of a round rejected before planning now carries
   its `clientId`. A client that never completed a round has no record to
   annotate.
5. **`serverIndexes` reconcile without a schema bump.** Every storage open at
   the running schema version creates a missing server-only index and drops
   Syncular-owned indexes that no declaration names. Declared `indexes` still
   change with the version. The Postgres reconcile reads indexes in the
   existing schema probe, so a warm start stays two statements, and it takes the
   migration lock only when it has DDL to run.

**Upgrade notes.** A custom `ServerStorage` implements
`recordClientRoundFailure(partition, clientId, actorId, errorCode, atMs)` and
stores the three round-state fields on its client record; `putClientRecord`
resets them. The bundled SQLite, D1 and Postgres storages add the columns on
open. A Rust host matches `Inbound::Disconnected` in its `take_inbound` loop
(the enum gained a variant) and calls `realtime_lost`. Hosts that vendor
the 0.39.2 transport patches drop them. Upgrade all 12 npm packages and 6
crates together.

## 0.39.2 release notes

0.39.2 fixes a silent gap in `PostgresFanout`. Postgres delivers a
notification only to sessions listening when it commits, and the fanout had
no signal for a listener that dropped and reconnected (server restart,
failover, a Neon compute suspending after 5 minutes without queries).
Sessions on that instance missed every cross-instance commit of the gap until
their next sync round. `PgNotificationConnection.listen(channel, handler,
onListen)` now receives a callback that the driver calls each time LISTEN
takes effect; every call after the first wakes all local sessions with
`catchup-required` through the new `RealtimeHub.wakeAll`. Bun.sql and
postgres.js reconnect a dropped listener and call it again. The storage
reference gains a Neon section: the fanout needs the direct connection
string, because Neon's `-pooler` endpoint runs PgBouncer in transaction mode.
SSP2, the storage layout, and the Rust crates are unchanged.

**Upgrade notes.** Pass the third `listen` argument to your driver's
`onlisten` (Bun.sql, postgres.js), or call it after each `LISTEN` your
node-postgres adapter issues. A custom `FanoutWakeTarget` implements
`wakeAll(reason)`. Upgrade all 12 npm packages and 6 crates together.

## 0.39.1 release notes

0.39.1 fixes a regression of 0.39.0 in `PostgresServerStorage`. The staged
upserts of a table leave as one statement, and that statement replaced the
rows' scope-index entries through a `NOT EXISTS` over the whole batch, so its
cost grew with the square of the rows: 3,000 rows took 1,588 ms on PGlite and
a 72,016-change commit 320 s. The statement now compares each existing entry
with its own row's scope map; 3,000 rows take 61 ms and the 72,016-change
commit 3.5 s. Commits of tens of rows were not measurably affected. SSP2,
the storage layout, and every public API are unchanged. Upgrade all 12 npm
packages and 6 crates together.

## 0.39.0 release notes

0.39.0 answers the cold-start and migration feedback of a Workers deployment
on Durable Objects, Hyperdrive, and Neon (8 to 10 ms per statement). It
renames public server exports and adds a `Transport` method, so a patch number
would hide the surface. SSP2 stays at wire version 3, the server storage
layout does not change, and every package and crate ships together.

Server:

- `PostgresServerStorage` stages the upserts of a push transaction and writes
  them before the transaction's next statement, one statement per table with
  the rows' scope-index entries. A 50-row server command costs 10 statements
  instead of 59; the count no longer grows with the rows. A table with a
  unique index writes each upsert at once, so a violation names its
  operation.
- A PostgreSQL schema bump re-encodes stored payloads with one `UPDATE` per
  500 rows instead of one per row, deletes the scope-index and blob-reference
  entries of all retired tables in one statement each, and re-reads the
  schema marker after it takes the migration lock. A second process that
  observed the old version before the lock leaves the database unchanged; in
  0.38.0 it re-ran the rewrite with the stale layouts. `SqliteServerStorage`
  re-reads the marker under its writer lock the same way (SPEC "Schema
  upgrade writer fence").
- A pull's first snapshot pages leave as one statement for all tables (a
  `UNION ALL` branch per table) instead of one per table.
- A fresh bootstrap of a client that accepts sqlite images looks up a stored
  image only when the first rows page shows the table exceeds one page (SPEC
  §5.3). A 213-subscription bootstrap made 154 to 164 object-store reads that
  found nothing; small tables now make none.
- Transport compression (SPEC §1.3): `createSyncularHono` negotiates zstd or
  gzip for `/sync`, `/operations`, blob downloads, and segments on every
  runtime (gzip through `CompressionStream` outside Bun), and accepts gzip
  request bodies. `createWorkersFetchHandler` declares `Content-Encoding:
  gzip` on the Durable Object round it forwards, and workerd encodes it once.
  `encodeSegmentBody`/`encodeSegmentStream` are renamed `encodeBody` (now
  async) and `encodeStream`; `acceptsEncoding`, `varyOnAcceptEncoding`, and
  `decodeRequestBody` are exported.

Clients:

- `Transport::download_segments(fetches, on_progress)` (Rust) receives every
  eligible `SEGMENT_REF` of a response in wire order. The default fetches them
  one after the other; `HostTransport` runs four at a time. The TypeScript
  client issues all downloads of a response before it applies the first page.
  Apply order, content-address verification, and the expiry rule are
  unchanged.

Not changed, with reasons:

- Carrying rows between tables inside a bump: the bump is one transaction
  under the migration lock, so a copy there blocks every push for its
  duration and repeats the unbudgeted per-row cost this release removes. The
  documented route stays: create the successor in one version, write the
  rows as server commits, retire the source later
  ([Retire tables and indexes](/guide-schema/#retire-tables-and-indexes)).
- First-contact bootstrap without epoch acquisition: both clients reject a
  non-reset response to an epoch-less request, so serving rows there needs a
  wire version; it saves one request once per replica.
- An "until bootstrapped" idle mode: SPEC §4.5 has no completeness flag, a
  window can stop below `limitCommits`, so the confirming round stays. Hosts
  that render between rounds drive `syncUntilIdle(1)` and read the round's
  `bootstrapping` list ([Bootstrap](/concepts-bootstrap/#running-rounds-until-idle)).
- `inlineSegmentMaxBytes` keeps its 256 KiB default: `handleSyncRequest`
  buffers the whole response, so the inline limit bounds response memory.
  With compressed rounds a host may raise it.

**Upgrade notes.** Replace `encodeSegmentBody` with `await encodeBody` and
`encodeSegmentStream` with `encodeStream`. A Workers host that wraps
`createWorkersFetchHandler` to add `Content-Encoding` removes the wrapper:
the forwarded rounds, segments, and blobs now arrive encoded, and a wrapper
that sets the header again without checking for it sends gzip inside gzip. A
custom `Transport` keeps compiling; override `download_segments` to overlap
fetches (its progress callback is `Send`). Upgrade all 12 npm packages and 6
crates together. No schema bump, storage migration, or wire change is
required.

## 0.38.0 release notes

0.38.0 answers the integration feedback of a Bun server on `@syncular/server`
0.26.0 with `bun:sqlite` stores of 5 GB and 2 GB, and it adds public server
API (`serverIndexes`, `PARTITION_TOUCH_INTERVAL_MS`), so a patch number would
hide the surface. SSP2 stays at wire version 3, the server storage layout does
not change, and every package and crate ships together; the Rust crates carry
no code change.

Findings, each checked against 0.37.0:

1. **Declared indexes lead with `_sync_partition`.** Every server read of
   Syncular names the partition, so the declared indexes serve them. An
   application query that omits `_sync_partition` cannot use the primary key
   or any declared index: on 3,000,000 rows `WHERE owner_id = ? AND id = ?`
   scans at 103 to 165 ms and takes 0.6 ms once it names the partition.
   `TableSchema.serverIndexes` (new) creates server-only indexes with the
   columns as written, so an index can lead with `owner_id` or with
   `_sync_partition`, optionally with a partial-index `where` predicate. Such
   an index never reaches a client. The lookup above takes 0.09 ms through
   it. SPEC §2.4 (server index maintenance) and the server storage reference
   ([Query the projection](/server-storage-reference/#query-the-projection))
   document the partition rule.
2. **`touchPartition` wrote on every request.** The three storages read the
   registry row first and write `last_authenticated_at_ms` only when the
   stored value is at least `PARTITION_TOUCH_INTERVAL_MS` (60,000 ms) behind
   the request's clock; a missing row is still created. 20,000 calls within
   one minute wrote 20,000 rows in 0.37.0 and write 1. A read-only request
   takes no write lock, and an idle D1 round writes one row (the client
   record) where it wrote two. `lastAuthenticatedAtMs` is accurate to 60
   seconds (SPEC §2.1).
3. **A schema bump dropped and rebuilt every declared index.** The bump now
   reads each Syncular-owned index from the catalog (`pragma_index_list` and
   `pragma_index_info` on SQLite and D1, `pg_index` on PostgreSQL) and keeps
   it when its uniqueness and ordered key columns still match the
   declaration. It drops the rest and creates the missing ones. A bump with 3
   unchanged indexes on 3,000,000 rows took 5,339 ms in 0.37.0 and takes
   11 ms; a bump that changes 1 of 3 rebuilds that one index (1,693 ms
   against 4,913 ms). Databases created by 0.26.0 keep their indexes, which
   already carry the declared shape.
4. **Migrations only append nullable columns.** Valid limitation, not
   changed. Relaxing `NOT NULL` needs a physical change of the server
   projection (a table rebuild on SQLite and D1, where D1 would also need the
   chunked migration to rebuild), and typegen has no grammar for it. Clients
   need no change because they rebuild their tables on a version change. The
   documented path stays a trailing nullable column with a backfill
   ([Schema bumps](/guide-schema/#schema-bumps)).
5. **Partial indexes are rejected.** Rejected in migrations, and now
   available server-only through `serverIndexes[].where`. A client-visible
   partial index stays unsupported: both client mirrors would have to agree
   on the predicate, and a partial unique index changes how a client
   detects local collisions. The typegen error names `serverIndexes`.
6. **Prepared statements.** `SqliteServerStorage` on `bun:sqlite` already
   runs its statements through `db.query`, which Bun caches per SQL text. A
   push and a pull round issue 42 cached statements over 21 distinct texts and
   3 uncached `exec` statements (`BEGIN IMMEDIATE`, `SAVEPOINT`, `COMMIT`;
   a microbenchmark runs four such statements in 2.5 microseconds). The remaining parse
   cost in such a profile comes from application statements. Two adapter gaps
   are fixed: `BunSqliteDatabase.run(sql, bindings)` parsed on every call
   and now uses the cached statement, and `NodeSqliteDatabase.query` and
   `run` called `prepare` on every call and now cache by SQL text.

Tests and benchmarks: `packages/server/test/index-diff.test.ts` (15 tests over
SQLite, PGlite, and the D1 double), the storage contract's registry test,
`d1-write-cost.test.ts` (Miniflare, real D1 `rows_written`), and the Node
adapter check in `verify:node`. `bench/src/server-sqlite-lane.ts` and
`bench/src/server-prepare-lane.ts` hold the multi-million-row measurements
(`bench/README.md`). No behavior changes on the wire, so no conformance
scenario applies.

**Upgrade notes.** `ServerSchema` tables accept `serverIndexes`; adding or
changing one requires a schema-version bump. `touchPartition` callers and
custom `ServerStorage` implementations that mirror the registry contract skip
the write inside `PARTITION_TOUCH_INTERVAL_MS`. `schemaDdl` (exported from
`@syncular/server`) takes a map of index name to `indexSignature` as its
fourth argument in place of a set of names. Upgrade all 12 npm packages and 6
crates together. No schema bump, storage migration, or wire change is
required.

**Upgrading a `bun:sqlite` server from 0.26.0.** The changes that matter, by
release:

- 0.26.6: an unexpected exception answers HTTP 500 `sync.internal_error`
  (retryable) in place of 400 `sync.invalid_request`. Pass `onError` to
  observe the original exception, and treat 500 as retryable in custom
  clients. A custom `ServerStorage` implements `latestScopedChangeSeq`
  (0.34.0 changed its statement to one JSON array; drop any local patch).
- 0.30.4: a schema migration raises the writer fence of every partition. A
  process on the previous schema fails its commits, including
  `storage.begin()` writes, with `sync.storage.writer_fence_rejected`; replace
  old processes right after the migration.
- 0.30.6: `schemaWindow` is optional and adds nothing unless passed.
- 0.30.12: a pull that finds the maximum commit behind the server's own
  accepted push answers `sync.storage_stale_read`; sync storage needs
  uncached reads.
- 0.31.0: the SQLite image lane is explicit. Pass
  `sqliteImageBuilder: buildSqliteImage` (import it from
  `@syncular/server/sqlite`) in the server config; without it the server
  serves matching stored images or the rows lane, so a server that relied on
  the implicit builder in 0.26.0 loses image bootstraps silently.
- 0.32.0, only for hosts that mounted the admin console by hand: use the
  `admin` option; `authorizeWrite` is `authorizeActions`, and `defaultPartition`
  is removed.
- 0.35.0: a custom `BlobStore` implements `delete(partition, blobId)`; inline
  blob downloads answer the upload's declared media type with `nosniff` and a
  sandbox CSP; erase accounts through `eraseScopeValue`, not by deleting from
  `sync_*` tables; a custom `ServerStorage` adds `listScopeValueRows` and
  `eraseScopeValueHistory`.
- `@syncular/server-hono` requires hono `^4.13.11` (0.33.0).
- 0.38.0: the fourth argument of the exported `schemaDdl` changed shape (see
  above); applications that query projection tables name `_sync_partition`
  or declare `serverIndexes`.

No release between 0.26.0 and 0.38.0 requires a schema-version bump, a storage
migration, or a wire change for a SQLite server; the storage layout is
unchanged, and the next bump after the upgrade keeps the existing indexes.

## 0.37.0 release notes

0.37.0 adds public API on the Workers host, so a patch number would hide the
surface. SSP2 stays at wire version 3, the server storage layout does not
change, and every package and crate ships together; the Rust crates carry no
code change.

Server:

- `SyncularRealtimeHost` runs an HTTP `/sync` round without `PUSH_COMMIT`
  frames beside the partition FIFO, after socket rehydration. Such a round
  writes only its own client record. Pushes, socket rounds, `/operations`,
  wakes, admin actions, pruning, and erasure keep the FIFO. A deployment with
  one partition for all accounts no longer queues every pull behind every
  other round.
- `SyncularRealtimeHost.serialized((contextFor) => work)` runs host work on
  the partition FIFO, so a host's own commands and reaction drains need no
  second queue. `contextFor({ partition, actorId })` returns the hub's sync
  context; a commit made through it reaches the matching sockets as a delta,
  where a wake would make every socket of the partition pull.
- `@syncular/server-workers` lists `@syncular/core` as a runtime dependency.

**Upgrade notes.** A host that wraps `host.fetch` for `/sync` in its own queue
loses the concurrency; queue only its own work, through `host.serialized`.
Never call `host.fetch` or `host.webSocketMessage` inside `serialized`: both
enter the same FIFO and would wait for the work that awaits them.
Upgrade all 12 npm packages and 6 crates together. No schema bump, storage
migration, or wire change is required.

## 0.36.0 release notes

0.36.0 adds public API on the Workers host and both clients, so a patch number
would hide the surface. SSP2 stays at wire version 3, no server schema bump is
required, and every package and crate ships together.

Server:

- `SyncularRealtimeHost` takes a storage in place of the D1 binding, such as
  a `PostgresServerStorage` behind Hyperdrive. `RealtimeDOConfig<S>` and
  `SyncularRealtimeHost<S>` carry the storage type, so `syncConfig` receives
  that storage. A D1 binding still builds the coordinated
  `D1ServerStorage` with `pushApplySerialized`. `RealtimeHostStorage` names
  the accepted shape: a `ServerStorage` with `migrate()`.
- `PostgresServerStorage` sends the commit-window reads (and latest scoped
  change reads) of all subscriptions of a pull as one statement across
  tables; the batch specs carry `tbl`. A quiet pull over 30 tables issued 39
  statements and now issues 10. Snapshot pages keep one statement per table.
- `PostgresServerStorage.migrate()` records a fingerprint of its core DDL as
  the comment of `sync_schema_meta` and skips the DDL when the fingerprint
  matches and every core table exists. `ensureSchema` reads the marker, the
  incomplete checkpoints, and the catalog columns of every synced table in
  one statement. A new storage instance on a ready database costs two
  statements instead of 32 plus one per synced table. The first start after
  the upgrade runs the DDL once and writes the fingerprint.

Clients:

- `SyncClient.subscribeMany(inputs)` (TypeScript, worker handle, Tauri and
  React Native bridges) and `SyncClient::subscribe_many` (Rust, command
  `subscribeMany`) register a list of subscriptions in one local transaction.
  Each entry follows the `subscribe` rules; an error in any entry registers
  none.

**Upgrade notes.** Workers hosts on PostgreSQL drop any vendored copy of
`SyncularRealtimeHost` and construct the packaged one with their storage.
Hosts that register many subscriptions in a loop call `subscribeMany` /
`subscribe_many` once. Upgrade all 12 npm packages and 6 crates together. No
schema bump, storage migration, or wire change is required.

## 0.35.0 release notes

0.35.0 adds public server API for erasure and a required `BlobStore` method,
so a patch number would hide the surface. SSP2 stays at wire version 3, the
server storage layout does not change, and every package and crate ships
together.

Server:

- `eraseScopeValue(config, { partition, variable, value, maxRows? })`
  erases one scope binding in budgeted steps (SPEC §4.6.1). While rows of the
  binding exist, a step deletes up to `maxRows` of them (default 200) in one
  commit on the push path, under the partition lock and without host
  validators; clients drop the rows on their next pull, sockets are woken, and
  the binding's latest scoped change moves past every older segment. Blobs
  whose last reference went are deleted from the blob store. Once no row is
  left, each step removes upsert change records and orphaned change-scope
  index entries of the binding. Hosts repeat the step until `done`.
  `SqliteServerStorage`, `PostgresServerStorage`, and `D1ServerStorage`
  implement the two new storage methods, `listScopeValueRows` and
  `eraseScopeValueHistory`; D1 requires `pushApplySerialized`.
- `SyncularRealtimeHost.eraseScopeValue(options)` runs one step on the
  partition Durable Object's write queue.
- `BlobStore` gains a required `delete(partition, blobId)`; the memory,
  SQLite, S3, and R2 stores implement it.
- Inline blob downloads answer with the media type the upload declared and
  carry `X-Content-Type-Options: nosniff` and
  `Content-Security-Policy: sandbox; default-src 'none'` (SPEC §5.9.5). A
  blob without a media type, or with a type that contains
  `application/json`, stays `application/octet-stream`, because a JSON body
  is reserved for the signed-URL envelope. 0.33.0 answered every inline blob
  as `application/octet-stream`, so an `<img>` behind `nosniff` refused it.
- A re-upload that declares a media type records it on a blob stored without
  one, on every blob store. A recorded media type never changes. A Miniflare
  test runs the small `PUT` and the `GET` over a real R2 binding.

Conformance: scenario 23 (`erasure/scope-value-leaves-clients-bootstrap-and-log`)
runs on the TypeScript and Rust clients.

**Upgrade notes.** A custom `BlobStore` implements `delete`. Apps that erased
accounts by deleting from `sync_*` tables call `eraseScopeValue` instead.
Apps that sniffed image types on their own blob route read the stored type.
Upgrade all 12 npm packages and 6 crates together. No schema bump, storage
migration, or wire change is required.

## 0.34.0 release notes

0.34.0 adds public server API for remote operations, so a patch number would
hide the surface. SSP2 stays at wire version 3, the server storage layout does
not change, and every package and crate ships together.

Server:

- `D1ServerStorage.latestScopedChangeSeq` passes the scope values as one JSON
  array through `json_each`. The 0.33.0 statement built one compound SELECT
  term per value, and D1 allows 5, so a sqlite-lane bootstrap over 6 or more
  values of a subscription's first scope variable answered
  `500 sync.internal_error`. `SqliteServerStorage` uses the same statement. A
  Miniflare test bootstraps over 9 values.
- `handleRemoteOperation`, `createSyncularHono({ operations })`, and
  `RealtimeDOConfig.operations` accept a `RemoteOperationResolver` beside a
  `RemoteOperationRegistry` (REMOTE.md §5.1). The resolver runs once per
  request after the client-ID checks and returns the registry, the commit
  actor, and the scope resolver the request runs with. On Workers it runs on
  the partition FIFO, so the command's commit fans out without a manual wake.
- A `ValidationRejection` thrown by a command's `authorize` or `run`, or by
  the resolver, reaches the client as a non-retryable error with its host code
  and message (REMOTE.md §3, §7). No command outcome is stored. Any other
  exception stays `operation.execution_failed`.

Clients:

- SPEC §1.8 lists the closed `causeKind` vocabulary of the browser and native
  transports. A browser app detects a missing connection from
  `sync.transport_failed` with `details.causeKind` `network` or `timeout`; a
  native app from `transport.failed` with `connect` or `tls`, or from
  `transport.timeout`. The browser troubleshooting page no longer documents the
  removed `path` and `causeMessage` details.

Rust:

- `syncular-client` applies the frames and blocks of one response as
  savepoints of one coalesced apply transaction of at most 1,024 rows (SPEC
  §1.4 rule 4, now a MAY). A response with 70 one-row sections commits once
  instead of 70 times; on sqlite-wasm over OPFS each commit cost about 5 ms.
  Every frame keeps its own savepoint and revision, change batches and the
  realtime ack follow the COMMIT, and a failed COMMIT rolls the coalesced
  frames back, restores the in-memory state, publishes nothing, and fails the
  round with `storage.failed`. The TypeScript client keeps one transaction
  per frame; observers see the same change batches from both cores.

**Upgrade notes.** Apps that patched `latestScopedChangeSeq` drop the patch.
Upgrade all 12 npm packages and 6 crates together and rebuild native
applications. No schema bump, storage migration, or wire change is required.

## 0.33.0 release notes

0.33.0 adds public API to the Workers adapter, the native bridges, and the
Rust client's target list, so a patch number would hide the surface. SSP2
stays at wire version 3, the server storage layout does not change, and
every package and crate ships together.

Cloudflare Workers:

- `R2SegmentStore(env.BUCKET)` and `R2BlobStore(env.BUCKET)` (from
  `@syncular/server-workers`) store segments and blobs over an R2 binding.
  They use the key layout of `S3SegmentStore` and `S3BlobStore`, need no S3
  credentials, and run under `wrangler dev --local`. They have no presign
  methods; the sync route serves their objects inline. The S3 and R2 stores
  share one bucket-generic implementation (`BucketSegmentStore`,
  `BucketBlobStore` over the `ObjectBucket` seam).
- Two concurrent uploads of one blob store it once and count it once in
  `stats()` on S3 and R2. Each upload previously overwrote the object and
  its first `createdAtMs` and bumped the counters.
- `RealtimeDOConfig.operations` registers remote queries and commands on the
  partition's Durable Object, and `createWorkersFetchHandler` forwards
  `POST /operations` there whenever a `realtime` or `coordinator` namespace
  is configured. A command applies on the partition FIFO and its commit
  reaches the partition's sockets as a delta. Commands previously ran in the
  Worker beside the FIFO. A Worker config that still passes `operations`
  next to a namespace fails each `/operations` request with an error naming
  `RealtimeDOConfig.operations`.
- After a hibernation wake the Durable Object rebuilds the session of every
  socket in `getWebSockets()` before its first serialized event. A socket
  that stayed quiet through the hibernation had no session, received no
  deltas, and fell back to its poll. The `/__syncular_realtime/wake` path
  now runs on the partition FIFO.

Server:

- An HTTP pull that changes a client's persisted subscription list
  re-registers that client's open sockets on the hub that served the pull
  (SPEC §8.1). `RealtimeNotifier` gains the optional
  `notifySubscriptions(partition, clientId)`, and
  `composeRealtimeNotifiers` forwards it.
- Inline blob downloads answer `Content-Type: application/octet-stream`
  whatever media type the upload declared (SPEC §5.9.5). A blob stored as
  `application/json` was indistinguishable from the signed-URL envelope.
- `RealtimeHub.requestContextFor` builds the round context from the whole
  hub config, so a config field cannot be dropped from socket and
  hub-served HTTP rounds.

Clients:

- `subscribe` with the id and intent of a `revoked` subscription re-arms
  it: cursor `-1`, no bootstrap state, no effective scopes, and a sync
  request (SPEC §3.3). A `failed` subscription stays failed. Both cores
  implement it; the conformance scenario
  `scopes/re-subscribe-rearms-a-revoked-subscription` runs it on each.
- Concurrent `syncUntilIdle()` calls on a direct `SyncClient` no longer
  fail with `sync.invalid_request`. A call during a drive waits for it and
  runs one follow-up drive that every caller arriving during the same drive
  with the same budget shares (SPEC §8.4). `sync()` still rejects a
  concurrent `sync()`.
- `installSyncScheduler` is typed against `statusSnapshot()` and
  `securityLifecycle()` and accepts a `SyncClient` without a cast; its
  install-time catch-up runs.
- The worker host keeps its auto-sync flag set until the queued round
  starts, so a burst of subscription wake-ups queues one round.
- The browser blob transport reads a download body once. An inline blob
  served as JSON without a `url` returns its bytes instead of failing with
  `Body already used`.
- `@syncular/tauri` and the React Native bridge add `uploadBlob(bytes,
  { mediaType?, name? })` and `fetchBlob(ref)`.

Rust:

- `syncular-client` builds for `wasm32-unknown-unknown`, with and without
  `e2ee` and `crdt-yjs`. Wall-clock reads go through `Date.now()` on that
  target, and the crate enables the JS backends of uuid and getrandom. A
  transport `round_deadline` fails the round with `sync.invalid_request`
  there, because the target has no `Instant`. CI checks the target.
- The remote client encodes integers inside ±(2^53−1) as
  `{"t":"number"}` and only larger magnitudes as `{"t":"integer"}`
  (REMOTE.md §4), so a TypeScript command callback receives a number.

`@syncular/server-hono` requires hono `^4.13.11` (GHSA-5r4p-p66f-jhc7), and the
repository's Vite toolchain moves to 8.1.6 for the reported launch-editor and
dev-server advisories. The repository lockfiles pin rustls-webpki 0.103.16 and
webpki-roots 1.0.10 (RUSTSEC-2026-0382, RUSTSEC-2026-0381); applications that
depend on the crates run `cargo update -p rustls-webpki -p webpki-roots`.

**Upgrade notes.** Move a `RemoteOperationRegistry` from the Worker's
`createWorkersFetchHandler` config to `RealtimeDOConfig.operations`. Code
that relied on the stored media type in a blob download's `Content-Type`
reads it from the `BLOB_REF` instead. The browser bundle caps rise to
158,800 bytes for the client and 176,000 bytes for the worker. Upgrade all 12
npm packages and 6 crates together and rebuild native applications. No schema bump, storage
migration, or wire change is required.

## 0.32.1 release notes

The browser client, `registerRemoteCommand`, and `seedMutations` accept
`integer` and `boolean` primary keys (SPEC §2.4). `mutate`, `patch`, delete,
and remote upserts render the key as its rowId, and local lookups bind the
typed value. An integer or boolean rowId that is not the key's canonical
string form names no row in both cores, so `patch('counters', '042', …)`
fails with `sync.row_missing`. The Rust core types the primary key of a patch
from its rowId.

React Native dispatches core events. The iOS and Android modules deliver each
FFI event as a JSON string, which the bridge now parses before dispatch;
change, progress, sync-intent, diagnostics, and presence listeners previously
never fired. Presence events from the FFI and the Tauri plugin carry the
`scopeKey` of the fanout, so `onPresence` listeners receive the key.

Server fixes:

- The column-version conflict check never marks the primary key (§6.2), so a
  crdt-only patch against a row without column versions merges cleanly.
- Reference enforcement judges each row by its final write in the commit
  (§6.11). A row inserted and deleted in one commit is not checked for a
  missing parent, a parent deleted and re-inserted keeps its children,
  `SET NULL` children no longer cascade into their own children, and integer
  parent keys find their children.
- A replay of a reused `clientCommitId` from a client on an older schema that
  no longer carries the conflicting operation answers `sync.invalid_request`
  with `details.clientCommitId` and `details.opIndex` instead of an internal
  error.
- Socket sync rounds keep wire version 3, an ack persists the acknowledged
  cursor instead of a delta cursor the client has not acknowledged, and a
  catch-up wake clears once the ack reaches the woken sequence. WebSocket and
  Durable Object rounds run the configured `reactionPlanner`, `checkpoints`,
  and `mapError`. The Durable Object forwards `onError` and `mapError` to
  admin requests and does not rehydrate a socket that already closed.
- The D1 adapter reads no stale tombstone when one commit deletes and
  re-inserts a row, and its scans order rowIds by UTF-16 code unit instead of
  the runtime locale.

Codec and crypto: both cores require `PUSH_RESULT_DETAILS` to follow its
`PUSH_RESULT` directly, and the Rust decoder validates the details object as
the TypeScript decoder does. Both cores refuse a presence error outside
`presence.too_large` and `presence.forbidden`, a leave fanout whose `doc` is
not null, and a client publish without `doc`; three new realtime vectors pin
these cases. Key wrap refuses keys and nonces of the wrong length and, in
Rust, a non-contributory X25519 shared secret. A decrypted `blob_ref` must
parse as JSON, and the Rust core keeps encrypted integers and
`blob_ref.byteLength` within the safe-integer range.

Client fixes: `activateSecurity` raises the startup sync intent for retained
rows and pending evictions as construction does, the client no longer retains
every settled protected task, the worker transfers `querySnapshot` byte
columns, and the Rust core ignores realtime frames during security preflight.
`useWindow` releases the previous base's claims when its base changes, and
`useDiagnostics` never returns the snapshot of a previous request.

Typegen: SYQL scope proofs treat an identifier ending in `or` as an identifier
and match scope columns only as whole identifiers. The Swift, Kotlin, and Dart
row accessors and the Swift memberwise initializer use the declared type of
encrypted columns.

The repository lockfiles pin rustls 0.23.46, which fixes RUSTSEC-2026-0346
through RUSTSEC-2026-0349. Applications that depend on the crates run
`cargo update -p rustls` to pick up the same version. The browser bundle caps
rise to 158,400 bytes for the client and 175,400 bytes for the worker. Upgrade all 12 npm packages and 6 crates together and rebuild
native applications. No schema bump or wire change is required.

## 0.32.0 release notes

The admin console mounts with one option. Pass `admin: { authorize,
authorizeActions? }` to `createSyncularHono` or `createWorkersFetchHandler`.
On Hono the option creates the console's event ring (`ringCapacity`, default
1000) and composes it into `config.events` and, through the new
`RealtimeHub.addEventSink`, into the realtime hub, so socket rounds reach the
console. Every Workers Durable Object keeps the ring, sized by
`RealtimeDOConfig.adminRingCapacity`, and serves the admin requests the Worker
forwards. A request without `?partition=` uses the deployment's only
partition; with several it answers `sync.invalid_request` with
`details.parameter: 'partition'` after the fleet guard ran.

Breaking changes for hosts that mounted the console by hand:

- `createSyncularAdminRoutes` is internal to the adapters. Use the `admin`
  option.
- `authorizeWrite` is `authorizeActions`, and `GET /admin/info` reports
  `actions` instead of `writes`. `/info` also reports the resolved
  `partition`.
- `defaultPartition` and the Durable Object's `admin` setting are removed.
- Admin errors go to `config.onError` and `config.mapError`.
- `SyncularAdmin.segmentStats` and `blobStats` are replaced by `stats`, and
  the optional `ServerStorage.getRowScopes` is removed; `inspectRow` reads
  the whole row. `listClients` and `partitionsOverview` return pages with
  totals.

The console is a delivery and failure debugger. `SyncularAdmin` adds
`search` (one pasted client, actor, row, commit, or client commit id),
`actors` (devices grouped by person with open sockets), `tableCounts`,
`listRows`, `rowDelivery` (the trace verdict of every client for one row),
`findWrite` (stored outcomes of a client commit id), `traceRow`, `errors`,
`commitDetail`, and the operator actions `retryReaction`, `prune`, and
`revokeLease`. Storage gains the optional reads `getCommit`,
`listRowChanges`, `listRows`, `countRows`, and `listPushResults` on SQLite,
PostgreSQL, and D1; a custom storage without them makes the corresponding
admin read fail loudly.

Admin reads are scoped to the authorized partition, including the event tail,
the SSE stream, and client pages, and the fleet list calls the guard with an
empty partition. The row inspector answers `sync.unknown_table` for a table
outside the schema.

Server events: request failures carry the client id and count toward it, and
`errors().byClient` lists every failing client. A first sync round without a
`logEpoch` reports the request outcome `epoch_acquired`; `reset` remains for
a real epoch mismatch.

SYQL lowering rewrites bare select-alias references in the outer `ORDER BY`
and `GROUP BY` under camelCase naming, so `next_est` resolves to the renamed
`nextEst`.

SSP2 stays at wire version 3, and the Rust crates have no code changes.
Upgrade all 12 npm packages and 6 crates together. No schema bump or wire
change is required.

## 0.31.0 release notes

Both cores validate mutation values against the declared schema before they
record anything. A wrong column type, an absent required column, a non-finite
float, or a malformed `{"$bytes": hex}` envelope fails with
`sync.invalid_request` and leaves queued intent, optimistic rows, and the local
revision untouched. A commit an earlier version persisted with such a value is
recovered at startup and at the schema reset or recreation boundary with
`sync.outbox_incompatible` and `details.reason = "invalid_stored_values"`, and
later valid commits survive and drain. Previously acknowledged bytes lost by
the old decoder cannot be reconstructed.

Snapshot reads return statements, window coverage, subscription catch-up, and
commit delivery status under one local revision. The browser core exposes
`querySnapshot` and `snapshotRead`, the Rust core exposes `snapshot_read`, and
native file-backed reads use the independent SQLite sidecar. Corrupt revision
markers, invalid SQLite metadata types, contradictory outcomes, malformed stored
operations, and invalid subscription scopes fail with `sync.local_corrupt`, and
the Tauri plugin routes its snapshot command to that shared read path.

Compatibility work for hosts:

- Bun and Node server hosts opt into image construction with
  `sqliteImageBuilder: buildSqliteImage` in the server config. The neutral server
  entry no longer pulls `bun:sqlite` into Worker bundles. Import the builder
  from `@syncular/server/sqlite`; its runtime export conditions select the Bun
  or Node implementation. Without a builder the host keeps rows delivery and
  reuses matching stored images.
- Rust `mutate` and `patch` return `ClientError { code, message, details,
  retryable }` instead of a string, and `SyncOutcome` adds
  `BudgetExhausted(SyncReport)`. `syncUntilIdle` returns the aggregate report with
  `budgetExhausted: true` when a round budget runs out.
- Client limits add `maxPushCommitsPerRequest`, `maxPushOperationsPerRequest`
  (default 500), and `maxPushRequestBytes`. The operation cap now applies to
  the first commit as well as subsequent commits. Commits are never split. A
  first commit over the operation or byte budget raises the typed
  `client.push_request_too_large` and stays queued.
- The native transport policy denies HTTP and WebSocket handshake redirects
  by default. Credential-bearing requests remain refused under `Follow`.
  Optional request and round deadlines report `transport.timeout`; optional
  HTTP request and decoded-response byte limits report typed capacity errors.
  Deadlines and byte limits remain unbounded by default. Byte limits do not
  cap WebSocket buffers; the round deadline covers socket send and wait.
- Host adapters can register a synchronous `mapError` hook that maps unexpected
  adapter exceptions to catalog errors with structured details.

Opening a replica with a schema marker newer than the requested version fails
with `client.schema_downgrade` before any bookkeeping write. Overlay replay
failures roll back their local apply boundary and preserve durable intent.
Native authoring preserves classified SQLite storage failures, including
retryable `client.storage_busy`. Snapshot reads preserve storage failure codes.
Removed-table upserts survive replay until atomic send-time rejection;
removed-table deletes reach ordinary server validation.

The D1 storage adapter updates client records in place and skips unchanged
scope-index writes while preserving both activity timestamps. Clients must not
reuse a `clientCommitId` for changed intent, including after a persisted result
is pruned. The existing ID-based retry contract is unchanged; encrypted retries
can carry fresh ciphertext.

JavaScript dev tooling is updated for the reported advisories (`tinypool`
2.1.2), `yrs` moves to 0.28, and the Tauri crates move to 2.12.

SSP2 stays at wire version 3. Upgrade all 12 npm packages and 6 crates together
and rebuild native applications. No schema bump or wire change is required.

## 0.30.16 release notes

Authority snapshots are an explicit bundle opt-in. Import `defineAuthorityReads`
from `@syncular/client/authority`; authority-enabled worker entries call
`startSyncWorker({ createAuthorityReads: defineAuthorityReads })`. Declared
reads without the injected factory fail before storage opens. Ordinary workers
retain no authority reader and instantiate no policy. No dynamic import or
capability fallback is used.

Native callers import `createTauriAuthoritySyncClient` from
`@syncular/tauri/authority` to include the snapshot method and reply decoder.
Ordinary Tauri bridges exclude them. The 0.30.15 accepted-base, scope coverage,
preflight and independent Rust ceiling semantics remain unchanged.
Upgrade all 12 npm packages and 6 crates together and rebuild native applications.
No schema bump or wire change is required. Benchmark and bundle caps are unchanged.

## 0.30.15 release notes

`authoritySnapshot()` reads a creation-time `defineAuthorityReads` policy during
security preflight. It returns complete accepted base rows, server versions,
local revision, local-intent identifiers and persisted scope coverage from one
SQLite snapshot. Pending and protected ACK intent never substitutes for the
accepted base. Missing coverage, partial bootstrap and scope loss remain explicit.
The API accepts no runtime read parameters or SQL and changes no lifecycle,
keyring, subscription, transport or data.

Tauri enforces schema columns in Rust and requires a native
`SyncularConfig.authority_columns` ceiling. Forged IPC cannot expand it.
Ordinary queries and writes remain closed. Upgrade all 12 npm packages and
6 crates together and rebuild native applications. No schema bump or wire
change is required. Benchmark and bundle caps remain unchanged. Application
admission still validates its complete authority chain against independent
accepted evidence before activation.

## 0.30.14 release notes

Protected ACK and failed-intent reconciliation now selects only the rows or
tables affected by an import. Empty unrelated bootstraps leave acknowledged
rows untouched. Each import restores its affected bases once and replays intent
before publishing its committed observation. ACK-only missing rows hydrate from
the protected intent once. Matching delivery, sparse writes, unique conflicts,
restart and revocation keep their existing semantics.

First-epoch acquisition persists the epoch and schedules an epoch-bound round
without raising `upgrading`, dropping tables or resetting subscriptions. Local
outbox rows remain visible. A differing stored epoch still performs the existing
replica reset and bootstrap.

Upgrade all 12 npm packages and 6 crates together and rebuild native applications.
No schema bump, generated-schema change or application workaround is required.
SSP2 stays at wire version 3. Keep existing runtime and render budgets.

## 0.30.13 release notes

Both cores expose a non-persisted transport gate. Tauri accepts
`transportEnabled: false` atomically at create and exposes
`setTransportEnabled(enabled)` plus the browser-parity `setOffline(offline)`.
Security activation opens authorized local reads and commits while the gate stays
closed. New sync, realtime, presence and uncached blob network work returns
`sync.offline`; cached blobs and staged uploads remain available locally.
Automatic scheduling consumes no network intent until resume emits one wake.

A captured round retains its ordinary atomic apply and revocation checks after
closure. The owner releases realtime after it settles, drops unsent controls and
starts no follow-up. Delayed transport leaves local commands available. Fresh
headers precede resume; queued commits flush FIFO and pull their own images.
Each new client starts with an open gate unless the app explicitly closes it at
create. Header replacement, security activation and owner rounds do not reopen it.

Upgrade all 12 npm packages and 6 native crates together and rebuild the native
application. Pass `transportEnabled: false` on every secure offline cold start;
keep `auto_sync: true`. No schema bump or generated-schema change is required.
SSP2 stays at wire version 3. The browser own-code budget remains 148 KiB.

## 0.30.12 release notes

Applied and cached push acknowledgements now drain the send queue while retaining
protected local intent until the same row's server image arrives at the acknowledged
commit sequence or later. Empty pulls and restart preserve this intent. Later
edits stack above it. Both client cores retire the intent atomically with row delivery
or a completed covering bootstrap. Revocation and security purge remove affected
aggregates; window eviction removes the evicted row's intent.

An acknowledgement requests an immediate follow-up pull without depending on
realtime notification of the originating client. A server whose pull maximum falls
behind its own accepted push returns `sync.storage_stale_read`. The accepted push
remains durable and an identical retry receives its cached outcome after the host
restores read freshness. Sync storage and authorization require uncached reads;
Cloudflare Hyperdrive bindings must disable query caching.

Upgrade all npm packages and native crates together and rebuild the native application.
No application schema bump or generated-schema change is required. Existing replicas
add protected bookkeeping on open. SSP2 remains at wire version 3. Applied outcomes
confirm server acceptance; they do not prove that every subscription has received its
row image. The browser own-code bundle budget remains 148 KiB.

## 0.30.11 release notes

A retained full insert no longer violates a local secondary unique index when
another primary key holds the same key. Both cores keep the intended row in the
protected journal and preserve the authorized server winner in physical tables.
`retainedRows[].uniqueConflicts` identifies each matching index, its columns,
the competing row ID, decoded server row and current version. SQLite equality
preserves composite keys, affinity and NULL semantics.

Take-server discards the retained intent. Keep-mine explicitly patches the
competing ID at its current version; edit can submit a free unique key. Both
replacement paths link the original outcome through `superseded`. Restart
preserves the evidence. Revocation and security purge remove retained intent,
its operation envelope and row-bearing results; static outcome history remains.
Existing browser replicas migrate their protected bookkeeping on open.

Bun SQLite clients against SQLite and PGlite servers, Chromium worker OPFS,
Rust conformance and the real Tauri native transport cover distinct-ID races,
restart and explicit resolution. SSP2 remains at wire version 3. Adopters update
all npm packages and native crates to 0.30.11 and read `uniqueConflicts` in their
recovery UI. No application schema bump or generated-schema change is required. The browser
own-code bundle remains within its unchanged 148 KiB limit.

Schema bumps now prune registrations whose scope variables, pattern prefixes or
mapped columns changed, together with their windows and pending evictions.
Compatible registrations survive and re-bootstrap; same-version opens retain
cursors. The SDK never translates old scope values. Apps register their current
subscriptions after open. An existing pre-0.30.11 replica lacks declaration
metadata and re-registers on its next bump.

The browser worker releases OPFS access handles on close and page teardown.
A worker-owned directory Web Lock keeps the next opener behind the physical
handle holder. Chromium covers bootstrap reload, schema-bump reload, double
reload and live two-tab handover.

The Rust overlay rebuilds only changed tables and their FTS indexes. A
100,000-row unchanged catalogue regression records zero catalogue copies.
The isolated debug probe measures 0.069 ms at 100,000 unchanged rows and
0.068 ms at 200,000, over 30 base/ack/rebuild rounds; see `bench/RESULTS.md`.
Tauri prepares rounds on the owner, runs uploads, request exchange and segment
fetches on a separate I/O executor, then applies on the owner. Local mutations
and queries remain available while replies are pending; later commits enter the
next round. Existing version checks and event-driven retry scheduling remain.
Rebuild the native application with `tauri-plugin-syncular` 0.30.11 to receive
these changes. The web worker has the same in-flight local-write guarantee.

## 0.30.10 release notes

Both client cores reject a sparse patch without an existing local row at author
time with `sync.row_missing`. A mixed batch enqueues and applies no operation
when any sparse patch lacks its base.

A retained sparse conflict whose server base disappears keeps its operation and
conflict evidence without creating a local row from the saved before-image.
Full-row retained creations still remain visible. Scope revocation and security
purge remove retained aggregates.

SQLite, PGlite, Chromium worker, Rust and Tauri checks cover the missing-base
contract. SSP2 remains at wire version 3.

## 0.30.9 release notes

Mutation batches accept sparse patches alongside full upserts and deletes.
Both client cores apply and queue the whole aggregate atomically. Omitted
encrypted columns remain byte-identical and require no encryption keys.

The explicit `retainFailedCommits` policy preserves rejected or conflicting
local aggregates across incoming server changes and process restart. Outcomes
expose intended rows and the latest server base. Take-server restores that base;
keep-local and edit link a replacement commit. Scope revocation and local
security purge remove retained aggregates. The default policy retains the
existing rollback behavior.

Bun, worker RPC, Chromium OPFS, Rust and Tauri bridge checks cover the new
surface. SSP2 remains at wire version 3.

## 0.30.8 unpublished tag

v0.30.8 tagged, not published; superseded by 0.30.9. The cancelled release
published no npm packages or Rust crates. The remote tag remains unchanged.

## 0.30.7 release notes

SQLite transaction cleanup retains the first storage failure when rollback also
fails. Browser, Bun and Node clients reconcile nested transaction state; native
imports preserve numeric SQLite evidence through their internal storage paths.
`SQLITE_FULL` reports non-retryable `client.storage_full` with
`details.sqliteCode` and `details.sqliteMessage`. A rollback failure remains in
`details.rollbackFailure`. Failed-round diagnostics use the local storage code.
SQLite server and PGlite cleanup also preserve the original exception.

Page-limited image imports and injected commit failures recover on the same
connection after capacity returns. The shared TS/Rust conformance scenario pins
storage-full import failure, numeric evidence, progress and recovery. SSP2 stays
at wire version 3; every package and crate ships together.

## 0.30.6 release notes

0.30.6 adds an optional `schemaWindow` to the reference server. Hosts pass current
and reviewed prior compiled schemas newest first. Storage and validation use the
current schema; old clients use their own row codec for pushes, pulls, conflicts,
rows segments, SQLite images and realtime. Structural incompatibilities refuse
the window. Hosts shorten it across semantic or authorization changes.

Schema-floor stops preserve reactive local reads, including newly mounted
queries. Leadership and security gates retain their read restrictions. SSP2
stays at wire version 3; every package and crate ships together.

Host transport headers reach segment downloads on web and Tauri. Segment HTTP
failures retain their status and static codes, CORS preflight authorizes host
headers, and calls against closed worker/native clients report `client.closed`.
Injected transport fault identities remain intact across both core pairings.

## 0.30.5 release notes

0.30.5 is a patch release for `tauri-plugin-syncular`, `@syncular/tauri` and
the multi-tab leader of `@syncular/client`.
SSP2 stays at wire version 3, and every package and crate ships together.

- **The Tauri plugin opens one named database per actor
  (SYNCULAR-TAURI-ACTOR-REPLICA-001).** The server binds a client id to the
  first actor that syncs with it, and the plugin opened its one `db_path` for
  every actor, so a second person signing in on the same installation was
  refused with `sync.invalid_client_id`. `SyncularConfig.database_dir` and
  `TauriSyncClientConfig.database` now open `<database_dir>/<database>.db`.
  A name is 1 to 128 ASCII letters, digits, `-`, `_` or `.`, starts with a
  letter or digit, and contains no `..`. The snapshot reader is bound to the
  database of the last successful `create` and stops on `shutdown`.
- **The webview no longer supplies a database path.** The plugin used to
  forward a `create.dbPath` from the webview to the native core. It now refuses
  it with `sync.invalid_request`; paths come only from `SyncularConfig`.
- **A closed leader tab posts no late answer.** A follower call that the leader
  tab's worker settled after the tab closed its `LeaderBridge`, for example on
  sign-out, posted the answer on the closed BroadcastChannel; the browser threw
  an uncaught `InvalidStateError`. The bridge now drops the answer; the
  follower already rejects calls in flight when its leader goes away.

## 0.30.4 release notes

0.30.4 is a patch release for `SqliteServerStorage` and
`PostgresServerStorage`. SSP2 stays at wire version 3, there are no public API
changes, and every package and crate ships together.

- **A schema migration fences writers of the previous schema.** The migration
  transaction now raises the writer fence (RFC 0007) of every partition in
  `sync_partitions` to the new schema version, never lowering one. A server
  process still running the previous schema had its pushes refused by the
  serve gate, but a host's server-side write through `storage.begin()` and
  `appendCommit` reads no gate and appended payloads in the previous layout
  between the migration and the replacement of that process. That append now
  fails with `sync.storage.writer_fence_rejected`. A partition created after
  the migration has no fence; D1 is unchanged, because it checks the published
  schema in the batch of every commit.

## 0.30.3 release notes

0.30.3 is a patch release for `PostgresServerStorage`. SSP2 stays at wire
version 3, no public API changes, and every package and crate ships together.

- **A commit of any size appends on PostgreSQL (SYNCULAR-PG-BIND-LIMIT-001).**
  Since 0.26.5 (`3266edf1`) the storage appended all of a commit's changes,
  their inverted scope entries, and their delete tombstones in one
  writable-CTE statement with 7 bound parameters per change. The Bind message
  carries the parameter count in 16 bits, so a commit above about 9,360
  changes failed on PostgreSQL (`bind message has 32835 parameter formats but
  0 parameters`, 08P01) and silently corrupted PGlite 0.5 state above 32,767
  parameters. The storage now runs the same chain for each 4,096 changes
  (28,674 parameters) inside the commit's transaction, under the same
  `commit_seq`, with the commit-global `idx`; a row deleted in two chunks keeps
  one tombstone at that `commit_seq`. A 72,016-change seed stores identical
  commit windows, tombstones and rows on SQLite, PGlite and PostgreSQL 18; the
  real-PostgreSQL case runs in CI. A 150,015-change commit appends in 1.48 s
  on PostgreSQL 18 (local Docker, 37 statements). The other dynamic lists in
  the PostgreSQL and D1 storages are bounded by the schema's table count or
  the reaction registry; D1 already refuses statements above its 100-parameter
  cap.

## 0.30.2 release notes

0.30.2 is a patch release for the TypeScript reactive store, which the web,
worker, Tauri, and React Native hosts share. SSP2 stays at wire version 3, the
server and the Rust core do not change, and every package and crate ships
together.

- **A rejected window claim is claimed again (SYNCULAR-CLAIM-STICKY-001).** A
  query entry kept a rejected `setWindowClaim` and failed every read with it
  until its last subscriber left. 0.30.0 claimed again only when a leader
  served the tab again, so a claim rejected for another reason (a transport
  failure, a server refusal) left a long-lived reader in `error` for the life
  of the tab. The store now also claims again on a committed row change of one
  of the entry's dependency tables, once per sync attempt (the client's §7.6
  retry schedule paces it), and on `refresh()` (SPEC §7.7). A window-only
  change batch does not claim again, because a failed window edit can produce
  one.

## 0.30.1 release notes

0.30.1 is a patch release for the TypeScript browser client's multi-tab
replica. SSP2 stays at wire version 3, there are no public API changes, and
every package and crate ships together.

- **A promoted tab runs the calls it queued during the handover.** When the
  leader released the Web Lock, the follower that won it unbound its link,
  queued new calls for the next leader, and then closed the link to install
  its own core, which rejected those calls with `client.worker_failed` ("the
  follower link was closed"). The tab's live queries kept that rejection as
  their coverage-claim error and never read again. `__becomeLeader` now hands
  the queued calls to the new core.
- **A rejected coverage claim is claimed again when a leader serves the tab.**
  0.30.0 claimed again only when a query left `blocked`. The reactive store
  now claims again for every live query with a claim error whenever the tab
  becomes the leader or binds to a leader, which also covers claims rejected
  during a handover or against a leader of another build. A claim rejected for
  any other reason still keeps its error until the last subscriber leaves.

A Diego browser check holds the Web Lock in a tab that answers nothing, and
in a tab that answers like 0.29.1, then closes it. On 0.30.0 the second tab
showed its notice and never loaded after promotion; on 0.30.1 it loads.

## 0.30.0 release notes

0.30.0 is a minor release for the TypeScript browser client's multi-tab
replica: `LeadershipState` and `SyncAvailability` gain a blocked reason, and
the leader/follower messages gain fields. SSP2 stays at wire version 3, and the
server, the Rust core and the Tauri plugin do not change. Upgrade Syncular
packages and crates together.

- **A busy leader no longer fails its followers' calls
  (SYNCULAR-FOLLOWER-CALL-DEADLINE-001).** Each forwarded call carried its own
  `followerCallTimeoutMs` deadline. The leader's core runs `setWindow` after
  the sync round in progress, so a follower that opened a new window during a
  long bootstrap download got `client.follower_timeout` after 10 s although
  the leader answered every probe; a retained window then never registered
  and the page waited for its rows without end. A forwarded call now has no
  deadline. It rejects with `client.follower_timeout` when the link blocks,
  with the new `client.leader_handover` when another leader announces or the
  tab promotes, and with `client.worker_failed` when the handle closes. Calls
  queued while no leader is bound keep their deadline.
- **Tabs of different builds never serve each other
  (SYNCULAR-MULTI-TAB-VERSION-001).** A leader served every follower of the
  origin, so a tab opened before a deploy kept serving tabs with a newer
  schema and client. Every `hello`, `req` and `announce` now carries
  `MULTI_TAB_PROTOCOL_VERSION` (1) and the schema version. A follower whose
  leader differs becomes `blocked` with reason `leader-incompatible`, code
  `client.leader_incompatible` and `leader: 'older' | 'newer'`, and sends it
  nothing. A leader that hears a `hello` from a newer tab closes its core and
  releases the Web Lock, so the newer tab promotes; the former leader stays
  blocked with `leader: 'newer'`. A leader answers a request with another
  identity with a `client.leader_incompatible` error. `SyncAvailability`
  reports `leader-incompatible` with the same `leader` field.
- **Live queries recover with the leader link.** A coverage claim that failed
  while the link was blocked stayed as the query's error after the link
  recovered. The reactive store now claims it again when the query leaves
  `blocked`, and re-applies every claimed window group when the tab becomes a
  follower or the leader again.
- **A follower that fails its security preflight releases the lock queue.**
  `createSyncClientHandle` with `securityPreflight: true` threw when the
  follower's preflight call failed but left the handle waiting for the Web
  Lock, so it later promoted into a database nobody held. It now closes the
  handle before it rethrows.

**Upgrade notes.** Tabs running 0.29.1 or older send no identity and count as
older: a 0.30.0 tab next to such a leader stays blocked with `leader:
'older'` until the older tab reloads or closes. Render `leader-incompatible`
next to `leader-unreachable`, and drop code that retried
`client.follower_timeout` on calls against a live leader.

## 0.29.1 release notes

0.29.1 is a patch release for `@syncular/server-hono` on Cloudflare Workers.
SSP2 stays at wire version 3, no public API changes, and every package and
crate ships together.

- **Streamed segments are encoded once on Workers
  (SYNCULAR-WORKERS-SEGMENT-ENCODING-001).** For a segment above
  `SEGMENT_STREAM_THRESHOLD_BYTES` the segment route gzips the body with
  `CompressionStream` and declares `Content-Encoding: gzip`. workerd encodes
  every response that declares `Content-Encoding` unless the body is marked
  `encodeBody: 'manual'`, so a Workers client received gzip inside gzip and
  failed §5.1 content-address verification. The route now sets
  `encodeBody: 'manual'` on every body it encodes, buffered or streamed; other
  runtimes ignore the member. SPEC §5.8 states the rule. A workerd test
  (Miniflare) serves a 16 MiB + 4 KiB segment through
  `createWorkersFetchHandler` and verifies its content address after one
  client decode; without the fix one decode yields 123,073 gzip bytes. No
  other Syncular response sets `Content-Encoding`.

**Upgrade notes.** Remove a host wrapper that re-marked segment responses as
`encodeBody: 'manual'`; it is now redundant.

## 0.29.0 release notes

0.29.0 is a minor release: SYQL accepts a new statement shape and typegen
changes the SQL it emits for every FTS join, so a patch number would hide the
surface. SSP2 stays at wire version 3, the server does not change, and every
package and crate ships together. Regenerate queries to pick up both changes.

- **FTS joins read source ids through the mapping table
  (SYNCULAR-FTS-SOURCE-ID-001).** A query that read
  `fts._syncular_source_id` made FTS5 fetch the content row of every match.
  Typegen now joins each FTS relation that `FROM` or an inner `JOIN`
  introduces to `_syncular_fts_<projection>` on the projection rowid and reads
  `source_id` there (SYQL §15). The authored SQL keeps its types, identity, and
  coverage; SQLite prepares the lowered statement and must return the same
  result names. SPEC now names the mapping table both client cores already
  kept. The bytecode of the lowered form carries no read of the projection's
  source-id column, and on 50,000 matches it took 53.9 ms against 73.6 ms
  (Bun 1.4.0, macOS arm64). The conformance scenario
  `observation/fts-source-id-mapping` pins the mapping invariant, identical
  rows, and the absent column read on both cores.
- **Bounded ranked top-N (SYNCULAR-SYQL-TOPN-001).** A top-level CTE body may
  end in `LIMIT <n>` when its identity is proven and its `ORDER BY` ends with
  that identity; any other nested `LIMIT` still fails with
  `SYQL6003_NONDETERMINISTIC_SQL` (SYQL §14.3). The total order makes the kept
  rows a function of the database state. §14.3 now names the cost of the
  unbounded `MATERIALIZED` form: it sorts every candidate and measured about
  30 % slower than the plain form on narrow rows.

**Upgrade notes.** Regenerate queries. Code that read `analysis.sql` or a
statement's `sql` from typegen output sees the lowered FTS join; the authored
text stays in `sourceSql`.

## 0.28.0 release notes

0.28.0 is a minor release: it adds public client surface to failed sync
progress and to `SyncRoundFailedError`, and it changes Rust retry scheduling,
so a patch number would hide the surface. SSP2 stays at wire version 3, the
server does not change, and every package and crate ships together.

- **A failed-round query error says whether a retry follows
  (SYNCULAR-ROUND-FAILURE-RETRY-001).** `SyncRoundFailedError` passed
  `retryable = false` to `ClientSyncError` for every failure and carried no
  retry timing, so an application could not tell a failure the client retries
  from a final one. Failed sync progress now carries `retryDelayMs` when the
  round scheduled a background retry intent, in both cores (§7.6): 250 ms
  after the first consecutive retryable failure, doubling up to 30,000 ms.
  `SyncRoundFailedError` exposes `retryable` (true exactly when that delay is
  present) and `retryDelayMs` (§7.5). The field is a delay because the host
  scheduler owns the timer; an absolute time would claim a deadline the core
  does not control and would cross worker and native clocks.
- **The Rust core re-pulls after a segment content-address mismatch.** §5.1
  requires the client to discard the segment and re-pull. The TypeScript core
  scheduled a background retry for the mismatch; the Rust core failed the
  round with `sync.invalid_request` and scheduled none. It now schedules the
  retry. The conformance scenarios `bootstrap/live-progress-failure-and-retry`
  and `errors/internal-error-retryable` pin the retry delay in both cores.

- **`@syncular/server-hono` requires hono `^4.13.7`.** Earlier hono releases
  render plain strings unescaped in `hono/jsx` boundary components
  (GHSA-hxh3-vqpv-xpqv).

**Upgrade notes.** No code change is required. A Rust-core host now receives a
background sync intent after a corrupt segment download.

## 0.27.0 release notes

0.27.0 is a minor release for SYQL and for live-query phases in the TypeScript
reactive store. SSP2 stays at wire version 3, the server and the Rust core do
not change, and every package and crate ships together.

- **Ranked top-N queries (SYNCULAR-SYQL-TOPN-001).** The SYQL validator read
  `AS MATERIALIZED (` in a CTE as a call to a function `materialized()` and
  rejected it with `SYQL6002_INVALID_SQL`. It now accepts
  `AS [NOT] MATERIALIZED`. Typegen treats the outer statement and each
  top-level CTE body as separate SELECT scopes for scope proofs, column lineage,
  and row identity (SYQL §8, §13, §14.2). A CTE reference contributes the
  identity of its body, and a table joined by a required
  `ON t.pk = cte.key` contributes none, so a bounded query can rank narrow
  rows in a materialized CTE and read the wide row in the outer scope with
  exact column types. On SQLite 3.51 and later the plan sorts only the CTE
  rows (SYQL §14.3). Nested `LIMIT` stays rejected.
- **A failed sync attempt ends a waiting query in `error`
  (SYNCULAR-QUERY-PHASE-STALL-001).** A live query whose required coverage was
  incomplete stayed `loading` or `partial` after the sync round that would
  complete it failed. It now publishes `error` with a `SyncRoundFailedError`
  carrying the attempt's progress `errorCode` and `attempt`, keeps its rows and
  revision, and returns to `loading` or `partial` when the next attempt starts
  (SPEC §7.5). `useQuery` and `useRawSql` expose the same phase on the web,
  worker, Tauri, and React Native hosts.

**Upgrade notes.** `ReactiveQueryClient` requires `onProgress`; every shipped
client already implements it, and a custom client passed to
`ReactiveClientStore` must forward its progress events. A scope predicate now
proves only instances of its own SELECT scope. A `sync query` whose subquery
reused an outer alias and relied on the outer predicate for its coverage proof
fails with `SYQL6005_INVALID_SYNC_QUERY`; add the scope predicate inside the
subquery or split the query. Code that treated `error` as a read failure only
should check for `SyncRoundFailedError`.

## 0.26.6 release notes

0.26.6 is a patch release for the TypeScript server's error handling
(SYNCULAR-ERROR-CLASS-001) and for serving SQLite images from hosts without a
SQLite engine. SSP2 stays at wire version 3. The error catalog gains one code,
the Rust core changes its retry scheduling, and every package and crate ships
together.

- **Unexpected exceptions answer `sync.internal_error`.** An adapter answered
  any exception that was not a `SyncError` with HTTP 400
  `sync.invalid_request` and the exception text as the message, so clients
  stopped retrying a transient fault, internal messages reached clients, and
  hosts saw nothing. The new §10.2 code `sync.internal_error` (category
  `internal`, retryable, `retryLater`, HTTP 500) answers every such case in
  `createSyncularHono` (sync, operations, segments, blobs, and throws from
  `authenticate`), `createSyncularAdminRoutes`, the Workers Durable Object's
  HTTP sync and connect paths, and a realtime socket round (in-band, before
  the first response byte; a mid-stream failure still drops the connection).
  The message is fixed and never carries the exception text.
- **`onError` receives the original exception.** `SyncServerConfig.onError`
  (and `SyncularAdminRoutesOptions.onError`) receives `(error, { route })`
  for each of those cases and for remote operations that fail unexpectedly,
  which keep their `operation.*` code. A throwing handler does not change the
  response.
- **The Rust core retries catalog-retryable server codes.** It scheduled a
  background retry only after transport failures; a server answer carrying
  `sync.internal_error`, `sync.rate_limited`, `sync.schema_not_ready`, or
  another code §10.2 marks retryable now schedules one, as the TypeScript core
  does. The conformance scenario `errors/internal-error-retryable` pins both
  cores.
- **Sqlite-lane bootstraps pin at their scope.** A bootstrap eligible for the
  §5.3 image lane pins at the newest commit that changed a row in its scope,
  capped at `maxCommitSeq` and raised to the horizon (§4.7), where it pinned
  at `maxCommitSeq`. A stored image therefore stays the match for its reuse
  key across commits to other tables or scopes. The next incremental pull
  replays the empty window from the pin. The pin, the image lookup, and the
  eligibility probe of every such subscription are read before the first
  frame, batched per table like the rest of the pull.
- **`publishSqliteImage` stores images offline.** It runs the pull's bootstrap
  path for one table and scope set with a `sqliteImageBuilder`, so a Bun
  process with the production storage stores the image a Workers host finds.
  `writeSqliteImage` is exported for custom builders. An image lives for the
  segment store's `ttlMs` at publication.
- **Large segments stream.** `SegmentStore.open` (optional; implemented by
  `S3SegmentStore` and `MemorySegmentStore`) returns the record and a byte
  stream. `openSegmentDownload` authorizes like `handleSegmentDownload` and
  returns the stream, and the Hono segments route relays a segment above
  16 MiB without buffering it, gzip-encoded when accepted.

**Upgrade note.** `ServerStorage` gains the required
`latestScopedChangeSeq(partition, { table, scopeFilter })`; the three in-tree
storages implement it, and a custom storage must add it (an index-only
`max(commit_seq)` over `sync_change_scopes` per first-variable value).
Treat HTTP 500 `sync.internal_error` as retryable in custom clients.

## 0.26.5 release notes

0.26.5 is a patch release for the TypeScript server's PostgreSQL push path
(SYNCULAR-PULL-ROUNDTRIPS-001). SSP2 stays at wire version 3, push results
and response frames do not change, and the Rust core, the clients and the
Tauri plugin do not change. Upgrade Syncular packages and crates together.

A realtime socket round (§8.7) runs the same handler as `POST /sync`, so a
client's first round carries its whole outbox as well as every subscription.
Each push commit stays one transaction (§6.4) with its serve-gate check under
the partition lock; the statements inside it drop:

- **Target rows are read ahead per table.** Before a commit applies its
  operations, `StorageTransaction.prefetchRows` (optional; implemented by
  `PostgresServerStorage`) reads every targeted row and its delete tombstone
  in one statement per table. `getRow` and `getTombstoneSeq` answer from that
  snapshot until the transaction writes the row.
- **A row write is one statement.** The upsert and the row's scope-index
  entries share one statement, where the write previously sent the upsert, a
  scope delete and one insert per scope variable. A row delete removes the
  row, its scope entries and its blob references in one statement.
- **A commit's changes append in one statement.** The change log, its
  inverted scope entries and the delete tombstones of every change in a commit
  share one statement.
- **An unversioned insert skips the no-op tombstone delete.** It has already
  proved, under the partition lock, that no tombstone exists.

A first socket round with 10 three-row push commits and 68 subscriptions over
two tables issues 141 statements in 10 transactions on 0.26.5; 0.26.1 issued
400 in 10 transactions. A pull-only round of 68 subscriptions issues 11
statements and opens no transaction; 0.26.1 issued 80.

## 0.26.4 release notes

0.26.4 is a patch release for the TypeScript server's PostgreSQL storage.
SSP2 stays at wire version 3, and the Rust core, the clients and the Tauri
plugin do not change. Upgrade Syncular packages and crates together, and do
not deploy the 0.26.3 npm packages against PostgreSQL.

- **Batched pull reads work on Bun.sql.** The 0.26.2 batched commit-window and
  row-scan statements bound their per-subscription specs as a `jsonb`
  parameter. Bun.sql JSON-encodes a string bound to `jsonb`, so PostgreSQL
  received a JSON string and every pull on a Bun.sql executor failed with
  `cannot call jsonb_to_recordset on a non-array`. The specs now bind as text
  before the JSONB cast, which every driver passes through unchanged.
  node-postgres and PGlite executors were not affected.

## 0.26.3 release notes

0.26.3 ships the 0.26.2 changes below to npm. The 0.26.2 tag published every
crate, and its npm job stopped at the release gate because the new pull
statement-count tests exceeded bun's 5 s default test timeout on the CI
runner, so no 0.26.2 npm package exists. 0.26.3 gives those tests a 60 s
timeout; the packages and crates carry the same code as 0.26.2. Pin 0.26.3
for every Syncular npm package and crate.

## 0.26.2 release notes

0.26.2 is a patch release for the TypeScript server's pull path
(SYNCULAR-PULL-ROUNDTRIPS-001). SSP2 stays at wire version 3, response frames
do not change, and the Rust core, the clients and the Tauri plugin do not
change. Upgrade Syncular packages and crates together.

- **A pull's storage statements grow with tables, not subscriptions.** The
  pull path read the commit window and re-read the pruning horizon once per
  subscription, strictly in sequence, so a 68-subscription pull against
  PostgreSQL issued 146 statements to catch up and 79 to bootstrap. A pull now
  starts the window read or first snapshot page of every subscription before
  awaiting any of them and re-reads the horizon once after all window reads.
  `PostgresServerStorage` answers the page reads of one table with one
  `LATERAL` statement in which every subscription keeps its own scope filter,
  cursor and limit, and `D1ServerStorage` sends them as one `db.batch` round
  trip. The same 68-subscription pull now issues 11 statements to catch up and
  10 to bootstrap, the counts of an 8-subscription pull. The horizon check
  still follows every window read, so a prune during a read still answers
  `reset`.
- **The PostgreSQL serve gate is one statement.** Every request reads the
  RFC 0007 serve gate on entry and again before it releases the response; the
  schema marker, log epoch and incomplete-checkpoint reads now share one
  statement and one snapshot.
- **Custom storages receive concurrent page reads.** A custom `ServerStorage`
  now sees the `readCommitWindow` and `scanRows` calls of one pull
  concurrently. `SqliteServerStorage` keeps answering them one at a time.

## 0.26.1 release notes

0.26.1 is a patch release for the TypeScript browser client's multi-tab
replica. SSP2 stays at wire version 3, and the server, the Rust core and the
Tauri plugin do not change. Upgrade Syncular packages and crates together.

- **A hidden leader tab no longer blocks its followers.** The leader ran a
  main-thread heartbeat timer, and a follower went `blocked` with
  `client.follower_timeout` when no announcement arrived within
  `followerCallTimeoutMs`. Browsers throttle the timers of hidden tabs
  (Chrome's intensive throttling wakes them about once a minute) while still
  dispatching their `BroadcastChannel` messages, so a live background leader
  blocked every visible follower. Followers now probe: after a third of
  `followerCallTimeoutMs` without an announcement, a follower posts a `hello`,
  which the leader answers from its message handler, and it goes `blocked` only
  when that probe stays unanswered for the rest of the timeout. A hung leader
  still blocks its followers within `followerCallTimeoutMs`, a closed leader
  still hands over through its Web Lock, and a blocked follower keeps probing
  and rebinds when the leader answers. A single call past its deadline rejects
  on its own and leaves the handle bound. Remove any raised
  `followerCallTimeoutMs` that worked around background-tab throttling.

**Upgrade note.** Reload every open tab of the origin after upgrading. A tab
running 0.26.0 or older as a follower next to a leader on 0.26.1 waits for the
removed leader heartbeat and reports the leader unreachable until it reloads.
A 0.26.1 follower next to an older leader works.

## 0.26.0 release notes

0.26.0 is a minor release: it adds an explicit realtime policy and connectivity
state to both client cores. SSP2 stays at wire version 3, no server behavior
changes, and the TypeScript-only and Rust-only APIs keep working. Upgrade
Syncular packages and crates together.

- **`realtimePolicy` makes the realtime path an explicit choice.**
  `realtimePolicy: 'required'` designates the socket as the sync path: a sync
  round entered while the socket is not connected fails with the client-local
  `sync.realtime_unavailable` and never uses `POST /sync`. TypeScript raises
  `RealtimeUnavailableError` and Rust returns
  `SyncOutcome::RealtimeUnavailable`, both carrying the availability state
  (`connecting`, `disconnected`, `lost`, or `refused`), the stable reason code
  behind a `lost` or `refused` state, and the delay of the background retry
  intent the client scheduled. `optional` is the default and keeps the
  historical behavior. `off` never uses realtime and refuses an explicit
  `connectRealtime()` with `sync.invalid_request`. `required` without a
  TypeScript `realtime` connector is refused at construction. The worker
  handle and the Tauri and React Native create configs forward the key.
- **Diagnostics expose the realtime availability state.**
  `diagnosticsSnapshot().host` carries `realtime` (`connected`, `connecting`,
  `disconnected`, `lost`, `refused`, `disabled`, or `unsupported`),
  `realtimePolicy`, `realtimeReasonCode`, and `realtimeRetryDelayMs`. A
  socket that dies marks the state `lost` with the transport's code, and the
  core stops treating that socket as usable for rounds. `client.realtime_lost`
  is the reason when the close path carries no code. The diagnostics snapshot
  version stays 1: the new fields are additive and existing consumers that
  read `host.realtime` as a string keep working.
- **The Rust core exposes the same states.** `SyncClient::set_realtime_policy`
  and `realtime_state()` carry the policy and state, `RealtimePolicy` and
  `RealtimeState` are public enums, and the command/FFI router accepts
  `realtimePolicy` in `create`.
- **The test kit refuses a realtime connect on demand.**
  `TransportFaults.refuseNextRealtimeConnect` fails the next realtime connect
  before a socket opens, so a test can drive the `refused` state.

## 0.25.2 release notes

0.25.2 is a patch release for the TypeScript client's reactive store. The wire protocol, the Rust core, and the public API do not change.

- **Unread query snapshots are shared.** A live query without a successful read publishes one frozen snapshot per phase and availability, with a shared empty `rows` array. A query whose parameters or coverage change before its first read completes returns the same snapshot object, so `useSyncExternalStore` does not re-render for the switch. The snapshot and its `rows` array are frozen.

## 0.25.1 release notes

0.25.1 is a patch release for the TypeScript client's reactive store. The wire protocol, the Rust core, and the public API do not change.

- **An empty query result read again keeps its identity.** A live query whose result stays empty keeps its previous `rows` array and does not notify subscribers. Previously each re-read published a new empty array and re-rendered every consumer.
- **Status, conflict, and outcome snapshots compare by value.** The reactive store skips the notification when a new snapshot equals the current one. A sync batch with an unchanged status no longer re-renders `useSyncStatus` subscribers.
- **Row reconciliation compares dates by time and class instances by identity.** A mapped row whose `Date` value changed while its enumerable keys stayed equal previously kept the stale row object.

## 0.25.0 release notes

0.25.0 adds client query diagnostics and changes local constraint handling. Upgrade Syncular packages and crates together. SSP2 remains at wire version 3.

- **SYQL self-joins can claim exact coverage.** A `sync query` may read a table through multiple aliases when every alias has the same exact scope proof. The generated query claims one window base and dependency for that table. An unproven or differently scoped alias still fails with `SYQL6005_INVALID_SYNC_QUERY`.
- **Owned local query failures appear in diagnostics.** Generated TypeScript and Rust queries identify reads by query id and table dependencies. `queryFailures` retains at most 256 entries without SQL, parameters, rows, paths, or driver prose; a successful read clears its entry. SQLite corruption and I/O failures use `client.storage_corrupt` and `client.storage_io`. A failed React live-query refresh enters `error` while retaining its last successful rows and revision.
- **Local UNIQUE violations reject the whole commit.** TypeScript and Rust clients return `sync.constraint_violation` when an optimistic write conflicts with a declared secondary unique index. The transaction rolls back sibling writes and the outbox append; the local revision does not advance. Rust previously queued a commit even when its optimistic row was absent.

## 0.24.0 release notes

0.24.0 is a minor release: it adds a public server hook capability, an
optional `StorageTransaction` member, four catalogued storage error codes, and
readiness refusals that an existing database can now hit, so a patch number
would hide the surface. Upgrade Syncular packages and crates together. SSP2
stays at wire version 3, and neither client core changes.

- **Push hooks read generated queries on the push transaction.** Row
  validators and remote command callbacks receive `ctx.queryAuthoritative`,
  and the whole-commit validator and the reaction planner receive
  `read.queryAuthoritative`. Each takes the request `storage.queryAuthoritative`
  takes (`{ plan, params, tables }` from a generated query descriptor), binds
  every relation to the commit's partition, and runs on the push transaction's
  connection. On SQLite and PostgreSQL the read sees the rows staged earlier in
  the commit, and a push completes on a one-connection pool. Calling the
  top-level `storage.queryAuthoritative` from these hooks still waits on the
  transaction it is inside. D1 buffers writes until commit, so a read over a
  table the commit has already written fails with
  `sync.storage.query_over_staged_writes`. The capability is the optional
  `StorageTransaction.queryAuthoritative`; a custom storage transaction without
  it fails with `sync.storage.transaction_query_unsupported`. On the remote
  command context the read is bound to the partition and is not filtered by the
  actor's scopes.
- **Same-version readiness checks storage-internal columns on every backend.**
  At a matching schema version, `ensureSchema` on SQLite, PostgreSQL, and D1
  refuses a synced table that is missing, lacks a configured column, carries a
  `_sync_*` column whose type or nullability differs from the storage DDL, or
  has a primary key other than `(_sync_partition, _sync_row_id)`, with
  `sync.storage.physical_layout_mismatch` and `details`
  `{ table, column?, reason, expected?, actual? }`. The stored-layout
  comparison fails with `sync.storage.stored_layout_mismatch`. D1 previously
  trusted a matching marker without either check; it now also refuses a
  same-version database missing a core table its request path uses, such as
  `sync_tombstones`, and reads `sqlite_master` once plus one `PRAGMA
  table_info` per synced table the first time a storage instance opens.
- **The Kotlin bindings build with Kotlin 2.4.20.** Kotlin Gradle plugin 1.9.24
  uses APIs Gradle 10 removes.

**Upgrade note.** A database that served under 0.23.0 with drifted internal
columns now refuses to open at the same schema version. Bump the schema
version to apply the storage DDL, or on D1 run `migrate()` to create missing
core tables. Hosts that match refusals by message text must match the new codes.

## 0.23.0 release notes

0.23.0 is a minor release: it adds a required server storage surface, a new
catalogued wire error, and a public client capability, so a patch number would
hide the surface. Upgrade Syncular packages and crates together. SSP2 stays at
wire version 3; `COMMIT` frames, segments, SQLite images and conflict
`serverRow` bytes are unchanged.

- **An opt-in previous-version context caches the rows a schema bump wipes.**
  `previousVersionContext` is default off. With it enabled and
  `rollbackDiscardAcknowledged: true`, a schema bump keeps a bounded, typed,
  read-only copy of the pre-reset rows in a second database file beside the
  replica, for the window between the wipe and the replacement bootstrap. The
  client exposes `previousVersionSnapshot`, `previousVersionAudit` and
  `previousVersionDiscard`, and `statusSnapshot()` reports
  `previousVersionContext: { present, createdAtMs? }`. The bounds are
  `maxBytes` (8 MiB), `maxRows` (20,000), `maxTables` (32), `maxRowBytes`
  (1 MiB) and `maxAgeMs` (24 h); every bound must be a positive safe integer or
  the client rejects with `sync.invalid_request`. The capture is measured before
  any row is materialized and is all-or-nothing. The container is dropped by
  replacement-coverage completion, a lease stop state or expiry, scope
  revocation, the TTL, `purgeLocalData` as a fixed step, explicit discard, and
  the boot orphan sweep. The guarantee is exactly that the normal replica query
  connection does not attach the file. It is not confidentiality against
  same-origin storage access or native filesystem access, and the flag is not a
  security control. **Stated limitation: neither unaware rollback removes the
  container.** An unaware same-schema rollback runs no reset and cannot purge a
  name outside its schema; an unaware schema-changing rollback resets replica
  tables only and never sees the file. The core has no unaware purge path, so
  the residue is unbounded in time. A host that enables the feature must call
  `previousVersionDiscard()` before rolling a build back, or refuse the rollback
  while `statusSnapshot().previousVersionContext.present` is true. Both cores
  implement the feature and the conformance catalog covers the schema-bump
  contract.
- **The server refuses a request until a declared backfill checkpoint is
  activated.** SQLite and PostgreSQL storage expose a serve gate that answers
  `sync.schema_not_ready` (internal, retryable, HTTP 503) while a declared
  backfill checkpoint for the running schema version is incomplete, or when the
  stored schema version is newer than the running build. D1 keeps its existing
  host readiness failure and adds no wire error. The client retries the same
  request later and its recovery protocol does not change. On PostgreSQL the
  schema-migration transaction takes `LOCK TABLE sync_partitions IN EXCLUSIVE
  MODE` as its first statement, so an old binary blocks at its first statement
  without its cooperation, and a `BEFORE INSERT` trigger on `sync_commits`
  rejects an append whose `writer_version` is below the partition's required
  version. **Custom `Storage` adapters must implement the new members**
  `readServeGate`, `readCheckpoints`, `claimCheckpoint`, `advanceCheckpoint`,
  `sourceCoverageSeq`, `hasSourceChangesAbove`, `declareCheckpoint` and
  `activateCheckpoint`; `ensureSchema` accepts host-owned checkpoint
  declarations and installs them in the migration transaction that bumps the
  schema marker. The conformance server capability is `backfill-checkpoints`.
- **The supported shape for optional protected values is documented as a
  sidecar.** `SPEC` 5.11 and the encryption concepts page describe a plaintext
  primary row beside a sidecar table that carries the protected value under its
  own `encryptedColumns` entry, its own scope and its own subscription, keyed by
  the primary row id and resolving its key through the normal selection order.
  A client without the sidecar key must not subscribe to it, because
  decrypt-on-apply runs at the whole-row boundary and an undecryptable row
  aborts the remainder of the sync round. A presence signal meant for a no-key
  client belongs on the plaintext primary, and neither core emits a generate-time
  diagnostic for an encrypted column that shares a row with plaintext columns.
  The conformance catalog pins the no-key primary read and the fail-closed
  subscription case.

Details: [server storage](https://syncular.dev/server-storage/),
[schema upgrades](https://syncular.dev/concepts-schema-upgrades/), and
[encryption](https://syncular.dev/concepts-encryption/).

## 0.22.0 release notes

0.22.0 is a minor release: it adds public realtime APIs, widens a public
signature, and changes one client acceptance rule, so a patch number would hide
the surface.

- **Generated camelCase aliases keep their case on PostgreSQL.** Projection
  lowering emits every result alias double-quoted, because an unquoted alias
  keeps its case on SQLite and folds to lower case on PostgreSQL. A generated
  query selecting `membership_id` reached a PostgreSQL authority as
  `membershipid`, so every read of the camelCase field returned undefined while
  the same query passed on SQLite. Every generated query file changes.
- **Server storage refuses a same-version layout mismatch.** SQLite and
  PostgreSQL compare the stored app-column layouts with the configured schema
  when the version marker matches and refuse to serve a database whose layouts
  disagree, naming the table and column. Version equality was previously taken
  as layout equality. At the same version the storages now also read the
  physical tables and refuse a synced table that is missing a storage-internal
  column, which is what a version-only bump whose storage change never applied
  looks like. That check proves existence: stored types, nullability, and
  non-column storage internals stay outside it.
- **`sync_row_scopes` gains a `(partition, tbl, row_id)` index** on SQLite and
  PostgreSQL, because the per-row scope replacement predicate could not narrow
  the inverted primary key on PostgreSQL.
- **One pinned PostgreSQL transaction client serializes its statements**, so a
  commit validator issuing independent reads with `Promise.all` no longer
  overlaps queries on one connection.
- **A stored segment records every publication of its bytes, not just a
  digest union.** Two scopes whose rows are byte-identical are one content
  address, so the store keeps one entry; it now retains every publication of
  that entry with the full context (partition, `logEpoch`, table,
  `schemaVersion`, media type, scope digest, `asOfCommitSeq`, page cursors) and
  each publication's own TTL. Download, signed-URL token, and the §5.3 reuse
  lookup select the publication matching the caller's partition, live
  `logEpoch`, and freshly computed digest; a digest recorded under a different
  partition, epoch, table, or pin never authorizes, and one publication's
  refresh never extends another's expiry. This closes the earlier
  cross-partition collapse: byte-identical content published from two
  partitions is one entry that both partitions can download, and an old-epoch
  descriptor is denied after a rotation. The S3 store keeps the mutable record
  in its own object, so the merge is conditional on the record body and no
  concurrent publisher can drop another's publication; the bytes object stays
  immutable and content-addressed. Custom `SegmentStore` implementations must
  return `publications` on `SegmentRecord`; a store reading a pre-0.22 record
  materializes one publication per recorded digest under the stored context,
  so an in-flight object keeps working. Segment bytes, the content address,
  and the SSP2 wire frames are unchanged.
- **`RealtimeSession.drain()`** resolves when queued acknowledgement-cursor
  writes have settled and throws a persistence failure instead of dropping it,
  so a host can await its control-plane storage work before closing storage or
  ending a hibernatable Worker event. **`RealtimeHub.refreshScopes(partition,
  actorId?)`** re-resolves matching sessions through the original resolver and
  empties a session it cannot resolve, because commit fanout filters through the
  registrations resolved at connect and at round end. A host calls it after
  changing a membership or a connection.
- **`patch` accepts a scope column whose value equals the stored row.** Both
  cores now drop such a column locally, matching the server, which applies a
  value-equal scope column as a no-op. A patch that round-tripped a decoded
  envelope previously failed on the client although the server would have
  accepted it. A differing value, and a row with nothing local to compare
  against, still fail closed. Composed reactive queries keep their coverage:
  several coverage entries on one window base claim the union of their units,
  and every dependency on a changed table is consulted.
- **Documentation.** The scope guide now states that a narrowing effective-scope
  echo purges nothing and that only `status = revoked` purges. New sections
  cover the version-only schema bump for server-internal storage changes, the
  in-process-only fanout of `seedMutations`, sparse encrypted patch encoding and
  the absence of server-visible patch intent, and the `storage.begin()`
  partition-lock asymmetry that makes a hand-rolled command race a push on
  PostgreSQL while a SQLite-only test conceals it.

**Upgrade note.** `SegmentRecord` now carries a required `scopeDigests` array
and `verifySegmentToken` accepts `string | readonly string[]` for its expected
digest. A host that implements `SegmentStore` itself, or constructs a
`SegmentRecord` by hand, must supply the digest set; a single digest is still
valid. No wire encoding, no segment byte format, and no stored row format
changed, so no schema bump is required for 0.22.0 itself.

## 0.21.1 release notes

- A sparse `patch` on a table with `keyIdColumns` that omits the key-id
  column resolves the key from the stored local row instead of falling back
  to NULL: the selector is read from the present columns first, then the
  stored row for absent slots only, and a present NULL never reads the
  fallback. The typeless Rust predicate goes through `row_id_predicate`, so
  integer and boolean primary keys resolve exactly like string keys.
- A patch presenting no encrypted column needs no key at all, in either
  core. An unresolvable key no longer aborts `sync()`: the commit leaves
  the outbox with its optimistic rows rolled back and records one durable
  `client.encrypt_failed` rejection, identically in TypeScript and Rust.
  The error code is client-local and never appears on the wire.
- The conformance catalog pins the behavior with
  `encryption/sparse-patch-key-resolution`: keyless and present-NULL
  patches plus the absent-selector fallback and the ghost-row rejection,
  each asserting row state on both cores.

Upgrade Syncular packages and crates together. Details:
[encryption keys](https://syncular.dev/concepts-encryption/#encryption-keys) and
[troubleshooting](https://syncular.dev/troubleshooting/).

## 0.21.0 release notes

- Migrations may declare one column reference: `REFERENCES parent(pk)` with
  `ON DELETE RESTRICT | CASCADE | SET NULL`. typegen validates the subset
  (parent primary key only, matching column types, matching scope patterns,
  no `ON UPDATE`, `SET DEFAULT`, or `NO ACTION`; an absent clause means
  `RESTRICT`) and emits the child index. The server enforces references once
  per commit over candidate state: `CASCADE` deletes and `SET NULL` updates
  join the originating commit (cap 1,000 appended operations), and a
  violation rejects with `sync.reference_violation` carrying `missing_parent`,
  `restricted_delete`, or `cascade_limit` details. The local replica DDL omits
  the clause.
- Wire version 3: a push payload is a sparse row. A presence bitmap names the
  columns the operation writes; `patch` carries the primary key plus the
  supplied non-scope columns, `mutate` and inserts carry every column. A
  500-patch bench lane over a twenty-column table cut request bytes 53.2%
  (123,756 to 57,866) with drain time inside the lane's noise band.
- Conflict detection is column-granular: the server tracks a `column_version`
  per column and conflicts only when a present non-crdt column moved past the
  operation's `baseVersion`; the conflict record names the contended columns
  in `conflictColumns`. A `baseVersion` above the row's `server_version`
  rejects with `sync.invalid_request`.
- Deletes beat concurrent unversioned upserts: every applied delete leaves a
  tombstone until the pruning horizon, an unversioned upsert of a deleted row
  rejects with `sync.row_deleted`, and an explicit `baseVersion = 0` insert
  recreates it. An upsert presenting a scope column with a changed value
  rejects with `sync.invalid_request` instead of silently stripping it.
- `changedFields` is removed from both cores: the operation's values map is
  the presence set, and the outcome journal derives intent from it. CRDT
  edits (the web `YjsColumn` flow, the native `crdt*` commands) push sparse
  crdt-only operations that never conflict, with or without `baseVersion`.

Upgrade Syncular packages and crates together. SSP2 advances to wire version
3; versions 1 and 2 are rejected as unknown, so clients must upgrade in the
same release. `COMMIT` frames, rows segments, SQLite images, and conflict
`serverRow` bytes are unchanged. Servers must increment their application
schema version once so the storage projection adds the `_sync_column_versions`
column. Custom `StorageTransaction` adapters must implement
`getTombstoneSeq` and `clearTombstone`. `patch()` no longer requires a local
row, rejects scope-column writes, and the optimistic overlay applies present
columns only.

Details: [declared references](https://syncular.dev/guide-schema/#declared-references),
[column-granular conflicts](https://syncular.dev/concepts-conflicts/), and
[local benchmark evidence](../bench/RESULTS.md).

## 0.20.1 release notes

- Reactive queries read cached data while window registration runs. Additional
  owners immediately reuse acknowledged windows. Partial coverage, registration
  failures, and security gates remain observable.
- Both cores commit imports and cache eviction in bounded chunks, allowing local
  reads between commits. SQLite image chunks contain at most 1,024 rows. Failed
  chunks roll back; interrupted imports retain their committed prefix and retry
  from the previous checkpoint. Cleanup resumes from durable state.
- Managed FTS projections delete rows through an indexed identity map. Existing
  projections receive the mapping automatically when the client opens.
- Rust imports with secondary unique indexes and pending edits reconcile affected
  rows without rebuilding unrelated tables for every chunk. Regression tests
  cover unique conflicts, typed keys, FTS consistency, and rollback.
- Failed window edits invalidate cached acknowledgements. Rust propagates cleanup
  persistence errors, and clients reject incomplete or malformed SQLite images.
- Default convergence budgets allow bootstrap pages that advance their durable
  continuation token. Explicit round limits remain hard limits.

The behavior is automatic. Upgrade Syncular packages and crates together. Custom
TypeScript database adapters implementing `withSqliteImage` must await an async
callback before detaching the image. The wire protocol is unchanged. SQLite image
imports now expose committed partial data while coverage stays pending until the
subscription checkpoint commits. Native hosts that serialize reads behind sync
still need a separate read connection.

Details: [bootstrap](https://syncular.dev/concepts-bootstrap/),
[window ownership](https://syncular.dev/concepts-windowing/), and
[local benchmark evidence](../bench/RESULTS.md).

## 0.20.0 release notes

- TypeScript and Rust clients expose live sync progress during segment download
  and import, including byte and row counts, available totals, attempt identity,
  and failure codes. Browser workers, Tauri, and React Native forward live events;
  React exposes `useSyncProgress(client)`.
- Progress counts describe the current payload. Import counts can include
  uncommitted rows; completion follows checkpoint persistence and read-model
  reconciliation for the current sync round. SQLite image imports remain atomic.
- Persistent browser clients correct the SQLite SAH-pool reserved-lock callback
  before the first SQL statement so interrupted writes can recover from their
  rollback journal. Real Chromium tests cover five bootstrap interruption points
  and verify database integrity, FTS, rows, and checkpoints after reopening.
- Persistent browser worker startup retries `client.storage_busy` six times,
  with 2550 ms of scheduled delay, while retaining leadership. Browser tests
  require crash recovery within the same session, recovery when another owner
  closes during retry, and a bounded error while that owner remains live.
  Existing corruption with a lost or overwritten journal needs separate recovery.

Custom Rust `Transport::download_segment` and `SegmentDownloader::fetch_url`
implementations must accept the new progress callback. Upgrade Syncular packages
and crates together. The wire protocol and local database format are unchanged
from 0.19.0.

API details: [web progress](https://syncular.dev/platform-web-realtime/#sync-progress)
and [Rust](https://syncular.dev/platform-rust/).

## 0.19.0 release notes

- The TypeScript and Rust clients write blob dependencies directly with each
  outbox commit. They no longer maintain stored blob refcounts, SQLite triggers,
  startup dependency backfill, cache-hit metadata writes, or reconciliation
  passes.
- Blob bodies remain immutable SQLite rows. A separate small upload table keeps
  mutable transfer state from rewriting a staged body when its upload completes.
- Two independent paired 500 MB collections reduced upload time by 21.1% and
  24.9% in TypeScript and by 9.0% and 6.8% in Rust. Cache-hit time fell by
  61.6% to 61.9% in TypeScript and by 66.1% to 67.0% in Rust.
- Clients reject the 0.18 local blob-table layout with
  `sync.schema_mismatch`. Applications must create a fresh local database and
  resync after upgrading. The wire protocol and server blob storage remain
  unchanged.

Implementation and benchmark evidence are recorded in
[RFC-SQLITE-BLOB-SIMPLIFICATION.md](./rfcs/RFC-SQLITE-BLOB-SIMPLIFICATION.md).

## 0.18.0 release notes

- Both client cores commit each staged blob body and its upload pin atomically.
  Failed or interrupted transfers retain pending commits and their dependent
  bodies across restart, lost acknowledgements, rejection, and scope revocation.
  TypeScript staging snapshots the supplied byte view before asynchronous work.
- Fresh downloads reconcile only the downloaded body's visible references before
  cache-cap enforcement. Two independent paired collections with 100,000 visible
  references reduced 64 KiB fresh-download time by 61.6% in TypeScript and 60.1%
  in Rust.
- The Rust client exposes `fetch_blob_bytes` as its single blob fetch method and
  returns an owned `Vec<u8>`. Remove calls to the deleted JSON-returning
  `fetch_blob` method. The shared command router still emits the existing JSON
  byte envelope for the C ABI and native bindings.
- Repository blob benchmarks support isolated 500 MB file transfers through the
  local MinIO profile, complete SHA-256 receipts, persistent-client reopen checks,
  process resource measurements, and SQLite phase attribution. The private
  `--blob-result` comparison switch has been removed with the old Rust API.

This release changes the direct Rust client API. The SSP2 wire protocol, native
JSON command shape, C ABI, server schema, and TypeScript client API are unchanged.
Performance evidence and discarded experiments are recorded in
[RFC-SQLITE-BLOB-PERFORMANCE.md](./rfcs/RFC-SQLITE-BLOB-PERFORMANCE.md).

## 0.17.0 release notes

- Persistent Bun and Node clients use SQLite WAL with FULL durability. Both
  client cores batch successful acknowledgments atomically while preserving
  independent commit rejection and outcome records. Rust reconciles pending
  rows incrementally and preserves each incoming frame's durability boundary.
- Server storage reduces scope-replacement and Postgres commit-log work.
  Realtime acknowledgments advance cursor metadata atomically with actor and
  partition log epoch checks. Native transport, query, and blob paths reduce
  repeated allocation and byte copies.
- Repository benchmarks cover offline replay, restart, mixed-commit rejection,
  fanout, reconnect, blobs, permission purge, and local read overhead across
  engine, socket, and native boundaries. Artifacts retain correctness checks,
  raw samples, database configuration, work counters, and resource measurements.
  Application query and index tuning is outside the performance changes.
- D1 schema migrations resume across Worker requests within a statement budget.
  A pending migration reports `sync.storage.schema_migration_pending`; callers
  complete the migration before serving sync traffic.
- Pulls recheck the pruning horizon before starting active subscriptions.
  Realtime sessions detect notification gaps and reorderings and request
  catch-up. Schema retirement removes obsolete blob references, and declared
  server indexes enforce uniqueness within each partition.

Upgrade Syncular packages together. Custom storage adapters must implement
`updateClientCursor` and the actor/epoch-guarded `advanceClientCursor`. Existing
servers must increment their application schema version and regenerate the
schema to rebuild declared server indexes with the partition column. Client
index columns and SSP2 frame layouts remain unchanged.

Migration guidance: [server storage](https://syncular.dev/server-storage/).
Benchmark commands and measurement limits:
[benchmarks](https://syncular.dev/benchmarks/) and
[RFC-ENGINE-PERFORMANCE.md](./rfcs/RFC-ENGINE-PERFORMANCE.md).
Controlled-runner latency calibration remains pending; the new diagnostic
workloads do not enforce uncalibrated timing thresholds.

## 0.16.1 release notes

0.16.1 includes the reliability and DX changes described below and updates
Rust byte-decoder generation for the Rust 1.98 Clippy gate. Even-length
validation remains explicit; malformed hexadecimal input still fails. The
0.16.0 workflow was cancelled before either registry publication step after
CI identified the generated-code lint. Its tag remains unchanged.

## 0.16.0 changes (released in 0.16.1)

This release changes source-level client, generated-query, and storage APIs.
Upgrade the Syncular packages together and regenerate query modules before
starting the server. The SSP2 frame layout is unchanged.

- Registered queries use QueryIR v4 relation plans to partition every physical
  table occurrence, including repeated, quoted, and nested relations. Old
  descriptors fail with regeneration guidance.
- Outbox batches preserve a contiguous FIFO prefix. Initial epoch negotiation
  drains offline commits even without subscriptions. Status and diagnostics
  count pending commits without decoding their bodies; request encoding reads
  bounded pages.
- Commit-log pruning advances the horizon and deletes history atomically with
  epoch fencing. Custom storage adapters must implement the updated pruning
  contract, partition epoch read, and active-client cursor aggregate.
- Unexpected validator and CRDT exceptions expose static public messages.
  Presence and reactive observations discard stale asynchronous completions.
  Inactive query and window observations release cached rows and leave change
  dispatch.
- Concurrent SQLite bootstrap requests share one image build. Custom image
  builders receive `rowBatches` and return `Promise<Uint8Array>`.
- React renames `useMutation`'s `onSuccess` callback to `onEnqueued`. The callback
  describes durable local acceptance; terminal server results remain in the
  outcome journal. React uses the supplied client identity directly.
- Application state reads use `statusSnapshot()` across direct and hosted
  clients. Replace `schemaFloor`, `leaseState`, `upgrading`, and `syncNeeded`
  getters or commands with snapshot fields. Direct `conflicts`, `rejections`,
  and `securityLifecycle` reads become method calls. `normalizeClient` and the
  supervisor-observation forwarding export are removed. Native wrappers expose
  the canonical snapshot and outcome methods.

Migration guides: [client](https://syncular.dev/platform-web-reads-writes/#reading-local-state),
[React](https://syncular.dev/platform-react/),
[storage](https://syncular.dev/server-storage/), and
[query regeneration](https://syncular.dev/guide-remote-operations/).
Measured results and verification limits are recorded in
[RFC-RELIABILITY-DX.md](./rfcs/RFC-RELIABILITY-DX.md#9-implementation-evidence-2026-09-05).

## 0.15.48 release notes

- Wire version 2 binds client rounds to a partition log epoch. Restore rotation
  invalidates abandoned cursors, resets server-derived rows, retains the
  outbox, and replays pending commits after bootstrap. The authenticated
  partition registry supplies the maintenance and restore inventory. The
  TypeScript and Rust cores share the restore conformance scenarios and accept
  the current and previous wire versions.
- `installSyncScheduler(client)` consumes the core sync-intent stream with one
  in-flight round and cancellable retry deadlines. Swift, Kotlin, Flutter, and
  React Native clients rotate request headers at runtime. The iOS, Android, and
  Flutter connectivity adapters drive the native pause and resume lifecycle
  from host reachability signals.
- Creation-time UTC month helpers provide stable W2 window units. Typegen emits
  the SYQL diagnostic remedy catalog for application tooling, and the server
  exposes the partition registry through its admin surface.
- The Bun client adapter clears cached prepared statements after schema DDL.
  First-connect epoch resets retain the rows-bootstrap throughput budget after
  recreating synced tables.

## 0.15.47 release notes

- `@syncular/client/sqlite` now selects `bun:sqlite` on Bun and the built-in
  `node:sqlite` module on Node 22.13 or newer. Server clients can use one
  `openSqliteDatabase(path)` import in both runtimes. The prior
  `better-sqlite3` peer dependency and native-addon installation are removed;
  the explicit `@syncular/client/bun` and `@syncular/client/node` exports remain.
- `@syncular/server/sqlite` provides the same runtime selection for
  `SqliteServerStorage`, segment and blob stores, lease storage, and SQLite
  bootstrap images. The package root also selects the correct server adapter
  in Node and Bun while the Workers server graph remains free of runtime
  builtins.
- Node and Bun run the same client and server SQLite contracts. Release
  verification also installs the packed npm artifacts into a blank project
  and checks the documented automatic imports, local queries, and server
  storage under both runtimes. The server-client, storage, web, quickstart,
  package-reference, example, and create-app documentation uses the shared
  imports.

## 0.15.46 release notes

- Durable server reactions plan bounded application work after commit
  validation and persist it in the same transaction as application rows,
  commit metadata, and the push idempotency result. `ReactionRunner` provides
  leased at-least-once delivery with stable idempotency keys, retries, dead
  letters, manual reset, and bounded terminal retention on SQLite, PostgreSQL,
  and D1.
- `SyncRemoteClient` adds a database-less server and machine-to-machine client
  for ordinary Syncular commits, registered typed queries, server-authoritative
  commands, and live query snapshots. Queries support generated scope coverage
  or explicit privileged authorization. Commands run under the partition write
  boundary with their own authorizer and stable request identity. The Rust
  client adds the matching database-less ordinary-commit producer.
- Server documentation now covers SQLite-backed `SyncClient` processes in Node
  and Bun, immutable relational domain-event rows, atomic event validation,
  idempotent work-table consumption, remote operations, and durable reactions.
  D1 deployments that enable a reaction planner must apply the regenerated
  shared SQLite/D1 DDL before accepting commits.
- Patched dependency overrides resolve the available `dompurify`, `hono`,
  `js-yaml`, `nanoid`, and `undici` advisories. Two `image-size` advisories
  remain explicitly ignored because no fixed release exists and the package is
  present only in the React Native Metro development toolchain.

## 0.15.45 release notes

- `@syncular/client` adds `checkBrowserStoragePersistence()` and
  `requestBrowserStoragePersistence()`. They report persistent or best-effort
  storage without exposing browser exception text. Persistence requests remain
  on the Window side, where applications can call them from a user action.
- Browser guidance and the web create-app template now distinguish OPFS reload
  persistence from origin eviction resistance. The template offers a
  user-triggered `Protect offline data` action and warns while best-effort
  storage contains pending outbox commits. The specification records that
  whole-origin eviction removes OPFS and IndexedDB together, so a second
  origin-local outbox would not protect unsynced writes.

## 0.15.44 release notes

- `@syncular/client` no longer promotes a closed follower. A follower keeps a
  blocking leader-lock acquisition outstanding for its whole life so it can take
  over when the leader departs, and `close()` did not cancel that intent: the
  promotion path checked only whether the handle had been assembled, never
  whether it had since been closed. A discarded handle would therefore wake on
  the departing leader's lease, spawn a worker, open the database, and hold the
  lock permanently, after which no other tab could become leader for that
  origin. Any ordinary `close()` of a follower reached it -- a sign-out, a route
  teardown, a StrictMode remount -- with no partition or unusual environment
  required. Promotion now releases the lease when the handle is already closed,
  and tears down a core whose start raced a `close()`, so the next waiter takes
  over normally.

- The native command router no longer quarantines a replica when a host simply
  tears its client down. 0.15.43 made the security-preflight gate durable by
  persisting a marker in the replica, but `shutdown` reused
  `begin_security_preflight` as its teardown barrier, so every cleanly closed
  replica -- including an activated one -- was left marked pending. The next
  plain `create` was then refused permanently: reopening restored the flag from
  the marker and the create guard rejected it. Teardown now uses
  `seal_security_on_teardown`, which releases core-owned key material and closes
  the in-memory gate without recording a quarantine. An unactivated replica
  still refuses a plain re-create across shutdown and process restart, which is
  what the marker exists for. Affects the Tauri plugin and any host on the Rust
  core; the TypeScript client never persisted the marker and is unaffected.

- Dependency security: `svgo`, `postcss`, and `sharp` advisories
  (GHSA-2p49-hgcm-8545, GHSA-r28c-9q8g-f849, GHSA-f88m-g3jw-g9cj) are resolved
  through root `overrides`, since each parent pinned a range that excluded the
  patched version. All three reached the tree only through build tooling -- the
  docs site, the static demo, and the react package's Vite fixture -- so no
  published package changes. `react-router` GHSA-qwww-vcr4-c8h2 is explicitly
  ignored rather than silently skipped: `react-router-dom` has no release
  carrying the 8.3.0 fix, because v8 moved the DOM entry points into
  `react-router` itself and requires React 19. It is a devDependency behind one
  non-RSC test and ships to nobody; the ignore is documented in `package.json`
  and comes out when the react lane moves to React 19.

## 0.15.43 release notes

- Rust native transports now use `ureq` 3.3 and `tungstenite` 0.30. The HTTP
  migration preserves unbounded segment/blob body reads, configured headers,
  status-as-error behavior, and the existing wire contract; WebSocket text and
  binary payloads use the new owned buffer types across production and FFI
  round-test paths. Feature-enabled native builds now require Rust 1.85.
- E2EE now uses `aes-gcm` 0.11 and `x25519-dalek` 3.0, with the current nonce
  conversion and operating-system RNG APIs. Envelope and wrapped-key bytes are
  unchanged and remain covered by the cross-language vectors.
- The Rust workspace updates `uuid` from 1.23.4 to 1.23.5 and both Cargo
  workspaces carry synchronized lockfiles for the dependency set.

## 0.15.42 release notes

- This release carries the 0.15.41 integration hardening and makes its Vite
  build fixture self-contained in a clean checkout before workspace package
  artifacts exist. The 0.15.41 trusted release was cancelled before any npm or
  crate publication after that fixture exposed the ordering assumption.

## 0.15.41 release notes

- `@syncular/react` adds `createViteSyncClientResource`, the synchronous
  schema-and-runtime-aware Vite bootstrap. It immediately exposes a pending
  resource while sequencing a replacement factory behind complete disposal of
  an obsolete OPFS owner, so ordinary browser targets need no top-level await.
  Disposal failures remain provider startup errors and never open a competing
  owner. The maintained Vite fixture builds the documented recipe for the
  Chrome 87, Edge 88, ES2020, Firefox 78, and Safari 14 target matrix.
- The React guide now pins the supported React Router boundary for route-owned
  controls under sustained `useSyncExternalStore` traffic. A maintained browser
  fixture bursts Syncular status publications while repeatedly changing query
  state and proves the checked control, mounted route location, router state,
  and address bar converge with synchronous router publication.
- Server seeding documentation and tests now cover actor changes explicitly:
  `(partition, clientId)` remains actor-bound, so a corrected seed that moves to
  another actor advances both its purpose-specific client ID and commit ID.
  The recovery example preserves the database and prior terminal evidence.

## 0.15.40 release notes

- Typegen now recognizes top-level `UPDATE`, `INSERT`, and `DELETE` migration
  statements before tokenizing their inner SQL. Each fails with a
  construct-specific, privacy-safe schema-only diagnostic and links to the
  nullable-expand, versioned server-authoritative backfill, validate, and
  later-retire rollout contract instead of reporting punctuation such as a
  qualified-column dot. The public schema guide and Typegen README now make
  that data-preserving sequence explicit.

## 0.15.39 release notes

- `@syncular/react` now reaches the normalized-client realtime observation
  bridge through the tiny `@syncular/client/realtime-supervisor-observation`
  subpath. This retains 0.15.38's truthful supervisor diagnostics without
  pulling the optional supervisor runtime into an application's initial React
  bundle solely to link a facade.

## 0.15.38 release notes

- `@syncular/react` normalized clients now preserve observation of a realtime
  supervisor installed on their source client. Passing `useSyncClient()` to
  `realtimeSupervisorSnapshot()` or `subscribeRealtimeSupervisor()` reports
  the same bounded phase as the raw client instead of the unattached
  `unsupported` fallback, without transferring socket ownership or exposing
  the source client.

## 0.15.37 release notes

- `@syncular/client` now provides a supported cross-host realtime supervisor.
  It owns initial connection and socket-close recovery, bounded exponential
  backoff with jitter, offline/background/security-preflight suspension,
  explicit catch-up before reporting connected, privacy-safe observable phases,
  and cancellation before client disposal. Browser/Tauri lifecycle adapters,
  React Native guidance, maintained demos, and create-app templates use the
  same policy.
- TypeScript realtime connection ownership is idempotent while connected and
  single-flight while connecting. Disconnect/close invalidates a late connector
  result with sanitized `client.realtime_cancelled`, closes that stale socket,
  and leaves no orphan. Worker RPC and the Rust/native command core pin the same
  one-socket/reconnect contract; native disconnect is idempotent too.
- Realtime guidance now distinguishes the worker's coalesced sync-intent loop
  from socket lifecycle policy and states explicitly that an available HTTP
  round transport does not provide continuous remote convergence without a
  real host trigger.

## 0.15.36 release notes

- Local projection rebootstrap now persists the original bounded
  `retainedCommits` and `resetSubscriptions` receipt in the same SQLite
  transaction as its application marker. Retrying the same `rebootstrapId`
  after a process or host restart returns `alreadyApplied: true` with those
  exact first-application counts across direct, Worker, Tauri, and React Native
  clients. Pre-0.15.36 markers retain their explicit legacy zero-count behavior.
- Native recovery-marker lookup no longer converts SQLite failures into a
  missing marker. Malformed or unreadable receipts fail closed with sanitized
  `sync.local_corrupt` and do not reset projection tables, rewind subscriptions,
  enqueue sync, overwrite the receipt, or expose SQL, paths, identifiers, or
  database prose.

## 0.15.35 release notes

- Worker, Tauri, and React Native rebootstrap acknowledgements now pass through
  one strict public decoder. Missing or additional keys, incorrect types, and
  negative, fractional, non-finite, or unsafe-integer counts fail with the
  sanitized `client.invalid_host_response` code before application recovery
  state can persist or display malformed bridge data.

## 0.15.34 release notes

- Typegen and runtime schema compilation now share one portable relational
  identifier validator. A final synced table, column, or secondary-index name
  over PostgreSQL's 63 UTF-8-byte limit—or using Syncular's reserved storage
  prefix—fails generation before any migration-lock or generated-artifact
  write, with the migration, object, actual byte count, and maximum named.
  Exactly-63-byte and Unicode boundaries are covered, and a locked historical
  bad index remains forward-repairable when a later migration drops it.

## 0.15.33 release notes

0.15.33 makes clean FTS5 bootstrap and segment application linear. The
TypeScript and Rust clients no longer scan a growing FTS5 projection before
every clean source-table insert. Replacement cleanup now runs only when an
indexed source-primary-key lookup proves that `INSERT OR REPLACE` will displace
an existing row; normal bootstrap and segment application remain linear while
replace, update, delete, reopen, and schema-reset semantics stay transactionally
correct. Startup recreates Syncular-owned FTS triggers so existing application
databases adopt the fix without an application schema-version bump.

## 0.15.32 release notes

0.15.32 adds an entirely local SYQL playground to the documentation. The
route-local Monaco editor reuses Syncular's TextMate grammar, compiles through
the real revision-1 parser, semantic analyzer, validator, and lowerer in a web
worker, and prepares generated statements against an ephemeral SQLite WASM
schema. Readers can switch representative examples, inspect every physical
statement and its bind/reactive metadata, format source, and keep editing while
the last successful SQL is visibly stale.

The playground supplies tolerant schema-aware completions for declarations,
clauses, tables, aliases, columns, and query inputs. SYQL validation now checks
SQLite/schema references before bind inference, so a misspelled table or
qualifier produces a precise `SYQL6002_INVALID_SQL` diagnostic with the
offending source span and a conservative nearest-name suggestion instead of a
misleading uninferrable-bind error. The browser and LSP surfaces render the
same concise diagnostic detail.

## 0.15.31 release notes

0.15.31 removes the final deprecated Node 20 action runtime from deployment.
Docs and demo workflows now invoke the lockfile-pinned Wrangler 4 CLI directly
with Cloudflare's documented token and account environment variables, instead
of the Node 20-based `cloudflare/wrangler-action@v3` wrapper. A workflow
regression test prevents that wrapper or outdated official setup-action majors
from returning.

## 0.15.30 release notes

0.15.30 closes three integration footguns found while productionizing an
offline-first medical application. Trusted `scanRowsByIndex` lookups now
document and conformance-test complete compound-index tuple arity across
SQLite, PostgreSQL/PGlite, and D1: a leading value never becomes an implicit
prefix scan, and the privacy-safe mismatch code is explicit beside every
public example.

Vite HMR retention now keys the persistent worker owner by both the generated
application schema and the materialized Syncular runtime version. A package
upgrade therefore closes the old owner before opening a same-schema replacement.
The Vite preset keeps Syncular's ESM worker graph out of optimizer chunks, the
guide defines a no-data-loss upgrade/restart sequence, and retired dynamic
module failures surface as sanitized `client.worker_restart_required` instead
of retrying a dead chunk or exposing its URL.

GitHub-hosted workflows now use the current Node 24 action runtimes:
`actions/checkout@v6`, `actions/setup-node@v6`, and `actions/setup-java@v5`.
The privileged npm OIDC release job explicitly disables setup-node's automatic
package-manager cache while retaining frozen-lockfile, provenance, and
dependency-order checks.

## 0.15.29 release notes

0.15.29 makes generated joined reads honest about both result values and local
completeness. Outer-join null extension now lifts required physical columns to
nullable output types across TypeScript, Swift, Kotlin, Dart, and Rust,
including left-to-right and parenthesized `LEFT`, `RIGHT`, and `FULL` relation
groups. Parenthesized groups enumerate every physical read table; unsupported
comma-separated relation sources fail generation with an explicit-join fix.

SYQL sync queries can now prove compatible scope bindings through mandatory
qualified join equalities and emit aggregate coverage for every read schema
table. Generation fails closed for an unproved table, self-join, ambiguous
multi-scope dimension, optional/negated join proof, or nested relation proof.
Client snapshot readiness remains incomplete until every emitted table window
is present and bootstrapped, and becomes incomplete again when any window is
removed.

## 0.15.28 release notes

0.15.28 adds `rebootstrapLocalData({ rebootstrapId })` across the TypeScript core,
  worker/multi-tab handle, normalized React facade, Tauri, React Native, Rust
  core, and native command router. The application-authorized recovery keeps
  device identity, lease state, outcomes, subscriptions, and the entire
  outbox while atomically recreating the server-derived projection, rewinding
  subscription progress, replaying optimistic work, and requesting a fresh
  bootstrap. Durable idempotency, counts-only results, preflight/schema-floor
  fail-closed behavior, restart recovery, and cross-host parity are covered.

## 0.15.27 release notes

0.15.27 rejects unsafe required-column appends before runtime. Typegen now
fails `ALTER TABLE … ADD COLUMN … NOT NULL` during baseline, migration check,
and generation even when SQL supplies a literal default: existing Syncular row
payloads remain authoritative and are not silently backfilled by storage
defaults. Diagnostics and docs prescribe the portable nullable-expand,
versioned server-authoritative backfill, and host-validation rollout.

Servers gain `ensureSyncServerReady(config)` for an explicit pre-listen schema
gate. It accepts the generated schema directly, compiles it, applies the
storage projection migration, and classifies failures with stable
`sync.schema_not_ready` code and separate compile/migration phases instead of
letting a lazy request-time failure masquerade as authentication. Quickstarts,
demos, and every maintained create-app template run the gate before binding.

Existing-row nullable appends are pinned across SQLite, PostgreSQL/PGlite, and
D1, including the materialized projection and authoritative payload.

## 0.15.26 release notes

0.15.26 makes React window cleanup safe when a client resource closes before
provider-effect teardown. This supported ordering occurs during schema-aware
Vite HMR and other engine replacement: releasing subscription windows is
best-effort cleanup and no longer escapes as an unhandled closed-handle
rejection. Live clients still receive exact empty-window release, repeated
store disposal remains idempotent, and resource-close failures continue to
block a competing persistent owner and surface through the startup boundary.

The React README and Vite guide now state that applications do not need to
force a provider unmount before disposing or replacing its owned resource.

## 0.15.25 release notes

0.15.25 adds compact migration-lock format 2. It retains every
immutable migration name and normalized SQL checksum but stores one canonical
head-schema snapshot for privacy-safe drift diagnostics instead of repeating
the cumulative schema in every entry. A 100-migration cumulative fixture pins
linear growth and a material size reduction relative to format 1.

Existing format-1 locks continue to validate and extend unchanged. The new
`syncular migrations upgrade-lock` command first validates the immutable
prefix, then performs the explicit reviewable format transition; ordinary
generation never upgrades a lock implicitly. Edit, removal, reorder, type, and
nullability drift diagnostics remain covered across both formats.

## 0.15.24 release notes

0.15.24 makes first-result-wins idempotency safe under overlapping
delivery without changing SSP2 wire bytes. Every push now acquires its
per-partition apply boundary before operation reads, validation, CRDT merge, or
writes, re-checks the idempotency key under that boundary, and retains it
through applied or rejected terminal-result commit. SQLite queues its single
connection, PostgreSQL uses the partition row lock, and custom adapters fail
closed when the lock/finalization seam is absent.

D1 pushes now fail closed unless the storage is inside an explicitly
coordinated partition. `createWorkersFetchHandler` forwards authenticated
`/sync` rounds through one Durable Object per partition using an explicit FIFO;
HTTP-only deployments use `coordinator`, while `realtime` reuses the same
namespace for WebSocket upgrades. Different partition DOs remain concurrent.

Realtime sync rounds now inherit the complete canonical `SyncServerConfig`
capability set, including CRDT mergers and blob services. The preferred
`RealtimeDOConfig.syncConfig(storage)` factory is shared by HTTP-forwarded and
socket rounds; the older `hubConfig` and `commitValidationSerialized` names are
deprecated compatibility bridges. Deterministic overlap and transport-parity
tests cover applied, conflict, row/aggregate/constraint rejection, CRDT merge,
notification count, SQLite, real-PostgreSQL gating, and D1 HTTP/socket paths.

## 0.15.23 release notes

0.15.23 makes cached seed rejections diagnosable without changing SSP2 wire
semantics. `seedMutations` now throws the typed `SeedMutationError` with the
exact rejection code, operation index, retryability, client/commit identity,
and `replayed` provenance. Newly persisted push outcomes also retain their
original host time and a privacy-safe cache identity, surfaced through rejected
and conflicted structured server events.

SQLite, PostgreSQL/PGlite, and D1 conformance rejects one deterministic seed,
repairs authority, proves that the same ID replays the original result, and
then applies a new seed revision without clearing unrelated rows. The server
guide now distinguishes safe development-seed revisioning from production
command retries, where changing an idempotency key after an unknown outcome can
execute an operation twice.

## 0.15.22 release notes

0.15.22 adds trusted, exact, keyset-paginated `scanRowsByIndex` server-storage
and transaction capabilities over declared relational indexes. They do not add
client-visible scopes or query-coverage obligations; SQLite, PostgreSQL, and D1
share read-your-own-writes conformance, and PostgreSQL pins index use with
`EXPLAIN`.

Empty or omitted `scanRows.scopeFilter` now fails explicitly with
`StorageQueryError.code === 'sync.storage.scan_requires_scope'` instead of
returning a misleading empty result. Public guidance now distinguishes
primary-key reads, scope indexes, trusted relational indexes, correlated
scopes, and atomic reverse-index/work-queue projections.

Schema compile now rejects relational index declarations with no columns,
before an adapter can render invalid database-specific DDL or lookup SQL.

## 0.15.21 release notes

0.15.21 makes the authorization meaning of multi-variable scope maps explicit:
allowed values are independent dimensions, not correlated parent/child tuples.
The normative specification and public scope guide now show the Cartesian
combinations, safe paired-parent patterns, the risk of child wildcards under
future child-only tables, and alternatives based on exact child enumeration or
server-authoritative commands. All maintained starters tell hosts to test
isolation with at least two parents and child IDs.

The shared TypeScript/Rust conformance catalog now proves that a parent scope
fences reads and writes even when the child variable is wildcard-authorized.
This release changes no wire encoding or existing scope evaluation; it makes
the existing security contract difficult to misinterpret and pins it across
both reference clients.

## 0.15.20 release notes

0.15.20 makes application migration history immutable before a client or
server opens. Typegen now requires the committed
`syncular.migrations.lock.json`, validates every locked migration as an exact
name-and-checksum prefix, and permits ordinary generation to append only new
migrations. Drift fails with a privacy-safe diagnostic naming the migration
and first affected table/column without printing SQL, filesystem paths, row
data, or runtime database state.

The release adds `syncular migrations baseline` for deliberate one-time
adoption and `syncular migrations check` for a fast CI gate. `syncular init`
and every maintained scaffold/example include the lock. Existing projects must
review their current migration history once, run the baseline command, and
commit the result before their first 0.15.20 generation. A deployed migration
must then be restored rather than edited; compatible repairs use a new
migration and trailing nullable columns.

## 0.15.19 release notes

0.15.19 makes a durable subscription id an immutable query identity.
Re-declaring the same canonical table, scopes, and params is idempotent and
retains cursor/bootstrap progress; attempting to reuse the id for a different
intent fails locally with `client.subscription_intent_mismatch` before any
registration state changes. TypeScript and Rust now share this behavior across
direct, persisted-restart, Worker leader/follower, shared Tauri/React Native
command, and conformance paths.

**Upgrade note:** apps that previously changed the query, table, scopes, or
params behind a stable subscription id must now unsubscribe that id first or
declare the changed intent under a new id. Re-declaring a different intent
under an existing id fails with `client.subscription_intent_mismatch` and
leaves the registration, cursor, and bootstrap progress unchanged.

The release also re-derives the own-code bundle budget from the complete
0.15.18 baseline. The identity guard adds 119 minified raw bytes; the corrected
budget restores the standing approximately five-percent headroom without
changing the total compressed-payload ceiling.

## 0.15.18 release notes

0.15.18 batches push-acknowledgement reconciliation. TypeScript defers
diagnostics during response application, carries exact outbox counts through
revisioned status snapshots, and enforces outcome retention once per response.
Rust likewise rebuilds the optimistic overlay and prunes outcomes once at the
response boundary instead of once per acknowledgement. Mixed applied, cached,
rejected, and retryable results retain their prior durable semantics.

## 0.15.17 release notes

0.15.17 adds one versioned, privacy-safe client diagnostics contract across
direct TypeScript, Worker leader/follower, Rust command/FFI, Tauri, React
Native, and normalized React hosts, plus the `useDiagnostics` React hook.

The release includes:

- unregistered intent, bootstrap/zero-row completion, reset,
  revocation, failure, schema floor, lease stop, outbox, offline transport, and
  storage health without exposing scopes, rows, clinical counts, SQL, paths,
  identities, secrets, mutation bodies, or arbitrary prose.
- raw direct-transport failure normalization to the stable retryable
  `sync.transport_failed` code while preserving structured server errors.
- a forward-compatible native FFI event stream across Swift, Kotlin,
  and Flutter; native startup now emits one diagnostics event and idle polling
  suppresses unchanged snapshots.

## 0.15.16 release notes

0.15.16 closes a Tauri security-preflight parity gap. Runtime
`setHeaders()` now fails with `client.security_preflight_required` at both the
public JavaScript client and native plugin command boundaries. An in-flight
header replacement participates in the native security barrier, so
`beginSecurityPreflight()` cannot resolve before the transport mutation has
settled. Active-session token rotation remains unchanged.

## 0.15.15 release notes

0.15.15 adds an explicit two-phase security lifecycle for applications that
must inspect server-authoritative device or membership state before opening a
protected local mirror.

The release includes:

- `securityPreflight: true`, `beginSecurityPreflight()`, and
  `activateSecurity()` across the direct TypeScript client, worker and
  multi-tab hosts, normalized React surface, Tauri/Rust bridge, and React
  Native bridge;
- the stable `client.security_preflight_required` error and a deliberately
  narrow preflight surface limited to lifecycle/status inspection, local
  revision, bounded local purge, and shutdown;
- barriers that synchronously stop new protected work, wait for in-flight
  operations and native read sidecars, suppress startup/retry intents, and
  prevent activation from overtaking the preflight drain;
- portable React Native encryption-key activation, matching the browser and
  Tauri hosts, plus one startup intent after successful activation when
  persisted work exists;
- browser follower-to-leader preflight propagation, native Tauri shutdown,
  and best-effort overwriting of native key buffers on replacement or drop;
- direct, worker RPC, multi-tab, mocked bridge, real native bridge, React
  Native, Rust command, and native concurrency regression coverage.

Applications still own the authority decision, secure-store/keychain access,
key enrollment and revocation, and any required bounded purge. Syncular now
provides the race-free host boundary for performing that work before ordinary
queries, mutations, subscriptions, networking, realtime, presence, outbox, or
blob activity can begin.

## 0.15.14 release notes

0.15.14 hardens the boundaries used by generated applications across server
storage, browser ownership, reactive availability, native hosts, and Vite
development.

The release includes:

- durable, privacy-safe relational-constraint rejection across SQLite,
  PostgreSQL, and D1, with whole-commit rollback and idempotent replay;
- strict generated TypeScript boolean result decoding shared by direct,
  worker/follower, Tauri, React Native, and React query paths;
- observable browser leader/follower state, bounded partition failure, safe
  promotion, and explicit isolated-replica ownership;
- one canonical schema-and-leadership availability classifier plus React
  provider/query boundaries that retain safe rows and recover automatically;
- schema-aware Vite HMR resource retention that closes the old database owner
  before constructing a replacement; and
- an end-to-end concurrency-correction guide covering version conflicts,
  domain rejection, durable correction inboxes, and aggregate replacement.

The React query phase union now includes `blocked`. Exhaustive consumers must
handle it separately from `loading`: `isLoading` is false, the typed
`availability.reason` explains the schema or browser-leadership boundary, and
previously safe rows may remain available for deliberate read-only UI.

`SyncProvider.renderBoundary` adds one typed guard for resource startup,
retryable startup errors, migration, schema compatibility, and unreachable
browser leadership. Status snapshots now carry `currentSchemaVersion` on the
TypeScript, Rust, worker, Tauri, and React Native surfaces.

## 0.15.13 release notes

0.15.13 fixes native clients remaining permanently stopped after a server that
lagged behind the app schema catches up.

The Rust client now clears a persisted schema-floor stop during reopen when
the running generated schema already satisfies the recorded required version,
then schedules the normal startup pull to re-negotiate with the server. An
actually incompatible server returns the floor again, while a caught-up server
bootstraps immediately. Unsatisfied floors remain durable and stopped. The
release includes focused reopen regression coverage for both cases.

## 0.15.12 release notes

0.15.12 makes secondary-index replacement a supported schema evolution instead
of forcing applications to preserve obsolete uniqueness constraints forever.

The release includes:

- strict `DROP INDEX name` and `DROP INDEX IF EXISTS name` migration parsing;
- head-schema removal and same-name `CREATE INDEX` replacement with updated
  uniqueness or columns;
- server schema-bump reconciliation that rebuilds declared application indexes
  on SQLite, PostgreSQL, and D1 relational projections before advancing the
  schema marker;
- unchanged client safety: application tables and their indexes continue to be
  recreated during the existing wipe/re-bootstrap flow on version changes;
- parser, three-dialect server migration, documentation, typecheck, lint, and
  full-suite regression coverage.

The 0.15.12 release head also restores `SyncClientLike` parity for
`purgeLocalData` on the React Native bridge, including direct bridge and
normalized React-client coverage.

## 0.15.11 release notes

0.15.11 adds the narrow local-storage primitive needed by applications with
server-authoritative device, membership, or encryption-key revocation.
`purgeLocalData({ purgeId, targets })` is available on the direct TypeScript
client, worker/multi-tab handle, normalized React client, Tauri bridge, Rust
client, and shared native command router.

The release includes:

- bounded, non-empty exact selectors over plaintext string schema columns,
  with AND semantics inside a target and OR semantics across targets;
- durable purge-id idempotency: an exact retry is a no-op and a reused id with
  a different canonical plan fails closed;
- one local SQLite transaction covering synced-row deletion, generated FTS
  cleanup, whole-commit outbox rejection, protected optimistic rollback/replay,
  blob-reference reconciliation, outcome journaling, and one revisioned change
  batch;
- privacy-safe counts-only acknowledgements and the stable local rejection code
  `client.local_data_purged`;
- matching TypeScript/Rust behavior plus worker RPC, mocked Tauri, real native
  Tauri, FTS, hidden optimistic delete, sibling rollback, and validation tests;
- explicit documentation that the host must validate the authority directive
  and gate subscriptions before purging, while app-owned files and OS secure-
  store key deletion remain outside Syncular.

There is intentionally no full-table mode and no wire/server-authority change.
The API cannot remotely erase an offline device and does not prevent a still-
active subscription from downloading rows again; those are application control-
plane responsibilities.

## 0.15.10 release notes

0.15.10 closes two generated-application naming/type gaps found by the first
encrypted Patient aggregate. Named-query parameters compared to encrypted
columns now use the decrypted application `declaredType`, just like result rows
and local runtime values; an encrypted local string therefore binds as `string`,
not ciphertext `Uint8Array`. This applies to both plain named-query inference
and the complete SYQL type-evidence pass.

`seedMutations` now resolves camelCase keys by applying the pinned §12
snake-to-camel schema mapping to each physical column. This keeps server seeds
in lockstep with generated row types and every client host, including digit
segments such as `address_line_1 → addressLine1`; the prior reverse-regex
shortcut incorrectly produced `address_line1`.

## 0.15.9 release notes

0.15.9 makes non-null E2EE usable through the same production hosts as the
direct client. `createSyncClientHandle` and `createTauriSyncClient` now accept a
portable `{ keys, keyIdColumns }` keyring. Worker leaders install the provider
inside the worker core; the Tauri bridge forwards byte-exact keys and row-key
selection to the existing Rust encryption command. A non-encrypted string key-id
column can select a different active key per Practice/Facility row, while the
envelope remains self-describing for old-key decryption and rotation.

Client-local FTS5 projections may now include encrypted columns whose declared
application type is `string`. Encryption still occurs only on the wire: the
projection indexes the decrypted value already held in the protected local
mirror, remains absent from server schema/storage, and is removed with the same
transactional purge/reset lifecycle as its owner table. Worker ciphertext and
native/portable key-selection regressions cover the new path.

## 0.15.8 release notes

0.15.8 fixes the application type of encrypted columns projected by generated
named queries. The local mirror is plaintext by contract, but query inference
previously reused the IR's ciphertext `bytes` wire type. Generated TypeScript,
Swift, Kotlin, and Dart rows now use the column's pre-wire `declaredType` and
original nullability, matching runtime values and generated table mutation
types. Schema IR, wire encoding, server storage, and encryption remain
unchanged.

## 0.15.7 release notes

0.15.7 completes safe table retirement at client startup. After a schema bump,
the TypeScript and Rust clients now remove persisted subscription registrations
whose table no longer exists, together with their window bookkeeping. A stale
registration can no longer poison every subsequent pull with
`sync.unknown_table`; registrations for tables still present remain durable and
re-bootstrap normally.

## 0.15.6 release notes

0.15.6 fixes TypeScript client startup when a schema bump adds an indexed
column. The client now creates protected bookkeeping first, reads the persisted
schema marker, performs the wipe/recreate reset, and only then materializes the
new application indexes and FTS projections. Same-version opens remain
self-healing for missing local tables or indexes.

## 0.15.5 release notes

0.15.5 makes transient browser storage ownership failures recoverable without
risking a healthy offline database, and tightens the documentation of the
existing SYQL revision-1 language.

The release includes:

- stable client-local `client.storage_busy` and
  `client.storage_unavailable` errors for OPFS startup, with ownership
  collisions marked retryable instead of being misclassified as terminal
  `sync.invalid_request` failures;
- a real follow-up SAH-pool initialization attempt after sqlite-wasm has cached
  a failed VFS promise, while preserving the existing no-fallback persistence
  boundary;
- `SyncClientResource.retry()` and a retry action on
  `SyncProvider.renderError`, allowing an error → pending → ready transition
  without replacing the provider or deleting local data;
- worker-RPC coverage proving retry metadata survives the boundary and failed
  startup releases leadership for a later attempt, plus React retry and
  deduplication tests;
- web, React, Vite/HMR, and troubleshooting guidance covering the one-owner
  OPFS invariant, resource preservation, and safe bounded/manual recovery;
- editorial SYQL specification, release-note, and docs-site cleanup that
  describes revision 1 as the current canonical language.

## 0.15.4 release notes

0.15.4 aligns native application queries and encrypted Tauri schemas with the
public Syncular client contract.

The release includes:

- `_sync_version` support in Rust/native `query` and atomic query-snapshot
  reads, with identifier-aware lowering to the private physical version column
  while preserving string literals and comments;
- an opt-in `e2ee` feature on `tauri-plugin-syncular` that forwards encryption
  support to the native client and shared command router, so applications with
  encrypted schema columns can complete native bootstraps;
- native query and file-backed sidecar regression coverage for the public row
  version projection.

## 0.15.3 release notes

0.15.3 completes FTS5 reactive metadata in the SYQL revision-1 frontend.
A declared local FTS projection is now folded into its synced owner table
before dependencies are emitted. Queries no longer expose a non-synced virtual
table as an invalidation dependency, while scope evidence from an explicitly
joined owner table remains exact.

## 0.15.2 release notes

0.15.2 completes the bounded named-query contract for the client-local FTS5
surface. Typegen now treats a projected `_syncular_source_id` from a
schema-declared FTS projection as an exact, non-null identity field. An FTS
join can therefore prove its composite identity and total-order suffix while
ordinary virtual tables, missing identity projections, and unstable bounded
queries remain rejected.

## 0.15.1 release notes

0.15.1 fixes the SYQL portable-profile gate for the FTS5 query contract added
in 0.15.0. Named queries that reference a schema-declared FTS projection may
now use the deterministic `bm25`, `highlight`, and `snippet` auxiliary
functions allowed for declared FTS5 projections. Those functions remain rejected when no
declared FTS projection is present, and arbitrary extension functions remain
outside the portable SQLite profile.

## 0.15.0 release notes

0.15.0 adds production-grade client-local FTS5 search projections for
offline-first applications, implemented in lockstep by the TypeScript and Rust
client cores.

The release includes:

- narrow migration-subset v2 syntax for
  `CREATE VIRTUAL TABLE … USING fts5`, with a required synced-table owner,
  local string columns, deterministic built-in tokenizers, and hard
  errors for arbitrary modules or options;
- `ftsIndexes` in the neutral IR and every generated TypeScript, Swift,
  Kotlin, and Dart schema value, while index-free generated output remains
  byte-stable;
- contentful local FTS tables keyed by a private stable application-primary-key
  identity, avoiding SQLite `rowid` and `INSERT OR REPLACE` hazards;
- transactional insert/update/delete maintenance, first-create bulk indexing,
  schema-reset recreation, and a bulk native overlay rebuild path;
- named-query `MATCH` parameter typing plus owner-table dependency and scope
  metadata, with SQLite `bm25`, `highlight`, and `snippet` available as normal
  computed expressions;
- an explicit no-fallback boundary: clients without FTS5 fail local schema
  creation instead of silently omitting search or substituting an unbounded
  `LIKE` scan;
- a table-reference scanner correction so an unaliased `FROM` can no longer
  consume the following `JOIN` keyword during named-query analysis.

There is no wire or server-storage change. Existing applications without
`ftsIndexes` remain compatible and retain their previous generated bytes.

## 0.14.0 release notes

0.14.0 makes application-row upserts safe in the presence of secondary
unique indexes on SQLite-family clients and servers.

The release includes:

- primary-key-targeted `ON CONFLICT ... DO UPDATE` writes for the TypeScript
  SQLite client, SQLite-image bootstrap path, Rust client, SQLite server, and
  D1 server;
- removal of application-row `INSERT OR REPLACE` behavior that could delete
  an existing row when a different row collided with a secondary unique
  index;
- atomic failure semantics matching PostgreSQL: the colliding write fails and
  the previously stored row remains intact;
- direct regression coverage for ordinary client apply, SQLite-image apply,
  native apply, SQLite server storage, and D1 storage.

No wire or schema change is required. Existing databases and generated code
remain compatible; applications using unique indexes should upgrade every
SQLite-family client and server runtime together.

## 0.13.0 release notes

0.13.0 makes TypeScript optimistic rollback truthful immediately after a
server rejection, including when no server row is delivered in the pull half.

The release includes:

- protected per-commit before-images captured atomically with every TypeScript
  outbox append and retained across process restarts;
- immediate restoration of rejected updates, inserts, deletes, and atomic
  sibling operations, followed by FIFO replay of later pending edits;
- rebased before-images for downstream commits touching the same rows, so a
  later rejection still restores the correct confirmed base;
- an explicit privacy boundary: rollback images never enter protocol frames,
  public pending/outcome envelopes, preferences, telemetry, or generic
  diagnostics;
- additive local-schema migration and restart/aggregate regression coverage,
  matching the Rust client's existing durable base-plus-overlay behavior.

Upgrade note: pending TypeScript outbox entries created before 0.13.0 do not
contain reconstructible before-images. They retain the prior fail-closed
rollback behavior and converge on the next server delivery or re-bootstrap;
every mutation recorded after the upgrade uses immediate durable restoration.

## 0.12.0 release notes

0.12.0 adds safe table retirement to SQL migration type generation and the
relational server schema-bump path.

The release includes:

- strict `DROP TABLE name` and `DROP TABLE IF EXISTS name` parsing, with
  unknown tables, trailing clauses, and dropped-name reuse rejected;
- head-schema generation that permits historically created, subsequently
  retired tables to be omitted from the manifest and generated APIs;
- SQLite, PostgreSQL, and D1 schema bumps that remove retired relational
  current-row tables and their live scope-index entries;
- an explicit retention boundary: append-only commit history remains governed
  by ordinary retention, so schema retirement is not an erasure API;
- generator, manifest, and three-dialect server migration coverage plus
  updated schema documentation.

## 0.11.0 release notes

0.11.0 makes failed multi-operation commits recoverable as atomic aggregates
after their outbox entry has drained.

The release includes:

- the complete schema-agnostic local operation envelope on conflict and
  rejection outcomes, alongside the terminating operation result;
- protected SQLite persistence in the same transaction that records the final
  outcome and drains the outbox, including additive migration of 0.10 client
  databases;
- matching TypeScript and Rust/native APIs plus direct, restart, worker,
  Tauri, and React Native compatibility;
- an explicit privacy boundary: failed sibling values remain local-only in the
  protected client database, never enter protocol frames, ordinary app
  preferences, or telemetry, and follow existing outcome retention rules.

## 0.10.0 release notes

0.10.0 adds a transaction-scoped whole-commit validation seam for
server-authoritative aggregate invariants.

The release includes:

- one optional `commitValidator` over every decoded, authorized,
  post-CRDT-merge operation after sibling writes are staged;
- read-only `getRow` and bounded scope-indexed `scanRows` APIs that observe the
  final candidate state inside the same storage transaction;
- per-partition serialization before any operation read/write on SQLite and
  PostgreSQL, with fail-closed external-serialization requirements for D1;
- `CommitValidationRejection` for stable host codes, operation attribution,
  bounded correction details, atomic rollback, and duplicate-safe durable
  idempotent replay finalized under the same serialization lock;
- matching HTTP/WebSocket test-kit coverage, TypeScript/Rust client
  conformance, storage contracts, host documentation, and normative SPEC §6.8.

## 0.9.0 release notes

0.9.0 makes offline correction UI precise without putting application edit
intent or arbitrary server diagnostics on the wire.

The release includes:

- bounded, privacy-safe `RejectionDetails` for deliberate write-validator
  failures: field paths, stable reason/action tokens, and explicitly approved
  non-sensitive references;
- an additive `PUSH_RESULT_DETAILS` companion frame on `0x1B`, preserving
  compatibility with older clients and older servers while keeping the legacy
  `PUSH_RESULT` record unchanged;
- idempotent server persistence and durable TypeScript/Rust client persistence
  of structured details, including restart recovery;
- local-only `changedFields` intent for `patch` operations, retained through
  conflicts, rejections, final-outcome journaling, and restart without entering
  `PUSH_COMMIT` or becoming server-trusted data;
- matching TypeScript/Rust conformance scenarios, strict companion-frame
  validation, WebSocket/HTTP validator parity, and app-facing test-kit coverage;
- expanded conflict, validator, correction, and multi-client test guidance,
  plus corrected published `@syncular/testkit` installation instructions.

## 0.8.0 release notes

0.8.0 makes final client commit outcomes durable. Applications no longer need
to infer whether a missing outbox item applied or failed, or mirror conflict
state into preferences to survive a restart.

The release includes:

- an atomic local final-outcome journal: the outcome insert and outbox drain
  share one SQLite transaction in both TypeScript and Rust clients;
- `applied`, `cached`, `conflict`, and `rejected` history with per-operation
  results, stable error metadata, and the losing operation plus current server
  row/version for conflict recovery;
- restart restoration of active failures, explicit one-way resolution states,
  and replacement-commit linkage for keep-local/custom-merge workflows;
- configurable retention which never silently purges unresolved failures;
- direct, worker/follower, React, Tauri, and React Native API/event parity,
  including the reactive `useCommitOutcomes()` hook;
- cross-host tests covering restart survival, worker RPC, React invalidation,
  native persistence, Tauri/React Native bridges, and the complete Rust
  conformance catalog.

## 0.7.0 release notes

0.7.0 completes the breaking SQL-first SYQL cutover that landed after the
0.6.0 tag. Prototype `.syql` files must be migrated before upgrading: queries
now contain SQL directly, ordinary predicates replace `@cover(...)`,
`sync query` explicitly claims synchronization coverage, and result identity
is inferred instead of declared with `identity by`.

The release includes:

- the finalized revision-1 SYQL grammar, compiler, formatter, LSP, docs,
  examples, and cross-language emitters built around one checked QueryIR;
- inferred scope dependencies, explicit `sync query` coverage, conservative
  table-wide fallback, inferred identity, finite sort profiles, and bounded
  limit controls;
- an opt-in, explicitly aliased `_sync_version` named-query projection with an
  exact, non-null integer type, allowing applications to pass the observed
  server version into optimistic-concurrency mutations without raw SQL or
  handwritten result types;
- root-authoritative release versioning that materializes package and crate
  versions only in disposable release checkouts and validates packed internal
  dependency pins before publication;
- docs/demo builds on normal `main` changes while production deployment remains
  attached to the trusted release workflow.

## 0.6.0 release notes

0.6.0 ships SYQL revision 1: a SQL-first language for typed,
reactive reads and explicit synchronization coverage.

The release includes:

- a normative language specification in [`SYQL.md`](./SYQL.md), executable
  fixture schemas, and lexical, syntax, semantic, lowering, formatter, and
  cross-emitter conformance families;
- a lossless lexer and container AST shared by generation, formatting, LSP,
  and editor tooling;
- authoritative typed query inputs, explicit `when` conditions, atomic named
  groups, hygienic predicates/imports, and distinct absent/null/false states;
- inferred scope dependencies, explicit `sync query` coverage, conservative
  table-wide fallback, inferred identity, finite sort profiles, and bounded
  limit controls;
- deterministic neutralized/enumerated lowering behind one QueryIR v3 plan and
  equivalent TypeScript, Swift, Kotlin, and Dart generated APIs;
- a closed SQLite 3.46.0 language profile which rejects extension functions,
  post-floor functions/arities, implicit clocks, randomness, unproven nested
  bounds, and window expressions;
- aligned repository queries, demos, native examples, docs, VS Code grammar,
  and generated outputs around the same language definition;
- CI gates that now run every native binding whenever the shared type
  generator changes.

## 0.5.1 release notes

0.5.1 hardens the native host paths after driving the published 0.5.0 Tauri
engine against a persisted database and a live realtime server:

- FFI and Tauri now use one canonical native HTTP/WebSocket transport instead
  of two copies that could drift;
- realtime connects with the persisted database client id, so registrations,
  scoped invalidations, socket sync rounds, and HTTP request identity agree;
- the socket reader uses a short read quantum and explicitly yields outside
  its mutex, preventing a quiet realtime connection from starving sends;
- Tauri reactive `querySnapshot` reads use a dedicated read-only SQLite
  connection and mailbox. Local views no longer queue behind HTTP/WebSocket
  work on the mutable client owner;
- native round tests lock client identity, socket fairness, and framing, while
  a Tauri regression test blocks the network owner and requires the local
  snapshot sidecar to respond independently.

The Diego Tauri PoC, with automatic sync enabled, moved from 54–58 ms warm
mutation-to-React-commit samples to 10–14 ms after warm-up. The remaining time
includes event delivery, React scheduling, reconciliation, and the display
boundary; the local snapshot IPC lane retains its ≤5 ms p95 gate.

## 0.5.0 release notes

0.5.0 ships the revisioned reactive-view architecture across the
browser, Tauri/Rust, React Native, Swift, Kotlin, Flutter, and FFI surfaces.
The release includes:

- revisioned observation batches and snapshot-consistent named-query reads;
- generated reactive dependencies, coverage, row identity, and table
  descriptors;
- a renderer-independent reactive store with de-duplicated reads, exact
  invalidation, retained resources, and latest-revision-wins publication;
- React resources and mutation helpers that remove application-owned window,
  readiness, and settle-tracking workarounds;
- event-driven browser and native sync wakeups, including persistent-window
  catch-up after a native restart;
- literal Tauri API imports and a required `@tauri-apps/api` peer, fixing the
  browser error where `@tauri-apps/api/core` did not resolve to a valid URL;
- shared conformance vectors, native bridge coverage, and local-data
  performance gates.

SYQL revision 1 remains **proposed**. Its lossless lexer/parser groundwork is
in the repository, but the language cutover is not part of the 0.5.0 contract.
Existing generated query inputs remain valid.

