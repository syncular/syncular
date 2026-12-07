/**
 * Relational current-row storage.
 *
 * Every synced table is a REAL table in the server database — the app's
 * columns with proper type affinities, queryable with plain SQL/joins/BI —
 * plus six `_sync_*` meta columns:
 *
 *   _sync_partition       TEXT      partition key (multi-partition servers
 *                                   share one database; same app PK in two
 *                                   partitions must coexist)
 *   _sync_row_id          TEXT      the change rowId (§2.2) — the string
 *                                   rendering of the app PK. The storage key
 *                                   stays TEXT so lookup and scan-pagination
 *                                   semantics are byte-identical to the old
 *                                   generic store regardless of the PK's type.
 *   _sync_server_version  INTEGER   §2.2 server version
 *   _sync_scopes          TEXT/JSONB the stored-scope map the §3.4 authz read
 *                                   consumes (also present as real columns;
 *                                   the map is cheaper to read back)
 *   _sync_payload         BLOB/BYTEA the verbatim row-codec bytes — the wire
 *                                   source of truth. The serve path reads
 *                                   THIS, never re-encodes from typed columns,
 *                                   so sync round-trips are byte-identical by
 *                                   construction. Typed columns are a
 *                                   queryable projection.
 *   _sync_column_versions BLOB/BYTEA §2.2 per-column versions: LEB128
 *                                   (ordinal, version) pairs for columns
 *                                   above 1; NULL when none exceeds 1
 *                                   (every fresh insert). Server-internal.
 *
 * PRIMARY KEY (_sync_partition, _sync_row_id).
 *
 * The typed columns are written from `decodeRow(payload)` in the same
 * statement as the payload, so projection and payload cannot drift except
 * through a codec bug — which the round-trip contract tests would catch.
 *
 * Dialect notes:
 * - postgres maps `json` → JSONB (queryable: `->>`, GIN). JSONB normalizes
 *   bytes, which is safe because the wire never reads typed columns.
 *   A json value that fails to parse binds NULL on postgres (the payload
 *   still holds it verbatim); sqlite stores the text as-is.
 * - D1's JSON transport represents integers as JS doubles; app integer
 *   columns beyond 2^53 lose precision in the PROJECTION only — the
 *   payload is exact, sync is unaffected.
 * - Migration-added columns (ALTER TABLE ADD COLUMN) are always nullable at
 *   the DB layer: SQLite cannot add a NOT NULL column without a default, and
 *   the row codec — not the DB — is the type authority. Fresh CREATEs carry
 *   NOT NULL per the schema.
 */
import {
  decodeRow,
  encodeRow,
  type RowColumn,
  type RowValue,
} from '@syncular/core';
import type {
  CompiledSchema,
  CompiledTable,
  IndexSchema,
  ServerIndexSchema,
} from './schema';
import type { StoredRow } from './storage';
import { storedScopesForRow } from './scopes';
import { StorageQueryError } from './storage-errors';

export type RelationalDialect = 'sqlite' | 'postgres';

export const SYNC_PARTITION_COLUMN = '_sync_partition';
export const SYNC_ROW_ID_COLUMN = '_sync_row_id';
export const SYNC_VERSION_COLUMN = '_sync_server_version';
export const SYNC_SCOPES_COLUMN = '_sync_scopes';
export const SYNC_PAYLOAD_COLUMN = '_sync_payload';
export const SYNC_COLUMN_VERSIONS_COLUMN = '_sync_column_versions';

/**
 * §2.2 column-version storage: LEB128 `(ordinal, version)` varint pairs,
 * ascending ordinal, for the columns whose version exceeds 1. An empty (or
 * NULL) blob means no column exceeds 1. Server-internal: these bytes never
 * ride the wire.
 */
export function encodeColumnVersions(
  versions: ReadonlyMap<number, number>,
): Uint8Array | undefined {
  const bytes: number[] = [];
  const varint = (value: number): void => {
    let rest = value;
    while (rest >= 0x80) {
      bytes.push((rest & 0x7f) | 0x80);
      rest = Math.floor(rest / 128);
    }
    bytes.push(rest);
  };
  for (const ordinal of [...versions.keys()].sort((a, b) => a - b)) {
    const version = versions.get(ordinal) ?? 0;
    if (version <= 1) continue;
    varint(ordinal);
    varint(version);
  }
  return bytes.length === 0 ? undefined : Uint8Array.from(bytes);
}

export function decodeColumnVersions(
  blob: Uint8Array | undefined | null,
): Map<number, number> {
  const versions = new Map<number, number>();
  if (blob === undefined || blob === null) return versions;
  let offset = 0;
  const varint = (): number => {
    let value = 0;
    let shift = 1;
    for (;;) {
      const byte = blob[offset];
      if (byte === undefined) {
        throw new Error('truncated _sync_column_versions blob');
      }
      offset++;
      value += (byte & 0x7f) * shift;
      if ((byte & 0x80) === 0) return value;
      shift *= 128;
    }
  };
  while (offset < blob.length) {
    const ordinal = varint();
    const version = varint();
    if (version <= 1) {
      throw new Error(
        'corrupt _sync_column_versions blob: version at or below 1 is never stored',
      );
    }
    versions.set(ordinal, version);
  }
  return versions;
}

/** SQL-standard identifier quoting (both dialects). */
export function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** §5.3-style type affinities, per dialect. */
export function columnSqlType(
  column: RowColumn,
  dialect: RelationalDialect,
): string {
  if (dialect === 'postgres') {
    switch (column.type) {
      case 'string':
      case 'blob_ref':
        return 'TEXT';
      case 'json':
        return 'JSONB';
      case 'integer':
        return 'BIGINT';
      case 'float':
        return 'DOUBLE PRECISION';
      case 'boolean':
        return 'BOOLEAN';
      case 'bytes':
      case 'crdt':
        return 'BYTEA';
      default:
        throw new Error(`unsupported column type: ${String(column.type)}`);
    }
  }
  switch (column.type) {
    case 'string':
    case 'json':
    case 'blob_ref':
      return 'TEXT';
    case 'integer':
      return 'INTEGER';
    case 'float':
      return 'REAL';
    case 'boolean':
      return 'INTEGER';
    case 'bytes':
    case 'crdt':
      return 'BLOB';
    default:
      throw new Error(`unsupported column type: ${String(column.type)}`);
  }
}

/**
 * The full column list of a relational row table, in INSERT order:
 * partition, row id, app columns (schema order; only when the table is
 * materialized), version, scopes, payload.
 */
export function tableColumnNames(table: CompiledTable): string[] {
  return [
    SYNC_PARTITION_COLUMN,
    SYNC_ROW_ID_COLUMN,
    ...(table.materialize ? table.columns.map((column) => column.name) : []),
    SYNC_VERSION_COLUMN,
    SYNC_SCOPES_COLUMN,
    SYNC_PAYLOAD_COLUMN,
    SYNC_COLUMN_VERSIONS_COLUMN,
  ];
}

/**
 * The storage-internal columns of every synced table, in `createTableDdl`
 * order (app columns sit between the row id and the version). The same-version
 * physical check compares a table against exactly these declarations.
 */
function syncMetaColumns(dialect: RelationalDialect): readonly {
  readonly name: string;
  readonly type: string;
  readonly notNull: boolean;
}[] {
  const payloadType = dialect === 'postgres' ? 'BYTEA' : 'BLOB';
  return [
    { name: SYNC_PARTITION_COLUMN, type: 'TEXT', notNull: true },
    { name: SYNC_ROW_ID_COLUMN, type: 'TEXT', notNull: true },
    {
      name: SYNC_VERSION_COLUMN,
      type: dialect === 'postgres' ? 'BIGINT' : 'INTEGER',
      notNull: true,
    },
    {
      name: SYNC_SCOPES_COLUMN,
      type: dialect === 'postgres' ? 'JSONB' : 'TEXT',
      notNull: true,
    },
    { name: SYNC_PAYLOAD_COLUMN, type: payloadType, notNull: true },
    { name: SYNC_COLUMN_VERSIONS_COLUMN, type: payloadType, notNull: false },
  ];
}

/** One physical column of a synced table, read from the database catalog. */
export interface PhysicalColumn {
  readonly name: string;
  /** Declared type (SQLite) or `format_type` (PostgreSQL); compared case-insensitively. */
  readonly type: string;
  readonly notNull: boolean;
  /** 1-based position in the primary key; 0 when the column is not in it. */
  readonly primaryKeyPosition: number;
}

/**
 * Refuse a same-version database whose physical table the row store cannot
 * read or write. The persisted marker's layouts describe the codec's app
 * columns only and its version number is the schema's, not the database's, so
 * a same-version database whose storage-internal meta columns drifted (a
 * version-only bump whose ALTER never ran, or a table written by another
 * build) is only visible in the catalog. Every configured column must exist;
 * the meta columns must also carry the type, nullability, and primary-key
 * position `createTableDdl` declares. App-column types and nullability stay
 * with the stored layouts: migration-added app columns are nullable by design.
 * Fails closed without writing a migration.
 *
 * `columns` must be resolved the way the unqualified row queries resolve the
 * table: on PostgreSQL, through the session `search_path`, not
 * `current_schema()`. A search path whose first schema is not where the
 * configured tables live is outside the supported contract: DDL is created in
 * that first schema, so `ensureSchema` already writes shadow tables there.
 *
 * Core storage tables (`sync_tombstones`, `sync_commits`, ...) are outside
 * this check: every open re-applies their `CREATE TABLE IF NOT EXISTS` DDL
 * and column additions, independently of the version marker.
 */
export function assertPhysicalColumns(
  table: CompiledTable,
  columns: readonly PhysicalColumn[],
  dialect: RelationalDialect,
): void {
  const refuse = (details: Record<string, string>): never => {
    throw new StorageQueryError('sync.storage.physical_layout_mismatch', {
      table: table.name,
      ...details,
    });
  };
  if (columns.length === 0) refuse({ reason: 'missing_table' });
  const byName = new Map(columns.map((column) => [column.name, column]));
  for (const name of tableColumnNames(table)) {
    if (!byName.has(name)) refuse({ column: name, reason: 'missing_column' });
  }
  for (const expected of syncMetaColumns(dialect)) {
    const actual = byName.get(expected.name);
    if (actual === undefined) continue;
    if (actual.type.toUpperCase() !== expected.type) {
      refuse({
        column: expected.name,
        reason: 'type',
        expected: expected.type,
        actual: actual.type,
      });
    }
    if (actual.notNull !== expected.notNull) {
      refuse({
        column: expected.name,
        reason: 'nullability',
        expected: expected.notNull ? 'not_null' : 'nullable',
        actual: actual.notNull ? 'not_null' : 'nullable',
      });
    }
  }
  for (const column of columns) {
    const expected =
      column.name === SYNC_PARTITION_COLUMN
        ? 1
        : column.name === SYNC_ROW_ID_COLUMN
          ? 2
          : 0;
    if (column.primaryKeyPosition !== expected) {
      refuse({ column: column.name, reason: 'primary_key' });
    }
  }
}

/** CREATE TABLE IF NOT EXISTS for one app table. */
export function createTableDdl(
  table: CompiledTable,
  dialect: RelationalDialect,
): string {
  const [partition, rowId, ...trailing] = syncMetaColumns(dialect).map(
    (column) =>
      `${quoteIdent(column.name)} ${column.type}${column.notNull ? ' NOT NULL' : ''}`,
  );
  const defs = [
    partition,
    rowId,
    ...(table.materialize
      ? table.columns.map((column) => {
          const notNull = column.nullable ? '' : ' NOT NULL';
          return `${quoteIdent(column.name)} ${columnSqlType(column, dialect)}${notNull}`;
        })
      : []),
    ...trailing,
    `PRIMARY KEY (${quoteIdent(SYNC_PARTITION_COLUMN)}, ${quoteIdent(SYNC_ROW_ID_COLUMN)})`,
  ];
  return `CREATE TABLE IF NOT EXISTS ${quoteIdent(table.name)} (${defs.join(', ')})`;
}

/**
 * ALTER TABLE ADD COLUMN statements for schema columns missing from
 * `existingColumns` (introspected). Added columns are nullable (header note).
 * The `_sync_column_versions` meta column is added to pre-column-version
 * tables too, materialized or not: it is storage-internal, nullable, and
 * never part of the app-column migration subset.
 */
export function addColumnDdl(
  table: CompiledTable,
  existingColumns: ReadonlySet<string>,
  dialect: RelationalDialect,
): string[] {
  const out: string[] = [];
  if (!existingColumns.has(SYNC_COLUMN_VERSIONS_COLUMN)) {
    out.push(
      `ALTER TABLE ${quoteIdent(table.name)} ADD COLUMN ${quoteIdent(SYNC_COLUMN_VERSIONS_COLUMN)} ${dialect === 'postgres' ? 'BYTEA' : 'BLOB'}`,
    );
  }
  if (!table.materialize) return out;
  for (const column of table.columns) {
    if (existingColumns.has(column.name)) continue;
    out.push(
      `ALTER TABLE ${quoteIdent(table.name)} ADD COLUMN ${quoteIdent(column.name)} ${columnSqlType(column, dialect)}`,
    );
  }
  return out;
}

/**
 * Ownership marker for server-created projection indexes. A version bump
 * drops every index Syncular owns whose definition changed or was removed
 * and creates the missing ones; this prefix is what marks an index as
 * Syncular-owned, so operator-added tuning indexes survive bumps. Portable
 * identifier validation reserves the `sync_` prefix for the server storage
 * namespace, which keeps user and operator index names out of it.
 */
export const SYNC_INDEX_PREFIX = 'sync_ix_';

/** Deterministic FNV-1a 64-bit hash, hex-encoded. Dependency-free so it runs
 * identically on every server runtime. */
function fnv1a64Hex(value: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(value)) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, '0');
}

/**
 * Physical name of one declared index: the ownership prefix plus the
 * declared name. When that would exceed the 63-byte Postgres identifier
 * limit, the declared name is replaced by its FNV-1a hash so the physical
 * name stays deterministic, unique, and within the limit.
 */
export function physicalIndexName(declaredName: string): string {
  const prefixed = `${SYNC_INDEX_PREFIX}${declaredName}`;
  if (new TextEncoder().encode(prefixed).length <= 63) return prefixed;
  return `${SYNC_INDEX_PREFIX}${fnv1a64Hex(declaredName)}`;
}

/**
 * Physical name of one server-only index. The name carries a fingerprint of
 * the definition, so a changed definition is a different index and the bump
 * diff needs no catalog comparison of predicates.
 */
export function physicalServerIndexName(index: ServerIndexSchema): string {
  const fingerprint = fnv1a64Hex(
    JSON.stringify([index.columns, index.where ?? null]),
  ).slice(0, 8);
  const readable = `${SYNC_INDEX_PREFIX}${index.name}_${fingerprint}`;
  if (new TextEncoder().encode(readable).length <= 63) return readable;
  return `${SYNC_INDEX_PREFIX}${fnv1a64Hex(index.name)}_${fingerprint}`;
}

/**
 * Canonical shape of one physical index, as read from the catalog and as
 * declared: kind, then the key columns in order (`null` for an expression).
 * Two indexes with one signature are interchangeable.
 */
export function indexSignature(
  columns: readonly (string | null)[],
  unique: boolean,
  partial: boolean,
): string {
  return `${unique ? 'unique' : 'index'}${partial ? ' partial' : ''}(${columns.map((column) => column ?? '?').join(',')})`;
}

/**
 * One statement that lists a table's free-standing SQLite indexes with their
 * key columns in order (bind the table name). `origin='c'` excludes
 * constraint-owned indexes, which only their constraint can remove. Feed the
 * rows to {@link sqliteIndexSignatures}.
 */
export const SQLITE_TABLE_INDEXES_SQL = `SELECT il.name AS name, il."unique" AS is_unique, il.partial AS is_partial, ii.name AS column_name
  FROM pragma_index_list(?) AS il
  JOIN pragma_index_info(il.name) AS ii
 WHERE il.origin='c'
 ORDER BY il.name, ii.seqno`;

export interface SqliteTableIndexRow {
  readonly name: string;
  readonly is_unique: number;
  readonly is_partial: number;
  readonly column_name: string | null;
}

/** Index name to {@link indexSignature} for the rows of one table. */
export function sqliteIndexSignatures(
  rows: readonly SqliteTableIndexRow[],
): Record<string, string> {
  const shapes = new Map<
    string,
    { unique: boolean; partial: boolean; columns: (string | null)[] }
  >();
  for (const row of rows) {
    const shape = shapes.get(row.name) ?? {
      unique: row.is_unique === 1,
      partial: row.is_partial === 1,
      columns: [],
    };
    shape.columns.push(row.column_name);
    shapes.set(row.name, shape);
  }
  return Object.fromEntries(
    [...shapes].map(([name, shape]) => [
      name,
      indexSignature(shape.columns, shape.unique, shape.partial),
    ]),
  );
}

interface DesiredIndex {
  readonly name: string;
  /** Absent when the physical name already fingerprints the definition. */
  readonly signature: string | undefined;
  readonly ddl: string;
}

/**
 * The table's declared and server-only indexes. Declared indexes use the
 * declared columns with a leading server partition column. Cross-table
 * index-name uniqueness is the user's schema concern, as it is client-side.
 * Server-side the physical name carries the {@link SYNC_INDEX_PREFIX}
 * ownership marker.
 */
function desiredIndexes(table: CompiledTable): DesiredIndex[] {
  // User indexes name app columns — nothing to index without the projection.
  if (!table.materialize) return [];
  return [
    ...table.indexes.map((index) => {
      const unique = index.unique === true;
      const columns = [SYNC_PARTITION_COLUMN, ...index.columns];
      const name = physicalIndexName(index.name);
      return {
        name,
        signature: indexSignature(columns, unique, false),
        ddl: `CREATE ${unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${quoteIdent(name)} ON ${quoteIdent(table.name)} (${columns.map((column) => quoteIdent(column)).join(', ')})`,
      };
    }),
    ...table.serverIndexes.map((index) => {
      const name = physicalServerIndexName(index);
      return {
        name,
        signature: undefined,
        ddl: `CREATE INDEX IF NOT EXISTS ${quoteIdent(name)} ON ${quoteIdent(table.name)} (${index.columns.map((column) => quoteIdent(column)).join(', ')})${index.where === undefined ? '' : ` WHERE ${index.where}`}`,
      };
    }),
  ];
}

/** Idempotent removal of one Syncular-owned relational projection index. */
export function dropIndexDdl(indexName: string): string {
  return `DROP INDEX IF EXISTS ${quoteIdent(indexName)}`;
}

/**
 * Convert one decoded row value to its SQL bind value.
 * - boolean → 0/1 on sqlite (INTEGER affinity), native on postgres;
 * - json → the raw string on sqlite; on postgres, NULL if unparseable
 *   (JSONB would reject the INSERT — the payload keeps the verbatim value);
 * - everything else binds naturally (Uint8Array → BLOB/BYTEA).
 */
export function toSqlValue(
  column: RowColumn,
  value: RowValue,
  dialect: RelationalDialect,
): RowValue {
  if (value === null) return null;
  if (column.type === 'boolean' && dialect === 'sqlite') {
    return value === true ? 1 : 0;
  }
  if (column.type === 'json' && dialect === 'postgres') {
    if (typeof value !== 'string') return null;
    try {
      JSON.parse(value);
      return value;
    } catch {
      return null;
    }
  }
  return value;
}

/**
 * Bind values for an upsert, in `tableColumnNames` order. Decodes the
 * payload once; the typed columns and the verbatim payload land in one
 * statement, so they cannot drift.
 */
export function upsertValues(
  table: CompiledTable,
  partition: string,
  row: StoredRow,
  dialect: RelationalDialect,
  scopesJson = JSON.stringify(row.scopes),
): RowValue[] {
  // A non-materialized table skips the decode entirely — the upsert is a
  // six-column meta write (the old blob-store cost).
  const values: RowValue[] = [partition, row.rowId];
  if (table.materialize) {
    const projection = decodeRow(table.columns, row.payload);
    for (const [index, column] of table.columns.entries()) {
      values.push(toSqlValue(column, projection[index] ?? null, dialect));
    }
  }
  values.push(
    row.serverVersion,
    scopesJson,
    row.payload,
    row.columnVersions ?? null,
  );
  return values;
}

const sqliteUpserts = new WeakMap<CompiledTable, string>();

/**
 * Upsert statement text (bind with `upsertValues`). PostgreSQL takes `rows`
 * rows in one statement, bound as consecutive `upsertValues` lists from
 * parameter `offset + 1` on; their row ids must be distinct. A JSONB column
 * binds as text before the JSONB cast, so a driver that JSON-encodes a string
 * bound to `jsonb` (Bun.sql) cannot store the document as a JSON string.
 */
export function upsertSql(
  table: CompiledTable,
  dialect: RelationalDialect,
  rows = 1,
  offset = 0,
): string {
  if (dialect === 'sqlite') {
    const cached = sqliteUpserts.get(table);
    if (cached !== undefined) return cached;
  }
  const names = tableColumnNames(table);
  const quoted = names.map((name) => quoteIdent(name)).join(', ');
  const values =
    dialect === 'sqlite'
      ? `(${new Array(names.length).fill('?').join(',')})`
      : Array.from(
          { length: rows },
          (_, row) =>
            `(${names.map((name, column) => `$${offset + row * names.length + column + 1}${name === SYNC_SCOPES_COLUMN || table.columns.some((c) => c.name === name && c.type === 'json') ? '::text::jsonb' : ''}`).join(',')})`,
        ).join(',');
  const updates = names
    .slice(2) // partition + row id are the conflict key
    .map((name) => `${quoteIdent(name)}=excluded.${quoteIdent(name)}`)
    .join(', ');
  const sql = `INSERT INTO ${quoteIdent(table.name)} (${quoted}) VALUES ${values}
     ON CONFLICT (${quoteIdent(SYNC_PARTITION_COLUMN)}, ${quoteIdent(SYNC_ROW_ID_COLUMN)}) DO UPDATE SET ${updates}`;
  if (dialect === 'sqlite') sqliteUpserts.set(table, sql);
  return sql;
}

/**
 * SELECT one stored row. Aliased to the legacy record shape
 * (`row_id`/`server_version`/`scopes`/`payload`) so the existing
 * `toStoredRow` converters keep working. Params: [partition, rowId].
 */
export function selectRowSql(
  table: CompiledTable,
  dialect: RelationalDialect,
): string {
  const p = dialect === 'sqlite' ? ['?', '?'] : ['$1', '$2'];
  return `SELECT ${quoteIdent(SYNC_ROW_ID_COLUMN)} AS row_id, ${quoteIdent(SYNC_VERSION_COLUMN)} AS server_version, ${quoteIdent(SYNC_SCOPES_COLUMN)} AS scopes, ${quoteIdent(SYNC_PAYLOAD_COLUMN)} AS payload, ${quoteIdent(SYNC_COLUMN_VERSIONS_COLUMN)} AS column_versions FROM ${quoteIdent(table.name)} WHERE ${quoteIdent(SYNC_PARTITION_COLUMN)}=${p[0]} AND ${quoteIdent(SYNC_ROW_ID_COLUMN)}=${p[1]}`;
}

/**
 * SELECT many stored rows of one table by primary key in one statement.
 * The ids bind as one JSON array parameter (Postgres `jsonb_array_elements_text`, SQLite
 * a JSON array through `json_each`), so the statement count does not grow
 * with the id count. Params: [partition, rowIds]; absent ids contribute no
 * row.
 */
export function selectRowsSql(
  table: CompiledTable,
  dialect: RelationalDialect,
): string {
  const [partition, rowIds] =
    dialect === 'sqlite'
      ? ['?', 'IN (SELECT value FROM json_each(?))']
      : ['$1', ' IN (SELECT jsonb_array_elements_text($2::text::jsonb))'];
  return `SELECT ${quoteIdent(SYNC_ROW_ID_COLUMN)} AS row_id, ${quoteIdent(SYNC_VERSION_COLUMN)} AS server_version, ${quoteIdent(SYNC_SCOPES_COLUMN)} AS scopes, ${quoteIdent(SYNC_PAYLOAD_COLUMN)} AS payload, ${quoteIdent(SYNC_COLUMN_VERSIONS_COLUMN)} AS column_versions FROM ${quoteIdent(table.name)} WHERE ${quoteIdent(SYNC_PARTITION_COLUMN)}=${partition} AND ${quoteIdent(SYNC_ROW_ID_COLUMN)}${rowIds}`;
}

export interface IndexRowPageStatement {
  readonly sql: string;
  readonly params: readonly RowValue[];
}

/**
 * Bounded exact lookup through one declared relational index. Unlike
 * `scanRowPageSql`, this is a trusted server-host query: it never reads or
 * creates Syncular scope-index entries and is not reachable from SSP2.
 */
export function indexRowPageStatement(
  table: CompiledTable,
  index: IndexSchema,
  values: readonly RowValue[],
  partition: string,
  afterRowId: string | null | undefined,
  limit: number,
  dialect: RelationalDialect,
): IndexRowPageStatement {
  const params: RowValue[] = [partition];
  const placeholder = (): string =>
    dialect === 'sqlite' ? '?' : `$${params.length}`;
  const predicates = index.columns.map((columnName, valueIndex) => {
    const columnPosition = table.columnIndex.get(columnName);
    const column =
      columnPosition === undefined ? undefined : table.columns[columnPosition];
    if (column === undefined) {
      throw new Error('compiled relational index references unknown column');
    }
    const value = values[valueIndex] ?? null;
    if (value === null) return `${quoteIdent(columnName)} IS NULL`;
    params.push(toSqlValue(column, value, dialect));
    return `${quoteIdent(columnName)}=${placeholder()}`;
  });
  params.push(afterRowId ?? '');
  const after = placeholder();
  params.push(limit);
  const pageLimit = placeholder();
  return {
    sql: `SELECT ${quoteIdent(SYNC_ROW_ID_COLUMN)} AS row_id, ${quoteIdent(SYNC_VERSION_COLUMN)} AS server_version, ${quoteIdent(SYNC_SCOPES_COLUMN)} AS scopes, ${quoteIdent(SYNC_PAYLOAD_COLUMN)} AS payload, ${quoteIdent(SYNC_COLUMN_VERSIONS_COLUMN)} AS column_versions FROM ${quoteIdent(table.name)} WHERE ${quoteIdent(SYNC_PARTITION_COLUMN)}=${dialect === 'sqlite' ? '?' : '$1'} AND ${predicates.join(' AND ')} AND ${quoteIdent(SYNC_ROW_ID_COLUMN)}>${after} ORDER BY ${quoteIdent(SYNC_ROW_ID_COLUMN)} LIMIT ${pageLimit}`,
    params,
  };
}

/**
 * One-round-trip page scan for `scanRows`: candidates from the inverted
 * scope index LEFT JOINed to the row table, so a whole page arrives in ONE
 * statement instead of one lookup per candidate. That per-candidate lookup
 * was the cold-bootstrap hot path: a 100k-row snapshot on Postgres paid
 * ~100k network round-trips (~10 s at 0.1 ms each) before this join.
 *
 * The candidates read at most `limit` entries of the covering
 * `sync_row_scopes` PK per scope value. A bare `value IN (...)` (or
 * `= ANY`) predicate gives up the PK's `row_id` order whenever the planner
 * cannot prove a single value, and then every entry after the cursor is read
 * and sorted before the LIMIT: a cost that grows with the entries left, so a
 * bootstrap is quadratic. PostgreSQL reads one ordered, LIMITed range per
 * value through a LATERAL join and merges them. SQLite has no LATERAL; it
 * bounds the ranges from above instead: the smallest of the values' `limit`th
 * entries after the cursor. That value alone has `limit` entries up to its
 * bound, so the page ends there; a value with fewer entries has no bound, and
 * when no value has one the empty blob `x''` sorts after every TEXT row id.
 *
 * LEFT JOIN (not INNER): a candidate whose row vanished (index entry
 * without a row) must still reach the caller — its `row_id` advances the
 * keyset cursor — so it comes back with NULL payload rather than
 * disappearing from the page.
 *
 * Bind order:
 *   - postgres: [partition, tbl, var, ...values, afterRowId, limit];
 *   - sqlite:   [partition, tbl, var, values as JSON array text, afterRowId,
 *     limit]. The values expand through `json_each`, so the statement text and
 *     parameter count do not depend on `valueCount` and D1's 100-parameter
 *     cap is unreachable through scope values.
 */
export function scanRowPageSql(
  table: CompiledTable,
  valueCount: number,
  dialect: RelationalDialect,
): string {
  const after = dialect === 'sqlite' ? '?5' : `$${4 + valueCount}`;
  const limit = dialect === 'sqlite' ? '?6' : `$${5 + valueCount}`;
  const candidates =
    dialect === 'sqlite'
      ? `SELECT DISTINCT row_id FROM sync_row_scopes
       WHERE partition=?1 AND tbl=?2 AND var=?3 AND value IN (SELECT value FROM json_each(?4))
         AND row_id>?5
         AND row_id<=coalesce((SELECT min((SELECT row_id FROM sync_row_scopes
           WHERE partition=?1 AND tbl=?2 AND var=?3 AND value=v.value AND row_id>?5
           ORDER BY row_id LIMIT 1 OFFSET ?6-1)) FROM json_each(?4) v), x'')
       ORDER BY row_id LIMIT ?6`
      : `SELECT DISTINCT x.row_id FROM (VALUES ${Array.from({ length: valueCount }, (_, i) => `($${4 + i})`).join(',')}) v(value)
       CROSS JOIN LATERAL (SELECT row_id FROM sync_row_scopes
         WHERE partition=$1 AND tbl=$2 AND var=$3 AND value=v.value AND row_id>${after}
         ORDER BY row_id LIMIT ${limit}) x
       ORDER BY x.row_id LIMIT ${limit}`;
  return `SELECT c.row_id AS row_id, r.${quoteIdent(SYNC_VERSION_COLUMN)} AS server_version, r.${quoteIdent(SYNC_SCOPES_COLUMN)} AS scopes, r.${quoteIdent(SYNC_PAYLOAD_COLUMN)} AS payload, r.${quoteIdent(SYNC_COLUMN_VERSIONS_COLUMN)} AS column_versions
     FROM (${candidates}) c
     LEFT JOIN ${quoteIdent(table.name)} r
       ON r.${quoteIdent(SYNC_PARTITION_COLUMN)}=${dialect === 'sqlite' ? '?1' : '$1'} AND r.${quoteIdent(SYNC_ROW_ID_COLUMN)}=c.row_id
     ORDER BY c.row_id`;
}

/**
 * The §4.7 bootstrap extent of one (table, filter): the rows holding a
 * `sync_row_scopes` entry for every variable of the filter. A row holds one
 * entry per variable. The count takes one of two index-only plans by the
 * entries of the variable `scanRows` seeks (`chooseScanVariable`), read up
 * to 4,096:
 *
 *   - under 4,096: the seek variable's primary-key range, each candidate
 *     checked with one primary-key lookup per value of every other variable
 *     (the full key). The cost follows the seek range, at most 4,095
 *     candidates, however many entries the other variables hold;
 *   - otherwise: each variable's range read once and grouped by `row_id`; a
 *     row matches when its group has one entry per filter variable. The cost
 *     follows the sum of the ranges, which a lookup per candidate passes
 *     once the seek range is this large.
 *
 * The planners would otherwise merge the per-variable reads into one range
 * of the table's whole scope index: PostgreSQL keeps a LATERAL subquery with
 * `OFFSET 0` as its own scan, and SQLite's CROSS JOIN fixes the variables,
 * and a lookup's values, as the outer loop. PostgreSQL answers a lookup from the by-row index with
 * a heap filter unless the lookup is its own subplan (`OFFSET 0`) with every
 * key column bound.
 *
 * Bind order:
 *   - postgres: [partition, records as JSON text]; one `(sub, n)` row per
 *     `{i, tbl, var, vals, vars}` record, so the counts of concurrent
 *     bootstraps share one statement;
 *   - sqlite:   [partition, tbl, var, vals as JSON text, vars as JSON text];
 *     one `n` row.
 * `var` and `vals` name the seek variable and its values; `vars` is the
 * JSON array of `{var, vals}` for every variable of the filter.
 */
export function countRowsSql(dialect: RelationalDialect): string {
  return dialect === 'sqlite'
    ? `SELECT CASE WHEN (SELECT count(*) FROM (SELECT 1 FROM sync_row_scopes
         WHERE partition=?1 AND tbl=?2 AND var=?3 AND value IN (SELECT value FROM json_each(?4)) LIMIT 4096)) < 4096
       THEN (SELECT count(*) FROM sync_row_scopes b
         WHERE b.partition=?1 AND b.tbl=?2 AND b.var=?3 AND b.value IN (SELECT value FROM json_each(?4))
           AND NOT EXISTS (SELECT 1 FROM json_each(?5) f WHERE json_extract(f.value, '$.var')<>?3
             AND NOT EXISTS (SELECT 1 FROM json_each(f.value, '$.vals') w
               CROSS JOIN sync_row_scopes o ON o.partition=?1 AND o.tbl=?2 AND o.var=json_extract(f.value, '$.var')
                 AND o.value=w.value AND o.row_id=b.row_id)))
       ELSE (SELECT count(*) FROM (SELECT b.row_id FROM json_each(?5) f
         CROSS JOIN sync_row_scopes b WHERE b.partition=?1 AND b.tbl=?2 AND b.var=json_extract(f.value, '$.var')
           AND b.value IN (SELECT value FROM json_each(f.value, '$.vals'))
         GROUP BY b.row_id HAVING count(*)=json_array_length(?5))) END AS n`
    : `SELECT s.i AS sub, CASE WHEN (SELECT count(*) FROM (SELECT 1 FROM unnest(s.vals) v(value)
         CROSS JOIN LATERAL (SELECT 1 FROM sync_row_scopes
           WHERE partition=$1 AND tbl=s.tbl AND var=s.var AND value=v.value OFFSET 0) b LIMIT 4096) x) < 4096
       THEN (SELECT count(*) FROM unnest(s.vals) v(value)
         CROSS JOIN LATERAL (SELECT row_id FROM sync_row_scopes
           WHERE partition=$1 AND tbl=s.tbl AND var=s.var AND value=v.value) b
         WHERE NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(s.vars) AS f(var text, vals text[])
           WHERE f.var<>s.var AND NOT EXISTS (SELECT 1 FROM unnest(f.vals) w(value) WHERE EXISTS (SELECT 1 FROM sync_row_scopes o
             WHERE o.partition=$1 AND o.tbl=s.tbl AND o.var=f.var AND o.value=w.value AND o.row_id=b.row_id OFFSET 0))))
       ELSE (SELECT count(*) FROM (SELECT b.row_id FROM jsonb_to_recordset(s.vars) AS f(var text, vals text[])
         CROSS JOIN LATERAL (SELECT row_id FROM sync_row_scopes
           WHERE partition=$1 AND tbl=s.tbl AND var=f.var AND value=ANY(f.vals) OFFSET 0) b
         GROUP BY b.row_id HAVING count(*)=jsonb_array_length(s.vars)) x) END AS n
       FROM jsonb_to_recordset($2::text::jsonb) AS s(i int, tbl text, var text, vals text[], vars jsonb)`;
}

/**
 * Selectivity probe for `chooseScanVariable`: per `{i, tbl, var, vals}`
 * record of the JSON array, the count of its `sync_row_scopes` entries up
 * to a cap, read from the covering primary key. Rows come back as
 * `(sub, n)`, `sub` being the record's `i`.
 *
 * Bind order:
 *   - postgres: [partition, records as JSON text]; each record carries its
 *     own cap as `lim`, so probes of concurrent scans share one statement;
 *   - sqlite:   [partition, records as JSON text, cap]. SQLite rejects a
 *     correlated LIMIT, so one cap binds for every record.
 */
export function scanProbeSql(dialect: RelationalDialect): string {
  return dialect === 'sqlite'
    ? `SELECT json_extract(p.value, '$.i') AS sub, (SELECT count(*) FROM (SELECT 1 FROM sync_row_scopes
         WHERE partition=?1 AND tbl=json_extract(p.value, '$.tbl') AND var=json_extract(p.value, '$.var')
           AND value IN (SELECT value FROM json_each(p.value, '$.vals')) LIMIT ?3)) AS n
       FROM json_each(?2) AS p`
    : `SELECT p.i AS sub, (SELECT count(*) FROM (SELECT 1 FROM sync_row_scopes
         WHERE partition=$1 AND tbl=p.tbl AND var=p.var AND value=ANY(p.vals) LIMIT p.lim) x) AS n
       FROM jsonb_to_recordset($2::text::jsonb) AS p(i int, tbl text, var text, vals text[], lim int)`;
}

/**
 * PostgreSQL set-based form of `scanRowPageSql`: one statement answers the
 * page of every subscription scanning any table in a pull. `$2` is a JSON
 * array of `{i, tbl, var, vals, after, lim}` records; each record runs the
 * same per-value candidate ranges through a LATERAL join, so every
 * subscription keeps its own keyset cursor and LIMIT. The candidate side is
 * table-agnostic (a spec names its table), so the statement joins the row
 * table once per table present in the batch through a UNION ALL branch that
 * keeps only its own candidates. Rows arrive ordered by (i, row_id).
 *
 * Params: [partition, specs (JSON text)]. The specs bind as text before
 * the JSONB cast, so a driver that JSON-encodes a string bound to a `jsonb`
 * parameter (Bun.sql) cannot turn the array into a JSON string.
 */
export function scanRowBatchSql(tables: readonly CompiledTable[]): string {
  // One branch per table, each keeping only its own candidates and selecting
  // the same meta columns so the caller decodes one row shape.
  const projection = tables
    .map((table) => {
      const quoted = quoteIdent(table.name);
      return `SELECT c.sub AS sub, c.row_id AS row_id, r.${quoteIdent(SYNC_VERSION_COLUMN)} AS server_version, r.${quoteIdent(SYNC_SCOPES_COLUMN)} AS scopes, r.${quoteIdent(SYNC_PAYLOAD_COLUMN)} AS payload, r.${quoteIdent(SYNC_COLUMN_VERSIONS_COLUMN)} AS column_versions
       FROM cand c
       LEFT JOIN ${quoted} r
         ON r.${quoteIdent(SYNC_PARTITION_COLUMN)}=$1 AND r.${quoteIdent(SYNC_ROW_ID_COLUMN)}=c.row_id
      WHERE c.tbl='${table.name.replaceAll("'", "''")}'`;
    })
    .join('\n     UNION ALL ');
  return `WITH cand AS (
       SELECT s.i AS sub, c.row_id AS row_id, s.tbl AS tbl
         FROM jsonb_to_recordset($2::text::jsonb) AS s(i int, tbl text, var text, vals text[], after text, lim int)
         CROSS JOIN LATERAL (SELECT DISTINCT x.row_id FROM unnest(s.vals) v(value)
           CROSS JOIN LATERAL (SELECT row_id FROM sync_row_scopes
             WHERE partition=$1 AND tbl=s.tbl AND var=s.var AND value=v.value AND row_id>s.after
             ORDER BY row_id LIMIT s.lim) x
           ORDER BY x.row_id LIMIT s.lim) c)
     ${projection}
     ORDER BY sub, row_id`;
}

/**
 * PostgreSQL push read-ahead across every table a commit targets, in one
 * statement: each requested row id with its stored row (NULL columns when
 * absent, `selectRowSql` shape) and its §5 delete tombstone. Params:
 * [partition, specs as JSON text], `specs` = `{tbl, ids: string[]}` records.
 */
export function prefetchRowsBatchSql(
  tables: readonly CompiledTable[],
  params: { readonly partition: string; readonly specs: string } = {
    partition: '$1',
    specs: '$2',
  },
): string {
  // One branch per table: a lateral join cannot switch its relation per
  // record, and the union keeps the whole read-ahead one round trip.
  const projection = tables
    .map((table) => {
      const quoted = quoteIdent(table.name);
      return `SELECT ids.tbl AS tbl, ids.id AS lookup_id, r.${quoteIdent(SYNC_ROW_ID_COLUMN)} AS row_id, r.${quoteIdent(SYNC_VERSION_COLUMN)} AS server_version, r.${quoteIdent(SYNC_SCOPES_COLUMN)} AS scopes, r.${quoteIdent(SYNC_PAYLOAD_COLUMN)} AS payload, r.${quoteIdent(SYNC_COLUMN_VERSIONS_COLUMN)} AS column_versions, t.commit_seq AS tombstone_seq, t.server_version AS tombstone_version, t.scopes AS tombstone_scopes
       FROM ids
       LEFT JOIN ${quoted} r
         ON r.${quoteIdent(SYNC_PARTITION_COLUMN)}=${params.partition} AND r.${quoteIdent(SYNC_ROW_ID_COLUMN)}=ids.id
       LEFT JOIN sync_tombstones t
         ON t.partition=${params.partition} AND t.tbl=ids.tbl AND t.row_id=ids.id
      WHERE ids.tbl='${table.name.replaceAll("'", "''")}'`;
    })
    .join('\n     UNION ALL ');
  return `WITH ids AS (
       SELECT spec.tbl AS tbl, entry.id AS id
         FROM jsonb_to_recordset(${params.specs}::text::jsonb) AS spec(tbl text, ids jsonb)
         CROSS JOIN LATERAL jsonb_array_elements_text(spec.ids) AS entry(id)
     )
     ${projection}`;
}

/**
 * SELECT the rows that reference one blob with their stored scope maps, in
 * one statement for any number of references: the by-blob index range
 * (§5.9.4) supplies the candidates and a `CASE` on the candidate's table
 * name looks each scope map up by primary key in that table's own relation.
 * A reference whose table left the schema or whose row is gone has NULL
 * `scopes`. Needs at least one table. Params: [partition, blobId].
 */
export function rowsReferencingBlobSql(
  tables: Iterable<CompiledTable>,
  dialect: RelationalDialect,
): string {
  const p = dialect === 'sqlite' ? ['?', '?'] : ['$1', '$2'];
  const branches = [...tables].map(
    (table) =>
      `WHEN '${table.name.replaceAll("'", "''")}' THEN (SELECT t.${quoteIdent(SYNC_SCOPES_COLUMN)} FROM ${quoteIdent(table.name)} t WHERE t.${quoteIdent(SYNC_PARTITION_COLUMN)}=r.partition AND t.${quoteIdent(SYNC_ROW_ID_COLUMN)}=r.row_id)`,
  );
  return `SELECT r.tbl AS tbl, r.row_id AS row_id, CASE r.tbl ${branches.join(' ')} END AS scopes FROM sync_blob_refs r WHERE r.partition=${p[0]} AND r.blob_id=${p[1]}`;
}

/** DELETE one stored row. Params: [partition, rowId]. */
export function deleteRowSql(
  table: CompiledTable,
  dialect: RelationalDialect,
): string {
  const p = dialect === 'sqlite' ? ['?', '?'] : ['$1', '$2'];
  return `DELETE FROM ${quoteIdent(table.name)} WHERE ${quoteIdent(SYNC_PARTITION_COLUMN)}=${p[0]} AND ${quoteIdent(SYNC_ROW_ID_COLUMN)}=${p[1]}`;
}

/**
 * SQLite: remove the old row's exact scope keys before replacing or deleting the row.
 * Params: [partition, table, rowId, partition, rowId]. The caller keeps this
 * statement and the row write in the same transaction (or D1 atomic batch).
 */
export function deleteSqliteRowScopesSql(table: CompiledTable): string {
  return `DELETE FROM sync_row_scopes
    WHERE partition=? AND tbl=? AND row_id=?
      AND (var, value) IN (
        SELECT key, value FROM json_each((
          SELECT ${quoteIdent(SYNC_SCOPES_COLUMN)} FROM ${quoteIdent(table.name)}
          WHERE ${quoteIdent(SYNC_PARTITION_COLUMN)}=? AND ${quoteIdent(SYNC_ROW_ID_COLUMN)}=?
        ))
      )`;
}

/**
 * The schema-version marker table gates DDL work. `ensureSchema` compares the
 * stored version and skips
 * all introspection/DDL when it matches — one cheap read per storage
 * instance (relevant for D1's per-request instantiation).
 *
 * `layouts` persists each table's column layout (name/type/nullable, the
 * exact inputs the row codec's byte layout depends on) as of the LAST
 * applied schema version. The codec is strict — a payload only decodes
 * under the column list it was encoded with — so a version bump MUST
 * re-encode stored payloads (append trailing NULLs for added columns);
 * decoding the old bytes requires the old layout, and this column is where
 * it lives.
 */
export const SCHEMA_META_DDL_SQLITE = `CREATE TABLE IF NOT EXISTS sync_schema_meta(
  id INTEGER PRIMARY KEY CHECK (id = 1),
  schema_version INTEGER NOT NULL,
  layouts TEXT NOT NULL DEFAULT '{}'
)`;

export const SCHEMA_META_DDL_POSTGRES = `CREATE TABLE IF NOT EXISTS sync_schema_meta(
  id INTEGER PRIMARY KEY CHECK (id = 1),
  schema_version BIGINT NOT NULL,
  layouts TEXT NOT NULL DEFAULT '{}'
)`;

// -- column layouts + payload migration (version bumps) ----------------------

/** The codec-relevant subset of a column, persisted per applied version. */
export interface StoredColumnLayout {
  readonly name: string;
  readonly type: RowColumn['type'];
  readonly nullable: boolean;
}

export type StoredLayouts = Record<string, readonly StoredColumnLayout[]>;

/** The layouts JSON persisted alongside the schema version marker. */
export function layoutsOf(schema: CompiledSchema): string {
  const out: Record<string, unknown> = {};
  const scopes: Record<string, string[]> = {};
  for (const table of schema.tables.values()) {
    out[table.name] = table.columns.map((column) => ({
      name: column.name,
      type: column.type,
      nullable: column.nullable,
    }));
    scopes[table.name] = scopePatternsOf(table);
  }
  // `sync_` is a reserved table-name prefix, so this key names no table.
  out.sync_scopes = scopes;
  return JSON.stringify(out);
}

function scopePatternsOf(table: CompiledTable): string[] {
  return table.scopePatterns
    .map(({ prefix, variable, column }) => `${prefix}:{${variable}}@${column}`)
    .sort();
}

export function parseLayouts(json: string | null | undefined): StoredLayouts {
  if (json === null || json === undefined || json.length === 0) return {};
  const { sync_scopes: _scopes, ...layouts } = JSON.parse(json) as Record<
    string,
    unknown
  >;
  return layouts as StoredLayouts;
}

/**
 * §3.1: the configured tables whose scope patterns differ from the recorded
 * ones, or `undefined` when the marker predates recorded patterns (nothing to
 * compare). A schema-version bump re-keys these tables.
 */
export function changedScopePatterns(
  schema: CompiledSchema,
  storedJson: string | null | undefined,
): { table: string; stored: string; configured: string }[] | undefined {
  if (storedJson === null || storedJson === undefined || storedJson === '')
    return [];
  const stored = (
    JSON.parse(storedJson) as {
      sync_scopes?: Record<string, readonly string[]>;
    }
  ).sync_scopes;
  if (stored === undefined) return undefined;
  return [...schema.tables.values()].flatMap((table) => {
    const before = stored[table.name];
    const after = scopePatternsOf(table);
    return before !== undefined && before.join('\n') !== after.join('\n')
      ? [
          {
            table: table.name,
            stored: before.join(' '),
            configured: after.join(' '),
          },
        ]
      : [];
  });
}

/**
 * §3.1: at the same schema version, refuse a configured table whose patterns
 * differ from the recorded ones. Returns false when the marker predates
 * recorded patterns, so the caller records them.
 */
export function assertStoredScopePatterns(
  schema: CompiledSchema,
  storedJson: string | null | undefined,
): boolean {
  const changed = changedScopePatterns(schema, storedJson);
  if (changed?.[0] !== undefined) {
    throw new StorageQueryError(
      'sync.storage.scope_patterns_changed',
      changed[0],
    );
  }
  return changed !== undefined;
}

/**
 * §3.1 re-key, before the row walk: drop the re-keyed tables' row scope index
 * entries and tombstones. The re-key takes a commit sequence number of its
 * own in every partition and records it as each re-keyed table's horizon
 * (§4.6), past the changes logged under the previous patterns. Empty when
 * nothing re-keys.
 */
export function rekeyCleanupSql(tables: readonly string[]): string[] {
  if (tables.length === 0) return [];
  const names = tables.map((name) => `'${name.replaceAll("'", "''")}'`);
  return [
    `DELETE FROM sync_row_scopes WHERE tbl IN (${names.join(',')})`,
    `DELETE FROM sync_tombstones WHERE tbl IN (${names.join(',')})`,
    'UPDATE sync_partitions SET max_commit_seq=max_commit_seq+1',
    ...names.map(
      (name) => `INSERT INTO sync_table_horizons(partition, tbl, commit_seq)
    SELECT partition, ${name}, max_commit_seq FROM sync_partitions WHERE true
    ON CONFLICT(partition, tbl) DO UPDATE SET commit_seq=excluded.commit_seq`,
    ),
  ];
}

/**
 * §3.1 re-key: index the scopes of one rewritten page of rows. The entries
 * bind as one JSON array of `[partition, variable, value, rowId]`, so the
 * statement reads no row table (a planner that ranges a page over a declared
 * index would scan the whole partition per page). Params: [entries].
 */
export function rekeyRowScopesSql(
  table: CompiledTable,
  dialect: RelationalDialect,
): string {
  const name = `'${table.name.replaceAll("'", "''")}'`;
  return dialect === 'sqlite'
    ? `INSERT INTO sync_row_scopes(partition, tbl, var, value, row_id)
    SELECT json_extract(e.value, '$[0]'), ${name}, json_extract(e.value, '$[1]'), json_extract(e.value, '$[2]'), json_extract(e.value, '$[3]')
      FROM json_each(?) AS e`
    : `INSERT INTO sync_row_scopes(partition, tbl, var, value, row_id)
    SELECT e->>0, ${name}, e->>1, e->>2, e->>3
      FROM jsonb_array_elements($1::text::jsonb) AS e`;
}

/**
 * Version equality is not layout equality: a marker written by another build
 * at the same version describes rows the running codec cannot decode. Refuse
 * when the stored layouts disagree with the configured schema, naming the
 * first table (and column) that differs.
 */
export function assertStoredLayouts(
  schema: CompiledSchema,
  storedJson: string | null | undefined,
): void {
  const storedLayouts = parseLayouts(storedJson);
  const configuredLayouts = parseLayouts(layoutsOf(schema));
  for (const [tableName, columns] of Object.entries(configuredLayouts)) {
    const stored = storedLayouts[tableName];
    const columnCount = Math.max(columns.length, stored?.length ?? 0);
    for (let index = 0; index < columnCount; index++) {
      const expected = columns[index];
      const actual = stored?.[index];
      if (
        expected !== undefined &&
        actual !== undefined &&
        actual.name === expected.name &&
        actual.type === expected.type &&
        actual.nullable === expected.nullable
      ) {
        continue;
      }
      throw new StorageQueryError('sync.storage.stored_layout_mismatch', {
        table: tableName,
        column: expected?.name ?? actual?.name ?? '',
      });
    }
  }
  for (const tableName of Object.keys(storedLayouts)) {
    if (!(tableName in configuredLayouts)) {
      throw new StorageQueryError('sync.storage.stored_layout_mismatch', {
        table: tableName,
      });
    }
  }
}

/**
 * Tables present in the stored layout but absent from the configured head
 * schema. A schema-version bump retires their relational current-row tables;
 * append-only commit history remains governed by the normal retention policy.
 */
export function retiredTableNames(
  schema: CompiledSchema,
  storedLayouts: StoredLayouts,
): string[] {
  return Object.keys(storedLayouts)
    .filter((name) => !schema.tables.has(name))
    .sort();
}

/** Idempotent DDL for one retired relational current-row table. */
export function dropTableDdl(tableName: string): string {
  return `DROP TABLE IF EXISTS ${quoteIdent(tableName)}`;
}

/**
 * Enforce the migration subset on a table's column list: the old layout
 * must be a prefix (same name and type) of the new one, a column may change
 * only from required to nullable (SPEC §2.4, relaxing a required column), and
 * appended columns must be nullable (there is no default to backfill).
 * Returns `true` iff columns were appended.
 */
export function assertAppendOnlyMigration(
  tableName: string,
  oldLayout: readonly StoredColumnLayout[],
  table: CompiledTable,
): boolean {
  if (oldLayout.length > table.columns.length) {
    throw new Error(
      `table ${JSON.stringify(tableName)}: the schema removed columns — only appending nullable columns is supported; indexes may be created, replaced, or dropped independently`,
    );
  }
  for (let i = 0; i < oldLayout.length; i++) {
    const before = oldLayout[i];
    const after = table.columns[i];
    if (
      before === undefined ||
      after === undefined ||
      before.name !== after.name ||
      before.type !== after.type ||
      (before.nullable && !after.nullable)
    ) {
      throw new Error(
        `table ${JSON.stringify(tableName)}: column ${i} changed (${JSON.stringify(before)} → ${JSON.stringify({ name: after?.name, type: after?.type, nullable: after?.nullable })}) — only appending nullable columns and relaxing a required column are supported`,
      );
    }
  }
  for (let i = oldLayout.length; i < table.columns.length; i++) {
    const added = table.columns[i];
    if (added !== undefined && !added.nullable) {
      throw new Error(
        `table ${JSON.stringify(tableName)}: added column ${JSON.stringify(added.name)} must be nullable — existing rows have no value to backfill`,
      );
    }
  }
  return oldLayout.length < table.columns.length;
}

/**
 * Re-encode an old-layout payload under the current columns: decode with
 * the layout it was written under, append NULLs for the added columns,
 * encode with the current column list. The write path (§3.4 scope-strip,
 * CRDT merge, conflict serverRow) and the bootstrap serve path both decode
 * stored payloads under the CURRENT schema, so this migration is a
 * correctness requirement of the version bump, not an optimization.
 */
export function migratePayload(
  oldLayout: readonly StoredColumnLayout[],
  table: CompiledTable,
  payload: Uint8Array,
): Uint8Array {
  const values = decodeRow(oldLayout as readonly RowColumn[], payload);
  while (values.length < table.columns.length) values.push(null);
  return encodeRow(table.columns, values);
}

/**
 * Keyset-paged scan of a row table for the migration rewrite.
 * Params: [afterPartition, afterRowId, limit].
 */
export function selectRowsForRewriteSql(
  table: CompiledTable,
  dialect: RelationalDialect,
): string {
  const p = dialect === 'sqlite' ? ['?', '?', '?'] : ['$1', '$2', '$3'];
  return `SELECT ${quoteIdent(SYNC_PARTITION_COLUMN)} AS partition, ${quoteIdent(SYNC_ROW_ID_COLUMN)} AS row_id, ${quoteIdent(SYNC_PAYLOAD_COLUMN)} AS payload
     FROM ${quoteIdent(table.name)}
     WHERE (${quoteIdent(SYNC_PARTITION_COLUMN)}, ${quoteIdent(SYNC_ROW_ID_COLUMN)}) > (${p[0]}, ${p[1]})
     ORDER BY ${quoteIdent(SYNC_PARTITION_COLUMN)}, ${quoteIdent(SYNC_ROW_ID_COLUMN)}
     LIMIT ${p[2]}`;
}

/**
 * Keyset-paged scan of a table's logged changes for the migration rewrite:
 * a column append re-encodes them with the rows, because the live section
 * serves logged payloads under the current columns (SPEC §2.4). A change at
 * or below the table's horizon is never served (§4.5) and stays as logged;
 * a re-key in the same bump puts every earlier change there.
 * Params: [table, afterPartition, afterSeq, afterIdx, limit].
 */
export function selectChangesForRewriteSql(dialect: RelationalDialect): string {
  const p =
    dialect === 'sqlite'
      ? ['?', '?', '?', '?', '?']
      : ['$1', '$2', '$3', '$4', '$5'];
  return `SELECT c.partition, c.commit_seq, c.idx, c.payload FROM sync_changes c
     WHERE c.tbl=${p[0]} AND c.payload IS NOT NULL
       AND (c.partition, c.commit_seq, c.idx) > (${p[1]}, ${p[2]}, ${p[3]})
       AND NOT EXISTS (SELECT 1 FROM sync_table_horizons h
         WHERE h.partition=c.partition AND h.tbl=c.tbl
           AND h.commit_seq >= c.commit_seq)
     ORDER BY c.partition, c.commit_seq, c.idx
     LIMIT ${p[4]}`;
}

/**
 * §3.1 re-key: the row's stored scopes under the table's current patterns. A
 * row without a value for one of them refuses the bump.
 */
export function rekeyedScopes(
  table: CompiledTable,
  values: readonly RowValue[],
  rowId: string,
): Record<string, string> {
  const extracted = storedScopesForRow(table, values);
  if ('missing' in extracted) {
    throw new StorageQueryError('sync.storage.scope_value_missing', {
      table: table.name,
      variable: extracted.missing,
      rowId,
    });
  }
  return extracted.scopes;
}

/**
 * SQLite/D1: rewrite one row during a migration: refresh the projection columns (when
 * materialized), the stored scopes when the table re-keys (§3.1), and the
 * payload. Bind with `rewriteValues`.
 */
export function rewriteRowSql(table: CompiledTable, rekey: boolean): string {
  const sets = [
    ...(table.materialize
      ? table.columns.map((column) => `${quoteIdent(column.name)}=?`)
      : []),
    ...(rekey ? [`${quoteIdent(SYNC_SCOPES_COLUMN)}=?`] : []),
    `${quoteIdent(SYNC_PAYLOAD_COLUMN)}=?`,
  ];
  return `UPDATE ${quoteIdent(table.name)} SET ${sets.join(', ')} WHERE ${quoteIdent(SYNC_PARTITION_COLUMN)}=? AND ${quoteIdent(SYNC_ROW_ID_COLUMN)}=?`;
}

/**
 * Bind values for `rewriteRowSql` from the (already migrated) payload:
 * projection columns, the re-keyed scopes JSON, payload, partition, row id.
 */
export function rewriteValues(
  table: CompiledTable,
  partition: string,
  rowId: string,
  payload: Uint8Array,
  dialect: RelationalDialect,
  scopes: Record<string, string> | undefined,
): RowValue[] {
  const out: RowValue[] = [];
  if (table.materialize) {
    const values = decodeRow(table.columns, payload);
    for (let i = 0; i < table.columns.length; i++) {
      const column = table.columns[i];
      if (column === undefined) continue;
      out.push(toSqlValue(column, values[i] ?? null, dialect));
    }
  }
  if (scopes !== undefined) out.push(JSON.stringify(scopes));
  out.push(payload, partition, rowId);
  return out;
}

/**
 * What the migration rewrite phase must do for one table, derived from the
 * persisted layouts + the physical columns present before this run.
 *
 * - `migrate`: the layout gained columns — every stored payload re-encodes
 *   under the new column list (correctness; see `migratePayload`).
 * - `backfill`: the table just gained physical projection columns whose
 *   values exist in stored payloads (materialization flipped on) — the
 *   projection refreshes from the payload, no re-encode.
 * - `relaxed`: existing projection columns the bump turns from required to
 *   nullable (SPEC §2.4). Their payload bytes are unchanged; only the
 *   physical `NOT NULL` goes.
 */
export function rewritePlan(
  table: CompiledTable,
  oldLayout: readonly StoredColumnLayout[] | undefined,
  physicalColumnsBefore: ReadonlySet<string> | undefined,
): { migrate: boolean; backfill: boolean; relaxed: string[] } {
  if (oldLayout === undefined || physicalColumnsBefore === undefined) {
    // Fresh table (or a pre-layout database, which cannot be reasoned
    // about): nothing stored to rewrite.
    return { migrate: false, backfill: false, relaxed: [] };
  }
  const migrate = assertAppendOnlyMigration(table.name, oldLayout, table);
  const backfill =
    table.materialize &&
    table.columns.some(
      (column, index) =>
        index < oldLayout.length && // value exists in old payloads
        !physicalColumnsBefore.has(column.name), // column was just added
    );
  const relaxed = table.materialize
    ? table.columns
        .filter(
          (column, index) =>
            oldLayout[index]?.nullable === false &&
            column.nullable &&
            physicalColumnsBefore.has(column.name),
        )
        .map((column) => column.name)
    : [];
  return { migrate, backfill, relaxed };
}

/**
 * One physical column of a SQLite table plus the SQL of every index and
 * trigger on it, read by {@link SQLITE_TABLE_REBUILD_SQL}.
 */
export interface SqliteRebuildColumnRow {
  readonly name: string;
  readonly type: string;
  readonly not_null: number;
  readonly dflt_value: string | null;
  readonly pk: number;
  /** JSON array of the table's index and trigger SQL (same on every row). */
  readonly dependents: string;
}

/** Binds the table name once (`?1`); one statement, so D1 spends one query. */
export const SQLITE_TABLE_REBUILD_SQL = `SELECT name, type, "notnull" AS not_null, dflt_value, pk,
  (SELECT json_group_array(sql) FROM sqlite_master
    WHERE tbl_name=?1 AND type IN ('index', 'trigger') AND sql IS NOT NULL) AS dependents
  FROM pragma_table_info(?1) ORDER BY cid`;

/**
 * SQLite has no `ALTER COLUMN … DROP NOT NULL` (SPEC §2.4, relaxing a
 * required column): rebuild the table as a copy that keeps every physical
 * column declaration except `NOT NULL` on `relaxed`, copy every row, swap
 * it in, and recreate the indexes and triggers the original carried
 * (operator-added ones included). Rows, payloads and stored scopes are copied
 * verbatim. Empty when no relaxed column is physically `NOT NULL`.
 */
export function sqliteRelaxRebuildDdl(
  tableName: string,
  columns: readonly SqliteRebuildColumnRow[],
  relaxed: readonly string[],
): string[] {
  const relax = (column: SqliteRebuildColumnRow): boolean =>
    column.not_null === 1 && relaxed.includes(column.name);
  if (!columns.some(relax)) return [];
  const target = quoteIdent(tableName);
  // The `sync_` prefix is reserved for server storage, so no app table
  // collides with the copy.
  const copy = quoteIdent(`sync_rebuild_${tableName}`);
  const names = columns.map((column) => quoteIdent(column.name)).join(', ');
  const definitions = columns.map((column) =>
    [
      quoteIdent(column.name),
      ...(column.type === '' ? [] : [column.type]),
      ...(column.not_null === 1 && !relax(column) ? ['NOT NULL'] : []),
      ...(column.dflt_value === null ? [] : [`DEFAULT ${column.dflt_value}`]),
    ].join(' '),
  );
  const primaryKey = columns
    .filter((column) => column.pk > 0)
    .sort((a, b) => a.pk - b.pk)
    .map((column) => quoteIdent(column.name));
  return [
    `CREATE TABLE ${copy} (${[...definitions, `PRIMARY KEY (${primaryKey.join(', ')})`].join(', ')})`,
    `INSERT INTO ${copy} (${names}) SELECT ${names} FROM ${target}`,
    `DROP TABLE ${target}`,
    `ALTER TABLE ${copy} RENAME TO ${target}`,
    ...(JSON.parse(columns[0]?.dependents ?? '[]') as string[]),
  ];
}

/**
 * Every DDL statement to bring a database from the introspected relational
 * projections to `schema`: CREATE TABLE for absent tables, ADD COLUMN for
 * missing columns, and the secondary-index diff. An existing Syncular-owned
 * index stays when the declaration still wants its physical name with the
 * same {@link indexSignature}; every other owned index is dropped and every
 * missing one is created, so a bump rebuilds only changed or new indexes.
 *
 * The drop set is limited to Syncular-owned indexes: physical names carrying
 * {@link SYNC_INDEX_PREFIX}, plus bare declared names (databases whose
 * projection indexes predate the ownership prefix migrate onto the prefixed
 * scheme through this rule). Operator-added tuning indexes keep their own
 * names and survive every bump.
 */
export function schemaDdl(
  schema: CompiledSchema,
  existingColumnsByTable: ReadonlyMap<string, ReadonlySet<string>>,
  dialect: RelationalDialect,
  existingIndexesByTable: ReadonlyMap<
    string,
    ReadonlyMap<string, string>
  > = new Map(),
): string[] {
  const drops: string[] = [];
  const creates: string[] = [];
  for (const table of schema.tables.values()) {
    const existing = existingColumnsByTable.get(table.name);
    const desired = desiredIndexes(table);
    if (existing === undefined) {
      creates.push(createTableDdl(table, dialect));
    } else {
      const declared = new Set(table.indexes.map((index) => index.name));
      for (const [indexName, signature] of existingIndexesByTable.get(
        table.name,
      ) ?? []) {
        const want = desired.find((index) => index.name === indexName);
        if (
          want !== undefined &&
          (want.signature === undefined || want.signature === signature)
        ) {
          continue;
        }
        if (
          indexName.startsWith(SYNC_INDEX_PREFIX) ||
          declared.has(indexName)
        ) {
          drops.push(dropIndexDdl(indexName));
        }
      }
      creates.push(...addColumnDdl(table, existing, dialect));
    }
    creates.push(...desired.map((index) => index.ddl));
  }
  // Every drop precedes every create: an index name moving between tables in
  // one bump must release the global (SQLite) index namespace before the
  // receiving table re-creates it.
  return [...drops, ...creates];
}

/**
 * DDL that reconciles the server-only indexes of a database already at
 * `schema.version`, so declaring or changing a `serverIndexes` entry needs no
 * schema-version bump (server indexes never reach a client). It creates
 * missing server indexes and drops every Syncular-owned index the schema no
 * longer names. Declared `indexes` belong to the version bump and are never
 * created or rebuilt here.
 */
export function serverIndexDdl(
  schema: CompiledSchema,
  existingIndexesByTable: ReadonlyMap<string, ReadonlyMap<string, string>>,
): string[] {
  const drops: string[] = [];
  const creates: string[] = [];
  for (const table of schema.tables.values()) {
    // Every table exists at the current version; a table the introspection
    // reported no index for (Postgres lists none for a primary-key-only
    // table) has none.
    const existing = existingIndexesByTable.get(table.name) ?? new Map();
    const desired = desiredIndexes(table);
    for (const indexName of existing.keys()) {
      if (
        indexName.startsWith(SYNC_INDEX_PREFIX) &&
        !desired.some((index) => index.name === indexName)
      ) {
        drops.push(dropIndexDdl(indexName));
      }
    }
    // `desiredIndexes` lists the declared indexes first, then the server ones.
    for (const index of desired.slice(table.indexes.length)) {
      if (!existing.has(index.name)) creates.push(index.ddl);
    }
  }
  return [...drops, ...creates];
}
