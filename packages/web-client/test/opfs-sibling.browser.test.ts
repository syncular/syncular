import { afterAll, beforeAll, expect, test } from 'bun:test';
import { dirname, join } from 'node:path';
import { chromium } from 'playwright';
import {
  CRASH_REPLICA,
  type FenceEvidence,
  JOURNAL_REPLICA,
  type JournalEvidence,
  SIBLING_FLOOR,
  SIBLING_NAME,
  SIBLING_REPLICA,
  SIBLING_SECOND,
  type SiblingEvidence,
} from './opfs-sibling-fixture';
import type {} from './opfs-sibling-page';

/**
 * The three vendor files the sqlite-wasm ESM build needs: the module itself,
 * the wasm binary it fetches relative to its own URL, and the async proxy.
 */
const VENDOR_FILES = [
  '/vendor/index.mjs',
  '/vendor/sqlite3.wasm',
  '/vendor/sqlite3-opfs-async-proxy.js',
];

/**
 * Interposed between the built fixtures' `@sqlite.org/sqlite-wasm` specifier
 * (string-rewritten below, the same way the OPFS bootstrap fixture serves the
 * vendor module) and the real vendor module. It changes no behaviour; it only
 * records the pool util the adapter installs, so the test can read the pool's
 * real `getFileNames()`/`getCapacity()`, and counts every sync access handle
 * `flush()`, the call a slow disk or a scanning antivirus stretches.
 *
 * A second `sqlite3InitModule()` cannot substitute for this: each call makes a
 * distinct sqlite3 instance, and a second instance cannot open a pool
 * directory another instance already owns.
 */
const SQLITE_SHIM = `
import realInit from '/vendor/index.mjs';
export default async function init(config) {
  const sqlite3 = await realInit(config);
  if (globalThis.__sahFlushes === undefined) {
    globalThis.__sahFlushes = 0;
    const flush = FileSystemSyncAccessHandle.prototype.flush;
    FileSystemSyncAccessHandle.prototype.flush = function () {
      globalThis.__sahFlushes++;
      return flush.call(this);
    };
  }
  const pools = (globalThis.__sahPools ??= new Map());
  const install = sqlite3.installOpfsSAHPoolVfs;
  sqlite3.installOpfsSAHPoolVfs = async (options = {}) => {
    const util = await install.call(sqlite3, options);
    pools.set(options.directory ?? options.name, util);
    return util;
  };
  return sqlite3;
}
`;

let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: [
      join(import.meta.dir, 'opfs-sibling-page.ts'),
      join(import.meta.dir, 'opfs-sibling-worker.ts'),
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
              '"/opfs-sibling-sqlite.js"',
            ),
          ] as const,
      ),
    ),
  );
  const vendor = dirname(
    Bun.resolveSync('@sqlite.org/sqlite-wasm', import.meta.dir),
  );
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === '/')
        return new Response(
          '<!doctype html><script type="module" src="/opfs-sibling-page.js"></script>',
          { headers: { 'Content-Type': 'text/html' } },
        );
      const asset = assets.get(pathname);
      if (asset !== undefined)
        return new Response(asset, {
          headers: { 'Content-Type': 'text/javascript' },
        });
      if (pathname === '/opfs-sibling-sqlite.js')
        return new Response(SQLITE_SHIM, {
          headers: { 'Content-Type': 'text/javascript' },
        });
      if (VENDOR_FILES.includes(pathname))
        return new Response(
          Bun.file(join(vendor, pathname.slice('/vendor/'.length))),
        );
      return new Response('not found', { status: 404 });
    },
  });
}, 60000);

afterAll(async () => {
  await server?.stop(true);
});

const sorted = (names: string[]): string[] => [...names].sort();
const replicaFiles = [
  `/${SIBLING_REPLICA}.db`,
  `/${SIBLING_REPLICA}.db-journal`,
];

test('OPFS SAH pool drives the RFC 0005 sibling container', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(server.url.href);
    const evidence: SiblingEvidence = await page.evaluate(() =>
      window.opfsSiblingTest.run(),
    );
    expect(errors).toEqual([]);

    // The adapter's own pool, observed through the real pool util. Default
    // capacity is sqlite-wasm's 6; the replica and its truncated journal are
    // the associated files.
    expect(evidence.capacity).toBe(6);
    expect(evidence.pausedAfterClose).toBe(true);
    expect(evidence.reopenedRoot).toEqual([{ id: 1, note: 'replica' }]);
    expect(sorted(evidence.filesAfterReplicaOpen)).toEqual(replicaFiles);
    expect(evidence.fileCountAfterReplicaOpen).toBe(2);
    expect(evidence.replicaTables).toEqual(['replica_only']);

    // 2. `siblingExists` is false before creation and creates nothing: the
    // pool's file list is identical across the probes.
    expect(evidence.existsBeforeCreate).toBe(false);
    expect(evidence.existsBeforeSecond).toBe(false);
    expect(evidence.filesAfterProbe).toEqual(evidence.filesAfterReplicaOpen);
    expect(evidence.fileCountAfterProbe).toBe(2);

    // 3. A sibling handle creates a '/'-prefixed pool file that survives the
    // handle's close and reopens with its row intact.
    expect(evidence.existsAfterCreate).toBe(true);
    expect(evidence.existsAfterClose).toBe(true);
    expect(sorted(evidence.filesAfterCreate)).toEqual(
      sorted([...replicaFiles, `/${SIBLING_NAME}.db`]),
    );
    expect(evidence.siblingTables).toEqual(['sibling_only']);
    expect(evidence.siblingVisibleTables).toEqual(['sibling_only']);
    expect(evidence.row).toEqual([{ id: 1, note: 'container' }]);

    // 4. D3: the replica connection never sees the sibling's table.
    expect(evidence.replicaTablesWhileSiblingOpen).toEqual(['replica_only']);

    // 5. Capacity headroom: replica + one live sibling still leaves room for a
    // second sibling, which is removable again.
    expect(evidence.capacityWhileTwoSiblings).toBe(6);
    expect(evidence.secondSiblingExists).toBe(true);
    expect(sorted(evidence.filesAfterSecondCreate)).toEqual(
      sorted([...replicaFiles, `/${SIBLING_NAME}.db`, `/${SIBLING_SECOND}.db`]),
    );
    expect(evidence.secondSiblingExistsAfterRemove).toBe(false);
    expect(sorted(evidence.filesAfterSecondRemove)).toEqual(
      sorted([...replicaFiles, `/${SIBLING_NAME}.db`]),
    );

    // 6. `removeFile` removes the file from the pool, and reopening the name
    // gets an empty database — the bytes, not just the name, are gone.
    expect(evidence.existsAfterRemove).toBe(false);
    expect(sorted(evidence.filesAfterRemove)).toEqual(replicaFiles);
    expect(evidence.freshTables).toEqual([]);
    expect(sorted(evidence.filesAtEnd)).toEqual(replicaFiles);
    expect(evidence.fileCountAtEnd).toBe(2);

    // 7. The floor clamps a smaller request up to 4, and those 4 slots carry
    // the replica plus a writable sibling (journals included).
    expect(evidence.floorCapacity).toBe(4);
    expect(evidence.floorRowCount).toBe(1);
    expect(evidence.floorFilesAtEnd).toEqual([`/${SIBLING_FLOOR}.db`]);
  } finally {
    await browser.close();
  }
}, 60000);

test('a worker that takes the storage lock fences the worker that held it', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(server.url.href);
    const evidence: FenceEvidence = await page.evaluate(() =>
      window.opfsSiblingTest.fence(),
    );
    expect(errors).toEqual([]);
    // The taker opened the replica the holder wrote, intact.
    expect(evidence.rowsAtTakeover).toEqual(['before']);
    expect(evidence.integrity).toBe('ok');
    // The holder kept running and refuses every statement on the replica and
    // its sibling once its storage lock is gone.
    expect(evidence.fencedReplicaWrite).toBe('client.storage_fenced');
    expect(evidence.fencedSiblingWrite).toBe('client.storage_fenced');
    expect(evidence.rowsAtEnd).toEqual(['before', 'after']);
  } finally {
    await browser.close();
  }
}, 60000);

test('a replica commits with four flushes and keeps a truncated journal (§5.3)', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(server.url.href);
    const evidence: JournalEvidence = await page.evaluate(() =>
      window.opfsSiblingTest.journal(),
    );
    expect(errors).toEqual([]);
    const replica = `/${JOURNAL_REPLICA}.db`;
    // Two journal syncs, the database sync, and the truncation that commits.
    // DELETE journaling took six: the pool also flushes its slot header when
    // it creates and deletes the journal, and the journal when it closes.
    expect(evidence.journalMode).toBe('truncate');
    expect(evidence.commitFlushes).toBe(4);
    expect(sorted(evidence.filesAfterCommit)).toEqual([
      replica,
      `${replica}-journal`,
    ]);
    expect(evidence.journalBytesAfterCommit).toBe(0);
    // A zero-length journal is not hot: the reopen keeps every committed row.
    expect(evidence.rowsAfterReopen).toBe(2);
    expect(evidence.integrityAfterReopen).toBe('ok');
    // A client that still journals in DELETE mode removes the file.
    expect(evidence.filesAfterDeleteMode).toEqual([replica]);
    // A pool made at the old floor gains its fourth slot on open, which a
    // replica with a kept journal and a writing sibling need.
    expect(evidence.oldPoolCapacity).toBe(3);
    expect(evidence.capacityAfterReopen).toBe(4);
    expect(evidence.oldPoolSiblingRows).toBe(1);
    // A DELETE-mode transaction cut by termination left a hot journal and
    // database pages past the committed size; the TRUNCATE open rolls it back.
    const crash = `/${CRASH_REPLICA}.db`;
    expect(sorted(evidence.crash.filesInTransaction)).toEqual([
      crash,
      `${crash}-journal`,
    ]);
    expect(evidence.crash.dbBytesInTransaction).toBeGreaterThan(
      evidence.crash.dbBytesCommitted,
    );
    expect(evidence.crash.rowsRecovered).toBe(3);
    expect(evidence.crash.integrity).toBe('ok');
    expect(evidence.crash.journalMode).toBe('truncate');
  } finally {
    await browser.close();
  }
}, 60000);
