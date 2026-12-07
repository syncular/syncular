import { decodeRow, encodeRow, type RowValue } from '@syncular/core';
import {
  compileSchema,
  type CompiledSchema,
  type CompiledTable,
  type ServerSchema,
} from './schema';

const validatedWindows = new WeakMap<
  readonly CompiledSchema[],
  CompiledSchema
>();

/** A host-reviewed newest-first window. Storage and validation always use current. */
export function schemaWindowOf(
  current: ServerSchema,
  configured?: readonly CompiledSchema[],
): readonly CompiledSchema[] {
  const head = compileSchema(current);
  if (configured === undefined) return [head];
  if (validatedWindows.get(configured) === head) return configured;
  if (configured.length === 0 || configured[0] !== head)
    throw new Error('sync.schema_window.invalid_head');
  let previous = head.version + 1;
  for (const schema of configured) {
    if (schema.version >= previous)
      throw new Error('sync.schema_window.invalid_order');
    previous = schema.version;
    for (const table of schema.tables.values()) {
      const next = head.tables.get(table.name);
      if (
        next === undefined ||
        table.columns.length > next.columns.length ||
        // §6.7: a version may mark an existing column server-owned; the flag
        // never reaches the wire.
        table.columns.some(
          (column, i) =>
            JSON.stringify({ ...column, serverOwned: undefined }) !==
            JSON.stringify({ ...next.columns[i], serverOwned: undefined }),
        ) ||
        next.columns
          .slice(table.columns.length)
          .some((column) => !column.nullable) ||
        table.primaryKeyIndex !== next.primaryKeyIndex ||
        // §6.7: a pattern over an appended server-owned column is new to the
        // current version; an older client neither holds nor writes it.
        JSON.stringify(table.scopePatterns) !==
          JSON.stringify(
            next.scopePatterns.filter(
              (pattern) =>
                pattern.columnIndex < table.columns.length ||
                !next.serverOwnedColumnIndices.includes(pattern.columnIndex),
            ),
          ) ||
        JSON.stringify(table.references) !== JSON.stringify(next.references)
      ) {
        throw new Error('sync.schema_window.incompatible_schema');
      }
    }
  }
  validatedWindows.set(configured, head);
  return configured;
}

/** Canonical stored bytes never leave the server under another version's codec. */
export function projectRowValues(
  current: CompiledTable,
  target: CompiledTable,
  payload: Uint8Array,
): RowValue[] {
  const values = decodeRow(current.columns, payload);
  if (target.columns.length < values.length)
    values.length = target.columns.length;
  return values;
}

export function projectRowPayload(
  current: CompiledTable,
  target: CompiledTable,
  payload: Uint8Array,
): Uint8Array {
  return current === target
    ? payload
    : encodeRow(target.columns, projectRowValues(current, target, payload));
}
