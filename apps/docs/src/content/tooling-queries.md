# Named queries

A named query is a `SELECT` in a file that typegen turns into a typed function
on every SDK, so the query and its row type cannot drift apart. This page is for
developers who read synced data and want typed inputs, typed rows, and reactive
metadata. You finish with one query generated, checked in CI, and called from
your SDK.

::meta{for="App developers on any SDK" time="10 minutes" first="guide-schema" spec="2"}

:::terms
- **Named query**: A `.sql` or `.syql` file that typegen compiles to a typed function and a reactive descriptor.
- **QueryIR**: The target-neutral compiled form of a query. Every SDK output consumes the same QueryIR.
- **SYQL**: The structured query format with optional predicates, sort profiles, bounded limits, and sync coverage. See the [SYQL language](/syql/).
- **Reactive dependencies**: The tables and scope values a query reads, which decide when it re-runs.
:::

## Choose `.sql` or `.syql`

Use `.sql` when the statement shape is fixed. Use `.syql` when optional inputs
change the shape, or when the query must claim that a window is fully synced
before it reports ready.

:::figure{title="Which format to write" note="Decided per query" ticks}
<div class="d-cols-2">
<div class="node ok"><span class="t">.sql</span>A fixed SQLite SELECT with named :params<br>Parameters, columns, types, tables, and conservative reactive metadata come from the statement</div>
<div class="node hot"><span class="t">.syql</span>Optional <code>when</code> predicates, reusable predicates, sort profiles, bounded limits<br><code>sync query</code> adds a coverage claim</div>
</div>

::caption[Both formats compile to one QueryIR. A `.syql` statement that cannot prove its claims fails at generation time.]
:::

The [SYQL playground](/playground/) compiles `.syql` in the browser against
the hosted demo's schema and runs each statement on the demo's sample data. The
[SYQL specification](https://github.com/syncular/syncular/blob/main/docs/SYQL.md)
is normative.

## Steps

:::::steps
::::step{title="Write the query file" time="2 min"}
Named queries live in `queries/` next to `migrations/`. Override the directory
with the top-level `queries` manifest key. Typegen walks it recursively, and the
default name is the path relative to the queries root, camelCased:
`list-todos.sql` becomes `listTodos` and `billing/invoices/list.sql` becomes
`billingInvoicesList`.

:::tabs
```sql label=".sql" title="queries/list-todos.sql"
select id, list_id, title, done
from todos
where list_id = :listId
order by position, id
```
```syql label=".syql" title="queries/list-todos.syql"
sync query listTodos(listId) {
  select id, list_id, title, done from todos
  where todos.list_id = :listId
  order by sortBy default position {
    position: position asc, id asc;
    newest: updated_at_ms desc, id desc;
  }
  limit pageSize default 50 max 200;
}
```
:::

Both forms read one list through `list_id`. Typegen plans every query
([Query plan check](#query-plan-check)) and fails generation with
`typegen.query_scan` while `todos` has no index on that column. Declare it in a
migration:

```sql title="migrations/0002_index_todos_list/up.sql"
CREATE INDEX idx_todos_list ON todos (list_id);
```

In `.syql`, `query` is a reactive local read, and `sync query` also claims
synchronization coverage: the query is not ready until every covered table
window is complete. Use explicit `JOIN ... ON` syntax in both formats. Typegen
rejects comma-separated table sources so a valid SQLite statement cannot omit a
table from the reactive metadata.

Both formats prove scope dependencies with one rule ([SYQL §13](/syql/)): a
scope column compared to a bind proves its scope only as a whole `WHERE`
conjunct, such as `list_id = :listId` or `list_id in (:a, :b)`. A `.sql` query
also claims coverage for a table it reads once when every declared scope of
that table is proven. `not (list_id = :listId)`, `(list_id = :listId) = 0`,
`collate`, a function or `case` around the comparison, and a literal in the
`in` list leave the table with a table-wide dependency and no coverage.

Typegen prepares the exact positional SQL it writes into generated code, with
one value per distinct parameter. String literals, quoted identifiers, and
comments are atomic: typegen removes comments whole and keeps the text of
every literal and quoted identifier.

Plain projected columns keep their schema type and nullability. Outer joins add
SQL null-extension: columns from the optional side of a `LEFT JOIN`, the prior
side of a `RIGHT JOIN`, and both sides of a `FULL OUTER JOIN` generate as
nullable in every target, even when the physical column is `NOT NULL`.

```sql title="queries/todo-notes.sql"
select t.id, n.title as note_title
from todos t
left join notes n on n.list_id = t.list_id
where t.list_id = :listId
```

Here `id` stays required and `noteTitle` is nullable. Aliases, left-to-right
join chains, and parenthesized relation groups keep the nullability that an
earlier outer join introduced. Physical tables inside a derived subquery still
count as reactive dependencies.

A plain column beside an aggregate in a `SELECT` without `GROUP BY` generates
as nullable: SQLite returns one row with `NULL` in that column when no row
matches. A column of a compound `SELECT` (`UNION`, `INTERSECT`, `EXCEPT`) is
nullable when any branch can yield `NULL` there.

An [encrypted column](/concepts-encryption/) generates as nullable in every
query result and table row type, even when the migration declares it
`NOT NULL`: a sealed row holds `NULL` there until the device holds its key.
Insert and update shapes keep the declared nullability, so a write still
provides the value. A result column whose name starts with `_sync_` fails
with `typegen.reserved_result_column`, because the client strips such keys
from every row; alias a protocol column such as `_sync_version` or
`_sync_sealed_key` ([SYQL §14.6](/syql/)).

SQLite reports no type for a computed column, so typegen takes the type from
the query text. Wrap the expression in `CAST(... AS <type>)`; the column
takes the mapped type of the target and is nullable. A whole-expression
`count(...)` is `integer` without a cast. Any other computed column fails with
`typegen.computed_column_type`, naming the query and the column. A cast that is
an operand, such as `CAST(a AS INTEGER) + 1`, does not type the column
([SYQL §14.4](/syql/)).

```sql title="queries/todo-stats.sql"
select id,
       cast(done = 1 as integer) as is_done,
       cast(length(title) as integer) as title_length
from todos
where list_id = :listId
```

::checkpoint[`syncular fmt --check` passes for `.syql` files.]
::::

::::step{title="Turn on the output for your SDK" time="1 min"}
Each language's queries file is a separate opt-in output, so schema-only
consumers do not change when a query does. When no output requests a queries
file, typegen does not read `queries/`.

:::tabs
```json sdk=web title="syncular.json"
{ "output": { "queries": "./src/syncular.queries.ts" } }
```
```json sdk=swift title="syncular.json"
{ "output": { "swift": { "path": "./Sources/App/Syncular.generated.swift", "queriesPath": "./Sources/App/SyncularQueries.generated.swift" } } }
```
```json sdk=kotlin title="syncular.json"
{ "output": { "kotlin": { "path": "./Syncular.generated.kt", "queriesPath": "./SyncularQueries.generated.kt" } } }
```
```json sdk=flutter title="syncular.json"
{ "output": { "dart": { "path": "./lib/syncular.generated.dart", "queriesPath": "./lib/syncular_queries.generated.dart" } } }
```
```json sdk=rust title="syncular.json"
{ "output": { "ir": "./syncular.ir.json", "rust": { "queriesPath": "./src/syncular_queries.rs" } } }
```
:::

Rust output is object-only because the Rust core loads the neutral schema IR
directly instead of a generated schema source file. `clientCrate` defaults to
`syncular_client`.

::checkpoint[The manifest parses: `syncular generate` reports no unknown-key error.]
::::

::::step{title="Generate and check" time="1 min"}
The `syncular` CLI ships in `@syncular/typegen`:

```sh title="terminal"
bunx syncular generate --manifest-dir .
bunx syncular generate --manifest-dir . --check
bunx syncular fmt
bunx syncular fmt --check
```

Run both `--check` commands in CI. Each queries file carries a do-not-edit
header and the IR hash, and `--check` compares every queries file byte for byte.
Generation emits the target-neutral QueryIR plus the configured TypeScript,
Swift, Kotlin, Dart, and Rust APIs. All targets share the same physical plan,
bind order, input-presence semantics, reactive facts, and runtime validation
rules. The migration-lock subcommands are on [Schema & typegen](/guide-schema/).
A query plan finding fails `generate` and `--check` alike
([Query plan check](#query-plan-check)).

::checkpoint[The queries file exists, and `generate --check` prints `generated output is up to date`.]
::::

::::step{title="Call the generated function" time="2 min"}
Every query becomes one typed function, one row type per projection, and the
list of tables it reads. Each projection row is its own generated type, so the
row shape is exactly what the `SELECT` returns.

:::tabs
```ts sdk=web title="src/todos.ts"
import { listTodos } from './syncular.queries';

const rows = await listTodos(handle, { listId });
```
```tsx sdk=react title="src/Todos.tsx"
import { useQuery } from '@syncular/react';
import { listTodosQuery } from './syncular.queries';

const todos = useQuery(listTodosQuery, { listId });
// todos.rows: ListTodosRow[]; todos.phase: loading | partial | ready | blocked | error
```
```swift sdk=swift title="Todos.swift"
let rows = try SyncularSchemaQueries.listTodos(client: client, listId: listId)
```
```kotlin sdk=kotlin title="Todos.kt"
val rows = SyncularSchemaQueries.listTodos(client, listId)
```
```dart sdk=flutter title="lib/todos.dart"
final rows = syncularListTodosQuery(client, listId: listId);
```
```rust sdk=rust title="src/todos.rs"
mod syncular_queries;

let params = syncular_queries::list_todos::Params::new(list_id);
let rows = syncular_queries::list_todos::run(&client, &params)?;
let view = syncular_queries::list_todos::snapshot(&mut client, &params)?;
```
:::

Casing follows the manifest `naming` mode: generated rows and inputs are
camelCase, and projections are `AS`-aliased so runtime keys match. A query
name, result column, or input that a configured target cannot emit as an
identifier, including a reserved word such as `delete` or `default`, fails
generation with `typegen.invalid_query_identifier` in both naming modes. The
Swift and
Kotlin object names default to `SyncularSchema`; set `enumName` or `objectName`
on the output to change them. React Native and Tauri use the TypeScript output.

::checkpoint[The call returns rows typed as `ListTodosRow` with the columns the `SELECT` projects.]
::::
:::::

## Query plan check

Typegen runs `EXPLAIN QUERY PLAN` on every statement it emits, against an
in-memory SQLite that holds your tables and declared indexes and no row
statistics. Neither client runs `ANALYZE`, so a client plans the statement the
same way on the same SQLite version. Every SDK runs the SQL typegen checked,
so the check covers TypeScript, Swift, Kotlin, Dart and Rust apps. A `.syql`
query is checked once per physical statement: each sort profile and, under the
`variants` backend, each combination of active optional inputs.

Generation fails on four findings. Each depends only on the schema and the
statement:

| Code | The plan | Example that fails |
|---|---|---|
| `typegen.query_scan` | Scans a table, and an index on one column of that table removes the scan. `columns` in the details lists those columns. | `select id from todos where list_id = :listId` with no index on `list_id` |
| `typegen.query_automatic_index` | Builds a transient index on every run because no declared index serves a join. | `select t.id from todos t join tags g on g.label = t.title` with no index on `tags.label` |
| `typegen.query_unbounded` | Reads every row of a table: the statement has no `WHERE` and no `LIMIT` outside parentheses. | `select id, title from todos` |
| `typegen.query_many_tables` | Reads more than four tables, and a change to any of them re-runs the query. | A join over five tables |

The error details carry the query name, the source file, the statement index
and its positional SQL, the table, and the plan lines:

```text title="terminal"
list-todos.sql: the query plan scans a table that an index on one of the listed columns would let SQLite search; declare the index or acknowledge the finding
typegen.query_scan {"query":"listTodos","file":"list-todos.sql","statement":0,"sql":"select id, list_id AS \"listId\", title, done from todos where list_id = ? order by position, id","table":"todos","columns":["list_id"],"plan":["SCAN todos","USE TEMP B-TREE FOR ORDER BY"]}
```

The check reports no cost. A scan of a 20-row table fails the same way as a
scan of a 200,000-row table, and the check leaves out index choice and
temporary sorts, which depend on row counts. Resolve a finding by declaring the
index, by changing the query, or by acknowledging the finding on the query with
a reason.

In a `.sql` file, the acknowledgement is a comment in the statement's leading
comment block, beside `-- name:` and `-- param`. Name the finding, the table
(omitted for `many_tables`), a colon, and the reason:

```sql title="queries/all-settings.sql"
-- allow unbounded settings: one row per setting key, at most 40 rows
select key, value from settings order by key
```

In a `.syql` file, the acknowledgement is an `allow` line directly above the
query, with the reason as a SQL string:

```syql title="queries/all-settings.syql"
allow unbounded settings 'one row per setting key, at most 40 rows'
query allSettings() {
  select key, value from settings order by key;
}
```

An acknowledgement covers every finding of its kind and table in every
statement of its query. An acknowledgement that matches no finding fails with
`typegen.query_acknowledgement_unused`, so a fixed query sheds its stale
acknowledgement. A `.sql` acknowledgement without a reason fails with
`typegen.query_acknowledgement_invalid`; a `.syql` one fails with
`SYQL2013_INVALID_ACKNOWLEDGEMENT`. Queries an app passes to `client.query()`
or `useRawSql()` by hand are outside the check.

The check plans against the client schema database. A query that only the
server runs, as a [registered query](/guide-remote-operations/#registered-typed-queries), is planned by the
server's database, with the server's indexes, and on Postgres by a different
planner. Mark such a query with `allow plan` and a reason; it acknowledges
every finding of the query and is its only acknowledgement:

```syql title="queries/campaign-report.syql"
allow plan 'registered on the server, which runs it on Postgres'
sync query campaignReport(campaignId) {
  select id, title from documents where documents.campaign_id = :campaignId;
}
```

In a `.sql` file the comment is `-- allow plan: <reason>`. A query a client
replica also runs keeps per-finding acknowledgements, so a later scan on the
device still fails generation.

## Reference: what each target emits

| Target | Emitted shape |
|---|---|
| TypeScript | `ListTodosRow`, `ListTodosParams`, `listTodosTables`, `async listTodos(client, params)`, and a `listTodosQuery` descriptor for React |
| Swift | `struct ListTodosRow` with `init?(row:)`, `<Enum>Queries.listTodos(client:listId:)`, `listTodosTables` |
| Kotlin | `data class ListTodosRow` with `fromRow`, `<Object>Queries.listTodos(client, listId)`, `listTodosTables` |
| Dart | `class ListTodosRow` with `fromRow`, `syncularListTodosQuery(client, listId: listId)`, `syncularListTodosQueryTables` |
| Rust | `list_todos::{Row, Params, DESCRIPTOR, select, run, snapshot}` |

The TypeScript runner takes a structural `QueryClient` with one method,
`query(sql, params?)`. One `mapRow` decoder per projection serves both the direct
runner and the React descriptor, so a boolean column is a JavaScript boolean on
the first read and on every reactive re-read. A value that does not match the
analyzed result type throws `QueryResultDecodeError`. Raw `client.query()` and
`useRawSql()` stay storage-shaped unless the caller supplies a mapper.

The Dart runner decodes every result row with `fromRow`. A missing required
column throws `FormatException`. Invalid result types throw during decoding.

Swift and Kotlin runners fail the query if a result row fails to decode.
Swift throws `SyncularError` and Kotlin throws `SyncularException`. Both
carry the code `client.query_result_decode_failed` and the query name in
`details.query`.

Each Rust query is a snake-case module. `Params::new` takes the required inputs,
and `select(&params)` exposes the exact checked SQL and binds for diagnostics.
`run` executes a typed local read, and `snapshot` returns typed rows, the local
revision, and coverage from one SQLite read transaction. The `DESCRIPTOR` holds
the QueryIR identity, dependencies, coverage, and any proven row key. Exact
integers stay `i64`, optional nullable values keep absent distinct from present
`NULL`, and row decoding is strict. Byte decoders reject odd-length and
non-hexadecimal `$bytes` envelopes before they return a row. The generated
module uses the `syncular-client` query boundary and needs no direct
`serde_json` dependency. See [Rust](/platform-rust/) for the client workflow.

`syncular generate --print <name>` prints a query's lowered, checked SQL, its
parameters, tables, and variants. For offline full-text search, declare a
client-local FTS5 projection and query it through the same generated surface
([Local full-text search](/tooling-local-search/)).

## Related uses of a generated query

- A write that needs compare-and-set semantics projects `_sync_version AS
  server_version` in the query. [Handling conflicts](/guide-concurrency-correction/#read-the-confirmed-version)
  walks the full flow.
- The same generated descriptor registers as a scoped or privileged
  [authoritative remote query](/guide-remote-operations/#registered-typed-queries).
  Remote callers send its generated ID and typed parameters, and the SQL stays in
  the server registry.
