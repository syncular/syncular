# Storage reference

Look up how each shipped storage backend behaves: the materialized tables, row lookups, SQLite, Postgres, D1, the segment and blob stores, and the contract a custom adapter implements. This page is for backend developers who already chose a backend on [Choosing a database](/server-storage/).

::meta{for="Backend developers" first="server-storage"}

:::terms
- **Materialized table**: A synced table stored with typed columns beside the `_sync_*` columns.
- **Writer fence**: A per-partition schema version that rejects commits from processes running an older schema.
- **Log epoch**: A per-partition identifier that a restore rotates ([Backup and restore](/server-operations/#backup-and-restore)).
:::

## Materialized app tables

Every backend stores each synced table as a real table. It carries your typed columns plus the sync meta columns:

```sql
CREATE TABLE todos(
  _sync_partition       TEXT NOT NULL,
  _sync_row_id          TEXT NOT NULL,
  id                    TEXT NOT NULL,
  list_id               TEXT,
  title                 TEXT,
  done                  INTEGER,
  _sync_server_version  INTEGER NOT NULL,   -- BIGINT on Postgres
  _sync_scopes          TEXT NOT NULL,      -- JSONB on Postgres
  _sync_payload         BLOB NOT NULL,      -- BYTEA on Postgres
  _sync_column_versions BLOB,               -- BYTEA on Postgres
  PRIMARY KEY (_sync_partition, _sync_row_id)
);
```

The typed columns are a queryable projection: run live SQL, joins, and analytics against synced data in your server database, and the indexes declared in your migrations are created here too. The sync serve path (pull, bootstrap, segments) reads `_sync_payload`, the verbatim wire bytes, so server-side querying and the protocol stay decoupled.

`ensureSyncServerReady(config)` creates and migrates these tables before the server binds a port ([Server setup](/guide-server/)). The low-level `storage.ensureSchema` accepts a compiled schema directly.

### Query the projection

Every row of a synced table carries `_sync_partition`, and the primary key is `(_sync_partition, _sync_row_id)`. A server-side query over the typed columns must name the partition: `WHERE _sync_partition = ? AND owner_id = ? AND id = ?`. A query that omits it cannot use the primary key or any declared index, because each of them leads with `_sync_partition`. SQLite then scans the table or builds an automatic index for the statement. On 3,000,000 rows the lookup `WHERE owner_id = ? AND id = ?` scans at about 100 to 165 ms, and the same lookup with the partition named uses `sync_ix_by_owner_title` at about 0.6 ms ([bench lane](https://github.com/syncular/syncular/blob/main/bench/src/server-sqlite-lane.ts)).

A query that must run across partitions, or that filters by a column that is not covered by a declared index, needs an index that does not lead with the partition. Declare it on the server schema as `serverIndexes`:

```ts
const schema = {
  ...generated,
  tables: generated.tables.map((table) =>
    table.name === 'assertions'
      ? {
          ...table,
          serverIndexes: [
            { name: 'assertions_by_owner_id', columns: ['owner_id', 'id'] },
            {
              name: 'assertions_pending',
              columns: ['_sync_partition', 'owner_id'],
              where: "status = 'pending'",
            },
          ],
        }
      : table,
  ),
};
```

A `serverIndexes` entry never reaches a client and is never unique, because uniqueness is enforced per partition. Its `columns` are the physical columns in the order written; name `_sync_partition` or `_sync_row_id` where the index should lead with them. `where` is the predicate of a partial index, written in SQL that the server's dialect accepts. The physical name is `sync_ix_<name>_<fingerprint>`, where the fingerprint covers the columns and the predicate, so a changed definition drops the old index and creates the new one in the next version bump. The names share one namespace with the declared `indexes` of the table. The storage reconciles server indexes every time it opens a database whose schema version matches the running one: it creates a missing index and drops every Syncular-owned index the schema no longer names. Declaring, changing, or removing a `serverIndexes` entry needs no schema-version bump and no client re-bootstrap. Declared `indexes` still change only with a version bump. A Postgres build holds the migration lock while it creates an index, so writes wait for it. A table with `materialize: false` skips server indexes.

### Layout check

When the stored schema version equals the running one, `ensureSchema` still checks the database before serving, on all three backends. It compares the stored column layouts with the configured schema, then reads each synced table from the catalog (`PRAGMA table_info` on SQLite and D1, `pg_attribute` on Postgres). A missing table or column, a `_sync_*` column whose type or nullability differs from the declaration above, or a primary key other than `(_sync_partition, _sync_row_id)` fails the open with `StorageQueryError`:

| Code | Cause | `details` |
|---|---|---|
| `sync.storage.stored_layout_mismatch` | Stored layouts differ from the configured schema | `table`, `column` |
| `sync.storage.scope_patterns_changed` | A table declares scope patterns other than the recorded ones at the same schema version; a bump re-keys the table instead | `table`, `stored`, `configured` |
| `sync.storage.physical_layout_mismatch` | A synced table differs from the storage layout | `table`, `column`, `reason`, and `expected`/`actual` for a type or nullability mismatch |

`reason` is one of `missing_table`, `missing_column`, `type`, `nullability`, or `primary_key`. Neither refusal writes DDL. A table from before `_sync_column_versions` existed gains the column only through a schema-version bump ([version-only bumps](/guide-schema/#a-version-only-bump-server-internal-storage-changes)).

D1 also refuses a missing core table that its request path reads or writes (`sync_tombstones`, `sync_commits`, `sync_clients`, and the rest of the `sync_*` tables except `sync_backfill_checkpoints` and `sync_writer_fence`), because D1 creates those tables only in `migrate()` or during a schema upgrade. On D1 the check costs one `sqlite_master` read plus one `PRAGMA table_info` statement per synced table the first time a storage instance opens. A database from an earlier release gains the core-table columns it lacks, such as the `server_version` and `scopes` columns of `sync_tombstones`: D1 adds them in `migrate()`, in the core phase of a schema migration, and on that first open, after one statement that reads the columns of `sync_clients` and `sync_tombstones`; `SqliteServerStorage` adds them on construction and `PostgresServerStorage` in `migrate()`. The tombstone columns are nullable, and a tombstone written before them keeps the [delete precedence](/concepts-conflicts/#delete-precedence) rules that predate them: it answers `sync.row_deleted` to any actor, and a recreate over it starts one above the partition's delete floor.

On PostgreSQL, `migrate()` records a fingerprint of the core DDL as the comment of `sync_schema_meta`. A new storage instance on a database that carries the current fingerprint and every core table skips the DDL, and `ensureSchema` reads the schema marker, the incomplete checkpoints, and the catalog columns of every synced table in one statement. Opening a ready database therefore costs two statements for any number of tables, which matters behind Hyperdrive, where every Worker isolate and Durable Object wake builds a new instance. A database without the fingerprint, or with a core table dropped, gets the full DDL again.

A schema bump runs in one transaction behind `LOCK TABLE sync_partitions IN EXCLUSIVE MODE`, so every push of every partition waits for it. After taking the lock, the bump re-reads the schema marker: a concurrent `ensureSchema` that bumped first (another isolate, a Durable Object's first request) leaves nothing to do. A table whose layout gained columns has its stored payloads re-encoded with one `UPDATE` per 500 rows, and its logged changes in `sync_changes` the same way, so the live section serves changes logged before the bump under the new columns; and the scope-index and blob-reference entries of all retired tables leave in one statement each.

### The `materialize` flag

A per-table `materialize` flag on the server schema controls the projection:

- **Default `true`.** Tables whose every non-key, non-scope column is end-to-end encrypted default to `false`, since their projection would be columns of ciphertext. An explicit value always wins.
- **`materialize: false`** writes only the meta columns on push, skipping the row decode, and skips user indexes. Use it for very wide tables on D1, where the 100-bind-parameter cap holds a materialized row to roughly 95 app columns.
- **Changing the flag requires a schema-version bump.** Turning it on backfills the typed columns from stored payloads. Turning it off stops writing them, and the stale columns remain until you drop them manually.

The storage layout, scope index, and serve path are identical in both modes. The flag decides only whether the typed projection is populated.

## Read freshness

Commit maxima, scope indexes, commit windows, row reads, and authorization reads must see committed writes immediately. They cannot use a stale query cache or a lagging replica. If a push accepts sequence N but the pull maximum is below N, the server returns `sync.storage_stale_read`. The push stays committed; repair the storage configuration before retrying its original idempotency key.

With Cloudflare Hyperdrive, pass a cache-disabled binding to `PostgresServerStorage` and to authentication and scope resolution. Hyperdrive enables query caching by default, and writes do not invalidate cached SELECT results. The default cache can serve an older result for 60 seconds plus a 15-second revalidation window ([Hyperdrive query caching](https://developers.cloudflare.com/hyperdrive/concepts/query-caching/)). Durable Object serialization does not change that cache contract.

## SQLite

`SqliteServerStorage` comes from `@syncular/server/sqlite`. Pass `'./data.db'` or `':memory:'`. The export selects `bun:sqlite` on Bun and built-in `node:sqlite` on Node 22.13 or newer. The server manages all of its own tables, the `sync_*` internals plus the materialized app tables: your app migrations feed typegen, and the server derives its DDL from the compiled schema.

SQLite and D1 row replacement and deletion remove the old row's exact scope entries through the existing scope primary key. The backend reads the old scope map before changing the row and keeps the deletion and row change in one transaction (one atomic batch on D1). The Postgres implementation keeps its row-ID predicate.

## Postgres

`PostgresServerStorage` implements the `ServerStorage` contract with the inverted scope index carried as **covering indexes**, so scope fanout runs as an index range scan. A server test asserts through `EXPLAIN` that the fanout candidate scans stay index-driven. `storage.migrate()` applies the DDL idempotently, so calling it on every boot is safe.

### Driver wiring

The server library never imports a Postgres driver. You wire yours through the minimal `PgExecutor` interface: `query(text, params)` plus a `transaction(fn)` scope. Bun.sql and node-postgres each adapt in about 20 lines:

```ts title="src/storage.ts"
import {
  PostgresServerStorage,
  type PgExecutor,
  type PgQueryable,
} from '@syncular/server';

function bunSqlExecutor(sql: import('bun').SQL): PgExecutor {
  const over = (h: any): PgQueryable => ({
    async query(text, params) {
      const rows = await h.unsafe(text, params ? [...params] : []);
      return { rows };
    },
  });
  return {
    query: over(sql).query,
    transaction: (fn) => sql.begin((tx: any) => fn(over(tx))),
    close: () => sql.end(),
  };
}

const storage = new PostgresServerStorage(
  bunSqlExecutor(new Bun.SQL(process.env.DATABASE_URL!)),
);
await storage.migrate();
```

`query` returns `{ rows }`. The storage reads no affected-row count: every write whose outcome matters ends in `RETURNING` and counts the returned rows, because Bun.sql reports no count for a statement without result rows.

Drivers decode `int8` differently (node-postgres returns `string`, Bun.sql returns `bigint`). The storage layer coerces every sequence read through `Number(...)`, so no type-parser configuration is needed. The node-postgres adapter and the full wiring notes are in the [server README](https://github.com/syncular/syncular/blob/main/packages/server/README.md).

### Push path

A push request locks the partition row with `SELECT ... FOR UPDATE` and reads its `max_commit_seq` there. The lock freezes that cursor until `COMMIT`, so the storage numbers the request's commits without another read; the statement that appends them advances the cursor by their count and fails the transaction when it returns a value other than the one the storage computed. Sequences are dense and gap-free, concurrent pushes to one partition serialize, and pushes to different partitions never contend.

- **One transaction per request.** The commits of one push request share one transaction ([SPEC §6.4](https://github.com/syncular/syncular/blob/main/docs/SPEC.md#64-atomicity-and-ordering)). A new partition requires initialization and a second lock query to serialize concurrent first writers. The statement after the lock is the admission statement: it runs the outbox settlement and the watermark of [SPEC §6.3.2](https://github.com/syncular/syncular/blob/main/docs/SPEC.md#632-per-outbox-acknowledged-watermark) and reads the serve gate, the idempotency record of every commit in the request, and the row read-ahead of every commit. Realtime notifications leave after `COMMIT`, one per applied commit. A failure that is not a commit's own rejection (a lost connection, a storage error other than a constraint violation, an exception in a hook) rolls back the whole request, and the client retries it.
- **Held-back writes.** The transaction holds a commit's upserts, its blob-reference sets and its commit append in memory. A commit that closes adds its result, and the closed commits' writes reach the database together with the transaction's next statement, or in one statement before `COMMIT`. A read by primary key answers a held-back row from memory and writes nothing. A registered query writes the held-back writes first only when its generated table set names a table they change (a row of the table, or a commit-log change to it); a scan, read-ahead or tombstone read does the same for its one table. A delete or an upsert into a table with a unique index writes them first in every case. Those writes reach the database behind the open commit's `SAVEPOINT`; a rejected commit rolls back to it and the request's earlier commits keep their writes. A commit rejected before any of its writes reached the database discards them and takes no savepoint. A rollback does not consume a commit sequence.
- **Constraint on a closed commit.** A relational constraint that fails on the held-back writes of a commit that already closed aborts the transaction, so no commit can be rejected alone. The push layer rolls the request back and runs it once more with every commit written behind its savepoint before it closes; the rerun rejects the failing commit with `sync.constraint_violation` and applies the others. Only a constraint on a table without a unique index reaches this path, such as a `CHECK` the host adds.
- **Write statement.** One statement writes the upserts, scope-index entries and blob-reference sets of every held-back row, one group per table, together with the commits: the partition cursor and delete floor, the commit rows, every change row with its inverted scope entries, the delete tombstones, and the results. The change, commit, tombstone and result lists bind as JSON text, so their size does not change the parameter count; rows bind their columns, and a row set above 30,000 parameters continues in further statements. A change that a later upsert revives in the same commit (a scope move) leaves no tombstone. Serialized scopes bind as text before JSONB parsing so driver JSON encoding cannot turn them into a JSON string; a `json` column binds the same way, because Bun.sql JSON-encodes a string bound to `jsonb` and would store each document as a JSON string. Empty-scope changes still enter the log.
- **Budget.** A request whose commits read nothing their own writes changed runs 5 statements from `BEGIN` to `COMMIT`: `BEGIN`, the lock, the admission statement, the write statement and `COMMIT`. That holds for one 7-operation commit over two tables and for 10 one-row commits alike; 0.79 ran 10 statements for one one-row commit and 37 for 10. A commit validator's `getRow` reads add one statement each. A registered query or scan in a validator adds itself; one that reads no table the request's held-back writes change runs before the write statement, so one commit with a one-query validator runs 6 statements, the query among them. A query or scan over a table the request has written adds the commit's savepoint and the write of its rows ahead of the query, and the next commit's statement carries the closed commit's append and result: such a commit runs 7 statements and the query. The query's `maxCommitSeq` comes from the lock read. A commit rejected before its writes reached the database adds nothing, and one rejected after adds its `ROLLBACK TO SAVEPOINT`. An idempotent replay runs the lock and the admission statement.
- **Reference reads.** Declared-reference enforcement reads every parent row a commit names in one candidate-state statement per parent table. A fight start that points its chronicle row and three combatants at one fight pays one read-back for that table, where the per-reference read paid four. SQLite and D1 answer the batch with one primary-key lookup per distinct parent.

### Pull path

An HTTP `POST /sync` request and a realtime socket round run the same handler. A pull starts the live-section read and the first snapshot page of every bootstrapping unit before it awaits any of them, then re-reads the pruning horizon once. The live section is one `readLiveWindow` call for every live unit: it takes candidate commits from the change-scope index `(partition, var, value, commit_seq)`, one index range per distinct unit scope map, and verifies the full scope match against the stored change scopes. A unit with several variables seeks the variable whose value has the fewest change-scope entries, counted with the capped probe `scanRows` uses, one statement per probe round for all units of the pull, and remembered per scope map in the same 1,024-entry memory; a stale choice changes which range the read seeks, never which changes it sizes or returns. The candidate read also counts, per key, the changes each candidate holds whose scopes carry the key's whole scope map, and their stored bytes; that count bounds what the candidate delivers, and a commit past the byte budget names only the units whose keys read it. It sizes the candidates in commit order and stops after the one whose running count reaches the rest of `limitCommits` or whose running bytes pass the byte budget, so it sizes the commits a page delivers and at most one more. Each change's scopes expand once and find the keys that seek their entry in one lookup, so sizing a commit costs one lookup per scope entry of its changes plus one scope-map check per key found, whatever the number of unit keys. On 400 commits of 200 changes across 120 unit keys, the first page of a pull with a 1,000-change budget sizes 5 candidates in 16 ms on PostgreSQL 17; before 0.99.0 it sized all 400 in 1,612 ms. The change read then seeks only the candidate commits the byte budget admits and whose counts reach the rest of `limitCommits`, each by `(partition, commit_seq)`, and reads more only while the exact cut is not reached. A page therefore loads about the changes it delivers, and a client far behind reads each change once. A quiet pull reads one index range per distinct unit key and returns no commit. `PostgresServerStorage` queues the snapshot page reads issued in one microtask turn and sends them as one statement per read kind. A snapshot statement takes its candidates from the scope index with a subquery that names no table and joins the payload columns of every table in the batch through one `UNION ALL` branch per table. A custom `ServerStorage` receives the `readLiveWindow` and `scanRows` calls of one pull concurrently and may batch them the same way.

`scanRows` seeks the scope index with one variable of its filter and checks the other variables against the stored scopes of each candidate row. With one variable there is nothing to choose. With two or more, every shipped storage first counts each variable's index entries for its values in one statement, stopping at max(1,024, `limit`) entries per variable, and seeks the variable with the fewest. While the fewest count reaches that cap for several variables, the storage counts those variables again with a fourfold cap. It stops at the first cap above the smallest count, so its last round reads at most four times that count per variable, and it takes the variable with the fewest entries, the alphabetically first of equal counts. A variable with no entry for its values ends the scan in that one statement with no rows. The storage remembers the choice for up to 1,024 filters, so the later pages of a bootstrap do not count again, and a scan and an extent count of one filter that start together share one count; the choice changes which index range the scan reads, never which rows it returns. On PostgreSQL with 100,000 rows of one availability and one content set, split into 20 releases of 5,000 rows, the bootstrap of one release reads 57,000 index entries in 9 statements, where seeking the availability read 100,000 in 101; a release without rows costs one statement and 2,048 entries, where it cost 1,563 statements and 100,000 entries. Before 0.97.0 the cap stopped at 65,536, so a release of 80,000 rows tied with its availability (330,000 rows) and its set (130,000 rows), and the scan sought the availability: the first page took 206 statements and 17.1 to 18.0 s, where it now takes 6 statements and 60 to 81 ms warm. The Rust local authority picks the variable the same way, once per bootstrap section.

A page reads at most `limit` index entries per value of the sought variable, in `row_id` order. PostgreSQL reads one LIMITed index range per value and merges them; SQLite and D1 end the range at the smallest of the values' `limit`th entries after the cursor. On PostgreSQL 17 with a 200,000-row release, a 1,000-row page takes 12 to 15 ms warm at any depth. Before 0.97.0 a page read and sorted every entry after the cursor before its LIMIT: 114 to 121 ms warm at the start of the release, and 12.7 s for the first page after a restart with the page cache dropped.

`countScopedRows({ table, scopeFilter })` counts the rows `scanRows` returns for the same filter from the start of the table. A bootstrap calls it once per covered table that its stored images do not cover when it takes a fresh pin, and states the sum with the stored images' row counts to the client as the unit's extent ([sync progress](/platform-web-realtime/#sync-progress), [image reuse](/concepts-bootstrap/#publishing-images-from-another-host)). It reads only the scope index, never the row table, and takes one of two plans by the entries of the variable `scanRows` seeks, read up to 4,096. Under 4,096 it reads that variable's range and looks up each candidate in every other variable of the filter by the full primary key, so its cost follows the seek range however many entries the other variables hold. From 4,096 entries on it reads one index range per variable of the filter, each once, and counts the rows that hold an entry for every variable; from that size on a lookup per candidate costs more than the ranges. Before 0.109.0 every count read the ranges, and before 0.103.0 it sought the other variables once per candidate row through the by-row index and the heap, about 175,000 seeks for an 87,000-row release under two more variables. `PostgresServerStorage` sends the counts of one pull as one statement. A custom `ServerStorage` implements the method; it is required.

`boundScopedRows({ table, scopeFilter, limit })` returns the fewest scope-index entries any variable of the filter holds for its values, counted up to `limit`. A row holds one entry per variable, so the result bounds what `countScopedRows` returns, capped at `limit`. The pull reads it at the start of each table on the sqlite lane with `limit` one past a rows page: a bound within one rows page starts the table on rows without a reuse lookup. It reads at most `limit` scope-index entries per variable and never the row table. `PostgresServerStorage` sends the bounds of one pull as one statement. A custom `ServerStorage` implements the method; it is required since 0.110.0.

On PostgreSQL 17 with 237,500 rows under three scope variables (150,000 codes and 87,500 relations; release, availability and content set), each count on a fresh storage, so it also ran its selectivity probe as a per-request host does, the median of 5 warm counts was:

| Filter | Entries per variable | 0.108.2 | 0.109.0 |
|---|---|---|---|
| A small release's relations | 233 release; 87,300 availability; 87,500 set | 36.5 ms, 3 statements | 1.3 ms, 2 statements |
| A small release's codes | 1,000 against 140,000 and 150,000 | 63.4 ms, 4 statements | 6.5 ms, 2 statements |
| A release's codes | 7,000 against 140,000 and 150,000 | 61.8 ms, 6 statements | 58.0 ms, 4 statements |
| A large release's codes | 87,000 against 140,000 and 150,000 | 140.6 ms, 8 statements | 103.9 ms, 6 statements |
| A large release's relations | 87,267 against 87,300 and 87,500 | 71.9 ms, 8 statements | 72.4 ms, 6 statements |

Repeated runs of one version varied by up to 25 percent. The statements are the probe rounds and the count. The Postgres bench lane (`SYNCULAR_PG_URL`) reports a 175-row release against two full-table variables as `narrow extent count`.

### Multi-instance fanout

Behind a load balancer, a commit applied on instance A reaches A's local realtime sessions in memory. A socket connected to instance B needs a bridge. `PostgresFanout` bridges over LISTEN/NOTIFY: the originating instance notifies `syncular_commit`, every instance's listen loop wakes its local hub, and remote sessions re-pull the delta from the shared Postgres they already read from. The NOTIFY payload only wakes listeners and stays small and capped, so only cross-instance delivery pays for a re-pull. Single-instance deployments install no fanout.

```ts title="src/storage.ts"
import { PostgresFanout, type PgNotificationConnection } from '@syncular/server';

const sql = new Bun.SQL(process.env.DATABASE_URL_DIRECT!); // unpooled
const conn: PgNotificationConnection = {
  listen: (channel, handler, onListen) =>
    sql.listen(channel, handler, onListen).then(() => {}),
  notify: (channel, payload) => sql.notify(channel, payload).then(() => {}),
};
const fanout = new PostgresFanout(conn);
await fanout.install(hub); // start the LISTEN loop
// after a push commit lands:
await fanout.notifyCommit(partition, commitSeq);
```

Postgres delivers a notification only to sessions listening when it commits. A listener session that drops (server restart, failover, a suspended serverless compute) misses every commit until it listens again. The connection calls `onListen` each time LISTEN takes effect, and every call after the first wakes all local sessions with `catchup-required`, so they re-pull what the gap hid. Bun.sql and postgres.js reconnect a dropped listener with backoff, re-subscribe, and call `onListen` again. With node-postgres, reconnect the dedicated `Client` on `end` and call `onListen` after each `LISTEN`. A connection that never calls `onListen` again leaves its instance's sessions without wake-ups until their next sync round.

LISTEN needs a session-mode connection. A pooler in transaction mode (PgBouncer with `pool_mode=transaction`) does not support it, so give the fanout the direct connection string. Storage can keep the pooled one.

### Neon

Neon serves its pooled endpoint, the hostname with the `-pooler` suffix, through PgBouncer in transaction mode and lists LISTEN/NOTIFY as unsupported there ([Neon connection pooling](https://neon.com/docs/connect/connection-pooling)). Build the fanout connection from the direct connection string, the same hostname without `-pooler`.

A Neon compute with scale-to-zero suspends after 5 minutes without queries and closes every session, the fanout listener included ([Neon scale to zero](https://neon.com/docs/introduction/scale-to-zero)). Bun.sql reconnects the listener, which starts the compute again, and Neon counts every new connection as activity. A compute therefore does not stay suspended while an instance runs `PostgresFanout`. A single instance installs no fanout and opens no listener.

## Cloudflare D1

D1 is SQLite behind an async, batch-at-a-time API. `D1ServerStorage` shares the schema and value codecs with `SqliteServerStorage` and differs only in execution shape: the concurrent page reads of a pull leave as one `db.batch` round trip. It ships in `@syncular/server`. A push reads the stored row and the delete tombstone of every row its operations name in one `db.batch` of two statements per table, and the operations read that snapshot; a push of 8 operations issues 6 `db.batch` calls, where it issued 21 when each operation read its own row. A push request reads the serve gate and the idempotency records of all its commits once, and each commit writes its rows, its commit entry and its result as one atomic `db.batch`. D1 cannot read a transaction's buffered writes, so a later commit of the request reads the earlier ones from D1 itself; a failure after a commit's batch leaves that commit applied, the server still sends its realtime notification before the request fails, and the client's retry replays it as `cached`. A scope scan binds its values as one JSON array expanded with `json_each`, so a scan over 150 scope values stays under D1's 100-parameter cap. `SqliteServerStorage` and `D1ServerStorage` no longer create `sync_row_scopes_by_row`, because it made the planner walk the index in row order for a scan of two or more scope values instead of seeking the primary key per value. The DDL drops it from an existing database: `SqliteServerStorage` on every construction, `D1ServerStorage` in `migrate()` and in the core phase of a schema migration, so a D1 database that stays on one schema version keeps the index until one of those runs. Per-partition write serialization, the migration workflow, and the Durable Object are on [Cloudflare Workers](/server-workers/#advanced-d1-storage).

## Segment stores

Bootstrap segments are **TTL cache entries** with a default 24 h lifetime and hold no durable state. Three backends pass the shared contract suite:

| Backend | Use |
|---|---|
| `MemorySegmentStore` | Tests, single process |
| `SqliteSegmentStore` | Single node |
| `S3SegmentStore` | Production, any S3-compatible store (AWS S3, Cloudflare R2, MinIO), dependency-free |

`S3SegmentStore` hand-rolls SigV4 over `fetch` (no AWS SDK) and uses a deterministic content-addressed key layout, so every lookup is a direct GET or HEAD by key, with no LIST call. For R2 it takes `endpoint: 'https://<account-id>.r2.cloudflarestorage.com'` with `region: 'auto'`.

A pull stores up to six rows segments at once ([request limits](/guide-server/#request-limits)), so a custom store must accept concurrent `put` calls, including two of the same bytes under different scope digests, and keep both digests. Each built-in store writes a segment's bytes before its record.

For zero-egress bootstrap storms, add signed URLs. Native HMAC (`SignedUrlConfig`) has you serve the bytes and verify the token. Delegated presign (`s3PresignedUrls(store)`) has the object store enforce the grant, so the sync server never proxies segment bytes. Both emit identical descriptors, and clients cannot tell them apart. Keep the direct-download endpoint mounted as the mandatory fallback.

A CDN can cache segment objects by path alone, because the key is the content address and clients verify the hash after download. It must never cache the authorization decision: cache on the path, keep forwarding the query for origin auth, and align the CDN TTL with the store `ttlMs`.

### Cost of a direct download

`GET /segments/:id` re-authorizes every download ([SPEC §5.5](https://github.com/syncular/syncular/blob/main/docs/SPEC.md#55-direct-download-endpoint-and-re-authorization)): the server calls `authenticate`, then `resolveScopes`, and reads the partition registry and the highest backfill checkpoint version in one statement. A bootstrap that references 59 segments therefore runs `resolveScopes` 59 times. The server passes the download's requested scopes as `requested` with `phase: 'segment-download'`, so a resolver that walks an authority graph can answer for those values only ([Authentication](/guide-auth/#segment-downloads)).

Signed URLs remove that cost. The pull mints them right after its one `resolveScopes` call, and a download through a signed URL runs neither `authenticate` nor `resolveScopes`. A revoked actor keeps the URLs it already holds until their TTL elapses, so set the signed-URL TTL to the revocation delay you accept.

## Blob stores

File-attachment bytes use the same backend spread: `MemoryBlobStore`, `SqliteBlobStore`, and `S3BlobStore` (S3, R2, MinIO, with the same SigV4, the same content-addressed layout, and partition-scoped keys).

Blobs are durable and never expire. A blob referenced by a live row must stay downloadable indefinitely, so `S3BlobStore` has no `ttlMs` and maps to no lifecycle rule.

:::warning{title="No lifecycle rule on the blob prefix"}
An S3 or R2 lifecycle-expiration rule on the `blob/` prefix deletes attachments that live rows still reference. Reclamation is reference-driven: the scheduled `sweepOrphanBlobs` pass deletes only blobs that no live row references ([Blob GC](/server-operations/#blob-gc)).
:::

Two independent presign switches take the server out of the blob byte path. `blobSignedUrls: s3PresignedBlobUrls(blobs)` issues presigned download URLs after the row-derived authorization check. `blobUploadUrls: s3PresignedBlobUploads(blobs)` mints direct-to-storage upload grants that sign `content-length` and `x-amz-checksum-sha256`, so S3, R2 and MinIO refuse a PUT of another size or other bytes. Without them, clients stream through the direct `PUT /blobs/:blobId` endpoint.

## Upgrading a server database

- **Increment the schema version.** Declared server indexes lead with `_sync_partition`, and unique values are enforced within each partition. The generated client index columns are unchanged. When upgrading an existing server database, increment the application schema version and regenerate the schema before starting the server. The schema migration compares each Syncular-owned index (physical name prefix `sync_ix_`) with its declaration. An index with the declared name, uniqueness, and key columns (partition first) stays in place. Every other owned index is dropped and re-created, and a missing one is created, so a bump over a multi-gigabyte table pays only for changed or new indexes. Reopening the same schema version does not rebuild old indexes. Operator indexes and constraint-owned indexes stay outside the diff.
- **Fence old processes.** A schema migration on SQLite or Postgres raises the writer fence of every existing partition to the new schema version inside the migration transaction. A process still running the previous schema then fails any commit it appends, including server-side writes through `storage.begin()`, with `sync.storage.writer_fence_rejected`, so it never stores payloads in the previous layout. Migrate the database, then replace the old processes; their requests fail until you replace them.
- **Table removal.** Removing a table in a schema migration also deletes its blob references. References from retained tables keep protecting their blobs from garbage collection.
- **Scope pattern changes.** A bump that changes a table's scope patterns re-keys the table in the migration transaction: it decodes every stored payload, writes `_sync_scopes` and the table's `sync_row_scopes` entries, deletes the table's `sync_tombstones` rows, raises `max_commit_seq` of every partition by one, and records the new value as the table's horizon in `sync_table_horizons` (`partition`, `tbl`, `commit_seq`), leaving `horizon_seq` unchanged ([Changing a table's scope patterns](/concepts-schema-upgrades/#changing-a-tables-scope-patterns)). On 100,000 rows it takes 685 ms on file-backed SQLite and 2.5 s on PGlite, and writes wait for it. A row without a value for a new pattern fails the bump with `sync.storage.scope_value_missing` (`table`, `variable`, `rowId`) and rolls it back. D1 checks every re-keyed row in the read-only prepare phase, before any DDL, and releases the migration claim when it refuses, so the database keeps serving its previous version.
- **Concurrent boot.** `PostgresServerStorage.migrate()` takes a transaction-scoped advisory lock, so several processes can call it at boot on an empty database; the others wait, then find the current fingerprint and return. SQLite is a single file and opens one writer at a time.
- **D1.** D1 upgrades save progress between Worker invocations. Run `D1ServerStorage.migrateSchema` until it returns `complete: true` before admitting traffic ([D1 schema migration](/server-workers/#schema-migration)).

### Concurrent pulls during pruning

A pull reads its live section and rechecks the retention horizon before it emits the first unit section. Pruning during that read answers the live section or the affected unit with `reset` (`sync.cursor_expired`). Both client cores report the reset, and `syncUntilIdle` follows it with a fresh bootstrap.

Realtime sessions track commit notification order, including commits outside their registered scopes. A sequence gap, duplicate, or regression sends a catch-up wake. A catch-up acknowledgment advances the notification watermark before deltas resume.

## Advanced: row lookups for trusted server code

Syncular has four lookup shapes. Do not turn a server search need into a client scope unless clients need to subscribe by that dimension.

| Need | API or pattern | Authorization meaning |
|---|---|---|
| One known row | `getRow(table, rowId)` | Trusted partition-local primary-key read |
| N known rows by primary key | `getRows(table, rowIds)` | Trusted partition-local batch read; absent ids are missing |
| Rows in a client delivery scope | `scanRows({ scopeFilter, ... })` | Syncular scope-index scan; at least one variable is mandatory |
| Exact authoritative lookup by app columns | `scanRowsByIndex({ index, values, ... })` | Trusted server-host relational-index scan; never a client scope |
| Exact index lookup on a push transaction | `read.scanRowsByIndex` / `command.scanRowsByIndex` | Trusted candidate-state index scan; no scope filter |
| Ordered or range work queue, or derived topology | Atomically maintained reverse-index or queue rows | Explicit application projection with its own completeness invariant |

`getRows` is the batch form of `getRow`, exposed as `read.getRows` on the whole-commit reader and as `command.getRows` on a registered command. It takes no scope filter and no page bound, because the caller already holds partition authority. An absent id is missing from the map, a repeated id reads once, and a staged sibling upsert or delete is visible exactly as with `getRow`. Postgres binds the ids as one array and issues one statement for any count; SQLite and D1 issue one lookup per id. A custom transaction without the capability answers with one `getRow` per id.

`scanRowsByIndex` is the reader's same-name index lookup: `read.scanRowsByIndex` on the whole-commit validator and `command.scanRowsByIndex` on a registered command run the statement on the push transaction, so the page is the commit's final candidate state. A staged sibling upsert is present and a staged delete is absent. The values form the complete index tuple, `afterRowId` is an exclusive keyset cursor, and `limit` defaults to 100 with the same 1 through 1,000 bound. The reader applies no scope filter and no actor scope authorization, exactly as with `scanRows`: the whole-commit reader is partition authority, and a command's `authorize` callback gates the lookup the way `queryAuthoritative` does. `getRow` and `getRows` on a command do filter by the actor's scopes. Unknown indexes, non-materialized tables, value-count mismatches, and invalid bounds fail with the storage's `StorageQueryError.code`.

An empty or omitted `scopeFilter` never means "all rows". Every shipped adapter throws `StorageQueryError` with `code: 'sync.storage.scan_requires_scope'`, so an empty result cannot hide an unsupported administrative scan. A relational index does not make its columns available to `scanRows`; scope indexes and SQL indexes solve different problems.

### Trusted alternate lookup

Suppose encryption-key grants sync only to their exact user, but revoking a clinic must revoke every grant in that clinic. Keep the client scope small and declare an ordinary relational index for the authoritative lookup:

```ts title="src/schema.ts"
const schema: ServerSchema = {
  version: 12,
  tables: [{
    name: 'device_encryption_key_grants',
    columns: [
      { name: 'id', type: 'string', nullable: false },
      { name: 'user_id', type: 'string', nullable: false },
      { name: 'clinic_id', type: 'string', nullable: false },
      { name: 'wrapped_key', type: 'bytes', nullable: false },
    ],
    primaryKey: 'id',
    scopes: ['user:{user_id}'],
    indexes: [{
      name: 'device_key_grants_by_clinic',
      columns: ['clinic_id'],
    }],
  }],
};
```

The index does not enter `declaredVariables`, named-query scope coverage, a unit, or `resolveScopes`. A client can request only `user_id`; knowing the clinic ID or index name grants nothing. Trusted host code uses the exact index inside the same authoritative transaction:

```ts title="src/revoke-clinic.ts"
const tx = await storage.begin(partition);
if (tx.scanRowsByIndex === undefined) {
  throw new Error('storage adapter lacks trusted relational-index scans');
}

let afterRowId: string | null = null;
for (;;) {
  const page = await tx.scanRowsByIndex({
    table: 'device_encryption_key_grants',
    index: 'device_key_grants_by_clinic',
    values: [clinicId],    // one exact value per declared index column
    afterRowId,
    limit: 250,            // required integer, 1..1,000
  });
  for (const grant of page) {
    await tx.deleteRow('device_encryption_key_grants', grant.rowId);
  }
  if (page.length < 250) break;
  afterRowId = page.at(-1)?.rowId ?? null;
}
await tx.commit();
```

SQLite, Postgres, and D1 implement ordered keyset pagination and transaction-local read-your-own-writes. The table must be materialized, the named index must exist, and every index column receives one exact value. Failures use privacy-safe `StorageQueryError.code` values. The API exists only on `@syncular/server` storage capabilities and is unreachable through SSP2. Never wrap it in a route that accepts table, index, or value choices from an untrusted client. A custom storage adapter may omit this capability, and the command then fails closed as above.

`values` is a complete, order-sensitive tuple, and a SQL-style leading-prefix request is unsupported. For an index declared as `columns: ['clinic_id', 'state', 'id']`, only `values: [clinicId, state, id]` is valid. `values: [clinicId]` fails with `sync.storage.index_value_count_mismatch` and does not enumerate the clinic. If a command needs that enumeration, declare a dedicated `columns: ['clinic_id']` index and query it with one value. Trusted prefix and range scans are outside this API.

A provider webhook uses the same shape. Declare `clinics_by_workos_organization` over `workos_organization_id`, resolve the exact clinic, then use another declared index or a known primary key from there. The external tenant identifier never becomes an actor scope.

### When a reverse-index row is still correct

`scanRowsByIndex` is exact and offers no arbitrary SQL or range query. A time-ordered expiry worker, a custom adapter without the capability, or a derived relationship that is not a column on the target row needs an application projection. Model a small reverse-index or queue table whose row ID begins with the lookup or sortable timestamp. Give it a dedicated server scope that `resolveScopes` never grants to application actors. Create and delete that projection in the same authoritative transaction as the domain change. Validate the projection's target row and rebuild it with an idempotent repair job. Tests must prove completeness (every live target has the expected index row) and isolation (an application actor cannot subscribe even when it knows IDs).

Multiple scope variables are independent authorization dimensions, so they are neither alternate indexes nor paired tuples. Use a parent-and-child scope only when both values are real client delivery fences. Use the trusted relational lookup for an exact server command. Use a reverse projection when the lookup is derived, ordered, or ranged.

## Advanced: writing a storage adapter

A custom `ServerStorage` implements these atomic operations on top of the shared contract suite in [`packages/server/test/storage-contract.ts`](https://github.com/syncular/syncular/blob/main/packages/server/test/storage-contract.ts).

| Method | Contract |
|---|---|
| `advanceClientCursor(partition, clientId, actorId, logEpoch, cursor, updatedAtMs)` | The realtime acknowledgment path. Raise the existing record's cursor and timestamp, each to its maximum, atomically; cap the cursor at the lowest non-negative cursor of the record's catching-up units. Check the actor and the current partition log epoch. Leave missing records unchanged and preserve actor, wire version, registration list and catching-up units. SQLite, Postgres, and D1 perform one update without reading or serializing the registration list. |
| `putClientRecord` | Write the record of a completed round. A record without `registration` keeps the stored registration list and digest; a round writes them only when its list traveled. Registering new units can lower the retention cursor floor. |
| `getActiveClientCursorFloor(partition, cutoffMs)` | Return the minimum non-negative cursor whose `updatedAtMs >= cutoffMs`, or `null` when no client qualifies. A bootstrapping client at cursor -1 holds no cursor. Pruning and admin horizon status use this scalar aggregate; `listClientCursors` remains the explicit listing interface. |
| `getPartitionLogEpoch(partition)` | A point read that leaves the last-authenticated timestamp unchanged. `pruneCommitLog` reads it before computing retention inputs. |
| `pruneCommitsThrough(partition, { logEpoch, throughSeq })` | In one transaction: verify the epoch, compute `max(currentHorizon, throughSeq)`, advance the horizon, and delete commit, change, and scope records and table horizons through it. Return `{ previousHorizonSeq, horizonSeq, removedCommits }`. Serialize it with restore rotation. An epoch mismatch rejects before deleting. A retry cleans up even when the horizon already covers the requested sequence. |
| `setHorizonSeq` | A monotonic update. |
| `getHorizons(partition)` | Return `{ seq, tables }` in one read: `horizonSeq`, and re-keyed table → the commit sequence number its re-key took (SPEC §4.6). A pull calls it at its start and at the horizon recheck. The re-key writes a table horizon in the upgrade transaction, and pruning deletes one at or below the new horizon. |

The built-in adapters implement this contract. The D1 adapter requires partition coordination; call pruning through the Durable Object maintenance method ([Maintenance on a schedule](/server-workers/#schedule-maintenance)).

### SQLite image builders

A custom `sqliteImageBuilder` returns `Promise<{ bytes, rowCount }>` and receives `rowBatches`, an iterable or async iterable of row arrays from the range's start to the table's end, and `maxBytes`, the `maxImageSegmentBytes` limit. Loop with `for await (const rows of input.rowBatches)`, insert rows into the dedicated image database in order, and stop before the row that could carry the file past `maxBytes`; always take the first row. Write the number of rows taken into `_syncular_segment` and return it as `rowCount`. The server starts the next range image after the last row taken. `writeSqliteImage(db, input)` implements this cut and returns the count. Await `buildSqliteImage(input)` when calling the built-in Bun or Node builder directly.

The server shares in-flight builds for the same storage pair and artifact identity after authorization. Sharing is local to one process, and signed URL grants stay per request. The first eligibility probe reads at most `limitSnapshotRows + 1` rows, and later builder batches hold at most 5,000 rows. The image database and the serialized output still consume memory.
