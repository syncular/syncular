import {
  blockedLeadershipAvailability,
  classifySyncAvailability,
  type SyncAvailability,
} from './availability';
import type {
  CommitOutcome,
  ClientSnapshotReader,
  QueryReadSpec,
  QuerySnapshot,
  WindowCoverage,
  WindowState,
} from './client';
import type { SqlValue } from './database';
import { ClientSyncError, SyncRoundFailedError } from './errors';
import type {
  ClientChangeBatch,
  ClientChangeListener,
  SyncStatusSnapshot,
} from './invalidation';
import type { LeadershipState } from './multi-tab';
import type { SyncProgressListener } from './progress';
import { subsetScopes } from './state';
import type { WindowBase } from './window';
import { windowBaseKey, windowKeyScopes, windowUnitScopes } from './window';

export interface QueryDependency {
  readonly table: string;
  readonly scopeKeys?: readonly string[];
}

export interface ReactiveQuerySpec<Row> {
  readonly id: string;
  readonly sql: string;
  readonly params?: readonly SqlValue[];
  readonly dependencies: readonly QueryDependency[];
  readonly coverage?: readonly WindowCoverage[];
  readonly mapRow?: (row: Readonly<Record<string, SqlValue>>) => Row;
  readonly rowKey?: (row: Row) => readonly SqlValue[];
  readonly claimCoverage?: boolean;
  /** Notify observers of the revision of an empty first answer. Off by
   * default; `getSnapshot` returns that revision either way. */
  readonly publishFirstAnswer?: boolean;
}

export type LiveQueryPhase =
  'loading' | 'partial' | 'ready' | 'blocked' | 'error';

export interface LiveQueryResult<Row> {
  readonly rows: readonly Row[];
  readonly phase: LiveQueryPhase;
  readonly revision: bigint | undefined;
  readonly error: Error | undefined;
  readonly isRefreshing: boolean;
  readonly availability: SyncAvailability;
}

export interface ReactiveQueryClient extends Pick<
  ClientSnapshotReader,
  'statusSnapshot' | 'commitOutcomes'
> {
  readonly currentSchemaVersion?: number;
  onChange(listener: ClientChangeListener): () => void;
  querySnapshot<Row = Record<string, SqlValue>>(
    spec: QueryReadSpec,
  ): QuerySnapshot<Row> | Promise<QuerySnapshot<Row>>;
  leadershipSnapshot?(): LeadershipState | undefined;
  onLeadershipChange?(listener: (state: LeadershipState) => void): () => void;
  onScopesChanged?(listener: () => void): () => void;
  onProgress(listener: SyncProgressListener): () => void;
  conflicts(): readonly unknown[] | Promise<readonly unknown[]>;
  rejections(): readonly unknown[] | Promise<readonly unknown[]>;
  setWindow(base: WindowBase, units: readonly string[]): void | Promise<void>;
  windowState(base: WindowBase): WindowState | Promise<WindowState>;
}

export interface ExternalStoreEntry<T> {
  subscribe(listener: () => void): () => void;
  getSnapshot(): T;
  refresh(): void;
}

export interface WindowRetention {
  /** Resolves once this retained claim has reached the core window. */
  readonly ready: Promise<void>;
  /**
   * Release only this retention owner's units from the composable union.
   * Settles with the core window edit that applies the release, after its
   * eviction (§4.8); rejects with that edit's error.
   */
  readonly release: () => Promise<void>;
}

export interface StatusStoreSnapshot {
  readonly status: SyncStatusSnapshot | undefined;
  readonly leadership: LeadershipState | undefined;
  readonly error: Error | undefined;
  readonly isLoading: boolean;
}

export interface ConflictStoreSnapshot<
  Conflict = unknown,
  Rejection = unknown,
> {
  readonly conflicts: readonly Conflict[];
  readonly rejections: readonly Rejection[];
  readonly error: Error | undefined;
  readonly isLoading: boolean;
}

export interface OutcomeStoreSnapshot {
  readonly outcomes: readonly CommitOutcome[];
  readonly error: Error | undefined;
  readonly isLoading: boolean;
}

function errorOf(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function unsupportedCanonicalValue(value: unknown): never {
  const description = Object.prototype.toString.call(value);
  throw new TypeError(
    `unsupported reactive cache-key value ${description}; use null, string, finite number, bigint, boolean, bytes, arrays, or plain objects`,
  );
}

function encodeCanonical(value: unknown, stack: Set<object>): string {
  if (value === null) return 'n';
  if (typeof value === 'string') return `s${value.length}:${value}`;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return unsupportedCanonicalValue(value);
    if (Object.is(value, -0)) return 'd-0';
    return `d${value}`;
  }
  if (typeof value === 'bigint') return `i${value}`;
  if (typeof value === 'boolean') return value ? 'b1' : 'b0';
  if (value instanceof Uint8Array) {
    let hex = '';
    for (const byte of value) hex += byte.toString(16).padStart(2, '0');
    return `x${hex}`;
  }
  if (Array.isArray(value)) {
    if (stack.has(value)) return unsupportedCanonicalValue(value);
    stack.add(value);
    const encoded = `a${value.length}[${value
      .map((member) => encodeCanonical(member, stack))
      .join('')}]`;
    stack.delete(value);
    return encoded;
  }
  if (typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return unsupportedCanonicalValue(value);
    }
    if (stack.has(value)) return unsupportedCanonicalValue(value);
    stack.add(value);
    const entries = Object.entries(value as Record<string, unknown>).sort(
      ([left], [right]) => (left < right ? -1 : left > right ? 1 : 0),
    );
    const encoded = `o${entries.length}{${entries
      .map(
        ([key, member]) =>
          `${encodeCanonical(key, stack)}${encodeCanonical(member, stack)}`,
      )
      .join('')}}`;
    stack.delete(value);
    return encoded;
  }
  return unsupportedCanonicalValue(value);
}

/** Lossless deterministic identity for query params, bytes, and row keys. */
export function canonicalValue(value: unknown): string {
  return encodeCanonical(value, new Set());
}

const reactiveFunctionIds = new WeakMap<
  (...args: never[]) => unknown,
  number
>();
let nextReactiveFunctionId = 1;

function reactiveFunctionId(
  fn: ((...args: never[]) => unknown) | undefined,
): number | undefined {
  if (fn === undefined) return undefined;
  let id = reactiveFunctionIds.get(fn);
  if (id === undefined) {
    id = nextReactiveFunctionId;
    nextReactiveFunctionId += 1;
    reactiveFunctionIds.set(fn, id);
  }
  return id;
}

function scheduleMicrotask(task: () => void): void {
  if (typeof queueMicrotask === 'function') queueMicrotask(task);
  else void Promise.resolve().then(task);
}

function batchMatches<Row>(
  batch: ClientChangeBatch,
  spec: ReactiveQuerySpec<Row>,
): boolean {
  for (const change of batch.tables) {
    // A composed spec carries one dependency per query branch. Every
    // dependency on the changed table is consulted: a scoped dependency
    // that does not cover the change must not mask a sibling dependency
    // on the same table that does.
    for (const dependency of spec.dependencies) {
      if (dependency.table !== change.table) continue;
      if (
        dependency.scopeKeys === undefined ||
        change.scopeKeys === undefined
      ) {
        return true;
      }
      for (const key of dependency.scopeKeys) {
        if (change.scopeKeys.has(key)) return true;
      }
    }
  }
  // §4.8: a unit change reaches every entry it can prove (§7.5 subset
  // predicate); for the entry's own base that is the exact value match.
  for (const change of batch.windows)
    for (const unit of change.units) {
      const scopes = windowKeyScopes(change.baseKey, unit);
      for (const coverage of spec.coverage ?? [])
        if (
          coverage.units.some((value) =>
            subsetScopes(scopes, windowUnitScopes(coverage.base, value)),
          )
        )
          return true;
    }
  return false;
}

function valuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left instanceof Uint8Array || right instanceof Uint8Array) {
    if (!(left instanceof Uint8Array) || !(right instanceof Uint8Array)) {
      return false;
    }
    if (left.byteLength !== right.byteLength) return false;
    for (let index = 0; index < left.byteLength; index += 1) {
      if (left[index] !== right[index]) return false;
    }
    return true;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    return (
      left.length === right.length &&
      left.every((member, index) => valuesEqual(member, right[index]))
    );
  }
  if (
    left === null ||
    right === null ||
    typeof left !== 'object' ||
    typeof right !== 'object'
  ) {
    return false;
  }
  if (left instanceof Date || right instanceof Date) {
    return (
      left instanceof Date &&
      right instanceof Date &&
      Object.is(left.getTime(), right.getTime())
    );
  }
  // Errors and class instances keep state outside their enumerable keys.
  for (const value of [left, right]) {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = Object.keys(leftRecord);
  if (keys.length !== Object.keys(rightRecord).length) return false;
  return keys.every(
    (key) =>
      Object.hasOwn(rightRecord, key) &&
      valuesEqual(leftRecord[key], rightRecord[key]),
  );
}

function reconcileRows<Row>(
  previous: readonly Row[],
  fresh: readonly Row[],
  rowKey: ((row: Row) => readonly SqlValue[]) | undefined,
): readonly Row[] {
  if (previous.length === 0) return fresh.length === 0 ? previous : fresh;
  if (rowKey === undefined) {
    let changed = previous.length !== fresh.length;
    const next = fresh.map((row, index) => {
      const prior = previous[index];
      if (prior !== undefined && valuesEqual(prior, row)) return prior;
      changed = true;
      return row;
    });
    return changed ? next : previous;
  }
  const priorByKey = new Map<string, Row>();
  let duplicate = false;
  for (const row of previous) {
    const key = canonicalValue(rowKey(row));
    if (priorByKey.has(key)) duplicate = true;
    priorByKey.set(key, row);
  }
  const seen = new Set<string>();
  const next = fresh.map((row) => {
    const key = canonicalValue(rowKey(row));
    if (seen.has(key)) duplicate = true;
    seen.add(key);
    const prior = priorByKey.get(key);
    return prior !== undefined && valuesEqual(prior, row) ? prior : row;
  });
  if (duplicate) return reconcileRows(previous, fresh, undefined);
  return next.length === previous.length &&
    next.every((row, i) => row === previous[i])
    ? previous
    : next;
}

interface CachedObservation {
  /** A reading query returns when it has answered at the batch's revision
   * or stopped; a window waits for those reads before it reads (SPEC §7.8). */
  onChange(
    batch: ClientChangeBatch,
    reads?: Promise<unknown>,
  ): Promise<void> | undefined;
  /** Claim again after a rejected claim. */
  reclaim?(): void;
  /** A leader serves this tab again (it leads or follows a bound leader). */
  reread(): void;
  /** The running sync attempt stopped importing (SPEC §7.8). */
  imported?(): void;
  reset(): void;
  dispose(): void;
}

/** Shared ownership for query and window observations, including abandoned renders. */
class ObservationCache {
  readonly #entries = new Map<string, CachedObservation>();
  readonly #active = new Set<CachedObservation>();
  get size(): number {
    return this.#entries.size;
  }
  get activeSize(): number {
    return this.#active.size;
  }
  get(key: string): CachedObservation | undefined {
    return this.#entries.get(key);
  }
  add(key: string, entry: CachedObservation): void {
    this.#entries.set(key, entry);
    this.#cleanup(key, entry);
  }
  activate(key: string, candidate: CachedObservation): CachedObservation {
    const entry = this.#entries.get(key) ?? candidate;
    this.#entries.set(key, entry);
    this.#active.add(entry);
    return entry;
  }
  deactivate(key: string, entry: CachedObservation): void {
    this.#active.delete(entry);
    this.#cleanup(key, entry);
  }
  #cleanup(key: string, entry: CachedObservation): void {
    scheduleMicrotask(() => {
      if (this.#active.has(entry)) return;
      if (this.#entries.get(key) === entry) this.#entries.delete(key);
      entry.reset();
    });
  }
  onChange(
    batch: ClientChangeBatch,
    reads?: Promise<unknown>,
  ): Promise<unknown> {
    return Promise.all(
      [...this.#active].map((entry) => entry.onChange(batch, reads)),
    );
  }
  reclaim(): void {
    for (const entry of this.#active) entry.reclaim?.();
  }
  reread(): void {
    for (const entry of this.#active) entry.reread();
  }
  imported(): void {
    for (const entry of this.#active) entry.imported?.();
  }
  clear(): void {
    for (const entry of this.#entries.values()) entry.dispose();
    this.#entries.clear();
    this.#active.clear();
  }
}

const EMPTY_ROWS: readonly never[] = Object.freeze([]);
const unreadQuerySnapshots = new Map<string, LiveQueryResult<never>>();

/** Schema floors stop network transfer; the retained local replica remains readable.
 * Leadership stops still refuse local access through the unavailable owner. */
function localReadsBlocked(availability: SyncAvailability): boolean {
  return (
    availability.state === 'blocked' &&
    (availability.reason === 'leader-unreachable' ||
      availability.reason === 'leader-incompatible' ||
      availability.reason === 'leadership-taken')
  );
}

/** §5.11: a read or claim the security gate refused waits for activation. */
function refusedByPreflight(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    error.code === 'client.security_preflight_required'
  );
}

/** One frozen snapshot per phase and availability for entries that have no
 * successful read, so switching between unread entries keeps the snapshot and
 * `rows` identity. */
function unreadQuerySnapshot(
  phase: LiveQueryPhase,
  availability: SyncAvailability,
): LiveQueryResult<never> {
  const key = canonicalValue([phase, availability]);
  let snapshot = unreadQuerySnapshots.get(key);
  if (snapshot === undefined) {
    snapshot = Object.freeze({
      rows: EMPTY_ROWS,
      phase,
      revision: undefined,
      error: undefined,
      isRefreshing: false,
      availability,
    });
    unreadQuerySnapshots.set(key, snapshot);
  }
  return snapshot;
}

class QueryEntry<Row> implements ExternalStoreEntry<LiveQueryResult<Row>> {
  readonly #owner = Symbol('query-window-claim');
  readonly #listeners = new Set<() => void>();
  #state: LiveQueryResult<Row> = unreadQuerySnapshot('loading', {
    state: 'ready',
  });
  #delegate: QueryEntry<Row> | undefined;
  #generation = 0;
  #scheduled = false;
  #running = false;
  #requested = false;
  #desiredRevision = 0n;
  /** SPEC §7.8: the newest matching revision an incomplete answer may not lag. */
  #currentRevision = 0n;
  /** SPEC §7.8: the newest matching revision a complete answer may not lag. */
  #liveRevision = 0n;
  #complete = false;
  /** Incomplete units of the last answer no window change has named since. */
  #waiting = new Set<string>();
  /** Units window changes named since the running read started. */
  #named = new Set<string>();
  #deferred = false;
  /** Waiters for an answer at their revision, resolved by it or by the
   * read loop's stop. */
  #stopped: [bigint, () => void][] = [];
  #claimError: Error | undefined;
  #claimPending = false;
  #claimGated = false;
  #gated = false;
  #offStatus: (() => void) | undefined;
  #offRound: (() => void) | undefined;

  constructor(
    readonly store: ReactiveClientStore,
    readonly spec: ReactiveQuerySpec<Row>,
    private readonly key: string,
    private readonly cache: ObservationCache,
  ) {}

  getSnapshot = (): LiveQueryResult<Row> =>
    this.#delegate?.getSnapshot() ?? this.#state;

  subscribe = (listener: () => void): (() => void) => {
    const current = this.cache.activate(this.key, this);
    if (current !== this) {
      this.#delegate = current as QueryEntry<Row>;
      return this.#delegate.subscribe(listener);
    }
    this.#delegate = undefined;
    const notify = () => listener();
    this.#listeners.add(notify);
    if (this.#listeners.size === 1) {
      this.#offStatus = this.store.status.subscribe(() =>
        this.#onAvailabilityChange(),
      );
      this.#offRound = this.store.roundFailure.subscribe(() =>
        this.#onRoundFailureChange(),
      );
      this.#onAvailabilityChange();
      this.#claimCoverage();
      this.#requestRead();
    }
    return () => {
      if (!this.#listeners.delete(notify)) return;
      if (this.#listeners.size === 0) {
        this.cache.deactivate(this.key, this);
        this.#offStatus?.();
        this.#offStatus = undefined;
        this.#offRound?.();
        this.#offRound = undefined;
        // A failed release leaves the group unapplied; the next claim on
        // the base applies it again. Only a retention handle reports it.
        this.store.releaseWindowClaims(this.#owner).catch(() => {});
      }
    };
  };

  /** Claim this query's window coverage; a failure surfaces on the next read. */
  #claimCoverage(): void {
    if (this.spec.claimCoverage === false) return;
    const claims: Promise<void>[] = [];
    // A composed spec carries one coverage entry per query branch, and
    // several branches can target the same base. One claim per distinct
    // base covers the union of their units; a later entry for the same
    // base does not replace the earlier one.
    const unitsByBase = new Map<
      string,
      { base: WindowBase; units: Set<string> }
    >();
    for (const coverage of this.spec.coverage ?? []) {
      const baseKey = windowBaseKey(coverage.base);
      const existing = unitsByBase.get(baseKey);
      if (existing === undefined) {
        unitsByBase.set(baseKey, {
          base: coverage.base,
          units: new Set(coverage.units),
        });
      } else {
        for (const unit of coverage.units) existing.units.add(unit);
      }
    }
    for (const { base, units } of unitsByBase.values()) {
      claims.push(this.store.setWindowClaim(this.#owner, base, [...units]));
    }
    const generation = this.#generation;
    this.#claimPending = claims.length > 0;
    if (claims.length > 0)
      void Promise.all(claims).then(
        () => {
          if (generation !== this.#generation || this.#listeners.size === 0)
            return;
          this.#claimPending = false;
          if (!this.#running && this.#state.phase !== 'ready')
            this.#requestRead();
        },
        (error: unknown) => {
          if (generation !== this.#generation || this.#listeners.size === 0)
            return;
          this.#claimPending = false;
          if (refusedByPreflight(error)) this.#gate(true);
          else {
            this.#claimError = errorOf(error);
            this.#requestRead();
          }
        },
      );
  }

  refresh = (): void => {
    if (this.#delegate !== undefined) this.#delegate.refresh();
    else if (this.#claimError !== undefined) this.reclaim();
    else this.#requestRead(true);
  };

  reset(): void {
    this.#generation += 1;
    this.#scheduled = false;
    this.#running = false;
    this.#requested = false;
    for (const [, resolve] of this.#stopped.splice(0)) resolve();
    this.#desiredRevision = 0n;
    this.#currentRevision = 0n;
    this.#liveRevision = 0n;
    this.#complete = false;
    this.#waiting = new Set();
    this.#named = new Set();
    this.#deferred = false;
    this.#claimError = undefined;
    this.#claimPending = false;
    this.#claimGated = false;
    this.#gated = false;
    this.#state = unreadQuerySnapshot('loading', { state: 'ready' });
  }

  dispose(): void {
    this.#listeners.clear();
    this.#offStatus?.();
    this.#offStatus = undefined;
    this.#offRound?.();
    this.#offRound = undefined;
    this.store.releaseWindowClaims(this.#owner).catch(() => {});
    this.reset();
  }

  /** SPEC §7.8: a rejected claim is claimed again; its stored error would
   * fail every read until the last subscriber leaves. */
  reclaim(): void {
    if (this.#delegate !== undefined || this.#claimError === undefined) return;
    this.#claimError = undefined;
    this.#claimCoverage();
    this.#requestRead();
  }

  /** A read that ran against a departed leader, or failed with it, runs on
   * the leader that serves this tab now. */
  reread(): void {
    if (this.#claimError !== undefined) this.reclaim();
    else this.#requestRead();
  }

  imported(): void {
    if (!this.#deferred) return;
    this.#deferred = false;
    this.#requestRead();
  }

  onChange(batch: ClientChangeBatch): Promise<void> | undefined {
    const local =
      batch.status !== undefined ||
      batch.conflictsChanged ||
      batch.rejectionsChanged ||
      batch.outcomesChanged;
    if (!batchMatches(batch, this.spec)) {
      // A unit change or a local outcome change ends the wait of a read
      // deferred behind the import.
      if (batch.windows.length > 0 || local) this.imported();
      return this.#answered(batch.revision);
    }
    if (batch.revision > this.#desiredRevision) {
      this.#desiredRevision = batch.revision;
    }
    // SPEC §7.8: while an attempt imports, every answer waits for the
    // import's own row writes. An incomplete answer also waits for server
    // COMMITs, unless the batch is a local write (it carries status or
    // changes conflicts, rejections or outcomes) or names the last of its
    // incomplete units.
    for (const change of batch.windows)
      for (const unit of change.units) {
        this.#waiting.delete(`${change.baseKey}\0${unit}`);
        this.#named.add(`${change.baseKey}\0${unit}`);
      }
    const importing = this.store.importing && !local;
    const imported =
      importing &&
      batch.windows.length === 0 &&
      batch.appliedCommits === undefined;
    const incompleteLag =
      importing && (batch.windows.length === 0 || this.#waiting.size > 0);
    const lag = this.#complete ? imported : incompleteLag;
    if (!incompleteLag && batch.revision > this.#currentRevision)
      this.#currentRevision = batch.revision;
    if (!imported && batch.revision > this.#liveRevision)
      this.#liveRevision = batch.revision;
    if (this.#listeners.size === 0) return undefined;
    // A committed row change of a dependency claims again; a window-only
    // batch, which a failed window edit can itself produce, does not.
    const rowChange = batch.tables.some((change) =>
      this.spec.dependencies.some(
        (dependency) => dependency.table === change.table,
      ),
    );
    if (rowChange && this.#claimError !== undefined) this.reclaim();
    else if (lag) this.#deferred ||= !this.#running;
    // A running read reads again only when its snapshot predates the batch.
    else if (!this.#running) this.#requestRead();
    return this.#answered(batch.revision);
  }

  #answered(revision: bigint): Promise<void> | undefined {
    return this.#scheduled || this.#running
      ? new Promise((resolve) => this.#stopped.push([revision, resolve]))
      : undefined;
  }

  #publish(next: LiveQueryResult<Row>): void {
    // A revision change alone publishes nothing. The first answer's revision
    // notifies only a query that opts in; getSnapshot returns it either way.
    const firstAnswer =
      (next.revision === undefined) !== (this.#state.revision === undefined);
    if (
      next.rows === this.#state.rows &&
      next.phase === this.#state.phase &&
      next.error === this.#state.error &&
      next.isRefreshing === this.#state.isRefreshing &&
      canonicalValue(next.availability) ===
        canonicalValue(this.#state.availability)
    ) {
      if (!firstAnswer) return;
      if (this.spec.publishFirstAnswer !== true) {
        this.#state = next;
        return;
      }
    }
    this.#state =
      next.revision === undefined &&
      next.rows.length === 0 &&
      next.error === undefined &&
      !next.isRefreshing
        ? unreadQuerySnapshot(next.phase, next.availability)
        : next;
    for (const listener of this.#listeners) listener();
  }

  #requestRead(refreshing = false): void {
    if (this.#listeners.size === 0) return;
    this.#requested = true;
    if (
      refreshing &&
      this.#state.revision !== undefined &&
      !this.#state.isRefreshing
    ) {
      this.#publish({ ...this.#state, isRefreshing: true });
    }
    if (this.#scheduled || this.#running) return;
    this.#scheduled = true;
    const generation = this.#generation;
    scheduleMicrotask(() => {
      if (generation !== this.#generation) return;
      this.#scheduled = false;
      void this.#readLoop();
    });
  }

  #onAvailabilityChange(): void {
    const availability = this.store.availabilitySnapshot();
    if (localReadsBlocked(availability)) {
      this.#publish({
        ...this.#state,
        phase: 'blocked',
        availability,
        isRefreshing: false,
      });
      return;
    }
    const wasBlocked = this.#state.phase === 'blocked';
    this.#publish({
      ...this.#state,
      phase: wasBlocked
        ? this.#state.rows.length > 0
          ? 'partial'
          : 'loading'
        : this.#state.phase,
      availability,
    });
    if (wasBlocked) this.#requestRead();
  }

  /** §5.11: the security gate refused this entry's read or claim. The
   * entry keeps its snapshot and reads and claims again on activation. */
  #gate(claim = false): void {
    this.#gated = true;
    if (claim) this.#claimGated = true;
    if (this.#state.isRefreshing)
      this.#publish({ ...this.#state, isRefreshing: false });
    this.store.afterActivation(this.#resume);
  }

  readonly #resume = (): void => {
    if (!this.#gated) return;
    this.#gated = false;
    if (this.#claimGated) {
      this.#claimGated = false;
      this.#claimCoverage();
    }
    this.#requestRead();
  };

  /** SPEC §7.5 failed transfer: incomplete coverage stops waiting on a failed
   * sync attempt and resumes waiting when the next attempt starts. */
  #onRoundFailureChange(): void {
    const failure = this.store.roundFailure.getSnapshot();
    if (failure !== undefined) {
      if (this.#state.phase === 'loading' || this.#state.phase === 'partial')
        this.#publish({
          ...this.#state,
          phase: 'error',
          error: failure,
          isRefreshing: false,
        });
      return;
    }
    if (
      this.#state.phase === 'error' &&
      this.#state.error instanceof SyncRoundFailedError
    ) {
      this.#publish({
        ...this.#state,
        phase: this.#state.rows.length > 0 ? 'partial' : 'loading',
        error: undefined,
      });
      this.#requestRead();
    }
  }

  async #readLoop(): Promise<void> {
    if (this.#running) return;
    if (this.#listeners.size === 0) {
      for (const [, resolve] of this.#stopped.splice(0)) resolve();
      return;
    }
    const generation = this.#generation;
    this.#running = true;
    let asked = this.#desiredRevision;
    try {
      do {
        this.#requested = false;
        this.#deferred = false;
        this.#named.clear();
        asked = this.#desiredRevision;
        if (localReadsBlocked(this.store.availabilitySnapshot())) break;

        if (generation !== this.#generation || this.#listeners.size === 0)
          return;
        if (this.#claimError !== undefined) throw this.#claimError;
        const claimWasPending = this.#claimPending;
        const snapshot = await this.store.client.querySnapshot<
          Record<string, SqlValue>
        >({
          sql: this.spec.sql,
          ...(this.spec.params !== undefined
            ? { params: this.spec.params }
            : {}),
          ...(this.spec.coverage !== undefined
            ? { coverage: this.spec.coverage }
            : {}),
          owner: {
            id: this.spec.id,
            tables: this.spec.dependencies.map(
              (dependency) => dependency.table,
            ),
          },
        });
        if (generation !== this.#generation || this.#listeners.size === 0)
          return;
        if (this.#claimError !== undefined) throw this.#claimError;
        const availability = this.store.availabilitySnapshot();
        if (localReadsBlocked(availability)) {
          this.#publish({
            ...this.#state,
            phase: 'blocked',
            availability,
            isRefreshing: false,
          });
          break;
        }
        if (snapshot.revision < this.#desiredRevision) {
          if (
            snapshot.revision <
              (snapshot.coverage.complete
                ? this.#liveRevision
                : this.#currentRevision) ||
            !this.store.importing
          ) {
            this.#requested = true;
            continue;
          }
          this.#deferred = true;
        }
        this.#complete = snapshot.coverage.complete;
        this.#waiting = new Set(
          [...snapshot.coverage.pending, ...snapshot.coverage.missing]
            .map((ref) => `${ref.baseKey}\0${ref.unit}`)
            .filter((key) => !this.#named.has(key)),
        );
        if (
          !snapshot.coverage.complete &&
          claimWasPending &&
          !this.#claimPending
        )
          this.#requested = true;
        const mappedRows =
          this.spec.mapRow === undefined
            ? (snapshot.rows as readonly Row[])
            : snapshot.rows.map(this.spec.mapRow);
        const rows = reconcileRows(
          this.#state.rows,
          mappedRows,
          this.spec.rowKey,
        );
        // §7.8: a revoked unit is a refusal, not a transfer still running.
        // The same refusal keeps its error, so a read publishes nothing new.
        const previous = this.#state.error;
        const error = snapshot.coverage.complete
          ? undefined
          : snapshot.coverage.revoked.length > 0
            ? previous instanceof ClientSyncError &&
              previous.code === 'sync.scope_revoked' &&
              canonicalValue(previous.details?.units) ===
                canonicalValue(snapshot.coverage.revoked)
              ? previous
              : new ClientSyncError(
                  'sync.scope_revoked',
                  'a window unit the query covers is revoked',
                  false,
                  { units: snapshot.coverage.revoked },
                )
            : this.store.roundFailure.getSnapshot();
        const phase: LiveQueryPhase = snapshot.coverage.complete
          ? 'ready'
          : error !== undefined
            ? 'error'
            : rows.length > 0
              ? 'partial'
              : 'loading';
        this.#publish({
          rows,
          phase,
          revision: snapshot.revision,
          error,
          isRefreshing: false,
          availability,
        });
        for (const [revision, resolve] of this.#stopped)
          if (revision <= snapshot.revision) resolve();
        this.#stopped = this.#stopped.filter(
          ([revision]) => revision > snapshot.revision,
        );
      } while (this.#requested && this.#listeners.size > 0);
    } catch (error) {
      if (generation !== this.#generation || this.#listeners.size === 0) return;
      if (refusedByPreflight(error)) {
        this.#requested = false;
        this.#gate();
        return;
      }
      // A batch that arrived during the failed read reads again.
      if (this.#desiredRevision > asked) this.#requested = true;
      // SPEC §7.5: a failed latest read is never `ready`; the last
      // successful rows and revision stay available beside the error.
      this.#publish({
        ...this.#state,
        phase: 'error',
        error: errorOf(error),
        isRefreshing: false,
        availability: this.store.availabilitySnapshot(),
      });
    } finally {
      if (generation === this.#generation) {
        this.#running = false;
        if (this.#requested && this.#listeners.size > 0) this.#requestRead();
        else for (const [, resolve] of this.#stopped.splice(0)) resolve();
      }
    }
  }
}

/** A value read in full by `read`. Refreshes requested while a read runs
 * coalesce into one more read after it, whose result alone is published. */
class ValueEntry<T> implements ExternalStoreEntry<T> {
  #generation = 0;
  #reading = false;
  #stale = false;
  readonly #listeners = new Set<() => void>();
  constructor(
    private value: T,
    private readonly read: () => Promise<T>,
  ) {}
  getSnapshot = (): T => this.value;
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
  refresh = (): void => {
    this.#stale = true;
    if (!this.#reading) void this.#readLoop();
  };
  async #readLoop(): Promise<void> {
    this.#reading = true;
    try {
      while (this.#stale) {
        this.#stale = false;
        const generation = this.#generation;
        const next = await this.read();
        if (generation === this.#generation && !this.#stale) this.set(next);
      }
    } finally {
      this.#reading = false;
    }
  }
  /** Discard the running read and every refresh requested before now. */
  invalidate(): void {
    this.#generation += 1;
    this.#stale = false;
  }
  set(next: T): void {
    this.invalidate();
    if (valuesEqual(next, this.value)) return;
    this.value = next;
    for (const listener of this.#listeners) listener();
  }
}

interface WindowClaimGroup {
  readonly base: WindowBase;
  readonly claims: Map<symbol, ReadonlySet<string>>;
  appliedKey: string;
  appliedUnits: ReadonlySet<string>;
  inFlightUnits?: ReadonlySet<string> | undefined;
  /** §7.8: units the core held before this group's first edit that no claim
   * has named since. The store keeps them; undefined until read. */
  unclaimed?: Set<string> | undefined;
  scheduled: boolean;
  running: boolean;
  requested: boolean;
  readonly waiters: Array<{
    resolve: () => void;
    reject: (error: unknown) => void;
  }>;
}

class WindowEntry implements ExternalStoreEntry<
  WindowState & { readonly loaded: boolean }
> {
  readonly #listeners = new Set<() => void>();
  #state: WindowState & { readonly loaded: boolean } = {
    units: [],
    pending: [],
    revoked: [],
    loaded: false,
  };
  #generation = 0;
  #delegate: WindowEntry | undefined;
  #running = false;
  #requested = false;

  constructor(
    readonly store: ReactiveClientStore,
    readonly base: WindowBase,
    readonly baseKey: string,
    private readonly cache: ObservationCache,
  ) {}

  getSnapshot = (): WindowState & { readonly loaded: boolean } =>
    this.#delegate?.getSnapshot() ?? this.#state;
  subscribe = (listener: () => void): (() => void) => {
    const current = this.cache.activate(this.baseKey, this);
    if (current !== this) {
      this.#delegate = current as WindowEntry;
      return this.#delegate.subscribe(listener);
    }
    this.#delegate = undefined;
    const notify = () => listener();
    this.#listeners.add(notify);
    if (this.#listeners.size === 1) this.refresh();
    return () => {
      if (this.#listeners.delete(notify) && this.#listeners.size === 0) {
        this.cache.deactivate(this.baseKey, this);
      }
    };
  };
  refresh = (): void => {
    if (this.#delegate !== undefined) {
      this.#delegate.refresh();
      return;
    }
    if (this.#listeners.size === 0) return;
    this.#requested = true;
    if (this.#running) return;
    void this.#readLoop();
  };
  reset(): void {
    this.#generation += 1;
    this.#running = false;
    this.#requested = false;
    this.#state = { units: [], pending: [], revoked: [], loaded: false };
  }
  dispose(): void {
    this.#listeners.clear();
    this.reset();
  }
  reread(): void {
    this.refresh();
  }
  onChange(batch: ClientChangeBatch, reads?: Promise<unknown>): undefined {
    // SPEC §7.8: a window completion publishes after the query reads of the
    // same batch, so a query never renders behind the window it completed.
    if (batch.windows.some((change) => change.baseKey === this.baseKey))
      void reads?.then(() => this.refresh());
    return undefined;
  }
  async #readLoop(): Promise<void> {
    const generation = this.#generation;
    this.#running = true;
    try {
      do {
        this.#requested = false;
        const next = await this.store.client.windowState(this.base);
        if (generation !== this.#generation || this.#listeners.size === 0)
          return;
        if (
          !this.#state.loaded ||
          canonicalValue(next.units) !== canonicalValue(this.#state.units) ||
          canonicalValue(next.pending) !==
            canonicalValue(this.#state.pending) ||
          canonicalValue(next.revoked) !== canonicalValue(this.#state.revoked)
        ) {
          this.#state = {
            units: next.units,
            pending: next.pending,
            revoked: next.revoked,
            loaded: true,
          };
          for (const listener of this.#listeners) listener();
        }
      } while (this.#requested && this.#listeners.size > 0);
    } catch (error) {
      // WindowState predates the error-bearing query result. Keep the last
      // coherent snapshot; a later exact window event or refresh retries,
      // and activation retries a read the security gate refused (§5.11).
      if (refusedByPreflight(error)) this.store.afterActivation(this.refresh);
    } finally {
      if (generation === this.#generation) {
        this.#running = false;
        if (this.#requested) this.refresh();
      }
    }
  }
}

export class ReactiveClientStore {
  readonly #queries = new ObservationCache();
  readonly #windows = new ObservationCache();
  readonly #windowClaims = new Map<string, WindowClaimGroup>();
  readonly #windowTurn: WindowClaimGroup[] = [];
  #offChange: (() => void) | undefined;
  #offLeadership: (() => void) | undefined;
  #offScopes: (() => void) | undefined;
  #offActivation: (() => void) | undefined;
  readonly #activation = new Set<() => void>();
  readonly status: ExternalStoreEntry<StatusStoreSnapshot>;
  readonly conflicts: ExternalStoreEntry<ConflictStoreSnapshot>;
  readonly outcomes: ExternalStoreEntry<OutcomeStoreSnapshot>;
  /** The latest sync attempt's failure until the next attempt starts. */
  readonly roundFailure: ExternalStoreEntry<SyncRoundFailedError | undefined>;
  #importing = false;
  #offProgress: (() => void) | undefined;

  /** SPEC §7.8: a running sync attempt downloads or imports a response. */
  get importing(): boolean {
    return this.#importing;
  }

  constructor(readonly client: ReactiveQueryClient) {
    const status = new ValueEntry<StatusStoreSnapshot>(
      {
        status: undefined,
        leadership: client.leadershipSnapshot?.(),
        error: undefined,
        isLoading: true,
      },
      async () => {
        try {
          return {
            status: await client.statusSnapshot(),
            leadership: client.leadershipSnapshot?.(),
            error: undefined,
            isLoading: false,
          };
        } catch (error) {
          return {
            status: undefined,
            leadership: client.leadershipSnapshot?.(),
            error: errorOf(error),
            isLoading: false,
          };
        }
      },
    );
    const conflicts = new ValueEntry<ConflictStoreSnapshot>(
      { conflicts: [], rejections: [], error: undefined, isLoading: true },
      async (): Promise<ConflictStoreSnapshot> => {
        try {
          const [found, rejected] = await Promise.all([
            client.conflicts(),
            client.rejections(),
          ]);
          return {
            conflicts: found,
            rejections: rejected,
            error: undefined,
            isLoading: false,
          };
        } catch (error) {
          // §5.11: a refused read keeps the snapshot and reads on activation.
          if (refusedByPreflight(error)) {
            this.afterActivation(conflicts.refresh);
            return conflicts.getSnapshot();
          }
          return {
            conflicts: [],
            rejections: [],
            error: errorOf(error),
            isLoading: false,
          };
        }
      },
    );
    const outcomes = new ValueEntry<OutcomeStoreSnapshot>(
      { outcomes: [], error: undefined, isLoading: true },
      async (): Promise<OutcomeStoreSnapshot> => {
        try {
          return {
            outcomes: await client.commitOutcomes(),
            error: undefined,
            isLoading: false,
          };
        } catch (error) {
          if (refusedByPreflight(error)) {
            this.afterActivation(outcomes.refresh);
            return outcomes.getSnapshot();
          }
          return { outcomes: [], error: errorOf(error), isLoading: false };
        }
      },
    );
    this.status = status;
    this.conflicts = conflicts;
    this.outcomes = outcomes;
    const roundFailure: ValueEntry<SyncRoundFailedError | undefined> =
      new ValueEntry<SyncRoundFailedError | undefined>(
        undefined,
        async (): Promise<SyncRoundFailedError | undefined> =>
          roundFailure.getSnapshot(),
      );
    this.roundFailure = roundFailure;
    this.start();
  }

  query<Row>(
    spec: ReactiveQuerySpec<Row>,
  ): ExternalStoreEntry<LiveQueryResult<Row>> {
    const dependencies = spec.dependencies.map((dependency) => ({
      table: dependency.table,
      ...(dependency.scopeKeys === undefined
        ? {}
        : { scopeKeys: [...new Set(dependency.scopeKeys)].sort() }),
    }));
    const coverage = (spec.coverage ?? []).map((item) => ({
      table: item.table,
      baseKey: windowBaseKey(item.base),
      units: [...new Set(item.units)].sort(),
    }));
    const mapRowId = reactiveFunctionId(
      spec.mapRow as ((...args: never[]) => unknown) | undefined,
    );
    const key = canonicalValue({
      id: spec.id,
      sql: spec.sql,
      params: spec.params ?? [],
      dependencies,
      coverage,
      claimCoverage: spec.claimCoverage !== false,
      publishFirstAnswer: spec.publishFirstAnswer === true,
      ...(mapRowId === undefined ? {} : { mapRow: mapRowId }),
    });
    let entry = this.#queries.get(key) as QueryEntry<Row> | undefined;
    if (entry === undefined) {
      entry = new QueryEntry(this, spec, key, this.#queries);
      this.#queries.add(key, entry);
    }
    return entry;
  }

  availabilitySnapshot(): SyncAvailability {
    const snapshot = this.status.getSnapshot();
    if (snapshot.status === undefined) {
      return snapshot.leadership?.state === 'blocked'
        ? blockedLeadershipAvailability(
            snapshot.leadership,
            this.client.currentSchemaVersion ?? 0,
          )
        : { state: 'ready' };
    }
    return classifySyncAvailability(snapshot.status, snapshot.leadership);
  }

  /** Retain a composable window working set outside React. The returned
   * handle exposes registration completion and releases only this owner. */
  retainWindow(base: WindowBase, units: readonly string[]): WindowRetention {
    const owner = Symbol('retained-window');
    const ready = this.setWindowClaim(owner, base, units);
    let active = true;
    return {
      ready,
      release: () => {
        if (!active) return Promise.resolve();
        active = false;
        return this.releaseWindowClaims(owner);
      },
    };
  }

  window(
    base: WindowBase,
  ): ExternalStoreEntry<WindowState & { readonly loaded: boolean }> {
    const key = windowBaseKey(base);
    let entry = this.#windows.get(key) as WindowEntry | undefined;
    if (entry === undefined) {
      entry = new WindowEntry(this, base, key, this.#windows);
      this.#windows.add(key, entry);
    }
    return entry;
  }

  setWindowClaim(
    owner: symbol,
    base: WindowBase,
    units: readonly string[],
  ): Promise<void> {
    const key = windowBaseKey(base);
    let group = this.#windowClaims.get(key);
    if (group === undefined) {
      group = {
        base,
        claims: new Map(),
        appliedKey: '',
        appliedUnits: new Set(),
        scheduled: false,
        running: false,
        requested: false,
        waiters: [],
      };
      this.#windowClaims.set(key, group);
    }
    group.claims.set(owner, new Set(units));
    const alreadyHeld =
      units.length > 0 &&
      units.every(
        (unit) =>
          group.appliedUnits.has(unit) &&
          (group.inFlightUnits === undefined || group.inFlightUnits.has(unit)),
      );
    if (alreadyHeld) {
      this.#scheduleWindow(group);
      return Promise.resolve();
    }
    const result = new Promise<void>((resolve, reject) => {
      group?.waiters.push({ resolve, reject });
    });
    this.#scheduleWindow(group);
    return result;
  }

  /** Settles once every core window edit that drops the owner's claims ran. */
  releaseWindowClaims(owner: symbol): Promise<void> {
    const edits: Promise<void>[] = [];
    for (const group of this.#windowClaims.values()) {
      if (!group.claims.delete(owner)) continue;
      edits.push(
        new Promise<void>((resolve, reject) => {
          group.waiters.push({ resolve, reject });
        }),
      );
      this.#scheduleWindow(group);
    }
    return Promise.all(edits).then(() => undefined);
  }

  /** Apply every claimed window group again and claim again for query entries
   * whose claim was rejected. An applied group compares equal and makes no
   * call; a group whose edit is in flight applies once more after it. */
  #reclaimWindows(): void {
    for (const group of this.#windowClaims.values()) {
      if (group.claims.size > 0) this.#scheduleWindow(group);
    }
    this.#queries.reclaim();
  }

  #scheduleWindow(group: WindowClaimGroup): void {
    group.requested = true;
    if (group.scheduled || group.running) return;
    group.scheduled = true;
    // §4.8: the groups of one turn read their window states together and then
    // edit in one turn, so a worker core commits their widens together.
    if (this.#windowTurn.push(group) > 1) return;
    scheduleMicrotask(() => {
      const groups = this.#windowTurn.splice(0);
      const turn = Promise.allSettled(
        groups.map(async (each) =>
          each.unclaimed === undefined &&
          this.#windowClaims.get(windowBaseKey(each.base)) === each
            ? this.client.windowState(each.base)
            : undefined,
        ),
      );
      for (const [index, each] of groups.entries()) {
        each.scheduled = false;
        void this.#flushWindow(
          each,
          turn.then((reads) => reads[index]!),
        );
      }
    });
  }

  async #flushWindow(
    group: WindowClaimGroup,
    turn: Promise<PromiseSettledResult<WindowState | undefined>>,
  ): Promise<void> {
    const baseKey = windowBaseKey(group.base);
    if (group.running || this.#windowClaims.get(baseKey) !== group) return;
    group.running = true;
    try {
      while (group.requested) {
        group.requested = false;
        // §7.8: a claim never releases a unit the core held before this
        // group's first edit until a claim of this store has named it.
        if (group.unclaimed === undefined) {
          const read = await turn;
          if (read.status === 'rejected') throw read.reason;
          group.unclaimed = new Set(read.value!.units);
        }
        if (this.#windowClaims.get(baseKey) !== group) return;
        const claimed = new Set(
          [...group.claims.values()].flatMap((set) => [...set]),
        );
        for (const unit of claimed) group.unclaimed.delete(unit);
        const units = [...claimed, ...group.unclaimed].sort();
        const key = canonicalValue(units);
        if (key !== group.appliedKey) {
          group.inFlightUnits = new Set(units);
          try {
            await this.client.setWindow(group.base, units);
          } finally {
            group.inFlightUnits = undefined;
          }
          if (this.#windowClaims.get(baseKey) !== group) return;
          group.appliedKey = key;
          group.appliedUnits = new Set(units);
        }
      }
      for (const waiter of group.waiters.splice(0)) waiter.resolve();
    } catch (error) {
      // §5.11: the gate refused the edit before it changed anything. The
      // claim waits; activation applies it again.
      if (refusedByPreflight(error)) {
        this.afterActivation(() => this.#scheduleWindow(group));
        return;
      }
      // A failed window edit may already have committed its first eviction chunk.
      // Reconcile through the core before acknowledging any later claim.
      group.appliedKey = '';
      group.appliedUnits = new Set();
      for (const waiter of group.waiters.splice(0)) waiter.reject(error);
    } finally {
      group.running = false;
      if (group.requested && this.#windowClaims.get(baseKey) === group)
        this.#scheduleWindow(group);
      else if (
        group.claims.size === 0 &&
        group.waiters.length === 0 &&
        group.appliedKey === canonicalValue([])
      ) {
        const key = windowBaseKey(group.base);
        if (this.#windowClaims.get(key) === group)
          this.#windowClaims.delete(key);
      }
    }
  }

  /** Retained observation counts for diagnostics and resource benchmarks. */
  cacheStats() {
    return {
      queries: this.#queries.size,
      activeQueries: this.#queries.activeSize,
      windows: this.#windows.size,
      activeWindows: this.#windows.activeSize,
      windowClaims: this.#windowClaims.size,
    };
  }

  /** SPEC §5.11: run `retry` once a status reports `active`. Every store
   * entry whose read or edit the security gate refused waits here. A
   * refusal that raced activation finds the client active. */
  afterActivation(retry: () => void): void {
    this.#activation.add(retry);
    void Promise.resolve()
      .then(() => this.client.statusSnapshot())
      .then(
        (status) => {
          if (status.securityLifecycle === 'active') this.#activate();
        },
        () => {},
      );
  }

  #activate(): void {
    const retries = [...this.#activation];
    this.#activation.clear();
    for (const retry of retries) retry();
  }

  start(): void {
    if (this.#offChange !== undefined) return;
    this.#offActivation = this.status.subscribe(() => {
      if (this.status.getSnapshot().status?.securityLifecycle === 'active')
        this.#activate();
    });
    this.#offChange = this.client.onChange((batch) => {
      const reads = this.#queries.onChange(batch);
      this.#windows.onChange(batch, reads);
      if (batch.status !== undefined) {
        (this.status as ValueEntry<StatusStoreSnapshot>).set({
          status: batch.status,
          leadership: this.client.leadershipSnapshot?.(),
          error: undefined,
          isLoading: false,
        });
      }
      // SPEC §7.8: like a window, a conflict or outcome reads after the
      // query reads of its batch.
      if (batch.conflictsChanged || batch.rejectionsChanged)
        void reads.then(() => this.conflicts.refresh());
      if (batch.outcomesChanged) void reads.then(() => this.outcomes.refresh());
    });
    const roundFailure = this.roundFailure as ValueEntry<
      SyncRoundFailedError | undefined
    >;
    let claimedAttempt: number | undefined;
    this.#offProgress = this.client.onProgress((progress) => {
      const importing =
        progress.state === 'running' && progress.phase !== 'request';
      if (this.#importing !== importing) {
        this.#importing = importing;
        if (!importing) this.#queries.imported();
      }
      // A new sync attempt is the client's retry schedule (§7.7): window
      // claims that failed are claimed again once per attempt.
      if (progress.state === 'running' && progress.attempt !== claimedAttempt) {
        claimedAttempt = progress.attempt;
        this.#reclaimWindows();
      }
      const current = roundFailure.getSnapshot();
      if (progress.state === 'failed' && current?.attempt !== progress.attempt)
        roundFailure.set(
          new SyncRoundFailedError(
            progress.errorCode ?? 'client.unknown_failure',
            progress.attempt,
            progress.retryDelayMs,
          ),
        );
      else if (
        progress.state !== 'failed' &&
        current !== undefined &&
        progress.attempt !== current.attempt
      )
        roundFailure.set(undefined);
    });
    // §3.3: after a grant change the core re-arms the revoked values of the
    // next `setWindow`, so every claimed window applies again.
    this.#offScopes = this.client.onScopesChanged?.(() => {
      for (const group of this.#windowClaims.values()) group.appliedKey = '';
      this.#reclaimWindows();
    });
    this.#offLeadership = this.client.onLeadershipChange?.((leadership) => {
      const previous = this.status.getSnapshot();
      (this.status as ValueEntry<StatusStoreSnapshot>).set({
        ...previous,
        leadership,
      });
      if (leadership.state !== 'leader' && leadership.state !== 'follower') {
        if (previous.isLoading) this.status.refresh();
        return;
      }
      // A leader serves this tab again. Reads that failed while none did, or
      // that a handover rejected, run on it; window edits that failed apply
      // now, and an applied group compares equal and makes no call.
      this.#reclaimWindows();
      this.#queries.reread();
      this.#windows.reread();
      this.status.refresh();
      this.conflicts.refresh();
      this.outcomes.refresh();
    });
    this.status.refresh();
    this.conflicts.refresh();
    this.outcomes.refresh();
  }

  dispose(): void {
    this.#queries.clear();
    this.#windows.clear();
    for (const entry of [this.status, this.conflicts, this.outcomes]) {
      (entry as ValueEntry<unknown>).invalidate();
    }
    this.#offChange?.();
    this.#offChange = undefined;
    this.#offLeadership?.();
    this.#offLeadership = undefined;
    this.#offScopes?.();
    this.#offScopes = undefined;
    this.#offActivation?.();
    this.#offActivation = undefined;
    this.#activation.clear();
    this.#offProgress?.();
    this.#offProgress = undefined;
    this.#importing = false;
    (this.roundFailure as ValueEntry<SyncRoundFailedError | undefined>).set(
      undefined,
    );
    for (const group of this.#windowClaims.values()) {
      for (const waiter of group.waiters.splice(0)) {
        waiter.reject(
          new ClientSyncError(
            'client.reactive_store_disposed',
            'reactive store disposed',
          ),
        );
      }
      // Disposal releases the claims of this store; units it never claimed
      // stay held. A group that never read the core applied nothing.
      if (group.unclaimed === undefined) continue;
      // Releasing a window is best-effort teardown. A resource owner may have
      // already closed the underlying worker/native handle before React effect
      // cleanup runs (notably during schema-changing HMR). Do not let that
      // harmless ordering race escape as an unhandled rejection — and the
      // interface permits a plain void return, so a closed handle may also
      // throw synchronously; swallow that the same way.
      try {
        void Promise.resolve(
          this.client.setWindow(group.base, [...group.unclaimed]),
        ).catch(() => undefined);
      } catch {
        // Same teardown race, surfaced synchronously.
      }
    }
    this.#windowClaims.clear();
    this.#windowTurn.length = 0;
  }
}
