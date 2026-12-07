import type { LeaseState } from './client-types';
import type { ClientDatabase } from './database';
import { ClientSyncError, invalidRequest } from './errors';
import {
  clearPreviousVersionMeta,
  clearPreviousVersionRefusal,
  dropPreviousVersionContainer,
  PREVIOUS_VERSION_CONTAINER_NAME,
  type PreviousVersionContext,
  type PreviousVersionReason,
  type PreviousVersionReadSpec,
  type PreviousVersionRecord,
  type PreviousVersionSnapshot,
  withPreviousVersionContainer,
} from './previous-version';
import { type CompiledClientSchema } from './schema';
import { bootstrapping, loadUnits } from './state';

export function createPreviousVersionLifecycle(
  db: ClientDatabase,
  schema: CompiledClientSchema,
  now: () => number,
  configuredContext: PreviousVersionContext | undefined,
  onDiscard: () => void,
) {
  // RFC 0005: the container needs a sibling database file. A host without
  // that capability reports the context as unavailable.
  if (
    configuredContext !== undefined &&
    typeof configuredContext.capturePreviousVersion !== 'function'
  )
    throw new ClientSyncError(
      'client.previous_version_unconfigured',
      'previousVersionContext needs definePreviousVersionContext() from @syncular/client/previous-version',
    );
  const context = db.openSibling === undefined ? undefined : configuredContext;

  /**
   * RFC 0005 D5 steps 2-5: capture the previous-version context into its own
   * database file, in its own transaction, before the wipe. A refused capture
   * stores nothing and records its reason for the read surface.
   */
  function capture(previousVersion: number): void {
    if (context === undefined) return;
    const descriptor = context.loadLocalSchemaDescriptor(db);
    if (descriptor === undefined || descriptor.version !== previousVersion) {
      context.writePreviousVersionRefusal(db, 'no-previous-descriptor', {
        tables: 0,
        rows: 0,
        bytes: 0,
      });
      return;
    }
    const handle = db.openSibling?.(PREVIOUS_VERSION_CONTAINER_NAME);
    if (handle === undefined) return;
    let captured = false;
    try {
      const outcome = context.capturePreviousVersion(
        db,
        handle.database,
        descriptor,
        schema,
        context.capture,
        now(),
      );
      if (outcome.ok) {
        captured = true;
        clearPreviousVersionRefusal(db);
      } else {
        context.writePreviousVersionRefusal(
          db,
          outcome.reason,
          outcome.measurement,
        );
      }
    } finally {
      handle.close();
      // A refused capture must leave no container file at all.
      if (!captured) handle.removeFile();
    }
  }

  /** D5 step 1: unconditional orphan sweep on the container file. */
  function sweep(): void {
    if (dropFile()) {
      clearPreviousVersionRefusal(db);
    }
  }

  /**
   * Drop the container file when present and report whether it was. Shared by
   * the orphan sweep and the discard path; the file is gone either way.
   */
  function dropFile(): boolean {
    return (
      withPreviousVersionContainer(
        db,
        (container) => {
          dropPreviousVersionContainer(container);
          return true;
        },
        true,
      ) === true
    );
  }

  function snapshot(
    spec: PreviousVersionReadSpec,
    lease: LeaseState | undefined,
  ): PreviousVersionSnapshot {
    const currentVersion = schema.version;
    if (context === undefined) {
      return unavailable('not-configured');
    }
    const record = readRecord();
    // Coverage completion is a live predicate: the container is normally
    // dropped by the sync path first, so a read can be the first observer.
    const nowMs = now();
    const ended = leaseInactive(lease, nowMs)
      ? 'lease-inactive'
      : (coverageEnded() ??
        (record &&
          (record.currentVersion !== currentVersion
            ? 'no-previous-descriptor'
            : expired(record, nowMs)
              ? 'expired'
              : undefined)));
    if (ended !== undefined) {
      discard();
      return unavailable(ended);
    }
    if (record === undefined)
      return unavailable(
        context.storedPreviousVersionRefusal(db)?.reason ??
          'no-previous-descriptor',
      );
    const table = record.tables.find((entry) => entry.name === spec.table);
    if (table === undefined) {
      throw invalidRequest(
        `unknown previous table ${JSON.stringify(spec.table)}`,
      );
    }
    const read = withPreviousVersionContainer(db, (container) =>
      context.readPreviousVersionRows(
        container,
        table,
        spec.rowIds?.map(String) ?? [],
        spec.limit,
      ),
    );
    if (read === undefined) {
      return unavailable('no-previous-descriptor');
    }
    return {
      state: 'previousVersion',
      available: true,
      previousVersion: record.previousVersion,
      currentVersion,
      rows: read.rows,
      truncated: read.truncated,
    };
  }

  function unavailable(reason: PreviousVersionReason): PreviousVersionSnapshot {
    return {
      state: 'previousVersion',
      available: false,
      currentVersion: schema.version,
      reason,
      rows: [],
      truncated: false,
    };
  }

  function exists(): boolean {
    return db.siblingExists?.(PREVIOUS_VERSION_CONTAINER_NAME) === true;
  }

  /** Read the container's own metadata; opens the file for that window only. */
  function readRecord(): PreviousVersionRecord | undefined {
    return context
      ? withPreviousVersionContainer(db, context.readPreviousVersionContainer)
      : undefined;
  }

  function leaseInactive(
    lease: LeaseState | undefined,
    nowMs: number,
  ): boolean {
    return (
      lease?.errorCode !== undefined ||
      (lease?.expiresAtMs ?? Infinity) <= nowMs
    );
  }

  /**
   * RFC 0005 D7: the §7.4.5 replacement-coverage predicate: no active unit
   * is bootstrapping. Window units are units, so their pendency is included.
   * An empty active set is not completion.
   */
  function coverageEnded(): PreviousVersionReason | undefined {
    const units = loadUnits(db);
    if (units.some((unit) => unit.status === 'revoked')) return 'scope-revoked';
    const active = units.filter((unit) => unit.status === 'active');
    if (active.length > 0 && !active.some(bootstrapping))
      return 'coverage-complete';
  }

  /**
   * Remove the container file and both metadata records. Returns whether
   * anything was present. No status notification — callers that change client
   * state wrap it with {@link discard}.
   */
  function drop(): boolean {
    const dropped = dropFile();
    return db.transaction(() => clearPreviousVersionMeta(db)) || dropped;
  }

  function discard(): boolean {
    const present = drop();
    if (present) onDiscard();
    return present;
  }

  /** RFC 0005 D7: lifetime triggers evaluated after a sync round. */
  function checkLifetime(lease: LeaseState | undefined): void {
    if (context === undefined) return;
    const nowMs = now();
    if (leaseInactive(lease, nowMs)) {
      discard();
      return;
    }
    const record = readRecord();
    if (
      record !== undefined &&
      (coverageEnded() !== undefined || expired(record, nowMs))
    )
      discard();
  }

  /** RFC 0005 D7: the container outlived `previousVersionContext.maxAgeMs`. */
  function expired(record: PreviousVersionRecord, nowMs = now()): boolean {
    return nowMs - record.createdAtMs > (context?.maxAgeMs ?? 0);
  }

  /**
   * RFC 0005 D9 boot hygiene: an orphan/stale container is discarded before any
   * read. The TTL runs only for an aware binary; it makes no claim about an
   * unaware same-schema rollback, which executes none of this code.
   */
  function reconcileAtBoot(): void {
    if (!exists()) return;
    const record = readRecord();
    if (
      record === undefined ||
      record.currentVersion !== schema.version ||
      expired(record)
    )
      drop();
  }

  /** §5.11: the previous-version container is a copy of earlier rows; its
   * removal is best-effort elsewhere, so a container that survived the purge
   * fails it before the erasure is recorded. */
  function requireGone(): void {
    dropFile();
    if (exists())
      throw new ClientSyncError(
        'client.storage_failure',
        'the previous-version container survived the purge',
        true,
      );
  }
  return {
    context,
    capture,
    sweep,
    snapshot,
    exists,
    readRecord,
    drop,
    discard,
    checkLifetime,
    reconcileAtBoot,
    requireGone,
  };
}
