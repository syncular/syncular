import { OUTBOX_TABLE } from './outbox';
import { definedObject } from '@syncular/core';
import type { ClientDatabase } from './database';
import { persistedCommitOutcome } from './outcomes';
import { type CompiledClientTable, stripSyncColumns } from './schema';
import {
  bootstrapping,
  coverageCandidates,
  getLocalRevision,
  getUnit,
  loadUnits,
  replicaCursor,
  unitStateCorrupt,
} from './state';
import { windowBaseKey } from './window';

import type {
  SnapshotReadRequest,
  SnapshotRead,
  WindowUnitRef,
  UnitCatchup,
  CommitDelivery,
} from './client-types';
export function readSnapshot(
  db: ClientDatabase,
  request: SnapshotReadRequest,
  tableByName: (name: string) => CompiledClientTable,
): SnapshotRead {
  const catchupOf = (id: string): UnitCatchup => {
    const unit = getUnit(db, id);
    if (unit === undefined) return { state: 'unknown', id };
    const cursor = unit.cursor ?? replicaCursor(db);
    if (!Number.isSafeInteger(cursor)) throw unitStateCorrupt();
    const active = unit.status === 'active';
    const pending = bootstrapping(unit);
    return definedObject({
      state: 'known',
      id,
      status: unit.status,
      live: unit.cursor === undefined,
      cursor,
      hasResumeToken: unit.bootstrapState !== undefined,
      bootstrapComplete: active && !pending,
      knownPendingPages: active && pending,
      reasonCode: unit.reasonCode,
    });
  };
  const deliveryOf = (id: string): CommitDelivery => {
    if (outboxCommitExists(db, id))
      return { status: 'pending', clientCommitId: id };
    const outcome = persistedCommitOutcome(db, id);
    return outcome === undefined
      ? { status: 'unknown', clientCommitId: id }
      : { status: 'known', clientCommitId: id, outcome };
  };
  return db.transaction(() => {
    const revision = getLocalRevision(db);
    const queries = request.statements.map((statement) =>
      stripSyncColumns(db.queryReadOnly(statement.sql, statement.params)),
    );
    const pending: WindowUnitRef[] = [];
    const missing: WindowUnitRef[] = [];
    const revoked: WindowUnitRef[] = [];
    const add = (list: WindowUnitRef[], ref: WindowUnitRef) =>
      list.some(
        (held) => held.baseKey === ref.baseKey && held.unit === ref.unit,
      ) || list.push(ref);
    for (const { table, base, units: values } of request.coverage ?? []) {
      const scoped = tableByName(table);
      // Read per entry: a request without coverage reads no units.
      const units = loadUnits(db);
      for (const unit of values) {
        const found = coverageCandidates(units, scoped, base, unit);
        if (found === true) continue;
        const ref = { baseKey: windowBaseKey(base), unit };
        add(found.length ? pending : missing, ref);
        if (found.some((held) => held.status === 'revoked')) add(revoked, ref);
      }
    }
    return {
      revision,
      queries,
      coverage: {
        complete: pending.length === 0 && missing.length === 0,
        pending,
        missing,
        revoked,
      },
      units: (request.units ?? []).map(catchupOf),
      deliveries: (request.commitIds ?? []).map(deliveryOf),
    };
  });
}

export function outboxCommitExists(
  db: ClientDatabase,
  clientCommitId: string,
): boolean {
  return (
    db.query(`SELECT 1 FROM ${OUTBOX_TABLE} WHERE client_commit_id=? LIMIT 1`, [
      clientCommitId,
    ]).length > 0
  );
}
