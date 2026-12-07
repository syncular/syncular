/**
 * `handleBlobDownload` (SPEC.md §5.9.5): the row-derived authorization gate,
 * streamed inline delivery, and the additive delegated-presign issuance — a
 * signed URL is minted ONLY after the authorization check passes, never as a
 * bearer capability from the blobId alone. `handleBlobUpload` (§5.9.3): the
 * size cap holds before and while the body is read.
 */
import { describe, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { encodeRow } from '@syncular/core';
import {
  type BlobStore,
  blobIdFor,
  compileSchema,
  handleBlobDownload,
  handleBlobUpload,
  handleBlobUploadGrant,
  MemoryBlobStore,
  PostgresServerStorage,
  S3BlobStore,
  type ServerStorage,
  type ServerSchema,
  SqliteServerStorage,
  type SyncRequestContext,
  type SyncularServerEvent,
  SyncError,
  s3PresignedBlobUrls,
} from '@syncular/server';
import { pgliteExecutor } from '@syncular/server/pglite';
import { startS3Stub } from './s3-stub';

const PARTITION = 'part-1';
const NOW = 1_750_000_000_000;

const SCHEMA: ServerSchema = {
  version: 1,
  tables: [
    {
      name: 'tasks',
      primaryKey: 'id',
      scopes: ['project:{project_id}'],
      columns: [
        { name: 'id', type: 'string', nullable: false },
        { name: 'project_id', type: 'string', nullable: false },
        { name: 'attachment', type: 'blob_ref', nullable: true },
      ],
    },
  ],
};

async function seedReferencedBlob(
  storage: SqliteServerStorage,
  blobId: string,
  scopeValue: string,
): Promise<void> {
  await storage.ensureSchema(compileSchema(SCHEMA));
  const tx = await storage.begin(PARTITION);
  if (tx.setBlobRefs === undefined) throw new Error('no setBlobRefs');
  // The reference index carries the row's stored scopes for the §3.4 check.
  const columns = SCHEMA.tables[0]?.columns ?? [];
  await tx.upsertRow('tasks', {
    rowId: 'row-1',
    serverVersion: 1,
    scopes: { project_id: scopeValue },
    payload: encodeRow(columns, ['row-1', scopeValue, null]),
  });
  await tx.setBlobRefs('tasks', 'row-1', [blobId]);
  await tx.commit();
}

function baseCtx(
  storage: ServerStorage,
  blobs: BlobStore,
  overrides?: Partial<SyncRequestContext>,
): SyncRequestContext {
  return {
    partition: PARTITION,
    actorId: 'actor-1',
    schema: SCHEMA,
    storage,
    // segments is required on the config but unused by the download path.
    segments: undefined as never,
    blobs,
    resolveScopes: () => ({ project_id: ['p1'] }),
    clock: () => NOW,
    ...overrides,
  };
}

describe('handleBlobDownload authorization (§5.9.5)', () => {
  test('only authorized downloads can distinguish missing blobs', async () => {
    const storage = new SqliteServerStorage();
    const blobs = new MemoryBlobStore();
    const bytes = new Uint8Array([1]);
    const present = await blobIdFor(bytes);
    const missing = await blobIdFor(new Uint8Array([2]));
    await blobs.put(PARTITION, present, bytes, NOW);
    const forbidden = { code: 'blob.forbidden', httpStatus: 403 };
    const download = (
      blobId: string,
      overrides?: Partial<SyncRequestContext>,
    ) => handleBlobDownload(baseCtx(storage, blobs, overrides), blobId);

    await expect(download(present)).rejects.toMatchObject(forbidden);
    await expect(download(missing)).rejects.toMatchObject(forbidden);
    await seedReferencedBlob(storage, missing, 'p1');
    await expect(
      download(missing, { resolveScopes: () => ({}) }),
    ).rejects.toMatchObject(forbidden);
    await expect(download(missing)).rejects.toMatchObject({
      code: 'blob.not_found',
      httpStatus: 404,
    });
    await expect(
      download(missing, {
        blobSignedUrls: {
          presign() {
            throw new Error('an absent object must not be signed');
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'blob.not_found', httpStatus: 404 });
  });

  test('a throwing resolver denies the download and emits its failure', async () => {
    const storage = new SqliteServerStorage();
    const blobs = new MemoryBlobStore();
    const bytes = new Uint8Array([3]);
    const blobId = await blobIdFor(bytes);
    await blobs.put(PARTITION, blobId, bytes, NOW);
    await seedReferencedBlob(storage, blobId, 'p1');

    for (const error of [
      new Error('resolver offline'),
      new SyncError('sync.invalid_request'),
    ]) {
      const events: SyncularServerEvent[] = [];
      const ctx = baseCtx(storage, blobs, {
        resolveScopes() {
          throw error;
        },
        events: {
          emit: (event) => {
            events.push(event);
          },
        },
      });
      await expect(handleBlobDownload(ctx, blobId)).rejects.toMatchObject({
        code: 'blob.forbidden',
        httpStatus: 403,
      });
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'scopes.resolve_failed',
          phase: 'blob-download',
          message: error.message,
        }),
      );
    }
  });

  test('serves bytes when a referencing row authorizes the actor', async () => {
    const storage = new SqliteServerStorage();
    const blobs = new MemoryBlobStore();
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const blobId = await blobIdFor(bytes);
    await blobs.put(PARTITION, blobId, bytes, NOW, 'image/png');
    await seedReferencedBlob(storage, blobId, 'p1');

    const result = await handleBlobDownload(baseCtx(storage, blobs), blobId);
    if ('url' in result) throw new Error('expected inline delivery');
    expect(result.byteLength).toBe(bytes.length);
    expect(
      new Uint8Array(await new Response(result.body).arrayBuffer()),
    ).toEqual(bytes);
    // §5.9.5: inline bytes carry the stored media type, never sniffed.
    expect(result.headers['Content-Type']).toBe('image/png');
    expect(result.headers['X-Content-Type-Options']).toBe('nosniff');
    expect(result.headers.Vary).toBe('Authorization');
    expect(await storage.listPartitionRegistry()).toEqual([
      {
        partition: PARTITION,
        logEpoch: expect.any(String),
        epochRequired: false,
        lastAuthenticatedAtMs: NOW,
      },
    ]);
  });

  test('authorizes under the authentication context of the request (§1.1)', async () => {
    const storage = new SqliteServerStorage();
    const blobs = new MemoryBlobStore();
    const bytes = new Uint8Array([7, 8, 9]);
    const blobId = await blobIdFor(bytes);
    await blobs.put(PARTITION, blobId, bytes, NOW);
    await seedReferencedBlob(storage, blobId, 'pa');
    const seen: (string | undefined)[] = [];
    const resolveScopes = ({ context }: { context?: string }) => {
      seen.push(context);
      return { project_id: [context === 'facility:a' ? 'pa' : 'pb'] };
    };
    const served = await handleBlobDownload(
      baseCtx(storage, blobs, { resolveScopes, context: 'facility:a' }),
      blobId,
    );
    if ('url' in served) throw new Error('expected inline delivery');
    await served.body.cancel();
    await expect(
      handleBlobDownload(
        baseCtx(storage, blobs, { resolveScopes, context: 'facility:b' }),
        blobId,
      ),
    ).rejects.toMatchObject({ code: 'blob.forbidden' });
    expect(seen).toEqual(['facility:a', 'facility:b']);
  });

  test('serves JSON and untyped blobs as octet-stream', async () => {
    for (const mediaType of ['application/json; charset=utf-8', undefined]) {
      const storage = new SqliteServerStorage();
      const blobs = new MemoryBlobStore();
      const bytes = new TextEncoder().encode('{"url":"https://x.test/"}');
      const blobId = await blobIdFor(bytes);
      await blobs.put(PARTITION, blobId, bytes, NOW, mediaType);
      await seedReferencedBlob(storage, blobId, 'p1');
      const result = await handleBlobDownload(baseCtx(storage, blobs), blobId);
      // A JSON body is reserved for the signed-URL envelope (§5.9.5).
      expect(result.headers['Content-Type']).toBe('application/octet-stream');
    }
  });

  test('denies (403) when no referencing row is authorized', async () => {
    const storage = new SqliteServerStorage();
    const blobs = new MemoryBlobStore();
    const bytes = new Uint8Array([5, 6]);
    const blobId = await blobIdFor(bytes);
    await blobs.put(PARTITION, blobId, bytes, NOW);
    // The only referencing row is in project p2; the actor holds only p1.
    await seedReferencedBlob(storage, blobId, 'p2');

    await expect(
      handleBlobDownload(baseCtx(storage, blobs), blobId),
    ).rejects.toThrow(/no referencing row/);
  });

  test('reads no blob byte before authorization passes', async () => {
    const storage = new SqliteServerStorage();
    const inner = new MemoryBlobStore();
    const bytes = new Uint8Array([5, 6, 7]);
    const blobId = await blobIdFor(bytes);
    await inner.put(PARTITION, blobId, bytes, NOW);
    await seedReferencedBlob(storage, blobId, 'p2');
    const reads: string[] = [];
    const blobs: BlobStore = {
      put: (...args) => inner.put(...args),
      has: (...args) => inner.has(...args),
      get: (partition, id) => {
        reads.push('get');
        return inner.get(partition, id);
      },
      open: async (partition, id) => {
        reads.push('open');
        const entry = await inner.get(partition, id);
        return entry === undefined
          ? undefined
          : {
              record: entry.record,
              body:
                new Response(entry.bytes.slice()).body ?? new ReadableStream(),
              byteLength: entry.bytes.length,
            };
      },
      sweepOrphans: (...args) => inner.sweepOrphans(...args),
      delete: (...args) => inner.delete(...args),
    };
    await expect(
      handleBlobDownload(baseCtx(storage, blobs), blobId),
    ).rejects.toThrow(/no referencing row/);
    expect(reads).toEqual([]);
    // The authorized actor streams through `open`, never `get`.
    const result = await handleBlobDownload(
      baseCtx(storage, blobs, {
        resolveScopes: () => ({ project_id: ['p2'] }),
      }),
      blobId,
    );
    if ('url' in result) throw new Error('expected inline delivery');
    expect(reads).toEqual(['open']);
    expect(
      new Uint8Array(await new Response(result.body).arrayBuffer()),
    ).toEqual(bytes);
  });
});

/** Writes stay with the workspace; the sieve scope only reads. */
const READ_SCOPE_SCHEMA: ServerSchema = {
  version: 1,
  tables: [
    {
      name: 'documents',
      primaryKey: 'id',
      scopes: ['workspace:{workspace_id}', 'sieve-read:{sieve_id}'],
      writeScopeVariables: ['workspace_id'],
      columns: [
        { name: 'id', type: 'string', nullable: false },
        { name: 'workspace_id', type: 'string', nullable: false },
        { name: 'sieve_id', type: 'string', nullable: true },
        { name: 'file', type: 'blob_ref', nullable: true },
      ],
    },
  ],
};

for (const backend of ['SQLite', 'PostgreSQL/PGlite'] as const) {
  test(`${backend}: a read-only scope downloads the blobs of rows it pulls (§5.9.5)`, async () => {
    const pg = backend === 'SQLite' ? undefined : await PGlite.create();
    const storage =
      pg === undefined
        ? new SqliteServerStorage()
        : new PostgresServerStorage(pgliteExecutor(pg));
    const blobs = new MemoryBlobStore();
    const bytes = new Uint8Array([3, 1, 4]);
    const blobId = await blobIdFor(bytes);
    await blobs.put(PARTITION, blobId, bytes, NOW);
    await storage.ensureSchema(compileSchema(READ_SCOPE_SCHEMA));
    const tx = await storage.begin(PARTITION);
    if (tx.setBlobRefs === undefined) throw new Error('no setBlobRefs');
    await tx.upsertRow('documents', {
      rowId: 'doc-1',
      serverVersion: 1,
      scopes: { workspace_id: 'private-host', sieve_id: 'host' },
      payload: encodeRow(READ_SCOPE_SCHEMA.tables[0]!.columns, [
        'doc-1',
        'private-host',
        'host',
        null,
      ]),
    });
    await tx.setBlobRefs('documents', 'doc-1', [blobId]);
    await tx.commit();
    const download = (allowed: Record<string, string[]>) =>
      handleBlobDownload(
        baseCtx(storage, blobs, {
          schema: READ_SCOPE_SCHEMA,
          resolveScopes: () => allowed,
        }),
        blobId,
      );

    const served = await download({ sieve_id: ['host'] });
    if ('url' in served) throw new Error('expected inline delivery');
    expect(
      new Uint8Array(await new Response(served.body).arrayBuffer()),
    ).toEqual(bytes);
    // Revoked: the reader holds another sieve value only.
    await expect(download({ sieve_id: ['other'] })).rejects.toMatchObject({
      code: 'blob.forbidden',
    });
    // §3.2 wildcard fence: a workspace '*' grant never lifts the sieve list,
    // so a pull would not deliver the row and the download is denied too.
    await expect(
      download({ workspace_id: ['*'], sieve_id: ['other'] }),
    ).rejects.toMatchObject({ code: 'blob.forbidden' });
    const owner = await download({ workspace_id: ['*'] });
    if ('url' in owner) throw new Error('expected inline delivery');
    await owner.body.cancel();
    await pg?.close();
  });
}

describe('handleBlobUpload size cap (§5.9.3)', () => {
  const upload = (body: BodyInit | ReadableStream, headers: HeadersInit) =>
    new Request('http://host/blobs/x', {
      method: 'PUT',
      body,
      headers,
      duplex: 'half',
    } as RequestInit);

  test('a declared Content-Length over the cap fails before any byte is read', async () => {
    const storage = new SqliteServerStorage();
    const blobs = new MemoryBlobStore();
    const blobId = await blobIdFor(new Uint8Array([1]));
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          controller.enqueue(new Uint8Array(8));
        },
      },
      { highWaterMark: 0 },
    );
    await expect(
      handleBlobUpload(
        baseCtx(storage, blobs, { maxBlobBytes: 10 }),
        blobId,
        upload(body, { 'content-length': '11' }),
      ),
    ).rejects.toMatchObject({ code: 'blob.too_large' });
    expect(pulls).toBe(0);
  });

  test('an undeclared body stops being read once it passes the cap', async () => {
    const storage = new SqliteServerStorage();
    const blobs = new MemoryBlobStore();
    const blobId = await blobIdFor(new Uint8Array([1]));
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          controller.enqueue(new Uint8Array(8));
        },
      },
      { highWaterMark: 0 },
    );
    await expect(
      handleBlobUpload(
        baseCtx(storage, blobs, { maxBlobBytes: 10 }),
        blobId,
        upload(body, {}),
      ),
    ).rejects.toMatchObject({ code: 'blob.too_large' });
    // Two 8-byte chunks pass the 10-byte cap; the stream is never drained.
    expect(pulls).toBe(2);
    expect(await blobs.has(PARTITION, blobId)).toBe(false);
  });

  test('stores a body within the cap with its media type', async () => {
    const storage = new SqliteServerStorage();
    const blobs = new MemoryBlobStore();
    const bytes = new Uint8Array([1, 2, 3]);
    const blobId = await blobIdFor(bytes);
    await handleBlobUpload(
      baseCtx(storage, blobs, { maxBlobBytes: 10 }),
      blobId,
      upload(bytes, { 'content-type': 'image/png' }),
    );
    expect((await blobs.get(PARTITION, blobId))?.record.mediaType).toBe(
      'image/png',
    );
  });
});

describe('handleBlobDownload delegated presign (§5.9.5 additive url)', () => {
  const stub = startS3Stub({
    bucket: 'dl-blobs',
    region: 'auto',
    accessKeyId: 'SYNCULARTESTAKID',
    secretAccessKey: 'syncular-test-secret',
    now: () => NOW,
  });

  test('issues a signed URL AFTER the authz check; a bare fetch redeems it', async () => {
    const storage = new SqliteServerStorage();
    const blobs = new S3BlobStore({
      endpoint: stub.url,
      region: 'auto',
      bucket: 'dl-blobs',
      accessKeyId: 'SYNCULARTESTAKID',
      secretAccessKey: 'syncular-test-secret',
      keyPrefix: 'dl/',
    });
    const bytes = new Uint8Array([7, 7, 7, 7, 7]);
    const blobId = await blobIdFor(bytes);
    await blobs.put(PARTITION, blobId, bytes, NOW);
    await seedReferencedBlob(storage, blobId, 'p1');

    const result = await handleBlobDownload(
      baseCtx(storage, blobs, {
        blobSignedUrls: s3PresignedBlobUrls(blobs, { ttlSeconds: 600 }),
      }),
      blobId,
    );
    if (!('url' in result)) throw new Error('expected a presigned url');
    expect(result.headers['Cache-Control']).toBe('private, max-age=0');
    expect(result.urlExpiresAtMs).toBe((Math.floor(NOW / 1000) + 600) * 1000);
    // §5.9.5 equivalence: the signed key embeds the blobId.
    expect(new URL(result.url).pathname).toContain(blobId.replace(':', '/'));
    const response = await fetch(result.url);
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    stub.stop();
  });

  test('a forbidden download never mints a URL', async () => {
    const storage = new SqliteServerStorage();
    const blobs = new MemoryBlobStore();
    const bytes = new Uint8Array([8]);
    const blobId = await blobIdFor(bytes);
    await blobs.put(PARTITION, blobId, bytes, NOW);
    await seedReferencedBlob(storage, blobId, 'p2'); // unauthorized

    let presignCalled = false;
    await expect(
      handleBlobDownload(
        baseCtx(storage, blobs, {
          blobSignedUrls: {
            presign: () => {
              presignCalled = true;
              return { url: 'x', urlExpiresAtMs: 0 };
            },
          },
        }),
        blobId,
      ),
    ).rejects.toThrow(/no referencing row/);
    expect(presignCalled).toBe(false);
  });
});

describe('handleBlobUploadGrant (§5.9.3 presigned upload)', () => {
  test('host-auth only (no scope check) mints a single PUT within the cap', async () => {
    const storage = new SqliteServerStorage();
    const blobs = new MemoryBlobStore();
    const bytes = new Uint8Array([1, 2, 3]);
    const blobId = await blobIdFor(bytes);
    let presignCalls = 0;
    const grant = await handleBlobUploadGrant(
      baseCtx(storage, blobs, {
        // No referencing row exists yet — grant authz is host-auth only.
        blobUploadUrls: {
          presign: ({ blobId: id, byteLength }) => {
            presignCalls += 1;
            return {
              url: `presigned://put/${id}?len=${byteLength}`,
              urlExpiresAtMs: NOW + 900_000,
            };
          },
        },
      }),
      { blobId, byteLength: bytes.length },
    );
    expect(presignCalls).toBe(1);
    expect(grant.url).toContain(blobId);
    expect(grant.urlExpiresAtMs).toBe(NOW + 900_000);
    expect(grant.present).toBeUndefined();
    expect((await storage.listPartitionRegistry())[0]).toMatchObject({
      partition: PARTITION,
      lastAuthenticatedAtMs: NOW,
    });
  });

  test('an already-present blob returns present:true and no url (idempotent)', async () => {
    const storage = new SqliteServerStorage();
    const blobs = new MemoryBlobStore();
    const bytes = new Uint8Array([9, 9]);
    const blobId = await blobIdFor(bytes);
    await blobs.put(PARTITION, blobId, bytes, NOW);
    let presignCalls = 0;
    const grant = await handleBlobUploadGrant(
      baseCtx(storage, blobs, {
        blobUploadUrls: {
          presign: () => {
            presignCalls += 1;
            return { url: 'x', urlExpiresAtMs: 0 };
          },
        },
      }),
      { blobId, byteLength: bytes.length },
    );
    expect(grant.present).toBe(true);
    expect(grant.url).toBeUndefined();
    expect(presignCalls).toBe(0);
  });

  test('no presigned-upload store ⇒ empty grant (client streams direct)', async () => {
    const storage = new SqliteServerStorage();
    const blobs = new MemoryBlobStore();
    const bytes = new Uint8Array([4]);
    const blobId = await blobIdFor(bytes);
    const grant = await handleBlobUploadGrant(baseCtx(storage, blobs), {
      blobId,
      byteLength: bytes.length,
    });
    expect(grant.url).toBeUndefined();
    expect(grant.present).toBeUndefined();
  });

  test('the size cap is enforced up front against the declared byteLength', async () => {
    const storage = new SqliteServerStorage();
    const blobs = new MemoryBlobStore();
    const blobId = await blobIdFor(new Uint8Array([1]));
    let presignCalls = 0;
    await expect(
      handleBlobUploadGrant(
        baseCtx(storage, blobs, {
          maxBlobBytes: 10,
          blobUploadUrls: {
            presign: () => {
              presignCalls += 1;
              return { url: 'x', urlExpiresAtMs: 0 };
            },
          },
        }),
        { blobId, byteLength: 11 },
      ),
    ).rejects.toThrow(/too_large|cap/);
    // The cap rejects BEFORE any url is minted.
    expect(presignCalls).toBe(0);
  });
});
