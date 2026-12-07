/**
 * @syncular/client is the TypeScript client protocol core.
 * SPEC.md is normative.
 *
 * Browser-safe root: database backends live behind subpath exports
 * (`./sqlite` for Node or Bun, `./wasm` for sqlite-wasm + OPFS); the
 * worker-side bootstrap lives behind `./worker`. The main-thread handle
 * (`worker-host`) and the RPC protocol types are root exports — they
 * import no SQLite.
 */
export type {
  AuthorityQuery,
  AuthorityReadPolicy,
  AuthorityReadRequest,
  AuthorityReadResult,
} from './authority';
export * from './apply';
export * from './availability';
export * from './blob';
export * from './browser-storage-persistence';
export * from './client';
export * from './content-type';
export * from './database';
export * from './devtools';
export * from './diagnostics';
export type { EncryptionKeyringConfig } from './encryption';
export * from './errors';
export * from './http';
export * from './invalidation';
/** @deprecated Use ChangeAccumulator. */
export { ChangeAccumulator as Invalidation } from './invalidation';
export * from './leader-lock';
export * from './local-purge';
export * from './local-rebootstrap';
export * from './multi-tab';
export * from './naming';
export * from './outbox';
export * from './outcomes';
// RFC 0005: explicit public surface. Everything else in the module is
// implementation detail used by `client.ts` (capture, container file, durable
// refusal/audit codecs), not package API. The feature is opt-in and its
// consumer-facing contract is exactly the read spec and the two result types.
export {
  decodePreviousVersionAuditResult,
  decodePreviousVersionDiscardResult,
  decodePreviousVersionSnapshot,
  type PreviousVersionAudit,
  type PreviousVersionReadSpec,
  type PreviousVersionReason,
  type PreviousVersionSnapshot,
} from './previous-version';
export { prepareReadOnly, RawSqlError } from './query-guard';
export * from './reactive-store';
export * from './remote';
export * from './realtime-supervisor';
export * from './schema';
export * from './sql-tag';
export * from './state';
export * from './sync-scheduler';
export * from './transport';
export * from './window';
export * from './worker-host';
export * from './worker-protocol';

// §4.1: the unit id of a scope map, for `unit(id)` and `unsubscribe(id)`
// before (or without) a `subscribe`.
export { unitId, type UnitScopes } from '@syncular/core';

export {
  ProgressEmitter,
  type SyncProgress,
  type SyncProgressListener,
} from './progress';

export type {
  ClientLocalProjectionSpec,
  ProjectionInput,
  ProjectionPending,
  ProjectionPendingEvent,
  ProjectionWriteResult,
} from './projection';
