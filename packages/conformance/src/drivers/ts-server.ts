/**
 * Reference ServerDriver: the TypeScript server library
 * (`@syncular/server`) behind the driver seam. Driven exclusively
 * through bytes (`handleSyncRequest`), the §5.5 download handler, and the
 * realtime hub — the same entry points a framework adapter uses.
 */
import { jest } from 'bun:test';
import { buildSqliteImage } from '@syncular/server/sqlite';
import {
  decodeMessage,
  decodeRemoteOperationResponse,
  decodeRow,
  encodeRemoteOperationRequest,
  type RowColumn,
  type RowValue,
  type ScopeMap,
} from '@syncular/core';
import { yjsCrdtMergers } from '@syncular/crdt-yjs';
import {
  adapterSyncError,
  type BlobPresignConfig,
  type BlobStore,
  type BlobUploadPresignConfig,
  CommitAuthorizationRejection,
  CommitValidationRejection,
  type CommitValidationRow,
  type CommitValidator,
  compileSchema,
  type CompiledSchema,
  createRealtimeHub,
  handleBlobDownload,
  handleBlobUpload,
  handleBlobUploadGrant,
  handleRemoteOperation,
  handleSegmentDownload,
  handleSyncRequest,
  type LeaseConfig,
  type LocalAuthority,
  LocalAuthorityAttachError,
  MemoryBlobStore,
  MemoryLeaseStore,
  MemorySegmentStore,
  eraseScopeValue,
  pruneCommitLog,
  registerRemoteCommand,
  RemoteOperationRegistry,
  remoteCommand,
  RESOLVER_OUTAGE,
  type RealtimeHub,
  type ResolveScopesArgs,
  type SegmentUrlConfig,
  openLocalAuthority,
  type ServerSchema,
  type ServerStorage,
  type SqliteDatabase,
  type StorageTransaction,
  SyncularAdmin,
  BunSqliteDatabase,
  SqliteServerStorage,
  SyncError,
  type SyncRequestContext,
  ValidationRejection,
  type Validator,
  type ValidatorRegistry,
  verifySegmentToken,
} from '@syncular/server';
import type {
  AttachResult,
  BlobDownloadResult,
  BlobUploadGrantResult,
  BytesResult,
  DriverAdminClient,
  CommitValidatorInstallSpec,
  DriverError,
  DriverRow,
  DriverRowValue,
  DriverSchema,
  DriverScopeMap,
  LocalAuthorityInstance,
  RealtimeConnectResult,
  RealtimeSink,
  RetentionOptions,
  ServerCreateOptions,
  ServerDriver,
  ServerInstance,
  BuildHold,
  ServerLimitsOptions,
  ServerColumnsInstallSpec,
  ServerRowState,
  ValidatorInstallSpec,
} from '../driver';
import { STORAGE_FAULT_SECRET } from '../driver';
import { TransportFault } from '../faults';
import { bytesToHex, hexToBytes } from '../raw';

/**
 * §6.11: typegen emits one non-unique index per reference column; the
 * hand-written conformance fixtures synthesize the same declaration for every
 * authority they open.
 */
export function withReferenceIndexes(schema: DriverSchema): DriverSchema {
  return {
    ...schema,
    tables: schema.tables.map((table) =>
      table.references === undefined
        ? table
        : {
            ...table,
            indexes: [
              ...(table.indexes ?? []),
              ...table.references.map((reference) => ({
                name: `idx_${table.name}_${reference.column}_ref`,
                columns: [reference.column],
                unique: false,
              })),
            ],
          },
    ),
  };
}

function toServerSchema(schema: DriverSchema): ServerSchema {
  return {
    version: schema.version,
    tables: withReferenceIndexes(schema).tables.map((table) => ({
      name: table.name,
      columns: table.columns as readonly RowColumn[],
      primaryKey: table.primaryKey,
      scopes: table.scopes.map((scope) =>
        scope.column !== undefined
          ? { pattern: scope.pattern, column: scope.column }
          : scope.pattern,
      ),
      ...(table.writeScopeVariables !== undefined
        ? { writeScopeVariables: table.writeScopeVariables }
        : {}),
      ...(table.references !== undefined
        ? { references: table.references }
        : {}),
      ...(table.indexes !== undefined ? { indexes: table.indexes } : {}),
    })),
  };
}

export function toDriverError(error: SyncError): DriverError {
  return {
    code: error.code,
    message: error.message,
    category: error.category,
    retryable: error.retryable,
    recommendedAction: error.recommendedAction,
    ...(error.details !== undefined
      ? { details: JSON.parse(error.details) }
      : {}),
  };
}

function toDriverValue(value: RowValue): DriverRowValue {
  if (value instanceof Uint8Array) return { $bytes: bytesToHex(value) };
  return value;
}

/** Current rows of one table in a partition, decoded for assertions. */
export function readServerRows(
  db: SqliteDatabase,
  schema: DriverSchema,
  partition: string,
  table: string,
): ServerRowState[] {
  const schemaTable = schema.tables.find((t) => t.name === table);
  if (schemaTable === undefined) throw new Error(`unknown table ${table}`);
  const columns = schemaTable.columns as readonly RowColumn[];
  const rows = db
    .query<
      {
        row_id: string;
        server_version: number;
        scopes: string;
        payload: Uint8Array;
      },
      [string]
    >(
      `SELECT _sync_row_id AS row_id, _sync_server_version AS server_version,
              _sync_scopes AS scopes, _sync_payload AS payload
       FROM "${table.replaceAll('"', '""')}"
       WHERE _sync_partition=? ORDER BY _sync_row_id`,
    )
    .all(partition);
  return rows.map((row) => {
    const values = decodeRow(columns, new Uint8Array(row.payload));
    const record: Record<string, DriverRowValue> = {};
    columns.forEach((column, index) => {
      record[column.name] = toDriverValue(values[index] ?? null);
    });
    return {
      rowId: row.row_id,
      version: row.server_version,
      values: record as DriverRow,
      scopes: JSON.parse(row.scopes) as Record<string, string>,
    };
  });
}

/**
 * §6.7: compile one declarative rule spec into a real `Validator`. The
 * interpreter is the driver's translation of the JSON-able seam spec into
 * the host callback the server library actually runs — the same shape a
 * real app author would write by hand.
 */
function compileValidatorRule(spec: ValidatorInstallSpec): Validator {
  const rule = spec.rule;
  if (rule.kind === 'unexpectedError')
    return () => {
      throw new Error(rule.message);
    };
  if (rule.kind === 'maxLength') {
    return (op) => {
      if (op.row === undefined) return; // deletes carry no row
      const value = op.row[rule.column];
      if (typeof value === 'string' && value.length > rule.max) {
        throw new ValidationRejection(
          rule.code,
          `${rule.column} exceeds ${rule.max} chars (§6.7)`,
          {
            fieldPaths: [rule.column],
            reason: 'max_length_exceeded',
            requiredAction: 'edit_fields',
          },
        );
      }
    };
  }
  // immutableWhen: an UPDATE that changes `column` is rejected while the
  // STORED row's `guardColumn` equals `guardValue` — reads op.stored.
  return (op) => {
    if (op.row === undefined || op.stored === undefined) return; // insert/delete
    if (op.stored[rule.guardColumn] !== rule.guardValue) return;
    if (op.row[rule.column] !== op.stored[rule.column]) {
      throw new ValidationRejection(
        rule.code,
        `${rule.column} is immutable while ${rule.guardColumn}=${String(rule.guardValue)} (§6.7)`,
        {
          fieldPaths: [rule.column],
          reason: 'immutable_state',
          requiredAction: 'keep_server',
        },
      );
    }
  };
}

/** §6.8: compile the catalog's aggregate rule into the host callback. */
function compileCommitValidatorRule(
  spec: CommitValidatorInstallSpec,
): CommitValidator {
  if (spec.kind === 'denyAbsentDeletes') {
    return ({ operations }) => {
      const absent = operations.find(
        (operation) =>
          operation.op === 'delete' && operation.stored === undefined,
      );
      if (absent !== undefined) {
        throw new CommitAuthorizationRejection(
          absent.opIndex,
          'delete denied by scope authorization (§3.4)',
        );
      }
    };
  }
  if (spec.kind === 'throwUnexpected') {
    return () => {
      throw new Error(spec.message);
    };
  }
  if (spec.kind === 'rowsMatchSingles') {
    return async ({ operations, read }) => {
      const ids = [
        ...new Set([
          ...operations.map((operation) => operation.rowId),
          spec.extraRowId,
          spec.absentRowId,
        ]),
      ];
      const batch = await read.getRows(spec.table, ids);
      let present = 0;
      for (const rowId of ids) {
        const single = await read.getRow(spec.table, rowId);
        if (single !== undefined) present += 1;
        if (JSON.stringify(batch.get(rowId)) !== JSON.stringify(single)) {
          throw new CommitValidationRejection(
            0,
            spec.code,
            `batch read disagrees with getRow for ${rowId}`,
          );
        }
      }
      if (batch.size !== present) {
        throw new CommitValidationRejection(
          0,
          spec.code,
          'batch read returned an unexpected row',
        );
      }
    };
  }
  if (spec.kind === 'indexScanMatchesScopeScan') {
    return async ({ read }) => {
      const paged: CommitValidationRow[] = [];
      let afterRowId: string | null = null;
      for (;;) {
        const page = await read.scanRowsByIndex({
          table: spec.table,
          index: spec.index,
          values: [spec.value],
          afterRowId,
          limit: 2,
        });
        paged.push(...page);
        if (page.length < 2) break;
        const last = page[page.length - 1]?.row[spec.idColumn];
        if (typeof last !== 'string') break;
        afterRowId = last;
      }
      const scanned = await read.scanRows({
        table: spec.table,
        scopeFilter: { [spec.scopeVariable]: [spec.value] },
        limit: 1_000,
      });
      const indexIds = paged.map((row) => row.row[spec.idColumn]);
      const scanIds = scanned
        .filter((row) => row.row[spec.column] === spec.value)
        .map((row) => row.row[spec.idColumn]);
      if (JSON.stringify(indexIds) !== JSON.stringify(scanIds)) {
        throw new CommitValidationRejection(
          0,
          spec.code,
          'index scan disagrees with the scope scan',
        );
      }
    };
  }
  return ({ operations }) => {
    const trigger = operations.find(
      (operation) =>
        operation.table === spec.table &&
        operation.row?.[spec.column] === spec.equals,
    );
    if (
      trigger !== undefined &&
      !operations.some(
        (operation) =>
          operation.table === spec.table &&
          operation.rowId === `${trigger.rowId}${spec.siblingRowIdSuffix}`,
      )
    ) {
      throw new CommitValidationRejection(
        trigger.opIndex,
        spec.code,
        'aggregate requires a sibling operation (§6.8)',
        {
          fieldPaths: [spec.column],
          reason: 'missing_sibling_operation',
          requiredAction: 'repair_aggregate',
        },
      );
    }
  };
}

/** §5.4 native scheme fixtures — the harness plays both signer and CDN. */
const SIGNED_URL_KEY = 'conformance-signing-key';
const SIGNED_URL_BASE = 'https://cdn.conformance.test/segments';
const audienceFor = (partition: string) => `aud:${partition}`;

/**
 * §5.9.3/§5.9.5 blob-presign fixtures — the harness plays object store + CDN.
 * The presigned URL is `blob-cdn://<partition>/<blobId>?exp=<ms>&op=<get|put>`;
 * `fetchBlobUrl`/`putBlobUrl` parse it and serve/store against the blob store,
 * enforcing only the expiry (the token bound blob+aud at issuance, §5.9.5).
 */
const BLOB_CDN_BASE = 'blob-cdn://conformance';
const BLOB_URL_TTL_SECONDS = 900;

function mintBlobUrl(
  partition: string,
  blobId: string,
  op: 'get' | 'put',
  nowMs: number,
  ttlSeconds: number,
): { url: string; urlExpiresAtMs: number } {
  const urlExpiresAtMs = (Math.floor(nowMs / 1000) + ttlSeconds) * 1000;
  const url =
    `${BLOB_CDN_BASE}/${encodeURIComponent(partition)}/${encodeURIComponent(blobId)}` +
    `?op=${op}&exp=${urlExpiresAtMs}`;
  return { url, urlExpiresAtMs };
}

function parseBlobUrl(
  url: string,
): { partition: string; blobId: string; op: string; exp: number } | undefined {
  if (!url.startsWith(`${BLOB_CDN_BASE}/`)) return undefined;
  const rest = url.slice(`${BLOB_CDN_BASE}/`.length);
  const qIndex = rest.indexOf('?');
  const path = qIndex >= 0 ? rest.slice(0, qIndex) : rest;
  const query = new URLSearchParams(qIndex >= 0 ? rest.slice(qIndex + 1) : '');
  const parts = path.split('/');
  if (parts.length !== 2) return undefined;
  return {
    partition: decodeURIComponent(parts[0] ?? ''),
    blobId: decodeURIComponent(parts[1] ?? ''),
    op: query.get('op') ?? '',
    exp: Number(query.get('exp') ?? 0),
  };
}

class TsServerInstance implements ServerInstance {
  #schema: DriverSchema;
  #serverSchema: ServerSchema;
  #schemaWindow: readonly CompiledSchema[] | undefined;
  readonly #partition: string;
  #storage: SqliteServerStorage;
  readonly #wrapped: ServerStorage;
  readonly #segments: MemorySegmentStore;
  #hold: { waiting: () => void; released: Promise<void> } | undefined;
  readonly #blobs: BlobStore = new MemoryBlobStore();
  #hub: RealtimeHub;
  readonly #hubLimits: ServerLimitsOptions | undefined;
  readonly #allowed = new Map<string, ScopeMap>();
  readonly #now: { ms: number };
  readonly #limits: {
    maxOperationsPerRequest: number;
    inlineSegmentMaxBytes: number;
    maxCascadeOperationsPerCommit: number;
    maxSubscriptionsPerRequest: number;
    maxLiveSectionBytes: number;
    maxImageSegmentBytes: number;
  };
  readonly #maxBlobBytes: number | undefined;
  #resolverFailing = false;
  #resolverOutage = false;
  #failNextIdempotencyLookup = false;
  #failNextCommitRead = false;
  readonly #reportedErrors: string[] = [];
  #pruneDuringNextCommitRead = false;
  #reversedNotifications:
    | Array<{
        partition: string;
        commit: import('@syncular/server').StoredCommit;
      }>
    | undefined;
  /** §6.7: installed per-table write validators (absent ⇒ feature off). */
  #validators: ValidatorRegistry | undefined;
  /** §6.8: installed transaction-scoped whole-commit validator. */
  #commitValidator: CommitValidator | undefined;
  /** §6.7 validators that return server-owned values. */
  #serverColumns: ValidatorRegistry | undefined;
  readonly #signedUrls: SegmentUrlConfig | undefined;
  #signedUrlTtlSeconds: number;
  /** §5.9.3/§5.9.5 blob-presign toggle (default off; scenarios flip it). */
  #blobPresign = false;
  readonly #blobDownloadPresign: BlobPresignConfig;
  readonly #blobUploadPresign: BlobUploadPresignConfig;
  /** §7.3: the lease store + config, present iff `leases` was requested. */
  readonly #leases: LeaseConfig | undefined;
  #backup: Uint8Array | undefined;
  #rescopeRequestId = 0;

  constructor(options: ServerCreateOptions) {
    this.#serverSchema = toServerSchema(options.schema);
    this.#schemaWindow = options.schemaWindow?.map((schema, index) =>
      compileSchema(index === 0 ? this.#serverSchema : toServerSchema(schema)),
    );
    this.#schema = options.schema;
    this.#partition = options.partition;
    this.#storage = new SqliteServerStorage();
    this.#now = { ms: options.nowMs };
    this.#limits = {
      maxOperationsPerRequest: options.limits?.maxOperationsPerRequest ?? 500,
      inlineSegmentMaxBytes:
        options.limits?.inlineSegmentMaxBytes ?? 256 * 1024,
      maxCascadeOperationsPerCommit:
        options.limits?.maxCascadeOperationsPerCommit ?? 1_000,
      maxSubscriptionsPerRequest:
        options.limits?.maxSubscriptionsPerRequest ?? 500,
      maxLiveSectionBytes:
        options.limits?.maxLiveSectionBytes ?? 16 * 1024 * 1024,
      maxImageSegmentBytes:
        options.limits?.maxImageSegmentBytes ?? 32 * 1024 * 1024,
    };
    this.#maxBlobBytes = options.limits?.maxBlobBytes;
    const currentHold = () => this.#hold;
    this.#segments = new (class extends MemorySegmentStore {
      override async put(
        ...args: Parameters<MemorySegmentStore['put']>
      ): ReturnType<MemorySegmentStore['put']> {
        const hold = currentHold();
        if (hold !== undefined) {
          hold.waiting();
          await hold.released;
        }
        return await super.put(...args);
      }
    })(
      options.limits?.segmentTtlMs !== undefined
        ? { ttlMs: options.limits.segmentTtlMs }
        : {},
    );
    this.#signedUrlTtlSeconds = options.signedUrls?.ttlSeconds ?? 900;
    // Native HMAC issuance (§5.4); ttlSeconds is a live getter so
    // scenarios can flip the TTL between pulls (expiry probes).
    // oxlint-disable-next-line typescript/no-this-alias -- the getter below closes over the instance
    const self = this;
    this.#signedUrls =
      options.signedUrls !== undefined
        ? {
            key: SIGNED_URL_KEY,
            baseUrl: SIGNED_URL_BASE,
            audience: audienceFor,
            get ttlSeconds() {
              return self.#signedUrlTtlSeconds;
            },
          }
        : undefined;
    // §7.3: a memory lease store with a deterministic id factory so
    // scenarios can assert stable leaseIds across refreshes.
    let leaseCounter = 0;
    const nextLeaseId = (): string => {
      leaseCounter += 1;
      return `lease_${leaseCounter}`;
    };
    this.#leases =
      options.leases !== undefined
        ? {
            ttlMs: options.leases.ttlMs,
            store: new MemoryLeaseStore({ leaseId: nextLeaseId }),
          }
        : undefined;
    // §5.9.5 always-issue / §5.9.3 grant: the harness plays object store + CDN.
    // The configs mint `blob-cdn://` urls the download/grant handlers return;
    // `fetchBlobUrl`/`putBlobUrl` serve/store against the blob store. Wired
    // into #ctx only while #blobPresign is on (setBlobPresign flips it).
    this.#blobDownloadPresign = {
      ttlSeconds: BLOB_URL_TTL_SECONDS,
      presign: ({ partition, blobId, ttlSeconds, nowMs }) =>
        mintBlobUrl(partition, blobId, 'get', nowMs, ttlSeconds),
    };
    this.#blobUploadPresign = {
      ttlSeconds: BLOB_URL_TTL_SECONDS,
      presign: ({ partition, blobId, ttlSeconds, nowMs }) =>
        mintBlobUrl(partition, blobId, 'put', nowMs, ttlSeconds),
    };
    this.#wrapped = this.#wrapStorage();
    this.#hubLimits = options.limits;
    this.#hub = this.#createHub();
  }

  #createHub(): RealtimeHub {
    return createRealtimeHub({
      sqliteImageBuilder: buildSqliteImage,
      schema: this.#serverSchema,
      ...(this.#schemaWindow !== undefined
        ? { schemaWindow: this.#schemaWindow }
        : {}),
      storage: this.#wrapped,
      resolveScopes: (args) => this.#resolveScopes(args),
      clock: () => this.#now.ms,
      // §8.7: socket sync rounds share the HTTP binding's segment store
      // and limits (one handler, two framings).
      segments: this.#segments,
      limits: this.#limits,
      onError: (error) => this.#report(error),
      ...(this.#signedUrls !== undefined
        ? { signedUrls: this.#signedUrls }
        : {}),
      ...(this.#leases !== undefined ? { leases: this.#leases } : {}),
      // The conformance driver installs validators after construction. Keep a
      // live indirection so socket rounds observe the currently installed rule.
      commitValidator: (input) => this.#commitValidator?.(input),
      ...(this.#hubLimits?.maxDeltaBytes !== undefined
        ? { maxDeltaBytes: this.#hubLimits.maxDeltaBytes }
        : {}),
      ...(this.#hubLimits?.maxPresenceBytes !== undefined
        ? { maxPresenceBytes: this.#hubLimits.maxPresenceBytes }
        : {}),
    });
  }

  async restart(
    schema: DriverSchema,
    schemaWindow?: readonly DriverSchema[],
  ): Promise<void> {
    this.#schema = schema;
    this.#serverSchema = toServerSchema(schema);
    this.#schemaWindow = schemaWindow?.map((version, index) =>
      compileSchema(index === 0 ? this.#serverSchema : toServerSchema(version)),
    );
    this.#storage = new SqliteServerStorage(this.#storage.db);
    await this.#storage.ensureSchema(compileSchema(this.#serverSchema));
    this.#hub = this.#createHub();
  }

  #resolveScopes(args: ResolveScopesArgs): ScopeMap | typeof RESOLVER_OUTAGE {
    if (this.#resolverFailing) {
      throw new Error('injected: resolveScopes failure');
    }
    // §7.3.3: an injected outage opts the request into lease authorization
    // (a signal, never a throw).
    if (this.#resolverOutage) return RESOLVER_OUTAGE;
    // Unset actors hold nothing — subscriptions revoke, writes deny.
    const allowed = this.#allowed.get(args.actorId) ?? {};
    // A segment download is answered for its requested values only (§3.2
    // step 3), so every download scenario checks that a limited answer
    // reaches the full answer's outcome. A requested `'*'` keeps the whole
    // map: the wildcard fence adds the other declared variables.
    const requested = args.requested;
    if (
      requested === undefined ||
      Object.keys(requested).some((key) => allowed[key]?.includes('*'))
    ) {
      return allowed;
    }
    return Object.fromEntries(
      Object.keys(requested)
        .filter((key) => allowed[key] !== undefined)
        .map((key) => [
          key,
          allowed[key]!.filter((value) => requested[key]!.includes(value)),
        ]),
    );
  }

  /** Storage with the optional idempotency-lookup fault (§6.3). */
  #wrapStorage(): ServerStorage {
    return {
      ensureSchema: (s, d) => this.#storage.ensureSchema(s, d),
      touchPartition: (p, at, epoch) =>
        this.#storage.touchPartition(p, at, epoch),
      rotatePartitionLogEpoch: (p, epoch, at) =>
        this.#storage.rotatePartitionLogEpoch(p, epoch, at),
      listPartitionRegistry: () => this.#storage.listPartitionRegistry(),
      listPartitions: () => this.#storage.listPartitions(),
      begin: async (p) => {
        const tx = await this.#storage.begin(p);
        // The admission read is where the push path observes the persisted
        // idempotency record, so that is where the fault injects.
        return new Proxy(tx, {
          get: (target, property) => {
            if (property === 'preparePushApply') {
              return async (
                ...args: Parameters<StorageTransaction['preparePushApply']>
              ) => {
                const prepared = await target.preparePushApply(...args);
                return {
                  ...prepared,
                  persisted: (clientCommitId: string) => {
                    if (this.#failNextIdempotencyLookup) {
                      this.#failNextIdempotencyLookup = false;
                      throw new SyncError(
                        'sync.idempotency_cache_miss',
                        'injected: unreadable idempotency record',
                      );
                    }
                    return prepared.persisted(clientCommitId);
                  },
                };
              };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      },
      getMaxCommitSeq: (p) => this.#storage.getMaxCommitSeq(p),
      getHorizonSeq: (p) => this.#storage.getHorizonSeq(p),
      getHorizons: (p) => this.#storage.getHorizons(p),
      readCheckpoints: (p) => this.#storage.readCheckpoints(p),
      declareCheckpoint: (p, n, v, at) =>
        this.#storage.declareCheckpoint(p, n, v, at),
      activateCheckpoint: (p, n, e, w, s, at) =>
        this.#storage.activateCheckpoint(p, n, e, w, s, at),
      claimCheckpoint: (p, n, v, at) =>
        this.#storage.claimCheckpoint(p, n, v, at),
      advanceCheckpoint: (p, n, e, w, r, at) =>
        this.#storage.advanceCheckpoint(p, n, e, w, r, at),
      sourceCoverageSeq: (p, t) => this.#storage.sourceCoverageSeq(p, t),
      hasSourceChangesAbove: (p, t, s) =>
        this.#storage.hasSourceChangesAbove(p, t, s),
      getPartitionLogEpoch: (p) => this.#storage.getPartitionLogEpoch(p),
      setHorizonSeq: (p, s) => this.#storage.setHorizonSeq(p, s),
      pruneCommitsThrough: (p, s) => this.#storage.pruneCommitsThrough(p, s),
      getCommitSeqBefore: (p, t) => this.#storage.getCommitSeqBefore(p, t),
      getRow: (p, t, r) => this.#storage.getRow(p, t, r),
      getPushResult: (p, c, id) => this.#storage.getPushResult(p, c, id),
      readLiveWindow: async (p, q) => {
        if (this.#failNextCommitRead) {
          this.#failNextCommitRead = false;
          throw new Error(`injected storage failure ${STORAGE_FAULT_SECRET}`);
        }
        if (this.#pruneDuringNextCommitRead) {
          this.#pruneDuringNextCommitRead = false;
          const logEpoch = await this.#storage.getPartitionLogEpoch(p);
          if (logEpoch === undefined) throw new Error('missing epoch');
          await this.#storage.pruneCommitsThrough(p, {
            logEpoch,
            throughSeq: q.throughSeq,
          });
        }
        return this.#storage.readLiveWindow(p, q);
      },
      latestScopedChangeSeq: (p, q) =>
        this.#storage.latestScopedChangeSeq(p, q),
      countScopedRows: (p, q) => this.#storage.countScopedRows(p, q),
      boundScopedRows: (p, q) => this.#storage.boundScopedRows(p, q),
      scanRows: (p, q) => this.#storage.scanRows(p, q),
      getClientRecord: (p, c) => this.#storage.getClientRecord(p, c),
      putClientRecord: (p, r, o) => this.#storage.putClientRecord(p, r, o),
      recordClientRoundFailure: (...args) =>
        this.#storage.recordClientRoundFailure(...args),
      advanceClientCursor: (...args) =>
        this.#storage.advanceClientCursor(...args),
      getActiveClientCursorFloor: (p, cutoff) =>
        this.#storage.getActiveClientCursorFloor(p, cutoff),
      listClientCursors: (p) => this.#storage.listClientCursors(p),
      readServeGate: (p, v) => this.#storage.readServeGate(p, v),
      // §5.9.4 blob reference index reads.
      listRowsReferencingBlob: (p, b) =>
        this.#storage.listRowsReferencingBlob(p, b),
      listReferencedBlobIds: (p) => this.#storage.listReferencedBlobIds(p),
      // §4.7 scope-value erasure.
      listScopeValueRows: (p, q) => this.#storage.listScopeValueRows(p, q),
      eraseScopeValueHistory: (p, q) =>
        this.#storage.eraseScopeValueHistory(p, q),
    };
  }

  #report(error: unknown): void {
    this.#reportedErrors.push(
      error instanceof Error ? error.message : String(error),
    );
  }

  #ctx(actorId: string): SyncRequestContext {
    return {
      sqliteImageBuilder: buildSqliteImage,
      onError: (error) => this.#report(error),
      partition: this.#partition,
      actorId,
      schema: this.#serverSchema,
      ...(this.#schemaWindow !== undefined
        ? { schemaWindow: this.#schemaWindow }
        : {}),
      storage: this.#wrapped,
      segments: this.#segments,
      blobs: this.#blobs,
      ...(this.#maxBlobBytes !== undefined
        ? { maxBlobBytes: this.#maxBlobBytes }
        : {}),
      // §5.10.2: the reference yjs-doc merger, kept out of core/server.
      crdtMergers: yjsCrdtMergers,
      resolveScopes: (args) => this.#resolveScopes(args),
      clock: () => this.#now.ms,
      limits: this.#limits,
      ...(this.#signedUrls !== undefined
        ? { signedUrls: this.#signedUrls }
        : {}),
      // §5.9.5/§5.9.3 blob presign: active only while the toggle is on.
      ...(this.#blobPresign
        ? {
            blobSignedUrls: this.#blobDownloadPresign,
            blobUploadUrls: this.#blobUploadPresign,
          }
        : {}),
      ...(this.#leases !== undefined ? { leases: this.#leases } : {}),
      // §6.7: pass the installed validators (undefined ⇒ feature off).
      ...(this.#validators !== undefined || this.#serverColumns !== undefined
        ? { validators: { ...this.#serverColumns, ...this.#validators } }
        : {}),
      ...(this.#commitValidator !== undefined
        ? { commitValidator: this.#commitValidator }
        : {}),
      realtime: {
        notifyCommit: async (partition, commit) => {
          const pending = this.#reversedNotifications;
          if (pending === undefined)
            return this.#hub.notifyCommit(partition, commit);
          pending.push({ partition, commit });
          if (pending.length < 2) return;
          this.#reversedNotifications = undefined;
          for (const notification of pending.reverse()) {
            await this.#hub.notifyCommit(
              notification.partition,
              notification.commit,
            );
          }
        },
      },
    };
  }

  holdSegmentPuts(): BuildHold {
    let waiting!: () => void;
    let release!: () => void;
    const hold = {
      waiting: () => {},
      released: new Promise<void>((resolve) => {
        release = resolve;
      }),
    };
    const held = new Promise<void>((resolve) => {
      waiting = resolve;
    });
    hold.waiting = waiting;
    this.#hold = hold;
    // The server paces KEEPALIVE frames with a timer (§1.6); fake
    // timers let the scenario elapse the 10 s interval.
    jest.useFakeTimers();
    return {
      waiting: held,
      elapseKeepalive: () => jest.advanceTimersByTime(10_000),
      release: () => {
        // Fake timers still pending (the next interval) end with the hold.
        jest.useRealTimers();
        this.#hold = undefined;
        release();
      },
    };
  }

  async handleSyncRequest(
    actorId: string,
    request: Uint8Array,
  ): Promise<BytesResult> {
    try {
      const bytes = await handleSyncRequest(request, this.#ctx(actorId));
      return { ok: true, bytes };
    } catch (error) {
      // The HTTP adapter's mapping: a non-catalog exception is reported and
      // answers `sync.internal_error` (§10.2).
      const sync = adapterSyncError(error, (e) => this.#report(e), 'sync');
      return { ok: false, error: toDriverError(sync) };
    }
  }

  async downloadSegment(
    actorId: string,
    segmentId: string,
    scopesHeaderJson: string,
  ): Promise<BytesResult> {
    try {
      const result = await handleSegmentDownload(this.#ctx(actorId), {
        segmentId,
        scopesHeader: scopesHeaderJson,
      });
      return { ok: true, bytes: result.bytes };
    } catch (error) {
      if (error instanceof SyncError) {
        return { ok: false, error: toDriverError(error) };
      }
      throw error;
    }
  }

  async uploadBlob(
    actorId: string,
    blobId: string,
    bytes: Uint8Array,
    mediaType?: string,
  ): Promise<{ ok: true } | { ok: false; error: DriverError }> {
    try {
      await handleBlobUpload(
        this.#ctx(actorId),
        blobId,
        new Request('http://driver/blobs', {
          method: 'PUT',
          body: bytes.slice(),
          headers: mediaType !== undefined ? { 'Content-Type': mediaType } : {},
        }),
      );
      return { ok: true };
    } catch (error) {
      if (error instanceof SyncError) {
        return { ok: false, error: toDriverError(error) };
      }
      throw error;
    }
  }

  async downloadBlob(
    actorId: string,
    blobId: string,
  ): Promise<BlobDownloadResult> {
    try {
      const result = await handleBlobDownload(this.#ctx(actorId), blobId);
      if ('url' in result) {
        // §5.9.5 always-issue: the server exited the egress path.
        return {
          ok: true,
          url: result.url,
          urlExpiresAtMs: result.urlExpiresAtMs,
        };
      }
      return {
        ok: true,
        bytes: new Uint8Array(await new Response(result.body).arrayBuffer()),
      };
    } catch (error) {
      if (error instanceof SyncError) {
        return { ok: false, error: toDriverError(error) };
      }
      throw error;
    }
  }

  /**
   * §5.9.5 CDN role: serve a presigned blob GET url exactly as the object host
   * would — parse the `blob-cdn://` url, enforce only the expiry (the token
   * bound blob+aud at issuance, §5.9.5), and return the stored bytes. No actor
   * identity, no re-authorization (the url is the entire grant).
   */
  async fetchBlobUrl(url: string): Promise<BytesResult> {
    try {
      const parsed = parseBlobUrl(url);
      if (parsed === undefined || parsed.op !== 'get') {
        throw new SyncError('blob.not_found', 'unknown blob url host (§5.9.5)');
      }
      if (parsed.exp <= this.#now.ms) {
        throw new SyncError('sync.forbidden', 'blob url expired (§5.9.5)');
      }
      const entry = await this.#blobs.get(parsed.partition, parsed.blobId);
      if (entry === undefined) {
        throw new SyncError('blob.not_found', 'unknown blob (§5.9.5)');
      }
      return { ok: true, bytes: entry.bytes };
    } catch (error) {
      if (error instanceof SyncError) {
        return { ok: false, error: toDriverError(error) };
      }
      throw error;
    }
  }

  /** §5.9.3 upload grant — host-auth'd + size-capped; mints a presigned PUT. */
  async uploadBlobGrant(
    actorId: string,
    blobId: string,
    byteLength: number,
    mediaType?: string,
  ): Promise<BlobUploadGrantResult> {
    try {
      const grant = await handleBlobUploadGrant(this.#ctx(actorId), {
        blobId,
        byteLength,
        ...(mediaType !== undefined ? { mediaType } : {}),
      });
      if (grant.url !== undefined) {
        return {
          ok: true,
          grant: {
            kind: 'url',
            url: grant.url,
            ...(grant.urlExpiresAtMs !== undefined
              ? { urlExpiresAtMs: grant.urlExpiresAtMs }
              : {}),
          },
        };
      }
      if (grant.present === true) {
        return { ok: true, grant: { kind: 'present' } };
      }
      return { ok: true, grant: { kind: 'none' } };
    } catch (error) {
      if (error instanceof SyncError) {
        return { ok: false, error: toDriverError(error) };
      }
      throw error;
    }
  }

  /**
   * §5.9.3 object-store PUT role: accept bytes at a presigned PUT url exactly
   * as the object host would — parse the url, enforce the expiry, and store
   * into the blob store so a later §5.9.6 existence check + download resolve.
   * No content-address recompute here (the store does not; integrity is the
   * reference-time check, §5.9.3).
   */
  async putBlobUrl(
    url: string,
    bytes: Uint8Array,
  ): Promise<{ ok: true } | { ok: false; error: DriverError }> {
    try {
      const parsed = parseBlobUrl(url);
      if (parsed === undefined || parsed.op !== 'put') {
        throw new SyncError('blob.not_found', 'unknown blob url host (§5.9.3)');
      }
      if (parsed.exp <= this.#now.ms) {
        throw new SyncError('sync.forbidden', 'blob url expired (§5.9.3)');
      }
      await this.#blobs.put(
        parsed.partition,
        parsed.blobId,
        bytes,
        this.#now.ms,
      );
      return { ok: true };
    } catch (error) {
      if (error instanceof SyncError) {
        return { ok: false, error: toDriverError(error) };
      }
      throw error;
    }
  }

  async setBlobPresign(enabled: boolean): Promise<void> {
    this.#blobPresign = enabled;
  }

  /**
   * The §5.4 CDN role for the native scheme: serve a signed URL exactly
   * as the URL host would — verify the `st` token against the stored
   * segment (MAC, expiry with the native ≤ 60 s skew, seg/sd/aud
   * claims), no actor identity, no scopes header. Content bytes are the
   * stored (uncompressed, content-addressed) object.
   */
  async fetchSegmentUrl(url: string): Promise<BytesResult> {
    try {
      if (this.#signedUrls === undefined) {
        throw new SyncError('sync.not_found', 'signed URLs not configured');
      }
      const parsed = new URL(url);
      if (!url.startsWith(`${SIGNED_URL_BASE}/`)) {
        throw new SyncError('sync.not_found', 'unknown URL host');
      }
      const segmentId = decodeURIComponent(
        parsed.pathname.slice(parsed.pathname.lastIndexOf('/') + 1),
      );
      const token = parsed.searchParams.get('st');
      if (token === null) {
        throw new SyncError('sync.forbidden', 'missing st token');
      }
      const entry = await this.#segments.get(segmentId);
      if (entry === undefined) {
        throw new SyncError('sync.not_found', 'unknown segment (§5.5)');
      }
      // The grant is the publication in this host's partition: identical
      // bytes published elsewhere are one content address but are not this
      // host's grant (§5.1, §5.4).
      await verifySegmentToken(SIGNED_URL_KEY, token, {
        segmentId,
        scopeDigest: entry.record.publications
          .filter((publication) => publication.partition === this.#partition)
          .map((publication) => publication.scopeDigest),
        audience: audienceFor(this.#partition),
        nowMs: this.#now.ms,
      });
      return { ok: true, bytes: entry.bytes };
    } catch (error) {
      if (error instanceof SyncError) {
        return { ok: false, error: toDriverError(error) };
      }
      throw error;
    }
  }

  async setSignedUrlTtlSeconds(ttlSeconds: number): Promise<void> {
    this.#signedUrlTtlSeconds = ttlSeconds;
  }

  async connectRealtime(
    actorId: string,
    clientId: string,
    sink: RealtimeSink,
  ): Promise<RealtimeConnectResult> {
    try {
      const session = await this.#hub.connect({
        partition: this.#partition,
        actorId,
        clientId,
        send: (data) => {
          if (typeof data === 'string') sink.onText(data);
          else return sink.onBinary(data);
        },
        closeSocket: () => sink.onClose?.(),
      });
      return {
        ok: true,
        connection: {
          send: (text) => session.handleMessage(text),
          sendBinary: (bytes) => session.handleBinary(bytes),
          close: () => session.close(),
        },
      };
    } catch (error) {
      if (error instanceof SyncError) {
        return { ok: false, error: toDriverError(error) };
      }
      throw error;
    }
  }

  async setAllowedScopes(
    actorId: string,
    allowed: DriverScopeMap,
  ): Promise<void> {
    this.#allowed.set(actorId, allowed as ScopeMap);
  }

  async refreshScopes(actorId: string): Promise<void> {
    await this.#hub.refreshScopes(this.#partition, actorId);
  }

  async installValidators(
    specs: readonly ValidatorInstallSpec[],
  ): Promise<void> {
    if (specs.length === 0) {
      this.#validators = undefined;
      return;
    }
    const registry: Record<string, Validator> = {};
    for (const spec of specs) {
      registry[spec.table] = compileValidatorRule(spec);
    }
    this.#validators = registry;
  }

  async installServerColumns(
    specs: readonly ServerColumnsInstallSpec[],
  ): Promise<void> {
    this.#serverColumns =
      specs.length === 0
        ? undefined
        : Object.fromEntries(
            specs.map(({ table, actorLabel, scope }) => [
              table,
              ({ row, stored }, { actorId }) => ({
                [actorLabel]: `actor:${actorId}`,
                ...(stored === undefined
                  ? {
                      [scope.column]: `${scope.prefix}${String(row?.[scope.from])}`,
                    }
                  : {}),
              }),
            ]),
          );
  }

  async installCommitValidator(
    spec?: CommitValidatorInstallSpec,
  ): Promise<void> {
    this.#commitValidator =
      spec === undefined ? undefined : compileCommitValidatorRule(spec);
  }

  async rescope(
    actorId: string,
    table: string,
    values: DriverRow,
  ): Promise<
    { readonly ok: true } | { readonly ok: false; readonly error: DriverError }
  > {
    const input: Record<string, RowValue> = Object.create(null);
    for (const [column, value] of Object.entries(values)) {
      input[column] =
        value === null
          ? null
          : typeof value === 'object'
            ? hexToBytes(value.$bytes)
            : value;
    }
    const operationId = 'conformance-rescope';
    type RescopeInput = {
      readonly table: string;
      readonly values: Readonly<Record<string, RowValue>>;
    };
    const command = registerRemoteCommand<RescopeInput>(
      remoteCommand<RescopeInput>(operationId),
      {
        authorize: () => true,
        run: (_context, commandInput) => [
          {
            table: commandInput.table,
            op: 'rescope',
            values: commandInput.values,
          },
        ],
      },
    );
    this.#rescopeRequestId += 1;
    try {
      const response = decodeRemoteOperationResponse(
        await handleRemoteOperation(
          encodeRemoteOperationRequest({
            revision: 1,
            kind: 'command',
            clientId: 'conformance-rescope',
            operationId,
            requestId: `rescope-${this.#rescopeRequestId}`,
            params: { table, values: input },
          }),
          this.#ctx(actorId),
          new RemoteOperationRegistry([command]),
        ),
      );
      if (response.kind === 'error') {
        return { ok: false, error: response };
      }
      if (response.kind !== 'command' || response.status === 'rejected') {
        return {
          ok: false,
          error: {
            code: 'operation.execution_failed',
            message: 'rescope command did not apply',
          },
        };
      }
      return { ok: true };
    } catch (error) {
      if (error instanceof SyncError) {
        return { ok: false, error: toDriverError(error) };
      }
      return {
        ok: false,
        error: {
          code: 'operation.execution_failed',
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  async setResolverFailing(failing: boolean): Promise<void> {
    this.#resolverFailing = failing;
  }

  async declareBackfillCheckpoint(name: string): Promise<void> {
    const schema = compileSchema(toServerSchema(this.#schema));
    await this.#storage.ensureSchema(schema);
    await this.#storage.declareCheckpoint(
      this.#partition,
      name,
      schema.version,
      this.#now.ms,
    );
  }

  async setResolverOutage(outage: boolean): Promise<void> {
    this.#resolverOutage = outage;
  }

  async revokeLease(leaseId: string): Promise<void> {
    if (this.#leases === undefined) {
      throw new Error('revokeLease requires a leases-enabled server');
    }
    await this.#leases.store.revoke(this.#partition, leaseId);
  }

  async advanceClock(ms: number): Promise<void> {
    this.#now.ms += ms;
  }

  async nowMs(): Promise<number> {
    return this.#now.ms;
  }

  async captureBackup(): Promise<void> {
    if (!(this.#storage.db instanceof BunSqliteDatabase)) {
      throw new Error('backup simulation requires the Bun SQLite adapter');
    }
    this.#backup = this.#storage.db.serialize();
  }

  async restoreBackup(): Promise<void> {
    if (this.#backup === undefined) {
      throw new Error('captureBackup must run before restoreBackup');
    }
    const restored = new SqliteServerStorage(
      BunSqliteDatabase.deserialize(this.#backup),
    );
    await restored.rotatePartitionLogEpoch(
      this.#partition,
      `restored-${this.#now.ms}`,
      this.#now.ms,
    );
    this.#storage.db.close();
    this.#storage = restored;
  }

  async reopenAsVersion3Database(): Promise<void> {
    const db = this.#storage.db;
    db.exec(`UPDATE sync_changes SET row_version=NULL WHERE op=2;
      DROP TABLE sync_push_watermarks;
      DROP INDEX IF EXISTS sync_change_scopes_by_key;
      ALTER TABLE sync_partitions DROP COLUMN delete_floor;
      ALTER TABLE sync_push_results DROP COLUMN outbox_id;
      ALTER TABLE sync_push_results DROP COLUMN client_seq;
      ALTER TABLE sync_clients DROP COLUMN units;
      ALTER TABLE sync_clients DROP COLUMN registration_digest;
      ALTER TABLE sync_clients DROP COLUMN catching_up;
      ALTER TABLE sync_clients ADD COLUMN subscriptions TEXT;`);
    this.#storage = new SqliteServerStorage(db);
  }

  async prune(retention?: RetentionOptions): Promise<number> {
    return pruneCommitLog({
      storage: this.#wrapped,
      partition: this.#partition,
      nowMs: this.#now.ms,
      ...(retention !== undefined ? { retention } : {}),
    });
  }

  async eraseScopeValue(
    variable: string,
    value: string,
    maxRows: number,
  ): Promise<void> {
    const ctx = this.#ctx('syncular.erase');
    const options = { partition: this.#partition, variable, value, maxRows };
    while (!(await eraseScopeValue(ctx, options)).done) {}
  }

  async getMaxCommitSeq(): Promise<number> {
    return this.#storage.getMaxCommitSeq(this.#partition);
  }

  async getHorizonSeq(): Promise<number> {
    return this.#storage.getHorizonSeq(this.#partition);
  }

  async idempotencyState() {
    const results = this.#storage.db
      .query(
        'SELECT client_id, client_commit_id, outbox_id, client_seq FROM sync_push_results WHERE partition=? ORDER BY client_id, client_commit_id',
      )
      .all(this.#partition)
      .map((row) => ({
        clientId: String(row.client_id),
        clientCommitId: String(row.client_commit_id),
        ...(row.outbox_id !== null ? { outboxId: String(row.outbox_id) } : {}),
        ...(row.client_seq !== null
          ? { clientSeq: Number(row.client_seq) }
          : {}),
      }));
    const watermarks = this.#storage.db
      .query(
        'SELECT client_id, outbox_id, through_seq FROM sync_push_watermarks WHERE partition=? ORDER BY client_id, outbox_id',
      )
      .all(this.#partition)
      .map((row) => ({
        clientId: String(row.client_id),
        outboxId: String(row.outbox_id),
        throughSeq: Number(row.through_seq),
      }));
    return { results, watermarks };
  }

  async listClients(): Promise<readonly DriverAdminClient[]> {
    const admin = new SyncularAdmin({
      storage: this.#storage,
      schema: this.#serverSchema,
      segments: this.#segments,
      clock: () => this.#now.ms,
    });
    const { clients } = await admin.listClients(this.#partition);
    return clients.map((client) => ({
      clientId: client.clientId,
      actorId: client.actorId,
      cursor: client.cursor,
      units: client.units,
      ...(client.lastRoundAtMs !== undefined
        ? { lastRoundAtMs: client.lastRoundAtMs }
        : {}),
      ...(client.lastErrorCode !== undefined
        ? { lastErrorCode: client.lastErrorCode }
        : {}),
      ...(client.consecutiveFailures !== undefined
        ? { consecutiveFailures: client.consecutiveFailures }
        : {}),
    }));
  }

  async readRows(table: string): Promise<ServerRowState[]> {
    return readServerRows(
      this.#storage.db,
      this.#schema,
      this.#partition,
      table,
    );
  }

  async pruneDuringNextCommitRead(): Promise<void> {
    this.#pruneDuringNextCommitRead = true;
  }

  async reverseNextCommitNotifications(): Promise<void> {
    this.#reversedNotifications = [];
  }

  async failNextIdempotencyLookup(): Promise<void> {
    this.#failNextIdempotencyLookup = true;
  }

  async failNextCommitRead(): Promise<void> {
    this.#failNextCommitRead = true;
  }

  async reportedErrors(): Promise<readonly string[]> {
    return [...this.#reportedErrors];
  }

  async close(): Promise<void> {
    this.#storage.db.close();
  }
}

/** §12.3: the attach upload reaches `target` through its request handler. */
export function remoteTransport(
  target: ServerInstance,
  actorId: string,
  faults?: { readonly loseResponseOfCommit?: number },
): (request: Uint8Array) => Promise<Uint8Array> {
  let commits = 0;
  return async (request) => {
    const commit = decodeMessage(request).frames.some(
      (frame) => frame.type === 'PUSH_COMMIT',
    )
      ? commits++
      : -1;
    const result = await target.handleSyncRequest(actorId, request);
    if (!result.ok) {
      throw new SyncError(result.error.code, result.error.message);
    }
    if (commit !== -1 && commit === faults?.loseResponseOfCommit) {
      throw new TransportFault('injected: attach response lost');
    }
    return result.bytes;
  };
}

async function attachOutcome(run: () => Promise<void>): Promise<AttachResult> {
  try {
    await run();
    return { ok: true };
  } catch (error) {
    if (error instanceof LocalAuthorityAttachError) {
      return { ok: false, code: error.code, details: error.details };
    }
    if (error instanceof SyncError) return { ok: false, code: error.code };
    if (error instanceof TransportFault) {
      return { ok: false, code: 'sync.transport_failed' };
    }
    throw error;
  }
}

/**
 * §12 local authority behind the driver seam. One in-memory database outlives
 * `restart`, which reopens the authority the way a process restart does.
 */
class TsLocalAuthorityInstance implements LocalAuthorityInstance {
  readonly #database: SqliteDatabase = new BunSqliteDatabase(':memory:');
  readonly #nowMs: number;
  #schema: DriverSchema;
  #authority: LocalAuthority | undefined;

  constructor(schema: DriverSchema, nowMs: number) {
    this.#schema = schema;
    this.#nowMs = nowMs;
  }

  get #open(): LocalAuthority {
    if (this.#authority === undefined) throw new Error('authority not open');
    return this.#authority;
  }

  async restart(schema: DriverSchema): Promise<void> {
    this.#schema = schema;
    this.#authority = await openLocalAuthority({
      database: this.#database,
      schema: toServerSchema(schema),
      crdtMergers: yjsCrdtMergers,
      sqliteImageBuilder: buildSqliteImage,
      clock: () => this.#nowMs,
    });
  }

  async state(): Promise<'local' | 'attaching' | 'attached'> {
    return this.#open.state;
  }

  async handleSyncRequest(
    _actorId: string,
    request: Uint8Array,
  ): Promise<BytesResult> {
    try {
      return { ok: true, bytes: await this.#open.sync(request) };
    } catch (error) {
      return {
        ok: false,
        error: toDriverError(adapterSyncError(error, undefined, 'sync')),
      };
    }
  }

  async downloadSegment(
    _actorId: string,
    segmentId: string,
    scopesHeaderJson: string,
  ): Promise<BytesResult> {
    try {
      const bytes = await this.#open.downloadSegment({
        segmentId,
        requestedScopesJson: scopesHeaderJson,
      });
      return { ok: true, bytes };
    } catch (error) {
      if (error instanceof SyncError) {
        return { ok: false, error: toDriverError(error) };
      }
      throw error;
    }
  }

  async connectRealtime(): Promise<RealtimeConnectResult> {
    throw new Error('a local authority has no realtime channel (§12.2)');
  }

  /** §12.2: every scope value is granted to the one local actor. */
  async setAllowedScopes(): Promise<void> {}

  async readRows(table: string): Promise<ServerRowState[]> {
    return readServerRows(this.#database, this.#schema, 'local', table);
  }

  async attach(
    target: ServerInstance,
    actorId: string,
    faults?: { readonly loseResponseOfCommit?: number },
  ): Promise<AttachResult> {
    return attachOutcome(() =>
      this.#open.attach(remoteTransport(target, actorId, faults)),
    );
  }

  async abandonAttach(
    target: ServerInstance,
    actorId: string,
    faults?: { readonly loseResponseOfCommit?: number },
  ): Promise<AttachResult> {
    return attachOutcome(() =>
      this.#open.abandonAttach(remoteTransport(target, actorId, faults)),
    );
  }

  async close(): Promise<void> {
    this.#database.close();
  }
}

export const tsServerDriver: ServerDriver = {
  name: 'ts-server',
  capabilities: [
    'backup-restore',
    'idempotency-fault',
    'idempotency-state',
    'version3-database',
    'storage-fault',
    'concurrent-storage-faults',
    'signed-urls',
    'blobs',
    'blob-presign',
    'crdt',
    'leases',
    'validators',
    'commit-validators',
    'server-columns',
    'backfill-checkpoints',
    'erasure',
    'local-authority',
    'realtime',
    'scope-authorization',
    'multi-actor',
    'segment-refs',
    'build-keepalive',
    'sqlite-image',
    'schema-window',
    'server-limits',
    'live-byte-budget',
  ],
  async create(options: ServerCreateOptions): Promise<ServerInstance> {
    return new TsServerInstance(options);
  },
  async createLocalAuthority(options) {
    const instance = new TsLocalAuthorityInstance(
      options.schema,
      options.nowMs,
    );
    await instance.restart(options.schema);
    return instance;
  },
};
