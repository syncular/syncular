import { definedObject } from '@syncular/core';
import {
  BLOB_COMMIT_REFS,
  type BlobRef,
  type BlobTransport,
  type CachedBlob,
  clearPendingUpload,
  computeBlobId,
  enforceBlobCacheCap,
  getCachedBlob,
  listPendingUploads,
  parseBlobRef,
  putCachedBlob,
  recordPendingUpload,
  schemaHasBlobs,
} from './blob';
import type { SyncClientConfig } from './client-types';
import type { ClientDatabase } from './database';
import { ClientSyncError, invalidRequest, localStateCorrupt } from './errors';
import { listOutbox, type OutboxCommit } from './outbox';
import { type CompiledClientSchema } from './schema';
import type { TransportContext } from './transport';

/** §5.4/§5.9.5: an expired signed URL needs a fresh grant. */
export function refuseExpired(
  expiresAtMs: number | undefined,
  now: () => number,
  message: string,
): void {
  if (expiresAtMs !== undefined && expiresAtMs <= now())
    throw new ClientSyncError('sync.segment_expired', message, true);
}

export function createClientBlobs(
  db: ClientDatabase,
  schema: CompiledClientSchema,
  config: Pick<SyncClientConfig, 'blobs' | 'limits' | 'outboxControl'>,
  now: () => number,
  transportContext: () => TransportContext,
) {
  const hasBlobs = schemaHasBlobs(schema);

  async function stage(
    owned: Uint8Array,
    options?: { readonly mediaType?: string; readonly name?: string },
  ): Promise<BlobRef> {
    blobTransport();
    const blobId = await computeBlobId(owned);
    const nowMs = now();
    db.transaction(() => {
      putCachedBlob(db, blobId, owned, nowMs, options?.mediaType);
      recordPendingUpload(db, blobId, nowMs, options?.mediaType);
    });
    trimCache();
    return definedObject({
      blobId,
      byteLength: owned.length,
      mediaType: options?.mediaType,
      name: options?.name,
    });
  }

  async function fetch(
    blobIdOrRef: string,
    requireTransport: () => void,
  ): Promise<CachedBlob> {
    // A BlobRef declares the size that caps the download (§5.9.5); a bare
    // blobId declares none.
    const ref = blobIdOrRef.startsWith('sha256:')
      ? undefined
      : parseBlobRef(blobIdOrRef);
    const blobId = ref?.blobId ?? blobIdOrRef;
    const cached = getCachedBlob(db, blobId);
    if (cached !== undefined) return cached;
    const transport = blobTransport();
    // §5.9.5: the authorized endpoint serves bytes inline OR (always-issue,
    // presign configured) a signed url the client fetches directly. On a url
    // arm the client MUST NOT attach host auth and MUST NOT fall through:
    // failure => re-request, the caller's next fetchBlob mints a fresh url.
    requireTransport();
    const response = await transport.download(
      blobId,
      ref?.byteLength,
      transportContext(),
    );
    let bytes: Uint8Array;
    if (response.kind === 'url') {
      if (transport.fetchUrl === undefined) {
        throw invalidRequest('blob transport has no URL fetcher');
      }
      // §5.9.5: re-requesting the URL recovers.
      refuseExpired(
        response.urlExpiresAtMs,
        now,
        'blob url expired before fetch',
      );
      bytes = await transport.fetchUrl(response.url, ref?.byteLength);
    } else {
      bytes = response.bytes;
    }
    // §5.9.5 inherits §5.1: the declared size caps the body and the content
    // address must match. On the url path either failure invalidates the
    // fetch (no fall-through); the next fetchBlob re-requests the endpoint.
    if (bytes.byteLength > (ref?.byteLength ?? bytes.byteLength)) {
      throw invalidRequest('blob exceeds its byteLength');
    }
    if ((await computeBlobId(bytes)) !== blobId) {
      throw invalidRequest('blob content address mismatch');
    }
    putCachedBlob(db, blobId, bytes, now());
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    trimCache();
    const stored = getCachedBlob(db, blobId);
    if (stored === undefined) {
      throw invalidRequest('blob cache write failed');
    }
    return stored;
  }

  function blobTransport(): NonNullable<SyncClientConfig['blobs']> {
    const transport = config.blobs;
    if (!transport) throw invalidRequest('blob transport required');
    return transport;
  }

  /** §5.9.7 B1: trim the blob cache to the configured cap (no-op if unset). */
  function trimCache(): void {
    const cap = config.limits?.blobCacheMaxBytes;
    if (cap === undefined) return;
    enforceBlobCacheCap(db, schema, cap);
  }

  /** Returns the ids of the commits a refused upload dropped (§5.9.7). */
  async function flush(
    dropCommit: (commit: OutboxCommit, message: string, code: string) => void,
    signal: AbortSignal | undefined,
    prefix?: number,
  ): Promise<ReadonlySet<string>> {
    const refused = new Set<string>();
    const transport = config.blobs;
    if (transport === undefined || !hasBlobs) return refused;
    // §8.8: a `through` round uploads only the blobs its prefix references.
    const only =
      prefix !== undefined && config.outboxControl!.blobs(db, prefix);
    for (const pending of listPendingUploads(db)) {
      if (only && !only.has(pending.blobId)) continue;
      const cached = getCachedBlob(db, pending.blobId);
      if (
        cached === undefined ||
        !(cached.bytes instanceof Uint8Array) ||
        !Number.isSafeInteger(cached.byteLength) ||
        cached.byteLength !== cached.bytes.byteLength ||
        (await computeBlobId(cached.bytes)) !== pending.blobId
      ) {
        throw localStateCorrupt(
          'Pending blob upload body is missing or corrupt',
        );
      }
      try {
        await uploadOne(
          transport,
          pending.blobId,
          cached.bytes,
          pending.mediaType,
          signal,
        );
      } catch (error) {
        // §5.9.7: a non-retryable server refusal is this body's final
        // outcome. Retryable refusals and transport failures fail the round.
        // A failure without a server code (`sync.transport_failed`: no
        // response, or a response without a JSON error body) is not one.
        if (
          !(error instanceof Error) ||
          !('code' in error) ||
          typeof error.code !== 'string' ||
          error.code === 'sync.transport_failed' ||
          !('retryable' in error) ||
          error.retryable !== false
        )
          throw error;
        const referencing = new Set(
          db
            .query(
              `SELECT commit_id FROM ${BLOB_COMMIT_REFS} WHERE blob_id=?`,
              [pending.blobId],
            )
            .map((row) => row.commit_id),
        );
        // §8.8: only a commit the gate lets this round push takes the
        // refusal. A held commit keeps the body queued and meets the
        // refusal when a round pushes it.
        let held = false;
        for (const commit of listOutbox(db)) {
          if (!referencing.has(commit.clientCommitId)) continue;
          if (prefix !== undefined && commit.seq > prefix) held = true;
          else {
            dropCommit(commit, error.message, error.code);
            refused.add(commit.clientCommitId);
          }
        }
        if (!held) clearPendingUpload(db, pending.blobId);
        continue;
      }
      clearPendingUpload(db, pending.blobId);
    }
    return refused;
  }

  /**
   * §5.9.3: upload one blob, preferring the presigned direct-to-storage grant
   * when the transport supports it, else streaming through the direct endpoint
   * (capability, not fallback). A `url` grant PUTs direct with no host auth; on
   * a grant PUT failure the client streams through the direct endpoint — a
   * *different, host-authenticated capability*, not a fall-through of the
   * grant's authority (the direct endpoint was always the other path, B4).
   */
  async function uploadOne(
    transport: BlobTransport,
    blobId: string,
    bytes: Uint8Array,
    mediaType: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (
      transport.uploadGrant !== undefined &&
      transport.uploadToUrl !== undefined
    ) {
      const grant = await transport.uploadGrant(
        blobId,
        bytes.length,
        mediaType,
        signal,
        transportContext(),
      );
      if (grant.kind === 'present') return; // idempotent §5.9.3 — no PUT needed
      if (grant.kind === 'url') {
        if (
          grant.urlExpiresAtMs === undefined ||
          grant.urlExpiresAtMs > now()
        ) {
          try {
            await transport.uploadToUrl(
              blobId,
              grant.url,
              bytes,
              mediaType,
              signal,
            );
            return;
          } catch {
            // Grant PUT failed — stream through the direct endpoint below.
          }
        }
      }
      // grant.kind === 'none' (no presign store) or a failed/expired grant:
      // stream through the direct host-authenticated endpoint.
    }
    await transport.upload(
      blobId,
      bytes,
      mediaType,
      signal,
      transportContext(),
    );
  }
  return { hasBlobs, stage, fetch, flush };
}
