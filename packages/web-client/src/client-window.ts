import { unitId, type UnitScopes } from '@syncular/core';
import type { WindowState } from './client-types';
import type { ClientDatabase } from './database';
import { ClientSyncError } from './errors';
import type { CompiledClientSchema } from './schema';
import {
  bootstrapping,
  covers,
  getUnit,
  saveUnit,
  type UnitRecord,
} from './state';
import {
  deletePendingEviction,
  loadWindowUnits,
  windowBaseKey,
  type WindowBase,
} from './window';

/** Register or re-arm one unit, recording an explicit hold when requested. */
export function holdUnit(
  db: ClientDatabase,
  schema: CompiledClientSchema,
  scopes: UnitScopes,
  explicit: boolean,
): { unit: UnitRecord; changed: boolean } {
  const entries = Object.entries(scopes ?? {});
  if (
    entries.length === 0 ||
    entries.some(([, value]) => typeof value !== 'string' || value === '*') ||
    ![...schema.tables.values()].some((table) => covers(table, scopes))
  )
    throw new ClientSyncError(
      'sync.invalid_subscription',
      'a unit needs values and a covered table',
    );
  const id = unitId(scopes);
  const existing = getUnit(db, id);
  if (existing !== undefined && existing.status !== 'revoked') {
    if (explicit && !existing.explicit) saveUnit(db, { ...existing, explicit });
    return { unit: existing, changed: false };
  }
  deletePendingEviction(db, id);
  const unit: UnitRecord = {
    id,
    scopes: Object.fromEntries(entries),
    explicit: explicit || existing?.explicit === true,
    status: 'active',
    cursor: -1,
    seeded: [],
  };
  saveUnit(db, unit);
  return { unit, changed: true };
}

/** A revoked unit re-arms once per open client while its value stays wanted. */
export function planWindow(
  db: ClientDatabase,
  baseKey: string,
  wanted: ReadonlySet<string>,
  armed: ReadonlySet<string>,
) {
  const live = loadWindowUnits(db, baseKey);
  const added = [...wanted].filter((value) => {
    const entry = live.find((held) => held.value === value);
    return (
      entry === undefined ||
      (!armed.has(entry.unitId) &&
        getUnit(db, entry.unitId)?.status === 'revoked')
    );
  });
  return { added, leaving: live.filter((entry) => !wanted.has(entry.value)) };
}

export function readWindowState(
  db: ClientDatabase,
  base: WindowBase,
): WindowState {
  const live = loadWindowUnits(db, windowBaseKey(base));
  const pending: string[] = [];
  const revoked: string[] = [];
  for (const { value, unitId: id } of live) {
    const unit = getUnit(db, id);
    if (unit?.status === 'revoked') revoked.push(value);
    if (unit === undefined || unit.status !== 'active' || bootstrapping(unit))
      pending.push(value);
  }
  return { units: live.map((entry) => entry.value), pending, revoked };
}
