import { createIndexSql, hasUniqueIndex } from './schema';
import {
  chainsOn,
  listOutbox,
  OUTBOX_IMAGES,
  OUTBOX_TABLE,
  type OutboxOperation,
} from './outbox';
import { RETAINED_ROWS, type OverlayScope } from './failed-overlay';
import { retainedBaseWrite, restoreFailedBases } from './failed-overlay';
/**
 * Local application of server data: `COMMIT` frames (§4.5), rows segments
 * (§5.2, §5.6), and the scope-matched delete shared by the §3.3 purge
 * contract and the §5.6 first-page rule.
 */
import {
  type CommitFrame,
  decodeRow,
  type RowsSegment,
  type RowValue,
  type ScopeMap,
  type SegmentRow,
} from '@syncular/core';
import type { ClientDatabase, SqlValue } from './database';
import {
  decryptOrSealRowValues,
  type Keyring,
  type SealedRow,
} from './encryption';
import { ClientSyncError, invalidRequest } from './errors';
import {
  type CompiledClientSchema,
  type CompiledClientTable,
  quoteIdent,
  matchesLocalScopes,
  type JsonRowValue,
  pkSqlValue,
  SEALED_COLUMN,
  SEALED_KEY_COLUMN,
  SYNC_VERSION_COLUMN,
  toSqlValue,
} from './schema';

/** Lets the client wrap the physical write in its revision transaction. */
export type ApplyTransaction = (fn: () => OverlayScope) => unknown;

/**
 * A step of a generator-driven apply (§1.4 rule 4): the row count of the
 * block it writes next, a negative boundary before work that runs outside a
 * coalesced apply transaction, or async work the driver awaits outside any
 * transaction and whose result it passes back.
 */
export type ApplyStep = number | (() => Promise<unknown>);

function upsertSql(table: CompiledClientTable): string {
  const names = [
    ...table.columns.map((column) => quoteIdent(column.name)),
    quoteIdent(SYNC_VERSION_COLUMN),
    ...(table.hasEncryptedColumns
      ? [quoteIdent(SEALED_KEY_COLUMN), quoteIdent(SEALED_COLUMN)]
      : []),
  ];
  const placeholders = names.map(() => '?').join(', ');
  const updates = names
    .filter((name) => name !== quoteIdent(table.primaryKey))
    .map((name) => `${name}=excluded.${name}`)
    .join(', ');
  return `INSERT INTO ${quoteIdent(table.name)}(${names.join(', ')})VALUES(${placeholders})ON CONFLICT(${quoteIdent(table.primaryKey)})DO UPDATE SET ${updates}`;
}

export function upsertLocalRow(
  db: ClientDatabase,
  table: CompiledClientTable,
  values: readonly RowValue[],
  syncVersion: number,
  sealed?: SealedRow,
): void {
  db.exec(upsertSql(table), [
    ...values.map(toSqlValue),
    syncVersion,
    ...(table.hasEncryptedColumns
      ? [sealed?.keyId ?? null, sealed?.envelopes ?? null]
      : []),
  ]);
}

export function deleteLocalRow(
  db: ClientDatabase,
  table: CompiledClientTable,
  rowId: string,
  serverWrite = true,
): void {
  db.exec(
    `DELETE FROM ${quoteIdent(table.name)} WHERE ${quoteIdent(table.primaryKey)}=?`,
    [pkSqlValue(table, rowId)],
  );
  if (serverWrite) retainedBaseWrite(db, table, new Map([[rowId, undefined]]));
}

/**
 * §4.5 version guard for one server row: whether a write at `version` lands.
 * A skipped row keeps its overlay, so its key leaves the rebase scope unless a
 * retained base was restored for it; `kept` and `skipped` collect the keys.
 */
function lands(
  db: ClientDatabase,
  table: CompiledClientTable,
  rowId: string,
  version: number,
  kept: Set<string>,
  skipped: Set<string>,
): boolean {
  const key = JSON.stringify([table.name, rowId]);
  const local = db.query(
    `SELECT ${quoteIdent(SYNC_VERSION_COLUMN)} AS v,EXISTS(SELECT 1 FROM ${RETAINED_ROWS} WHERE tbl=? AND id=?) AS retained FROM ${quoteIdent(table.name)} WHERE ${quoteIdent(table.primaryKey)}=?`,
    [table.name, rowId, pkSqlValue(table, rowId)],
  )[0];
  const land = local === undefined || Number(local.v) < version;
  if (land || local.retained) kept.add(key);
  else skipped.add(key);
  return land;
}

/** The scope a guarded write leaves for the overlay replay. */
function rebaseScope(
  scope: OverlayScope,
  kept: Set<string>,
  skipped: Set<string>,
): OverlayScope {
  return scope.filter((key) => kept.has(key) || !skipped.has(key));
}

/**
 * Apply one `COMMIT` frame in one local transaction (§1.4 rule 4) under the
 * §4.5 version guard: a change lands only when its `rowVersion` exceeds the
 * local row's `_sync_version`. Upserts land with `_sync_version = rowVersion`;
 * deletes remove the row. Re-application changes nothing.
 *
 * §5.11: encrypted columns are decrypted here — the apply seam. Because
 * WebCrypto is async and the local transaction is synchronous, every row is
 * decoded AND decrypted first (outside the transaction), then the resolved
 * plaintext rows are applied atomically. A decrypt failure
 * (`client.decrypt_failed`) aborts before any local write, so the commit
 * never half-applies.
 */
export async function applyCommitFrame(
  db: ClientDatabase,
  schema: CompiledClientSchema,
  frame: CommitFrame,
  encryption?: Keyring,
  transaction: (fn: () => OverlayScope) => unknown = (fn) => db.transaction(fn),
): Promise<void> {
  type Resolved =
    | { op: 'delete'; table: CompiledClientTable }
    | {
        op: 'upsert';
        table: CompiledClientTable;
        values: readonly RowValue[];
        sealed?: SealedRow | undefined;
      };
  const resolved: Resolved[] = [];
  for (const change of frame.changes) {
    const tableName = frame.tables[change.tableIndex];
    if (tableName === undefined) {
      throw invalidRequest(
        `COMMIT change tableIndex ${change.tableIndex} out of range`,
      );
    }
    const table = schema.tables.get(tableName);
    if (table === undefined) {
      throw new ClientSyncError(
        'sync.schema_mismatch',
        `COMMIT delivers unknown local table ${JSON.stringify(tableName)}`,
      );
    }
    if (change.op === 'delete') {
      resolved.push({ op: 'delete', table });
      continue;
    }
    if (change.row === undefined) {
      throw invalidRequest('upsert change without row payload');
    }
    const values = decodeRow(table.columns, change.row);
    if (table.hasEncryptedColumns) {
      resolved.push({
        op: 'upsert',
        table,
        ...(await decryptOrSealRowValues(encryption, table, values)),
      });
    } else resolved.push({ op: 'upsert', table, values });
  }
  transaction(() => {
    // Exact keys name the rows this frame rebases; unique-key peers widen the
    // replay to the table.
    const scope = resolved.flatMap((change, index) => [
      ...(hasUniqueIndex(change.table)
        ? [JSON.stringify([change.table.name])]
        : []),
      JSON.stringify([change.table.name, frame.changes[index]!.rowId]),
    ]);
    restoreFailedBases(db, schema, scope);
    const kept = new Set<string>();
    const skipped = new Set<string>();
    for (const [index, change] of resolved.entries()) {
      const { rowId, rowVersion } = frame.changes[index]!;
      const land = lands(db, change.table, rowId, rowVersion, kept, skipped);
      db.exec(
        `UPDATE ${OUTBOX_IMAGES} SET delivery_seq=MAX(COALESCE(delivery_seq,0),?) WHERE tbl=? AND row_id=?`,
        [frame.commitSeq, change.table.name, rowId],
      );
      // §7.1 chained base: this change names the version an acknowledged own
      // commit wrote; pending upserts chained on it move to that version.
      for (const { op } of db.query(
        `SELECT op FROM ${RETAINED_ROWS} WHERE tbl=? AND id=? AND commit_seq=?`,
        [change.table.name, rowId, frame.commitSeq],
      )) {
        const earlier: OutboxOperation = JSON.parse(op as string);
        for (const commit of listOutbox(db, scope))
          db.exec(`UPDATE ${OUTBOX_TABLE} SET operations=? WHERE seq=?`, [
            JSON.stringify(
              commit.operations.map((operation) =>
                chainsOn(earlier, operation)
                  ? { ...operation, baseVersion: rowVersion }
                  : operation,
              ),
            ),
            commit.seq,
          ]);
      }
      dropRetainedThrough(db, change.table.name, rowId, frame.commitSeq);
      if (!land) continue;
      if (change.op === 'delete') deleteLocalRow(db, change.table, rowId);
      else {
        upsertLocalRow(
          db,
          change.table,
          change.values,
          rowVersion,
          change.sealed,
        );
        retainedBaseWrite(
          db,
          change.table,
          new Map([[rowId, [change.values, rowVersion, change.sealed]]]),
        );
      }
    }
    return rebaseScope(scope, kept, skipped);
  });
}

/**
 * §5.2: the segment's column table must match the generated schema for
 * (table, schemaVersion) — order, names, types, nullability. A mismatch is
 * fatal (`sync.schema_mismatch`): the descriptor validates, never infers.
 */
export function validateSegmentColumns(
  schema: CompiledClientSchema,
  table: CompiledClientTable,
  segment: RowsSegment,
): void {
  const column =
    segment.columns.length !== table.columns.length
      ? 'count'
      : table.columns.findIndex(
          (expected, i) =>
            expected.name !== segment.columns[i]?.name ||
            expected.type !== segment.columns[i]?.type ||
            expected.nullable !== segment.columns[i]?.nullable,
        );
  if (
    segment.table !== table.name ||
    segment.schemaVersion !== schema.version ||
    column !== -1
  )
    throw new ClientSyncError(
      'sync.schema_mismatch',
      'rows segment columns do not match the generated schema (§5.2)',
      false,
      column === -1 ? { table: table.name } : { table: table.name, column },
    );
}

/**
 * Scope-matched local delete (§3.3 purge / §4.8 eviction / §5.6 first-page
 * rule): delete rows whose generated local scope columns match `effective`
 * (every key's column value must be in the key's value list) and that no
 * entry of `owners` matches. `owners` holds the effective scopes of every
 * other active subscription on the table that holds rows; a row one of them
 * still covers is never removed. Fails closed (`sync.scope_revoked`) when
 * the table has no local mapping for a key: precision or nothing, never
 * clear-the-table.
 */
export function localScopePredicate(
  table: CompiledClientTable,
  effective: ScopeMap,
  owners: readonly ScopeMap[],
): { sql: string; params: string[] } | undefined {
  const entries = Object.entries(effective);
  if (!entries.length || entries.some(([, values]) => !values.length)) return;
  const params: string[] = [];
  const within = (variable: string, list: string) => {
    const column = table.scopeColumnByVariable.get(variable);
    if (column === undefined)
      throw new ClientSyncError(
        'sync.scope_revoked',
        'table has no local scope-column mapping',
      );
    return `${quoteIdent(column)} IN (SELECT value FROM json_each(${list}))`;
  };
  const clauses = entries.map(([variable, values]) => {
    params.push(JSON.stringify(values));
    return within(variable, '?');
  });
  // Owners bind as one JSON parameter per variable set, so the statement
  // stays the same size at any owner count; owners of one variable bind the
  // union of their values. An owner holding another value of a variable
  // `effective` names owns none of its rows and drops out.
  const groups = new Map<string, string[][][]>();
  for (const owner of owners) {
    const keys = Object.keys(owner).sort();
    if (
      keys.some((key) =>
        effective[key]?.every((value) => !owner[key]!.includes(value)),
      )
    )
      continue;
    const tuples = groups.get(keys.join()) ?? [];
    tuples.push(keys.map((key) => owner[key]!));
    groups.set(keys.join(), tuples);
  }
  for (const [key, tuples] of groups) {
    const keys = key.split(',');
    params.push(JSON.stringify(keys[1] ? tuples : tuples.flat(2)));
    clauses.push(
      keys[1]
        ? `NOT EXISTS (SELECT 1 FROM json_each(?) o WHERE ${keys
            .map((variable, i) => within(variable, `o.value,'$[${i}]'`))
            .join(' AND ')})`
        : `NOT ${within(key, '?')}`,
    );
  }
  return { sql: clauses.join(' AND '), params };
}

/** {@link localScopePredicate} over decoded row values (retained rows). */
export function ownsLocalRow(
  table: CompiledClientTable,
  effective: ScopeMap,
  owners: readonly ScopeMap[],
  values: Readonly<Record<string, JsonRowValue>>,
): boolean {
  return (
    matchesLocalScopes(table, effective, values) &&
    !owners.some((owner) => matchesLocalScopes(table, owner, values))
  );
}

/** Drop the acknowledged retained rows of one row through `commitSeq`. */
export function dropRetainedThrough(
  db: ClientDatabase,
  table: string,
  rowId: string,
  commitSeq: number,
): void {
  db.exec(
    `DELETE FROM ${RETAINED_ROWS} WHERE tbl=? AND id=? AND commit_seq<=?`,
    [table, rowId, commitSeq],
  );
}

/** Whether the failed overlay (§7.4.4) retains rows of `table`. */
export function retainsRows(
  db: ClientDatabase,
  table: CompiledClientTable,
): boolean {
  return (
    db.query(`SELECT 1 FROM ${RETAINED_ROWS} WHERE tbl=? LIMIT 1`, [table.name])
      .length > 0
  );
}

/**
 * §7.2: an import replays only a table with intent of its own, a pending
 * operation or a retained row. A pending row of another table never replays
 * from this table's import, so it cannot put the import into replay mode.
 */
function holdsIntent(db: ClientDatabase, table: CompiledClientTable): boolean {
  return (
    db.query(
      `SELECT 1 FROM ${OUTBOX_IMAGES} WHERE tbl=?1 UNION ALL SELECT 1 FROM ${RETAINED_ROWS} WHERE tbl=?1 LIMIT 1`,
      [table.name],
    ).length > 0
  );
}

function scopedRows(
  db: ClientDatabase,
  table: CompiledClientTable,
  scope: ReturnType<typeof localScopePredicate>,
) {
  return scope
    ? db.query(
        `SELECT ${quoteIdent(table.primaryKey)} AS id FROM ${quoteIdent(table.name)} WHERE ${scope.sql}`,
        scope.params,
      )
    : [];
}

function bootstrapScope(
  db: ClientDatabase,
  table: CompiledClientTable,
  effective: ScopeMap,
  owners: readonly ScopeMap[],
): string[] {
  const rows = scopedRows(
    db,
    table,
    localScopePredicate(table, effective, owners),
  );
  rows.push(
    ...db
      .query(`SELECT id,base,intent FROM ${RETAINED_ROWS} WHERE tbl=?`, [
        table.name,
      ])
      .filter((row) =>
        [row.base, row.intent].some(
          (json) =>
            json !== null &&
            ownsLocalRow(table, effective, owners, JSON.parse(json as string)),
        ),
      ),
  );
  return rows.map((row) => JSON.stringify([table.name, String(row.id)]));
}

export function deleteScopedRows(
  db: ClientDatabase,
  table: CompiledClientTable,
  effective: ScopeMap,
  owners: readonly ScopeMap[],
): void {
  const scope = localScopePredicate(table, effective, owners);
  if (!scope) return;
  const { sql, params } = scope;
  const retained = retainsRows(db, table) ? scopedRows(db, table, scope) : [];
  db.exec(`DELETE FROM ${quoteIdent(table.name)} WHERE ${sql}`, params);
  retainedBaseWrite(
    db,
    table,
    new Map(retained.map((row) => [String(row.id), undefined])),
  );
}

/**
 * §4.8 window eviction: delete rows matching a departing unit's effective
 * scopes (same local-scope-column rule, owner exclusion and fail-closed
 * clause as {@link deleteScopedRows}) EXCEPT rows whose primary key is in
 * `pinnedRowIds` (E1 — pinned by a still-pending outbox commit). Returns
 * whether unpinned work remains and whether any scoped rows remain. Each
 * call removes at most 1,024 rows; the caller commits before yielding. Also removes the
 * evicted rows' `server_version` with them (E2 — no residual version
 * cache), which is automatic since the version column is per-row.
 */
export function evictScopedRows(
  db: ClientDatabase,
  table: CompiledClientTable,
  effective: ScopeMap,
  owners: readonly ScopeMap[],
  pinnedRowIds: ReadonlySet<string>,
): { remaining: boolean; deferred: boolean } {
  const scope = localScopePredicate(table, effective, owners);
  if (!scope) return { remaining: false, deferred: false };
  const { sql, params } = scope;
  const pk = quoteIdent(table.primaryKey);
  let pinnedClause = '';
  if (pinnedRowIds.size > 0) {
    const ids = [...pinnedRowIds];
    pinnedClause = ` AND ${pk} NOT IN (${ids.map(() => '?').join(', ')})`;
    params.push(...ids);
  }
  const target = quoteIdent(table.name);
  for (const row of db.query(
    `SELECT id,intent,base FROM ${RETAINED_ROWS} WHERE commit_seq IS NOT NULL AND tbl=?`,
    [table.name],
  )) {
    if (
      !pinnedRowIds.has(row.id as string) &&
      [row.intent, row.base].some(
        (json) =>
          json !== null &&
          ownsLocalRow(
            table,
            effective,
            owners,
            JSON.parse(json as string) as Record<string, JsonRowValue>,
          ),
      )
    )
      db.exec(
        `DELETE FROM ${RETAINED_ROWS} WHERE tbl=? AND id=? AND commit_seq IS NOT NULL`,
        [table.name, row.id as string],
      );
  }
  db.exec(
    `DELETE FROM ${target} WHERE ${pk} IN(SELECT ${pk} FROM ${target} WHERE ${sql}${pinnedClause} LIMIT 1024)`,
    params,
  );
  const remaining =
    db.query(
      `SELECT 1 FROM ${target} WHERE ${sql}${pinnedClause} LIMIT 1`,
      params,
    ).length > 0;
  const deferred =
    remaining ||
    db.query(
      `SELECT 1 FROM ${target} WHERE ${sql} LIMIT 1`,
      params.slice(0, params.length - pinnedRowIds.size),
    ).length > 0;
  return { remaining, deferred };
}

/** Descriptor fields a sqlite image is validated against (§5.3). */
export interface SqliteSegmentDescriptor {
  readonly table: string;
  readonly rowCount: number;
  readonly asOfCommitSeq: number;
  readonly scopeDigest: string;
}

const IMAGE_ALIAS = 'syncular_image';

function imageInvalid(detail: string): never {
  throw invalidRequest(`sqlite segment rejected: ${detail} (§5.3)`);
}

/**
 * Apply a §5.3 sqlite image in committed chunks of at most 65,536 rows,
 * each sized from the time the chunk before took until its COMMIT: validate
 * the in-file metadata against the descriptor, validate the data table's column names/order against the generated schema, run the
 * §5.6 first-page clear when fresh, then bulk-copy 1,024-row ranges through a
 * primary-key upsert — `_syncular_version` lands in
 * `_sync_version` exactly like a rows segment's per-row `serverVersion`.
 */
export async function applySqliteSegment(
  db: ClientDatabase,
  schema: CompiledClientSchema,
  table: CompiledClientTable,
  bytes: Uint8Array,
  descriptor: SqliteSegmentDescriptor,
  options: {
    readonly clearFirst: boolean;
    readonly effective: ScopeMap;
    /** Pair scopes of the units that own rows of the table (§3.3), read
     * inside the clearing transaction. */
    readonly owners: () => readonly ScopeMap[];
    readonly transaction?: ApplyTransaction;
    readonly onProgress?: (rowsProcessed: number) => void;
    readonly isCurrent?: () => boolean;
    /** Monotonic milliseconds that time each chunk. */
    readonly now?: () => number;
    /**
     * Table → its next chunk size, carried from one range image of a table
     * to the next (§5.3).
     */
    readonly chunkRows?: Map<string, number>;
    /** Rows of this image an earlier attempt committed (§5.6). */
    readonly appliedRows?: number | undefined;
    /** Runs inside each chunk's transaction with the rows applied so far. */
    readonly onChunk?: (appliedRows: number) => void;
  },
): Promise<number> {
  const now = options.now ?? (() => performance.now());
  const withImage = db.withSqliteImage?.bind(db);
  if (withImage === undefined) {
    throw invalidRequest(
      'database cannot import images; disable accept bit 2 (§4.2)',
    );
  }
  if (descriptor.table !== table.name) {
    imageInvalid(`descriptor table ${JSON.stringify(descriptor.table)}`);
  }
  // §5.11: an image bypasses the decrypt seam, so a server cannot serve one
  // for a table with encrypted columns.
  if (table.hasEncryptedColumns) imageInvalid('table has encrypted columns');
  return withImage(bytes, IMAGE_ALIAS, async () => {
    // 1. Metadata vs descriptor (§5.3 rule 2). A file that is not a
    //    SQLite database or lacks the metadata table fails right here.
    let meta: ReturnType<ClientDatabase['query']>;
    try {
      meta = db.query(
        `SELECT format,"table" AS tbl,"schemaVersion" AS sv,"asOfCommitSeq" AS pin,"scopeDigest" AS sd,"rowCount" AS rc FROM ${IMAGE_ALIAS}."_syncular_segment"`,
      );
    } catch {
      imageInvalid('bytes are not a SQLite image with _syncular_segment');
    }
    const record = meta[0];
    if (meta.length !== 1 || record === undefined) {
      imageInvalid('_syncular_segment must contain exactly one row');
    }
    if (
      record.format !== 1 ||
      record.tbl !== table.name ||
      Number(record.sv) !== schema.version ||
      Number(record.pin) !== descriptor.asOfCommitSeq ||
      record.sd !== descriptor.scopeDigest ||
      Number(record.rc) !== descriptor.rowCount
    )
      imageInvalid('_syncular_segment does not match the descriptor');

    // 2. Column names and order vs the generated schema (§5.3 rule 3 —
    //    sync.schema_mismatch, the §5.2 rule specialized).
    const info = db.query(
      `PRAGMA ${IMAGE_ALIAS}.table_info(${quoteIdent(table.name)})`,
    );
    const expected = [
      ...table.columns.map((column) => column.name),
      '_syncular_version',
    ];
    const actual = info.map((row) => String(row.name));
    if (
      actual.length !== expected.length ||
      expected.some((name, index) => actual[index] !== name)
    ) {
      throw new ClientSyncError(
        'sync.schema_mismatch',
        'sqlite segment columns do not match the generated schema (§5.3)',
        false,
        { table: table.name },
      );
    }

    const primaryKeys = info.filter((column) => Number(column.pk) > 0);
    if (primaryKeys.length !== 1 || primaryKeys[0]?.name !== table.primaryKey)
      imageInvalid('image primary key does not match generated schema');
    const source = `${IMAGE_ALIAS}.${quoteIdent(table.name)}`;
    const count = Number(db.query(`SELECT count(*)AS n FROM ${source}`)[0]?.n);
    if (count !== descriptor.rowCount)
      imageInvalid('image row count does not match descriptor');
    const names = table.columns.map((column) => quoteIdent(column.name));
    const version = quoteIdent(SYNC_VERSION_COLUMN);
    const insertNames = [...names, version];
    const primaryKey = quoteIdent(table.primaryKey);
    const target = quoteIdent(table.name);
    const updates = insertNames
      .filter((name) => name !== primaryKey)
      .map((name) => `${name}=excluded.${name}`)
      .join(', ');
    // A statement copies the `rows` rows after `from`; NULL keys cannot
    // hide between statements.
    const range = (from: SqlValue | undefined, rows: number) => {
      const params = from === undefined ? [] : [from];
      const predicates = from === undefined ? [] : [`${primaryKey}>?`];
      const boundary = db.query(
        `SELECT ${primaryKey} AS b FROM ${source} WHERE ${predicates[0] ?? 'true'} ORDER BY ${primaryKey} LIMIT 1 OFFSET ${rows - 1}`,
        params,
      )[0]?.b;
      if (boundary === null) imageInvalid('image primary key must not be null');
      if (boundary !== undefined) {
        predicates.push(`${primaryKey}<=?`);
        params.push(boundary);
      }
      return [boundary, predicates.join(' AND ') || 'true', params] as const;
    };
    const resumed = options.appliedRows ?? 0;
    let from = resumed ? range(undefined, resumed)[0] : undefined;
    let [boundary, where, params] = range(from, 1024);
    let applied = resumed;
    let empty = false;
    // §5.3: the first chunk of a table's first page holds 1,024 rows and the
    // next one the size the table's chunks reached before (65,536 rows when
    // none did); a later range image starts at that size. A later chunk holds
    // at least 1,024 rows, at most twice the rows of the one before and at
    // most 65,536. The second chunk of a later range image holds twice the
    // rows of the first. The two
    // latest chunks whose row counts differ by at least half the smaller
    // split write time into a per-row and a fixed part; while sizes repeat,
    // the last split's per-row time holds. A later chunk then holds the rows
    // whose per-row time fills the larger of 250 ms, the COMMIT of the chunk
    // before (from the end of its writes to the return of its transaction)
    // and the fixed part. A replaying chunk holds one statement.
    let model:
      | { rows: number; write: number; perRow: number | undefined }
      | undefined;
    const carried = options.chunkRows?.get(table.name);
    for (let size = (!options.clearFirst && carried) || 1024; ;) {
      if (options.isCurrent?.() === false) return applied - resumed;
      const started = now();
      let written = started;
      let chunk = 0;
      const clear = !applied && options.clearFirst;
      const replay = holdsIntent(db, table);
      const rows = replay
        ? db.query(`SELECT * FROM ${source} WHERE ${where}`, params)
        : [];
      (options.transaction ?? ((fn) => db.transaction(fn)))(() => {
        const scope = !replay
          ? []
          : [
              ...(hasUniqueIndex(table) ? [JSON.stringify([table.name])] : []),
              ...(clear
                ? bootstrapScope(db, table, options.effective, options.owners())
                : []),
              ...rows.map((row) =>
                JSON.stringify([table.name, String(row[table.primaryKey])]),
              ),
            ];
        restoreFailedBases(db, schema, scope);
        if (clear)
          deleteScopedRows(db, table, options.effective, options.owners());
        // §5.3: a chunk none of whose keys the table holds copies with plain
        // inserts and fills built-in projections by set statements. On a
        // table empty at the image's start, a later chunk at least as large as
        // the table builds its non-unique indexes after the copy.
        const [, span, spanParams] = range(from, size);
        const held = db.query(
          `SELECT EXISTS(SELECT 1 FROM ${target})AS a,EXISTS(SELECT 1 FROM ${source} AS image WHERE ${span} AND EXISTS(SELECT 1 FROM ${target} WHERE ${primaryKey}=image.${primaryKey}))AS k`,
          spanParams,
        )[0]!;
        if (applied === resumed) empty = !held.a;
        const plain = !replay && !held.k;
        const rebuilt =
          plain && empty && applied && size >= applied
            ? table.indexes.filter((index) => !index.unique)
            : [];
        for (const index of rebuilt)
          db.exec(`DROP INDEX ${quoteIdent(index.name)}`);
        const kept = new Set<string>();
        const skipped = new Set<string>();
        const landing = rows.filter((row) =>
          lands(
            db,
            table,
            String(row[table.primaryKey]),
            Number(row._syncular_version),
            kept,
            skipped,
          ),
        );
        const copy = () => {
          for (;;) {
            db.exec(
              `INSERT INTO ${target}(${insertNames.join(', ')})SELECT ${names.join(', ')}, "_syncular_version" FROM ${source} AS image WHERE ${where}${plain ? '' : ` AND NOT EXISTS(SELECT 1 FROM ${target} AS held WHERE held.${primaryKey}=image.${primaryKey} AND held.${version}>=image._syncular_version) ON CONFLICT(${primaryKey})DO UPDATE SET ${updates}`}`,
              params,
            );
            const copied = Number(
              db.query(
                `SELECT count(*)AS n FROM ${source} WHERE ${where}`,
                params,
              )[0]?.n,
            );
            applied += copied;
            chunk += copied;
            options.onProgress?.(applied);
            if (
              replay ||
              chunk >= size ||
              boundary === undefined ||
              applied === count
            )
              break;
            [boundary, where, params] = range(
              boundary,
              Math.min(1024, size - chunk),
            );
          }
        };
        if (plain && schema.projections)
          schema.projections.copy(
            db,
            table.name,
            `SELECT ${primaryKey} FROM ${source} WHERE ${span}`,
            spanParams,
            copy,
          );
        else copy();
        for (const index of rebuilt) db.exec(createIndexSql(table, index));
        retainedBaseWrite(
          db,
          table,
          new Map(
            landing.map((row) => [
              String(row[table.primaryKey]),
              [
                table.columns.map((column) => row[column.name] as RowValue),
                Number(row._syncular_version),
              ],
            ]),
          ),
        );
        options.onChunk?.(applied);
        const rebased = rebaseScope(scope, kept, skipped);
        written = now();
        return rebased;
      });
      const committed = now() - written;
      await yieldToHost();
      if (boundary === undefined || applied === count) break;
      const write = written - started;
      const perRow =
        model !== undefined &&
        2 * Math.abs(chunk - model.rows) >= Math.min(chunk, model.rows)
          ? (write - model.write) / (chunk - model.rows)
          : model?.perRow;
      model = { rows: chunk, write, perRow };
      const fixed = Math.max(0, write - (perRow ?? 0) * chunk);
      size = clear
        ? (carried ?? 65_536)
        : Math.max(
            1024,
            Math.min(
              2 * chunk,
              65_536,
              perRow !== undefined && perRow > 0
                ? Math.floor(Math.max(250, committed, fixed) / perRow)
                : Infinity,
            ),
          );
      options.chunkRows?.set(table.name, size);
      from = boundary;
      [boundary, where, params] = range(boundary, Math.min(1024, size));
    }
    if (applied !== count)
      imageInvalid('image applied row count does not match descriptor');
    // A file replica's WAL keeps its high-water size until truncated.
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    return applied - resumed;
  });
}

/**
 * Apply a decoded rows segment: each block in its own transaction call
 * (§5.2/§1.4); `clearFirst` implements the §5.6 fresh-bootstrap first-page
 * delete inside the first block's. Each row record carries its
 * `serverVersion` (§5.2), which lands in `_sync_version` exactly like a
 * `COMMIT` change's `rowVersion` (§5.6) — bootstrapped rows seed §6.2
 * `baseVersion` conflict detection immediately. The generator yields each
 * block's row count before its write, so the caller can commit and yield to
 * local reads there (§1.4 rule 4), and yields the async decryption as a step
 * the caller awaits outside any transaction.
 */
export function* applyRowsSegment(
  db: ClientDatabase,
  schema: CompiledClientSchema,
  table: CompiledClientTable,
  segment: RowsSegment,
  options: {
    readonly clearFirst: boolean;
    readonly effective: ScopeMap;
    /** Pair scopes of the units that own rows of the table (§3.3), read
     * inside the clearing transaction. */
    readonly owners: () => readonly ScopeMap[];
    readonly transaction?: ApplyTransaction;
    readonly onProgress?: (rowsProcessed: number) => void;
    readonly isCurrent?: () => boolean;
  },
  encryption?: Keyring,
): Generator<ApplyStep, number, unknown> {
  validateSegmentColumns(schema, table, segment);
  let applied = 0;
  let first = true;
  type Row = SegmentRow & { readonly sealed?: SealedRow | undefined };
  let blocks: readonly (readonly Row[])[] =
    segment.blocks.length > 0 ? segment.blocks : [[]];
  // §5.11: decrypt the segment's rows before any write (WebCrypto is async;
  // the SQLite transaction is not). The rows decrypt concurrently; the first
  // failing row in segment order decides the error, before any block writes.
  if (table.hasEncryptedColumns)
    blocks = (yield async () => {
      return (
        await Promise.all(
          blocks.map((block) =>
            Promise.allSettled(
              block.map(async (row) => ({
                ...(await decryptOrSealRowValues(
                  encryption,
                  table,
                  row.values,
                )),
                serverVersion: row.serverVersion,
              })),
            ),
          ),
        )
      ).map((block) =>
        block.map((result) => {
          if (result.status === 'rejected') throw result.reason;
          return result.value;
        }),
      );
    }) as readonly (readonly Row[])[];
  for (const rows of blocks) {
    const clearThisBlock = first && options.clearFirst;
    first = false;
    if (!clearThisBlock && rows.length === 0) continue;
    yield rows.length;
    if (options.isCurrent?.() === false) break;
    (options.transaction ?? ((fn) => db.transaction(fn)))(() => {
      const scope: OverlayScope = [
        ...(hasUniqueIndex(table) ? [JSON.stringify([table.name])] : []),
        // The clear's rows matter only to a replay (§7.8), as in an image chunk.
        ...(clearThisBlock && holdsIntent(db, table)
          ? bootstrapScope(db, table, options.effective, options.owners())
          : []),
        ...rows.map((row) =>
          JSON.stringify([
            table.name,
            String(row.values[table.primaryKeyIndex]),
          ]),
        ),
      ];
      restoreFailedBases(db, schema, scope);
      if (clearThisBlock) {
        deleteScopedRows(db, table, options.effective, options.owners());
      }
      const kept = new Set<string>();
      const skipped = new Set<string>();
      const written = new Map<
        string,
        readonly [readonly RowValue[], number, (SealedRow | undefined)?]
      >();
      for (const row of rows) {
        const rowId = String(row.values[table.primaryKeyIndex]);
        if (lands(db, table, rowId, row.serverVersion, kept, skipped)) {
          upsertLocalRow(db, table, row.values, row.serverVersion, row.sealed);
          written.set(rowId, [row.values, row.serverVersion, row.sealed]);
        }
        applied += 1;
        if (applied % 1024 === 0) options.onProgress?.(applied);
      }
      retainedBaseWrite(db, table, written);
      return rebaseScope(scope, kept, skipped);
    });
    options.onProgress?.(applied);
  }
  options.onProgress?.(applied);
  return applied;
}

/** Let worker messages run only after the current SQLite transaction commits. */
export function yieldToHost(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      channel.port2.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}
