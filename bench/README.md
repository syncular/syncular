# Syncular benchmarks

Use Bun 1.4.0 or newer for repository benchmarks. The subprocess resource
counters are validated against that runtime; older Linux builds report different
peak-memory units.

Run the suite from the repository root after `bun install`. The default
`bun run bench` command regenerates the curated `bench/RESULTS.md` record.
`bun run bench:ci` runs the existing reduced checks without changing that file.

## Table-scoped native overlay

Run this measurement alone with the shared heavy-check lock:

```sh
cargo test --manifest-path rust/Cargo.toml -p syncular-client --lib benchmark_scoped_overlay -- --ignored --nocapture
```

The debug-build probe seeds an unchanged catalogue and its FTS index before the
clock. It measures 30 single-task base/ACK/rebuild rounds at 0, 100,000 and
200,000 catalogue rows. A DELETE trigger proves the catalogue is untouched;
FTS counts and the task's final server version are checked after every size.
JSON output records median/min/max nanoseconds and zero unchanged deletes.

## Local authority lane (Rust)

`authority-bench` measures the Rust local authority (SPEC §12) on file-backed
databases through the client's `LocalAuthorityTransport`, with a second
authority as the remote server. Build in release mode:

```sh
cargo run --release --manifest-path rust/Cargo.toml -p syncular-bench --bin authority-bench -- --writes 500 --rows 100000 --commit-rows 500
```

The binary prints one JSON object: `mutate` + `sync_until_idle` latency (p50,
p95) over `--writes` single-row commits, the time to write `--rows` further rows
in `--commit-rows` commits, replica and authority file sizes after a WAL
checkpoint, retained commits, a fresh client's bootstrap time, and the attach
time. `--dir` keeps the databases; otherwise they are deleted. The lane has no
timing assertions. The same measurements for the TypeScript authority are in
[the local authority guide](../apps/docs/src/content/guide-local-authority.md).

## Primary-key unit lane

`pk-unit-lane.ts` measures one-row units: a window over a variable that the
table maps to its primary key, the shape an app uses to keep the reference
rows its own data names (SPEC §4.8):

```sh
bun bench/src/pk-unit-lane.ts --units 500,2000,10000
```

It seeds 20,000 catalogue rows in two releases, raises
`maxSubscriptionsPerRequest` to 20,000 and windows in every second row. Per
size it prints one JSON object: the first sync to idle, a pull with an
unchanged list (median of 20), a one-id window change (median of 10) and a
pull after a commit to a referenced row (median of 10), each with request and
response bytes, server and client time and the server's storage calls. It
ends with the bytes of the client's `_syncular_*` tables. The lane has no
timing assertions; the results are in
[the pitfalls page](../apps/docs/src/content/pitfalls.md).

`unit-bench` measures the same phases in the Rust core, with the Rust local
authority as the server:

```sh
cargo run --release --manifest-path rust/Cargo.toml -p syncular-bench --bin unit-bench -- --sizes 500,2000,10000
```

## Apply-rows lane

`bench:apply-rows` applies a 10,000-row segment of a 12-column table with one
unique and one ordinary index through `applyRowsSegment`, as a fresh bootstrap
and then one version higher, into a Bun file replica and the OPFS SAH-pool
replica in a worker in headless Chromium:

```sh
bun run --cwd bench bench:apply-rows -- --rows 10000 --runs 3 [--skip-browser]
```

Each case runs on a fresh replica, without and with ten retained failed rows
whose intents collide on the unique index. The `client` cases bootstrap the same
number of rows through a real `SyncClient` from ten rows-segment references:
a 12-column table with two indexes, a 41-column table with four, and a
34-column table with 17 encrypted columns, sealed (no key) and decrypted. The lane prints one JSON object
with rows per second per run and has no timing assertions. The results are in
[the benchmarks page](../apps/docs/src/content/benchmarks.md#rows-segments-over-retained-failures).

## Image import lane

`bench:image-import` generates two catalogue images of the size one
application reported (67,302 rows with about 2 KB each and 87,267 rows with
about 0.9 KB each, string keys, two secondary indexes per table, 351 MB) and
bootstraps both through a real `SyncClient` in one synthetic response:

```sh
bun run --cwd bench bench:image-import -- --scale 1
```

The Bun half imports into a file replica (WAL, `synchronous=FULL`) and reports
the WAL and database sizes afterwards. The browser half runs the production
OPFS SAH-pool replica in a module worker of headless Chromium on a persistent
profile; an incognito context keeps OPFS in memory and measures nothing useful.
A shim around the sqlite-wasm module times the VFS `xWrite` and `xSync` of
the replica and its journal. Both halves report transactions per table, the
image payloads' `importWriteMs` and `importCommitMs`, the longest single
transaction, and progress restarts. The browser half adds the origin's storage
estimate with the replica open and closed and the OPFS file sizes. Chromium
counts handle reservations in the open estimate, so it exceeds the file sizes
until the replica closes. `--skip-browser` and `--skip-bun` run one half. The
lane has no timing assertions; SPEC §5.3 records the numbers behind the
growing image transactions.

## Image range lane

`bench:image-range` seeds the same catalogue into a `SqliteServerStorage` and
bootstraps it through the reference server's pull path in 32 MiB range images
(9 for the codes, 3 for the relations at scale 1) into the production OPFS
SAH-pool replica, in a module worker on a persistent browser profile:

```sh
bun run --cwd bench bench:image-range -- --runs 1
bun run --cwd bench bench:image-range -- --runs 1 --sync-delay-ms 200
```

Flags that emulate a slower device:

- `--browser firefox`: Firefox instead of Chromium.
- `--cpu-throttle <n>`: stops the Chromium renderer processes for
  `(n - 1) × 10` ms after every 10 ms. DevTools CPU throttling applies to
  pages only, not to the dedicated worker that runs the import.
- `--sync-delay-ms <n>`: holds every `FileSystemSyncAccessHandle.flush()`
  `n` ms longer, the way a slow disk or an on-access scanner stretches a
  flush. That covers SQLite's `xSync` calls and the SAH pool's own flushes
  when it records, closes and clears a file. Until 2026-11-30 the lane held
  `xSync` only, three of the six flushes a `DELETE`-journal commit made.
- `--write-delay-ms <n>`: holds every `FileSystemSyncAccessHandle.write()`
  `n` ms longer. Until 2026-12-03 the lane held the VFS `xWrite` instead,
  outside the handle call, so the client's `importFile` did not count the
  stall.

Each run reports the import time, `cpuProbeMs` (a fixed loop in the worker,
which shows the throttle took effect), the `xSync` and `flush()` counts and
times, the read
lag of a 50 ms worker timer, and `perImage`: per range image its rows,
transactions, largest transaction, `importWriteMs`, `importCommitMs`, wall
time, the `downloadMs` of its segment, and `importFile`, the file share of
the two import counters (SPEC §7.7). A run with `--sync-delay-ms`
blocks the worker inside each flush, so the downloads that run on the same
worker report longer times too.

Before and after the 2026-11-19 change to the §5.3 chunk rule, one run each
(Apple M5 Pro, Chromium, scale 1, 154,569 rows):

| Flags | Commits before | Import before | Commits after | Import after |
|---|---|---|---|---|
| none | 24 | 1.9 s | 24 | 2.1 s |
| `--sync-delay-ms 50` | 29 | 7.7 s | 24 | 7.0 s |
| `--sync-delay-ms 200` | 156 | 102.3 s | 24 | 22.2 s |
| `--sync-delay-ms 500` | 156 | 251.7 s | 24 | 52.9 s |
| `--cpu-throttle 6` | 25 | 6.8 s | 25 | 6.7 s |
| `--fts` | 24 | 2.3 s | 24 | 2.1 s |
| `--browser firefox` | 24 | 2.2 s | | |

The import sized each transaction by its whole duration before, so a flush
of 200 ms held every transaction at 1,024 rows; sized by the time before
`COMMIT`, the commit count stays at 24 whatever a flush costs (SPEC §5.3).

Before and after the 2026-11-30 change from `DELETE` to `TRUNCATE`
journaling, `--diego --small-rows` (Apple M5 Pro, Chromium; two runs at 30
and 100 ms, one otherwise):

| Flags | Flushes before | Import before | Flushes after | Import after |
|---|---|---|---|---|
| `--sync-delay-ms 30` | 66 | 3.1 s, 2.6 s | 44 | 2.5 s, 2.0 s |
| `--sync-delay-ms 100` | 66 | 7.9 s, 7.3 s | 44 | 5.7 s, 5.1 s |
| `--sync-delay-ms 1000` | 66 | 67.3 s | 44 | 45.2 s |
| `--sync-delay-ms 2000` | 66 | 133.2 s | 44 | 89.1 s |
| `--sync-delay-ms 1000 --write-delay-ms 2` | 66 | 72.6 s | 44 | 50.6 s |
| `--ephemeral` | 66 | 1.48 s | 44 | 1.47 s |

## Server SQLite lanes

Two standalone scripts measure `SqliteServerStorage` on `bun:sqlite`:

```sh
bun run --cwd bench bench:server-sqlite -- --rows 3000000
bun bench/src/server-prepare-lane.ts --rounds 2000
```

`server-sqlite-lane.ts` seeds a file-backed projection table and times schema
bumps (unchanged, partly changed, and new indexes), an `owner_id, id` lookup
without the partition before and after a `serverIndexes` entry, and 20,000
`touchPartition` calls. On 3,000,000 rows (Bun 1.4.0, macOS arm64, one run each):

| Measurement | 0.37.0 | 0.38.0 |
| --- | --- | --- |
| Bump with 3 unchanged indexes | 5,339 ms | 11 ms |
| Bump with 1 of 3 indexes changed | 4,913 ms | 1,693 ms |
| Lookup `owner_id, id` without the partition | 165 ms (scan) | 0.09 ms (`serverIndexes`) |
| 20,000 `touchPartition` calls within one minute | 20,000 rows written | 1 row written |

`rekey-lane.ts` (`bun run --cwd bench bench:rekey -- --rows 100000`) seeds one
materialized table through the storage API and times a version-only bump and a
bump that maps the scope column to another variable, which re-keys every row
(SPEC §3.1). On 100,000 rows (Bun 1.4.4, macOS arm64, Apple M5 Pro, three runs):

| Backend | Version-only bump | Re-key bump |
| --- | --- | --- |
| `bun:sqlite`, file, WAL | 1.5 ms | 684 to 689 ms |
| PGlite (in-process Postgres) | 22 to 26 ms | 2,451 to 2,669 ms |

`server-prepare-lane.ts` counts statements through `db.query` (cached by Bun per
SQL text), `db.exec`, and `db.run` over a push and a pull per round. The steady
state issues 42 cached statements and 3 `exec` statements (`BEGIN IMMEDIATE`,
`SAVEPOINT`, `COMMIT`) per round, over 21 distinct SQL texts.

## Segment put lane

```sh
bun run --cwd bench bench:segment-puts -- --latency-ms 1000 --runs 1
```

`segment-put-lane.ts` serves a cold pull of four units through
`handleSyncRequest`: 4,000 rows of about 875 bytes per unit, 1,000-row pages
and four pages per unit, so sixteen rows segments of about 875 KB go to a
memory segment store that waits `--latency-ms` before every put. It times the
pull against a store that runs one put at a time (the sequential pull before
0.95.0) and against one that takes every put the pull sends, six at a time. Bun 1.4.4, macOS arm64, Apple M5 Pro:

| Put latency | 1 put in flight | 6 puts in flight |
| --- | --- | --- |
| 250 ms (median of 3) | 4,074 ms | 771 ms |
| 1,000 ms (one run) | 16,082 ms | 3,022 ms |

## Diagnostic workloads

Select a workload to write a separate JSON artifact. Diagnostic runs leave
`bench/RESULTS.md` unchanged. Each attempt creates fresh storage and clients,
validates their final state, and retains any failure in the artifact.

```sh
bun run bench --workload replay --lane engine --storage file --sizes 100,500,1000,10000
bun run bench --workload replay --lane socket --storage file --sizes 1000 --pattern repeated
bun run bench --workload fanout --lane socket --storage file --sizes 1,5,25
bun run bench --workload reconnect --lane socket --storage file --sizes 1,5,25
bun run bench --workload replay --core rust --lane socket --storage file --sizes 1000
bun run bench --workload replay --core rust --lane engine --storage file --sizes 1000
bun run bench --workload replay --core rust --boundary command --lane socket --sizes 1000
bun run bench --workload restart --core ts --lane socket --storage file --sizes 100,500,1000,10000
bun run bench --workload restart --core rust --lane socket --storage file --sizes 100,1000
bun run bench --workload native-bytes --lane native --sizes 65536,2097152,16777216
bun run bench --workload read --lane engine --storage file --sizes 1000,10000,100000 --iterations 100
bun run bench --workload read --core rust --lane socket --boundary command --storage file --iterations 100
bun run bench --workload read --core rust --lane socket --boundary ffi --storage file --iterations 100
bun run bench --workload commit-boundaries --core ts --lane socket --storage file
bun run bench --workload commit-boundaries --core rust --lane socket --storage file --reject-middle
bun run bench --workload blobs --lane socket --storage file --sizes 65536,2097152,16777216
bun run bench --workload blobs --core rust --lane socket --boundary command --storage file
bun run bench --workload blobs --core rust --lane socket --boundary ffi --storage file
```

| Option | Meaning |
| --- | --- |
| `--trials` | Independent fresh attempts per size, default 5 |
| `--core ts\|rust` | Full-client implementation, default `ts`; Rust supports engine replay and the socket workloads |
| `--boundary direct\|command\|ffi` | Native timed operations call the core, shared command router, or exported C ABI; default `direct`. The FFI boundary supports blobs and local reads. |
| `--rows` | Initial task rows, default 2,000; independent of queue length. The read workload uses `--sizes` for its row counts. |
| `--storage memory\|file` | Client SQLite persistence, default `memory` |
| `--backend sqlite\|postgres` | Server storage, default `sqlite` |
| `--pattern independent\|repeated` | Replay edits distinct rows or cycles over 32 rows; base versions are absent |
| `--reject-middle` | Reject the middle commit in `commit-boundaries` through the server commit validator; other workloads reject this flag |
| `--native-sql` | Opt-in Rust socket replay/restart/commit-boundaries/fanout/reconnect SQL verb and commit/rollback hook counts; direct or command boundary only |
| `--native-phases` | Opt-in Rust socket replay/restart/commit-boundaries/fanout/reconnect/blobs wall-time and calling-thread CPU phases; direct or command boundary, Linux or macOS |
| `--iterations` | Measured operations per read surface or native byte phase, default 10, after three warmups |
| `--blob-profile lifecycle\|file` | Blob workloads only; default `lifecycle`. `file` uses isolated processes and digest receipts, with socket lane, file storage, and direct boundary required. |
| `--blob-store memory\|minio` | Blob workloads only; default `memory`. `minio` requires the file profile and the pinned local Docker image. |
| `--blob-diagnostics on\|off` | File profile only; default `on`. Controls TS client SQL/blob method wrappers and Rust blob transport recording. |
| `--blob-reference-rows` | File profile only; visible references to seed before the download clock, from 1 to 100,000. Default 1. The runner verifies that the downloaded body remains cached. |
| `--output` | Artifact path, relative to the repository root or absolute; existing files are refused |

The commit-boundaries workload queues three commits with 499/2/1 or 500/2/1
operations (`--sizes 499,500`). Both cores must send the first commit alone,
then the two remaining commits together. `--reject-middle` installs a server
commit validator that rejects the marked middle commit after staging both writes.
Both writes must roll back; the later independent commit must apply. The runner
validates exact acknowledgement identities, the durable rejection code and
operation index, a server sequence of two instead of three, and full writer/reader
state. It also verifies all optimistic writes before syncing. This workload
requires the socket lane and supports SQLite and Postgres. Its schema and indexes
match ordinary replay.

Replay queues one operation per independent commit before allowing the writer
to sync. The independent reader remains online. The runner checks request order,
commit IDs, the 500-operation cap, an empty outbox, and exact final rows on both
clients. Queue construction, writer drain, and reader visibility have separate
timers.

Fanout and reconnect validate every client's bootstrap rows against the seed,
then compare writer and readers with independently generated expected edits.
They also require the original commit IDs in newest-first durable journal order,
one applied operation per commit, empty client outboxes, and the exact final
server sequence. Artifacts record `validation: independent-fixture-and-original-outcomes`
and `validatedCommitIds`. SQL and journal validation run outside observation
latency; preflight row reads warm the local database. Earlier observation
artifacts compared readers with the writer's rows and do not carry this stronger
validation marker.

Socket fanout and reconnect run every TS or Rust writer/reader in its own
process through the shared process runner. The server owns another process.
Artifacts record `executionModel: isolated-client-processes`, per-client OS
resources, and `clientSqlite` version/journal/synchronous settings. File clients
must report WAL/FULL; memory clients must report memory/FULL. TS engine readers
retain one shared process and report that execution model. Earlier TS socket
observation profiles used shared client processes and require that distinction
when interpreting cross-core timing differences.

Reconnect observations retain `reconnectSync.elapsedNs` and its stats snapshot.
That timer starts after connection setup and measures the explicit sync operation.
The following acknowledgement timer starts after that sync. Both timers sit
inside controller elapsed time; do not add them to controller elapsed.

Use `--native-sql` with Rust socket replay, restart, commit-boundaries, fanout,
or reconnect to count statement verbs,
pre-commit hooks, and rollback hooks. Counters start at the pre-measurement reset
and the reader snapshot ends at its acknowledgement, before final SQL validation.
Commit hooks count implicit writes and outermost savepoint releases as well as
explicit commits; a hook runs before commit and does not prove durability.
Exact fixture checks still establish final correctness. The collector retains
fixed SQL verb labels and counts; other leading tokens become `OTHER`. SQLite
expands statement parameters internally for tracing, so diagnostic timings include
that overhead. Compare ordinary timings with diagnostics disabled. Engine and FFI
boundaries reject this option.


Use `--native-phases` to collect private Rust core intervals. The recorder is
compiled only with `bench-internals` and remains disabled until the runner
requests an interval. Each client owns its recorder. Every phase reports
`calls`, `elapsedNs`, `threadCpuNs`, and `units`; `units` counts attempted
pending operations after changed-key filtering. Failed calls count too.
Reset starts a new generation and discards any open span from the old generation.
Phase names are fixed and contain no row values, IDs, SQL, or URLs.

Replay and observation retain phase snapshots in `writerStats.phases` and the
reader's `stats.phases`. Intervals begin after setup and end before validation.
Blob samples retain separate `nativePhases` snapshots for staging, download,
cache hit, interrupted download, and recovery. Staging currently has no internal
phase entries; its existing public operation timer remains available.
The extra stats calls sit outside operation and delivery timers.

| Phase | Included work |
| --- | --- |
| `requestPrepare`, `outboxEncode`, `requestEncode` | Request construction, its bounded outbox selection/row encoding, and SSP2 serialization |
| `responseDecode`, `rowDecode` | SSP2 message parsing and incoming commit row decoding/decryption |
| `responseApply`, `commitApply` | Pull response processing and each incoming frame's complete transaction |
| `rowWrite` | Base/visible upsert statement preparation, binding, and execution across apply/replay paths |
| `observationPrepare`, `observationCommit`, `cursorPersist` | Change-scope collection, revision persistence/publication, and subscription trailer persistence |
| `overlayRebuild`, `pendingReplay` | Complete base-to-visible reconciliation and pending-operation iteration/application, including changed-key filtering |
| `blobDownload`, `blobValidate` | Authorized inline/signed-URL body retrieval and content-address verification |
| `blobCacheInsert`, `blobCacheRead` | Cache insertion with retention work and cache read/materialization |

Durations are inclusive. Nested phases overlap, so summing them double-counts
work. Thread CPU excludes transport I/O threads and the server/controller.
The recorder uses the operating system's thread CPU clock; unsupported clocks
fail the explicit request. Enabled phases add clock reads and counter updates,
and disabled private builds retain recorder checks. Compare both against a
frozen uninstrumented binary when evaluating overhead. Normal builds contain
neither the recorder nor its checks. Public command/FFI envelopes and SSP2 do
not expose these fields. The shipping FFI benchmark boundary rejects the flag.

Rust engine replay uses the same fixture, FIFO checks, and direct/command loops
as socket replay. Each Rust client runs on a Bun worker in the server/controller
process. A private benchmark C ABI callback waits while the main thread runs
the real async server handler or realtime session. SSP2 bytes cross a shared
response buffer capped at 32 MiB; queued inbound events have the same cap.
Readiness comes from delivered events, and shutdown wakes a blocked reader
before releasing its native handle and library. Segment reads use the direct
server handler. Signed URL fetching and other engine workloads are unsupported
and fail explicitly.

Artifacts record the private library hash, shared process ID, distinct Rust
thread IDs, host call counts, bytes, and elapsed callback time. Direct Rust
operation timers include callback scheduling, SSP2 copies, and server work;
outer command JSON and worker delivery remain outside them. Callback time
overlaps operation time. The engine's `serverMetrics` CPU and RSS cover the
shared process; `clientResources` is empty because OS counters cannot isolate
these clients. This bridge measures the private benchmark seam. Shipping FFI
measurements retain their separate boundary.

Run the native engine contracts with `SYNCULAR_ENGINE_BENCH` pointing at
`rust/target/release/libsyncular_bench.dylib` on macOS or
`rust/target/release/libsyncular_bench.so` on Linux after the release build.
The TS process contract bounds actual SQLite commit calls for 501 queued commits
to 520, including delivered row commits and response bookkeeping. This budget
requires successful acknowledgements to share a transaction within each response.

The read workload supports the TS engine and Rust socket setup with SQLite. It bootstraps
the ordinary task fixture, then runs fixed primary-key and bounded-result SQL
through the database adapter, `query`, and `querySnapshot`. Each full-profile
bounded query returns 100 rows. Three warmup cycles precede the measured cycles;
surface order rotates, and each cycle uses a declared ID. The dataset
and SQLite pages are already warm. Snapshots use empty coverage requirements.
Every result is checked against independently generated rows in query order.
Final checks verify the full dataset, unchanged revision, and empty outbox.

Artifacts include per-operation latency samples, SQL, parameters, SQLite schema,
query plans, and a separate untimed statement-count pass. Direct database samples
include SQLite execution and row materialization. Public query and snapshot
samples include the query guard and reserved-column check; snapshots also read the revision in a transaction. The explicit projection has no reserved columns, so the check returns the original rows.
Validation and counter collection are outside latency samples. CPU includes
those passes; RSS describes the whole process. CI limits direct/query reads to
one database query and TS snapshots to two queries and one transaction, with no
latency threshold.

Rust runs each measurement loop inside the native driver. `--boundary direct`
measures public query/snapshot calls; `--boundary command` includes the shared
router and its JSON result construction. Both retain a raw SQLite baseline on
the same client connection. The private driver enables the Rust client's
`bench-internals` feature to access that connection and installs SQLite trace
callbacks only for the untimed counter pass. Default client builds omit the
hook. The raw fixture converter materializes null, safe integer, finite real,
and UTF-8 text cells; other cells fail explicitly.

Rust snapshots issue at most four statements, including savepoint and release;
raw/query reads issue one. Socket bootstrap and validation are outside read
timers. The aggregate process elapsed includes IPC, validation, and counters;
per-client OS resource records cover the complete process lifetime. `--boundary ffi` times the exported C call, including input parsing, command
dispatch, diagnostics, and response serialization. Its `ffi` records separate
host request serialization, response copying, freeing, and JSON parsing; byte
counts include NUL terminators. Raw SQLite still uses the same connection.
The private driver enables `bench-internals` on the FFI crate to borrow its
client between commands. Default FFI builds omit that Rust-only hook; the C ABI
has no benchmark command or new export.

Each FFI query also refreshes diagnostics: one local-revision read, two page
pragmas, an outbox size query, and an outcome count/size query. The task-only
fixture therefore permits six statements for `query` and nine for snapshots.
The untimed trace pass records these statements separately from latency samples.
Language-binding read measurements remain pending.


Fanout measures one write delivered to connected full clients. Reconnect
disconnects the readers, commits 100 updates, then measures connection restoration
and catch-up. Completion uses each reader's applied cursor acknowledgement.
Change callbacks count notifications without running a query per notification;
the final SQL comparison runs after timing.

The engine lane exchanges SSP2 through the production in-process seam. The
socket lane starts one repository-owned Bun server process, binds an ephemeral
loopback port, and uses the Hono adapter with shipping HTTP/WebSocket clients.
Both lanes use the same task fixture. TypeScript fanout and reconnect readers share the
controller process. Socket replay uses separate writer and reader processes for
both TS and Rust through the same harness. Each Rust reader owns a separate process; server CPU and
memory are measured in the server process. Rust replay, fanout, and reconnect
use the shipping native transport, applied acknowledgements, and its notification
callback. Native operation timers exclude controller delivery; parent timers
include stdio requests and responses. Native transport timings overlap apply
timings when applying a delta sends an acknowledgement.

Restart exercises TS and Rust socket clients with file storage through the same
process runner. The runner queues offline writes, verifies SIGKILL termination,
opens a new process with the same client identity and database, and verifies the
offline queue and optimistic rows before syncing. It checks that the server
commit sequence stays unchanged through construction and reopen. Drain validation
checks the original commit identities in requests and acknowledgements, request
boundaries, and independent reader state. Each client owns its own process.

Artifacts separate controller construction/drain times from operation times
inside the client process. Reopen includes process launch and client setup.
Reader completion includes controller receipt of the applied acknowledgement.
The TS driver collects HTTP push results across all rounds because the TS
`syncUntilIdle` result describes its last round. Driver dispatch and measurement
fields remain private benchmark code.

The native byte workload builds `syncular-bench` in release mode with the locked
Cargo dependencies. It measures the shipping byte-envelope encoder, JSON
serialization, parsing, and decoding inside Rust, then validates every byte.
Process elapsed includes startup and stdio delivery of the measurement result.
It does not measure blob download or byte delivery through a platform binding.

## Sparse patch lane

`bench:patch` queues 500 `patch` calls, each writing two of twenty columns on a
distinct seeded row, then drains them in one sync round on the loopback
harness. It reports request and response bytes, the request count, and drain
time. Request bytes are deterministic; drain time varies.

```sh
bun run --cwd bench bench:patch 3
```

## Postgres

Use a dedicated test database and set `SYNCULAR_PG_URL` before selecting
`--backend postgres`. The role must be allowed to create and drop schemas.
Every attempt creates a unique `syncular_bench_*` schema and removes only that
schema during cleanup. An explicit Postgres request fails if the URL is absent
or the server cannot be reached. SQLite remains self-contained.

```sh
SYNCULAR_PG_URL=postgres://localhost/syncular_bench bun run bench \
  --workload replay --lane socket --backend postgres --storage file --sizes 1000
```

CI runs a separate `postgres-performance` job for TS and Rust socket clients.
Each job provisions its own Postgres 18.6 service and runs five fresh 1,000-commit
trials with 2,000 seed rows and file storage, followed by five 25-reader reconnect
trials. Both jobs also run the mixed-commit rejection fixture at 499 and 500 operations, plus five 2,000-row permission-purge trials with persistent reopen.
The Rust job also runs five C ABI blob lifecycle trials with two distinct 2 MiB bodies per trial.
The TS job also runs the real Postgres storage/fanout integration tests. The job pins Bun 1.4.0, Rust 1.96.0,
and the Postgres image digest, retains attempt artifacts on failure, and fails
on invalid state or an unavailable database. Its timing samples have no latency
threshold; hosted-runner calibration remains pending.

## Artifact interpretation

Raw runs default to the gitignored `bench/results/` directory. Artifacts use
schema `syncular-performance-v1` and contain workload options, source revision,
dirty diff, untracked source contents, source hashes, host/runtime information,
per-attempt samples, validation digests, failures, and measurement boundaries.
Native runs also record the release executable hash and Rust compiler version.

Process-backed replay, restart, mixed-commit, fanout, reconnect, and blob attempts
record `clientResources` after each client exits. Each entry identifies the role,
process ID, and client ID, with user/system/total CPU milliseconds and peak RSS
in bytes. Restart retains separate entries for the killed and reopened writer.
These OS counters cover the process lifetime, including setup, validation,
stdio, and shutdown. They exclude the server and controller. CPU totals do not
measure a single operation; peak RSS is a lifetime high-water mark. Do not sum
reader peaks to estimate simultaneous memory usage. Missing, unsafe, or
inconsistent counters fail the attempt. The runner normalizes both integer and
big-integer CPU counters before writing JSON.

An artifact is written after each attempt so later failure retains earlier work.

Method durations are inclusive: storage transactions, SQL execution, transport,
and client apply overlap. Do not add them to derive end-to-end time. Engine
server CPU overlaps controller CPU. RSS snapshots describe whole processes,
not allocation counts or precise peak memory. Native operation samples within
one process are distinct from independent trial samples.

Postgres server measurements include whitespace-normalized SQL shapes under
`postgres.query:` and `postgresTransaction.query:`. Bound values are excluded.
Each shape shares its enclosing executor method's duration. Transaction methods
still include their nested SQL calls; lock timing includes the lock query and
candidate savepoint, and commit timing includes the driver completing the durable
transaction. These durations include database waits and transport overhead.
`realtime.notifyCommit` measures the awaited local hub call for HTTP and socket
pushes. Its completion excludes later client apply and acknowledgement persistence.
Reader cursor writes overlap writer transactions and must remain separate totals.

Use at least five fresh trials for an investigation and ten for a curated
comparison. Alternate baseline and candidate order on the same host. Keep the
fixture, SQL, indexes, instrumentation, and storage configuration fixed. Retain
failed attempts and distinguish their count from successful timing samples.
Benchmark CI also runs a 501-commit TS process restart and the rejected 499/2/1
commit fixture with file storage.
The implementation and remaining workload coverage are tracked in
[the engine performance RFC](../docs/rfcs/RFC-ENGINE-PERFORMANCE.md).
The [SQLite blob experiments](../docs/rfcs/RFC-SQLITE-BLOB-PERFORMANCE.md)
extend that suite with large attachments and measured keep/discard decisions.

`writeBlobFixture` in `src/fixture.ts` writes deterministic file inputs up to
500,000,000 bytes using 64 KiB generation buffers. It encrypts zero bytes with
AES-256-CTR, a zero IV, and a SHA-256 key derived from
`syncular-blob-fixture-v1:<seed>`. Its receipt records the algorithm version,
uint32 seed, byte length, and full SHA-256. Generation runs outside client
operation timers. Existing paths are refused. Failed writes remove only the
newly created fixture. Tests pin independent OpenSSL digest vectors across
buffer boundaries and reject compressible output.

The private TS and Rust process drivers also support `benchBlobFile` with
`mode: direct`. Upload takes a fixture `path`, reads it inside the client process,
and reports source-read and public staging durations separately. Fetch takes a
`blob` reference and times complete public-API materialization. Both return a
full SHA-256/length receipt after the operation clock, without sending the body
through stdio. Rust times the owned `FetchedBlob` result and hashes its bytes
after the operation clock. The diagnostic CLI uses this command for
`--blob-profile file`.

Run its staged-restart and fresh-download contracts with:

```sh
(cd rust && cargo build -p syncular-bench --bin syncular-bench)
SYNCULAR_NATIVE_BENCH="$PWD/rust/target/debug/syncular-bench" bun test bench/src/blob-lane.test.ts --test-name-pattern 'blob file receipts'
```

## Blob file profile

The file profile stages one deterministic file, commits an attachment whose ID
matches the first seeded task, and closes the writer. A fresh reader syncs that
attachment into an empty body cache, downloads and validates it, then reads a
cache hit. Another process reopens the reader database and validates an offline
cache hit after the sync server stops. Every read checks all bytes against the
fixture digest. Client SQLite must use WAL/FULL. The controller retains metadata,
timings, and digest receipts; body bytes stay in the client processes.

MinIO runs in a fresh container with an anonymous data volume and an ephemeral
loopback port per attempt. The runner creates its own credentials and bucket,
then removes that container and volume on completion or failure. Pull the pinned
image before running; missing Docker or a missing image fails the selected
profile without substituting another store. The server uses the shipping
`S3BlobStore` and presigned grant handlers. Upload bytes go directly to MinIO,
and an untimed HEAD verifies stored length. Downloads use authorized presigned
URLs. Setup waits for successful bucket creation because MinIO's health route
can become ready before its object layer.

```sh
docker pull minio/minio@sha256:14cea493d9a34af32f524e538b8346cf79f3321eff8e708c1e2960462bd8936e
bun run bench --workload blobs --blob-profile file --blob-store minio \
  --lane socket --storage file --sizes 500000000 --trials 10
bun run bench --workload blobs --blob-profile file --blob-store minio \
  --core rust --lane socket --storage file --sizes 500000000 --trials 10
```

The file/MinIO combination accepts sizes up to 500,000,000 bytes. Memory-store
file runs and existing lifecycle/bridge profiles retain the 16 MiB limit.
Native phase recording is currently unavailable in the file profile and fails
if requested. Existing lifecycle profiles retain it.

Use `--blob-diagnostics off` for client operation timings without the diagnostic
SQL/blob wrappers. TS uses the database and blob transport directly; Rust calls
the underlying blob transport without per-blob clocks, counters, or request
records. Public operation timers, digest verification, server instrumentation,
and existing sync-protocol bookkeeping remain. Artifacts and per-phase stats
declare the mode. Empty diagnostic collections in off mode do not prove the
absence of network traffic; server traces and full receipts still validate the
transfer path. Calibrate the two modes on the same frozen build before using
diagnostic measurements to select optimizations.

`pairedEffects` in `src/fixture.ts` summarizes at least ten positive paired
measurements. It reports the geometric mean of candidate/baseline ratios,
nearest-rank medians/ranges, and a 95% percentile bootstrap interval from
10,000 resamples of complete pairs (seed 20260910). Positive percentages mean
an increase. Absolute paired differences retain the input unit. Resample
independent trials, not repeated operations within a process.

Artifacts separate source reading, staging, upload plus metadata acceptance,
reader visibility, download, cache hit, and offline reopen. Upload and metadata
acceptance currently share one public sync timer; transport method intervals
remain nested diagnostic measurements. Source generation and independent digest
validation are outside operation timers. Controller delivery includes validation
and IPC. Reopen includes launch, client setup, and configuration queries.
Client CPU and peak RSS cover each process's complete lifetime, including
validation. A reader's resource total covers both download and cache hit.
SQLite/WAL/SHM snapshots report file lengths and filesystem allocated bytes at
declared phases, without claiming peak disk usage. Sync-server RSS and MinIO's
Docker metrics are final snapshots, not peak measurements. OS/server caches are
uncontrolled and warm. The first 120-attempt diagnostic/A/A calibration is
recorded in the blob RFC §9.5. Both primary overhead intervals include zero;
observed A/A download differences reached 375 ms for TS and 889 ms for Rust at
500 MB. Keep the recorded noise floors and independent replication requirement
for candidate decisions.

Run the memory and real MinIO contracts for both cores with:

```sh
(cd rust && cargo build --release --locked -p syncular-bench)
SYNCULAR_BLOB_S3_TEST=1 SYNCULAR_NATIVE_BENCH="$PWD/rust/target/release/syncular-bench" \
  bun test bench/src/blob-lane.test.ts
```


## Blob lifecycle

`--workload blobs` runs TS clients through the engine or socket lane and Rust
clients through the socket lane. Its separate
attachment table contains one `blob_ref` column; the ordinary task schema stays
unchanged. The default profile covers 64 KiB, 2 MiB, and 16 MiB bodies. The 2 MiB
case uses two distinct bodies on the same clients. Each attempt owns a memory
server blob store and fresh writer, reader, and recovery clients.

The runner measures local staging, upload plus reference commit, fresh download,
cache hit, interrupted body consumption, and complete retry. The HTTP body fault
passes a prefix to the client, cancels the underlying response, then fails the
stream. A failed download must leave no cached body. A subsequent call must
re-authorize and fetch the full body. Every phase validates bytes outside its
timer; final checks verify reference rows, cache metadata, upload pins, and the
absence of network requests on cache hits. Each sample's `phases` records database
and blob-transport calls, failures, and inclusive durations for each operation.
SQL entries group statements by whitespace-normalized text and omit bound values.
SQL durations are subsets of method durations; transactions include nested SQL.
Do not sum these durations or add them to the phase time. Snapshot and delta
bookkeeping run outside phase timers. Aggregate method measurements also include
mutation and reference convergence between phases. CPU includes validation and
RSS is process-wide.

Successful transfers use inline HTTP bodies and the shipping Hono/blob transport
paths. Rust runs through the shipping native transport, with direct core or shared
command calls inside an isolated process. Native operation timers exclude stdio
serialization and parent parsing. Direct staging also excludes input-envelope
decoding; command staging includes it. The core's fetch result already contains
hexadecimal bytes, so native fetch time includes that encoding. Delivery timers
include stdio and parent parsing. Separate fields record request serialization,
response framing, response parsing, serialized byte counts, input hex encoding,
and output hex decoding. Framing covers UTF-8 decoding, newline search, and
joining message fragments; `responseScanChars` counts the character ranges
searched, and `responseChunks` counts received chunks. The reader searches each
new chunk once and joins each complete response once. Framing time is part of
delivery time. Exact-byte comparisons run after decoding timers.

`--boundary ffi` uses a Rust caller linked to the shipping C ABI. Its `ffi`
measurements replace `nativeOperationMs`: each phase records request JSON/C-string
construction, the complete C call, copying the returned string to host-owned
bytes, freeing the library string, and host JSON parsing. The C call includes
input parsing, core execution, event collection, and result serialization. Byte
counts include the NUL terminator. The caller frees each result exactly once
before parsing its owned copy and closes the handle once on exit. This profile
does not load a Swift, Kotlin, Flutter, React Native, or Tauri runtime.

The FFI owns its transport, so its lifecycle assertions use a server request trace
tagged by client identity. Trace reads occur outside delivery timers. The signed
URL fixture rejects forwarded host headers, and its trace records the truncated
response. Cache-hit reads must produce no request; recovery must call the
authorized endpoint again.

The Rust interruption fixture authorizes the ordinary blob request, then issues
a one-use signed URL. A private HTTP listener sends a prefix with the full body's
Content-Length and closes the connection. Rust must report a transport failure,
leave the cache empty, and re-request the authorized endpoint on retry. This
uses the native signed-URL fetch path; TS interrupts inline body consumption.
The native fixture retains orchestrator CPU/RSS alongside separate client process
resources. Per-phase native CPU/allocation attribution, successful presigned-storage
profiles, and language-binding delivery remain to measure.
Run the native lifecycle contracts with `SYNCULAR_NATIVE_BENCH` pointing at a
freshly built `syncular-bench` executable; the Rust CI job builds and runs them.
Before enabling native CLI contracts, run `cargo build --release --locked
--manifest-path rust/Cargo.toml -p syncular-bench`. The CLI always verifies a
release build; preparing it before tests keeps cold compilation outside the test
watchdog. CI prepares both debug and release profiles.

TS socket replay records operation construction/drain samples, all-round push
acknowledgements, and separate client lifetime CPU/peak memory. Earlier TS
socket replay artifacts used two clients in the controller process and aggregate
resource fields. Keep that boundary change explicit when comparing old results.
The engine replay lane retains its in-process setup.

Replay, restart, observation, blobs, purge and read artifacts record `clientSqlite`
for every client, including the old and reopened process in recovery workloads.
Each entry includes its role, client ID, process ID, SQLite version, journal mode
and synchronous setting. Native engine replay also records worker thread IDs.
File clients require WAL/FULL; memory clients require memory/FULL. A different
effective configuration fails the attempt. Metadata queries precede timed work;
reopened-client queries follow the reopen timer, and reads verify settings again
after measurement. Legacy `sqlite` fields retain their existing formats, including
the native read driver's version-row array.

`serverMetrics.database` records the actual SQLite version, memory journal and
FULL durability, or Postgres version and selected server settings. Postgres fields
are `version`, `versionNumber`, `synchronousCommit`, `fsync`, `fullPageWrites` and
`walSyncMethod` under `settings`. Setup reads those fields through the benchmark
pool before instrumentation starts. Metric resets retain this metadata and do
not query it again. Database URLs and credentials are excluded.

The SQLite benchmark server uses an in-memory database. File storage applies
to the client replicas. Use the explicit Postgres backend to measure a persistent
server; the client SQLite durability check does not describe server persistence.

TS process replay attributes SQL shapes and counts rows returned by successful
queries. Bound values and returned row contents stay out of measurements.
`clientSqlite.run` records actual transaction-control calls separately from
`database.transaction`: nested savepoints therefore remain distinguishable
from `COMMIT`. Their durations overlap outer database and drain timers. Full
outbox-read row counts measure pending bodies materialized for replay; bounded
encoder reads have their own SQL shape. Counts exclude construction after the
replay reset. Query timing excludes subsequent JSON decoding of operation bodies.

Server replay attribution distinguishes `storage.advanceClientCursor` from full
`putClientRecord` registration writes. Realtime ACKs use one atomic cursor UPDATE;
registration preserves the separate full-record path. The process replay contract
bounds full-record reads and writes independently of ACK count. Postgres artifacts
retain SQL shapes so an added round trip remains visible even when elapsed time
varies. The paired comparison and its unresolved replay regression are recorded
in RFC §9.34.


Async method and SQL-shape measurements include `pending`, `maxPending`, and
`overlappingCalls`. `pending` counts calls started in the current collection
epoch whose promises have not settled. `maxPending` records the peak count;
`overlappingCalls` counts starts while another call was pending. These fields
measure overlap at the instrumented method boundary. They do not distinguish
executor queueing from database execution. A reset starts a new collection epoch;
completion of a preceding call cannot decrement the new epoch's count.


Permission purge uses `--workload purge --lane socket --storage file` with TS
or Rust clients. `--sizes 2000,10000,100000` selects rows in the revoked project;
one additional row belongs to a retained grant. Rust supports direct and command
boundaries. The private server fixture removes the project grant through its
scope resolver. Grant removal completes before timing; the measured explicit
sync round includes authorization and local purge. Automatic discovery of a
grant change is outside this workload.

Each attempt verifies the revoked subscription and reason code, exact retained
row values, an unchanged authoritative commit sequence, and an empty outbox.
It closes the client, reopens the same SQLite file with the same identity in a
fresh process, and verifies the purged rows remain absent before and after
another sync. Artifacts separate client operation time, controller elapsed,
reopen time, SQL/transport attribution, and per-process lifetime resources.
Clients must report WAL and FULL durability. Validation reads remain bounded
across data sizes. Benchmark CI runs a reduced 2,000-row TS case.

```sh
bun run bench --workload purge --lane socket --storage file --trials 5
bun run bench --workload purge --core rust --lane socket --storage file --trials 5
bun run bench --workload purge --core rust --boundary command --lane socket --storage file --trials 5
```


## Swift read boundary

On macOS, add `--binding swift` to the Rust FFI read profile:

```sh
bun run bench --workload read --core rust --boundary ffi --binding swift --lane socket --storage file --iterations 100 --trials 5
```

The runner builds the native library with locked Cargo dependencies and the
`native-transport` feature in release mode. It compiles the shipping Swift SDK
as a separate optimized module, then links a private benchmark executable.
Builds stay under `bench/results/swift-build/`; the Swift package's `vendor/`
and public API remain unchanged. Artifacts record Swift compiler and build
commands, source hashes including bindings, executable hash, and both loaded
library paths and hashes. A different loaded library fails validation.

Each fresh client bootstraps the shared 1k/10k/100k task fixture over the shipping
socket transport. The Swift process measures `query` and `querySnapshot` calls
with the same SQL, parameters, and rows as the TS and Rust read profiles. Three
warmup cycles precede alternating query/snapshot order. Timers include Foundation
encoding, serial command dispatch, C ABI execution, response decoding, and SDK
result materialization. Validation and autorelease-pool drain follow each sample.
The SDK's event poll loop remains active with a dedicated serial delivery queue;
the benchmark installs no event callback. This profile measures no UI rendering.

The Swift profile exposes no raw SQLite timer or internal phase counters. Its
complete SDK durations have a different boundary from the Rust caller's FFI
`callNs`. Do not subtract independent runs to estimate wrapper overhead.
Configuration reads verify SQLite version, WAL for file storage or the memory
journal, and FULL durability. Exact results, unchanged revision, and empty outbox
are checked outside timing. Process elapsed includes controller delivery and
validation; CPU and peak RSS cover the complete client process lifetime.

Run the Swift contracts after building the profile:

```sh
SYNCULAR_SWIFT_BENCH="$PWD/bench/results/swift-build/swift-read" bun test bench/src/read-lane.test.ts bench/src/performance.test.ts
```

Kotlin, Flutter, React Native, and Tauri runtime performance remain unmeasured
by this profile. A Swift or FFI result does not establish their boundary costs.


## PostgreSQL WAL I/O diagnostics

Add `--pg-io` to an explicit Postgres workload to retain whole-attempt WAL I/O
and checkpoint counters. Use an isolated PostgreSQL 18 instance with
`track_wal_io_timing=on`; the observer rejects unsupported configuration and
waits for all other client connections to exit before reading counters. It
reads settings and statistics without changing durability or resetting counters.
The ordinary Postgres profile requires no I/O observer.

```sh
SYNCULAR_PG_URL=postgres://postgres@127.0.0.1:5432/syncular_bench bun run bench --workload replay --lane socket --backend postgres --storage file --sizes 1000 --trials 5 --pg-io
```

Each attempt's `postgresIo` contains server settings, `before` and `after`
snapshots of `pg_stat_io` WAL rows, `pg_stat_wal`, and `pg_stat_checkpointer`, plus
measurement boundaries. A counter reset or a failed diagnostic marks the
attempt failed and retains the result/error in the artifact. Bigint counters
retain their precision as strings when the driver returns big integers.

The interval includes server schema creation, bootstrap, validation, and cleanup.
The final snapshot follows closure of the benchmark's database sessions. WAL
counters remain cluster-wide, with PostgreSQL background processes represented
separately by backend type. They cannot isolate one commit, distinguish the
writer from reader ACKs, or be added to overlapping storage durations. Query
execution counts and method timings stay in the existing `serverMetrics` field.
`--pg-io` requires no `pg_stat_statements` extension and does not collect SQL text.

Run the optional database contract against the isolated instance:

```sh
SYNCULAR_PG_IO_TEST_URL=postgres://postgres@127.0.0.1:5432/syncular_bench bun test bench/src/pg-lane.test.ts
```


## TS sampling profiles

Add `--ts-profile` to TS socket replay, restart, commit-boundaries, fanout or
reconnect workloads. Each isolated client starts Bun's sampling profiler after
setup and before timed work, then stops it after convergence and before final
validation. The writer and each reader have separate captures. Start/stop RPCs,
profile formatting, compression and validation sit outside delivery timers.
Existing SQL and transport measurements remain available alongside the samples.

`writerStats.sampling` and reader `stats.sampling` contain a versioned envelope:
Bun version, nominal 1,000-microsecond interval, sample count, collection elapsed
time, and gzip/base64 data. Decode `data` as base64, decompress gzip, then parse
JSON to inspect Bun's original function/bytecode summaries, timestamped stacks
and source map. Runtime output has a structured `stackTraces` object even though
the installed Bun declaration describes a string array; the benchmark validates
the observed structure before recording it. Raw stacks retain source paths and
function locations, without recording SQL bindings or row values.

Sample counts describe observed stacks. Native waits can appear in those stacks;
counts multiplied by the nominal interval do not establish CPU time. Use the
existing SQL elapsed times and scoped process CPU to interpret them. Stack
categories overlap when one operation calls another. Monotonic trace timestamps
belong to their client process and cannot be subtracted across processes.
The collection interval includes benchmark protocol handling between its start
and stop commands. The stats CPU snapshot precedes profiler formatting and
compression; client lifetime resource counters include those costs. Small
fanout captures can contain few or zero samples. Sampling is opt-in and requires
paired overhead measurements for a performance investigation.

## Local responsiveness diagnostic

```sh
bun run --cwd bench bench:responsiveness --sizes 2500,5000,10000 --trials 3 --output results/responsiveness.json
```

The runner uses the TypeScript core with in-memory Bun SQLite and synthetic SSP2
responses. It measures both rows segments and SQLite images, with a managed FTS
projection. Each size receives one warmup before measured trials. It validates
final source and search counts, retained cached reads, and import/eviction
transaction counts. Existing output files are rejected.

`elapsedMs` measures the complete operation. `readElapsedMs` measures from
operation start until a read queued after the first committed change returns.
`firstReadMs` measures only that read's queue delay. `readBeforeCompletion` and
`rowsAtFirstRead` distinguish a read between chunks from one after all work.
These are scheduling diagnostics, not production latency percentiles; network,
OPFS storage, native bindings, and large first-page clears are outside the timer.
The browser recovery suite separately verifies committed-prefix reads and crash
recovery using real OPFS SQLite images.

## Native image imports with pending writes

```sh
SYNCULAR_IMPORT_BENCH_OUTPUT=/tmp/unique-import.json cargo test --manifest-path rust/Cargo.toml -p syncular-client --release --lib benchmark_unique_image_import -- --ignored --nocapture
```

This manual benchmark imports 10,240, 51,200, and 102,400 rows with a pending
local edit, a secondary unique index, FTS, and 8,192 unrelated cached rows. Each
size receives one warmup and three measured trials. The timer covers native
image application into in-memory SQLite, including committed chunks and pending
replay. It excludes image construction, transport, and final validation. The
artifact records raw times, full-rebuild counts, SQLite version, build mode, and
the compiled client source hash. An existing output path fails explicitly.
The ordinary Rust suite separately checks conflict semantics, typed primary
keys, rollback, and absence of unrelated-table rebuilds without timing thresholds.
