import { afterAll, beforeAll, expect, test } from 'bun:test';
import { unitId, decodeMessage, encodeMessage } from '@syncular/core';
import { dirname, join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { build as viteBuild } from 'vite';
import {
  handleSegmentDownload,
  compileSchema,
  handleSyncRequest,
  verifySegmentToken,
  ValidationRejection,
} from '@syncular/server';
import { makeClient, makeServer, PARTITION } from './helpers';
import {
  OPFS_SCHEMA,
  OPFS_ALTERNATIVE_SCOPE_SCHEMA,
  OPFS_RELAX_SCHEMAS,
  OPFS_SCOPE_SCHEMAS,
  type CrashPoint,
} from './opfs-bootstrap-fixture';
import type {} from './opfs-bootstrap-page';
import type {} from './devtools-explicit-page';

const source = makeServer(OPFS_SCHEMA);
source.allowed['actor-1'] = { project_id: ['p1'] };
source.limits.inlineSegmentMaxBytes = 0;
const scopeSource = makeServer(OPFS_SCOPE_SCHEMAS[2]!);
const freshSource = makeServer(OPFS_SCHEMA, {
  validators: {
    catalogue: (operation) => {
      if (operation.row?.title === 'reject') {
        throw new ValidationRejection('app.rejected', 'rejected');
      }
    },
  },
});
freshSource.allowed['actor-1'] = { project_id: ['p1', 'projection-handover'] };
freshSource.allowed.seed = { project_id: ['p1'] };
let deferFreshPulls = 0;
scopeSource.allowed['actor-1'] = { calendar_theatre_id: ['p1'] };
const alternativeSource = makeServer({
  ...OPFS_ALTERNATIVE_SCOPE_SCHEMA,
  tables: OPFS_ALTERNATIVE_SCOPE_SCHEMA.tables.map((table) => ({
    ...table,
    writeScopeVariables: ['project_id'],
  })),
});
alternativeSource.allowed['actor-1'] = { project_id: ['p1'] };
// The relax test upgrades this server's store from version 200 to 201.
let relaxSchema = OPFS_RELAX_SCHEMAS[0]!;
const relaxSource = makeServer(relaxSchema);
relaxSource.allowed['actor-1'] = { project_id: ['p1'] };
const expected = Array.from({ length: 4000 }, (_, i) => ({
  id: `code-${String(i).padStart(5, '0')}`,
  project_id: 'p1',
  title: `needle code${i} ${'catalogue '.repeat(32)}`,
}));
let server: ReturnType<typeof Bun.serve>;
let downloads = 0;
let images = 0;
let pin = 0;
let signedDownloads = 0;
let releaseSignedDownload: (() => void) | undefined;
let readBarrierReached: (() => void) | undefined;
let releaseReadBarrier: (() => void) | undefined;

beforeAll(async () => {
  source.now.ms = Date.now();
  const seed = await makeClient(source, {
    clientId: 'seed',
    schema: OPFS_SCHEMA,
  });
  try {
    for (let i = 0; i < expected.length; i += 500) {
      await seed.client.mutate(
        expected
          .slice(i, i + 500)
          .map((values) => ({ table: 'catalogue', op: 'upsert', values })),
      );
      await seed.client.syncUntilIdle();
    }
    pin = await source.storage.getMaxCommitSeq(PARTITION);
  } finally {
    await seed.client.close();
    seed.db.close();
  }
  const build = await Bun.build({
    entrypoints: [
      join(import.meta.dir, 'opfs-bootstrap-page.ts'),
      join(import.meta.dir, 'opfs-bootstrap-worker.ts'),
    ],
    target: 'browser',
    conditions: ['bun'],
    external: ['@sqlite.org/sqlite-wasm'],
  });
  if (!build.success)
    throw new AggregateError(build.logs, 'browser fixture build failed');
  const assets = new Map<string, string>(
    await Promise.all(
      build.outputs.map(
        async (output) =>
          [
            `/${output.path.split('/').at(-1)}`,
            (await output.text()).replaceAll(
              /(["'])@sqlite\.org\/sqlite-wasm\1/g,
              '"/vendor/index.mjs"',
            ),
          ] as const,
      ),
    ),
  );
  const previousNodeEnv = process.env.NODE_ENV;
  let productionBuild: Awaited<ReturnType<typeof viteBuild>>;
  let explicitBuild: Awaited<ReturnType<typeof viteBuild>>;
  let developmentBuild: Awaited<ReturnType<typeof viteBuild>>;
  try {
    process.env.NODE_ENV = 'production';
    productionBuild = await viteBuild({
      configFile: false,
      mode: 'production',
      logLevel: 'silent',
      resolve: { conditions: ['bun'] },
      build: {
        write: false,
        minify: true,
        rollupOptions: {
          input: {
            'opfs-bootstrap-page': join(
              import.meta.dir,
              'opfs-bootstrap-page.ts',
            ),
            'opfs-bootstrap-worker': join(
              import.meta.dir,
              'opfs-bootstrap-worker.ts',
            ),
          },
          external: ['@sqlite.org/sqlite-wasm'],
          output: {
            entryFileNames: '[name].js',
            chunkFileNames: 'chunks/[name]-[hash].js',
          },
        },
      },
    });
    explicitBuild = await viteBuild({
      configFile: false,
      mode: 'production',
      logLevel: 'silent',
      resolve: { conditions: ['bun'] },
      build: {
        write: false,
        minify: true,
        rollupOptions: {
          input: {
            'devtools-explicit-page': join(
              import.meta.dir,
              'devtools-explicit-page.ts',
            ),
          },
          external: ['@sqlite.org/sqlite-wasm'],
          output: {
            entryFileNames: '[name].js',
            chunkFileNames: 'chunks/[name]-[hash].js',
          },
        },
      },
    });
    process.env.NODE_ENV = 'development';
    developmentBuild = await viteBuild({
      configFile: false,
      mode: 'development',
      logLevel: 'silent',
      resolve: { conditions: ['bun'] },
      build: {
        write: false,
        minify: true,
        rollupOptions: {
          input: {
            'devtools-explicit-page': join(
              import.meta.dir,
              'devtools-explicit-page.ts',
            ),
          },
          external: ['@sqlite.org/sqlite-wasm'],
          output: {
            entryFileNames: '[name].js',
            chunkFileNames: 'chunks/[name]-[hash].js',
          },
        },
      },
    });
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
  if (Array.isArray(productionBuild) || !('output' in productionBuild))
    throw new Error('expected one production Vite output');
  const productionAssets = new Map<string, string>();
  for (const output of productionBuild.output) {
    if (output.type !== 'chunk') continue;
    expect(output.code).not.toContain('__SYNCULAR__');
    productionAssets.set(
      `/production/${output.fileName}`,
      output.code.replaceAll(
        /(["'])@sqlite\.org\/sqlite-wasm\1/g,
        '"/vendor/index.mjs"',
      ),
    );
  }
  if (Array.isArray(explicitBuild) || !('output' in explicitBuild))
    throw new Error('expected one explicit development-registry output');
  const explicitAssets = new Map<string, string>();
  let explicitRegistryIncluded = false;
  for (const output of explicitBuild.output) {
    if (output.type !== 'chunk') continue;
    explicitRegistryIncluded ||= output.code.includes('__SYNCULAR__');
    explicitAssets.set(
      `/production-explicit/${output.fileName}`,
      output.code.replaceAll(
        /(["'])@sqlite\.org\/sqlite-wasm\1/g,
        '"/vendor/index.mjs"',
      ),
    );
  }
  expect(explicitRegistryIncluded).toBe(true);
  if (Array.isArray(developmentBuild) || !('output' in developmentBuild))
    throw new Error('expected one development Vite output');
  const developmentAssets = new Map<string, string>();
  for (const output of developmentBuild.output) {
    if (output.type !== 'chunk') continue;
    developmentAssets.set(
      `/development/${output.fileName}`,
      output.code.replaceAll(
        /(["'])@sqlite\.org\/sqlite-wasm\1/g,
        '"/vendor/index.mjs"',
      ),
    );
  }
  const vendor = dirname(
    Bun.resolveSync('@sqlite.org/sqlite-wasm', import.meta.dir),
  );
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const headers = {};
      if (pathname === '/' || pathname === '/second/')
        return new Response(
          '<!doctype html><script type="module" src="/opfs-bootstrap-page.js"></script>',
          { headers: { ...headers, 'Content-Type': 'text/html' } },
        );
      if (pathname === '/production/')
        return new Response(
          '<!doctype html><script type="module" src="/production/opfs-bootstrap-page.js"></script>',
          { headers: { ...headers, 'Content-Type': 'text/html' } },
        );
      if (pathname === '/production-explicit/')
        return new Response(
          '<!doctype html><script type="module" src="/production-explicit/devtools-explicit-page.js"></script>',
          { headers: { ...headers, 'Content-Type': 'text/html' } },
        );
      if (pathname === '/development/')
        return new Response(
          '<!doctype html><script type="module" src="/development/devtools-explicit-page.js"></script>',
          { headers: { ...headers, 'Content-Type': 'text/html' } },
        );
      const developmentAsset = developmentAssets.get(pathname);
      if (developmentAsset)
        return new Response(developmentAsset, {
          headers: { ...headers, 'Content-Type': 'text/javascript' },
        });
      const explicitAsset = explicitAssets.get(pathname);
      if (explicitAsset)
        return new Response(explicitAsset, {
          headers: { ...headers, 'Content-Type': 'text/javascript' },
        });
      const productionAsset = productionAssets.get(pathname);
      if (productionAsset)
        return new Response(productionAsset, {
          headers: { ...headers, 'Content-Type': 'text/javascript' },
        });
      const asset = assets.get(pathname);
      if (asset)
        return new Response(asset, {
          headers: { ...headers, 'Content-Type': 'text/javascript' },
        });
      if (
        [
          '/vendor/index.mjs',
          '/vendor/sqlite3.wasm',
          '/vendor/sqlite3-opfs-async-proxy.js',
        ].includes(pathname)
      ) {
        return new Response(
          Bun.file(join(vendor, pathname.slice('/vendor/'.length))),
          { headers },
        );
      }
      if (pathname === '/read-barrier') {
        return new Promise<Response>((resolve) => {
          releaseReadBarrier = () => resolve(new Response('continue'));
          readBarrierReached?.();
        });
      }
      if (pathname === '/crash-barrier') {
        return new Promise<Response>((resolve) => {
          request.signal.addEventListener(
            'abort',
            () => resolve(new Response()),
            {
              once: true,
            },
          );
        });
      }
      if (pathname === '/sync' || pathname === '/sync-signed') {
        const response = await handleSyncRequest(
          new Uint8Array(await request.arrayBuffer()),
          {
            ...source.ctxFor('actor-1'),
            ...(pathname === '/sync-signed'
              ? {
                  signedUrls: {
                    key: 'synthetic-browser-test-key',
                    baseUrl: new URL('/signed-segments', request.url).href,
                    audience: () => 'synthetic-browser-test',
                  },
                }
              : {}),
          },
        );
        const decoded = decodeMessage(response);
        if (decoded.msgKind === 'response')
          images += decoded.frames.filter(
            (frame) =>
              frame.type === 'SEGMENT_REF' && frame.mediaType === 'sqlite',
          ).length;
        return new Response(response.slice().buffer, { headers });
      }
      if (pathname === '/sync-scope') {
        const response = await handleSyncRequest(
          new Uint8Array(await request.arrayBuffer()),
          {
            ...scopeSource.ctxFor('actor-1'),
            schemaWindow: OPFS_SCOPE_SCHEMAS.slice(1)
              .reverse()
              .map(compileSchema),
          },
        );
        return new Response(response.slice().buffer);
      }
      if (pathname === '/sync-fresh') {
        const response = await handleSyncRequest(
          new Uint8Array(await request.arrayBuffer()),
          freshSource.ctxFor('actor-1'),
        );
        if (deferFreshPulls === 0) return new Response(response.slice().buffer);
        deferFreshPulls -= 1;
        const message = decodeMessage(response);
        if (message.msgKind !== 'response')
          throw new Error('expected response');
        const filtered = encodeMessage({
          ...message,
          frames: message.frames.filter((frame) =>
            [
              'RESP_HEADER',
              'LEASE',
              'PUSH_RESULT',
              'PUSH_RESULT_DETAILS',
            ].includes(frame.type),
          ),
        });
        return new Response(filtered.slice().buffer);
      }
      if (pathname.startsWith('/fresh-segments/')) {
        const result = await handleSegmentDownload(
          freshSource.ctxFor('actor-1'),
          {
            segmentId: decodeURIComponent(
              pathname.slice('/fresh-segments/'.length),
            ),
            scopesHeader: request.headers.get('X-Syncular-Scopes') ?? '',
          },
        );
        return new Response(result.bytes.slice().buffer);
      }
      if (pathname === '/sync-alternative') {
        const response = await handleSyncRequest(
          new Uint8Array(await request.arrayBuffer()),
          alternativeSource.ctxFor('actor-1'),
        );
        return new Response(response.slice().buffer);
      }
      if (pathname.startsWith('/alternative-segments/')) {
        const result = await handleSegmentDownload(
          alternativeSource.ctxFor('actor-1'),
          {
            segmentId: decodeURIComponent(
              pathname.slice('/alternative-segments/'.length),
            ),
            scopesHeader: request.headers.get('X-Syncular-Scopes') ?? '',
          },
        );
        return new Response(result.bytes.slice().buffer);
      }
      if (pathname === '/sync-relax') {
        const response = await handleSyncRequest(
          new Uint8Array(await request.arrayBuffer()),
          { ...relaxSource.ctxFor('actor-1'), schema: relaxSchema },
        );
        return new Response(response.slice().buffer);
      }
      if (pathname.startsWith('/relax-segments/')) {
        const result = await handleSegmentDownload(
          { ...relaxSource.ctxFor('actor-1'), schema: relaxSchema },
          {
            segmentId: decodeURIComponent(
              pathname.slice('/relax-segments/'.length),
            ),
            scopesHeader: request.headers.get('X-Syncular-Scopes') ?? '',
          },
        );
        return new Response(result.bytes.slice().buffer);
      }
      if (pathname.startsWith('/scope-segments/')) {
        const result = await handleSegmentDownload(
          {
            ...scopeSource.ctxFor('actor-1'),
            schemaWindow: OPFS_SCOPE_SCHEMAS.slice(1)
              .reverse()
              .map(compileSchema),
          },
          {
            segmentId: decodeURIComponent(
              pathname.slice('/scope-segments/'.length),
            ),
            scopesHeader: request.headers.get('X-Syncular-Scopes') ?? '',
          },
        );
        return new Response(result.bytes.slice().buffer);
      }
      if (pathname.startsWith('/signed-segments/')) {
        const segmentId = decodeURIComponent(
          pathname.slice('/signed-segments/'.length),
        );
        const segment = await source.segments.get(segmentId);
        if (!segment) return new Response('missing segment', { status: 404 });
        await verifySegmentToken(
          'synthetic-browser-test-key',
          new URL(request.url).searchParams.get('st') ?? '',
          {
            segmentId,
            scopeDigest: segment.record.scopeDigests,
            audience: 'synthetic-browser-test',
            nowMs: source.now.ms,
          },
        );
        expect(request.headers.get('Authorization')).toBeNull();
        expect(request.headers.get('X-Syncular-Scopes')).toBeNull();
        signedDownloads++;
        // Hold the second half until the browser observes the first. A complete
        // response can arrive in one read, which proves no intermediate update.
        const remainder = new Promise<void>((resolve) => {
          releaseSignedDownload = resolve;
        });
        const split = Math.floor(segment.bytes.length / 2);
        return new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(segment.bytes.slice(0, split));
              await remainder;
              controller.enqueue(segment.bytes.slice(split));
              controller.close();
            },
          }),
          { headers: { 'Content-Length': String(segment.bytes.length) } },
        );
      }
      if (pathname.startsWith('/segments/')) {
        const segment = await handleSegmentDownload(source.ctxFor('actor-1'), {
          segmentId: decodeURIComponent(pathname.slice('/segments/'.length)),
          scopesHeader: request.headers.get('X-Syncular-Scopes') ?? '',
        });
        downloads++;
        return new Response(segment.bytes.slice().buffer, { headers });
      }
      return new Response('not found', { status: 404 });
    },
  });
}, 60000);

afterAll(async () => {
  await server?.stop(true);
  source.storage.db.close();
  scopeSource.storage.db.close();
  freshSource.storage.db.close();
  alternativeSource.storage.db.close();
});

for (const point of [
  'download',
  'before-import',
  'mid-import',
  'mid-transaction',
  'after-chunk',
  'after-import',
  'after-checkpoint',
] as const) {
  test(`OPFS reload recovers SQLite image and FTS: ${point}`, async () => {
    // A private test profile survives browser termination. Never use an app profile.
    const profile = await mkdtemp(join(tmpdir(), 'syncular-opfs-recovery-'));
    const context = await chromium.launchPersistentContext(profile);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const beforeDownloads = downloads;
    const beforeImages = images;
    let passed = false;
    const evidence: Record<string, unknown> = {
      point,
      browser: context.browser()?.version(),
      pin,
    };
    try {
      await page.goto(server.url.href);
      await page.evaluate(() => window.opfsTest.open());
      const originalId = await page.evaluate(async () => {
        const client = await window.opfsTest.ready;
        await client.sync(); // Acquire the server log epoch before bootstrap.
        await client.subscribe({ project_id: 'p1' });
        return client.clientId;
      });
      evidence.before = await page.evaluate(() => window.opfsTest.probe());
      expect(evidence.before).toMatchObject({
        integrity: [{ integrity_check: 'ok' }],
        ftsIntegrity: 'ok',
        ftsCount: 0,
      });
      if (point === 'after-checkpoint') {
        await page.evaluate(async () =>
          (await window.opfsTest.ready).syncUntilIdle(),
        );
      } else {
        const receipt = await page.evaluate(async (point: CrashPoint) => {
          await window.opfsTest.arm(point);
          void (await window.opfsTest.ready).syncUntilIdle().catch((error) => {
            if (
              !(error instanceof Error) ||
              error.message !== 'test.bootstrap_interrupted'
            )
              throw error;
          });
          return window.opfsTest.crash;
        }, point);
        expect(receipt.point).toBe(point);
        evidence.interruption = receipt;
        expect(receipt.bytes).toBeGreaterThan(0);
        expect(receipt.databaseWrite).toBe(
          point === 'mid-import' || point === 'mid-transaction',
        );
      }
      // Termination interrupts actual SQLite work without a client close RPC.
      const oldWorker = page.workers()[0];
      if (!oldWorker) throw new Error('worker missing before reload');
      const closed = new Promise<void>((resolve) =>
        oldWorker.once('close', () => resolve()),
      );
      const committedBeforeTermination = await page.evaluate(() =>
        window.opfsTest.terminate(),
      );
      evidence.committedBeforeTermination = committedBeforeTermination;
      expect(committedBeforeTermination).toBe(
        point === 'after-import' || point === 'after-checkpoint',
      );
      await page.reload();
      await closed;
      // Recovery must finish in this browser session, including when old
      // worker handles outlive its close event. Production startup retries.
      await page.evaluate(() => window.opfsTest.open());
      evidence.immediateReload = { status: 'ready' };
      const recovered = await page.evaluate(
        async (unit) => {
          const client = await window.opfsTest.ready;
          return {
            id: client.clientId,
            catchup: (
              await client.snapshotRead({ statements: [], units: [unit] })
            ).units[0],
            rows: await client.query(
              'SELECT id, project_id, title FROM catalogue ORDER BY id',
            ),
            probe: await window.opfsTest.probe(),
          };
        },
        unitId({ project_id: 'p1' }),
      );
      evidence.recovered = recovered;
      expect(recovered.id).toBe(originalId);
      expect(recovered.catchup).toMatchObject({
        cursor: point === 'after-checkpoint' ? pin : -1,
        hasResumeToken: false,
      });
      expect(recovered.rows).toEqual(
        point === 'after-import' || point === 'after-checkpoint'
          ? expected
          : point === 'after-chunk' || point === 'mid-transaction'
            ? expected.slice(0, 1024)
            : [],
      );
      expect(recovered.probe.integrity).toEqual([{ integrity_check: 'ok' }]);
      expect(recovered.probe.journal).toEqual([{ journal_mode: 'truncate' }]);
      expect(recovered.probe.pageSize).toEqual([{ page_size: 65536 }]);
      expect(recovered.probe.cacheSize).toEqual([{ cache_size: -65536 }]);
      expect(recovered.probe.synchronous).toEqual([{ synchronous: 2 }]);
      expect(recovered.probe.ftsCount).toBe(recovered.rows.length);
      expect(recovered.probe.ftsIntegrity).toBe('ok');
      const complete = await page.evaluate(
        async (unit) => {
          const client = await window.opfsTest.ready;
          await client.syncUntilIdle();
          return {
            rows: await client.query(
              'SELECT id, project_id, title FROM catalogue ORDER BY id',
            ),
            catchup: (
              await client.snapshotRead({ statements: [], units: [unit] })
            ).units[0],
            probe: await window.opfsTest.probe(),
            pending: await client.pendingCommits(),
          };
        },
        unitId({ project_id: 'p1' }),
      );
      const updates = await page.evaluate(() => window.opfsTest.progress);
      // §5.6: the image's last chunk recorded all its rows, so the reload
      // neither downloads nor applies it again.
      if (point === 'after-import')
        expect(updates.some((p) => p.phase === 'download')).toBe(false);
      else if (point !== 'after-checkpoint') {
        expect(
          updates.some(
            (p) =>
              p.state === 'running' &&
              p.phase === 'download' &&
              p.bytesReceived > 0 &&
              p.bytesReceived < (p.bytesTotal ?? 0),
          ),
        ).toBe(true);
        expect(
          updates.some(
            (p) =>
              p.state === 'running' &&
              p.phase === 'import' &&
              p.rowsProcessed > 0 &&
              p.rowsProcessed < expected.length,
          ),
        ).toBe(true);
        const imported = updates.find(
          (p) => p.state === 'complete' && p.phase === 'import',
        );
        expect(imported?.rowsProcessed).toBe(expected.length);
      }
      expect(complete.rows).toEqual(expected);
      expect(complete.catchup).toMatchObject({
        live: true,
        cursor: pin,
        hasResumeToken: false,
      });
      expect(complete.probe.integrity).toEqual([{ integrity_check: 'ok' }]);
      expect(complete.probe.ftsCount).toBe(expected.length);
      expect(complete.probe.ftsIntegrity).toBe('ok');
      expect(complete.pending).toEqual([]);
      expect(downloads - beforeDownloads).toBe(
        point === 'after-checkpoint' || point === 'after-import' ? 1 : 2,
      );
      expect(images - beforeImages).toBe(point === 'after-checkpoint' ? 1 : 2);
      expect(errors).toEqual([]);
      await page.evaluate(async () => (await window.opfsTest.ready).close());
      passed = true;
    } finally {
      await context.close();
      if (passed) await rm(profile, { recursive: true, force: true });
      else {
        await Bun.write(
          join(profile, 'recovery-test.json'),
          JSON.stringify(evidence, null, 2),
        );
        console.error(`Retained failed OPFS test profile: ${profile}`);
      }
    }
  }, 60000);
}

for (const releaseOwner of [true, false]) {
  test(`OPFS startup contention: owner ${releaseOwner ? 'document closes' : 'explicitly hands over'}`, async () => {
    const browser = await chromium.launch();
    const context = await browser.newContext();
    try {
      const owner = await context.newPage();
      await owner.goto(server.url.href);
      await owner.evaluate(() => window.opfsTest.open());
      const ownerId = await owner.evaluate(async () => {
        const client = await window.opfsTest.ready;
        await client.mutate([
          {
            table: 'catalogue',
            op: 'upsert',
            values: { id: 'pending-owner', project_id: 'p1', title: 'pending' },
          },
        ]);
        return client.clientId;
      });
      const contender = await context.newPage();
      await contender.goto(server.url.href);
      // Deliberately bypass leader election to exercise the physical OPFS
      // owner, as with independent lock namespaces sharing one directory.
      const opening = contender.evaluate(async () => {
        try {
          await window.opfsTest.open(true);
          return { status: 'ready' };
        } catch (error) {
          if (error instanceof Error && 'code' in error && 'retryable' in error)
            return { code: error.code, retryable: error.retryable };
          throw error;
        }
      });
      await contender.waitForFunction(async () => {
        const locks = await navigator.locks.query();
        return locks.pending?.some((lock) =>
          lock.name?.startsWith('syncular-opfs/'),
        );
      });
      if (releaseOwner) {
        await owner.close();
      } else {
        expect(
          await owner.evaluate(async () =>
            (await window.opfsTest.ready).query('SELECT id FROM catalogue'),
          ),
        ).toEqual([{ id: 'pending-owner' }]);
        await owner.evaluate(async () => (await window.opfsTest.ready).close());
      }
      expect(await opening).toEqual({ status: 'ready' });
      expect(
        await contender.evaluate(async () => {
          const client = await window.opfsTest.ready;
          return {
            id: client.clientId,
            rows: await client.query('SELECT id FROM catalogue'),
            pending: (await client.pendingCommits()).length,
          };
        }),
      ).toEqual({ id: ownerId, rows: [{ id: 'pending-owner' }], pending: 1 });
      await contender.evaluate(async () =>
        (await window.opfsTest.ready).close(),
      );
    } finally {
      await browser.close();
    }
  }, 60000);
}

test('OPFS worker forwards intermediate signed-URL download progress', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const before = signedDownloads;
    await page.goto(`${server.url.href}?signed`);
    const syncing = page.evaluate(async () => {
      await window.opfsTest.open();
      const client = await window.opfsTest.ready;
      await client.subscribe({ project_id: 'p1' });
      await client.syncUntilIdle();
    });
    await page.waitForFunction(() =>
      window.opfsTest.progress.some(
        (p) =>
          p.phase === 'download' &&
          p.bytesReceived > 0 &&
          p.bytesReceived < (p.bytesTotal ?? 0),
      ),
    );
    releaseSignedDownload!();
    await syncing;
    const updates = await page.evaluate(() => window.opfsTest.progress);
    expect(signedDownloads - before).toBe(1);
    expect(
      updates.some(
        (p) =>
          p.phase === 'download' &&
          p.bytesReceived > 0 &&
          p.bytesReceived < (p.bytesTotal ?? 0),
      ),
    ).toBe(true);
    expect(updates.at(-1)?.state).toBe('complete');
    expect(
      await page.evaluate(async () =>
        (await window.opfsTest.ready).query(
          'SELECT count(*) AS n FROM catalogue',
        ),
      ),
    ).toEqual([{ n: expected.length }]);
    await page.evaluate(async () => (await window.opfsTest.ready).close());
  } finally {
    releaseSignedDownload?.();
    releaseSignedDownload = undefined;
    await browser.close();
  }
}, 60000);

test('the default worker serves a queued snapshot between committed image chunks', async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const reached = new Promise<void>((resolve) => {
    readBarrierReached = resolve;
  });
  try {
    await page.goto(`${server.url.href}?responsive`);
    await page.evaluate(async () => {
      await window.opfsTest.open();
      const client = await window.opfsTest.ready;
      await client.setWindow({ variable: 'project_id' }, ['p1']);
    });
    const importing = page.evaluate(async () =>
      (await window.opfsTest.ready).syncUntilIdle(),
    );
    await reached;
    // Post the RPC while SQLite is held in the first block's transaction.
    // The read must run after that commit and before the remaining blocks.
    const reading = page.evaluate(async () => {
      const client = await window.opfsTest.ready;
      const result = client.querySnapshot({
        sql: 'SELECT count(*) AS n FROM catalogue',
        coverage: [
          {
            table: 'catalogue',
            base: { variable: 'project_id' },
            units: ['p1'],
          },
        ],
      });
      document.title = 'read-requested';
      const snapshot = await result;
      return { rows: snapshot.rows, coverage: snapshot.coverage };
    });
    await page.waitForFunction(() => document.title === 'read-requested');
    releaseReadBarrier?.();
    const snapshot = await reading;
    expect(snapshot.rows).toEqual([{ n: 1024 }]);
    expect(snapshot.coverage.complete).toBe(false);
    expect(snapshot.coverage.pending).toHaveLength(1);
    await importing;
    expect(
      await page.evaluate(async () =>
        (await window.opfsTest.ready).query(
          'SELECT count(*) AS n FROM catalogue',
        ),
      ),
    ).toEqual([{ n: expected.length }]);
    expect(
      (await page.evaluate(() => window.opfsTest.progress)).at(-1)?.state,
    ).toBe('complete');
    await page.evaluate(async () => (await window.opfsTest.ready).close());
  } finally {
    releaseReadBarrier?.();
    readBarrierReached = undefined;
    releaseReadBarrier = undefined;
    await browser.close();
  }
}, 60000);

for (const atCommit of [false, true])
  test(`OPFS storage-full import preserves the first error at ${atCommit ? 'commit' : 'step'} and resumes on the same worker`, async () => {
    const browser = await chromium.launch();
    const page = await browser.newPage();
    try {
      await page.goto(server.url.href);
      await page.evaluate(() => window.opfsTest.open());
      const failure = await page.evaluate(async (atCommit) => {
        const client = await window.opfsTest.ready;
        await client.sync();
        await client.subscribe({ project_id: 'p1' });
        await window.opfsTest.limitStorage(atCommit ? 1073741823 : 1, atCommit);
        try {
          await client.syncUntilIdle();
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !('code' in error) ||
            !('details' in error)
          )
            throw error;
          return {
            code: error.code,
            message: error.message,
            details: error.details,
            progress: window.opfsTest.progress.at(-1),
          };
        }
        throw new Error('page-limited import unexpectedly succeeded');
      }, atCommit);
      expect(failure.code).toBe('client.storage_full');
      expect(failure.message).not.toContain('rollback');
      expect(failure.details).toMatchObject({ sqliteCode: 13 });
      if (atCommit)
        expect(failure.details).toMatchObject({
          rollbackFailure: { sqliteCode: 1 },
        });
      expect(failure.progress?.errorCode).toBe('client.storage_full');
      await page.evaluate(async () => {
        await window.opfsTest.limitStorage(1073741823);
        await (await window.opfsTest.ready).syncUntilIdle();
      });
      const count = await page.evaluate(
        async () =>
          (
            await (
              await window.opfsTest.ready
            ).query('SELECT count(*) AS n FROM catalogue')
          )[0]?.n,
      );
      expect(count).toBe(expected.length);
      expect(
        (await page.evaluate(() => window.opfsTest.probe())).ftsIntegrity,
      ).toBe('ok');
    } finally {
      await browser.close();
    }
  }, 60000);

// sqlite-wasm's sahpool xWrite returns plain SQLITE_IOERR for any exception
// the sync access handle throws. A sqlite-wasm upgrade that stops writing
// through the handle prototype fails this test instead of losing the name.
for (const [vfsErrorName, code] of [
  ['QuotaExceededError', 'client.storage_full'],
  ['InvalidStateError', 'client.storage_io'],
] as const)
  test(`OPFS ${vfsErrorName} during an image import fails the round with ${code}, and a later failure carries no stale name`, async () => {
    const browser = await chromium.launch();
    const page = await browser.newPage();
    try {
      await page.goto(server.url.href);
      await page.evaluate(() => window.opfsTest.open());
      const failures = await page.evaluate(async (vfsErrorName) => {
        const client = await window.opfsTest.ready;
        const failedRound = async () => {
          try {
            await client.syncUntilIdle();
          } catch (error) {
            if (!(error instanceof Error) || !('code' in error)) throw error;
            return {
              code: error.code,
              details:
                'details' in error
                  ? (error.details as Record<string, unknown>)
                  : undefined,
              progress: window.opfsTest.progress.at(-1)?.errorCode,
            };
          }
          throw new Error('test.round_unexpectedly_succeeded');
        };
        await client.sync();
        await client.subscribe({ project_id: 'p1' });
        await window.opfsTest.limitStorage(1073741823, false, vfsErrorName);
        const injected = await failedRound();
        await window.opfsTest.limitStorage(1);
        return [injected, await failedRound()];
      }, vfsErrorName);
      expect(failures[0]).toMatchObject({
        code,
        details: { vfsErrorName },
        progress: code,
      });
      expect(Number(failures[0]?.details?.sqliteCode) & 0xff).toBe(10);
      expect(failures[1]).toMatchObject({
        code: 'client.storage_full',
        details: { sqliteCode: 13 },
      });
      expect(failures[1]?.details).not.toHaveProperty('vfsErrorName');
      await page.evaluate(async () => {
        await window.opfsTest.limitStorage(1073741823);
        await (await window.opfsTest.ready).syncUntilIdle();
      });
      expect(
        await page.evaluate(
          async () =>
            (
              await (
                await window.opfsTest.ready
              ).query('SELECT count(*) AS n FROM catalogue')
            )[0]?.n,
        ),
      ).toBe(expected.length);
    } finally {
      await browser.close();
    }
  }, 60000);

test('OPFS offline atomic patch survives reload and retains second-actor conflict', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'syncular-opfs-conflict-'));
  const context = await chromium.launchPersistentContext(profile);
  const page = await context.newPage();
  const winner = await makeClient(source, {
    clientId: 'opfs-conflict-winner',
    schema: OPFS_SCHEMA,
  });
  try {
    await page.goto(server.url.href);
    await page.evaluate(() => window.opfsTest.open());
    await page.evaluate(async () => {
      const client = await window.opfsTest.ready;
      await client.subscribe({ project_id: 'p1' });
      await client.syncUntilIdle();
    });
    await context.setOffline(true);
    const missing = await page.evaluate(async () => {
      const client = await window.opfsTest.ready;
      let code: string | undefined;
      try {
        await client.mutate([
          {
            op: 'upsert',
            table: 'catalogue',
            values: { id: 'unwritten', project_id: 'p1', title: 'audit' },
          },
          {
            op: 'patch',
            table: 'catalogue',
            values: { id: 'absent-base', title: 'mine' },
          },
        ]);
      } catch (error) {
        code = (error as { code?: string }).code;
      }
      return {
        code,
        pending: await client.pendingCommits(),
        rows: await client.query(
          "SELECT id FROM catalogue WHERE id IN ('unwritten', 'absent-base')",
        ),
      };
    });
    expect(missing).toEqual({
      code: 'sync.row_missing',
      pending: [],
      rows: [],
    });
    const commitId = await page.evaluate(async () => {
      const client = await window.opfsTest.ready;
      return client.mutate([
        {
          table: 'catalogue',
          op: 'patch',
          values: { id: 'code-00000', title: 'offline mine' },
          baseVersion: 1,
        },
        {
          table: 'catalogue',
          op: 'patch',
          values: { id: 'code-00001', title: 'offline sibling' },
          baseVersion: 1,
        },
        {
          table: 'catalogue',
          op: 'upsert',
          values: {
            id: 'offline-event',
            project_id: 'p1',
            title: 'immutable event',
          },
          baseVersion: 0,
        },
      ]);
    });
    expect(
      await page.evaluate(async () =>
        (await window.opfsTest.ready).query(
          "SELECT title FROM catalogue WHERE id = 'code-00000'",
        ),
      ),
    ).toEqual([{ title: 'offline mine' }]);
    // The document comes from the test server while all sync endpoints remain
    // disconnected: reload the worker from a captured browser route.
    await context.setOffline(false);
    await page.route('**/sync', (route) => route.abort());
    await page.reload();
    await page.evaluate(() => window.opfsTest.open());
    expect(
      await page.evaluate(async () =>
        (await window.opfsTest.ready).query(
          "SELECT title FROM catalogue WHERE id = 'code-00001'",
        ),
      ),
    ).toEqual([{ title: 'offline sibling' }]);
    winner.client.subscribe({ project_id: 'p1' });
    await winner.client.syncUntilIdle();
    winner.client.patch(
      'catalogue',
      'code-00000',
      { title: 'server winner' },
      { baseVersion: 1 },
    );
    await winner.client.syncUntilIdle();
    await page.unroute('**/sync');
    await page.evaluate(async () =>
      (await window.opfsTest.ready).syncUntilIdle(),
    );
    expect(
      await page.evaluate(async (id) => {
        const delivery = await (await window.opfsTest.ready).commitDelivery(id);
        const outcome =
          delivery.status === 'known' ? delivery.outcome : undefined;
        return {
          status: outcome?.status,
          row: outcome?.retainedRows?.find((row) => row.rowId === 'code-00000'),
        };
      }, commitId),
    ).toMatchObject({
      status: 'conflict',
      row: {
        localRow: { title: 'offline mine' },
        serverRow: { title: 'server winner' },
      },
    });
    await page.reload();
    await page.evaluate(() => window.opfsTest.open());
    expect(
      await page.evaluate(async () =>
        (await window.opfsTest.ready).query(
          "SELECT title FROM catalogue WHERE id = 'code-00000'",
        ),
      ),
    ).toEqual([{ title: 'offline mine' }]);
    await page.evaluate(async () => {
      const client = await window.opfsTest.ready;
      await client.rebootstrapLocalData({ rebootstrapId: 'retained-image' });
      await client.syncUntilIdle();
    });
    expect(
      await page.evaluate(async () =>
        (await window.opfsTest.ready).query(
          "SELECT title FROM catalogue WHERE id = 'code-00000'",
        ),
      ),
    ).toEqual([{ title: 'offline mine' }]);
    winner.client.mutate([
      { op: 'delete', table: 'catalogue', rowId: 'code-00000' },
    ]);
    await winner.client.syncUntilIdle();
    await page.evaluate(async () =>
      (await window.opfsTest.ready).syncUntilIdle(),
    );
    await page.reload();
    await page.evaluate(() => window.opfsTest.open());
    expect(
      await page.evaluate(async (id) => {
        const client = await window.opfsTest.ready;
        const delivery = await client.commitDelivery(id);
        const outcome =
          delivery.status === 'known' ? delivery.outcome : undefined;
        return {
          rows: await client.query(
            "SELECT id FROM catalogue WHERE id = 'code-00000'",
          ),
          base: outcome?.retainedRows?.find((row) => row.rowId === 'code-00000')
            ?.serverRow,
          operation: outcome?.operations?.find(
            (operation) => operation.rowId === 'code-00000',
          )?.values,
        };
      }, commitId),
    ).toEqual({
      rows: [],
      base: null,
      operation: { id: 'code-00000', title: 'offline mine' },
    });
    await page.evaluate(
      async (id) =>
        (await window.opfsTest.ready).resolveCommitOutcome({
          clientCommitId: id,
          resolution: 'resolved_keep_server',
        }),
      commitId,
    );
    expect(
      await page.evaluate(async () =>
        (await window.opfsTest.ready).query(
          "SELECT title FROM catalogue WHERE id = 'code-00000'",
        ),
      ),
    ).toEqual([]);
    expect(
      await page.evaluate(async () =>
        (await window.opfsTest.ready).query(
          "SELECT id FROM catalogue WHERE id = 'offline-event'",
        ),
      ),
    ).toEqual([]);
    await page.evaluate(async () => (await window.opfsTest.ready).close());
  } finally {
    await winner.client.close();
    winner.db.close();
    await context.close();
    await rm(profile, { recursive: true, force: true });
  }
}, 60000);

test('OPFS retains a distinct-ID unique insert without displacing the server winner', async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const winner = await makeClient(source, {
    clientId: 'unique-winner',
    schema: OPFS_SCHEMA,
  });
  try {
    await page.goto(`http://127.0.0.1:${server.port}/`);
    await page.evaluate(async () => {
      await window.opfsTest.open();
      const client = await window.opfsTest.ready;
      await client.subscribe({ project_id: 'p1' });
      await client.syncUntilIdle();
    });
    const losing = await page.evaluate(async () =>
      (await window.opfsTest.ready).mutate([
        {
          table: 'catalogue',
          op: 'upsert',
          values: {
            id: 'unique-loser',
            project_id: 'p1',
            title: 'unique-publication',
          },
        },
      ]),
    );
    winner.client.mutate([
      {
        table: 'catalogue',
        op: 'upsert',
        values: {
          id: 'unique-winner',
          project_id: 'p1',
          title: 'unique-publication',
        },
      },
    ]);
    await winner.client.syncUntilIdle();
    // An insert starts one above the partition's delete floor (§2.2), which
    // earlier tests on the shared server raised.
    const winnerVersion = (await source.storage.getRow(
      PARTITION,
      'catalogue',
      'unique-winner',
    ))!.serverVersion;
    await page.evaluate(async () => {
      await (await window.opfsTest.ready).syncUntilIdle();
    });
    const expected = {
      rowId: 'unique-loser',
      localRow: { id: 'unique-loser' },
      serverRow: null,
      uniqueConflicts: [
        {
          index: 'catalogue_unique_title',
          columns: ['project_id', 'title'],
          rowId: 'unique-winner',
          serverVersion: winnerVersion,
          serverRow: { id: 'unique-winner', title: 'unique-publication' },
        },
      ],
    };
    expect(
      await page.evaluate(
        async (id) => (await window.opfsTest.ready).commitDelivery(id),
        losing,
      ),
    ).toMatchObject({ outcome: { retainedRows: [expected] } });
    await page.evaluate(async () => {
      await (await window.opfsTest.ready).close();
    });
    await page.reload();
    await page.evaluate(async () => {
      await window.opfsTest.open();
      await (await window.opfsTest.ready).syncUntilIdle();
    });
    expect(
      await page.evaluate(
        async (id) => (await window.opfsTest.ready).commitDelivery(id),
        losing,
      ),
    ).toMatchObject({ outcome: { retainedRows: [expected] } });
    await page.evaluate(
      async ({ id, baseVersion }) => {
        const client = await window.opfsTest.ready;
        const replacement = await client.patch(
          'catalogue',
          'unique-winner',
          { title: 'reviewed-mine' },
          { baseVersion },
        );
        await client.resolveCommitOutcome({
          clientCommitId: id,
          resolution: 'superseded',
          replacementClientCommitId: replacement,
        });
        await client.syncUntilIdle();
      },
      { id: losing, baseVersion: winnerVersion },
    );
    expect(
      await page.evaluate(async () =>
        (await window.opfsTest.ready).query(
          "SELECT id, title FROM catalogue WHERE id IN ('unique-winner', 'unique-loser')",
        ),
      ),
    ).toEqual([{ id: 'unique-winner', title: 'reviewed-mine' }]);
    await page.evaluate(async () => {
      await (await window.opfsTest.ready).close();
    });
  } finally {
    await winner.client.close();
    winner.db.close();
    await browser.close();
  }
}, 30000);

test('OPFS refreshes a rejected base after withheld pulls and restart', async () => {
  const seed = await makeClient(freshSource, {
    actorId: 'seed',
    clientId: 'fresh-seed',
    schema: OPFS_SCHEMA,
  });
  const browser = await chromium.launch();
  try {
    seed.client.mutate([
      {
        table: 'catalogue',
        op: 'upsert',
        values: { id: 'row', project_id: 'p1', title: 'old' },
      },
    ]);
    await seed.client.syncUntilIdle();
    const page = await browser.newPage();
    await page.goto(`${server.url.href}?fresh`);
    await page.evaluate(() => window.opfsTest.open());
    await page.evaluate(async () => {
      const client = await window.opfsTest.ready;
      await client.subscribe({ project_id: 'p1' });
      await client.syncUntilIdle();
    });
    seed.client.patch('catalogue', 'row', { title: 'winner' });
    await seed.client.syncUntilIdle();
    const id = await page.evaluate(async () =>
      (await window.opfsTest.ready).mutate([
        {
          table: 'catalogue',
          op: 'patch',
          values: { id: 'row', title: 'reject' },
        },
      ]),
    );
    deferFreshPulls = 2;
    const prior = await page.evaluate(async (commitId) => {
      const client = await window.opfsTest.ready;
      await client.sync();
      const delivery = await client.commitDelivery(commitId);
      return {
        base:
          delivery.status === 'known'
            ? delivery.outcome.retainedRows?.[0]?.serverRow?.title
            : undefined,
        needed: (await client.statusSnapshot()).syncNeeded,
      };
    }, id);
    expect(prior).toEqual({ base: 'old', needed: true });
    expect(
      await page.evaluate(async (commitId) => {
        const client = await window.opfsTest.ready;
        const delivery = await client.commitDelivery(commitId);
        if (delivery.status !== 'known') throw new Error('missing outcome');
        const outcome = delivery.outcome;
        return client.proveCurrentBase(outcome, 1);
      }, id),
    ).toEqual({ proven: false, reason: 'budget_exhausted' });
    await page.reload({ waitUntil: 'load' });
    await page.evaluate(() => window.opfsTest.open());
    const after = await page.evaluate(async (commitId) => {
      const client = await window.opfsTest.ready;
      const delivery = await client.commitDelivery(commitId);
      if (delivery.status !== 'known') throw new Error('missing outcome');
      const outcome = delivery.outcome;
      const proof = await client.proveCurrentBase(outcome);
      return {
        base: proof.proven ? proof.rows[0]?.serverRow?.title : undefined,
        proven: proof.proven,
      };
    }, id);
    expect(after).toEqual({ base: 'winner', proven: true });
    freshSource.allowed['actor-1'] = { project_id: [] };
    expect(
      await page.evaluate(async (commitId) => {
        const client = await window.opfsTest.ready;
        const delivery = await client.commitDelivery(commitId);
        if (delivery.status !== 'known') throw new Error('missing outcome');
        const outcome = delivery.outcome;
        return client.proveCurrentBase(outcome);
      }, id),
    ).toEqual({ proven: false, reason: 'revoked' });
    expect(
      await page.evaluate(
        async (commitId) =>
          (await window.opfsTest.ready).commitDelivery(commitId),
        id,
      ),
    ).not.toHaveProperty('outcome.retainedRows');
    await page.evaluate(async () => (await window.opfsTest.ready).close());
  } finally {
    await seed.client.close();
    seed.db.close();
    await browser.close();
  }
}, 60000);

test('OPFS worker keeps a decision recorded before a reload and writes it', async () => {
  freshSource.allowed['actor-1'] = {
    project_id: ['p1', 'projection-handover'],
  };
  const seed = await makeClient(freshSource, {
    actorId: 'seed',
    clientId: 'decide-seed',
    schema: OPFS_SCHEMA,
  });
  const browser = await chromium.launch();
  try {
    seed.client.mutate([
      {
        table: 'catalogue',
        op: 'upsert',
        values: { id: 'decided', project_id: 'p1', title: 'old' },
      },
    ]);
    await seed.client.syncUntilIdle();
    const page = await browser.newPage();
    await page.goto(`${server.url.href}?fresh`);
    await page.evaluate(() => window.opfsTest.open());
    const { id, replacement } = await page.evaluate(async () => {
      const client = await window.opfsTest.ready;
      await client.subscribe({ project_id: 'p1' });
      await client.syncUntilIdle();
      const id = await client.mutate([
        {
          table: 'catalogue',
          op: 'patch',
          values: { id: 'decided', title: 'reject' },
        },
      ]);
      await client.syncUntilIdle();
      const delivery = await client.commitDelivery(id);
      if (delivery.status !== 'known') throw new Error('missing outcome');
      const outcome = delivery.outcome;
      const replacement = await client.replaceCommitOutcome({
        ...outcome,
        replacement: [
          {
            table: 'catalogue',
            op: 'patch',
            values: { id: 'decided', title: 'reviewed' },
          },
        ],
      });
      return { id, replacement };
    });
    await page.reload({ waitUntil: 'load' });
    await page.evaluate(() => window.opfsTest.open());
    expect(
      await page.evaluate(
        async ({ id, replacement }) => {
          const client = await window.opfsTest.ready;
          await client.syncUntilIdle();
          const original = await client.commitDelivery(id);
          const next = await client.commitDelivery(replacement);
          return {
            original:
              original.status === 'known'
                ? original.outcome.resolution
                : undefined,
            replacement:
              next.status === 'known' ? next.outcome.status : undefined,
            rows: await client.query(
              "SELECT title FROM catalogue WHERE id='decided'",
            ),
          };
        },
        { id, replacement },
      ),
    ).toEqual({
      original: 'superseded',
      replacement: 'applied',
      rows: [{ title: 'reviewed' }],
    });
    seed.client.subscribe({ project_id: 'p1' });
    await seed.client.syncUntilIdle();
    expect(
      seed.client.query("SELECT title FROM catalogue WHERE id='decided'"),
    ).toEqual([{ title: 'reviewed' }]);
    await page.evaluate(async () => (await window.opfsTest.ready).close());
  } finally {
    await seed.client.close();
    seed.db.close();
    await browser.close();
  }
}, 60000);

test('OPFS live query refused in preflight reads again on activation', async () => {
  freshSource.allowed['actor-1'] = {
    project_id: ['p1', 'projection-handover'],
  };
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(`${server.url.href}?fresh`);
    await page.evaluate(() => window.opfsTest.open());
    expect(await page.evaluate(() => window.opfsTest.gatePhases())).toEqual([
      'ready',
      'ready',
      'undefined',
      'ready',
    ]);
    await page.evaluate(async () => (await window.opfsTest.ready).close());
  } finally {
    await browser.close();
  }
}, 60000);

test('OPFS purge leaves no purged value in any file of the pool', async () => {
  const marker = 'PURGEMARKER-OPFS-51c2';
  freshSource.allowed['actor-1'] = {
    project_id: ['p1', 'projection-handover'],
  };
  const seed = await makeClient(freshSource, {
    actorId: 'seed',
    clientId: 'purge-seed',
    schema: OPFS_SCHEMA,
  });
  const browser = await chromium.launch();
  try {
    seed.client.mutate(
      Array.from({ length: 200 }, (_, i) => ({
        table: 'catalogue',
        op: 'upsert' as const,
        values: { id: `purge-${i}`, project_id: 'p1', title: `${marker} ${i}` },
      })),
    );
    await seed.client.syncUntilIdle();
    const page = await browser.newPage();
    await page.goto(`${server.url.href}?fresh`);
    await page.evaluate(() => window.opfsTest.open());
    const purged = await page.evaluate(async () => {
      const client = await window.opfsTest.ready;
      await client.subscribe({ project_id: 'p1' });
      await client.syncUntilIdle();
      const result = await client.purgeLocalData({
        purgeId: 'opfs-purge',
        targets: [{ table: 'catalogue', selectors: { project_id: ['p1'] } }],
      });
      await client.close();
      return result.purgedRows;
    });
    expect(purged).toBeGreaterThanOrEqual(200);
    await page.evaluate(() => window.opfsTest.terminate());
    const found = await page.evaluate(async (needle) => {
      const bytes = new TextEncoder().encode(needle);
      const hits: string[] = [];
      let files = 0;
      const walk = async (dir: FileSystemDirectoryHandle, path: string) => {
        for await (const [name, handle] of dir as unknown as AsyncIterable<
          [string, FileSystemHandle]
        >) {
          if (handle.kind === 'directory') {
            await walk(handle as FileSystemDirectoryHandle, `${path}/${name}`);
            continue;
          }
          files += 1;
          const data = new Uint8Array(
            await (
              await (handle as FileSystemFileHandle).getFile()
            ).arrayBuffer(),
          );
          outer: for (let i = 0; i + bytes.length <= data.length; i++) {
            for (let j = 0; j < bytes.length; j++)
              if (data[i + j] !== bytes[j]) continue outer;
            hits.push(`${path}/${name}`);
            break;
          }
        }
      };
      await walk(await navigator.storage.getDirectory(), '');
      return { files, hits };
    }, marker);
    expect(found.files).toBeGreaterThan(0);
    expect(found.hits).toEqual([]);
  } finally {
    await seed.client.close();
    seed.db.close();
    await browser.close();
  }
}, 60000);

test('OPFS offline inserts use a facility write scope across restart and revocation', async () => {
  alternativeSource.allowed.seed = { project_id: ['p1', 'p2'] };
  alternativeSource.allowed.reader = { row_id: ['old'] };
  const seed = await makeClient(alternativeSource, {
    actorId: 'seed',
    clientId: 'alternative-seed',
    schema: OPFS_ALTERNATIVE_SCOPE_SCHEMA,
  });
  const reader = await makeClient(alternativeSource, {
    actorId: 'reader',
    clientId: 'alternative-reader',
    schema: OPFS_ALTERNATIVE_SCOPE_SCHEMA,
  });
  const browser = await chromium.launch();
  try {
    await seed.client.mutate([
      {
        table: 'catalogue',
        op: 'upsert',
        values: { id: 'old', project_id: 'p1', title: 'old' },
      },
      {
        table: 'catalogue',
        op: 'upsert',
        values: { id: 'other', project_id: 'p1', title: 'other' },
      },
      {
        table: 'catalogue',
        op: 'upsert',
        values: { id: 'foreign', project_id: 'p2', title: 'private' },
      },
    ]);
    await seed.client.syncUntilIdle();
    reader.client.subscribe({ row_id: 'old' });
    await reader.client.syncUntilIdle();
    expect(reader.client.query('SELECT id FROM catalogue')).toEqual([
      { id: 'old' },
    ]);
    const page = await browser.newPage();
    await page.goto(server.url.href);
    await page.evaluate(
      (schema) => window.opfsTest.open(false, schema),
      OPFS_ALTERNATIVE_SCOPE_SCHEMA,
    );
    const coverageBefore = await page.evaluate(async () => {
      const client = await window.opfsTest.ready;
      const base = { variable: 'project_id' };
      await client.setWindow(base, ['p1']);
      return (
        await client.snapshotRead({
          statements: [],
          coverage: [{ table: 'catalogue', base, units: ['p1'] }],
        })
      ).coverage.complete;
    });
    expect(coverageBefore).toBe(false);
    await page.evaluate(async () => {
      const client = await window.opfsTest.ready;
      await client.syncUntilIdle();
      const base = { variable: 'project_id' };
      if (
        !(
          await client.snapshotRead({
            statements: [],
            coverage: [{ table: 'catalogue', base, units: ['p1'] }],
          })
        ).coverage.complete
      )
        throw new Error('facility coverage did not complete');
      await client.mutate([
        {
          table: 'catalogue',
          op: 'upsert',
          values: { id: 'offline', project_id: 'p1', title: 'offline' },
        },
      ]);
    });
    await page.reload({ waitUntil: 'load' });
    await page.evaluate(
      (schema) => window.opfsTest.open(false, schema),
      OPFS_ALTERNATIVE_SCOPE_SCHEMA,
    );
    expect(
      await page.evaluate(async () => {
        const client = await window.opfsTest.ready;
        await client.syncUntilIdle();
        return client.query('SELECT id FROM catalogue ORDER BY id');
      }),
    ).toEqual([{ id: 'offline' }, { id: 'old' }, { id: 'other' }]);
    await reader.client.syncUntilIdle();
    expect(reader.client.query('SELECT id FROM catalogue')).toEqual([
      { id: 'old' },
    ]);
    alternativeSource.allowed['actor-1'] = { project_id: [] };
    await page.evaluate(async () => {
      const client = await window.opfsTest.ready;
      await client.mutate([
        {
          table: 'catalogue',
          op: 'upsert',
          values: { id: 'revoked', project_id: 'p1', title: 'revoked' },
        },
      ]);
      await client.syncUntilIdle();
    });
    expect(
      await alternativeSource.storage.getRow(PARTITION, 'catalogue', 'revoked'),
    ).toBeUndefined();
    expect(
      await page.evaluate(async () =>
        (await window.opfsTest.ready).query('SELECT id FROM catalogue'),
      ),
    ).toEqual([]);
    expect(
      await page.evaluate(async () => {
        const client = await window.opfsTest.ready;
        const base = { variable: 'project_id' };
        return (
          await client.snapshotRead({
            statements: [],
            coverage: [{ table: 'catalogue', base, units: ['p1'] }],
          })
        ).coverage.complete;
      }),
    ).toBe(false);
    await page.evaluate(async () => (await window.opfsTest.ready).close());
  } finally {
    await seed.client.close();
    seed.db.close();
    await reader.client.close();
    reader.db.close();
    await browser.close();
  }
}, 60000);

test('OPFS 89→90 drops old scopes/windows and reloads after a compatible 91 bump', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    await page.goto(server.url.href);
    await page.evaluate(
      (schema) => window.opfsTest.open(false, schema),
      OPFS_SCOPE_SCHEMAS[0]!,
    );
    const id = await page.evaluate(async () => {
      const client = await window.opfsTest.ready;
      await client.subscribe({ theatre_calendar_id: 'p1' });
      await client.setWindow({ variable: 'theatre_calendar_id' }, ['p1']);
      await client.mutate([
        {
          table: 'catalogue',
          op: 'upsert',
          values: { id: 'scope-offline', project_id: 'p1', title: 'offline' },
        },
      ]);
      return client.clientId;
    });
    await page.reload({ waitUntil: 'load' });
    await page.evaluate(
      (schema) => window.opfsTest.open(false, schema),
      OPFS_SCOPE_SCHEMAS[1]!,
    );
    expect(
      await page.evaluate(
        async (unit) => {
          const client = await window.opfsTest.ready;
          return {
            id: client.clientId,
            old: await client.unit(unit),
            window: await client.windowState({
              variable: 'theatre_calendar_id',
            }),
            pending: (await client.pendingCommits()).length,
          };
        },
        unitId({ theatre_calendar_id: 'p1' }),
      ),
    ).toEqual({
      id,
      old: undefined,
      window: { units: [], pending: [], revoked: [] },
      pending: 1,
    });
    await page.evaluate(async () => {
      const client = await window.opfsTest.ready;
      await client.subscribe({ calendar_theatre_id: 'p1' });
      await client.syncUntilIdle();
    });
    const calendar = unitId({ calendar_theatre_id: 'p1' });
    const catchup = (unit: string) =>
      page.evaluate(
        async (id) =>
          (
            await (
              await window.opfsTest.ready
            ).snapshotRead({ statements: [], units: [id] })
          ).units[0],
        unit,
      );
    const settled = await catchup(calendar);
    expect(settled).toMatchObject({ live: true });
    await page.reload({ waitUntil: 'load' });
    await page.evaluate(
      (schema) => window.opfsTest.open(false, schema),
      OPFS_SCOPE_SCHEMAS[1]!,
    );
    expect(await catchup(calendar)).toEqual(settled);
    await page.reload({ waitUntil: 'load' });
    await page.evaluate(
      (schema) => window.opfsTest.open(false, schema),
      OPFS_SCOPE_SCHEMAS[2]!,
    );
    expect(await catchup(calendar)).toMatchObject({ cursor: -1 });
    // A reload immediately after the schema reset, followed by a second reload.
    for (let i = 0; i < 2; i++) {
      await page.reload({ waitUntil: 'load' });
      await page.evaluate(
        (schema) => window.opfsTest.open(false, schema),
        OPFS_SCOPE_SCHEMAS[2]!,
      );
    }
    expect(
      await page.evaluate(async () => {
        const client = await window.opfsTest.ready;
        await client.syncUntilIdle();
        return {
          rows: await client.query('SELECT id, title FROM catalogue'),
          pending: (await client.pendingCommits()).length,
          probe: await window.opfsTest.probe(),
        };
      }),
    ).toMatchObject({
      rows: [{ id: 'scope-offline', title: 'offline' }],
      pending: 0,
      probe: { ftsIntegrity: 'ok', integrity: [{ integrity_check: 'ok' }] },
    });
    expect(errors).toEqual([]);
    await page.evaluate(async () => (await window.opfsTest.ready).close());
  } finally {
    await browser.close();
  }
}, 60000);

test('OPFS replica keeps its pending writes across a relaxed required column', async () => {
  // SPEC §2.4: the server upgrades its populated store in place; the
  // persistent browser replica resets the relaxed table and replays.
  const seed = await makeClient(relaxSource, {
    clientId: 'relax-seed',
    schema: OPFS_RELAX_SCHEMAS[0]!,
  });
  await seed.client.mutate(
    ['kept', 'second'].map((title, i) => ({
      table: 'catalogue',
      op: 'upsert',
      values: { id: `r${i + 1}`, project_id: 'p1', title },
    })),
  );
  await seed.client.syncUntilIdle();
  await seed.client.close();
  seed.db.close();
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(server.url.href);
    await page.evaluate(
      (schema) => window.opfsTest.open(false, schema),
      OPFS_RELAX_SCHEMAS[0]!,
    );
    await page.evaluate(async () => {
      const client = await window.opfsTest.ready;
      await client.subscribe({ project_id: 'p1' });
      await client.syncUntilIdle();
      await client.mutate([
        {
          table: 'catalogue',
          op: 'upsert',
          values: { id: 'r3', project_id: 'p1', title: 'offline' },
        },
        {
          table: 'catalogue',
          op: 'patch',
          values: { id: 'r2', title: 'patched' },
        },
      ]);
    });
    relaxSchema = OPFS_RELAX_SCHEMAS[1]!;
    await relaxSource.storage.ensureSchema(compileSchema(relaxSchema));
    await page.reload({ waitUntil: 'load' });
    await page.evaluate(
      (schema) => window.opfsTest.open(false, schema),
      OPFS_RELAX_SCHEMAS[1]!,
    );
    expect(
      await page.evaluate(async () => {
        const client = await window.opfsTest.ready;
        const pending = (await client.pendingCommits()).length;
        await client.syncUntilIdle();
        await client.mutate([
          {
            table: 'catalogue',
            op: 'upsert',
            values: { id: 'r4', project_id: 'p1', title: null },
          },
        ]);
        await client.syncUntilIdle();
        return {
          pending,
          rows: await client.query(
            'SELECT id, title FROM catalogue ORDER BY id',
          ),
          left: (await client.pendingCommits()).length,
          probe: await window.opfsTest.probe(),
        };
      }),
    ).toMatchObject({
      pending: 1,
      rows: [
        { id: 'r1', title: 'kept' },
        { id: 'r2', title: 'patched' },
        { id: 'r3', title: 'offline' },
        { id: 'r4', title: null },
      ],
      left: 0,
      probe: { integrity: [{ integrity_check: 'ok' }] },
    });
    const stored = await relaxSource.storage.getRow(
      PARTITION,
      'catalogue',
      'r4',
    );
    expect(stored).toBeDefined();
    expect(errors).toEqual([]);
    await page.evaluate(async () => (await window.opfsTest.ready).close());
  } finally {
    await browser.close();
  }
}, 60000);

test('development Vite direct client registers only until close', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(new URL('/development/', server.url).href);
    const observed = await page.evaluate(() => window.directRegistryProbe());
    expect(observed.registryPresent).toBe(true);
    expect(observed.entriesAfterClose).toBe(0);
    expect(observed.rows).toEqual([{ id: 'local-direct', title: 'private' }]);
  } finally {
    await browser.close();
  }
}, 60000);

test('production Vite direct client refuses an explicitly configured development registry', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(new URL('/production-explicit/', server.url).href);
    const observed = await page.evaluate(() => window.directRegistryProbe());
    expect(observed.registryPresent).toBe(false);
    expect(observed.entriesAfterClose).toBeNull();
    expect(observed.rows).toEqual([{ id: 'local-direct', title: 'private' }]);
    expect(observed.scopes).toContainEqual(
      expect.objectContaining({
        id: unitId({ project_id: 'p1' }),
        scopes: { project_id: 'p1' },
      }),
    );
  } finally {
    await browser.close();
  }
}, 60000);

test('production Vite leader and follower expose no development registry', async () => {
  const browser = await chromium.launch();
  const context = await browser.newContext();
  try {
    const owner = await context.newPage();
    await owner.goto(new URL('/production/', server.url).href);
    await owner.evaluate(() => window.opfsTest.open());
    await owner.evaluate(async () => {
      const client = await window.opfsTest.ready;
      await client.subscribe({ project_id: 'p1' });
      await client.syncUntilIdle();
    });
    const follower = await context.newPage();
    await follower.goto(new URL('/production/', server.url).href);
    await follower.evaluate(() => window.opfsTest.open());
    for (const [page, role] of [
      [owner, 'leader'],
      [follower, 'follower'],
    ] as const) {
      const observed = await page.evaluate(async () => {
        const client = await window.opfsTest.ready;
        return {
          role: client.role,
          processPresent: 'process' in globalThis,
          registryPresent: '__SYNCULAR__' in globalThis,
          rows: await client.query(
            "SELECT id FROM catalogue WHERE id >= 'code-03997' ORDER BY id LIMIT 3",
          ),
          units: await client.units(),
        };
      });
      expect(observed.role).toBe(role);
      expect(observed.processPresent).toBe(false);
      expect(observed.registryPresent).toBe(false);
      expect(observed.rows).toEqual([
        { id: 'code-03997' },
        { id: 'code-03998' },
        { id: 'code-03999' },
      ]);
      expect(observed.units).toContainEqual(
        expect.objectContaining({
          id: unitId({ project_id: 'p1' }),
          scopes: { project_id: 'p1' },
        }),
      );
    }
    await follower.evaluate(async () => (await window.opfsTest.ready).close());
    await owner.evaluate(async () => (await window.opfsTest.ready).close());
  } finally {
    await browser.close();
  }
}, 60000);

test('OPFS leader and follower observe network and HTTP failure evidence and recovery', async () => {
  const browser = await chromium.launch();
  try {
    for (const kind of ['network', 'status'] as const) {
      const context = await browser.newContext();
      try {
        const owner = await context.newPage();
        await owner.goto(server.url.href);
        await owner.evaluate(() => window.opfsTest.open());
        const follower = await context.newPage();
        await follower.goto(server.url.href);
        await follower.evaluate(() => window.opfsTest.open());
        expect(
          await owner.evaluate(async () => (await window.opfsTest.ready).role),
        ).toBe('leader');
        expect(
          await follower.evaluate(
            async () => (await window.opfsTest.ready).role,
          ),
        ).toBe('follower');
        await context.route('**/sync', (route) =>
          kind === 'network'
            ? route.abort('failed')
            : route.fulfill({ status: 500, body: 'private-response-secret' }),
        );
        await Promise.all([
          owner.evaluate(() => window.opfsTest.watchRound('failed')),
          follower.evaluate(() => window.opfsTest.watchRound('failed')),
        ]);
        const failed = await owner.evaluate(async () => {
          try {
            await (await window.opfsTest.ready).sync();
            return false;
          } catch {
            return true;
          }
        });
        expect(failed).toBe(true);
        const evidence = await Promise.all([
          owner.evaluate(() => window.opfsTest.evidence),
          follower.evaluate(() => window.opfsTest.evidence),
        ]);
        for (const [progress, diagnostics] of evidence) {
          expect(progress.causeKind).toBe(kind);
          expect(progress.httpStatus).toBe(kind === 'status' ? 500 : undefined);
          expect(diagnostics.lastRound?.status).toBe('failed');
          if (diagnostics.lastRound?.status !== 'failed')
            throw new Error('missing failed round');
          expect(diagnostics.lastRound.causeKind).toBe(kind);
          expect(diagnostics.lastRound.httpStatus).toBe(
            kind === 'status' ? 500 : undefined,
          );
          expect(diagnostics.host.connectivity).toBe(
            kind === 'network' ? 'offline' : 'online',
          );
        }
        expect(JSON.stringify(evidence)).not.toContain(
          'private-response-secret',
        );
        await context.unroute('**/sync');
        await Promise.all([
          owner.evaluate(() => window.opfsTest.watchRound('complete')),
          follower.evaluate(() => window.opfsTest.watchRound('complete')),
        ]);
        await owner.evaluate(async () => (await window.opfsTest.ready).sync());
        const recovered = await Promise.all([
          owner.evaluate(() => window.opfsTest.evidence),
          follower.evaluate(() => window.opfsTest.evidence),
        ]);
        for (const [progress, diagnostics] of recovered) {
          expect(progress.causeKind).toBeUndefined();
          expect(progress.httpStatus).toBeUndefined();
          expect(diagnostics.lastRound?.status).toBe('succeeded');
          expect(diagnostics.host.connectivity).toBe('online');
        }
        await follower.evaluate(async () =>
          (await window.opfsTest.ready).close(),
        );
        await owner.evaluate(async () => (await window.opfsTest.ready).close());
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
}, 60000);

test('OPFS follower resumes projection pending work after leader handover', async () => {
  const browser = await chromium.launch();
  const context = await browser.newContext();
  try {
    const schema = {
      ...OPFS_SCHEMA,
      tables: [
        {
          ...OPFS_SCHEMA.tables[0]!,
          localProjections: [
            {
              name: 'local_titles',
              generation: '1',
              columns: [{ name: 'title', declaredType: 'string' as const }],
              fts: { tokenize: 'unicode61', columns: ['title'] },
            },
          ],
        },
      ],
    };
    const url = new URL('/?fresh', server.url).href;
    const owner = await context.newPage();
    await owner.goto(url);
    await owner.evaluate((input) => window.opfsTest.open(false, input), schema);
    const follower = await context.newPage();
    await follower.goto(url);
    await follower.evaluate(
      (input) => window.opfsTest.open(false, input),
      schema,
    );
    const before = await follower.evaluate(async () => {
      const client = await window.opfsTest.ready;
      await client.subscribe({ project_id: 'projection-handover' });
      const pending = Promise.withResolvers<string>();
      const unlisten = client.onProjectionPending((event) =>
        pending.resolve(event.name),
      );
      await client.mutate(
        ['projection-handover-1', 'projection-handover-2'].map((id) => ({
          table: 'catalogue',
          op: 'upsert' as const,
          values: {
            id,
            project_id: 'projection-handover',
            title: `sealed value ${id}`,
          },
        })),
      );
      const pendingName = await pending.promise;
      unlisten();
      await client.syncUntilIdle();
      const batch = await client.projectionPending('local_titles', 10000);
      const entries = batch.entries.filter((entry) =>
        entry.sourceId.startsWith('projection-handover-'),
      );
      await client.writeProjection('local_titles', batch.epoch, [
        { ...entries[0]!, values: null },
      ]);
      return {
        pendingName,
        role: client.role,
        epoch: batch.epoch,
        remaining: entries.slice(1),
      };
    });
    expect(before.role).toBe('follower');
    expect(before.pendingName).toBe('local_titles');
    expect(before.remaining.map((entry) => entry.sourceId)).toEqual([
      'projection-handover-2',
    ]);
    expect(follower.workers()).toHaveLength(0);
    await owner.close();
    await follower.waitForFunction(
      async () => (await window.opfsTest.ready).role === 'leader',
    );
    const after = await follower.evaluate(async () => {
      const client = await window.opfsTest.ready;
      const batch = await client.projectionPending('local_titles', 10000);
      const remaining = batch.entries.filter((entry) =>
        entry.sourceId.startsWith('projection-handover-'),
      );
      const result = await client.writeProjection(
        'local_titles',
        batch.epoch,
        remaining.map((entry) => ({
          ...entry,
          values: { title: 'derived handover' },
        })),
      );
      const hits = await client.query(
        "SELECT title FROM local_titles WHERE local_titles MATCH 'handover'",
      );
      await client.close();
      return { epoch: batch.epoch, remaining, result, hits };
    });
    expect(after).toEqual({
      epoch: before.epoch,
      remaining: before.remaining,
      result: { written: ['projection-handover-2'], stale: [] },
      hits: [{ title: 'derived handover' }],
    });
  } finally {
    await browser.close();
  }
}, 60000);

test('OPFS live second tab follows the leader and promotes after reload', async () => {
  const browser = await chromium.launch();
  const context = await browser.newContext();
  try {
    const owner = await context.newPage();
    await owner.goto(server.url.href);
    await owner.evaluate(() => window.opfsTest.open());
    const follower = await context.newPage();
    await follower.goto(server.url.href);
    await follower.evaluate(() => window.opfsTest.open());
    expect(
      await follower.evaluate(async () => (await window.opfsTest.ready).role),
    ).toBe('follower');
    expect(follower.workers()).toHaveLength(0);
    await follower.evaluate(async () =>
      (await window.opfsTest.ready).mutate([
        {
          table: 'catalogue',
          op: 'upsert',
          values: {
            id: 'through-follower',
            project_id: 'p1',
            title: 'follower',
          },
        },
      ]),
    );
    await owner.reload({ waitUntil: 'load' });
    await follower.waitForFunction(
      async () => (await window.opfsTest.ready).role === 'leader',
    );
    await owner.evaluate(() => window.opfsTest.open());
    expect(
      await owner.evaluate(async () => (await window.opfsTest.ready).role),
    ).toBe('follower');
    expect(
      await owner.evaluate(async () =>
        (await window.opfsTest.ready).query('SELECT id FROM catalogue'),
      ),
    ).toEqual([{ id: 'through-follower' }]);
    await owner.evaluate(async () => (await window.opfsTest.ready).close());
    await follower.evaluate(async () => (await window.opfsTest.ready).close());
  } finally {
    await browser.close();
  }
}, 60000);

test('OPFS pagehide closes handles during bootstrap and survives a double reload', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(server.url.href);
    await page.evaluate(() => window.opfsTest.open());
    const id = await page.evaluate(async () => {
      const client = await window.opfsTest.ready;
      await client.sync();
      await client.subscribe({ project_id: 'p1' });
      await window.opfsTest.arm('after-chunk');
      void client.syncUntilIdle().catch(() => {});
      await window.opfsTest.crash;
      return client.clientId;
    });
    // No close RPC or explicit worker termination: production pagehide owns it.
    await page.reload({ waitUntil: 'load' });
    await page.evaluate(() => window.opfsTest.open());
    expect(
      await page.evaluate(async () => {
        const client = await window.opfsTest.ready;
        return {
          id: client.clientId,
          count: (await client.query('SELECT count(*) AS n FROM catalogue'))[0]
            ?.n,
          probe: await window.opfsTest.probe(),
        };
      }),
    ).toMatchObject({
      id,
      count: 1024,
      probe: { ftsIntegrity: 'ok', integrity: [{ integrity_check: 'ok' }] },
    });
    await page.reload({ waitUntil: 'load' });
    await page.evaluate(() => window.opfsTest.open());
    expect(
      await page.evaluate(async () => {
        const client = await window.opfsTest.ready;
        await client.syncUntilIdle();
        return {
          id: client.clientId,
          count: (await client.query('SELECT count(*) AS n FROM catalogue'))[0]
            ?.n,
          probe: await window.opfsTest.probe(),
        };
      }),
    ).toMatchObject({
      id,
      count: 4000,
      probe: { ftsIntegrity: 'ok', integrity: [{ integrity_check: 'ok' }] },
    });
    expect(errors).toEqual([]);
    await page.evaluate(async () => (await window.opfsTest.ready).close());
  } finally {
    await browser.close();
  }
}, 60000);

test('OPFS ACK-only sparse moves survive reload and fetch their own images next round', async () => {
  const browser = await chromium.launch();
  let release: (() => void) | undefined;
  try {
    const page = await browser.newPage();
    await page.goto(server.url.href);
    await page.evaluate(async () => {
      await window.opfsTest.open();
      const client = await window.opfsTest.ready;
      await client.subscribe({ project_id: 'p1' });
      await client.syncUntilIdle();
      await client.mutate([
        {
          op: 'upsert',
          table: 'catalogue',
          values: { id: 'ack-gap-row', project_id: 'p1', title: '100/v1' },
        },
      ]);
      await client.syncUntilIdle();
    });
    let remaining = 4;
    let entered!: () => void;
    const captured = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    await page.route('**/sync', async (route) => {
      const response = await route.fetch();
      if (remaining-- > 0) {
        const message = decodeMessage(new Uint8Array(await response.body()));
        if (message.msgKind !== 'response')
          throw new Error('expected response');
        if (first) {
          first = false;
          entered();
          await barrier;
        }
        await route.fulfill({
          response,
          body: Buffer.from(
            encodeMessage({
              ...message,
              frames: message.frames.filter((frame) =>
                [
                  'RESP_HEADER',
                  'LEASE',
                  'PUSH_RESULT',
                  'PUSH_RESULT_DETAILS',
                ].includes(frame.type),
              ),
            }),
          ),
        });
      } else await route.fulfill({ response });
    });
    const round = page.evaluate(async () => {
      const client = await window.opfsTest.ready;
      await client.patch('catalogue', 'ack-gap-row', { title: '200/v2' });
      return client.sync();
    });
    await captured;
    await page.evaluate(async () =>
      (await window.opfsTest.ready).patch('catalogue', 'ack-gap-row', {
        title: '300/v3',
      }),
    );
    release!();
    expect((await round).applied).toHaveLength(1);
    const second = await page.evaluate(async () => {
      const client = await window.opfsTest.ready;
      const report = await client.sync();
      return {
        report,
        rows: await client.query('SELECT title FROM catalogue WHERE id=?', [
          'ack-gap-row',
        ]),
        pending: await client.pendingCommits(),
      };
    });
    expect(second.report.applied).toHaveLength(1);
    expect(second.pending).toEqual([]);
    expect(second.rows).toEqual([{ title: '300/v3' }]);
    await page.evaluate(async () => (await window.opfsTest.ready).sync());
    await page.evaluate(async () => (await window.opfsTest.ready).close());
    await page.reload({ waitUntil: 'load' });
    await page.evaluate(() => window.opfsTest.open());
    const reopened = await page.evaluate(async () => {
      const client = await window.opfsTest.ready;
      const before = await client.query(
        'SELECT title FROM catalogue WHERE id=?',
        ['ack-gap-row'],
      );
      const status = await client.statusSnapshot();
      await client.sync();
      return {
        before,
        after: await client.query('SELECT title FROM catalogue WHERE id=?', [
          'ack-gap-row',
        ]),
        status,
      };
    });
    expect(reopened.before).toEqual([{ title: '300/v3' }]);
    expect(reopened.after).toEqual(reopened.before);
    expect(reopened.status.syncNeeded).toBe(true);
    const next = await page.evaluate(async () => {
      const client = await window.opfsTest.ready;
      const report = await client.sync();
      return {
        report,
        rows: await client.query(
          'SELECT title,_sync_version AS version FROM catalogue WHERE id=?',
          ['ack-gap-row'],
        ),
      };
    });
    expect(next.report.commitsApplied).toBe(2);
    expect(next.rows[0]?.title).toBe('300/v3');
    expect(Number(next.rows[0]?.version)).toBeGreaterThan(0);
    await page.evaluate(async () => (await window.opfsTest.ready).close());
  } finally {
    release?.();
    await browser.close();
  }
}, 60000);

test('OPFS ACK automatically pulls its own image without a realtime wake', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(server.url.href);
    const seedVersion = await page.evaluate(async () => {
      await window.opfsTest.open(false, undefined, true);
      const client = await window.opfsTest.ready;
      await client.subscribe({ project_id: 'p1' });
      await client.syncUntilIdle();
      await client.mutate([
        {
          op: 'upsert',
          table: 'catalogue',
          values: {
            id: 'auto-ack-row',
            project_id: 'p1',
            title: 'auto 100/v1',
          },
        },
      ]);
      await client.syncUntilIdle();
      return Number(
        (
          await client.query(
            'SELECT _sync_version AS version FROM catalogue WHERE id=?',
            ['auto-ack-row'],
          )
        )[0]?.version,
      );
    });
    let rounds = 0;
    await page.route('**/sync', async (route) => {
      const response = await route.fetch();
      const message = decodeMessage(new Uint8Array(await response.body()));
      if (message.msgKind !== 'response') throw new Error('expected response');
      if (++rounds === 1) {
        expect(
          message.frames.some((frame) => frame.type === 'PUSH_RESULT'),
        ).toBe(true);
        await route.fulfill({
          response,
          body: Buffer.from(
            encodeMessage({
              ...message,
              frames: message.frames.filter((frame) =>
                [
                  'RESP_HEADER',
                  'LEASE',
                  'PUSH_RESULT',
                  'PUSH_RESULT_DETAILS',
                ].includes(frame.type),
              ),
            }),
          ),
        });
      } else {
        if (rounds === 2)
          expect(message.frames.some((frame) => frame.type === 'COMMIT')).toBe(
            true,
          );
        await route.fulfill({ response });
      }
    });
    const row = await page.evaluate(async (seedVersion) => {
      const client = await window.opfsTest.ready;
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const stop = client.onChange(() => {
          void client
            .query(
              'SELECT title,_sync_version AS version FROM catalogue WHERE id=?',
              ['auto-ack-row'],
            )
            .then((rows) => {
              const row = rows[0];
              if (
                row?.title === 'auto 300/v3' &&
                Number(row.version) > seedVersion
              ) {
                stop();
                resolve(row);
              }
            }, reject);
        });
        void client
          .patch('catalogue', 'auto-ack-row', { title: 'auto 300/v3' })
          .catch(reject);
      });
    }, seedVersion);
    expect(row.title).toBe('auto 300/v3');
    expect(Number(row.version)).toBeGreaterThan(seedVersion);
    expect(rounds).toBeGreaterThanOrEqual(2);
    await page.evaluate(async () => (await window.opfsTest.ready).close());
  } finally {
    await browser.close();
  }
}, 60000);

test('OPFS listeners of a page reached by navigation receive pushes', async () => {
  const writer = await makeClient(source, {
    clientId: 'navigation-writer',
    schema: OPFS_SCHEMA,
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${server.url.href}#navigate`);
    // Leave while the first page's worker still bootstraps the unit.
    await page.evaluate(async () => {
      await window.opfsTest.activated;
      await (await window.opfsTest.ready).subscribe({ project_id: 'p1' });
    });
    await page.goto(new URL('/second/#navigate', server.url).href);
    const settled = await page.evaluate(async () => {
      await window.opfsTest.activated;
      const client = await window.opfsTest.ready;
      await client.syncUntilIdle();
      return {
        role: client.role,
        progress: window.opfsTest.progress.map((value) => value.state),
        rounds: window.opfsTest.diagnostics.map(
          (snapshot) => snapshot.lastRound?.status,
        ),
        changes: window.opfsTest.changes,
      };
    });
    expect(settled.role).toBe('leader');
    expect(settled.progress.at(-1)).toBe('complete');
    expect(settled.rounds.at(-1)).toBe('succeeded');

    writer.client.subscribe({ project_id: 'p1' });
    await writer.client.syncUntilIdle();
    writer.client.mutate([
      {
        table: 'catalogue',
        op: 'upsert',
        values: { id: 'navigation-row', project_id: 'p1', title: 'pushed' },
      },
    ]);
    await writer.client.syncUntilIdle();
    const pushed = await page.evaluate(async () => {
      const client = await window.opfsTest.ready;
      await client.sync();
      return {
        progress: window.opfsTest.progress.map((value) => value.state),
        rounds: window.opfsTest.diagnostics.length,
        changes: window.opfsTest.changes,
        row: await client.query(
          "SELECT title FROM catalogue WHERE id = 'navigation-row'",
        ),
      };
    });
    expect(pushed.row).toEqual([{ title: 'pushed' }]);
    expect(pushed.progress.slice(settled.progress.length)).toContain(
      'complete',
    );
    expect(pushed.rounds).toBeGreaterThan(settled.rounds.length);
    expect(pushed.changes).toBeGreaterThan(settled.changes);
    expect(errors).toEqual([]);
    await page.evaluate(async () => (await window.opfsTest.ready).close());
  } finally {
    await writer.client.close();
    writer.db.close();
    await browser.close();
  }
}, 60000);
