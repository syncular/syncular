/**
 * The changelog manifest: one entry per shipped feature, newest first.
 * Plain .mjs because it has two consumers: the changelog page
 * (src/pages/changelog.astro) and the node-run asset generator
 * (scripts/agent-assets.mjs), which emits /changelog.md from it.
 *
 * @typedef {{ readonly href: string; readonly label: string }} ChangelogLink
 * @typedef {{
 *   readonly date: string;
 *   readonly title: string;
 *   readonly body: string;
 *   readonly links: readonly ChangelogLink[];
 * }} ChangelogEntry
 */

/** @type {readonly ChangelogEntry[]} */
export const changelog = [
  {
    date: '2026-12-07',
    title: 'Generated native query runners fail on row decode errors',
    body: 'Generated Swift, Kotlin, and Dart query runners throw when a query result row fails to decode instead of dropping the row. Swift and Kotlin throw with code `client.query_result_decode_failed` and `details.query`; Dart throws `FormatException`.',
    links: [
      {
        href: '/tooling-queries/',
        label: 'Named queries',
      },
    ],
  },
  {
    date: '2026-12-07',
    title: 'Native client shutdown wakes blocked polls',
    body: 'Closing a Swift or Kotlin client wakes its event and header polls and releases commands waiting for headers. The C ABI exposes syncular_client_begin_close so a binding can wake its polls before releasing the handle.',
    links: [
      {
        href: '/platform-ffi/#closing-a-handle',
        label: 'Closing a handle',
      },
    ],
  },
  {
    date: '2026-12-03',
    title: 'Import progress separates OPFS file time',
    body: 'On the browser OPFS replica, import progress carries `importFile`: the milliseconds and number of `FileSystemSyncAccessHandle` calls inside `importWriteMs` and `importCommitMs`. A slow first load now shows whether file writes or row work took the time.',
    links: [
      {
        href: '/platform-web-realtime/#sync-progress',
        label: 'Sync progress',
      },
    ],
  },
  {
    date: '2026-12-03',
    title: 'Header refusals carry a cause code',
    body: 'A header source can attach a fixed cause code to sync.auth_required. The code reaches round results, progress, diagnostics, and failures during native WebSocket handshakes. The error omits credentials and exception text.',
    links: [
      {
        href: '/guide-auth/#header-refusal-causes',
        label: 'Header refusal causes',
      },
    ],
  },
  {
    date: '2026-11-30',
    title: 'The OPFS replica commits with four flushes instead of six',
    body: 'The web client’s OPFS replica deleted its rollback journal after every commit, and the SAH pool flushed the journal’s slot when it created and deleted it and flushed the journal when SQLite closed it: six `FileSystemSyncAccessHandle.flush()` calls per commit. On Windows browsers with endpoint protection one image’s commits took 4.8 to 9.6 s. The replica now truncates the journal instead (`journal_mode=TRUNCATE`, `synchronous=FULL`): four flushes per commit at the same durability. With every flush held 1 s longer, 154,569 catalogue rows import in 45.2 s against 67.3 s. Earlier releases open the replica unchanged, and the pool grows to at least four slots on open.',
    links: [
      {
        href: '/platform-web-specifics/#interrupted-writes',
        label: 'Interrupted writes',
      },
    ],
  },
  {
    date: '2026-11-29',
    title:
      'Image rows the table does not hold skip per-row upserts and triggers',
    body: 'The web client copied every image chunk through a version-guarded upsert, and a built-in FTS5 projection filled from triggers row by row; on Windows browsers a 36,746-row codes image took 2.4 s of writing and an 87,267-row relations image 3.4 s with commits. A chunk whose rows the table holds none of now copies with plain inserts, the built-in projections take its rows in three set statements, and on a table that held no row at the start of the image a large chunk builds its non-unique indexes after the copy, all inside the chunk’s transaction. With the renderer slowed tenfold and every flush held 30 ms longer, a 39,806-row codes image imports in 2.2 s against 3.0 s and an 87,267-row relations image in 2.4 s against 3.1 s. Chunk sizes, commits and the first committed rows stay as before.',
    links: [{ href: '/concepts-bootstrap/#the-segment', label: 'The segment' }],
  },
  {
    date: '2026-11-29',
    title: 'Stored images state a table’s extent without a scope-index count',
    body: 'A fresh bootstrap counted every table’s rows on the scope index for its extent, even when stored range images served the whole table; with three variables per unit the count read every variable’s range and took a median of 266 ms per pull on a production server. At the start of a table the server now reads a bound, the fewest scope-index entries of any filter variable, capped one past a rows page. A table past the bound states its extent from the row counts of the stored images it serves plus the rows tail after them, and the pull reuses those lookups when it serves the images. A table within the bound arrives as rows with no store lookup, as before. A table without stored images is counted as before. A custom `ServerStorage` implements the new `boundScopedRows` method.',
    links: [
      {
        href: '/concepts-bootstrap/#publishing-images-from-another-host',
        label: 'Publishing images from another host',
      },
      { href: '/server-storage-reference/', label: 'Server storage reference' },
    ],
  },
  {
    date: '2026-11-27',
    title: 'Segment bytes keep a web round alive',
    body: 'The web client’s round bound in `syncUntilIdle` restarted on applied rows and socket chunks, and not on the bytes of a segment download. A browser on a link of about 270 KB/s downloading a 27 to 36 MB catalogue image received 16.4 MB and was cut at 60 s with `sync.idle_timeout`, then downloaded the image again from the start. Every `onProgress` report of a segment download now restarts the bound; a download that receives nothing for `timeoutMs` still fails the round.',
    links: [
      {
        href: '/concepts-bootstrap/#running-rounds-until-idle',
        label: 'Running rounds until idle',
      },
    ],
  },
  {
    date: '2026-11-27',
    title:
      'A stored image answers the start of a counted table without row reads',
    body: 'A fresh bootstrap counts each table’s rows for its extent. At the start of a table counted past one rows page, the server now looks up the stored range image first, as it does from the second range on, and reads none of the table’s rows when that image holds more than one rows page. It used to read 1,001 rows at every table start and discard them on a hit. A table counted within one rows page still costs no store lookup and now reads its first page after the count.',
    links: [
      {
        href: '/concepts-bootstrap/#publishing-images-from-another-host',
        label: 'Publishing images from another host',
      },
    ],
  },
  {
    date: '2026-11-27',
    title: 'Restricted units prove coverage of their kept tables',
    body: 'After a bump that changes one table of a unit, the unit takes a restriction and bootstraps only the changed table. Its rows of the unchanged tables are complete through its kept cursor, yet both client cores reported their window coverage pending until the restricted bootstrap finished, so a query over a kept table waited for a round that downloaded nothing and could not complete offline. Coverage of the unchanged tables is now complete as soon as the reset commits; coverage of the changed tables stays pending until their bootstrap completes.',
    links: [
      {
        href: '/concepts-schema-upgrades/#units-that-cover-changed-and-unchanged-tables',
        label: 'Units that cover changed and unchanged tables',
      },
    ],
  },
  {
    date: '2026-11-27',
    title: 'Native opens no longer copy unchanged tables',
    body: 'The Rust client rebuilt the optimistic overlay of every table at a schema bump, and at every open with one pending, retained or acknowledged write: it deleted each visible table, copied it back from its base half and refilled every FTS5 projection. On a 420 MiB replica with 67,372 catalogue codes a bump that kept 140 of 142 tables took 2,188 ms, and a reopen with one pending write took 2,426 ms, against 48 ms without. Both now rebuild only the tables those writes name.',
    links: [
      {
        href: '/concepts-schema-upgrades/#which-tables-the-reset-keeps',
        label: 'Which tables the reset keeps',
      },
    ],
  },
  {
    date: '2026-11-27',
    title: 'Window claims of one page task commit once',
    body: 'On the worker handle, the `setWindow` calls one page task makes, such as the retained windows and query coverage one React commit mounts, now reach the worker as one message and commit their entering values in one SQLite transaction. A cold sign-in with 11 claims had committed 11 times in the OPFS worker, about 48 ms each and 526 ms before the first sync request. Each call keeps its own revision and change batch, and a call that fails registers none of its values.',
    links: [{ href: '/concepts-windowing/', label: 'Windowing' }],
  },
  {
    date: '2026-11-27',
    title: 'A rows segment no longer holds back an image download',
    body: 'The TypeScript client counted every held segment body against its two-image memory bound, so a pull of image, image, rows, image and image segments started the fourth only once the rows segment applied and downloaded nothing for 1,995 ms. Rows bodies no longer count against the bound: the fourth image downloads while the second applies, and the client still holds at most two image bodies.',
    links: [
      {
        href: '/concepts-bootstrap/#parallel-downloads',
        label: 'Parallel downloads',
      },
    ],
  },
  {
    date: '2026-11-27',
    title: 'Stored range images answer a pull without row reads',
    body: 'Inside a table’s image lane, from the second range on and in a pull that resumes there, the server looks up the stored range image before it reads rows. An image that holds more than one rows page answers the position, and the server reads none of its rows. It used to read a page of 1,001 rows at every range and discard them on a hit. The first range of a table still reads its rows page first, so a table on the rows lane costs no store lookup.',
    links: [
      {
        href: '/concepts-bootstrap/#publishing-images-from-another-host',
        label: 'Publishing images',
      },
    ],
  },
  {
    date: '2026-11-27',
    title: 'Bootstrap extent counts follow the narrowest variable',
    body: 'When the variable a scan seeks holds fewer than 4,096 index entries, the §4.7 extent count reads that range and looks each candidate up in the other filter variables by the full primary key, instead of reading every variable’s range. On PostgreSQL 17 a 1,000-row release under two variables of 140,000 and 150,000 entries counts in 6.5 ms instead of 63.4 ms. A scan and a count of one filter share one selectivity probe, and the probe starts at 1,024 entries, so a count takes two statements fewer.',
    links: [
      { href: '/server-storage-reference/', label: 'Server storage reference' },
    ],
  },
  {
    date: '2026-11-26',
    title: 'A follower activation survives a leader handover',
    body: 'A follower tab whose `activateSecurity()` was in flight when the leader tab reloaded or closed rejected with `client.leader_handover`, and an app that opens behind a security preflight failed its startup. The next leader opens a durable preflight with no owner, so the follower handle now enters the preflight on the next core and activates there. A preflight another tab owns there still refuses with `client.security_preflight_owned`.',
    links: [{ href: '/platform-web-specifics/', label: 'Web specifics' }],
  },
  {
    date: '2026-11-26',
    title:
      'A malformed scopes header no longer tells a stored segment from an absent one',
    body: 'The segment download endpoint read the segment before it checked the `X-Syncular-Scopes` header, so a malformed header answered 403 for an absent segment and 400 `sync.invalid_request` for a stored one. The server now checks the header first, and both answer 400.',
    links: [{ href: '/concepts-scopes/', label: 'Scopes' }],
  },
  {
    date: '2026-11-26',
    title: 'A retained window reports a failed transfer',
    body: "`useRetainedWindow` returned only its registration state, so a view that read through a retained window kept its placeholder for as long as the transfer failed. Its `error` now carries the failed attempt's `SyncRoundFailedError` while one of its units is incomplete, and clears when the next attempt starts or the units complete, with the retry semantics of a live query's error.",
    links: [
      {
        href: '/platform-react-reads-writes/',
        label: 'React reads and writes',
      },
    ],
  },
  {
    date: '2026-11-26',
    title: 'Diagnostics publish only protocol error codes',
    body: '`diagnosticsSnapshot().lastRound.errorCode`, `SyncProgress.errorCode`, unit reason codes and the lease error code published any code-like value a server or host transport answered, so a code such as `patient.jane_doe` reached support displays. Both clients now publish a code only from a protocol family (`sync.`, `blob.`, `client.`, `operation.`, `presence.`, `realtime.`, `transport.`, `storage.`) and report every other code as `client.unknown_failure`. The error a call rejects with keeps the code the server answered.',
    links: [
      {
        href: '/platform-web-troubleshooting/',
        label: 'Web troubleshooting',
      },
    ],
  },
  {
    date: '2026-11-26',
    title: 'A follower activates a client another tab already activated',
    body: "Two tabs that open with `securityPreflight: true` at the same time share one preflight, owned by the leader's tab. When the leader activated first, the follower's `activateSecurity()` failed with `sync.invalid_request` and its tab could not open the replica until a reload. The follower's call now returns on the active client, and the keys it passes extend the shared keyring. The leader's own tab still activates only out of a preflight, and the tab that owns a held preflight still alone releases it.",
    links: [
      {
        href: '/platform-web-reads-writes/',
        label: 'Reads and writes on the web',
      },
    ],
  },
  {
    date: '2026-11-26',
    title: 'An unknown segment gets the refusal of a foreign one',
    body: 'The segment download endpoint answered 404 `sync.not_found` for an unknown digest and 403 `sync.forbidden` for a stored segment the caller may not read, so an authenticated actor could test whether a digest names stored content. Every refusal before the grant is established, an unknown digest and a publication in another partition or log epoch included, now answers 403 `sync.forbidden` with the message `segment not authorized (§5.5)`. Clients already recover from that refusal without failing the round.',
    links: [
      {
        href: '/concepts-scopes/',
        label: 'Scopes',
      },
    ],
  },
  {
    date: '2026-11-26',
    title: 'A local purge plan carries up to 1,024 targets',
    body: 'Both clients refused a `purgeLocalData` plan of more than 64 targets, so a directive over a dozen workspaces of 17 tables each had to be split across several calls, and a crash between them left the device half purged. A plan now carries up to 1,024 targets and still runs in one transaction.',
    links: [{ href: '/concepts-local-data-purge/', label: 'Local data purge' }],
  },
  {
    date: '2026-11-25',
    title: "A unit's first image continues at its table's transaction size",
    body: "Both clients grew every unit's first SQLite image from 1,024-row transactions by doubling, so a catalogue loaded edition by edition paid the ramp's commits for every edition. The first transaction still holds 1,024 rows, so an empty table shows its first rows as early as before; the second continues at the size the table's transactions reached, 65,536 rows when none did. With every OPFS write held 6 ms and every flush 100 ms longer, a catalogue of 154,569 rows in seven release units imports in 25 transactions and 66.3 s instead of 44 transactions and 89.7 s.",
    links: [
      {
        href: '/concepts-bootstrap/',
        label: 'Bootstrap',
      },
    ],
  },
  {
    date: '2026-11-25',
    title: 'A column append re-encodes the change log',
    body: 'A schema bump that appended nullable columns re-encoded the stored rows of the table but left its logged changes in the previous column layout. A client upgrading across the bump, and a schema-window client at the previous version, then failed with `sync.invalid_request` on the first change of the table logged before the bump, on every round. The SQLite, PostgreSQL and D1 storages now re-encode the logged changes in the same upgrade. A database bumped by an earlier release needs a one-time table horizon; the 0.107.3 release notes give the statements.',
    links: [{ href: '/server-storage-reference/', label: 'Storage reference' }],
  },
  {
    date: '2026-11-25',
    title: 'A read-only scope downloads the blobs of the rows it pulls',
    body: 'The server authorized a blob download with the write-path check, so an actor whose only grant was a scope outside every write set pulled a row with its `blob_ref` and then got `blob.forbidden` for the blob. A download now passes when the actor may pull a referencing row, under the same rule as a pull, wildcard fence included.',
    links: [
      {
        href: '/concepts-blobs/#download-authorization',
        label: 'Download authorization',
      },
    ],
  },
  {
    date: '2026-11-25',
    title: 'An oversized commit resets only the units it reaches',
    body: "The TypeScript server keyed the live scan of every unit on its alphabetically first scope variable, so units sharing that value shared one key: a commit past `maxLiveSectionBytes` for one catalogue release reset the live section of every replica holding any unit with the same availability, and every live unit bootstrapped again. Each unit now seeks the change log by its scope variable with the fewest log entries, and the storage counts a change for a unit only when it carries the unit's whole scope map. An oversized commit resets only the units it reaches, and the live section stays active for the rest.",
    links: [{ href: '/guide-server/#request-limits', label: 'Request limits' }],
  },
  {
    date: '2026-11-25',
    title: 'Only the tab that entered the security preflight releases it',
    body: "On a shared Worker replica, any tab's `activateSecurity()` released the security preflight another tab had entered. The leader's core now records the owner tab; `activateSecurity()` from another tab fails with `client.security_preflight_owned` and the gate stays closed. A preflight whose owner tab closed stays closed until a tab enters it with `beginSecurityPreflight()` and activates. A follower's `beginSecurityPreflight()` in flight when the leader tab closes runs again on the next core, so a handle opened with `securityPreflight: true` opens in preflight. The replica now stores the preflight in both cores: a client that opens a replica left in preflight starts in preflight whatever its configuration says, and a native `create` over it opens in preflight instead of failing.",
    links: [
      {
        href: '/platform-web-reads-writes/#windowed-sync-and-local-purge',
        label: 'Windowed sync and local purge',
      },
    ],
  },
  {
    date: '2026-11-24',
    title:
      'An acknowledgement after the row was delivered returns the row to the server',
    body: "When a pull or realtime delta delivered a commit's change and a newer write to the same row before the commit's `applied` or `cached` acknowledgement arrived, the TypeScript client drained the commit but left its local values in the row for good. A later pending edit of the row then rolled back, or resolved with `resolved_keep_server`, to those stale values. The acknowledgement now returns the row to the delivered server row and replays later pending commits over it. The Rust core already rebuilt the row from its server base.",
    links: [
      {
        href: '/reference-outbox-outcomes/#acknowledgement-and-replay',
        label: 'Acknowledgement and replay',
      },
    ],
  },
  {
    date: '2026-11-24',
    title:
      'A pending write over a row that arrives sealed keeps the row sealed',
    body: "When a row arrived sealed under a key the device lacks while a write to it was still pending, the TypeScript client failed the sync round with `sync.local_corrupt` on a `NOT NULL` encrypted column, and both cores otherwise dropped the row's `_sync_sealed_key`, so it read unsealed and accepted writes. 0.106.0 keeps the row sealed, shows the pending write's plain columns over it, and leaves its encrypted columns NULL until the key arrives.",
    links: [
      {
        href: '/concepts-encryption/#rows-under-a-key-the-device-lacks',
        label: 'Rows under a key the device lacks',
      },
    ],
  },
  {
    date: '2026-11-24',
    title:
      'Authority queries read protected columns while active and list every row with intent',
    body: 'An `authority query` may now read encrypted columns, `bytes` columns and, on a table with an encrypted column, `_sync_sealed_key`. A request that reads one of those protected columns runs only while the security lifecycle is active and fails in preflight with `client.security_preflight_required`; queries over plain columns run in preflight as before. Every result carries `intent`: each row of its read tables with pending, retained or acknowledged-but-not-pulled intent, at the same revision as the rows, including pending creations, pending deletes and rows an edit moves out of the filter. The accepted base of a retained or acknowledged row also keeps its sealed state, which a reveal opens with the visible rows.',
    links: [
      {
        href: '/platform-tauri-specifics/#authority-evidence-before-activation',
        label: 'Authority evidence before activation',
      },
      { href: '/syql/#authority-query', label: 'authority query' },
    ],
  },
  {
    date: '2026-11-24',
    title: 'A local purge sends the units over its rows back to catching up',
    body: '`purgeLocalData` removed rows but left the units that held them at their cursors, so their query coverage stayed complete over rows the replica no longer had and the next sync never downloaded them again. 0.105.13 moves every unit that held a purged row back to catching up in the purge transaction; its coverage reports pending until the next authorized sync refills it, and other units keep their cursors and rows. The first open of a replica purged by an older build moves the units over every purged table back once.',
    links: [
      {
        href: '/concepts-local-data-purge/#what-the-purge-does',
        label: 'What the purge does',
      },
    ],
  },
  {
    date: '2026-11-23',
    title: 'A conflict resolved during a sync shows the server row at once',
    body: "0.105.12 covers the restored row and the resolved outcome arriving in separate changes. While a sync attempt imports, live queries defer the import's own row writes. A keep-server resolution restores the row in a change that carries no status, so a query deferred it too and showed the local row until the import ended, after `useCommitOutcomes` had already dropped the conflict. A change to conflicts, rejections or outcomes now counts as a local write, so its queries read at once and the outcome observers wait for them.",
    links: [
      {
        href: '/guide-concurrency-correction/',
        label: 'Concurrency correction',
      },
    ],
  },
  {
    date: '2026-11-23',
    title: 'useCommitOutcomes updates after the queries show the restored row',
    body: 'Keeping the server row of a conflict restores the row and resolves the outcome in one change. The reactive store read the journal and the queries of that change at the same time, so `useCommitOutcomes` and `useConflicts` could drop the conflict while a query still showed the local row. Both now read after the queries that change made read again have answered, the order `useWindow` keeps since 0.105.8.',
    links: [
      {
        href: '/guide-concurrency-correction/',
        label: 'Concurrency correction',
      },
    ],
  },
  {
    date: '2026-11-23',
    title: 'Image imports amortize the journal cost of secondary indexes',
    body: 'The rollback journal copies every page a transaction changes, so a transaction into a table with secondary indexes over spread keys journals most of their pages, whatever its row count. Image import sized each transaction from its whole write time and shrank to 1,024 rows, which repeated that cost per transaction: 33 transactions and 131 s of writing for a 42,752-row relations image on slowed storage. Both cores now split write time into a per-row and a fixed part from two transactions of different size, and grow a transaction until its per-row time matches the fixed part or its commit.',
    links: [
      {
        href: '/concepts-bootstrap/#reading-during-import',
        label: 'Reading during import',
      },
    ],
  },
  {
    date: '2026-11-23',
    title: 'useWindow also waits for reads of rows imported in earlier changes',
    body: "0.105.7 ordered a window's completion after the query reads of the same change. An import writes rows in earlier changes, and the client defers query reads while it imports, so a later change that only completed the window still reported it complete before those reads. A change to a window now starts the deferred reads, and the window waits for every query read in flight.",
    links: [
      {
        href: '/concepts-windowing/',
        label: 'Windowing',
      },
    ],
  },
  {
    date: '2026-11-23',
    title:
      'useWindow reports a unit complete after the queries have read its rows',
    body: "The reactive store read the window state and the queries of a change at the same time, so `useWindow` could report a unit complete while a query without coverage still showed its answer from before the unit's rows arrived. An app that switched to the local query on completion rendered an empty `ready` list for a moment. The store now reads the window state of a change after the query reads that change started.",
    links: [
      {
        href: '/concepts-windowing/',
        label: 'Windowing',
      },
    ],
  },
  {
    date: '2026-11-23',
    title: 'Image imports commit less often when commits are slow',
    body: 'An image import sized each transaction from its write time only, so on storage with slow writes the client kept transactions near 1,024 rows and paid for many slow commits. When a commit takes longer than 250 ms, both cores now let the next transaction write for as long as that commit took. With every OPFS write held 6 ms longer, a 154,569-row catalogue imports in 56.9 s and 21 transactions instead of 279.8 s and 135.',
    links: [
      {
        href: '/concepts-bootstrap/#reading-during-import',
        label: 'Reading during import',
      },
    ],
  },
  {
    date: '2026-11-23',
    title: 'A purge removes the purged words from the full-text index',
    body: "In the browser worker and Bun and Node replicas, FTS5 kept a purged row's words in its index segments, and VACUUM copied them, so the raw replica file still held them in lowercase. `purgeLocalData` now merges every full-text index before it rewrites the file, in both cores. A retry of an applied plan no longer repeats a finished rewrite, and a previous-version container the client could not delete fails the purge with `client.storage_failure`.",
    links: [
      {
        href: '/concepts-local-data-purge/#what-the-purge-does',
        label: 'What the purge does',
      },
    ],
  },
  {
    date: '2026-11-23',
    title:
      'useRetainedWindow keeps its state when a claim replacement is ready at once',
    body: 'When the units of `useRetainedWindow` changed and the new claim was ready at once, the hook set a pending state and then a fresh `{ isPending: false }` object. A browser that batched both updates committed the component again with equal content. The hook now uses one object per outcome, so that sequence ends on the state it started with and React has nothing new to commit. A real pending or error transition still renders.',
    links: [
      {
        href: '/platform-react-specifics/',
        label: 'React specifics',
      },
    ],
  },
  {
    date: '2026-11-23',
    title: 'A native authority create builds its replica once',
    body: 'A native `create` with authority declarations and a host ceiling built a second, in-memory client of the whole schema to run the ceiling check, then opened the real replica. The check now prepares the declared statements on the replica `create` opens. With a 116-table schema and 7 declarations, a reopened file replica took 204 to 237 ms in a debug build and now takes 64 to 71 ms; refusal codes and details are unchanged.',
    links: [
      {
        href: '/platform-tauri-specifics/#authority-evidence-before-activation',
        label: 'Authority evidence before activation',
      },
    ],
  },
  {
    date: '2026-11-22',
    title: 'A bump keeps the unchanged tables of a 0.101.0 replica',
    body: "typegen emits equivalentGenerations on each table whose index or FTS projection changed its generation in 0.102.0: the generations typegen 0.101.0 gave the table at earlier versions where it equals today's. At a schema bump both clients keep a table whose persisted generation is in that list, with its rows, units and FTS. Regenerate after upgrading; the field never goes on the wire.",
    links: [
      {
        href: '/concepts-schema-upgrades/#replicas-written-by-typegen-01010-and-earlier',
        label: 'Replicas written by typegen 0.101.0 and earlier',
      },
    ],
  },
  {
    date: '2026-11-22',
    title: 'Previous-version capture is an opt-in entry',
    body: 'The RFC 0005 previous-version capture moved to @syncular/client/previous-version: pass definePreviousVersionContext(budgets) as previousVersionContext, or startSyncWorker({ createPreviousVersionContext: definePreviousVersionContext }) in a worker. The ordinary client and worker bundles are about 6.3 KB and 6.0 KB smaller minified; any other previousVersionContext value fails with client.previous_version_unconfigured.',
    links: [
      {
        href: '/concepts-schema-upgrades/#advanced-previous-version-context',
        label: 'Previous-version context',
      },
    ],
  },
  {
    date: '2026-11-22',
    title: 'Tauri clients the Rust host creates',
    body: "A client the Rust host creates through app.syncular().command() keeps the host's schema, database and authority declarations. Webviews reach it with attachTauriSyncClient() and run commands, queries and authority reads on it; the plugin refuses a webview create, shutdown, activateSecurity or beginSecurityPreflight with client.host_owned until the host shuts the client down.",
    links: [
      {
        href: '/platform-tauri-specifics/#a-client-the-rust-host-creates',
        label: 'A client the Rust host creates',
      },
    ],
  },
  {
    date: '2026-11-22',
    title: 'Push a verified prefix of the outbox',
    body: 'The transport gate takes a fourth state, `{ through: clientCommitId }`: rounds pull and push the pending commits up to that commit with the blobs they reference, and hold the rest. The gate returns to `pull` once the commit is acknowledged, its delivery is uncertain, or a commit of the prefix is rejected or replaced.',
    links: [
      {
        href: '/platform-web-realtime/#transport-gate',
        label: 'The transport gate',
      },
    ],
  },
  {
    date: '2026-11-22',
    title: 'Bootstrap extent counts read each scope variable once',
    body: 'The row count a fresh bootstrap reports as its extent reads one scope-index range per filter variable and counts the rows present in all of them. It used to seek every other variable once per candidate row, about 175,000 seeks for an 87,000-row release under two more variables, which delayed the first page of a pull on PostgreSQL.',
    links: [
      { href: '/server-storage-reference/', label: 'Server storage reference' },
    ],
  },
  {
    date: '2026-11-22',
    title: 'Index changes without a table reset',
    body: 'Declared indexes and FTS projections left the table generation. The client creates and drops the indexes it declared in place at open, so adding or dropping an index resets no table. The first open of 0.102.0 at an unchanged schema version resets no table; an app release that also bumps its schema resets each table with an index or an FTS projection once.',
    links: [{ href: '/concepts-schema-upgrades/', label: 'Schema upgrades' }],
  },
  {
    date: '2026-11-22',
    title: 'FTS search is a built-in local projection',
    body: "Built-in FTS uses the same external-content storage as app-filled projections, filled by the owner table's triggers. TypeScript apps with FTS pass `createProjections` from `@syncular/client/projections`.",
    links: [
      { href: '/tooling-local-search/', label: 'Local full-text search' },
    ],
  },
  {
    date: '2026-11-22',
    title: 'Replace a commit before it is pushed',
    body: "`replacePendingCommit` swaps a pending commit's operations in place and journals the original as `replaced`. A commit that may have reached the server is fenced first, so the server either never applies the original or returns its stored result.",
    links: [
      {
        href: '/reference-outbox-outcomes/#replace-a-pending-commit',
        label: 'Replace a pending commit',
      },
    ],
  },
  {
    date: '2026-11-21',
    title: 'Authority queries over the accepted base',
    body: 'Declare preflight evidence as `authority query` in SYQL and read it with `authorityRead`: joins and aggregates over the last state the server accepted, in one read transaction, with per-table coverage that tells a complete negative from missing data. A native host authorizes each declared statement against its column ceiling. Coverage now proves an entry from any unit whose scopes are a subset of it.',
    links: [
      {
        href: '/platform-tauri-specifics/#authority-evidence-before-activation',
        label: 'Authority evidence before activation',
      },
    ],
  },
  {
    date: '2026-11-21',
    title: 'A transport gate that pulls without pushing',
    body: "The transport gate has three states: `closed`, `pull` and `open`. In `pull`, rounds pull and realtime works, and no round sends a commit, so an app can hold pending commits it may still replace. `transportGate` and `setTransportGate` replace `transportEnabled`, `setTransportEnabled` and the worker's `setOffline`.",
    links: [
      {
        href: '/platform-web-realtime/#transport-gate',
        label: 'The transport gate',
      },
    ],
  },
  {
    date: '2026-11-21',
    title: 'App-filled local projections',
    body: 'Store and search values your app derives on the device. Pending work survives restarts. The client clears derived rows when a write affects their source or a declared dependency.',
    links: [
      {
        href: '/tooling-local-search/#app-filled-local-projections',
        label: 'App-filled local projections',
      },
    ],
  },
  {
    date: '2026-11-21',
    title: 'The transport asks for headers',
    body: "A hidden Mac app sent native `/sync` requests with an expired bearer for 4 minutes, because the page pushed renewed headers through a throttled webview. No host has a call that pushes headers into a running client. The host now gives the client a header source, and the transport asks it before every sync, segment, blob, and remote-operation request and every native WebSocket handshake. A signed URL never asks, and concurrent requests share one question. A 401 asks once more with the refused headers and resends once; a second 401 surfaces the retryable `sync.auth_required`, and the next attempt asks again. A source that fails, or answers no headers, fails the request with `sync.auth_required` and `causeKind` `header_source`. The browser worker takes `startSyncWorker({ headers })`; Swift, Kotlin, Flutter and React Native take `headers` in their config; Tauri takes `header_source` in the host's Rust `SyncularConfig`; a binding with a `baseUrl` and no source throws `client.headers_required`.",
    links: [
      {
        href: '/guide-auth/#native-and-headless-give-the-client-a-header-source',
        label: 'Authentication: the header source',
      },
    ],
  },
  {
    date: '2026-11-21',
    title: 'Add an encryption key while the client runs',
    body: '`addEncryptionKeys(keys)` installs a key that arrives after activation, on the direct client, worker handles, Tauri and React Native. It extends the active keyring and reveals the rows sealed under the new keys in the same step; reads, writes, units and realtime keep running. A key id held with other bytes, or a key that is not 32 bytes, fails the whole call with `sync.invalid_request`. Every host now takes one keyring shape, `{ keys, keyIdColumns }`: the direct `SyncClient` no longer accepts `keyProvider` or `keyIdFor`.',
    links: [
      {
        href: '/concepts-encryption/#adding-a-key-while-the-client-runs',
        label: 'Encryption: adding a key while the client runs',
      },
    ],
  },
  {
    date: '2026-11-20',
    title: 'The Tauri host loop starts no round in the background',
    body: "On iOS every move to the background started an HTTP round: the realtime supervisor released the socket, the release ended the round it carried, and the plugin's host loop ran the pending intent at once. iOS suspended that request, and on return it failed as `transport.failed` with cause `io` or `connect`. The supervisor now reports its lifecycle signal to the plugin with `setHostLifecycle` before it releases the socket. In `background` the plugin starts no round of its own and ends the round in flight as `client.round_cancelled`; on `active` it runs the work it held.",
    links: [
      {
        href: '/platform-tauri-realtime/#the-app-in-the-background',
        label: 'Tauri: realtime & lifecycle',
      },
    ],
  },
  {
    date: '2026-11-20',
    title: 'A far-behind live page sizes the commits it delivers',
    body: 'The live-section candidate read sized up to 1,000 candidate commits per page and matched every change of each against every unit key, so a pull 1,816 commits behind spent 8.2 s on PostgreSQL to deliver 2 commits. It now sizes candidates in commit order until the change or byte budget is reached, and each change finds its unit key in one lookup. On 400 commits of 200 changes across 120 keys the read takes 16 ms on PostgreSQL 17, where it took 1,612 ms, and 6 ms on SQLite, where it took 8,875 ms. Delivered commits and the cut are unchanged.',
    links: [
      {
        href: '/server-storage-reference/#pull-path',
        label: 'Storage reference',
      },
    ],
  },
  {
    date: '2026-11-20',
    title: 'A throwing resolver fails the request',
    body: 'A `resolveScopes` that throws now fails the sync request with the retryable `sync.internal_error` and emits `scopes.resolve_failed`. It used to revoke every unit of the request and reject its writes with `sync.forbidden`, so a host bug purged replicas whose permissions had not changed. Clients keep their units, rows and outbox and retry on their backoff.',
    links: [
      {
        href: '/server-operations/',
        label: 'Server operations',
      },
    ],
  },
  {
    date: '2026-11-20',
    title: 'A claimed window value re-arms its revoked unit',
    body: '`setWindow` registered only values missing from the window, so a value whose unit a round had revoked stayed revoked and pending after the grant returned, also after a reload. `setWindow` now re-arms such a unit once per claim, again after a reload, a `scopes` event or a re-entry of the value, and an identical claim after a repeated refusal sends nothing. `windowState` and query coverage list revoked values under `revoked`, and a reactive query over one publishes `sync.scope_revoked` instead of loading.',
    links: [
      {
        href: '/concepts-windowing/#revoked-values',
        label: 'Revoked values',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'Store entries refused in preflight read on activation',
    body: 'A reactive store entry whose first read ran inside the security preflight kept `client.security_preflight_required` after activation when it was an outcome or conflict journal entry, so `useCommitOutcomes().error` stayed set until the app refreshed it. Every refused store entry (live queries, window claims, the outcome and conflict journals, window state) now keeps its last snapshot without an error and reads again when the client reports `active`, on direct, Worker and native hosts.',
    links: [
      {
        href: '/concepts-local-data-purge/#race-free-security-bootstrap',
        label: 'Race-free security bootstrap',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'OPFS quota exhaustion reports client.storage_full',
    body: 'On the `opfs-sahpool` VFS a `QuotaExceededError` from a sync access handle write, flush or truncate reaches SQLite as plain `SQLITE_IOERR` (10), so a browser replica at its origin quota reported `client.storage_io`. The browser binding now records the name of the `DOMException` the handle threw during the failing statement: `QuotaExceededError` raises `client.storage_full`, any other name stays `client.storage_io`, and both carry the name as `details.vfsErrorName`.',
    links: [
      {
        href: '/platform-web-troubleshooting/#local-storage-failures',
        label: 'Local storage failures',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'Image transactions are sized by their write time',
    body: 'Both clients size the next SQLite image transaction by the rows the one before wrote per 250 ms before its COMMIT. Before, the COMMIT counted too, and a commit on the OPFS replica flushes the file four times whatever its row count: once a flush took 100 ms or more, every transaction stayed at 1,024 rows. With 200 ms per flush, 154,569 rows in 12 range images took 102 s in 156 commits and now take 22 s in 24; with 500 ms, 252 s and now 53 s. Progress carries `downloadMs` on a `SEGMENT_REF` payload, from its segment request to its last body byte, beside `importWriteMs` and `importCommitMs`. The multi-tab protocol moves to 7.',
    links: [
      {
        href: '/concepts-bootstrap/#reading-during-import',
        label: 'Reading during import',
      },
      {
        href: '/platform-web-realtime/#sync-progress',
        label: 'Sync progress',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'A rows-lane page reads one page of the scope index',
    body: 'A `scanRows` page reads at most `limit` scope-index entries per value, in `row_id` order, on PostgreSQL, SQLite and D1. Before, a page read and sorted every entry after the cursor: on PostgreSQL 17 a 1,000-row page of a 200,000-row release took 114 to 121 ms warm and 12.7 s cold, and now takes 13 to 14 ms warm and 163 ms cold. The scan-variable count no longer stops at 65,536 entries, so a catalogue unit whose variables all pass it seeks its release instead of its availability: the first page of an 80,000-row release took 206 statements and 17.1 to 18.0 s, and takes 6 statements and 60 to 81 ms warm. The Rust local authority picks the variable the same way.',
    links: [
      {
        href: '/server-storage-reference/#pull-path',
        label: 'Pull path',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'A segment store outage is retryable',
    body: "A rejected segment store call answers the retryable `sync.segment_store_unavailable`: a pull's segment puts and image reuse lookups, and the segment download's reads. Before a pull's header frames went out the server answers HTTP 503 with `Retry-After: 5`; after them, an in-band `ERROR`. Both clients retry it in the background. Before, an R2 outage that refused 38 writes within 90.6 s answered each pull with HTTP 500 `sync.internal_error`, which clients reported as a server error. `details.operation` names the call, and the store's own error reaches `onError`. A fault in the server's own segment encoding still answers `sync.internal_error`.",
    links: [
      {
        href: '/guide-server/#reporting-server-errors',
        label: 'Reporting server errors',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'Workers: one topology per storage',
    body: "On Workers, D1 runs every round in the partition's Durable Object and PostgreSQL runs every round in the Worker, with sockets in shard objects. The form that ran PostgreSQL rounds in the partition's object is removed. `SyncularRealtimeHost` over PostgreSQL requires `namespace` and takes no `operations`; a wiring of the other topology throws `WorkersTopologyError` (`workers.topology_mismatch`). Move such a deployment to `shard`, `durableObjectRealtimeNotifier` and the Worker config's `operations`.",
    links: [
      {
        href: '/server-workers/#postgresql-rounds-in-the-worker-sockets-in-shards',
        label: 'PostgreSQL on Workers',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'The row validator sets server-owned columns',
    body: "The `serverColumns` hook on the sync config is removed. A table's row validator returns the values of its server-owned columns on an insert or update, of a push or a registered command, with the rules of the 0.94.0 hook. Its context carries the candidate reader as `read` in place of `queryAuthoritative`. The `syncular.json` `serverColumns` declaration is unchanged.",
    links: [
      {
        href: '/guide-server/#server-owned-columns',
        label: 'Server-owned columns',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'commitDelivery reads every commit state',
    body: '`commitOutcome(id)` is removed from the TypeScript client, the worker handle, the Tauri and React Native bridges, the native command dispatcher and the Kotlin, Swift and Flutter wrappers; the Rust `commit_outcome` is private. `commitDelivery(id)` replaces it on every surface: `pending` while the outbox holds the commit, `known` with the final outcome, `unknown` otherwise. The owning core attaches `retainedRows` to a `known` outcome. Kotlin, Swift and Flutter gain `commitDelivery`, and the native command `commitOutcome` is now `commitDelivery`. Replace `commitOutcome(id)` with `commitDelivery(id)` and read `outcome` when `status` is `known`.',
    links: [
      {
        href: '/reference-outbox-outcomes/#delivery-status',
        label: 'Delivery status',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: '`syncUntilIdle` loses `skipEmpty`',
    body: "`SyncIdleOptions.skipEmpty` is removed. The scheduler, the worker's `autoSync` loop and the realtime supervisor still skip the round on a replica with nothing to exchange; an app's `syncUntilIdle()` and `sync()` always send a request.",
    links: [
      {
        href: '/guide-server-clients/#set-up-a-local-replica',
        label: 'Set up a local replica',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'Host drives hold for a fixed 50 ms',
    body: "`coalesceMs` is removed from `installSyncScheduler`, the browser worker handle and `syncUntilIdle`. The scheduler and the worker's `autoSync` loop start a queued drive 50 ms after the first intent, and their drives hold the round that confirms idle for 50 ms, so the claims an app makes in one burst or in reaction to applied rows ride in one pull. `sync()` and an app's `syncUntilIdle()` start at once.",
    links: [
      {
        href: '/guide-server-clients/#set-up-a-local-replica',
        label: 'Set up a local replica',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'A row under a missing key always lands sealed',
    body: 'The keyring option `missingKey` is removed on every client. A delivered row under a key id the keyring does not hold lands sealed: its encrypted columns are NULL, `_sync_sealed_key` names the key, the round goes on, and the client reveals the row once the key is installed. A round no longer fails with `client.encryption_key_missing`; that code now marks a write to a sealed row. Delete `missingKey` from every keyring.',
    links: [
      {
        href: '/concepts-encryption/#rows-under-a-key-the-device-lacks',
        label: 'Rows under a key the device lacks',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'mutate takes no commit ID from the app',
    body: 'The `clientCommitId` option of `mutate` is gone from both clients, the worker handle, `useMutation`, the Tauri and React Native bridges, the native `mutate` command and the Kotlin, Swift and Flutter wrappers, along with the `client.commit_id_reused` error. The worker handle mints the ID before it calls the worker, and a rejected `mutate` carries it in `details.clientCommitId`, so a page whose reply was lost reads the commit through `commitDelivery`. The Rust `mutate_with_commit_id` is removed; `mutate` mints the ID.',
    links: [
      {
        href: '/reference-outbox-outcomes/#lost-mutate-replies',
        label: 'Lost mutate replies',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'The browser handle reports events only through listener methods',
    body: '`createSyncClientHandle` no longer takes `onSynced`, `onConflict`, `onSyncNeeded`, `onUpgrading`, `onPresence`, `onDiagnostics`, `onRoleChange`, `onLeadershipChange` or `onLeaderUnreachable` in its config. The handle has a listener method for each, and each returns an unsubscribe function. `onSyncNeeded`, `onConflict` and `onUpgrading` are new on the handle and fire in every tab, followers included, where the config callbacks fired only in the leader tab. Register listeners after the handle resolves; `statusSnapshot()` carries a startup wake or a schema reset that began before then.',
    links: [
      {
        href: '/platform-web-realtime/',
        label: 'Realtime on the web',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'One host call after any grant change',
    body: "`RealtimeHub.refreshScopes(partition, actorId?)` re-resolves the matching sessions' registrations and then sends each of them one `scopes` event, so a host calls it after a grant shrinks or grows. `announceScopes` is removed from the hub and from the Workers notifier. A session that lost a registration still gets a `catchup-required` wake, and the client's `onScopesChanged` listeners run the app's unit discovery for units the actor may newly read.",
    links: [
      {
        href: '/concepts-realtime/#grown-grants',
        label: 'Grown grants',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'The client runs eight segment downloads at once',
    body: 'The client limit `segmentPrefetch` is removed: the TypeScript client runs eight segment downloads of a pull response at once, of which at most two are SQLite images. Delete the key from `limits`.',
    links: [
      {
        href: '/concepts-bootstrap/#parallel-downloads',
        label: 'Parallel downloads',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'A pull keeps six segment puts in flight',
    body: 'The server limit `maxConcurrentSegmentPuts` is removed: a pull keeps up to six rows segment puts in flight, the connection limit of a Workers invocation. Delete the key from `limits`.',
    links: [
      {
        href: '/guide-server/#request-limits',
        label: 'Request limits',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'A schema bump that keeps tables reports ready',
    body: 'Availability reports `migrating` only while no synced table is readable: before the reset commits, and for a reset that kept no table. A bump that keeps tables reports `ready` as soon as the reset commits, online and offline, and the status snapshot carries `upgradeKeptTables` beside `upgrading`. Queries over kept tables answer `ready` with their rows; a query whose window coverage names a rebuilt unit stays `loading` until that unit completes. Before, a bump that changed 2 tables kept an app on its start screen for minutes with the rest of its replica on the device, and offline the screen never cleared. Apps that waited for `ready` now open during such a bump; render rebuilt tables from the query phase. The multi-tab protocol is 6.',
    links: [
      {
        href: '/concepts-schema-upgrades/#what-the-app-sees',
        label: 'Schema upgrades',
      },
    ],
  },
  {
    date: '2026-11-19',
    title:
      'The realtime supervisor waits while another tab holds the security gate',
    body: "Tabs of a shared replica share one core, so one tab's `beginSecurityPreflight()` gates every tab until its `activateSecurity()`. A realtime supervisor whose first diagnostics read, connect or catch-up round meets that gate with `client.security_preflight_required` now stays in phase `protected` and counts no retry; the diagnostics report the activation emits makes it read again and connect without a retry delay. Before, the refused read latched `realtime.diagnostics_unavailable`, and the tab never connected realtime again. Any other non-retryable read failure still latches.",
    links: [
      {
        href: '/platform-web-realtime/#install-the-supervisor',
        label: 'Realtime & lifecycle',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'A re-key resets only the units over the re-keyed table',
    body: "A schema bump that changes a table's scope patterns no longer raises the pruning horizon of every partition. The re-key takes a commit sequence number of its own and records it as the table's horizon, and the server never serves a change of that table logged at or below it. A unit over the re-keyed table whose cursor lies below the table horizon resets and bootstraps again; units over other tables keep their cursors. Before, every unit of every client bootstrapped again, including clients of an earlier version kept by a schema window: one app's bump that added a second scope pattern to one table made every device download its whole replica. A client that takes the bump downloads the re-keyed table and keeps its other tables. A custom server storage implements `getHorizons`.",
    links: [
      {
        href: '/concepts-schema-upgrades/#changing-a-tables-scope-patterns',
        label: "Changing a table's scope patterns",
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'A building pull writes KEEPALIVE frames',
    body: "A response that is not built after 10 s goes out with its header frames and a `KEEPALIVE` frame, then one `KEEPALIVE` every further 10 s until the rest is built. A cold pull that stores segments for 90 s now completes in one round: the native client's 30 s socket silence bound and the 60 s round bound of `syncUntilIdle` restart on every received chunk, and the native client's round bound also restarts on every byte over HTTP. Older clients skip the frame. A native round cut by the round bound reports `sync.idle_timeout` over HTTP too, and both clients add the round's `elapsedMs` to its details. A response still building after 300 s ends with the retryable `sync.segment_build_timeout` and stops its keepalives, so a segment store that never answers no longer holds a client indefinitely.",
    links: [
      {
        href: '/guide-server/#request-limits',
        label: 'Request limits',
      },
      {
        href: '/concepts-bootstrap/#running-rounds-until-idle',
        label: 'Running rounds until idle',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'A cold pull stores its segments concurrently',
    body: 'A pull stores up to `maxConcurrentSegmentPuts` rows segments in the segment store at once (default 6) while it scans the next bootstrap page, across every unit it bootstraps. Before, it waited for each put before scanning the next page, so a cold pull took the sum of its puts. Sixteen segments to a store with 1,000 ms per put take 3.0 s instead of 16.1 s. The response carries the same frames in the same order, and a failed put fails the pull with the error of the first failed page. A custom segment store must accept concurrent puts.',
    links: [
      {
        href: '/guide-server/#request-limits',
        label: 'Request limits',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'The server sets server-owned columns inside the push',
    body: "A column listed in a table's `serverColumns` in `syncular.json` is server-owned: a `serverColumns` hook on the sync config sets it for every accepted upsert inside the push transaction, after scope authorization and before the validators, and can read the commit's candidate state. The row is stored and delivered with the server's values in the same commit, and on an insert its scopes are taken from them, so a row reaches the units of a server-set scope value at once. The server discards a pushed value of such a column, so apps built before the column existed or before it became server-owned keep pushing; a current client refuses the column in mutation values with `sync.invalid_request`. A schema window may mark an existing column server-owned and may add a scope pattern over an appended server-owned column without flooring older apps.",
    links: [
      {
        href: '/guide-server/#server-owned-columns',
        label: 'Server-owned columns',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'A required column can become nullable',
    body: 'A migration can make a required column nullable with `ALTER TABLE t ALTER COLUMN c DROP NOT NULL`; it was rejected before. Typegen types the column `number | null` (`Option<i64>` in Rust). At the bump the server keeps every stored value and payload: PostgreSQL drops the constraint, and SQLite, D1 and the local authority rebuild the table with its indexes. Clients download the relaxed table again and replay their queued writes. A client of an earlier version would refuse a NULL, so it receives the schema floor until it updates.',
    links: [
      {
        href: '/guide-schema/#make-a-required-column-nullable',
        label: 'Make a required column nullable',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'Live queries wait for the rows a bootstrap import writes',
    body: 'While a round imports, a live query no longer reads again after each rows block or image chunk of a bootstrap, whose rows belong to units still bootstrapping. A query whose last answer was complete reads again on a server COMMIT or a local write into its tables, when a unit of its coverage changes state, when the import ends, and on `refresh()`. In a round of 87 bootstrapping units under four complete and four incomplete live queries, the queries read 8 times instead of 24 and the round in an OPFS worker took 119 to 124 ms instead of 133 to 136 ms.',
    links: [
      {
        href: '/concepts-bootstrap/#reading-during-import',
        label: 'Reading during import',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'An incomplete live query waits for the import that completes it',
    body: "A live query whose last answer has incomplete coverage no longer reads again after every import transaction. While a round imports, it reads again when its pending units finish, when a local write changes its tables, when the import ends, and on `refresh()`; it shows `partial` until then. A production-size first load in an OPFS worker sent 225 such reads to the worker during one pull's import, and the next pull started 1.7 s later. Queries whose last answer was complete read after every change, as before.",
    links: [
      {
        href: '/concepts-bootstrap/#reading-during-import',
        label: 'Reading during import',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'A tab of a new build no longer follows a leader of an older one',
    body: "Syncular 0.59.0 to 0.91.0 all announced multi-tab protocol 3 although the API a follower forwards changed between them, so with an unchanged schema version a new tab was served by an older tab's core and showed that core's failed rounds. Tabs now announce protocol 4: the first tab of the new build makes an older leader step down and takes the lead. A test fingerprints the forwarded surface (`WorkerApi`, the worker init configuration, worker events, tab messages and every type they name) and fails until the protocol is bumped with it.",
    links: [
      {
        href: '/platform-web-specifics/#build-compatibility',
        label: 'Build compatibility',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'A round of many small sections commits a few transactions',
    body: "The TypeScript client committed every rows block and every section end of a bootstrap round in its own transaction, and `setWindow` one per added value. In the OPFS worker each commit costs about 40 sync-access-handle calls, so a web app's plan round of 87 small sections applied 2,650 rows per second. The client now runs the blocks and section ends of consecutive unit sections as savepoints of one transaction of at most 1,024 rows (SPEC §1.4 rule 4, which the Rust client already followed) and lets local reads run after each commit. The plan-shaped benchmark round commits 7 transactions instead of 352 and applies 19,000 to 22,000 rows per second instead of 1,600 to 2,600. `setWindow` registers all added values in one transaction; when it fails it now registers none of them. Rows payloads report `importWriteMs` and `importCommitMs` in progress like image payloads.",
    links: [
      {
        href: '/benchmarks/#a-round-of-many-small-unit-sections',
        label: 'A round of many small unit sections',
      },
      {
        href: '/concepts-windowing/',
        label: 'Windows',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: "A fresh replica's first sync is one round trip",
    body: "A replica without a stored log epoch sent its first pull without one, received a header-only response carrying the epoch, and sent the same pull again; in a production trace that first round was a 5.6 s HTTP request before the socket was up. The client now adds the `ADOPT_EPOCH` request frame to that pull, the server serves it under the current epoch, and the client stores the epoch before it applies the units' sections. The outbox still waits for the next round, which carries the epoch. A replica with a stored epoch is unchanged, and a mismatch still resets it. A server from 0.91.0 or earlier skips the frame and answers as before, so the client takes the extra round trip against it; upgrade servers first.",
    links: [
      {
        href: '/server-operations/#client-behavior-after-traffic-resumes',
        label: 'Client behavior after traffic resumes',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'A segment download names its requested scopes to resolveScopes',
    body: "Every `GET /segments/:id` calls `resolveScopes` for the actor's whole scope set, so a resolver that walks an authority graph paid the whole walk once per segment of a bootstrap. The call now carries `phase: 'segment-download'` and `requested`, the download's `X-Syncular-Scopes` map, and the resolver may answer for those values only; the download reaches the same 200, 403 or 404. On PostgreSQL a download reads the partition registry and the backfill checkpoint versions in one statement instead of two. Signed URLs remove the per-download `resolveScopes` call: the pull mints them after its one resolution, and a revocation reaches them when their TTL elapses.",
    links: [
      {
        href: '/guide-auth/#segment-downloads',
        label: 'Segment downloads',
      },
      {
        href: '/server-storage-reference/#cost-of-a-direct-download',
        label: 'Cost of a direct download',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'Claims made in reaction to a round ride its confirming round',
    body: "A drive to idle sends one more round after a round that applied rows, to confirm idle, and it went out at once, so the units an app claims in reaction to those rows waited for the drive after it. With `coalesceMs` that confirming round now starts `coalesceMs` later and carries the claims made in between. `installSyncScheduler` and the worker `autoSync` loop pass their `coalesceMs`, the worker applies the handle's value to the realtime supervisor's catch-up drive, and `syncUntilIdle({ coalesceMs })` sets it on an app drive. Rounds that continue a bootstrap start at once.",
    links: [
      {
        href: '/platform-web-realtime/#realtime-policy',
        label: 'Realtime policy',
      },
      {
        href: '/guide-server-clients/#set-up-a-local-replica',
        label: 'Set up a local replica',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'Encrypted rows segments decrypt up to 2.8 times faster',
    body: "Applying a rows segment imported the key into WebCrypto again for every encrypted value and decrypted the rows of a block one after another. The client now imports a key once per key array and decrypts a block's rows concurrently. A 10,000-row bootstrap of a 34-column table with 17 encrypted columns applies at 9,600 rows per second in the OPFS worker (0.90.0: 7,300) and 15,500 on Bun (5,600). Tables without encrypted columns apply as before: 39,000 to 42,000 rows per second for 12 columns and two indexes in the OPFS worker.",
    links: [
      {
        href: '/benchmarks/#rows-segments-through-the-client',
        label: 'Rows segments through the client',
      },
    ],
  },
  {
    date: '2026-11-19',
    title: 'A live page loads only the changes it delivers',
    body: "The live-section read loaded every candidate commit the 16 MiB byte budget admitted, delivered 1,000 changes and dropped the rest, so the next round read them again; a client 290 commits behind read 420,807 change rows to receive about 18,000. The candidate read now counts each candidate's changes per unit key, and the change read loads candidates only until those counts reach the rest of `limitCommits`. On SQLite, catching up 290 commits of 62 changes reads 17,980 change rows instead of 162,378, in the same 18 rounds with the same commits delivered.",
    links: [
      {
        href: '/server-storage-reference/#pull-path',
        label: 'Pull path',
      },
    ],
  },
  {
    date: '2026-11-18',
    title: 'Decide a conflict offline with replaceCommitOutcome',
    body: "`replaceCommitOutcome(outcome)` records keep-mine for an active conflict or rejection, and `replaceCommitOutcome({ ...outcome, replacement })` records an edited payload. The call returns the replacement's commit id at once, offline too, and local reads show the replacement. The client writes it after its next completed sync proves the server row the decision was made against, or refuses it with `sync.replacement_refused` and `details.reason` (`base_moved`, `schema_floor`, `missing_coverage`, `revoked`, `outcome_unavailable`) and keeps it as a new conflict. A pending decision is an `active` outcome with a `replacementClientCommitId` and survives a restart. Browser workers, Tauri, React Native, Swift, Kotlin, Flutter and Rust expose the same call. `proveCurrentBase` is unchanged.",
    links: [
      {
        href: '/reference-outbox-outcomes/#decide-without-waiting-for-the-server',
        label: 'Decide without waiting for the server',
      },
    ],
  },
  {
    date: '2026-11-18',
    title: 'pendingCommits returns whole commits on every host',
    body: 'The Tauri and React Native bridges returned bare commit IDs from `pendingCommits()`; they now return the same `OutboxCommit` objects as the in-process client and the worker handle: `seq`, `clientCommitId`, `createdAtMs` and `operations`. The Rust core adds `pending_commits()` and the command bridge a `pendingCommits` command, both emitting the TypeScript JSON. `SyncClientLike.pendingCommits` is typed `OutboxCommit[] | Promise<OutboxCommit[]>`.',
    links: [
      {
        href: '/reference-outbox-outcomes/#pending-commits',
        label: 'Pending commits',
      },
    ],
  },
  {
    date: '2026-11-18',
    title: 'Follow a commit from the outbox to its outcome in React',
    body: '`useCommitDelivery(ids)` returns, per commit, `pending` while the outbox holds it, `known` with its final outcome, or `unknown` when neither the outbox nor the outcome journal holds the ID, which separates an outcome retention removed from a commit still waiting for the server. The hook reads every listed commit in one `snapshotRead` and re-reads on change batches that carry the outbox count or an outcome-journal change. `commitDelivery(id)` is now on `SyncClientLike`, the worker handle and the Tauri and React Native bridges, with the same three states as the in-process client and the Rust core.',
    links: [
      {
        href: '/platform-react-realtime/#follow-a-write-to-its-outcome',
        label: 'Follow a write to its outcome',
      },
      {
        href: '/reference-outbox-outcomes/#delivery-status',
        label: 'Delivery status',
      },
    ],
  },
  {
    date: '2026-11-18',
    title: 'A schema bump re-downloads only the changed tables of a unit',
    body: "A unit that covers a table whose generation changed and tables whose generation did not now keeps its rows of the unchanged tables and bootstraps only the changed ones. Its next pull carries a new `RESTRICT` request frame with the unit's kept cursor and the changed tables; once those tables are bootstrapped the unit catches up on every covered table from the kept cursor. Before, the unit downloaded every table it covers: a bump that changed one of 24 tables re-downloaded about 26,000 rows in 25 segments and kept a browser in `upgrading` for 41 s. A server older than this release skips the frame and serves the whole unit as before, and a kept cursor below the pruning horizon also bootstraps the whole unit. Upgrade servers before clients.",
    links: [
      {
        href: '/concepts-schema-upgrades/#units-that-cover-changed-and-unchanged-tables',
        label: 'Units that cover changed and unchanged tables',
      },
    ],
  },
  {
    date: '2026-11-18',
    title: 'One blob-cache cap for in-process, worker and native clients',
    body: "Breaking. The blob-cache cap moved from `SyncClientConfig.blobCacheMaxBytes` to `limits.blobCacheMaxBytes`, the key the Rust core already reads. Move the option into `limits`; the top-level field is gone. `createSyncClientHandle` forwards `limits` to its worker core, so a browser worker's blob cache now honors the cap; before, the worker had no way to set it and its cache grew without bound.",
    links: [
      {
        href: '/concepts-blobs/#the-local-blob-cache',
        label: 'The local blob cache',
      },
    ],
  },
  {
    date: '2026-11-18',
    title:
      'Rows segments skip the failure journal for rows without a retained row',
    body: "A rows segment applied to a table that holds retained rows of failed commits no longer writes the failure journal for every landing row. Each 1,000-row block writes the server base of the retained rows it overwrites and refreshes the retained intents' unique conflicts once. With ten retained rows on a table with a unique index, a 10,000-row segment of a 12-column table bootstraps at 48,356 to 49,358 rows/s in the OPFS worker, up from 6,015 to 6,092 rows/s in 0.85.0; updates went from 4,757 to 40,486 rows/s or more. Tables without retained rows apply at the same rate as before.",
    links: [
      {
        href: '/benchmarks/#rows-segments-over-retained-failures',
        label: 'Rows segments over retained failures',
      },
      {
        href: '/reference-outbox-outcomes/',
        label: 'Outbox outcomes',
      },
    ],
  },
  {
    date: '2026-11-18',
    title: 'Wider segment downloads and fewer empty rounds on a cold start',
    body: "`limits.segmentPrefetch` sets how many segment downloads of one pull response the TypeScript client runs at once (default 4); SQLite images stay at two at a time. `installSyncScheduler` and the browser worker handle accept `coalesceMs`: a queued drive waits that many milliseconds, so claims and writes made in one burst ride in one pull. The scheduler, the worker's `autoSync` loop and the realtime supervisor now drive with `syncUntilIdle({ skipEmpty: true })`, which ends without a request on a replica with no unit, no outbox commit and no unit list left to clear on the server; before, a freshly signed-in client ran an empty round before its first claims. `syncUntilIdle()` without the option and `sync()` still send a request. The Rust core is unchanged: it downloads segments one at a time and its host loops keep their rounds. Every structural decode failure in `@syncular/core` is now built by the exported `invalidInput(message)`; codes and messages are unchanged.",
    links: [
      {
        href: '/concepts-bootstrap/#parallel-downloads',
        label: 'Parallel downloads',
      },
      {
        href: '/guide-server-clients/',
        label: 'Server-side clients',
      },
      {
        href: '/platform-web-realtime/#realtime-policy',
        label: 'Browser realtime',
      },
    ],
  },
  {
    date: '2026-11-18',
    title: 'Progress counts a whole unit bootstrap',
    body: "`SyncProgress` gains `unitRowsTotal` and `unitRowsProcessed`, so an app can show \"x of y\" rows for a unit's first load. When a bootstrap takes its pin, the server counts the unit's rows on the scope index and states them in a new `UNIT_EXTENT` frame after each of the bootstrap's `SUB_START` frames, with the rows already delivered; the resume token carries both, so the count continues across segments, rounds and a retried round. The count only rises and ends equal to the total. A server that predates the frame states nothing, and both fields stay absent. `UNIT_EXTENT` is an additive frame inside wire version 4: older clients skip it. A custom `ServerStorage` implements the new `countScopedRows` method. The TS and Rust clients and the Rust local authority behave alike.",
    links: [
      {
        href: '/platform-web-realtime/#sync-progress',
        label: 'Sync progress',
      },
      {
        href: '/server-storage-reference/',
        label: 'Storage reference',
      },
    ],
  },
  {
    date: '2026-11-18',
    title: 'Alternative write sets and NULL scope columns',
    body: "`writeScopeVariables` accepts alternative sets, such as `[['facility_id'], ['centre_window_id']]`. Any set that matches the stored row admits an update or delete; only the first set, the owner set, admits an insert or a `rescope`. A scope column outside the owner set may be NULL: the row has no stored scope for that variable, so no unit over it receives the row and no set containing it admits a write, and a schema bump re-keys the row without `sync.storage.scope_value_missing`. The TS server and the Rust local authority apply the same rules.",
    links: [
      {
        href: '/concepts-scopes/#alternative-write-sets',
        label: 'Alternative write sets',
      },
      {
        href: '/concepts-scopes/#null-scope-columns',
        label: 'NULL scope columns',
      },
    ],
  },
  {
    date: '2026-11-18',
    title: 'The Rust transport has one realtime connect method',
    body: 'Breaking. `Transport::realtime_connect` takes the client id: `fn realtime_connect(&mut self, client_id: &str)`. `realtime_connect_for_client` is removed. A transport that implemented it renames it; a transport that implemented only `realtime_connect` adds the parameter and ignores it. `HostTransport::new_from_config` is removed; call `HostTransport::from_config`. `syncular-command` no longer exports `bytes_to_hex`, `hex_to_bytes`, `parse_limits`, `parse_encryption` and `parse_previous_version_context`, and `syncular-ffi` no longer re-exports the native transport as `transport`. These TypeScript exports had no caller and are removed: `SyncClient.leaseRemainingMs`, `isBlobRef` in `@syncular/core`, `d1Storage` in `@syncular/server-workers` (construct `new D1ServerStorage(binding)`), and `queryNameFromFile` in `@syncular/typegen` (call `queryNameFromPath`). On SQLite and Postgres, `ensureSchema` against a database whose stored schema version is newer than the configured schema now fails with `sync.storage.schema_changed` and both versions in `details`, as D1 does; it threw an uncoded `Error` before.',
    links: [
      {
        href: '/platform-rust-specifics/',
        label: 'Rust specifics',
      },
    ],
  },
  {
    date: '2026-11-18',
    title: 'Each sync round carries an identity',
    body: 'Diagnostics `lastRound` now carries `epoch` and `attempt`, and every progress snapshot carries the same `epoch`. `attempt` is the progress attempt that ran the round; `epoch` is a random string each client core generates when it starts, so a Worker handover or a process restart counts attempts from 1 under a new `epoch`. Observers count rounds by `(epoch, attempt)`, which stays distinct when two rounds complete in the same millisecond or the clock stands still. A `sync()` call refused with `sync.offline` before it starts an attempt no longer records a failed `lastRound` in the TypeScript client, matching the Rust client. A round the Rust client abandons mid-flight (realtime loss, security teardown) now ends its attempt as failed instead of leaving progress `running`, matching the TypeScript client.',
    links: [
      {
        href: '/platform-web-troubleshooting/#transport-failures',
        label: 'Transport failures',
      },
    ],
  },
  {
    date: '2026-11-18',
    title: 'A patch can follow an upsert of its row in one commit',
    body: "`mutate` resolved each sparse patch against the local row as it stood before the batch, so `mutate([upsert, patch])` of one new row threw `sync.row_missing`. A patch now reads its row as the batch's earlier operations leave it, in the TS and Rust clients: the overlay shows the merged row, and the server applies the operations in order to the same result. A patch after a delete of its row in the same batch still raises `sync.row_missing`.",
    links: [
      {
        href: '/reference-outbox-outcomes/#atomic-sparse-aggregates',
        label: 'Atomic sparse aggregates',
      },
    ],
  },
  {
    date: '2026-11-18',
    title: 'A live section reads only its candidate commits',
    body: "The live-section change read on SQLite, D1 and PostgreSQL storage started at commit 0, so every pull after a commit visited the partition's whole change log up to the last candidate. It now seeks the candidate commits by `(partition, commit_seq)`. With 160,000 changes in commit 1 and 84 unit keys, a live window over commit 26 reads in 0.4 ms instead of 3.9 s on SQLite.",
    links: [
      {
        href: '/server-storage-reference/#pull-path',
        label: 'Pull path',
      },
    ],
  },
  {
    date: '2026-11-18',
    title: 'A validator query over unwritten tables adds no savepoint',
    body: "PostgreSQL storage wrote a commit's held-back rows behind a savepoint before every registered query, so a validator that reads authority tables the commit never writes cost two extra statements under the partition lock. A registered query, scan or by-index read now writes held-back rows only when one of the tables it reads has some. A one-row commit with a one-query validator holds the lock for 6 statements instead of 8.",
    links: [
      {
        href: '/server-storage-reference/#push-path',
        label: 'Push path',
      },
    ],
  },
  {
    date: '2026-11-18',
    title: 'A json column reads as JSON text on every storage',
    body: "A registered query over a `json` column returned a parsed object on PostgreSQL, while SQLite, D1, `getRow` and the generated row type give the JSON text, so code that followed the type broke only on PostgreSQL. The authoritative query's derived relation now casts a json column to text. Bun.sql also JSON-encoded the string bound to a `jsonb` column, so row writes stored json columns and `_sync_scopes` as JSON strings; they now bind as text before the JSONB cast.",
    links: [
      {
        href: '/server-storage-reference/#push-path',
        label: 'Push path',
      },
    ],
  },
  {
    date: '2026-11-18',
    title: 'A one-row push holds the partition lock for 5 statements',
    body: "Lock time is statements times the round trip to PostgreSQL. A one-row push held the partition lock for 10 of Syncular's statements, and a validator's registered query added a cursor read. PostgreSQL storage now numbers commits from the lock read, settles the watermark and results in the admission statement, holds a commit's writes back until the next statement or `COMMIT`, and takes a savepoint only when a commit's writes must reach the database early. A one-row commit holds the lock for 5 statements, ten one-row commits in one request for the same 5. At a sub-millisecond round trip one partition applied 141 commits a second with ten pushers, against 66 before.",
    links: [
      {
        href: '/server-partitions/#throughput-of-one-partition',
        label: 'Throughput of one partition',
      },
    ],
  },
  {
    date: '2026-11-18',
    title: 'The empty first answer of a live query notifies only on request',
    body: "Since 0.72.2 a live query notified its observers once for the revision of an empty answer with pending coverage, while its phase stayed `loading`. Every consumer of every query re-rendered for it; on a cold start of one app's plan, 39 of 42 render commits were these. A query now notifies for that answer only with `publishFirstAnswer: true` on `useQuery`, `useRawSql` or `store.query`; `getSnapshot` returns the revision either way.",
    links: [
      {
        href: '/platform-react-reads-writes/',
        label: 'React reads and writes',
      },
    ],
  },
  {
    date: '2026-11-18',
    title: 'A host announces grown scopes to connected clients',
    body: '`refreshScopes` covered a narrowed grant; a grown one had no counterpart, so an app with discovered units polled its discovery to see new ones. `announceScopes(partition, actorIds)` on the realtime hub, and on the Workers notifier across shard objects with retry, sends each connected session of those actors a `scopes` event without scope values. Clients surface it as `onScopesChanged` (TypeScript client, worker handle, React, Tauri and React Native bridges) and `drain_scopes_changed` in Rust; the app runs its discovery then. Clients that predate the event ignore it.',
    links: [
      {
        href: '/concepts-realtime/#grown-grants',
        label: 'Grown grants',
      },
    ],
  },
  {
    date: '2026-11-18',
    title: 'OPFS replicas cache 64 MiB of pages',
    body: "SQLite's default page cache holds 31 pages of 64 KiB, and in a private window every miss is an OPFS call of about 0.27 ms. A unit's first-page clear on an 87,267-row table without an index on the unit's scope columns took 62 to 70 s. Both cores now open an OPFS replica with a 64 MiB page cache, and a rows clear lists its rows only when a pending write needs a replay. A cold private window of Diego's catalogue loaded in 14 to 36 s instead of 197 to 219 s, with search working once its unit completed.",
    links: [
      {
        href: '/platform-web-specifics/#support-floor',
        label: 'Web specifics',
      },
    ],
  },
  {
    date: '2026-11-17',
    title: 'Measured throughput of one partition on PostgreSQL',
    body: 'The partitions page publishes the push and pull ceiling of one partition on PostgreSQL 17 with its method. With a 13 ms round trip to the database, one-commit requests reach 6 to 7 commits a second and ten-commit requests 10 to 11, because each commit holds the partition lock for its statements times the round trip; below 1 ms, 85 commits a second with one pusher and 162 with ten. Pull-only rounds take no lock and kept 165 to 190 rounds a second while pushes saturated the partition. `bun run load:ceiling` reruns the matrix against an app with its own validator.',
    links: [
      {
        href: '/server-partitions/#throughput-of-one-partition',
        label: 'Throughput of one partition',
      },
    ],
  },
  {
    date: '2026-11-17',
    title: 'A new OPFS replica uses 64 KiB pages',
    body: 'An ephemeral browser profile keeps OPFS in memory, where each sync access handle call costs about 0.27 ms whatever its size, and SQLite wrote one 4 KiB page per call. A new OPFS replica now uses 64 KiB pages. Importing 60,572 catalogue codes and 78,540 relations took 88 to 106 s in an ephemeral Chromium context and now takes 3.7 to 4.7 s; a persistent profile went from about 4.5 s to 2.5 s, and single-row writes cost the same. Existing replicas keep their page size.',
    links: [
      {
        href: '/platform-web-specifics/#support-floor',
        label: 'Web specifics',
      },
    ],
  },
  {
    date: '2026-11-17',
    title: 'Workers on PostgreSQL: rounds in the Worker, sockets in shards',
    body: "The documented Workers setup forwarded every `/sync` request to the partition's Durable Object, which also held every socket, so pulls and segment downloads queued on one thread behind pushes. With PostgreSQL, `shard` keeps every round in the stateless Worker under the database's partition lock, sockets live in Durable Objects sharded by a key the app chooses, and the partition's object relays each commit to every shard that holds sockets, retrying failed relays. `prepareReadTransaction` gives a scope resolver one consistent read without the push lock.",
    links: [
      {
        href: '/server-workers/#postgresql-rounds-in-the-worker-sockets-in-shards',
        label: 'Rounds in the Worker, sockets in shards',
      },
    ],
  },
  {
    date: '2026-11-17',
    title: 'A reapplied image keeps every row findable',
    body: "The TypeScript client copied image rows with a conditional upsert. The FTS projection's BEFORE INSERT guard removed the entry of every held row, and a row at the same version skipped the update, so nothing wrote the entry back: one returning profile lost search for all 39,270 rows of a release after its ranges arrived again. The image copy now filters out rows held at the same or a newer version. On open, both cores rebuild a projection whose entry count differs from its table's row count, so damaged replicas repair themselves.",
    links: [
      {
        href: '/tooling-local-search/',
        label: 'Local search',
      },
    ],
  },
  {
    date: '2026-11-17',
    title: 'A cut bootstrap round resumes after its committed chunks',
    body: 'A bootstrap round cut in the middle of a range image downloaded that range again and applied it from its first row, because the record of applied segments lived in memory and named only completed ones; a private Chromium window stuck at 71 % for ten minutes. Both cores now persist, with each chunk, how many rows of each segment the unit applied at its current position, so a cut round, a recreated client or a restarted worker continues after the last committed chunk. In the TypeScript client the round bound now restarts whenever rows apply, so a round that keeps importing is never cut.',
    links: [
      {
        href: '/concepts-bootstrap/',
        label: 'Bootstrap',
      },
    ],
  },
  {
    date: '2026-11-17',
    title: 'A reload never evicts a held window unit before the app claims it',
    body: "After a reload the reactive store treated every window as empty, so the first claim to flush replaced the persisted window: a query's coverage claim for one catalogue release evicted the six other held releases, which downloaded again. A claim group now reads the core's window once before its first edit and keeps every held unit until a claim of the store names it. `useWindow` reports `loaded`, false until its first window read returns.",
    links: [
      {
        href: '/concepts-windowing/',
        label: 'Windowing',
      },
    ],
  },
  {
    date: '2026-11-17',
    title: 'One push request applies in one transaction',
    body: 'Every commit of a push request ran its own transaction, so a request of 10 commits took the partition lock and read the serve gate 10 times: 82 statements on PostgreSQL, each a round trip under the lock. The server now applies a request in one transaction with one lock, one gate and idempotency read and one batched result insert; each commit writes behind its own savepoint and costs 3 statements. The same request takes 37 statements, and its idempotent replay 4 instead of 22.',
    links: [
      {
        href: '/server-storage-reference/#push-path',
        label: 'Push path',
      },
    ],
  },
  {
    date: '2026-11-17',
    title: 'A claim that widens the window does not wait for the round',
    body: "The TypeScript client ran every `setWindow` on the operation chain that a sync round holds for its whole length, segment downloads and image imports included. A live query whose claim added an already complete unit stayed `loading` until another unit's range image finished importing: 7.1 s in an ephemeral Chromium profile. A widen now registers its units at once, like `subscribe`; only a shrink waits for the round. The same query is `ready` after 178 ms, two import chunks.",
    links: [
      {
        href: '/platform-react-reads-writes/#cached-reads-during-sync',
        label: 'Cached reads during sync',
      },
    ],
  },
  {
    date: '2026-11-17',
    title: 'A scan seeks the scope variable with the fewest index entries',
    body: "A `scanRows` with two or more scope variables sought the scope index with the alphabetically first one, so the bootstrap of one release among 20 read every row of the shared availability: 100,000 index entries in 101 statements, and a release without rows cost 1,563 statements. Every shipped storage now counts each variable's entries in one bounded statement, seeks the variable with the fewest and remembers the choice per filter. The same bootstrap reads 57,000 entries in 9 statements, and a release without rows costs one statement.",
    links: [
      {
        href: '/server-storage-reference/#pull-path',
        label: 'Pull path',
      },
    ],
  },
  {
    date: '2026-11-17',
    title: 'A drive deadline after completed rounds is not a failure',
    body: 'A `syncUntilIdle` drive whose rounds each made progress but together passed the 60 s deadline rejected with `sync.idle_timeout`, recorded a failed round and turned progress `failed` in the middle of a healthy bootstrap. Both cores now check the deadline before each round after the first: a drive past it resolves with `budgetExhausted` and the aggregate report, and every host loop starts the next drive at once. Each round keeps its own bound of `timeoutMs`, so a transport that never answers still ends in `sync.idle_timeout`.',
    links: [
      {
        href: '/troubleshooting/',
        label: 'Troubleshooting',
      },
    ],
  },
  {
    date: '2026-11-17',
    title: 'Validators see the authentication context',
    body: "The context `authenticate` returns now reaches the row validators' ambient context and the commit validator's input, over HTTP and the socket, so a host can refuse every push of a read-only session while the same person pushes from their own device.",
    links: [
      {
        href: '/guide-auth/#sessions-of-different-reach',
        label: 'Sessions of different reach',
      },
    ],
  },
  {
    date: '2026-11-17',
    title: 'A schema bump keeps tables whose generation did not change',
    body: 'Every schema version change dropped every synced table on every client, so a deploy that changed two tables made every client download a 424 MB catalogue again. Typegen now gives each table a generation that changes with its columns, primary key, scopes, indexes or FTS projections, or when a migration names the table. Across a bump both cores keep the rows of every table whose generation is unchanged, and a unit whose tables are all kept keeps its cursor; other tables and units re-bootstrap as before. A schema without generations keeps the full reset.',
    links: [
      {
        href: '/concepts-schema-upgrades/',
        label: 'Schema upgrades',
      },
    ],
  },
  {
    date: '2026-11-17',
    title: 'SQLite images ship in bounded range images',
    body: "The server published and served a table's SQLite image as one segment however large, so a browser client held the whole body and its copy in the wasm heap, and a broken download started over. The server now builds a table's image as primary-key range images of at most `limits.maxImageSegmentBytes` (default 32 MiB) and serves them as successive bootstrap pages. Both clients clear the table on the first range only, hold at most two image bodies at once, carry the chunk size across ranges, and do not download a range they already applied again. On 351 MB of catalogue images the browser worker's peak memory falls from about 1,330 MiB to about 460 MiB, and the import takes 1.6 to 1.7 s instead of 1.5 s.",
    links: [
      {
        href: '/concepts-bootstrap/',
        label: 'Bootstrap',
      },
    ],
  },
  {
    date: '2026-11-17',
    title: 'Sessions of different reach resolve their own scopes',
    body: "`authenticate` can return a `context` string beside `actorId` and `partition`, for example `kiosk:facility-a`. The server passes it unchanged to `resolveScopes` on HTTP and socket rounds, remote operations, segment and blob downloads, realtime registrations and admin reads, so one person's kiosk session and own device session resolve different scopes. Signed segment URLs carry the context in their token, and an auth lease authorizes only the context it was issued under.",
    links: [
      {
        href: '/guide-auth/#sessions-of-different-reach',
        label: 'Sessions of different reach',
      },
    ],
  },
  {
    date: '2026-11-17',
    title: 'Window claims wait through security preflight',
    body: 'A window claim made while the client was in security preflight called `setWindow` at once, was refused with `client.security_preflight_required`, and `useRetainedWindow` kept that error after a later round applied the claim. The reactive store now holds the edit: its `ready` promise stays pending, and the store applies it when the client turns active.',
    links: [
      {
        href: '/concepts-local-data-purge/#race-free-security-bootstrap',
        label: 'Security preflight',
      },
    ],
  },
  {
    date: '2026-11-17',
    title: 'Generated read types name sealed encrypted columns',
    body: "A sealed row (`missingKey: 'seal'`) holds NULL in every encrypted column, but typegen still typed a non-null encrypted column as present in row types, query results and `resultColumns`. Typegen now reads every encrypted column as nullable in all languages; insert and update types keep the declared nullability. A query can select the sealed marker with an alias (`p._sync_sealed_key AS sealed_key`) on a table with an encrypted column. A result column named with the `_sync_` prefix now fails with `typegen.reserved_result_column`, because clients strip such keys from query rows.",
    links: [
      {
        href: '/concepts-encryption/#rows-under-a-key-the-device-lacks',
        label: 'Rows under a key the device lacks',
      },
    ],
  },
  {
    date: '2026-11-16',
    title: 'Sealed apply for rows under a missing key',
    body: "A row whose envelope named a key the keyring did not hold failed the whole round with `client.encryption_key_missing`, so one row under another practice's key stopped sync for every table. With `missingKey: 'seal'` on the keyring, both cores land such a row with its encrypted columns NULL and the key id in the reserved column `_sync_sealed_key`, and the round continues. A sealed row refuses local writes. Installing the key through `activateSecurity()`, or the next round with the key available, decrypts it in place. The default stays `'fail'`.",
    links: [
      {
        href: '/concepts-encryption/#rows-under-a-key-the-device-lacks',
        label: 'Rows under a key the device lacks',
      },
    ],
  },
  {
    date: '2026-11-16',
    title: 'Image import transactions hold at least 1,024 rows',
    body: '0.72.1 sized each image transaction after the first to 100 ms. A commit costs tens of milliseconds whatever its row count, so the rule shrank transactions to a few hundred rows, and with OPFS in memory to under 100: a 114,007-row catalogue took 6.0 s on disk and more than 140 s in memory, against 4.3 s and 19 s with 0.72.0. A transaction now holds at least 1,024 rows and is sized to 250 ms. The same import takes 3.0 s on disk with transactions of up to 345 ms.',
    links: [
      {
        href: '/concepts-bootstrap/',
        label: 'Bootstrap',
      },
    ],
  },
  {
    date: '2026-11-16',
    title: 'Live queries publish the revision of an empty first read',
    body: "A live query whose first read answered with no rows while coverage was pending kept the unread snapshot, with `revision` undefined, so a host could not tell an answered empty read from one still waiting. The store now publishes that answer once with its revision and `phase: 'loading'`.",
    links: [
      {
        href: '/platform-react-reads-writes/',
        label: 'React reads and writes',
      },
    ],
  },
  {
    date: '2026-11-16',
    title: 'Image imports size transactions by time',
    body: 'A SQLite image imported in transactions that doubled from 1,024 to 65,536 rows. Rows with an FTS5 projection over long text cost about 550 ms per 1,024 rows, so later transactions held the worker for seconds and a local read waited up to 7.4 s. Both cores now size each transaction after the first from the one before: at most twice its rows, and at most the rows it applied per 100 ms from start to commit. Cheap rows still double until a transaction reaches 100 ms.',
    links: [
      {
        href: '/concepts-bootstrap/',
        label: 'Bootstrap',
      },
    ],
  },
  {
    date: '2026-11-16',
    title: 'Live queries wait through security preflight',
    body: 'A live query that read or claimed its window while the client was in security preflight went to `error` with `client.security_preflight_required` and stayed there after `activateSecurity()` until its tables changed. It now keeps its last rows and phase without an error and reads again on activation, on the browser worker and the native bridge. `statusSnapshot().securityLifecycle` reports the gate, and entering and leaving preflight each emit a status change batch.',
    links: [
      {
        href: '/concepts-local-data-purge/#race-free-security-bootstrap',
        label: 'Security preflight',
      },
    ],
  },
  {
    date: '2026-11-15',
    title: 'Access lost during a bootstrap revokes the unit',
    body: "When access changes after the server answered with a segment reference and before the client downloads it, the segment endpoint refuses the download with `sync.forbidden`. Both cores now apply nothing of that unit's section and run the next round in the same drive, which revokes the unit. Before, the drive failed with `sync.forbidden` and no further round ran until the host drove one, so a member who lost access during the first bootstrap saw a failed sync.",
    links: [
      {
        href: '/concepts-scopes/',
        label: 'Scopes',
      },
    ],
  },
  {
    date: '2026-11-15',
    title: 'A refused realtime disconnect no longer ends realtime',
    body: 'When `disconnectRealtime()` rejects, the realtime supervisor now counts the socket as released and reconnects on its retry schedule, followed by a catch-up round. Before, it latched phase `unsupported` with `realtime.disconnect_failed` and made no further attempt, so a page that stayed online and visible received no round until a reload. The snapshot names the refusal as `disconnectCauseCode` until the next `connected`. The Tauri, React Native and other native hosts no longer refuse `disconnectRealtime` during security preflight or once the client is shut down, and the browser handle accepts it after `close()`.',
    links: [
      {
        href: '/platform-web-realtime/',
        label: 'Browser: realtime & lifecycle',
      },
    ],
  },
  {
    date: '2026-11-14',
    title: 'A purge also clears earlier outcomes of the purged rows',
    body: '`purgeLocalData` rewrites the outcome journal entries recorded before it that name a purged row or carry a matching value: an earlier rejection or conflict loses its operations, rejection details and conflict row, and keeps its commit id, status and codes. With the 0.70.2 file rewrite, a purged row leaves no value in the replica file.',
    links: [
      {
        href: '/concepts-local-data-purge/#what-the-purge-does',
        label: 'What the purge does',
      },
    ],
  },
  {
    date: '2026-11-14',
    title: 'A local data purge leaves no purged value in the replica file',
    body: 'SQLite kept a purged value readable in freed pages of the database file and in WAL frames written before the purge; a raw scan of an OPFS pool file still found the name of a purged row. `purgeLocalData` now rewrites the replica file with `VACUUM` and `secure_delete` and truncates the WAL, in the browser worker, in Bun and Node replicas and in the native client. A commit the purge drops is journaled without its operations. Outcomes journaled before the purge still keep theirs.',
    links: [
      {
        href: '/concepts-local-data-purge/#what-the-purge-does',
        label: 'What the purge does',
      },
    ],
  },
  {
    date: '2026-11-14',
    title:
      'A large commit no longer stalls the pull of every replica behind it',
    body: "The live section read every change of up to 64 candidate commits, all tables and all payloads, before it filtered them, and a section never split a commit. A 150 MB import therefore loaded 150 MB per pull for each replica behind it and reset a 128 MB Durable Object on every attempt. The storage now sizes candidate commits in SQL and loads only the changes of covered tables that carry a unit's scope value. The new `limits.maxLiveSectionBytes` (16 MiB by default) cuts a section before the commit that would pass it, and resets the units that a commit larger than the budget reaches, so they bootstrap from the stored rows instead.",
    links: [
      {
        href: '/guide-server/#request-limits',
        label: 'Request limits',
      },
    ],
  },
  {
    date: '2026-11-14',
    title: 'refreshScopes wakes the sessions it revoked',
    body: '`RealtimeHub.refreshScopes` sends a `catchup-required` wake-up to each session whose registrations it removed or narrowed. The client runs a round, and its revocation purge deletes the rows of the revoked scope. Before, the refresh stopped the deltas but sent the session nothing, so an idle client kept the revoked rows until it happened to sync again. Sessions whose scopes stayed the same or widened receive no wake-up.',
    links: [
      {
        href: '/concepts-realtime/#membership-changes',
        label: 'Membership changes',
      },
    ],
  },
  {
    date: '2026-11-12',
    title: 'Name your commit before mutate returns',
    body: '`mutate` accepts an optional `clientCommitId` in both clients and every binding. An app whose worker or bridge loses the reply reads the commit by that ID through `pendingCommits` and `commitOutcome` instead of guessing which applied outcome was its own. An ID the replica still holds throws `client.commit_id_reused` and writes nothing.',
    links: [
      {
        href: '/reference-outbox-outcomes/#lost-mutate-replies',
        label: 'Lost mutate replies',
      },
    ],
  },
  {
    date: '2026-11-12',
    title: 'A quick undo no longer conflicts with your own edit',
    body: "An edit of a confirmed row authored before the previous edit of that row was acknowledged carried the same `baseVersion`, and the server reported it as `sync.version_conflict` against the client's own write. Both clients now send such an edit after the one it chains on and move its base to the version that edit wrote, so an immediate undo applies. A write by another client in between still conflicts.",
    links: [
      {
        href: '/guide-concurrency-correction/',
        label: 'Handling conflicts',
      },
    ],
  },
  {
    date: '2026-11-12',
    title: 'A second native client in one page is refused',
    body: "The Tauri plugin and the React Native module hold one native core. A second `createTauriSyncClient` or `createNativeSyncClient` in the same page replaced the first client's core, with its pending writes and security state. The bridges now refuse it with `client.native_client_exists` before the native `create` runs, until the first client's `close()` settles. A page reload starts without a client and takes the core over as before.",
    links: [
      {
        href: '/platform-tauri-specifics/',
        label: 'Tauri specifics',
      },
    ],
  },
  {
    date: '2026-11-12',
    title: 'Sync progress follows unit sections',
    body: "`SUB_START` and `SUB_END` left progress untouched, so after a section ended the snapshot still named the previous unit's last segment and its totals. Both cores now set `unitId` and clear the payload fields at a section's start. At its end they clear `unitId`, `table` and `segmentId` and keep the last payload's counters, which `complete` and `failed` report. Totals stay absent until the next payload reports them.",
    links: [
      { href: '/platform-web-realtime/#sync-progress', label: 'Sync progress' },
    ],
  },
  {
    date: '2026-11-12',
    title:
      'Interrupted evictions finish offline, and a retention release reports its result',
    body: "A window release that a crash interrupted between eviction chunks finished only at the next sync round, so an offline replica kept the released rows readable after a restart. Both cores now finish it before `start()` resolves, or before `activateSecurity()` resolves for a replica in security preflight, with the transport gate open or closed. `WindowRetention.release()` now returns a promise that settles after the core applies the release and its eviction, and rejects with the window edit's error.",
    links: [
      {
        href: '/concepts-windowing/#advanced-claims-retention-and-observers',
        label: 'Claims and retention',
      },
    ],
  },
  {
    date: '2026-11-12',
    title: 'A page without Web Locks refuses the worker handle',
    body: '`createSyncClientHandle` fell back to a lock that grants every request when the page had no `navigator.locks`, so two tabs could both run a core against the same replica. It now rejects with non-retryable `client.web_locks_unavailable` before it spawns the worker. A host that guarantees one owner per replica by other means passes `leaderLock`.',
    links: [
      {
        href: '/platform-web-specifics/#support-floor',
        label: 'Web support floor',
      },
    ],
  },
  {
    date: '2026-11-12',
    title: 'A requested drive reaches every tab',
    body: "`handle.onSynced` heard only automatic drives. A drive a tab requested through `handle.syncUntilIdle()` resolved in that tab alone, so after a failed endpoint recovered through one tab's drive, the leader and the other tabs stayed unconfirmed until the next automatic drive. The worker now reports the end of every drive to idle, automatic or requested, to every handle's `onSynced` and to the leader tab's configuration `onSynced`.",
    links: [
      {
        href: '/platform-web-realtime/#realtime-policy',
        label: 'Handle events',
      },
    ],
  },
  {
    date: '2026-11-12',
    title: 'Every tab sees the end of each automatic drive',
    body: "The worker posts the summary or error of each automatic `syncUntilIdle` drive, and the leader relays it to every follower, but only the leader tab's configuration `onSynced` received it. `handle.onSynced(listener)` now delivers it in the leader and every follower tab and returns an unsubscribe function. A follower drops the result of a previous leader by its epoch, and a listener stays registered across a promotion.",
    links: [
      {
        href: '/platform-web-realtime/#realtime-policy',
        label: 'Handle events',
      },
    ],
  },
  {
    date: '2026-11-12',
    title: 'A window change that fails part-way keeps what it applied',
    body: '`setWindow` applies the entering values in the order you list them, then the leaving values, one transaction per value, in both clients. A failure at one value returns the error and keeps the values applied before it; calling `setWindow` again with the same set applies the rest and registers each unit once. SPEC §4.8 now states this rule, and a test in each core pins it.',
    links: [
      {
        href: '/concepts-windowing/#changing-the-window-is-a-set-difference',
        label: 'Changing the window',
      },
    ],
  },
  {
    date: '2026-11-12',
    title: "A multi-variable unit's stored image follows all of its values",
    body: "The sqlite-lane scope pin of a unit with several scope variables followed only the first variable in key order. A unit `{ catalogue_availability: 'offered', catalogue_content_set_id: 's1' }` took a new pin whenever any set published offered codes, so its stored image no longer matched and the server served the table row by row until the image was rebuilt. The pin is now the newest commit whose changes to the table carry every value of the unit. A scope move out of the unit through either variable still moves it, because both halves of a move carry the row's whole scope map. The SQLite, D1 and Postgres storages find it by leapfrogging between the keys' index ranges: 9 µs on SQLite with 100,000 newer commits under the first value, where the first-variable range alone would scan 64 ms.",
    links: [
      {
        href: '/concepts-bootstrap/#the-segment',
        label: 'Scope pins and stored images',
      },
    ],
  },
  {
    date: '2026-11-12',
    title: 'Thousands of one-row units sync in linear time',
    body: "A window over a variable mapped to a table's primary key keeps an explicit set of rows, such as the catalogue codes a device's own data references, one unit per row. Both clients excluded the rows of other units from a bootstrap clear or an eviction with one SQL term per unit and read every unit for each segment, so a first sync grew with the square of the unit count and SQLite refused the statement past about 1,000 units. The exclusion now binds one JSON parameter per variable set and skips units holding another value of the cleared variable, and a pair with no local row reads no units. 2,000 one-row units bootstrap in 277 ms instead of 4,938 ms, and one changed id costs the TypeScript client 35 ms instead of 1,850 ms. The TypeScript server computes each unit id once per pull, and the Rust local authority takes `maxSubscriptionsPerRequest` from its host.",
    links: [
      {
        href: '/pitfalls/#do-keep-the-reference-rows-your-data-names-with-a-window-on-the-primary-key',
        label: 'Keep referenced rows with a window on the primary key',
      },
    ],
  },
  {
    date: '2026-11-12',
    title: 'A bounded query can join a table by its primary key',
    body: "`typegen` now proves the identity of a query that joins a table by an `ON` equality on that table's primary key, such as `left join codes p on p.id = c.parent_id`. The equality matches at most one row, so the joined table adds no identity column and the query neither projects nor orders its key. Before, any `LEFT JOIN` and any table read twice left the query without identity, and a bounded query failed with `SYQL6006_INVALID_SORT`. Inner joins on the key, extra `AND` conditions and parameters or literals as the key value pass as well; a `LEFT JOIN` on a non-key column or through `OR` still fails. A self-join that projects each instance's key under its own alias now gets that pair as its row key.",
    links: [
      {
        href: '/syql/#result-identity',
        label: 'Result identity',
      },
    ],
  },
  {
    date: '2026-11-12',
    title: 'SQLite images import in growing transactions',
    body: "Both cores import a SQLite image in transactions of 1,024 rows, then twice as many per transaction up to 65,536, instead of a commit every 1,024 rows. Each commit rewrote the pages of the table's secondary indexes, so 67,302 + 87,267 catalogue rows (351 MB of images) wrote 1.16 GB to an OPFS replica in 152 transactions. They now write 317 MB in 14 transactions and import in 1,645 ms instead of 4,287 ms on an Apple M5 Pro. The first transaction still holds 1,024 rows, a table with local writes awaiting replay keeps 1,024-row transactions, and journaling and `synchronous=FULL` are unchanged. Progress still updates every 1,024 rows, and an image payload's `import` progress now carries `importWriteMs` and `importCommitMs`. A WAL replica truncates its `-wal` file after the import.",
    links: [
      {
        href: '/concepts-bootstrap/#the-segment',
        label: 'SQLite image import',
      },
    ],
  },
  {
    date: '2026-11-12',
    title:
      'The realtime supervisor keeps one socket owner through flaps and close',
    body: 'The realtime supervisor now runs one attempt at a time. After an offline, background or protected phase, the next attempt waits until the interrupted attempt and its disconnect have settled, and a socket that attempt opens late is disconnected first. Before, the supervisor could start a successor while the old connect was outstanding and did not wait for an asynchronous `disconnectRealtime()`. A socket lost during the catch-up round now schedules a retry, a host signal during the first diagnostics read no longer leaves the supervisor idle, and offline/online flaps keep the retry count and delay instead of reconnecting at zero delay. `stop()` returns a promise that settles after the attempt, its disconnect and any driven round, and the installed `close()` waits for it. A non-retryable disconnect or first diagnostics read failure, or a throwing timer cancel, latches phase `unsupported` with `failureCode` `realtime.disconnect_failed`, `realtime.diagnostics_unavailable` or `realtime.cleanup_failed`, and `close()` rejects with a `RealtimeSupervisorError` of that code. HTTP rounds now run on each `online` report and each foreground return whenever no socket is connected, one round at a time.',
    links: [
      {
        href: '/platform-web-realtime/#install-the-supervisor',
        label: 'Install the supervisor',
      },
      {
        href: '/platform-web-realtime/#close-and-handle-teardown-failures',
        label: 'Close and handle teardown failures',
      },
    ],
  },
  {
    date: '2026-11-11',
    title: 'The realtime supervisor syncs over HTTP when the socket is refused',
    body: 'A fetch refused with `causeKind` `network` or `connect` schedules no retry, and the realtime supervisor ran the next round only on an `online` report or after a socket connected. Behind a proxy that refuses WebSockets the browser stays online, so after one refused `/sync` request no round followed until reload. The supervisor now also runs `syncUntilIdle()` once on each failed connect attempt of its retry schedule and on each return to the foreground while a retry is pending or realtime is unsupported. The Tauri and React Native hosts install the same supervisor. Only phase `connected` means a socket carries the rounds, and an `attempt` of 1 or more tells a host that the last socket attempt failed.',
    links: [
      {
        href: '/platform-web-realtime/#install-the-supervisor',
        label: 'Install the supervisor',
      },
    ],
  },
  {
    date: '2026-11-11',
    title: 'A development profiler at `@syncular/client/dev`',
    body: '`createSyncProfiler()` wraps the database, transport, realtime connector and client an app already constructs. Its report holds runs, identical runs and triggering tables per live query, statements with their time, bytes per round, active units against the server limit, bootstrap bytes per unit, and single-operation write bursts. A worker entry posts its statements and rounds to the page profiler on a `BroadcastChannel`; `startSyncWorker({ createTransport })` now receives the current-headers reader for it. Tauri and React Native clients get the query, unit and write numbers. `@syncular/testkit` takes a profiler per client, and `assertBudgets(report, budgets)` fails a test with `client.profile_budget_exceeded`. `createSyncProfiler` refuses a build without a development or test signal with `client.profiler_in_production`, and no production entry bundles it.',
    links: [
      {
        href: '/tooling-profiler/',
        label: 'Profiling your app',
      },
    ],
  },
  {
    date: '2026-11-11',
    title: 'A schema bump re-keys a table whose scope patterns changed',
    body: "A scope pattern change no longer needs a successor table or an app data step. A schema-version bump that changes a table's patterns recomputes every stored row's scopes from its own column values, rebuilds the row scope index, and raises the pruning horizon so no change logged under the old patterns reaches a unit of the new ones, on SQLite, Postgres, D1 and the Rust local authority. The re-key of 100,000 rows takes 685 ms on SQLite and 2.5 s on PGlite under the migration lock. A row without a value for a new pattern refuses the bump with `sync.storage.scope_value_missing`; a change at the same schema version is still refused with `sync.storage.scope_patterns_changed`.",
    links: [
      {
        href: '/concepts-schema-upgrades/#changing-a-tables-scope-patterns',
        label: 'Changing scope patterns',
      },
    ],
  },
  {
    date: '2026-11-11',
    title: 'A row without its key fails the round with a code',
    body: 'A row whose envelope names a key id the keyring does not hold now fails the round with `client.encryption_key_missing`, with the table and the key id in `details`, in the TypeScript and the Rust client. The code reaches the rejected `sync()` call, the failed progress snapshot and `lastRound.errorCode`. Before, the round failed with `client.decrypt_failed`, and a worker handle rejected with an uncoded `client.worker_failed`, because the worker forwarded only `ClientSyncError` codes. The worker and the tab relay now forward the code, `retryable` and details of every error that carries a stable code. A wrong key or a corrupt envelope still fails with `client.decrypt_failed`. A table encrypted with a key not every reader holds needs its own scope variable, since a unit covers every table of its variables.',
    links: [
      {
        href: '/concepts-encryption/#encryption-keys',
        label: 'Encryption keys',
      },
      {
        href: '/upgrade-wire-4/#what-breaks',
        label: 'Upgrade to wire version 4',
      },
    ],
  },
  {
    date: '2026-11-11',
    title: 'The server refuses a changed scope pattern',
    body: "Stored rows keep the scope variables they were written under, and no schema change re-keys them, so a changed pattern left existing rows invisible to units of the new variable without an error. Server storage now records every table's scope patterns and refuses to open with `sync.storage.scope_patterns_changed` when a table declares other ones, at the same schema version and across a bump, on SQLite, D1 and Postgres.",
    links: [
      {
        href: '/concepts-schema-upgrades/#what-the-reset-touches',
        label: 'Schema upgrades',
      },
    ],
  },
  {
    date: '2026-11-11',
    title: 'A tab that promotes while its worker starts no longer times out',
    body: 'A tab that won the lock while it was a follower kept the follower deadlines while its own worker opened the database. When the start took longer than `followerCallTimeoutMs` (10 s by default), as after a full navigation to another page of the same replica, the tab reported `blocked` with `leader-unreachable`, rejected calls with `client.follower_timeout`, and with `securityPreflight: true` `createSyncClientHandle` rejected. The tab now stays `waiting` with reason `handover` until its core starts, and calls made meanwhile run on that core.',
    links: [
      {
        href: '/platform-web-specifics/#multi-tab',
        label: 'Multi-tab',
      },
    ],
  },
  {
    date: '2026-11-11',
    title: 'A server-only query leaves the client plan check',
    body: "`syncular generate` plans every query against the client schema database, which does not predict how the server plans a registered query with its own indexes or on Postgres. `allow plan '<reason>'` (`-- allow plan: <reason>` in `.sql`) acknowledges every plan finding of one query and must be its only acknowledgement; a query that a client replica also runs keeps per-finding acknowledgements.",
    links: [
      {
        href: '/tooling-queries/',
        label: 'Named queries',
      },
    ],
  },
  {
    date: '2026-11-11',
    title:
      'Tauri and React Native read units, and `unitId` ships with the client',
    body: "`NativeBridgeClient`, the base of `TauriSyncClient` and the React Native `NativeSyncClient`, gains `units()`, `unit(id)` and `unitCatchup(id)` with the same types as `SyncClient`. `@syncular/client`, `@syncular/client/native-bridge`, `@syncular/tauri` and the React Native binding re-export `unitId` and `UnitScopes`, so an app computes a scope map's unit id without depending on `@syncular/core`.",
    links: [
      {
        href: '/concepts-subscriptions/#what-a-unit-holds',
        label: 'What a unit holds',
      },
      { href: '/native-client-api/#units', label: 'Native client API' },
    ],
  },
  {
    date: '2026-11-11',
    title: 'A preflight worker handle starts with an onDiagnostics callback',
    body: 'Since 0.60.0, `createSyncClientHandle({ securityPreflight: true, onDiagnostics })` pulled a diagnostics snapshot during start, which preflight refuses, so the handle failed to start with `client.security_preflight_required`. The start now accepts that refusal, and the callback receives its first snapshot when `activateSecurity()` completes.',
    links: [
      {
        href: '/platform-web-reads-writes/',
        label: 'Web reads and writes',
      },
    ],
  },
  {
    date: '2026-11-11',
    title: 'The JS client holds one copy of each downloaded body',
    body: "Since 0.59.0 the JS client assembled every segment, blob and response body through a `Blob` and its `arrayBuffer()`, which kept one more full copy resident until garbage collection. It copies the chunks into one allocation of the body's size again; a 100k-row bootstrap held 151 to 153 MB during the segment download on 0.59.0, against 138 to 140 MB on 0.58.0.",
    links: [
      {
        href: '/concepts-bootstrap/',
        label: 'Bootstrap',
      },
    ],
  },
  {
    date: '2026-11-11',
    title:
      'Server indexes reach a Postgres table that has only its primary key',
    body: 'At an unchanged schema version, `PostgresServerStorage` created a newly declared `serverIndexes` entry only on a table that already had another index; on a table with only its primary key the index was never created on an existing database. The reconcile now treats a table without indexes as having none. SQLite and D1 were not affected.',
    links: [
      {
        href: '/server-storage-reference/#query-the-projection',
        label: 'Query the projection',
      },
    ],
  },
  {
    date: '2026-11-11',
    title: 'Raw queries keep prepared writes, and presigned uploads hash once',
    body: 'On Bun and Node, `client.query()` ran every SQL text between `PRAGMA query_only` ON and OFF, which made SQLite expire every prepared statement of the connection, so the next mutation prepared its statements again. The client now runs a text that completed once under `query_only` without the pragma. Query-then-mutate on a file database takes 0.11 ms, down from 0.182 ms on 0.59.0. A presigned blob upload derived `x-amz-checksum-sha256` by hashing the body a second time; both clients now derive it from the `blobId`, the SHA-256 of the body. A custom transport receives the blob id as the first argument of `uploadToUrl` in TypeScript and `blob_put_url` in Rust.',
    links: [
      { href: '/platform-web-reads-writes/', label: 'Browser: reads & writes' },
      { href: '/concepts-blobs/', label: 'Blobs' },
    ],
  },
  {
    date: '2026-11-11',
    title: 'Wire version 4: units and one replica cursor',
    body: 'A subscription is now a unit: a scope map with one value per scope variable, covering every table that declares those variables. `subscribe(scopes)` returns the unit id, which the client derives from the scope map; `subscribeMany`, `unsubscribe(id)`, `units()`, `unit(id)` and `unitCatchup(id)` complete the surface in TypeScript, Rust, Swift, Kotlin, Flutter, React Native and Tauri. A replica holds one cursor, and a steady-state pull sends a 32-byte digest of the registration list in place of the list. A window base is `{ variable, fixedScopes? }`, manifest templates drop `table` and take one value per variable, diagnostics move to version 2 (`units`, `activeUnits`, `replicaCursor`), and `maxSubscriptionsPerRequest` counts units; `maxScopeValuesPerSubscription` and `params` are gone. The server reads version 4 only, so a version 3 client receives `sync.invalid_request` until it updates. Before upgrading, give tables a device must hold apart their own scope variable, rewrite manifest templates and `subscribe` calls, and plan to deploy the server and every client together; an upgraded replica keeps its rows and outbox and bootstraps each unit once.',
    links: [
      { href: '/upgrade-wire-4/', label: 'Upgrade to wire version 4' },
      { href: '/concepts-subscriptions/', label: 'Subscriptions & the outbox' },
    ],
  },
  {
    date: '2026-11-11',
    title: 'Row versions increase across deletes and recreates',
    body: "Every applied write to a row advances its `server_version` by 1, including a delete and a scope move, and an insert starts one above the partition's delete floor: the highest version a delete recorded for a row it left absent. A row id's versions therefore increase strictly across its incarnations, and both clients apply a delivered change only when its version exceeds the local row's, so a replayed delta or segment changes nothing. Before upgrading, remove code that treats `server_version = 1` as a new row, compares versions of different rows, or expects a recreated row to restart at 1.",
    links: [
      {
        href: '/concepts-commits/#the-commit-log',
        label: 'Commits & row versions',
      },
      {
        href: '/pitfalls/#dont-assume-a-new-row-starts-at-version-1',
        label: "Do's and Don'ts",
      },
    ],
  },
  {
    date: '2026-11-11',
    title: 'Idempotency results end at the outbox watermark',
    body: "Each push carries the replica's outbox id and a sequence per commit. The server raises a per-outbox watermark to the first sequence of each request and deletes the stored results below it, so `sync_push_results` no longer grows for the life of a partition. A commit below the watermark with no stored result receives `sync.commit_expired`, which the client records as a rejection; `admin.findWrite` reports the watermark of a write whose result is gone. Before upgrading, make an app that restores a replica from a backup or copies it to a second device delete the copy's database and open a fresh one.",
    links: [
      {
        href: '/concepts-commits/#how-long-a-result-lives',
        label: 'How long a result lives',
      },
      {
        href: '/upgrade-wire-4/#restored-and-copied-replicas',
        label: 'Restored and copied replicas',
      },
    ],
  },
  {
    date: '2026-11-10',
    title: 'Generation fails on query plan findings',
    body: "`syncular generate` runs `EXPLAIN QUERY PLAN` on every statement it emits and fails on four findings: a scan an index on one column would remove (`typegen.query_scan`), an automatic index (`typegen.query_automatic_index`), a read with no `WHERE` and no `LIMIT` (`typegen.query_unbounded`), and a query over more than four tables (`typegen.query_many_tables`). Before upgrading, run `generate` once per manifest and, for each finding, declare the index in a new migration, bound the query, or acknowledge the finding with a reason: `-- allow scan todos: <reason>` in a `.sql` statement's leading comments, `allow scan todos '<reason>'` above a `.syql` query. An acknowledgement that matches no finding fails with `typegen.query_acknowledgement_unused`.",
    links: [
      {
        href: '/tooling-queries/#query-plan-check',
        label: 'Query plan check',
      },
    ],
  },
  {
    date: '2026-11-10',
    title: 'Diagnostics report the active subscription count',
    body: "`diagnosticsSnapshot().activeSubscriptions` reports how many subscriptions the next pull sends, in the TypeScript and Rust clients and through every binding. The server refuses a request with more than `limits.maxSubscriptionsPerRequest` subscriptions (default 500) with `sync.limit_exceeded`, and the client does not retry it. Keep tables with rows times open scope units under that budget, and assert the count in the app's own tests.",
    links: [
      {
        href: '/pitfalls/#do-keep-the-unit-count-under-the-server-limit',
        label: 'Subscription budget',
      },
    ],
  },
  {
    date: '2026-11-10',
    title: 'The Kotlin binding needs JDK 22 or newer',
    body: 'The Kotlin binding uses the stable `java.lang.foreign` API. It targets JDK 22, and CI builds and tests it on JDK 25. Remove `--enable-preview` from the JVM arguments and `-Xjvm-enable-preview` from the Kotlin compiler arguments. JDK 21 is no longer supported: its preview API names were renamed in JDK 22.',
    links: [
      {
        href: '/platform-kotlin-install/',
        label: 'Kotlin install',
      },
    ],
  },
  {
    date: '2026-11-10',
    title: 'The Node client adapter needs Node 22.16 or newer',
    body: "On Node, `client.query()` runs the statement under `PRAGMA query_only`, so SQLite refuses a write when the statement runs, and the adapter reads result columns through `StatementSync.columns()`, which Node added in 22.16. On an older Node the adapter fails at construction with `client.storage_unavailable`. The server's `node:sqlite` storage still runs on Node 22.13.",
    links: [
      {
        href: '/guide-server-clients/',
        label: 'Server-side clients',
      },
    ],
  },
  {
    date: '2026-11-10',
    title: 'Computed query columns take their type from CAST or count()',
    body: 'A result column that is an expression is typed by a whole-expression `CAST(... AS <type>)` to `INTEGER`, `REAL`, `TEXT`, `BLOB`, or `BOOLEAN`, or is a whole-expression `count(...)`, which is an integer. Any other expression fails generation with `typegen.computed_column_type`. Before, typegen guessed: `length(x)` came out as a string and `count(*)` as a float, and on a wrong guess the TypeScript row passed the value through, Rust returned a decode error, Dart threw, and Kotlin and Swift returned nil. Wrap each computed column in a `CAST` before upgrading; `count(*)` columns change from a float to an integer type in Rust, Kotlin, Swift, and Dart.',
    links: [
      {
        href: '/tooling-queries/',
        label: 'Named queries',
      },
    ],
  },
  {
    date: '2026-11-10',
    title:
      'Tauri: sync events and commands belong to the webview that created the client',
    body: "The bridge passes a Tauri IPC `Channel` in the `create` params and the plugin sends `change`, `presence`, and lifecycle events to that webview only. Before, every webview of the app received them. A command from a webview that did not create the client is refused with `sync.client_owned_by_another_webview`; before, it ran against the other webview's client. `TauriApi.listen` is replaced by `channel`, which affects code that injects its own Tauri API double.",
    links: [
      {
        href: '/platform-tauri-specifics/',
        label: 'Tauri specifics',
      },
    ],
  },
  {
    date: '2026-11-10',
    title:
      'A refused presence publish reaches the app; a disabled query reports disabled',
    body: "Presence listeners receive the server's refusal of a publish: `onPresence(scopeKey, error)` gets `presence.too_large` or `presence.forbidden` in the TypeScript client, the worker host, and the native bridge, and the native `presence` event carries the same code in `error`. `useRawSql` and `useQuery` with `enabled: false` report phase `disabled`; before, they reported `ready` with no rows, the same as a query that ran and found nothing.",
    links: [
      {
        href: '/concepts-realtime/#presence',
        label: 'Presence',
      },
      {
        href: '/platform-react-reads-writes/',
        label: 'React reads and writes',
      },
    ],
  },
  {
    date: '2026-11-10',
    title:
      'Presence survives Durable Object hibernation; the presence cap is per connection',
    body: "On Cloudflare Workers the host keeps each socket's presence documents in that socket's attachment and restores them after a hibernation. Peers receive `leave` when a socket closes after a wake, and a newly registered socket receives the snapshot of the peers already present. `maxPresenceBytes` now caps the presence one connection holds across all its scope keys (scope key plus document, UTF-8 bytes, default 8,192; previously 16 KiB per document). The Workers host refuses a `maxPresenceBytes` above 9,785 with `realtime.presence_exceeds_attachment`, because the attachment holds 16,384 bytes.",
    links: [
      {
        href: '/concepts-realtime/#presence',
        label: 'Presence',
      },
      {
        href: '/server-workers/',
        label: 'Workers host',
      },
    ],
  },
  {
    date: '2026-11-10',
    title: 'A scope column must be a string or an integer',
    body: 'Generation refuses a scope column of type `float`, `boolean`, `json`, `bytes`, `blob_ref`, or `crdt` with `typegen.scope_column_type`, and the server schema compile refuses the same types with `schema.scope_column_type`. The Rust authority and both clients refuse them when they load a schema. A `float` scope value rendered differently per implementation (`1e21` is `1e+21` on the TS server and `1000000000000000000000` in the Rust authority), so one row could sit in two different scopes. A `bytes` or `crdt` scope column made every write fail with `sync.forbidden`, and a `boolean` scope column never matched in the client purge and eviction predicates, so revoked rows stayed readable. Change a `float` scope column to `integer` or `string` before upgrading. A row with a NULL scope value is still unwritable.',
    links: [
      {
        href: '/guide-schema/',
        label: 'Schema guide',
      },
    ],
  },
  {
    date: '2026-11-10',
    title:
      'Native schemas carry indexes and references; the migration lock records schema versions',
    body: 'The Swift, Kotlin, and Dart schema constants parse the same schema JSON the TS module embeds, so native clients now create local indexes, enforce local `UNIQUE`, and pass declared references to the local authority. The Dart constant is now `final` (decoded with `dart:convert`) instead of `const`. Migration lock format 3 records the schema version of every locked migration: generation refuses a migration that joins a locked version (`typegen.schema_version_locked`) or a locked migration moved to another version (`typegen.migration_version_changed`). A format 1 or 2 lock fails with `typegen.migration_lock_outdated` until `syncular migrations upgrade-lock` converts it once. Generation also refuses an encrypted column in any index, a declared reference whose single-column index a migration dropped, table or column names that differ only in letter case, two names that map to one generated type or field name, and reserved words on every emitted target in both naming modes. `DEFAULT -1` is accepted, and `DEFAULT NOT NULL` is a parse error.',
    links: [
      {
        href: '/guide-schema/#schema-bumps',
        label: 'Schema bumps',
      },
      {
        href: '/tooling-cli/',
        label: 'CLI',
      },
    ],
  },
  {
    date: '2026-11-10',
    title:
      'Typegen emits the SQL it checked, and scope proofs are whole WHERE conjuncts',
    body: 'Typegen derives the emitted positional SQL from the SYQL lexer and prepares that exact statement at generation, so whitespace inside a string literal survives and a quote inside a quoted identifier no longer turns a following line comment into a dropped `WHERE` clause. `.sql` and `.syql` queries share one scope-proof rule: a scope column compared to a bind proves its scope only as a whole top-level `WHERE` conjunct. `not (project_id = :projectId)`, `(project_id = :projectId) = 0`, `collate`, `iif`, `case`, a literal in an `in` list, and a predicate in a subquery now yield a table-wide dependency and no coverage, and `sync query` rejects them. A plain column beside an aggregate without `GROUP BY`, and a compound-SELECT column that a branch can leave `NULL`, generate as nullable. A query name, result column, or input that a target cannot emit fails with `typegen.invalid_query_identifier`. The Swift runner for a nullable optional `when` control compiles again.',
    links: [
      {
        href: '/tooling-queries/',
        label: 'Named queries',
      },
      {
        href: '/syql/#query-and-sync-query',
        label: 'query and sync query',
      },
    ],
  },
  {
    date: '2026-11-10',
    title:
      'Direct client realtime URL placeholder, handle blobRefString, native syncUntilIdle timeoutMs',
    body: '`webSocketRealtimeConnector` replaces `{clientId}` in its URL with the percent-encoded client id on the direct client too; before, only the worker path substituted it and the direct client opened the literal URL. `RealtimeConnector` receives the client id as an optional second argument, and the worker path no longer substitutes separately. `SyncClientHandle` gains `blobRefString(ref)`, which serializes a `BlobRef` locally with no worker call. `syncUntilIdle` accepts `timeoutMs` on the Swift, Kotlin and Flutter clients and on the shared Tauri and React Native bridge (`syncUntilIdle(maxRounds, timeoutMs)`), passed through to the command. The Swift `readRows`, `query`, `pendingCommitIds`, `conflicts` and `presence` throw `client.invalid_host_response` when the host reply lacks the expected field; before, they returned an empty list. The React Native iOS and Android modules join the event pump before they free the native handle on `create`, so a re-create no longer frees a handle that the pump thread is polling.',
    links: [
      {
        href: '/concepts-realtime/',
        label: 'Realtime',
      },
      {
        href: '/concepts-blobs/',
        label: 'Blobs',
      },
      {
        href: '/native-client-api/',
        label: 'Native client API',
      },
    ],
  },
  {
    date: '2026-11-10',
    title:
      'Tauri and React Native share one native bridge; Tauri snapshotRead passes the plugin ACL',
    body: '`@syncular/tauri` and the React Native binding now run one command bridge, `@syncular/client/native-bridge`, so both hosts decode, gate and fail the same way. In a real Tauri app `snapshotRead` failed with "not allowed by ACL", because the plugin registered `syncular_snapshot_read` without a permission; the bridge now sends it as the `snapshotRead` method of `syncular_command`, and the plugin no longer registers the dedicated command. `conflicts()` decodes `serverRow` like `commitOutcome()`: binary and `crdt` cells arrive as `Uint8Array`, and `_sync_*` columns are dropped. A failed `create` releases the event listener and rejects with a typed error: a rejected host call carries `client.failed` with the host text in `details.cause`. The Tauri plugin answers `create` with its startup failure, for example `sync.invalid_request` for an invalid transport field, instead of emitting an event no listener receives. `SyncularConfig` gains `realtime_heartbeat_ms`, forwarded as `realtimeHeartbeatMs`. React Native now refuses a malformed `$bytes` envelope with `sync.invalid_request` instead of padding it, and a closed React Native client rejects queries and listener registration with `client.closed`, as Tauri did.',
    links: [
      {
        href: '/platform-tauri-specifics/#the-command-and-event-surface',
        label: 'Tauri command surface',
      },
      {
        href: '/platform-tauri-install/',
        label: 'Tauri install',
      },
      {
        href: '/platform-react-native-reads-writes/#direct-client-calls',
        label: 'React Native direct client calls',
      },
    ],
  },
  {
    date: '2026-11-10',
    title:
      'Authenticated realtime upgrades in the templates, useRawSql requires dependencies, testkit offline is a dead network',
    body: "The `create-syncular` web and Tauri templates and both demo servers run the same `authenticate(request)` on the `/realtime` upgrade as on `POST /sync`, answer 401 when it returns `null`, and connect the socket as the authenticated actor and partition. They send `hub.heartbeat()` every 30 000 ms. The Tauri template's window ships a CSP of `default-src 'self'` with `connect-src` limited to the IPC scheme and the template's sync origin. `useRawSql` no longer guesses its tables from the SQL text: a call without `dependencies` or `tables` throws `client.raw_sql_dependencies_required` when it mounts, and `inferTables` is removed from `@syncular/react`. Toggling `claimCoverage` now changes the observed query. The testkit's `goOffline()` rejects with `sync.transport_failed` and `causeKind: 'network'`, so the client reports connectivity `offline` and schedules no retry, as with a dead network in production. The testkit loopback honors `refuseNextRealtimeConnect`; `deferNextPulls`, `dropNextUrlFetches` and `corruptNextUrlFetch` leave the testkit's `TransportFaults`, because its loopback never honored them.",
    links: [
      {
        href: '/platform-react-reads-writes/#raw-sql',
        label: 'Raw SQL',
      },
      {
        href: '/tooling-testing/',
        label: 'Testing',
      },
      {
        href: '/guide-auth/#browser-authenticate-the-realtime-socket',
        label: 'Authenticate the realtime socket',
      },
    ],
  },
  {
    date: '2026-11-10',
    title:
      'Tombstones record the deleted version and scopes: recreates conflict with stale versions, deletes stay hidden',
    body: "A delete's tombstone now records the deleted row's last `server_version` and its scopes, in SQLite, PostgreSQL, D1 and the Rust local authority. A row recreated with `baseVersion = 0` inside the tombstone horizon starts one above the deleted version, so a patch carrying a `baseVersion` from the deleted row conflicts with `sync.version_conflict`; before, the row restarted at 1 and that patch was refused with `sync.invalid_request` or applied over a row its client never saw. A patch that omits its scope columns is authorized against the tombstone's scopes before the server answers `sync.row_deleted`; an actor outside them gets `sync.row_missing`, the answer for a row id that never existed. Storages add the two nullable columns to an existing `sync_tombstones` table on open or in `migrate()`; a tombstone written before them keeps the earlier rules. Custom `StorageTransaction` implementations replace `getTombstoneSeq` with `getTombstone`, which returns `{ commitSeq, serverVersion?, scopes? }`, and record a delete change's `deletedVersion` and `scopes` on its tombstone.",
    links: [
      {
        href: '/concepts-conflicts/#delete-precedence',
        label: 'Delete precedence',
      },
      {
        href: '/server-storage-reference/',
        label: 'Server storage reference',
      },
    ],
  },
  {
    date: '2026-11-10',
    title:
      'Heartbeat silence detection in both clients, byteLength caps on Rust downloads',
    body: "Both clients take the server's heartbeat interval from `realtimeHeartbeatMs` (default 30 000 ms) and arm silence detection on a connection's first `heartbeat` event. Once armed, twice the interval without an inbound frame loses the socket with `transport.timeout` and `causeKind` `heartbeat`. A server that sends no heartbeats never arms it, so a host that has not added the `hub.heartbeat()` interval keeps its idle sockets open. The Rust client caps every segment and blob download by its declared `byteLength`: the native transport stops reading past it, and the client fails with `segment exceeds its byteLength` or `blob exceeds its byteLength` before the content-address check. The TypeScript client downloads at most four segments of one response at a time and drops each body once applied.",
    links: [
      {
        href: '/concepts-realtime/#heartbeats',
        label: 'Heartbeats',
      },
      {
        href: '/platform-rust-specifics/#native-transport-policy',
        label: 'Native transport policy',
      },
    ],
  },
  {
    date: '2026-11-10',
    title:
      'Rust and TypeScript clients: refused blob uploads, authoring refusals, revocation drops',
    body: "The Rust client settles a staged blob the server refuses with a non-retryable code, such as `blob.too_large`, as the TypeScript client does: it deletes the upload, rejects every pending commit that references the blob with the server's code, and continues the round, so unrelated commits push and the pull runs. Both clients refuse at `mutate` and `patch`, with `sync.invalid_request`, the values the server rejects at push admission: a string or delete `rowId` containing U+0000, a `json` value outside the JSON validity rule, and a non-canonical `blob_ref`. A revoked subscription no longer drops a pending commit whose row another active subscription still covers. The Rust client raises sync-needed after a round that failed as unreachable and while a subscription holds a bootstrap resume token.",
    links: [
      {
        href: '/concepts-blobs/',
        label: 'Blobs',
      },
      {
        href: '/platform-web-reads-writes/#authoring-value-validation',
        label: 'Authoring value validation',
      },
    ],
  },
  {
    date: '2026-11-10',
    title:
      'Blobs and segments: bound presigned uploads, a sweep that re-checks references, streamed blob downloads',
    body: "A presigned blob upload grant from `s3PresignedBlobUploads` signs `content-length` and `x-amz-checksum-sha256`, and the TypeScript and Rust clients send the checksum header, so S3, R2 and MinIO refuse a PUT of another size or other bytes; before, anyone holding a grant could store other bytes under a file's `blobId`. `presignBlobPut` takes the byte length as its third argument. `sweepOrphanBlobs` reads the reference index again before each delete, ages an object a presigned PUT wrote by its last-modified time instead of deleting it on the first pass, and skips an object with neither metadata nor last-modified time. An idempotent re-upload restarts the grace period. `BlobStore.sweepOrphans` takes an `isReferenced(blobId)` callback in place of a keep-set. The blob download route checks existence and authorization before it reads any byte and streams the body through the new optional `BlobStore.open`; `handleBlobDownload` returns `{ body, byteLength }` or `{ url, urlExpiresAtMs }`. `handleBlobUpload(ctx, blobId, request)` takes the `Request` and answers 413 `blob.too_large` from `Content-Length` before it reads the body and from the counted bytes while it reads. Blob downloads are streamed as stored with identity encoding. A segment republish sends a HEAD instead of uploading and downloading the stored bytes. S3 object keys percent-encode each segment, so a partition id holding `#`, `?` or `:` keeps its own key, and a key with a `.` or `..` segment is refused. A malformed native segment token answers `sync.forbidden`. The presigned blob download answer keeps `Cache-Control: private` and `Vary`. A segment body longer than the descriptor's `byteLength` fails the round with `sync.invalid_request` before the content-address check; the TypeScript client stops reading at that cap, and applies the same cap to a blob fetched by its `blob_ref`.",
    links: [
      {
        href: '/concepts-blobs/',
        label: 'Blobs',
      },
      {
        href: '/server-operations/#blob-gc',
        label: 'Operations: blob GC',
      },
    ],
  },
  {
    date: '2026-11-10',
    title:
      'Swift, Kotlin, Flutter, and React Native apps apply realtime traffic while idle',
    body: "Each wrapper now answers the core's `realtime-wake` event with the `drainRealtime` command through its own command path, so an idle app applies realtime deltas, presence fanouts, and a lost socket without waiting for the next command. The wake event is not delivered to `onEvent`, `listener`, `events`, or the React Native bridge. `SyncularConfig` (and `createNativeSyncClient`) takes `realtimeHeartbeatMs`, the heartbeat interval of the realtime server in milliseconds (default 30 000); the native transport treats twice that interval of silence as a lost socket.",
    links: [
      {
        href: '/native-client-api/#events',
        label: 'Native client API: events',
      },
    ],
  },
  {
    date: '2026-11-10',
    title: 'Realtime: heartbeats, delta flow control, presence identity',
    body: "`RealtimeHub.heartbeat()` sends the §8.5 `heartbeat` to every socket; call it on your interval, for example `setInterval(() => hub.heartbeat(), 30_000)`. The Workers Durable Object sends it from its alarm while sockets are connected (`heartbeatIntervalMs`, default 30 000); forward `alarm()` from your Durable Object class. The native Rust transport treats a connected socket that delivers no frame for twice `realtimeHeartbeatMs` (default 30 000) as lost, with `transport.timeout` and `causeKind` `heartbeat`, so a host that sends no heartbeats sees idle native sockets reconnect every minute. The hub stops sending deltas to a socket that leaves more than `maxUnackedDeltas` (default 256) or `maxUnackedDeltaBytes` (default 4 MiB) unacknowledged and sends `catchup-required`; the ack after its catch-up round resumes delivery. A presence publish replaces the document another socket of the same `(actorId, clientId)` held, so a reconnected client's stale socket sends no `leave` when it closes. The Durable Object rebuilds hibernated sessions once, and every event, pull-only rounds, upgrades and closes included, waits for that rebuild; it reads the partition once and each client record once. Admin action routes refuse cross-site requests (`Sec-Fetch-Site`, `Origin`) with `sync.forbidden`, and the Workers `realtime` option takes `allowedOrigins` for browser upgrades. A cookie session needs `SameSite=Lax` and an origin check on the upgrade.",
    links: [
      {
        href: '/guide-server/#advanced-wire-the-realtime-hub',
        label: 'Server setup: wire the realtime hub',
      },
      {
        href: '/server-workers/',
        label: 'Cloudflare Workers',
      },
      {
        href: '/guide-auth/#cookie-sessions',
        label: 'Authentication: cookie sessions',
      },
    ],
  },
  {
    date: '2026-11-10',
    title:
      'SQLite and D1 storage: scope scans seek the index, D1 pushes batch their reads',
    body: "A SQLite or D1 scope scan with two or more values now seeks the `sync_row_scopes` primary key once per value; with `sync_row_scopes_by_row` present the planner walked that index in row order and filtered. The storage drops `sync_row_scopes_by_row` when its DDL runs: on every `SqliteServerStorage` construction, and on D1 in `migrate()` and the core phase of a schema migration. `scanRows` and `readCommitWindow` bind the scope values as one JSON array, so a subscription with 150 values no longer exceeds D1's 100-parameter cap. A D1 push reads the rows and tombstones of all its operations in one `db.batch`: 8 operations issue 6 `db.batch` calls, where they issued 21. Pruning deletes `sync_change_scopes` entries by the keys of the changes it removes, on SQLite, D1 and Postgres, instead of scanning the partition's scope index. `listCommitMetadata`, `scopeActivity` and `listRowsReferencingBlob` issue one grouped statement per page on all three backends. `scanRowPageSql` and `commitWindowPageSql` take a JSON array in place of the value list for the `sqlite` dialect, `selectRowsSql` takes a dialect, and `selectRowScopesSql` is removed.",
    links: [
      {
        href: '/server-storage-reference/#cloudflare-d1',
        label: 'Server storage reference: D1',
      },
    ],
  },
  {
    date: '2026-11-10',
    title:
      'Clients: SQLite decides read-only, and encrypted columns need a config',
    body: "`query`, `querySnapshot` and `snapshotRead` now run only a statement SQLite reports read-only and refuse `PRAGMA`, in the TypeScript and the Rust client. Before, `WITH x$select AS (SELECT 1) DELETE FROM tasks` passed the lexical check and deleted rows, and `PRAGMA query_only = ON` passed and changed the connection. Read a pragma through its table-valued function, such as `SELECT * FROM pragma_table_info('tasks')`. A web client whose schema has encrypted columns and that has no `encryption` config now rejects the commit with `client.encrypt_failed` and fails the apply with `client.decrypt_failed`; before, it pushed plaintext and stored the ciphertext it received. Both clients reject a `sqlite` image segment for a table with encrypted columns with `sync.invalid_request`. A realtime supervisor on a client the app took offline with `setTransportEnabled(false)` or the worker's `setOffline(true)` reports phase `offline` and stops reconnecting until the gate opens; before, it reported `retrying` and retried with backoff.",
    links: [
      {
        href: '/platform-react-reads-writes/#raw-sql',
        label: 'React: reads & writes, raw SQL',
      },
      {
        href: '/platform-web-realtime/#transport-gate',
        label: 'Transport gate',
      },
    ],
  },
  {
    date: '2026-11-10',
    title: 'Local authority: an interrupted abandon blocks attach',
    body: 'Once `abandonAttach` has sent its first rollback delete, `attach` rejects with `sync.attach_rejected` and `details.reason` `undo_pending` until a retried `abandonAttach` completes. Before, a rollback whose response was lost left the authority attaching, and the next `attach` received `cached` for the deleted rows, retired the authority and dropped its tables, so the rows were gone on both sides. Each abandon attempt now sends its deletes under new commit IDs, so a rollback the remote server refused once, for example over a `RESTRICT` child another client added, applies on a retry after the child is gone. In the Rust authority an unreadable idempotency record answers that commit with the retryable `sync.idempotency_cache_miss` result and lets the rest of the round run; before, it failed the whole round with `sync.internal_error`.',
    links: [
      {
        href: '/guide-local-authority/#when-attach-stops',
        label: 'Start without a server: when attach stops',
      },
    ],
  },
  {
    date: '2026-11-10',
    title: 'C ABI: realtime traffic wakes an idle host',
    body: 'When the socket reader buffers a delta, a presence fanout, or a socket loss, `syncular_client_poll_event` now returns one `{"type": "realtime-wake"}` event; answer it with the new `drainRealtime` command. Before, an idle host applied deltas and noticed a dropped socket only on its next command. The reader holds at most 16 MiB of undrained traffic, then closes the socket with `transport.failed` and `causeKind` `inbound_overflow`, and the drain reconnects and pulls. The event queue no longer shares the client\'s mutable state, so a pump thread may block in `poll_event` while another thread issues commands. In the Rust core, native CRDT text offsets count UTF-16 code units as Yjs does (an insert at 2 after `éa` appends), and the `crdt-yjs` feature also gives a local authority its merger. A `SELECT *` from `query` no longer returns the physical `_syncular_version` column; alias `_sync_version` to read the version. Commands refuse a present field of the wrong type, such as `baseVersion: "7"` or a non-string window unit, with `sync.invalid_request` instead of ignoring it. A round deadline that expires during a socket send fails with `transport.timeout` (`causeKind` `round_deadline`), and remote operations take `retryable` from the server\'s error.',
    links: [
      {
        href: '/platform-ffi/#events',
        label: 'Embedding via C FFI: events',
      },
    ],
  },
  {
    date: '2026-11-10',
    title:
      'Web client: sync resumes after an outage, a silent fetch, or a refused blob',
    body: "The realtime supervisor no longer treats a failed round as offline evidence; only its `connectivity` signal suspends it, and each `online` report runs `syncUntilIdle()`, also when realtime is unsupported or disabled. Before, a round that failed while the server was unreachable held the supervisor `offline` after the network returned, and a pending edit waited for the next local write. Such a round now leaves `syncNeeded` raised. The `syncUntilIdle` deadline aborts the round in flight through an `AbortSignal` that the `http*` transports pass to `fetch`; custom transports receive it as the second argument of `SyncTransport`, `signal` on a segment request, and the last argument of the `BlobTransport` upload calls. The direct-client scheduler and the worker auto-sync loop retry a drive that rejected with `sync.idle_timeout`, with the 250 ms to 30 s backoff, and a subscription that still holds a bootstrap resume token keeps `syncNeeded` raised. A blob upload the server refuses with a non-retryable code such as `blob.too_large` now rejects the commits that reference that blob with the server's code and lets the round push everything else; before, it failed every round.",
    links: [
      {
        href: '/platform-web-realtime/#offline-replay',
        label: 'Offline replay',
      },
      {
        href: '/concepts-bootstrap/#running-rounds-until-idle',
        label: 'Running rounds until idle',
      },
      {
        href: '/concepts-blobs/#the-local-blob-cache',
        label: 'The local blob cache',
      },
    ],
  },
  {
    date: '2026-11-10',
    title: 'Rust client: storage failures surface as errors',
    body: "In the Rust client, `subscribe`, `subscribeMany` and `unsubscribe` now raise `syncNeeded` and queue an interactive sync intent as the web client does; `unsubscribe` returns a `Result`. A failed write of the security-preflight marker now fails `beginSecurityPreflight`, and a failed read of the log epoch fails the round; before, the first was ignored and the second adopted the server's epoch without a wipe. `beginSecurityPreflight`, `resetClientId`, `previousVersionAudit`, `previousVersionDiscard`, `pendingPayloads` and `local_revision` now return storage errors instead of an empty answer, and a corrupt page no longer aborts the host from `finish_sync_round`. A failed read of the key-id selector fails the round; only an absent stored key yields `client.encrypt_failed`. A `COMMIT` frame whose envelope cannot be decrypted reports `client.decrypt_failed`. With `retainFailedCommits`, an operation on a table the current schema removed no longer makes the outcome unreadable. A sqlite image is staged in a file created with owner-only permissions beside the replica database (the system temp directory for an in-memory replica), removed on every exit, and rejected with `sync.invalid_request` when the rows it yields differ from the declared count.",
    links: [
      {
        href: '/concepts-subscriptions/',
        label: 'Subscriptions',
      },
    ],
  },
  {
    date: '2026-11-10',
    title:
      'Storage correctness: Postgres write counts, erasure of conflict results',
    body: "`PgQueryable.query` now returns `{ rows }`; remove `rowCount` from your adapter. Postgres storage counts `RETURNING` rows for every write whose outcome matters. Before, a Bun.sql adapter reported 0 for a bare `UPDATE`, so reaction completion, lease extension, failure and retry never took effect, and `eraseScopeValue` reported `done` after one history step. `eraseScopeValue` now also removes `serverRow` from stored conflict results whose conflicting row carried the erased binding; idempotency results still survive pruning. On SQLite, a request no longer reads rows of another request's open push transaction, and its writes no longer join that transaction. `PostgresServerStorage.begin()` rejects when the executor cannot open a transaction, where the push hung. A client at cursor -1 no longer holds the pruning horizon. A SQLite lease whose id is in the revocation table reads as revoked.",
    links: [
      {
        href: '/server-storage-reference/#driver-wiring',
        label: 'Postgres driver wiring',
      },
      {
        href: '/server-operations/#erasing-a-scope-value',
        label: 'Erasing a scope value',
      },
    ],
  },
  {
    date: '2026-11-10',
    title: 'Overlapping subscriptions keep their shared rows',
    body: 'A window shrink, a revocation purge and the first-page clear of a fresh bootstrap now keep every row that another active subscription on the same table still covers; before, they deleted it and the surviving subscription kept claiming those rows were complete. A realtime delta no longer applies to a subscription at cursor -1 after a reset or a local rebootstrap; the client skips the section and asks for a pull, where before the delta marked the subscription bootstrapped with only its own rows. `unsubscribe()` during a sync round now holds; the round no longer re-creates the subscription. A scoped delete whose scope map leaves one of the table’s scope variables unnamed now invalidates the whole table, so a live query keyed by that variable re-runs. In the Rust client, a revocation purge, an eviction and the first-page clear now match `integer` scope columns, where they deleted nothing, an eviction keeps outbox-pinned rows with integer primary keys, and a window shrink cancels a prepared round as `unsubscribe` does.',
    links: [
      {
        href: '/concepts-windowing/#eviction-is-a-local-storage-decision',
        label: 'Eviction rules',
      },
    ],
  },
  {
    date: '2026-11-10',
    title: 'Push answers stay inside the writer’s scopes',
    body: 'A child insert that names a parent in a scope the writer cannot write now rejects with `missing_parent`, the same answer as for an absent parent; before, the writer could attach a child to that parent and block its deletion. An unversioned upsert whose payload carries every scope column is authorized before the tombstone read, so `sync.row_deleted` no longer tells an unauthorized actor that a row was deleted. A conflict record carries the row as stored before the commit; before, it could carry values an earlier operation of the same rejected commit wrote. A conflict with a row only that commit inserted answers `sync.row_missing`. A patch that leaves a reference column out is no longer checked against the parent. An operation whose `rowId` holds U+0000 rejects with `sync.invalid_request`; on PostgreSQL it failed with a retryable `sync.internal_error`. Reference enforcement reads one child for `RESTRICT` and at most the remaining cascade cap plus one for `CASCADE` and `SET NULL`, a commit checks each distinct blob once and concurrently, and `compileSchema` refuses a reference whose child table sets `materialize: false`. The Rust local authority applies the same `rowId`, tombstone, conflict and reference rules.',
    links: [
      {
        href: '/guide-schema/#declared-references',
        label: 'Declared references',
      },
      {
        href: '/reference-outbox-outcomes/#reference-violations',
        label: 'Reference violations',
      },
    ],
  },
  {
    date: '2026-11-10',
    title: 'Wildcard grants keep the other scope fences; request limits',
    body: "When a requested scope variable passes through an allowed `'*'`, the server now adds the actor's lists for the table's other declared variables to the effective scopes. Before, an actor allowed `clinic_id: ['clinic-a']` and `appointment_id: ['*']` who subscribed by `appointment_id` alone received other clinics' rows. `SUB_START` echoes the widened scopes. The sync config gains `maxRequestBytes` (16 MiB, counted after gzip decoding), `maxSubscriptionsPerRequest` (500), `maxScopeValuesPerSubscription` (1,000) and `maxWatchesPerSession` (100), each answered with `sync.limit_exceeded`; an invalid limit throws at startup. `decodeRequestBody` takes the byte cap as a second argument.",
    links: [
      {
        href: '/concepts-scopes/#variables-are-independent-dimensions',
        label: 'Variables are independent dimensions',
      },
      {
        href: '/guide-server/#request-limits',
        label: 'Request limits',
      },
    ],
  },
  {
    date: '2026-11-10',
    title: 'A rejected edit rolls back to the latest server row',
    body: 'The web client restored a rejected or conflicted row to its value at `mutate` time, even when a newer server write to that row had arrived since; the local row then stayed stale while the cursor had moved past that write. Rollback now returns the row to the last server-delivered row and replays the remaining pending commits over it. Applying a server change finds the pending commits for its row through an index: 500 incoming commits with 4,000 pending commits apply in 15 ms, down from 3.2 s.',
    links: [
      {
        href: '/reference-outbox-outcomes/#rejection-rollback',
        label: 'Rejection rollback',
      },
    ],
  },
  {
    date: '2026-11-10',
    title: 'Follower replies reach only the tab that asked',
    body: "Multi-tab protocol 3 addresses each leader reply to the follower that sent the request. Before, two followers whose requests shared an id could settle each other's calls. Tabs of an older build block with `leader-incompatible` until they reload. A follower whose core fails to start after it wins the lock reports `leader-start-failed` and contests the lock again, at most three times, and a newer tab deposes every older tab that promotes ahead of it.",
    links: [
      {
        href: '/platform-web-specifics/#build-compatibility',
        label: 'Build compatibility',
      },
    ],
  },
  {
    date: '2026-11-09',
    title: 'Rust crates bundle SQLite 3.54.1',
    body: 'The Rust crates and native bindings move to rusqlite 0.41, which bundles SQLite 3.54.1 and closes CVE-2026-119375 (RUSTSEC-2026-0459). An app that passes its own `rusqlite::Connection` to `SyncClient::with_connection` upgrades to rusqlite 0.41 and Rust 1.89.',
    links: [
      {
        href: '/platform-rust-install/',
        label: 'Rust client',
      },
    ],
  },
  {
    date: '2026-11-08',
    title: 'Recreate a deleted row from a command',
    body: 'A command `upsert` mutation takes `insert: true` to send an explicit insert (`baseVersion = 0`), which recreates a row deleted inside the tombstone horizon instead of failing with `sync.row_deleted`.',
    links: [
      {
        href: '/guide-remote-operations/#recreate-a-deleted-row',
        label: 'Recreate a deleted row',
      },
    ],
  },
  {
    date: '2026-11-08',
    title: 'Reset a cleanly closed Rust replica',
    body: '`SyncClient::reset_replica` treats a missing sidecar as deleted, so a WAL replica closed cleanly resets. The native transport builds against ureq 3.5.',
    links: [
      {
        href: '/platform-rust-install/',
        label: 'Rust client',
      },
    ],
  },
  {
    date: '2026-11-07',
    title: 'Replay follower realtime calls across leader handover',
    body: "A follower tab's in-flight `connectRealtime()` or `disconnectRealtime()` runs again on the next leader instead of rejecting with `client.leader_handover`. `createTabCoordinator` exposes the replay list as `replayOnHandover`.",
    links: [
      {
        href: '/platform-web-specifics/#multi-tab',
        label: 'Leader and followers',
      },
    ],
  },
  {
    date: '2026-11-07',
    title: 'Join concurrent client close and dispose',
    body: 'Tauri, React Native, and browser worker `close()` and React resource `dispose()` return one shared promise. A concurrent or repeated call settles with the first shutdown and observes its failure.',
    links: [
      {
        href: '/platform-tauri-realtime/#closing-the-client',
        label: 'Closing the Tauri client',
      },
      {
        href: '/platform-react-install/',
        label: 'React client resource',
      },
    ],
  },
  {
    date: '2026-11-04',
    title: 'Observe realtime receipt and applied commits',
    body: 'Native hosts can observe bounded socket message receipts, and change batches identify applied server commits. The server queues round-time deltas until the response ends, avoiding an extra catch-up pull when the queue and registrations remain valid.',
    links: [
      {
        href: '/platform-rust-specifics/#realtime-receipt-observation',
        label: 'Realtime receipt observation',
      },
      {
        href: '/concepts-realtime/#deltas-and-wake-ups',
        label: 'Deltas and wake-ups',
      },
    ],
  },
  {
    date: '2026-11-03',
    title: 'Choose remote-only worker and Tauri entries',
    body: 'Remote-only worker and Tauri imports omit the JavaScript local-authority lifecycle while preserving replica, recovery, and diagnostics behavior. The existing entries retain local-authority support.',
    links: [
      {
        href: '/platform-web-install/#add-the-worker-entry',
        label: 'Browser worker entry',
      },
      {
        href: '/platform-tauri-install/#create-the-client-and-sync',
        label: 'Tauri client',
      },
    ],
  },
  {
    date: '2026-11-03',
    title: 'Gate the development console registry',
    body: 'Client reference registration requires an explicit registrar and a development environment signal. Production builds can omit the registry.',
    links: [
      {
        href: '/troubleshooting/#debugging-from-the-console',
        label: 'Debugging from the console',
      },
    ],
  },
  {
    date: '2026-11-03',
    title: 'Expose bounded transport evidence in round snapshots',
    body: 'Failed progress and last-round diagnostics carry the transport cause and an optional HTTP status across worker leaders, followers, and native hosts. A successful round clears the failure evidence.',
    links: [
      {
        href: '/platform-web-troubleshooting/#transport-failures',
        label: 'Transport failures',
      },
    ],
  },
  {
    date: '2026-11-03',
    title: 'Lock a host-owned authority transaction',
    body: '`prepareAuthorityTransaction` takes the partition lock and checks the schema and checkpoint gate without a push identity. SQLite and PostgreSQL support the boundary; D1 and adapters without the lock capability refuse it.',
    links: [
      {
        href: '/guide-remote-operations/#host-owned-authority-transactions',
        label: 'Host-owned authority transactions',
      },
    ],
  },
  {
    date: '2026-11-03',
    title: 'Prove a retained base from React context',
    body: '`useSyncClient()` exposes the typed `proveCurrentBase` method on direct, worker, Tauri, and React Native clients.',
    links: [
      {
        href: '/platform-react-realtime/',
        label: 'React realtime and lifecycle',
      },
    ],
  },
  {
    date: '2026-11-03',
    title: 'Cover an independently scoped query',
    body: 'A multi-scope `sync query` can select a proven unit with `by` and omit independent scopes it does not bind. The generated window requests only the proven dimensions; additional bound dimensions remain an intersection.',
    links: [
      { href: '/syql/#query-and-sync-query', label: 'Query and sync query' },
    ],
  },
  {
    date: '2026-11-03',
    title: 'Prove retained bases before recovery',
    body: '`proveCurrentBase(outcome)` runs a post-rejection catch-up and checks covering subscriptions before returning the authorized bases for every retained row. Offline transport, a failed or exhausted drive, a schema floor, missing coverage, revocation, and an unavailable outcome return typed reasons without partial rows.',
    links: [
      {
        href: '/reference-outbox-outcomes/#refresh-a-retained-base-before-recovery',
        label: 'Refresh a retained base before recovery',
      },
    ],
  },
  {
    date: '2026-11-03',
    title: 'Refuse a whole commit for lack of authority',
    body: 'A whole-commit validator can throw `CommitAuthorizationRejection` for an operation. The server rolls back the commit and reports `sync.forbidden` with a static host message. A host can match the stored-row scope denial when it refuses an absent-row delete.',
    links: [
      {
        href: '/guide-domain-events/#require-the-event-with-a-commit-validator',
        label: 'Require the event with a commit validator',
      },
    ],
  },
  {
    date: '2026-11-03',
    title: 'Catch up before reviewing a retained base',
    body: 'Both client cores keep sync needed when a pull response omits a requested subscription section, so an idle drive retries it. A rejection can arrive before its winning row; recovery UI can run a fresh successful `syncUntilIdle()` drive, verify active complete coverage, and then read the retained outcome again before constructing a version-checked replacement.',
    links: [
      {
        href: '/reference-outbox-outcomes/#refresh-a-retained-base-before-recovery',
        label: 'Refresh a retained base before recovery',
      },
    ],
  },
  {
    date: '2026-11-03',
    title: 'Declare the scopes required for writes',
    body: "A server table can set `writeScopeVariables` to the declared scope variables a write must match. A facility grant can authorize an offline insert while a separate exact-ID scope supports historical reads. Omitting the property retains the existing intersection of all scope variables. The server also reauthorizes cached conflict rows on replay and checks each child affected by a reference cascade against the actor's write scopes.",
    links: [
      {
        href: '/concepts-scopes/#independent-read-and-write-scopes',
        label: 'Independent read and write scopes',
      },
    ],
  },
  {
    date: '2026-11-02',
    title: 'A follower tab takes over from an unresponsive leader',
    body: "`handle.takeOver()` and `TabCoordinator.takeOver()` let a follower that has been `blocked` with reason `leader-unreachable` for `takeOverAfterMs` (default twice `followerCallTimeoutMs`) take the database from a leader tab that runs no task, such as a frozen tab in another window. Call it from a user action. It steals the leader's Web Lock, starts the core on a higher epoch, and steals the old worker's OPFS storage lock; that worker's database refuses every statement with `client.storage_fenced` and closes its handles, so the new worker opens the database only after the old one let go. The old tab becomes `blocked` with reason `leadership-taken` when it runs again. A leader that answers its probes, hidden or not, keeps its lock: `takeOver()` rejects with `client.takeover_refused`. `onLeaderUnreachable` reports when a follower enters `leader-unreachable` and when it leaves, with the duration and the outcome, for host telemetry.",
    links: [
      {
        href: '/platform-web-specifics/#take-over-from-an-unresponsive-leader',
        label: 'Take over from an unresponsive leader',
      },
    ],
  },
  {
    date: '2026-10-29',
    title: 'Run your own core across browser tabs',
    body: "`createTabCoordinator` from `@syncular/client` elects one leader tab per Web Lock name and runs a core you start yourself there, such as a Rust core compiled to WebAssembly in your own worker. Every other tab forwards its calls to that core and receives its events. Each call reaches the core with the calling tab's id, `send(tabId, event)` targets one tab and `broadcast(event)` reaches all of them, and a core that defines `tabClosed` learns when a tab that called it closes, through a lock every tab holds for its lifetime. When the leader tab closes, a follower promotes on a higher epoch and starts the core again; a tab of a newer `version` makes an older leader stop its core and hand over. `createSyncClientHandle` now runs on the coordinator. `MULTI_TAB_PROTOCOL_VERSION` is 2, so a tab of this release and a tab of an older release do not serve each other: the newer one takes over and the older one is `blocked` until it reloads.",
    links: [
      {
        href: '/platform-web-specifics/#your-own-core-across-tabs',
        label: 'Your own core across tabs',
      },
    ],
  },
  {
    date: '2026-10-29',
    title: 'A queued insert survives a schema upgrade that appends a column',
    body: '`mutate` now marks an upsert of a row the replica does not show as an insert. After a schema bump that appends nullable columns, replay shows that row with the new columns NULL, and the push sends them as NULL, so the server inserts the row. Before, the insert re-encoded without the new columns, the overlay hid it, and the server refused it as a partial insert with `sync.row_missing`. A queued update still leaves appended columns out, so the server keeps their stored values. Commits recorded by an older client version carry no marker and keep the old behavior. Both cores.',
    links: [
      {
        href: '/concepts-schema-upgrades/#appended-columns',
        label: 'Appended columns',
      },
    ],
  },
  {
    date: '2026-10-29',
    title: 'A local authority lets a client start without a server',
    body: "`openLocalAuthority({ database, schema })` from `@syncular/server` runs the reference server inside the app's process over its own SQLite file, on Bun and Node, and in the browser worker through `startSyncWorker({ openLocalAuthority })` with `localAuthority: true` on the handle. Its `sync` and `downloadSegment` functions plug into `SyncClient` as `transport` and `segments`, so writes drain from the outbox, declared references cascade, and a schema upgrade rebuilds the replica from the authority. `authority.attach(transport)` later uploads every live row to a remote server as inserts, parents first with reference cycles kept in one commit, under stable commit IDs that make a crashed upload resumable. The client then reopens against the remote server over the same replica and rebinds through the log-epoch reset. A refused upload commit stops attach with `sync.attach_rejected`, and `abandonAttach(transport)` deletes the rows the remote server already applied before the authority serves the client again; a client that reaches an attaching or attached authority receives `sync.authority_unavailable`. The native cores get the same through the `syncular-authority` crate: a client config with `localAuthorityPath` syncs against it, and every binding exposes `localAuthorityState`, `attachLocalAuthority`, and `abandonLocalAuthorityAttach`.",
    links: [
      {
        href: '/guide-local-authority/',
        label: 'Start without a server',
      },
    ],
  },
  {
    date: '2026-10-29',
    title: 'A commit reader scans a declared relational index',
    body: "`CommitValidationReader.scanRowsByIndex({ table, index, values, afterRowId, limit })` and `RemoteCommandContext.scanRowsByIndex(...)` run an exact declared-index lookup on the push transaction, so a whole-commit validator reads only the rows its invariant needs instead of scanning a delivery scope and capping the page. The page is the commit's final candidate state: a staged sibling upsert is present and a staged delete is absent. `values` is the complete, order-sensitive index tuple, `afterRowId` is an exclusive keyset cursor, and `limit` defaults to 100 with the same 1 through 1,000 bound as `scanRows`. The readers apply no actor scope filter, exactly as `scanRows` and `queryAuthoritative`; a command's `authorize` callback gates the lookup. Unknown indexes, non-materialized tables, value-count mismatches, and invalid bounds fail with the storage's `sync.storage.*` codes.",
    links: [
      {
        href: '/server-storage-reference/#trusted-alternate-lookup',
        label: 'Trusted alternate lookup',
      },
    ],
  },
  {
    date: '2026-10-29',
    title: 'Declared-reference checks read each parent table once',
    body: "Push apply reads the parent rows a commit's declared references name in one candidate-state statement per parent table, where it issued one statement per reference. A fight start that writes a chronicle row and three combatants against one fight pays one read-back for that table instead of four, and behind Hyperdrive each skipped statement is a saved round trip. Postgres binds the parent ids as one array; SQLite and D1 answer with one primary-key lookup per distinct parent. The wire, the storage layout, and the rejection behavior are unchanged.",
    links: [
      {
        href: '/server-storage-reference/#push-path',
        label: 'Push apply statement budget',
      },
    ],
  },
  {
    date: '2026-10-29',
    title: 'A throwing commit validator reports a host fault',
    body: 'A `commitValidator` that throws an exception other than a deliberate rejection now rejects with `sync.validator_error` (category `internal`, not retryable, action `inspectServer`) and the static message `whole-commit validator failed`, where it used to answer `sync.constraint_violation`. The server hands the original exception, stack included, to `onError` with route `sync`. The rejection details carry `reason = validator_threw`, `references.validator = commit`, and the thrown message in `references.message`, with control characters replaced by spaces and truncated to 256 UTF-8 bytes, so a host fault is distinguishable from a rule refusal and leaves evidence. The details persist with the idempotency record and replay unchanged. Deliberate rejections and row validators are unchanged.',
    links: [
      {
        href: '/guide-concurrency-correction/#validate-the-complete-aggregate-on-the-server',
        label: 'Whole-commit validation',
      },
    ],
  },
  {
    date: '2026-10-29',
    title: 'A commit read fetches many rows in one statement',
    body: '`CommitValidationReader.getRows(table, rowIds)` and `RemoteCommandContext.getRows(table, rowIds)` read N rows by primary key in one call. Postgres binds the ids as one `text[]` and issues one statement, so a host behind Hyperdrive no longer pays a round trip per row; SQLite and D1 issue one lookup per id. The batch read sees the final candidate state: a staged sibling upsert is present and a staged delete is absent. Absent ids are missing from the map, repeated ids read once, and the call takes no scope filter or page bound. The command reader applies the same actor-scope authorization as `getRow`.',
    links: [
      {
        href: '/server-storage-reference/#advanced-row-lookups-for-trusted-server-code',
        label: 'Row lookups for trusted server code',
      },
    ],
  },
  {
    date: '2026-10-28',
    title: 'An idle sync drive has a deadline',
    body: '`syncUntilIdle` takes `{ maxRounds, timeoutMs }` and bounds one drive with a total deadline, 60 seconds by default. A drive that reaches it rejects with `sync.idle_timeout` and aborts a socket round in flight, so a transport that never answers fails the call instead of running the full round budget. A transport failure whose `causeKind` is `connect` (native) or `network` (browser fetch) describes a refused or unreachable endpoint and schedules no background retry. The Rust client exposes the same bound as `sync_until_idle_with_deadline`, defaults `sync_until_idle` to 60 seconds, and the command surface accepts `timeoutMs`.',
    links: [
      {
        href: '/concepts-bootstrap/#running-rounds-until-idle',
        label: 'Running rounds until idle',
      },
    ],
  },
  {
    date: '2026-10-28',
    title: 'A browser worker syncs without blocking on the round',
    body: '`syncular-client` splits a sync round into owner-side and network phases. `PreparedSyncRound::next_operation` names one network operation (upload grant, presigned PUT, direct upload, the round message, or the segment batch), `submit` takes the reply, and `finish` yields the completed round for `apply_sync_round`; `request_bytes` returns the encoded message. A browser worker prepares and applies on its owner and awaits `fetch` between the two, so page events keep running. `exchange` keeps its signature and drives the same operation sequence for blocking hosts, including the upload PUT fallback, realtime socket loss, and retry scheduling.',
    links: [
      {
        href: '/platform-rust-realtime/#async-hosts',
        label: 'Async hosts',
      },
    ],
  },
  {
    date: '2026-10-28',
    title: 'A push commit costs statements per table, not per row',
    body: 'A Postgres push commit now spends 7 statements on a 7-operation commit over two tables, down from 11, and 3 on a refused commit, down from 8. One statement takes the partition lock, and the next reads the serve gate, the idempotency record, and the targeted rows together. Upserts, scope entries, and blob references write in one statement per table, sequence allocation shares its statement with the commit row and change log, and a commit that writes nothing skips its savepoint. The transaction boundary, the per-partition lock, and the atomic rejection are unchanged.',
    links: [
      {
        href: '/server-storage-reference/#push-path',
        label: 'Push path',
      },
    ],
  },
  {
    date: '2026-10-28',
    title: 'A command moves a row between scopes',
    body: "A registered command can now return a `rescope` mutation with the complete row and its new scope values. The server authorizes the old and the new scopes, emits the delete under the old scopes and the upsert under the new ones in one commit, keeps the row's `server_version`, and writes no tombstone. The same row can move repeatedly and move back without a `baseVersion = 0` insert. Readers that hold the old and the new scope in one or two subscriptions keep the row in both clients. Only scope columns may differ from the stored row.",
    links: [
      {
        href: '/guide-remote-operations/#move-a-row-between-scopes',
        label: 'Move a row between scopes',
      },
      {
        href: '/concepts-scopes/#write-path-authorization',
        label: 'Scope moves',
      },
    ],
  },
  {
    date: '2026-10-27',
    title: 'A killed worker keeps the OPFS replica recoverable',
    body: "The Rust client's browser replica now wraps the installed OPFS VFS before its first connection, so SQLite replays a hot rollback journal after a worker is killed mid-commit. `sqlite-wasm-vfs` 0.2.0 reports a reserved lock unconditionally and suppressed that rollback; the patched file methods report no foreign writer, matching the TypeScript binding. File opens also pin `PRAGMA synchronous=FULL`. `SyncClient::reset_replica(path)` deletes a corrupt replica and its sidecars through the VFS, so a host no longer deletes the OPFS pool directory behind SQLite.",
    links: [
      {
        href: '/platform-rust-install/#open-a-replica',
        label: 'Rust constructors',
      },
      {
        href: '/platform-rust-troubleshooting/',
        label: 'Rust troubleshooting',
      },
    ],
  },
  {
    date: '2026-10-24',
    title: 'The wasm identity constructor accepts the worker journal',
    body: '`open_path_with_identity` applied WAL and refused any other journal mode on every target. A `wasm32-unknown-unknown` build runs on sqlite-wasm inside a browser worker, where the VFS has no WAL, so the constructor refused the replica and every web client stopped syncing. The WAL requirement now applies to native targets only; the wasm build accepts the journal mode the worker reports. Native file replicas still require WAL, and the repository includes a wasm identity-open test for a wasm host.',
    links: [
      {
        href: '/platform-rust-install/#open-a-replica',
        label: 'Rust constructors',
      },
    ],
  },
  {
    date: '2026-10-24',
    title: 'Scope moves stay one change, and a refused client id names its fix',
    body: "A scope move reaches a reader that holds the old and the new scope in two subscription sections. The section order decided whether the delete or the upsert applied last, so a device could silently lose a moved row. Both clients now treat one commit's delete and upsert of the same row as one change and keep the upsert's values, and a conformance scenario runs both section orders. An HTTP refusal now keeps the server error body: `ClientSyncError.recommendedAction` in TypeScript and `SyncOutcome::Failed.recommended_action` in Rust expose `resetClientId`, with the body's `details`. `resetClientId()` / `reset_client_id(&mut transport)` rotates the persisted id for the next round, and the command router and Tauri bridge expose the same call.",
    links: [
      {
        href: '/concepts-scopes/#write-path-authorization',
        label: 'Scope moves',
      },
      {
        href: '/troubleshooting/#syncinvalid_client_id-after-an-account-switch',
        label: 'Recover from a reused client id',
      },
    ],
  },
  {
    date: '2026-10-23',
    title: 'Remote operation errors carry rejection details',
    body: "A `ValidationRejection` thrown by a registered query or command with `details` now sends them in the `kind: 'error'` response, as a push refusal always did. `ClientSyncError.details` (TypeScript) and `RemoteClientError.details` (Rust) expose the bounded `reason`, `requiredAction`, `fieldPaths` and `references`. A response without details parses as before.",
    links: [
      {
        href: '/guide-remote-operations/#refuse-a-command-with-a-domain-code',
        label: 'Refuse a command with a domain code',
      },
    ],
  },
  {
    date: '2026-10-23',
    title: 'A silent transfer is retried and reported',
    body: "The Rust client classified `transport.timeout` as non-retryable, so a segment download that went silent past `requestTimeoutMs` left the client in `Failed` until a command, a realtime frame or a new subscription woke it. `transport.timeout` now schedules the same Background intent as `transport.failed`. A segment fetch that fails inside a round whose own response was complete is now kept as the round failure and sent in `ROUND_FAILURE` on the next request, so the server records the client's `lastErrorCode` as `transport.timeout` instead of showing it healthy. The TypeScript client already retried and reported both.",
    links: [
      {
        href: '/platform-rust-specifics/#native-transport-policy',
        label: 'Native transport policy',
      },
      {
        href: '/platform-rust-troubleshooting/',
        label: 'Rust troubleshooting',
      },
    ],
  },
  {
    date: '2026-10-23',
    title: 'Slow links finish their rounds, and failed rounds are reported',
    body: "The native Rust transport bounded a whole transfer, so a segment or a socket round that needs longer than its deadline on a slow link (an 8.6 MB page at 100 KB/s) failed on every retry. `requestTimeoutMs` is now a silence bound: each step and each wait between body bytes may take that long, and every byte restarts the wait. A realtime round fails after 30 seconds without a chunk in either direction, and a request travels in 64 KiB chunks so an upload shows progress. `roundDeadlineMs` stays the only bound on total time. A round that ends without its response END closes the socket and reports `Inbound::Disconnected`, so the unread tail of the dropped response is no longer read as the next round; the TypeScript client does the same for a malformed response stream. A client reports a round that failed on its side in the new optional `ROUND_FAILURE` request frame, and the server stores the code as the client's `lastErrorCode` and `consecutiveFailures`, so a stalled client no longer looks healthy.",
    links: [
      {
        href: '/platform-rust-specifics/#native-transport-policy',
        label: 'Native transport policy',
      },
      { href: '/guide-server/', label: 'Server error handling' },
    ],
  },
  {
    date: '2026-10-23',
    title:
      'Lost sockets, retry contracts, per-client failures and server indexes',
    body: "The native Rust transport now reports an unsolicited realtime end as `Inbound::Disconnected`, and `SyncClient::realtime_lost` turns it into the `lost` state plus a Background retry intent, so an idle replica reconnects and catches up. `realtime_connect` runs under a ten-second deadline across DNS, TCP, TLS and the upgrade, with typed `transport.timeout`, `transport.failed` and `transport.redirect` errors. The Background intent is now a stated obligation to run a round after its delay whatever the socket state is. The server stores each client's last round (`lastRoundAtMs`, `lastErrorCode`, `consecutiveFailures`) on its `sync_clients` record and in the admin `listClients` view, because `onError` never receives a catalog `SyncError`. Server-only `serverIndexes` now reconcile whenever the storage opens, without a schema-version bump.",
    links: [
      {
        href: '/platform-rust-realtime/',
        label: 'Rust realtime and lifecycle',
      },
      { href: '/guide-server/', label: 'Server error handling' },
      {
        href: '/server-storage-reference/#query-the-projection',
        label: 'Server indexes',
      },
    ],
  },
  {
    date: '2026-10-22',
    title: "Do's and Don'ts: pitfalls from real integrations",
    body: 'A new reference page lists the rules integrators broke in real deployments, grouped by area: transport and rounds, subscriptions, scopes, writes, schema bumps, blobs, Workers hosting with Hyperdrive and Neon, service workers, and upgrades. Each entry gives the failure, the measured cost where one exists, the release that fixed a cause, and the page that owns the rule. Entries whose cause has no fix yet carry an **Open** mark.',
    links: [{ href: '/pitfalls/', label: "Do's and Don'ts" }],
  },
  {
    date: '2026-10-22',
    title: 'The Postgres fanout recovers from a dropped listener',
    body: 'Postgres delivers a notification only to sessions listening when it commits, and `PostgresFanout` had no signal for a listener that dropped and reconnected, so sessions on that instance missed every cross-instance commit of the gap. `PgNotificationConnection.listen` now takes an `onListen` callback that the driver calls each time LISTEN takes effect; every call after the first wakes all local sessions with `catchup-required` through the new `RealtimeHub.wakeAll`. Bun.sql and postgres.js call it on reconnect. The storage reference now covers Neon: the fanout needs the direct connection string, and its listener keeps a scale-to-zero compute from staying suspended.',
    links: [
      {
        href: '/server-storage-reference/#multi-instance-fanout',
        label: 'Multi-instance fanout',
      },
      { href: '/server-storage-reference/#neon', label: 'Neon' },
    ],
  },
  {
    date: '2026-10-22',
    title: 'Sync rounds are compressed on every runtime',
    body: 'SPEC §1.3 requires gzip on `/sync` responses, but the Hono adapter served `/sync`, `/operations`, and blob downloads uncompressed on every runtime, and segments compressed only on Bun. Cloudflare does not compress `application/vnd.syncular.*` bodies, so a Workers cold start moved 3.0 MB that gzip makes 0.38 MB. The adapter now negotiates zstd or gzip for all of them, with gzip through `CompressionStream` outside Bun. The Workers fetch handler declares `Content-Encoding: gzip` on the Durable Object round it forwards and workerd encodes it once. Both accept gzip request bodies and answer HTTP 415 for any other request encoding. `encodeSegmentBody` and `encodeSegmentStream` are now `encodeBody` (async) and `encodeStream`.',
    links: [
      {
        href: '/server-workers/#transport-compression',
        label: 'Cloudflare Workers',
      },
    ],
  },
  {
    date: '2026-10-22',
    title: 'Bootstrap page downloads overlap instead of queueing',
    body: 'A response that carried four `SEGMENT_REF` pages made both clients fetch them one after the other, each a blocking round trip: 245-340 ms per page, 1.4 s for four. `Transport::download_segments` now takes every eligible descriptor of one response in wire order, and `HostTransport` runs four of them at a time on scoped threads, so four pages cost about one round trip. The TS client issues every page download of a response before it applies the first page. Apply order, content-address verification and the expiry rule are unchanged. When a page fails, the pages applied before it stay applied and the cursor stays unpersisted, so the re-pull recovers. A transport that does not override the batch keeps one fetch at a time with a stop at the first error.',
    links: [
      {
        href: '/platform-rust-specifics/#the-transport-trait',
        label: 'The Transport trait',
      },
      { href: '/concepts-bootstrap/', label: 'Bootstrap' },
    ],
  },
  {
    date: '2026-10-22',
    title: 'PostgreSQL commits write their rows in one statement per table',
    body: 'A PostgreSQL push transaction wrote each upserted row with its own statement, so a 50-row server command cost 59 statements, about 0.5 s behind Hyperdrive. The transaction now stages upserts and writes them before its next statement, one statement per table, and the same command costs 10. A table with a unique index still writes each upsert at once, so a violation names its operation. A schema bump re-encodes stored payloads with one `UPDATE` per 500 rows instead of one per row, deletes the scope-index entries of all retired tables in one statement, and re-reads the schema marker after taking the migration lock: a second process that observed the old version no longer rewrites payloads that the first bump already re-encoded (SQLite included).',
    links: [
      {
        href: '/server-storage-reference/#postgres',
        label: 'Server storage reference',
      },
    ],
  },
  {
    date: '2026-10-22',
    title:
      'Bootstrap rounds read first pages in one statement and skip needless image lookups',
    body: '`PostgresServerStorage` answered the first snapshot pages of a pull with one statement per table, so a bootstrap over 40 tables waited for 40 sequential round trips. The pages of all tables now leave as one statement. A client that accepts sqlite images (`accept` bit 2) made the server look up a stored image for every fresh subscription, one object-store read each on Workers; the lookup now runs only when the first rows page shows the table exceeds one page, the only case where an image can match.',
    links: [{ href: '/concepts-bootstrap/', label: 'Bootstrap' }],
  },
  {
    date: '2026-10-22',
    title:
      'Schema bumps keep unchanged indexes, and readers stop taking the write lock',
    body: 'A schema bump dropped and rebuilt every declared index of a projection table, which cost 5.3 s for three indexes on 3,000,000 rows. It now compares each Syncular-owned index with its declaration and rebuilds only changed or new ones (11 ms when nothing changed). `touchPartition` wrote the partition registry on every request, so a read-only request took the SQLite write lock; it now writes at most once per 60 seconds (`PARTITION_TOUCH_INTERVAL_MS`). `TableSchema.serverIndexes` adds server-only indexes that lead with any column, or with `_sync_partition`, and may be partial, for application queries that cannot name the partition. `NodeSqliteDatabase` and `BunSqliteDatabase.run` reuse prepared statements.',
    links: [
      {
        href: '/server-storage-reference/#query-the-projection',
        label: 'Query the projection',
      },
    ],
  },
  {
    date: '2026-10-22',
    title: 'Pull-only rounds skip the Durable Object queue',
    body: 'The Workers Durable Object host queued every `/sync` round of a partition, so with one partition for all accounts each pull waited for every earlier round and its database round trips. An HTTP round without `PUSH_COMMIT` frames now runs beside the partition FIFO; pushes, socket rounds, operations and maintenance keep it. `SyncularRealtimeHost.serialized((contextFor) => work)` runs host work on the FIFO, and a commit made through `contextFor` reaches the matching sockets as a delta instead of a wake that makes every socket pull.',
    links: [
      {
        href: '/server-workers/',
        label: 'Cloudflare Workers',
      },
    ],
  },
  {
    date: '2026-10-22',
    title: 'Register many subscriptions in one transaction',
    body: '`subscribeMany` (web, React Native, Tauri) and `SyncClient::subscribe_many` (Rust, `subscribeMany` on the command protocol) register a list of subscriptions in one local transaction. A cold start that declared 400 subscriptions committed 400 times, about 3 ms each on OPFS; it now commits once. Each entry follows the `subscribe` rules, and an error in any entry registers none.',
    links: [{ href: '/concepts-subscriptions/', label: 'Subscriptions' }],
  },
  {
    date: '2026-10-22',
    title: 'PostgreSQL rounds no longer scale with table count',
    body: 'The commit-window reads of a pull leave as one statement across all subscribed tables instead of one per table, so a quiet pull over 30 tables went from 39 statements to 10. A new `PostgresServerStorage` instance on a ready database skips the core DDL when the comment of `sync_schema_meta` carries the current DDL fingerprint and reads the schema marker, checkpoints, and catalog columns of every synced table in one statement: two statements instead of 32 plus one per table. Behind Hyperdrive each statement is a round trip.',
    links: [
      {
        href: '/server-storage-reference/#postgres',
        label: 'Server storage reference',
      },
    ],
  },
  {
    date: '2026-10-22',
    title: 'The Workers Durable Object host runs on PostgreSQL',
    body: '`SyncularRealtimeHost` takes a storage in place of the D1 binding, such as a `PostgresServerStorage` over Hyperdrive, and `RealtimeDOConfig<S>` hands that storage to `syncConfig`. The partition FIFO, socket hub, admin routes, pruning, and scope-value erasure run unchanged over it. A D1 binding still builds the coordinated `D1ServerStorage`.',
    links: [
      {
        href: '/server-workers/#postgresql-rounds-in-the-worker-sockets-in-shards',
        label: 'Cloudflare Workers',
      },
    ],
  },
  {
    date: '2026-10-22',
    title: 'Erase a scope value',
    body: '`eraseScopeValue(config, { partition, variable, value })` removes one scope binding in budgeted steps: rows leave through delete commits on the push path (clients drop them on their next pull, realtime sockets are woken, no older segment is reused), then the upsert change records and change-scope index entries of the binding leave the log, and blob bytes go with their last reference. It runs on SQLite, PostgreSQL, and D1; on Workers, `SyncularRealtimeHost.eraseScopeValue` runs it in the partition write queue. `BlobStore` gains a required `delete`. SPEC §4.6.1 and conformance scenario 23 pin it for the TypeScript and Rust clients.',
    links: [
      {
        href: '/server-operations/#erasing-a-scope-value',
        label: 'Operations and maintenance',
      },
    ],
  },
  {
    date: '2026-10-22',
    title: 'Inline blob downloads carry the stored media type',
    body: 'An inline `GET /blobs/{blobId}` answered every blob as `application/octet-stream`, so an `<img>` behind `X-Content-Type-Options: nosniff` refused a picture. The route now answers with the media type the upload declared, adds `nosniff` and a sandbox CSP, and keeps `application/octet-stream` for untyped blobs and JSON types (a JSON body is reserved for the presigned-URL envelope). A re-upload that declares a media type records it on a blob stored without one, on every blob store including R2.',
    links: [{ href: '/concepts-blobs/#media-type', label: 'Blobs' }],
  },
  {
    date: '2026-10-22',
    title: 'The Rust client commits a response once',
    body: 'The Rust client applied every COMMIT frame and segment block of a pull response in its own transaction, so a response with 70 one-row sections committed 70 times, about 5 ms each on sqlite-wasm over OPFS. It now runs consecutive frames and blocks as savepoints of one transaction of at most 1,024 rows (SPEC §1.4 rule 4). Each frame keeps its own savepoint and revision, change batches and the realtime ack follow the COMMIT, and a failed COMMIT rolls the coalesced frames back and fails the round with `storage.failed`.',
    links: [{ href: '/concepts-bootstrap/', label: 'Bootstrap' }],
  },
  {
    date: '2026-10-22',
    title: 'Remote operations bind per request and refuse with domain codes',
    body: "`handleRemoteOperation`, `createSyncularHono`, and `RealtimeDOConfig.operations` accept a `RemoteOperationResolver` in place of a registry. The server calls it once per request, after the client-ID checks, with the decoded request and the authenticated context, and it returns the registry, the commit actor, and the scope resolver the request runs with. A Workers app whose commands need a caller-specific registry or extra scopes for one command can therefore run them on the partition Durable Object, where their commits fan out without a manual wake. A `ValidationRejection` thrown by a command's `authorize` or `run` reaches the client as a non-retryable error with its host code and message; any other exception stays `operation.execution_failed`.",
    links: [
      {
        href: '/guide-remote-operations/#bind-the-registry-per-request',
        label: 'Remote operations',
      },
      { href: '/server-workers/', label: 'Cloudflare Workers' },
    ],
  },
  {
    date: '2026-10-22',
    title: 'D1 pulls over more than five scope values',
    body: "`D1ServerStorage.latestScopedChangeSeq` built one compound SELECT term per value of a subscription's first scope variable. D1 allows 5 terms, so every sqlite-lane bootstrap over 6 or more values answered `500 sync.internal_error`. The SQLite and D1 storages now pass the values as one JSON array through `json_each`: one statement with four bound parameters for any value count. A Miniflare test bootstraps a subscription over 9 values.",
    links: [{ href: '/server-workers/', label: 'Cloudflare Workers' }],
  },
  {
    date: '2026-10-22',
    title: 'Transport failures document their causeKind vocabulary',
    body: "Transport errors carry a static message, so an app that detected a missing connection by matching `Failed to fetch` stopped matching. SPEC §1.8 now lists the closed `causeKind` vocabulary of both transports. A browser app detects a missing connection with `code === 'sync.transport_failed'` and `details.causeKind` of `network` or `timeout`; a native app reads `transport.failed` with `connect` or `tls`, or `transport.timeout`.",
    links: [
      {
        href: '/platform-web-troubleshooting/#transport-failures',
        label: 'Browser troubleshooting',
      },
      {
        href: '/platform-rust-troubleshooting/',
        label: 'Rust troubleshooting',
      },
    ],
  },
  {
    date: '2026-10-21',
    title:
      'Workers get R2 binding stores, commands on the Durable Object, and fan-out after hibernation',
    body: "`R2SegmentStore(env.BUCKET)` and `R2BlobStore(env.BUCKET)` store segments and blobs over an R2 binding with the key layout of the S3 stores, so a Worker needs no S3 credentials and runs under `wrangler dev --local`. Both stores run one bucket-generic implementation with `S3SegmentStore` and `S3BlobStore`, and two concurrent uploads of one blob now store it once and count it once on either transport. `RealtimeDOConfig.operations` registers remote queries and commands on the partition's Durable Object; the adapter forwards `POST /operations` there, so a command applies on the partition FIFO and reaches the partition's sockets as a delta. After a hibernation wake the Durable Object rebuilds the session of every open socket before its first event, so sockets that stayed quiet keep receiving deltas instead of falling back to their poll. An HTTP pull that changes a client's subscriptions re-registers that client's open sockets on the same hub, and inline blob downloads answer `application/octet-stream` whatever media type the upload declared.",
    links: [
      { href: '/server-workers/', label: 'Cloudflare Workers' },
      { href: '/guide-remote-operations/', label: 'Remote operations' },
    ],
  },
  {
    date: '2026-10-21',
    title: 'Host loops coalesce, and the native bridges expose blobs',
    body: "`installSyncScheduler` is typed against the methods a `SyncClient` has (`statusSnapshot().syncNeeded` and `securityLifecycle()`), so it installs without a cast and its install-time catch-up runs. Concurrent `syncUntilIdle()` calls no longer fail with `sync.invalid_request`: a call that arrives during a drive waits and runs one shared follow-up drive, which is why the scheduler, the realtime supervisor's connect-time catch-up, and app code can drive the same client. The worker host keeps its scheduled flag until the queued auto-sync round starts, so a burst of wake-ups during startup queues one round instead of one per wake-up. A blob download whose body is `application/json` without a `url` returns its bytes instead of failing with `Body already used`. The Tauri and React Native bridges expose `uploadBlob(bytes, { mediaType?, name? })` and `fetchBlob(ref)` over the native `{$bytes: hex}` envelope, and the typegen type table lists `blob_ref` and `crdt`.",
    links: [
      { href: '/guide-server-clients/', label: 'Server clients' },
      { href: '/concepts-blobs/', label: 'Blobs' },
    ],
  },
  {
    date: '2026-10-21',
    title: 'Subscribing again re-arms a revoked subscription',
    body: '`subscribe` with an id that already exists as `revoked` and the same table, scopes, and params starts that registration over: cursor back to `-1`, no bootstrap state, no persisted effective scopes, no reason code, and a sync request. An app that subscribes before its grant exists, is revoked, and subscribes again once the grant arrives receives its rows instead of waiting silently. A `failed` registration, the fail-closed answer to a schema without the matching local scope column, stays failed. SPEC §3.3 states the rule, both client cores implement it, and a conformance scenario runs it against each core.',
    links: [{ href: '/concepts-subscriptions/', label: 'Subscriptions' }],
  },
  {
    date: '2026-10-21',
    title: 'The Rust client builds for wasm32-unknown-unknown',
    body: "`cargo check -p syncular-client --target wasm32-unknown-unknown` passes with and without `e2ee`, and rusqlite builds the replica on SQLite-WASM there, so the Rust core runs in a browser worker. Every timestamp reads one clock function that calls `Date.now()` on that target, because `SystemTime::now()` panics on it, and the crate enables uuid's `js` feature and getrandom's JS backends so a host with `crypto.getRandomValues` needs no `RUSTFLAGS`. A wasm host implements `Transport` over `fetch` and a socket and leaves `round_deadline` unset: the core anchors that budget on `Instant`, which the target does not have, and fails the round with `sync.invalid_request`. The Rust conformance CI job checks the target.",
    links: [{ href: '/platform-rust-install/', label: 'Rust install' }],
  },
  {
    date: '2026-10-21',
    title: 'The Rust remote client sends safe-range integers as numbers',
    body: 'The Rust remote client encoded every integer as `{"t":"integer"}`, which a TypeScript command callback decodes to a bigint, so `JSON.stringify` threw on the value. Integers inside ±(2^53−1) now encode as `{"t":"number"}`, the form the TypeScript client always sent, and only larger magnitudes stay integers. The encoding rule for a host whose value model has no integer type of its own is stated in REMOTE.md §4.',
    links: [{ href: '/guide-remote-operations/', label: 'Remote operations' }],
  },
  {
    date: '2026-10-13',
    title: 'The admin console mounts with one option',
    body: "`createSyncularHono` and `createWorkersFetchHandler` take an `admin` option with the `authorize` guard and the optional `authorizeActions` guard. On Hono the option creates the console's event ring and composes it into `config.events` and the realtime hub (`RealtimeHub.addEventSink`), so socket rounds reach the console. On Workers every Durable Object keeps the ring, sized by `RealtimeDOConfig.adminRingCapacity`. Without `?partition=`, a deployment with one partition uses it and the console asks for a partition when there are several. This replaces mounting `createSyncularAdminRoutes` by hand, renames `authorizeWrite` to `authorizeActions` and `GET /admin/info` `writes` to `actions`, and removes `defaultPartition` and the Durable Object's `admin` setting. The new Admin console page walks through finding a write, tracing a row, and following a person's failed requests.",
    links: [
      { href: '/server-admin-console/', label: 'Admin console' },
      { href: '/server-workers/#admin-console', label: 'Admin on Workers' },
    ],
  },
  {
    date: '2026-10-13',
    title:
      'The admin API resolves pasted ids, groups devices by person, and shows who has a row',
    body: "`SyncularAdmin.search` resolves one pasted id to the matching clients, actors, rows in any table, commit, and write outcomes. `actors` groups each actor's devices, and clients report `connected` from the realtime hub's open sockets. `listRows` browses a table by rowId or by one stored scope, `tableCounts` counts rows, and `rowDelivery` gives every known client's trace verdict for one row. `findWrite` looks up a write by the clientCommitId a client logged and returns its stored outcome, including per-operation rejection and conflict results. Commit lists carry their first changes with `changeSample`. Every event of one sync request shares a `requestId`, `request.handled` carries the `clientId`, and `push.rejected` and `push.conflicted` name the operation's table and rowId.",
    links: [{ href: '/server-admin-console/', label: 'Admin console' }],
  },
  {
    date: '2026-10-13',
    title:
      'The admin API traces row delivery, groups failures, and runs operator actions',
    body: "`SyncularAdmin` gains `traceRow`, which answers whether a client receives a row with a verdict built from the row's stored scopes and newest change, the client's subscriptions and cursor, and the actor's allowed scopes from `resolveScopes`. `errors` groups ring failures by code and by client; `metrics` adds per-bucket p95 and push outcomes and reports `coverage` when the ring dropped events inside the window. `inspectRow` decodes row values per SPEC §11 and lists the row's retained changes, `commitDetail` renders a commit's changes, `listCommits` pages older commits with `beforeSeq`, clients carry their wire and schema versions, and the client and fleet lists page server-side. `retryReaction`, `prune`, and `revokeLease` are operator actions behind the new `authorizeWrite` route guard. Every admin route now reads only the authorized partition, including the event tail, and the fleet view no longer passes a guard that grants single partitions. On Cloudflare, `createWorkersFetchHandler` mounts the console with `admin` and forwards partition-scoped requests to the partition's Durable Object, whose event ring sees that partition's rounds.",
    links: [
      { href: '/server-admin-console/', label: 'Admin console' },
      { href: '/server-workers/#admin-console', label: 'Admin on Workers' },
    ],
  },
  {
    date: '2026-10-12',
    title:
      'The admin console has views, charts, a delivery trace, and drill-down dialogs',
    body: 'The page served at `GET /admin` has a sidebar with nine views: Overview, Clients, Commits, Rows, Trace, Scopes, Events, Reactions, and Storage. The overview draws request volume, error rate, p95 latency, and push outcomes per bucket, a horizon gauge with the pruned, prunable, and retained ranges, a cursor-lag histogram, and the failing error codes and clients. Trace answers why a client does or does not see a row with one verdict and the scope mismatches behind it. Commits open their row changes, rows show decoded values and recent changes, and clients show their wire version. Tables sort, keep full ids behind a copy button, and open details with a JSON view. The event tail filters by kind, client, level, and text, and pauses. The header shows whether events stream live, poll, or have no ring; figures from a partially evicted ring say so; failed reads show their stable error code. With writes enabled, the console retries dead-lettered reactions, runs a prune pass, and revokes leases after a confirmation. Keyboard shortcuts switch views and refresh, and tables become cards below 640 px. The page stays one self-contained string of about 96 KiB with no external assets.',
    links: [{ href: '/server-admin-console/', label: 'Admin console' }],
  },
  {
    date: '2026-10-07',
    title: 'The sync lab lives at syncular.dev/demo/',
    body: 'The hosted sync lab is served from the docs deployment at syncular.dev/demo/ instead of its own host. The docs build emits the lab into `dist/demo/`, every URL in the lab is relative to the page, and demo.syncular.dev answers every request with a 301 to the same path under syncular.dev/demo/. Browser storage is per origin, so a browser that used the old host starts the lab fresh.',
    links: [{ href: '/demos/', label: 'Live demos' }],
  },
  {
    date: '2026-10-07',
    title: 'The SYQL playground runs queries on the demo data',
    body: 'The playground fills the window: the SYQL editor and a schema pane on the left, the compiler output on the right in SQL, Run, Types, Reactivity, Problems, and JSON tabs. It compiles against the Release board schema of the hosted demo, and the Run tab executes the selected statement on the demo seed in SQLite WASM through a form generated from the typed inputs. 24 examples cover basics, optional filters, joins, aggregates, ranking, sync coverage, and queries that fail closed. Diagnostics show the code, the remedy, and the source line. The URL hash carries the example and edited source.',
    links: [
      { href: '/playground/', label: 'SYQL playground' },
      { href: '/syql/', label: 'SYQL' },
    ],
  },
  {
    date: '2026-10-07',
    title: 'The hosted demo is a scoped release board with a live commit log',
    body: "The demo at syncular.dev/demo/ shows a kanban board on two devices: a team lead's laptop with the Web and Mobile boards, and an engineer's phone with only the Mobile board. Each device has its own client core and SQLite database, and the server commit log sits between them. The embedded server streams its events to the page, so every log entry, packet, and delivery comes from `push.applied`, `push.conflicted`, `realtime.delta`, and `pull.served`. A membership write grants or revokes the phone's Web board, which bootstraps or purges its rows; a Local SQL lens on each device shows the result. Network switches, outboxes, a latency slider, a conflict scenario resolved through `resolveCommitOutcome`, and a five-step tour complete it. The SYQL playground uses the same schema and sample rows.",
    links: [{ href: '/demos/', label: 'Live demos' }],
  },
  {
    date: '2026-10-07',
    title:
      'Benchmark record regenerated with host load and worker bundle sizes',
    body: 'The published record had measured a slowdown in the sqlite-image import path that a later release fixed: 100,000 rows now bootstrap from a stored image in 46.5 ms (rows lane 379.9 ms), against the 122.7 ms recorded earlier. `bench/RESULTS.md` now states the host core count and 1-minute load average, sizes use KiB, and the harness reports the page and worker bundles of the web setup (59.8 KiB gzipped) next to the main-thread entry (48.7 KiB). `bun run bench:ci` also fails when the warm image lane drops below 600,000 rows/s or below 5x the rows lane in the same run; the old 300,000 rows/s floor passed the regression.',
    links: [{ href: '/benchmarks/', label: 'Benchmarks' }],
  },
  {
    date: '2026-10-07',
    title: 'Redesigned docs and blog with per-SDK sections',
    body: 'The documentation has a docs home, a sidebar grouped by reading order, and a page type on every page: concept, how-to, or reference. Each SDK has its own section (overview, install and first sync, reads and writes, realtime and lifecycle, platform specifics, troubleshooting), and the SDK chosen in the header sets the sidebar and the code tabs. Concept pages explain the sync model with numbered figures. The blog shows a chapter list with reading progress, and the long post on offline writes is now a two-part series. The landing page, docs, blog, changelog, playground, and 404 page run as one client-routed app: a link swaps the page in one frame without a reload, and hovering a link prefetches its page.',
    links: [
      { href: '/docs/', label: 'Docs home' },
      { href: '/platform-web/', label: 'Browser SDK section' },
      { href: '/blog/', label: 'Blog' },
    ],
  },
  {
    date: '2026-10-07',
    title:
      'Authoring rejects unrepresentable values and recovers legacy intent',
    body: 'The clients reject wrong column types and malformed byte envelopes before recording a mutation. Browser authoring also refuses non-finite floats before JSON serialization can change them. Startup and reset recover codec-invalid queued values with a durable sync.outbox_incompatible rejection, preserving valid later commits.',
    links: [
      {
        href: '/platform-web-reads-writes/#authoring-value-validation',
        label: 'Authoring value validation',
      },
      {
        href: '/platform-rust-specifics/#structured-authoring-failures',
        label: 'Native authoring failures',
      },
    ],
  },
  {
    date: '2026-10-06',
    title: 'D1 write cost: in-place client records and unchanged scope index',
    body: 'D1ServerStorage updates a client record in place instead of deleting and reinserting it, and a row write whose scope map is unchanged leaves the scope-index entries alone. Both liveness timestamps keep their per-round cadence. A logical same-value commit still applies in full: it advances server_version, records the change, and stores the submitted payload.',
    links: [
      {
        href: '/server-workers/#routine-write-cost',
        label: 'Routine write cost',
      },
    ],
  },
  {
    date: '2026-10-06',
    title: 'Constraint support and enforcement',
    body: 'The typegen SQL-subset documentation now states which constraints migration SQL accepts and which layer enforces each one. NOT NULL and the primary key are enforced logically by the row codec on the server commit and on client writes; a declared REFERENCES is enforced by the server once per commit with no local SQLite foreign key; CREATE UNIQUE INDEX is materialized by both client mirrors, the server projection, and the query type-check database, and a local collision fails atomically with sync.constraint_violation; a SQL DEFAULT literal is accepted and ignored. Closed value sets have no enum or CHECK metadata, so inline and table-level CHECK and named CONSTRAINT are hard errors: use the stored column type plus a server write-validator for the closed set, and CREATE UNIQUE INDEX for uniqueness. Compiler regressions pin the rejected forms and the index alternative.',
    links: [
      {
        href: '/guide-schema/#constraints-and-where-they-are-enforced',
        label: 'Constraints and enforcement',
      },
    ],
  },
  {
    date: '2026-10-06',
    title: 'Snapshot read sidecar: revision, catch-up, and delivery',
    body: 'TS and Rust clients expose atomic snapshot reads with multiple SQL statements, window coverage, subscription bootstrap progress, and commit delivery status under one revision. Native file-backed reads use the independent SQLite sidecar. Corrupt revision markers, invalid SQLite metadata types, contradictory outcome statuses, malformed stored operations, and invalid subscription scopes fail with sync.local_corrupt, and Tauri preserves structured read failures and query-owner diagnostics. Generic and dedicated Tauri snapshot commands share one read path; repeated successful reads add no diagnostics mailbox traffic.',
    links: [
      {
        href: '/platform-rust-specifics/#snapshot-read-sidecar',
        label: 'Snapshot read sidecar',
      },
    ],
  },
  {
    date: '2026-10-06',
    title: 'Native HTTP transport policy',
    body: 'HostTransportPolicy bounds the shared native transport: a per-request deadline, one whole-round deadline across uploads, continuations, the main request, segments, and realtime rounds, HTTP request and decoded-response byte limits, and redirect refusal for credential-bearing requests on both HTTP requests and the WebSocket handshake. Failures are typed transport.timeout, transport.redirect, transport.request_too_large, and transport.response_too_large. Deadlines and size limits stay unbounded by default; redirects now default to Deny. Tauri exposes the same fields on SyncularConfig, and the Kotlin and Swift bindings serialize every byte and millisecond bound as an exact integer.',
    links: [
      {
        href: '/platform-rust-specifics/#native-transport-policy',
        label: 'Native transport policy',
      },
    ],
  },
  {
    date: '2026-10-06',
    title: 'Configurable push batching limits',
    body: 'ClientLimits takes maxPushCommitsPerRequest, maxPushOperationsPerRequest (default 500), and maxPushRequestBytes. The byte budget counts the complete encoded SSP2 request. The client sends whole commits in FIFO order, never splits one, defers a later commit that does not fit, and fails a first commit over the operation or byte budget with the typed client.push_request_too_large error while keeping its intent and optimistic rows. Limits are integers in 1..=4294967295.',
    links: [
      {
        href: '/concepts-commits/#push-batching',
        label: 'Push batching',
      },
    ],
  },
  {
    date: '2026-10-06',
    title: 'Host adapter error mapping hook',
    body: 'The synchronous mapError hook translates unexpected adapter exceptions to catalog errors with structured details, including host retry metadata. Existing onError observers keep their behavior. Invalid mapper results produce sync.internal_error; catalog errors retain their status and retryability. Registered operation handlers keep their operation.* failure envelope.',
    links: [
      {
        href: '/guide-server/#reporting-server-errors',
        label: 'Reporting server errors',
      },
    ],
  },
  {
    date: '2026-10-06',
    title: 'Set client time in Tauri integration tests',
    body: 'Enable the plugin test-clock feature to call SyncularCore::set_now_ms from host integration tests. The setter updates the client time used by diagnostics, lease expiry, and previous-version retention. create.nowMs continues to set the initial client time.',
    links: [
      {
        href: '/platform-tauri-specifics/#test-clock',
        label: 'Test clock',
      },
    ],
  },
  {
    date: '2026-10-06',
    title: 'syncUntilIdle reports budget exhaustion as a partial success',
    body: 'A round budget that runs out no longer discards the aggregate report or surfaces sync.invalid_request. syncUntilIdle returns the report with budgetExhausted: true, aggregating counters and outcomes across every round while readiness fields (bootstrapping, deferredCommits, schemaFloor) describe the latest round, so an empty bootstrapping list alone does not establish readiness. A real transport or protocol failure still fails. The round limit must be an integer in 1..=4294967295.',
    links: [
      {
        href: '/concepts-bootstrap/#reading-during-import',
        label: 'Reads during import and the round budget',
      },
    ],
  },
  {
    date: '2026-10-06',
    title: 'Storage contention and authoring errors are typed',
    body: 'SQLite BUSY/LOCKED (5/6), including extended codes, now classify as retryable client.storage_busy in both cores, and both cores preserve the classified code, retryable flag, and SQLite details on authoring. The native Rust mutate and patch return a structured failure with a stable code, a static message, optional details, and retryable, instead of a string callers must parse. Each authoring call classifies its own failure, so a retained storage failure cannot classify a later unrelated one. The command, shim, FFI, and Tauri boundaries forward code, message, retryable, and details. Legacy cause strings with dynamic values move to details.legacyCause. Caller value failures during authoring, including an unknown column, a value that does not match the column type, an absent required column, and an unrenderable primary key, report sync.invalid_request instead of client.failed.',
    links: [
      {
        href: '/platform-rust-specifics/#structured-authoring-failures',
        label: 'Structured authoring failures',
      },
    ],
  },
  {
    date: '2026-10-06',
    title: 'Push retry binds to the commit ID alone',
    body: 'A push replayed under the same (partition, clientId, clientCommitId) returns the persisted result when its operations changed. Host authentication, request-envelope validation, and the clientId-actor binding run first; the server then skips buildOperations, the commit and write validators, and the apply transaction. Clients must not reuse a clientCommitId for changed intent, including after the result is pruned. Idempotency keys on the ID: client-side encryption re-encodes with a fresh nonce on every send and schema upgrades re-encode pending commits, so a payload fingerprint would reject legitimate lost-ack retries. Per-device namespacing and content binding are documented as unimplemented.',
    links: [
      {
        href: '/concepts-commits/#idempotency',
        label: 'Idempotency and retries',
      },
    ],
  },
  {
    date: '2026-10-06',
    title: 'Neutral server bundles use explicit SQLite image builders',
    body: 'The neutral server entry no longer auto-loads bun:sqlite during bootstrap. Bun and Node hosts opt into image construction through sqliteImageBuilder. Hosts without a builder retain rows delivery and reuse of matching stored images. Unminified browser bundles and installed package exports guard runtime neutrality.',
    links: [
      {
        href: '/concepts-bootstrap/#opting-into-image-construction',
        label: 'SQLite image construction',
      },
    ],
  },
  {
    date: '2026-10-06',
    title: 'Transfer errors protect signed capabilities',
    body: 'Native and browser transports use static local error messages and allowlisted cause metadata without request URLs or raw exceptions. Blob downloads classify only HTTP 404 as blob.not_found; network and TLS failures retain transport semantics. Browser HTTP bindings preserve authenticated server catalog errors while rejecting blob.not_found on non-404 responses.',
    links: [
      {
        href: '/concepts-blobs/#transfer-failures',
        label: 'Transfer failures',
      },
    ],
  },
  {
    date: '2026-10-06',
    title: 'Overlay replay failures roll back local apply',
    body: 'Rust propagates replay read, decode, write, savepoint and FTS failures. Both clients reconcile acknowledgements before committing their local apply transaction and refuse failed startup replay. Failed apply retains durable intent and publishes no successful apply revision. Failed native purge and rebootstrap preserve the in-flight round. Incompatible commits lose their blob dependencies before upload collection. Server rejections of removed-table deletes drain the queue. Confirmed secondary unique conflicts remain deferred during replay.',
    links: [
      {
        href: '/concepts-conflicts/#optimistic-writes',
        label: 'Optimistic outbox and replay failures',
      },
    ],
  },
  {
    date: '2026-10-06',
    title: 'Replica opens refuse schema downgrades',
    body: 'TypeScript and Rust clients refuse a newer persisted schema with client.schema_downgrade before bookkeeping writes or reset. The replica, outbox and previous-version context remain intact. Unreadable, corrupt or missing paired markers fail with sync.local_corrupt. Startup writes are transactional. Previous-version reads discard captures for an uncommitted schema; capture remains a separate-file operation.',
    links: [
      {
        href: '/concepts-schema-upgrades/',
        label: 'Schema upgrades and downgrade refusal',
      },
    ],
  },
  {
    date: '2026-10-04',
    title: 'Authority readers require an explicit bundle opt-in',
    body: 'Released in 0.30.16. Ordinary workers exclude the authority reader. Authority-enabled workers inject the factory from @syncular/client/authority. Native apps use @syncular/tauri/authority for the snapshot bridge. Missing worker opt-in fails before storage opens. Accepted-base evidence and independent Rust enforcement retain their 0.30.15 semantics; bundle caps are unchanged.',
    links: [
      {
        href: '/platform-tauri-specifics/#authority-evidence-before-activation',
        label: 'Authority opt-in and native policy',
      },
    ],
  },
  {
    date: '2026-10-04',
    title: 'Declared authority snapshots during security preflight',
    body: 'Released in 0.30.15. A static plain-column policy exposes accepted authority bases, local revision and persisted scope coverage before key activation. Local intent remains separate. Rust enforces the native app column ceiling and rejects forged IPC. The snapshot changes no lifecycle, keys, transport or data.',
    links: [
      {
        href: '/platform-tauri-specifics/#authority-evidence-before-activation',
        label: 'Authority evidence and native policy',
      },
    ],
  },
  {
    date: '2026-10-04',
    title: 'Bounded ACK replay and epoch acquisition without migration',
    body: 'Released in 0.30.14. Imports restore and replay only affected rows or tables. Empty unrelated bootstraps leave protected ACK intent untouched. First-epoch acquisition preserves ready readers and subscription progress without raising upgrading. A differing stored epoch still resets the replica.',
    links: [
      {
        href: '/concepts-conflicts/#optimistic-writes',
        label: 'Protected intent reconciliation',
      },
      {
        href: '/server-operations/#backup-and-restore',
        label: 'Epoch acquisition and resets',
      },
    ],
  },
  {
    date: '2026-10-03',
    title: 'Native local activation with transport closed',
    body: 'Released in 0.30.13. Both cores have an explicit transport gate. Tauri can activate security, read its replica and queue local commits before a fresh bearer is available. Pausing suppresses new HTTP, realtime and retry work; captured replies retain atomic apply and revocation checks. Resume wakes the existing scheduler and flushes queued commits in order.',
    links: [
      {
        href: '/platform-tauri-specifics/#local-activation-with-transport-closed',
        label: 'Offline activation and resume',
      },
    ],
  },
  {
    date: '2026-10-03',
    title: 'Acknowledged writes remain visible until row delivery',
    body: 'Released in 0.30.12. Both cores preserve accepted local intent through empty pulls and restart, stack later edits above it, and request an immediate following pull. Matching server delivery retires the intent atomically. Revocation and purge remove it. Servers detect a pull maximum behind their accepted push; sync storage and authorization require uncached reads.',
    links: [
      {
        href: '/concepts-conflicts/#optimistic-writes',
        label: 'Acknowledgements and local reads',
      },
      {
        href: '/server-storage-reference/#read-freshness',
        label: 'Storage freshness',
      },
    ],
  },
  {
    date: '2026-10-03',
    title: 'Native sync keeps local writes responsive',
    body: 'Released in 0.30.11. Tauri runs sync network I/O outside the mutable owner. New mutations and queries finish while replies are pending; their commits enter the next round. The Rust overlay rebuilds only changed tables and FTS indexes, leaving unrelated catalogues untouched.',
    links: [
      {
        href: '/platform-tauri-specifics/#local-commands-during-sync',
        label: 'Native local-first commands',
      },
    ],
  },
  {
    date: '2026-10-03',
    title: 'Schema bumps remove incompatible scope registrations',
    body: 'Released in 0.30.11. Both cores prune subscriptions and windows when a scope variable, pattern prefix or mapped column changes. Compatible registrations re-bootstrap, and same-version opens preserve cursors. Applications register their current subscriptions after opening the replica.',
    links: [
      {
        href: '/concepts-schema-upgrades/#what-the-reset-touches',
        label: 'Subscription migration',
      },
    ],
  },
  {
    date: '2026-10-03',
    title: 'OPFS workers release handles across reloads',
    body: 'Released in 0.30.11. Closing a persistent database pauses its access-handle pool before releasing its Web Lock. Page teardown terminates the worker, and the next opener waits for the physical holder. Live second tabs retain leader/follower behavior.',
    links: [
      {
        href: '/platform-web-specifics/#architecture',
        label: 'Persistent worker lifecycle',
      },
    ],
  },
  {
    date: '2026-10-03',
    title: 'Retained unique-key insert conflicts preserve the server winner',
    body: 'Released in 0.30.11. Both client cores retain a rejected distinct-ID insert as protected journal intent when another server row owns its unique key. Recovery exposes the matching index and competing row with its current version. Restart and explicit resolution preserve replica consistency; revocation removes protected conflict payloads.',
    links: [
      {
        href: '/reference-outbox-outcomes/#retain-failed-local-intent',
        label: 'Unique-key conflict recovery',
      },
    ],
  },
  {
    date: '2026-10-03',
    title: 'Sparse writes require a local base',
    body: 'Released in 0.30.10. Both client cores reject a sparse patch with sync.row_missing before enqueueing when its local row is absent. Mixed batches remain atomic. A retained sparse conflict keeps its evidence after the base disappears without creating an incomplete local row.',
    links: [
      {
        href: '/concepts-conflicts/',
        label: 'Sparse writes and retained conflicts',
      },
    ],
  },
  {
    date: '2026-10-02',
    title: 'Atomic sparse aggregates and retained local conflicts',
    body: 'Released in 0.30.9. v0.30.8 tagged, not published; superseded by 0.30.9. A mutation batch mixes sparse patches, full rows and deletes in one atomic commit. Plain-column patches leave encrypted ciphertext untouched without keys. Clients can retain rejected aggregate intent across pulls and restart, expose current server rows, and resolve it explicitly. Scope revocation and security purge remove retained intent.',
    links: [
      {
        href: '/concepts-conflicts/',
        label: 'Atomic writes and conflict resolution',
      },
    ],
  },
  {
    date: '2026-10-02',
    title: 'SQLite imports preserve the first storage failure',
    body: 'A full local database reports client.storage_full with its numeric SQLite code. A failed rollback stays secondary. Browser, Bun, Node and native clients accept another import after capacity returns. Server cleanup also retains its original exception.',
    links: [
      {
        href: '/platform-web-troubleshooting/#local-storage-failures',
        label: 'Local storage failures',
      },
    ],
  },
  {
    date: '2026-10-02',
    title: 'Host headers and named transport errors survive segment downloads',
    body: 'Web and Tauri forward host headers when fetching segments. The HTTP transport reports segment failures with their status and static code. The Hono host authorizes requested CORS headers. Closed worker and native clients reject calls with client.closed.',
    links: [
      { href: '/guide-server/', label: 'Server transport' },
      { href: '/platform-tauri/', label: 'Tauri' },
    ],
  },
  {
    date: '2026-10-02',
    title: 'Older clients sync through a reviewed schema window',
    body: 'The host supplies current and prior compiled schemas. Old pushes decode with their codec and pass current server rules; pulls, segments, conflicts and realtime omit new columns. Unsafe structural changes refuse the window. A schema floor keeps local reactive reads available, including newly opened queries.',
    links: [
      {
        href: '/concepts-schema-upgrades/#serving-a-compatibility-window',
        label: 'Schema upgrades',
      },
    ],
  },
  {
    date: '2026-10-02',
    title: 'A closed leader tab posts no late answer',
    body: 'A follower call that the leader tab settled after its `LeaderBridge` closed, for example while the app signed out, posted the answer on the closed BroadcastChannel, and the browser threw an uncaught `InvalidStateError`. The leader now drops answers after close.',
    links: [
      {
        href: '/platform-web-specifics/#multi-tab',
        label: 'Web (browser)',
      },
    ],
  },
  {
    date: '2026-10-02',
    title: 'The Tauri plugin opens one named database per actor',
    body: '`SyncularConfig.database_dir` and `createTauriSyncClient({ database })` open `<database_dir>/<database>.db`, so an app opens one replica, and one client id, per signed-in actor. The plugin refuses names that could leave the directory and a `dbPath` supplied by the webview with `sync.invalid_request`; the snapshot reader follows the database the last successful `create` opened.',
    links: [
      {
        href: '/platform-tauri-realtime/#open-one-replica-per-actor',
        label: 'Tauri',
      },
    ],
  },
  {
    date: '2026-10-01',
    title: 'A schema migration fences writers of the previous schema',
    body: 'A SQLite or PostgreSQL schema migration now raises the writer fence of every existing partition to the new schema version in the migration transaction. A server process still running the previous schema had its pushes refused by the serve gate, but its server-side writes through `storage.begin()` and `appendCommit` read no gate and stored payloads in the previous layout. They now fail with `sync.storage.writer_fence_rejected`.',
    links: [
      {
        href: '/server-storage/',
        label: 'Storage backends',
      },
    ],
  },
  {
    date: '2026-10-01',
    title: 'PostgreSQL stores commits of any size',
    body: "`PostgresServerStorage` appended a commit's changes in one statement with seven bound parameters per change, so a commit above about 9,360 changes overflowed the 16-bit parameter count of PostgreSQL's Bind message and failed. It now appends 4,096 changes per statement inside the same transaction and under the same `commit_seq`; a 150,015-change commit appends in 1.48 s on PostgreSQL 18 (SYNCULAR-PG-BIND-LIMIT-001).",
    links: [
      {
        href: '/guide-server/',
        label: 'Server guide',
      },
    ],
  },
  {
    date: '2026-10-01',
    title: 'A rejected window claim is claimed again',
    body: "A live query whose window claim was rejected for a reason other than leader loss, for example a transport failure, stayed in `error` until its last subscriber left. The reactive store now claims again on a committed row change of one of the query's tables, once per sync attempt, when a leader serves the tab, and on `refresh()` (SYNCULAR-CLAIM-STICKY-001).",
    links: [
      {
        href: '/concepts-windowing/',
        label: 'Windowing',
      },
    ],
  },
  {
    date: '2026-10-01',
    title: 'A promoted tab runs the calls it queued during the handover',
    body: 'A follower that won the Web Lock rejected the calls it had queued for the next leader with `client.worker_failed` when it installed its own core, and its live queries kept that rejection. The new core now runs them, and the reactive store claims a rejected coverage claim again whenever a leader serves the tab.',
    links: [
      {
        href: '/platform-web-specifics/#multi-tab',
        label: 'Web (browser)',
      },
    ],
  },
  {
    date: '2026-10-01',
    title:
      'Multi-tab followers wait for a busy leader and never follow another build',
    body: "A follower's forwarded call no longer fails after `followerCallTimeoutMs` while the leader answers probes, so a `setWindow` that waits behind a long bootstrap download completes. Calls reject when the link blocks or another leader takes over (`client.leader_handover`). Every cross-tab message carries `MULTI_TAB_PROTOCOL_VERSION` and the schema version: a follower whose leader runs another build is `blocked` with reason `leader-incompatible`, and a leader steps down for a newer tab (SYNCULAR-FOLLOWER-CALL-DEADLINE-001, SYNCULAR-MULTI-TAB-VERSION-001).",
    links: [
      {
        href: '/platform-web-specifics/#multi-tab',
        label: 'Web (browser)',
      },
    ],
  },
  {
    date: '2026-10-01',
    title: 'Streamed segments reach Workers clients encoded once',
    body: "`GET /segments/:id` on Cloudflare Workers gzipped a segment above 16 MiB itself and declared `Content-Encoding: gzip`; workerd then gzipped the response again, so a client that decoded it once failed content-address verification and retried without end. The route now marks every body it encodes with `encodeBody: 'manual'`, and a workerd test verifies the content address of a streamed segment after one decode (SYNCULAR-WORKERS-SEGMENT-ENCODING-001).",
    links: [
      {
        href: '/concepts-bootstrap/#streaming-large-segments',
        label: 'Bootstrap',
      },
    ],
  },
  {
    date: '2026-10-01',
    title: 'FTS queries read source ids without a content row per match',
    body: "Typegen emits FTS joins that read `_syncular_source_id` through the client's source-id mapping table on the projection rowid, so FTS5 no longer fetches the content row of every match. The authored SQL, its types, its identity, and its rows stay the same; a 50,000-match search took 53.9 ms against 73.6 ms. Both client cores keep one mapping row per projection row, pinned by a conformance scenario (SYNCULAR-FTS-SOURCE-ID-001).",
    links: [
      {
        href: '/tooling-local-search/#run-the-query',
        label: 'Local search',
      },
    ],
  },
  {
    date: '2026-10-01',
    title: 'A ranked top-N CTE can keep only its page',
    body: 'A top-level CTE body may end in `LIMIT <n>` when its `ORDER BY` ends with the CTE identity, so a search ranks narrow rows and SQLite keeps only the page in its sort. The unbounded materialized form sorts every match and costs about 30 % more on narrow rows; the guidance now says so (SYNCULAR-SYQL-TOPN-001).',
    links: [
      {
        href: '/syql/#ranked-top-n',
        label: 'Ranked top-N',
      },
    ],
  },
  {
    date: '2026-10-01',
    title: 'A failed-round query error says whether a retry follows',
    body: '`SyncRoundFailedError` carries `retryable` and `retryDelayMs`. A retryable failure names the delay of the background retry the client scheduled (250 ms, doubling per consecutive failure up to 30 s); a non-retryable failure has no automatic next attempt. Failed sync progress carries the same `retryDelayMs` in the TypeScript and Rust cores. The Rust core now re-pulls after a segment content-address mismatch, as the TypeScript core does (SYNCULAR-ROUND-FAILURE-RETRY-001).',
    links: [
      {
        href: '/platform-react-reads-writes/#read-with-a-generated-query',
        label: 'Query phases',
      },
    ],
  },
  {
    date: '2026-10-01',
    title: 'A failed sync round ends a waiting query in `error`',
    body: "A live query whose required coverage is incomplete publishes phase `error` when the latest sync attempt fails, with a `SyncRoundFailedError` carrying the attempt's stable code (for example `sync.transport_failed`) and number. It keeps its rows and revision, stays `error` across local re-reads, and returns to `loading` or `partial` when the next attempt starts. `useQuery` and `useRawSql` show the same phase, so an interrupted bootstrap no longer renders as an endless `loading` (SYNCULAR-QUERY-PHASE-STALL-001).",
    links: [
      {
        href: '/platform-react-reads-writes/#read-with-a-generated-query',
        label: 'Query phases',
      },
    ],
  },
  {
    date: '2026-10-01',
    title: 'Ranked top-N queries read wide rows after the limit',
    body: 'SYQL accepts `AS [NOT] MATERIALIZED` on a CTE and proves scope coverage, column lineage, and row identity per SELECT scope: the outer statement and each top-level CTE body. A bounded query can rank narrow rows in a materialized CTE and join the wide table by `ON t.pk = cte.key`; SQLite 3.51 and later sort only the CTE rows and read a wide row only for a returned row (SYNCULAR-SYQL-TOPN-001). An outer scope predicate no longer proves a subquery instance that reuses its alias; such a sync query now fails with `SYQL6005_INVALID_SYNC_QUERY`.',
    links: [
      {
        href: '/syql/#ranked-top-n',
        label: 'Ranked top-N',
      },
    ],
  },
  {
    date: '2026-09-30',
    title: 'Publish SQLite images for hosts without a SQLite engine',
    body: 'A bootstrap on the sqlite-image lane pins at the newest change in its scope, so a stored image stays current across commits to other tables and scopes. `publishSqliteImage` stores the image a pull for a table and scope set looks up, from a Bun process with the production storage, and a Workers host serves it. `GET /segments/:id` streams segments above 16 MiB from a segment store that implements `open` (`S3SegmentStore` does), gzip-encoded when accepted. `writeSqliteImage` is exported for custom builders.',
    links: [
      {
        href: '/concepts-bootstrap/#publishing-images-from-another-host',
        label: 'Publishing images',
      },
    ],
  },
  {
    date: '2026-09-30',
    title: 'Unexpected server exceptions are retryable and reported',
    body: 'An exception that is not a `SyncError` answers HTTP 500 with the new retryable `sync.internal_error`, and a fixed message that never contains the exception text. The sync config takes `onError(error, { route })`, which receives the original exception from every adapter route, socket round, and remote operation. The Rust core now schedules a background retry after any catalog-retryable server code, as the TypeScript core does.',
    links: [
      {
        href: '/guide-server/#reporting-server-errors',
        label: 'Reporting server errors',
      },
    ],
  },
  {
    date: '2026-09-30',
    title: 'PostgreSQL push commits cost fewer statements',
    body: 'A push commit on `PostgresServerStorage` reads every row its operations target, with the delete tombstones, in one statement per table, writes each row and its scope-index entries in one statement, and appends all of its changes in one statement. A first realtime round carrying 10 three-row commits and 68 subscriptions issues 141 statements in 10 transactions, down from 400 (SYNCULAR-PULL-ROUNDTRIPS-001). HTTP `POST /sync` and realtime socket rounds share the path.',
    links: [
      {
        href: '/server-storage-reference/#postgres',
        label: 'Postgres storage',
      },
    ],
  },
  {
    date: '2026-09-30',
    title: 'Pull statements grow with tables, not subscriptions',
    body: 'A pull starts the commit-window read or first snapshot page of every subscription before awaiting any of them and re-reads the pruning horizon once. `PostgresServerStorage` answers the page reads of one table with one statement, and `D1ServerStorage` sends them as one `db.batch` round trip. A 68-subscription PostgreSQL pull over two tables issues 11 statements to catch up and 10 to bootstrap, down from 146 and 79 (SYNCULAR-PULL-ROUNDTRIPS-001). The PostgreSQL serve gate reads its three parts in one statement. Response frames do not change.',
    links: [
      {
        href: '/server-storage-reference/#postgres',
        label: 'Postgres storage',
      },
    ],
  },
  {
    date: '2026-09-30',
    title: 'Local native builds prune old Rust intermediates',
    body: 'The development checks, native packaging and binding gates now prune stale Cargo caches before building on macOS/Linux. The cleanup keeps recent artifacts and skips target folders locked by another Cargo build. Use bun run rust for Rust-core commands and bun run rust:clean --dry-run to preview the policy.',
    links: [
      {
        href: '/contributing/#local-rust-build-caches',
        label: 'Build cache policy',
      },
    ],
  },
  {
    date: '2026-09-29',
    title: 'A hidden leader tab no longer blocks its followers',
    body: 'Follower tabs now check leader liveness by probing: after a third of `followerCallTimeoutMs` without hearing from the leader, a follower posts a probe that the leader tab answers from its message handler, and the follower goes `blocked` with `client.follower_timeout` only when that probe stays unanswered. The leader runs no heartbeat timer, so browser timer throttling in a hidden leader tab no longer blocks visible followers. A hung leader still blocks its followers within `followerCallTimeoutMs`, a blocked follower rebinds when the leader answers again, and one slow call rejects on its own deadline without blocking the handle. Remove any raised `followerCallTimeoutMs` that worked around background-tab throttling. Upgrade note: after upgrading, reload every open tab of the origin. A tab running 0.26.0 or older as a follower next to a leader on this release waits for the removed leader heartbeat and reports the leader unreachable (`client.follower_timeout`) until it reloads; a current follower next to an older leader works.',
    links: [{ href: '/platform-web-specifics/#multi-tab', label: 'Multi-tab' }],
  },
  {
    date: '2026-09-28',
    title: 'Realtime connectivity is an explicit policy and state',
    body: "`realtimePolicy: 'required'` designates the socket as the sync path: while it is not connected, `sync()` raises `RealtimeUnavailableError` with the availability state, an optional reason code, and the next retry delay, and no HTTP round runs. The default `optional` keeps today's behavior and still reports the explicit states. Diagnostics carry `realtime` (`connected`, `connecting`, `disconnected`, `lost`, `refused`, `disabled`, or `unsupported`), `realtimePolicy`, `realtimeReasonCode`, and `realtimeRetryDelayMs`. The Rust core exposes the same states through `set_realtime_policy`, `realtime_state()`, and `SyncOutcome::RealtimeUnavailable`. The worker handle and the Tauri and React Native create configs forward the policy.",
    links: [
      { href: '/concepts-realtime/#required-realtime', label: 'Realtime' },
    ],
  },
  {
    date: '2026-09-26',
    title: 'Docs search',
    body: 'The documentation site now has a search dialog. Press ⌘K (Ctrl+K on Windows and Linux) or `/` on any docs, blog, or landing page, or use the search button in the sidebar. Results link to the matching section of each page, and API names inside code blocks are searchable.',
    links: [{ href: '/what-is/', label: 'Documentation' }],
  },
  {
    date: '2026-09-26',
    title: 'Browser handles send and rotate auth headers',
    body: '`createSyncClientHandle` accepts `headers`, which the worker attaches to every sync, segment, and blob request, and `handle.setHeaders(...)` replaces them at runtime. A follower tab forwards the call to the leader and starts a promoted worker with its latest set. The HTTP transports also accept `headers` as a function read on every request, and `startSyncWorker({ createRealtime })` receives the current headers so a custom connector can mint a realtime ticket per attempt. A new Authentication page shows the server `authenticate` callback and the client wiring on every platform.',
    links: [{ href: '/guide-auth/', label: 'Authentication' }],
  },
  {
    date: '2026-09-26',
    title: 'Query identity changes before the first read keep the snapshot',
    body: "A live query that has no successful read now publishes a shared, frozen snapshot per phase and availability. When a query's parameters or coverage change before its first read completes, the new query returns the same snapshot object and `rows` array, and React does not re-render for the switch.",
    links: [
      {
        href: '/platform-react-specifics/#change-batches-and-re-renders',
        label: 'React hooks',
      },
    ],
  },
  {
    date: '2026-09-26',
    title: 'Unchanged live results no longer re-render React',
    body: 'A live query that reads an empty result again now keeps its previous `rows` array and does not notify subscribers. `useSyncStatus`, `useConflicts`, and `useCommitOutcomes` compare each new snapshot by value and skip the notification when it is equal, so a sync batch with an unchanged status no longer re-renders every status subscriber. Row reconciliation compares mapped `Date` values by time and class instances by identity.',
    links: [
      {
        href: '/platform-react-specifics/#change-batches-and-re-renders',
        label: 'React hooks',
      },
    ],
  },
  {
    date: '2026-09-25',
    title: 'Local unique constraint failures roll back the commit',
    body: 'TypeScript and Rust clients now fail a local commit with `sync.constraint_violation` when its optimistic writes conflict with a declared secondary unique index. The client rolls back every sibling write and the outbox append in the same SQLite transaction, and the local revision does not advance. Rust previously ignored the failed overlay write and queued a commit whose optimistic row was absent.',
    links: [
      {
        href: '/reference-outbox-outcomes/#local-constraint-failures',
        label: 'Commits, cursors & idempotency',
      },
    ],
  },
  {
    date: '2026-09-25',
    title: 'Failed local query reads expose bounded diagnostics',
    body: 'Generated TypeScript and Rust queries now identify their snapshot reads with a stable query id and generated table dependencies. A failed owned read adds a privacy-safe `queryFailures` entry to client diagnostics until the query reads successfully. The list retains 256 entries and contains no SQL, parameters, rows, paths, or driver prose. SQLite corruption and I/O failures raise the stable non-retryable codes `client.storage_corrupt` and `client.storage_io`; other read failures keep their existing application error and use `client.query_failed` only in diagnostics. React live queries now enter `error` after a failed refresh while retaining the last successful rows and revision.',
    links: [
      {
        href: '/platform-react-reads-writes/#read-with-a-generated-query',
        label: 'React live queries',
      },
      {
        href: '/platform-rust-reads-writes/#generated-named-queries',
        label: 'Rust generated queries',
      },
    ],
  },
  {
    date: '2026-09-25',
    title: 'A sync query can join a table to itself',
    body: '`syncular generate` now accepts a `sync query` that reads one table through several aliases when every alias binds the same declared scopes with the same operator and parameters, for example two `catalogue_codes` instances each constrained by `catalogue_set_id = :catalogueSetId`. Identical proofs select the same window base and units, so the descriptor holds one coverage entry and one dependency for that table, and the TypeScript and Rust clients report the query ready when that one window completes. An unconstrained alias, or aliases that differ in a parameter, operator, unit dimension, or fixed scope, still fail with `SYQL6005_INVALID_SYNC_QUERY`. An ordinary `query` over a self-join with identical proofs now gets an exact dependency in place of table-wide invalidation. A self-join has no inferred row identity.',
    links: [
      {
        href: '/syql/#query-and-sync-query',
        label: 'SYQL: query and sync query',
      },
    ],
  },
  {
    date: '2026-09-25',
    title: 'Push hooks run generated authority reads on the push transaction',
    body: "Row validators, the whole-commit validator, the reaction planner, and remote command callbacks run inside the push transaction, and each now receives a transaction-bound `queryAuthoritative` (`context.queryAuthoritative`, or `read.queryAuthoritative` on the candidate-state reader). It takes the request `storage.queryAuthoritative` takes, built from a generated query descriptor; the storage binds every relation to the commit's partition and runs the statement on the push transaction's connection. On SQLite and PostgreSQL the read returns the rows staged earlier in the commit, and a push completes on a one-connection pool. Calling `storage.queryAuthoritative` from these hooks still waits forever on SQLite and PGlite and reads committed state on a pool. D1 refuses a read over a table the commit has already written with `sync.storage.query_over_staged_writes`, and a custom storage transaction without the capability fails with `sync.storage.transaction_query_unsupported`.",
    links: [
      {
        href: '/guide-remote-operations/#read-a-generated-query-inside-a-push-transaction',
        label: 'Read a generated query inside a push transaction',
      },
    ],
  },
  {
    date: '2026-09-25',
    title:
      'Same-version readiness checks storage-internal columns on every backend',
    body: 'At a matching schema version, `ensureSchema` on SQLite, PostgreSQL, and D1 now checks each synced table against the storage layout: a missing table or column, a `_sync_*` column whose type or nullability differs from what the storage creates, or a primary key other than `(_sync_partition, _sync_row_id)` refuses the open with `StorageQueryError` code `sync.storage.physical_layout_mismatch`. The stored-layout comparison now fails with `sync.storage.stored_layout_mismatch`. Both carry the table and column in `details` and keep them out of the message. D1 previously trusted a matching version marker without either check, so a replica whose internal columns drifted answered healthy and failed at the first write. D1 also refuses a same-version database missing a core table its request path reads or writes, such as `sync_tombstones`, with `reason: missing_table`, because D1 creates those tables only in `migrate()` or during a schema upgrade. On D1 the check reads `sqlite_master` once plus one `PRAGMA table_info` per synced table the first time a storage instance opens.',
    links: [
      {
        href: '/server-storage-reference/#materialized-app-tables',
        label: 'Storage backends',
      },
      { href: '/guide-schema/', label: 'Schema & typegen' },
    ],
  },
  {
    date: '2026-09-19',
    title: 'The server refuses to serve until a declared backfill is activated',
    body: 'A schema change that needs a backfill can now be declared so the storage refuses requests until it is activated. SQLite and PostgreSQL expose a serve gate that answers `sync.schema_not_ready` (retryable, HTTP 503) while a declared checkpoint for the running schema version is incomplete, or when the stored schema version is newer than the running build. D1 keeps its existing host readiness failure and the client recovery protocol does not change. On PostgreSQL the migration transaction takes an exclusive lock on `sync_partitions` as its first statement, so an old binary blocks at its first statement without its cooperation, and a `BEFORE INSERT` trigger on `sync_commits` rejects an append below the required writer version for the partition. Custom storage adapters must implement the new `Storage` members named in the release notes.',
    links: [
      { href: '/server-storage/', label: 'Storage backends' },
      { href: '/concepts-schema-upgrades/', label: 'Schema upgrades' },
    ],
  },
  {
    date: '2026-09-19',
    title: 'Optional protected values are documented as an encrypted sidecar',
    body: 'When a row mixes shared operational columns with an optional non-NULL protected value, the supported shape is a plaintext primary table beside a sidecar table that carries the protected value with its own scope and subscription, keyed by the primary row id. The sidecar resolves its key through the normal selection order, and a client without that key must not subscribe to it: decrypt-on-apply runs at the whole-row boundary, so an undecryptable sidecar row aborts the remainder of the sync round and starves unrelated frames. A presence signal for a no-key client belongs on the plaintext primary, and there is no generate-time diagnostic for an encrypted column that shares a row with plaintext columns. Two conformance scenarios pin the no-key primary read and the fail-closed subscription case.',
    links: [{ href: '/concepts-encryption/', label: 'Encryption' }],
  },
  {
    date: '2026-09-19',
    title: 'An opt-in cache of the rows a schema bump wipes',
    body: 'A schema bump wipes the local replica before the replacement bootstrap restores anything, so an app can briefly see none of its own rows. `previousVersionContext` is a new opt-in, default-off feature that keeps a bounded, typed, read-only copy of the pre-bump rows in a second database file beside the replica, and exposes `previousVersionSnapshot`, `previousVersionAudit` and `previousVersionDiscard`, with `statusSnapshot().previousVersionContext` reporting presence. The capture is measured before any row is materialized and is all-or-nothing; its semantic types come from a persisted schema descriptor, never from SQLite affinity. The guarantee is narrow: the normal replica query connection does not attach the file, which is not confidentiality against same-origin or filesystem access. An unaware rollback leaves the file in place, the aware-only TTL does not bound that residue, and the supported downgrade procedure calls `previousVersionDiscard()` first.',
    links: [
      {
        href: '/concepts-schema-upgrades/#advanced-previous-version-context',
        label: 'Previous-version context',
      },
      { href: '/concepts-schema-upgrades/', label: 'Schema upgrades' },
    ],
  },
  {
    date: '2026-09-19',
    title: 'Version-only schema bumps are documented and fail closed',
    body: 'A Syncular release can change only engine-internal storage, with no application column change, and the application schema version still has to advance because that version is what makes the server apply the storage change. The schema guide now gives the verbatim procedure (append an empty `up.sql`, point `schemaVersions` at it, regenerate, and confirm the bump landed by reading `sync_schema_meta.schema_version`) and states that a marker at the new version whose synced tables are missing an internal column now fails closed at startup rather than at the first write.',
    links: [{ href: '/guide-schema/', label: 'Schema & typegen' }],
  },
  {
    date: '2026-09-19',
    title: 'Generated query aliases keep their case on PostgreSQL',
    body: 'Projection lowering emits every result alias double-quoted. An unquoted alias keeps its case on SQLite and folds to lower case on PostgreSQL, so a generated query selecting `membership_id` reached a PostgreSQL authority as `membershipid` and every read of the camelCase field returned undefined while the same query passed on SQLite. A cross-backend test runs one generated plan through `queryAuthoritative` on PGlite and SQLite and asserts the result keys agree.',
    links: [{ href: '/tooling-queries/', label: 'Queries' }],
  },
  {
    date: '2026-09-19',
    title: 'Server storage refuses a same-version layout mismatch',
    body: 'The SQLite and PostgreSQL storages compare the stored column layouts with the configured schema when the version marker matches, and refuse to serve a database whose layouts disagree, naming the table and column. Version equality was previously taken as layout equality, so a database written by another build at the same version reached serving startup and failed later at a write. At the same version both storages also read the physical tables and refuse a synced table that is missing a storage-internal column, which is the shape a version-only bump whose storage change never applied leaves behind; that check proves the columns exist, and stored types, nullability, and non-column storage internals stay outside it. Two further storage changes ship with it: `sync_row_scopes` gains a `(partition, tbl, row_id)` index, because the per-row scope replacement predicate could not narrow the inverted primary key on PostgreSQL; and one pinned PostgreSQL transaction client serializes its statements, so a commit validator issuing independent reads with `Promise.all` no longer overlaps queries on one connection.',
    links: [{ href: '/server-storage/', label: 'Storage backends' }],
  },
  {
    date: '2026-09-19',
    title: 'A segment records every publication of its content address',
    body: "Two scopes whose rows are byte-identical produce one content address, so the store keeps one entry. It now retains every publication of that entry with the full context (partition, log epoch, table, schema version, media type, scope digest, pin, page cursors) and each publication's own TTL. Download, a signed-URL token, and the §5.3 reuse lookup select the publication matching the caller's partition, live log epoch, and freshly computed digest. A digest recorded under a different partition, epoch, table, or pin never authorizes, and one publication's refresh never extends another's expiry. Byte-identical content published from two partitions is one entry that both partitions can download; a descriptor minted under a rotated epoch is denied. The SEGMENT_REF frame still reports the digest the caller holds. The S3 store keeps the mutable record in its own object, so the merge is conditional on the record body and a concurrent publication cannot drop another publication; the bytes object stays immutable and content-addressed. Custom SegmentStore implementations must return `publications`; a store reading a pre-0.22 record materializes one publication per recorded digest under the stored context, so an in-flight object keeps working. Segment bytes, the content address, and the wire frames are unchanged.",
    links: [{ href: '/concepts-bootstrap/', label: 'Bootstrap' }],
  },
  {
    date: '2026-09-19',
    title: 'Realtime hosts can drain acknowledgements and refresh grants',
    body: '`RealtimeSession.drain()` resolves when the queued acknowledgement-cursor writes have settled and throws a persistence failure instead of dropping it, so a host can await its control-plane storage work before closing storage or ending a hibernatable Worker event. `RealtimeHub.refreshScopes(partition, actorId?)` re-resolves matching sessions through the original resolver and empties a session it cannot resolve: commit fanout filters through the registrations resolved at connect and at round end, so an idle connected recipient kept revoked grants until its next round. Hosts call it after changing a membership or connection.',
    links: [{ href: '/concepts-realtime/', label: 'Realtime' }],
  },
  {
    date: '2026-09-19',
    title: 'patch accepts a scope column equal to the stored row',
    body: 'Both cores drop a present scope column from a patch when its value equals the stored local row, matching the server, which applies a value-equal scope column as a no-op and rejects only a differing value. A patch that round-tripped a decoded envelope previously failed on the client although the server would have accepted the commit. A differing value, and a row with nothing local to compare against, still fail closed. A primary key that is also a scope column needs no comparison: the key in a sparse payload is the row id being patched. Composed reactive queries also keep their coverage: several coverage entries on one window base claim the union of their units, and every dependency on a changed table is consulted.',
    links: [{ href: '/concepts-scopes/', label: 'Scopes' }],
  },
  {
    date: '2026-09-18',
    title: 'Primary keys must have one string form',
    body: 'A primary key must be TEXT, INTEGER, BOOLEAN, or JSON. Syncular addresses a row by a string form of its primary key, and a REAL key has no single form: the shortest round-trip decimal differs between the TypeScript and Rust renderers, and a local lookup resolves the row id through the text rules of the SQLite build inside each core, so one row id could reach different rows per core. REAL, FLOAT, and DOUBLE keys are rejected by typegen, the server, and both client cores, alongside BLOB, crdt, and blob_ref keys, with an error naming the table and column.',
    links: [{ href: '/guide-schema/', label: 'Schema & typegen' }],
  },
  {
    date: '2026-09-17',
    title: 'Sparse-patch key resolution without sync abort',
    body: 'A sparse patch that omits the key-id column resolves the key from the stored local row: present columns first, then the stored row for absent slots only, never for a present NULL. A patch with no encrypted column needs no key. An unresolvable key records one durable client.encrypt_failed rejection instead of aborting sync(), identically in both cores; the code is client-local and never on the wire. The conformance catalog pins keyless, present-NULL, fallback, and ghost-row cases on both cores.',
    links: [
      {
        href: '/concepts-encryption/#encryption-keys',
        label: 'Encryption keys',
      },
      { href: '/troubleshooting/', label: 'Troubleshooting' },
    ],
  },
  {
    date: '2026-09-16',
    title: 'Column-granular writes and delete precedence',
    body: 'A push payload is a sparse row: a presence bitmap names the columns the operation writes, and the server tracks a column_version per column. Two edits to disjoint columns both apply, with or without baseVersion; a conflict reports conflictColumns naming the contended columns. A delete records a tombstone that beats a concurrent unversioned upsert until the pruning horizon, and an explicit insert recreates the row. changedFields is removed because the values map is the presence set. Wire version 3.',
    links: [
      { href: '/concepts-conflicts/', label: 'Column-granular conflicts' },
      {
        href: '/guide-concurrency-correction/',
        label: 'Concurrency and correction',
      },
    ],
  },
  {
    date: '2026-09-16',
    title: 'Declared references',
    body: 'A migration column may declare REFERENCES parent(pk) with ON DELETE RESTRICT, CASCADE, or SET NULL. typegen validates the subset, records the reference in the schema IR, and emits the child index. The server enforces the reference once per commit over candidate state, appends CASCADE deletes and SET NULL updates to the same commit, and rejects a violation with sync.reference_violation and structured recovery details. The local replica DDL omits the clause.',
    links: [
      {
        href: '/guide-schema/#declared-references',
        label: 'Declared references',
      },
      {
        href: '/reference-outbox-outcomes/#reference-violations',
        label: 'Reference outcomes',
      },
    ],
  },
  {
    date: '2026-09-13',
    title: 'Cached reads during sync and cooperative imports',
    body: 'Reactive queries read cached snapshots while window registration runs, and additional owners reuse acknowledged windows immediately. Both cores commit SQLite images in chunks of at most 1,024 rows and yield between import and eviction chunks automatically. Interrupted cleanup resumes from durable state. Rust image imports reconcile pending writes under unique constraints without rebuilding the full replica per chunk. Managed FTS projections delete through an indexed identity mapping. Coverage and registration errors remain observable throughout.',
    links: [
      { href: '/concepts-windowing/', label: 'Window ownership and eviction' },
      { href: '/concepts-bootstrap/', label: 'Import chunks and recovery' },
      { href: '/tooling-local-search/', label: 'Search index maintenance' },
    ],
  },
  {
    date: '2026-09-12',
    title: 'Live download and import progress',
    body: 'Both client cores expose live sync progress with per-attempt identities, byte and row counters, and terminal failures. Worker, Tauri, and FFI events deliver updates while sync is running. JavaScript clients provide onProgress and progressSnapshot; React adds useSyncProgress(client), and Rust provides a cloneable observer with subscription guards. SQLite image imports retain their atomic transaction.',
    links: [
      {
        href: '/platform-web-realtime/#sync-progress',
        label: 'JavaScript progress',
      },
      {
        href: '/platform-rust-specifics/#live-progress',
        label: 'Rust progress',
      },
    ],
  },
  {
    date: '2026-09-12',
    title: 'Browser SQLite crash recovery',
    body: 'The persistent browser client corrects the OPFS SAH-pool reserved-lock callback before the first SQL statement, allowing SQLite to roll back interrupted writes on reopen. Bounded startup retries handle transient storage_busy errors while retaining leadership. Seven Chromium cases verify crash recovery within the same browser session, database and FTS integrity, checkpoint recovery, and contention without losing pending writes.',
    links: [
      {
        href: '/platform-web-specifics/#interrupted-writes',
        label: 'Browser crash recovery',
      },
    ],
  },
  {
    date: '2026-09-11',
    title: 'Syncular 0.19.0',
    body: 'The TS and Rust clients write blob dependencies directly with the outbox and keep mutable upload state outside immutable blob rows. They remove stored refcounts, SQLite triggers, startup dependency backfill, cache-hit metadata writes, and reconciliation passes. Two independent paired 500 MB collections reduced upload time by 21.1% and 24.9% in TS and by 9.0% and 6.8% in Rust. Clients reject the 0.18 local blob-table layout and require a fresh local database after upgrading.',
    links: [
      { href: '/concepts-blobs/', label: 'Blob lifecycle' },
      { href: '/benchmarks/', label: 'Benchmark evidence' },
    ],
  },
  {
    date: '2026-09-11',
    title: 'Simplified SQLite blob state',
    body: 'The TS and Rust clients write commit dependencies directly with the outbox and keep mutable upload state outside immutable blob rows. They no longer maintain stored refcounts, blob triggers, startup backfill, or cache-hit metadata. Two independent paired 500 MB collections reduced upload time by 21.1% and 24.9% in TS and by 9.0% and 6.8% in Rust. Older local blob-table layouts fail with sync.schema_mismatch and require a fresh local database.',
    links: [
      { href: '/concepts-blobs/', label: 'Blob lifecycle' },
      { href: '/benchmarks/', label: 'Benchmark protocol' },
    ],
  },
  {
    date: '2026-09-11',
    title: 'Syncular 0.18.0',
    body: 'Blob staging and upload recovery now preserve pending work across storage and transfer failures in both client cores. Fresh downloads reconcile only the downloaded body before cache-cap enforcement; two independent paired collections at 100,000 references reduced 64 KiB download time by 61.6% in TypeScript and 60.1% in Rust. The direct Rust client exposes fetch_blob_bytes as its single blob fetch method. The SSP2 wire protocol and native JSON command remain unchanged.',
    links: [
      { href: '/concepts-blobs/', label: 'Blob lifecycle' },
      { href: '/platform-rust/', label: 'Rust blob API' },
      { href: '/benchmarks/', label: 'Benchmark evidence' },
    ],
  },
  {
    date: '2026-09-11',
    title: 'Targeted blob download reconciliation',
    body: 'After a cache miss, both client cores ask SQLite to count visible references for the downloaded body and update only that cache row before enforcing the size cap. Full reconciliation remains on row changes, purge, revocation, replay, and rebootstrap. Two independent paired collections at 100,000 references reduced 64 KiB fresh-download time by 61.6% in TypeScript and 60.1% in Rust.',
    links: [
      { href: '/concepts-blobs/', label: 'Blob cache behavior' },
      { href: '/benchmarks/', label: 'Blob benchmark controls' },
    ],
  },
  {
    date: '2026-09-11',
    title: 'Owned blob bytes for Rust hosts',
    body: 'Rust hosts call fetch_blob_bytes to receive an owned Vec<u8> after authorization, hash verification, cache insertion, reference retention, and cache-cap work. This is the Rust client’s single blob fetch method. The shared command router encodes bytes only at the JSON boundary used by the C ABI and native bindings.',
    links: [{ href: '/platform-rust/', label: 'Rust blob API' }],
  },
  {
    date: '2026-09-11',
    title: 'Durable blob upload recovery',
    body: 'Both client cores commit a staged body and its upload pin atomically. TypeScript snapshots the exact supplied byte view at call time, so later caller mutation cannot change the staged body or content address. Queued uploads validate their stored length and SHA-256 before transfer, and local storage failures retain the original outbox commit for retry. A durable commit-to-blob index keeps successfully uploaded bodies pinned until every referencing commit reaches a terminal outcome, including after restart, lost acknowledgements, rejection, and scope revocation.',
    links: [{ href: '/concepts-blobs/', label: 'Blob upload lifecycle' }],
  },
  {
    date: '2026-09-08',
    title: 'Syncular 0.17.0',
    body: 'Offline replay performs less repeated storage and pending-row work in both cores. Native transport and blob paths reduce allocation and copying. Repository benchmarks now measure replay, recovery, delivery, reads, and native boundaries. This release also includes resumable D1 migrations, pruning-race resets, and partition-scoped server indexes. Custom storage adapters must implement both cursor-update contracts; existing servers must bump their application schema version and regenerate to rebuild declared indexes.',
    links: [
      { href: '/benchmarks/', label: 'Engine performance and benchmarks' },
      { href: '/server-storage/', label: 'Storage migration guidance' },
    ],
  },
  {
    date: '2026-09-08',
    title: 'TS benchmark sampling profiles',
    body: 'TS socket replay and observation workloads can capture opt-in Bun sampling profiles for each isolated client. Artifacts retain compressed raw call stacks alongside SQL and transport measurements. Explicit start/stop intervals exclude setup and final validation, and profile formatting and compression run outside delivery timers. Public client APIs remain unchanged.',
    links: [{ href: '/benchmarks/', label: 'Sampling profiles' }],
  },
  {
    date: '2026-09-08',
    title: 'Benchmark database metadata for every client',
    body: 'Repository replay, restart, observation, blob, purge and read artifacts record SQLite version and durability for every client, including reopened processes. Server metadata records SQLite configuration or Postgres version and allowlisted durability settings. Metadata queries run outside operation timers, and legacy artifact fields retain their formats.',
    links: [{ href: '/benchmarks/', label: 'Database metadata' }],
  },
  {
    date: '2026-09-08',
    title: 'Native row-ID lookups use existing primary keys',
    body: 'Rust scope lookups, row deletes, and CRDT row reads reuse prepared statements and seek existing primary-key indexes for string, JSON, integer, and boolean keys. Exact text matching remains unchanged, including the text predicate for floating-point keys whose string conversion can round distinct values.',
    links: [{ href: '/benchmarks/', label: 'Native lookup behavior' }],
  },
  {
    date: '2026-09-08',
    title: 'Private native phase diagnostics',
    body: 'Repository socket benchmarks can collect opt-in Rust wall-time and calling-thread CPU phases for replay, observation, and blob download/cache work. Artifacts retain per-client intervals, failed calls, and attempted pending-operation counts. The recorder is absent from normal builds and public diagnostics. SQL counters also cover replay, restart, and commit-boundary workloads.',
    links: [{ href: '/benchmarks/', label: 'Phase boundaries and overhead' }],
  },
  {
    date: '2026-09-08',
    title: 'Incremental native pending-row reconciliation',
    body: 'Incoming Rust commit frames reconcile changed rows and their pending operations when the affected tables have no secondary unique constraints. Other pending rows keep their optimistic values without a full overlay rebuild. Tables with secondary unique constraints retain complete FIFO replay, and every frame keeps its durable revision and rollback boundary.',
    links: [{ href: '/benchmarks/', label: 'Native replay measurements' }],
  },
  {
    date: '2026-09-08',
    title: 'Native incoming transaction boundaries',
    body: 'The Rust client now commits each incoming COMMIT frame and rows-segment block independently, matching the TypeScript client. A later failed frame preserves earlier rows and revisions while leaving the subscription cursor unchanged for retry. Pull and realtime delivery share the same frame transaction, and failed cursor persistence restores the previous subscription state.',
    links: [
      { href: '/benchmarks/', label: 'Transaction parity and measurements' },
    ],
  },
  {
    date: '2026-09-08',
    title: 'Comparable socket observation processes',
    body: 'Fanout and reconnect benchmarks run every TS and Rust client in its own process through one runner. Artifacts record client identity, resources, SQLite durability, and explicit reconnect sync timing. Opt-in Rust SQL counters distinguish statements and commit hooks. Independent fixture and durable outcome checks cover both cores.',
    links: [{ href: '/benchmarks/', label: 'Observation benchmarks' }],
  },
  {
    date: '2026-09-08',
    title: 'Rust engine replay benchmarks',
    body: 'Repository benchmarks can run Rust clients and the real server in one process through a private transport. Replay retains independent readers, durable SQLite, and FIFO commit checks, with direct and shared-command timings. Artifacts distinguish callback work and shared process resources from shipping socket and FFI measurements.',
    links: [{ href: '/benchmarks/', label: 'Performance workloads' }],
  },
  {
    date: '2026-09-08',
    title: 'Atomic realtime cursor persistence',
    body: 'Realtime acknowledgements update the client cursor and activity timestamp in one storage statement, preserving concurrent subscription registration. The update requires the session actor and current partition log epoch and cannot recreate a deleted client record. Custom storage adapters must implement advanceClientCursor.',
    links: [{ href: '/server-storage/', label: 'Storage adapter contract' }],
  },
  {
    date: '2026-09-08',
    title: 'Batched acknowledgements with durable failure recovery',
    body: 'Both client cores persist consecutive successful acknowledgements in one local transaction and publish one revisioned change batch with its final outbox count. Rejections retain their own transaction boundary. Both client cores report client.outcome_persistence_failed when a final outcome cannot commit locally. Failed acknowledgements preserve pending IDs and optimistic state without publishing an uncommitted conflict or rejection. Rust restores its in-memory outbox after a failed revision or commit write. TypeScript conflict callbacks run after local durability, so callback exceptions cannot undo the outcome.',
    links: [
      {
        href: '/concepts-conflicts/',
        label: 'Local outcome persistence failures',
      },
    ],
  },
  {
    date: '2026-09-08',
    title: 'Persistent SQLite performance and diagnostic benchmarks',
    body: 'Bun and Node clients use WAL with FULL durability for persistent SQLite databases. Late callbacks from disconnected realtime connections cannot mutate a replacement or closed client. The repository benchmark runner adds replay, fanout, reconnect, and Rust byte-envelope diagnostics with raw artifacts and isolated Postgres schemas. Postgres diagnostics attribute SQL shapes and awaited local realtime notifications. An explicit WAL I/O profile records whole-attempt PostgreSQL 18 counters and durability settings without resetting statistics or changing configuration. Async benchmark measurements also record pending calls, peak overlap, and starts that overlap an earlier call. A macOS Swift profile measures the shipped query and querySnapshot methods through Foundation and the release FFI, verifying loaded-library provenance. Fixed-schema TS and Rust read workloads compare database, query, and snapshot costs at 1k, 10k, and 100k rows; Rust also measures the shared command router and traces statement counts outside timing. Rust replicas with no pending writes update changed visible rows within the existing transaction. Local Rust appends apply only the new commit to a current overlay; failed outbox or revision writes roll back the durable queue and in-memory state. Native realtime I/O uses socket readiness instead of timed reads sharing a send lock. Native replay, reconnect, fanout, and process-restart diagnostics separate core and command timing. TS and Rust restart workloads share SIGKILL, preserved-identity, FIFO acknowledgement, and independent-reader checks. Mixed-commit workloads verify 499/2/1 and 500/2/1 request boundaries, atomic middle-commit rejection, and later independent writes. TS and Rust blob lifecycle diagnostics measure staging, upload, download, interrupted recovery, and cache hits. TS records per-phase SQL and transport attribution; Rust separates native operations from stdio delivery, parsing, and byte decoding. Native FFI and Tauri diagnostic observers compare typed snapshots before serializing changed evidence, retaining fresh storage observations and capture times. Rust diagnostic storage aggregates reuse compiled SQLite statements while reading current values on every call. C ABI blob and fixed-schema read diagnostics separately measure the exported call, host response copying, deallocation, and JSON parsing. TS and Rust socket replay share isolated writer/reader processes and all-round acknowledgement validation. TS process replay records returned-row counts, SQL shapes, and actual SQLite transaction-control calls. Process-backed workloads retain per-client lifetime CPU and peak memory, including both writers in restart cases. The native command and C ABI envelopes move owned blob results and borrow input parameters, removing payload-sized JSON copies without changing the command format. Native query and snapshot commands also borrow bind parameters and move owned rows into their replies, preserving typed cells and snapshot coverage metadata. Permission-purge diagnostics revoke one project while retaining another, then verify the purge after persistent process reopen in TS and Rust. Both cores refresh downloaded-body reference counts before trimming; Rust counts visible optimistic references. The Rust byte encoder and decoder avoid per-byte formatting and radix parsing while retaining the hexadecimal command format and decoder input/error behavior. Postgres pushes avoid repeating partition initialization after the partition exists. Sequence allocation and commit metadata insertion share one Postgres statement. Each change and its inverted scope entries also share one statement, with consistent JSONB parameter typing. SQLite and D1 server row writes remove exact old scope entries through existing primary keys.',
    links: [
      {
        href: '/benchmarks/',
        label: 'Benchmark workloads and storage behavior',
      },
      { href: '/server-storage/', label: 'Postgres partition locking' },
    ],
  },
  {
    date: '2026-09-05',
    title: 'D1 schema upgrades resume across requests',
    body: 'D1ServerStorage.migrateSchema limits statements per invocation and saves row-rewrite progress. Interrupted upgrades resume with the same schema, and competing requests cannot apply the same batch twice. The storage rejects row reads and transaction commits until migration finishes. Run migration requests before admitting sync traffic; ensureSchema reports when another invocation is needed.',
    links: [
      {
        href: '/server-workers/#schema-migration',
        label: 'D1 migration setup',
      },
    ],
  },
  {
    date: '2026-09-05',
    title: 'Concurrent pull recovery and partition-scoped server indexes',
    body: 'Pulls reset before emitting an active section when pruning crosses their commit-window read. Realtime notifications that break sequence trigger catch-up, and acknowledgment persistence preserves concurrent subscription updates. Declared server indexes include the partition column; existing databases require an application schema-version bump to rebuild them. Table retirement removes stale blob references. Includes focused contributions from Chase Pursley in PR #47.',
    links: [
      {
        href: '/server-storage-reference/#concurrent-pulls-during-pruning',
        label: 'Storage upgrade instructions',
      },
    ],
  },
  {
    date: '2026-09-05',
    title: 'Generated Rust decoder compatibility',
    body: 'Typegen emits byte decoders that pass Rust 1.98 Clippy while retaining strict envelope validation. Regenerate Rust query modules with typegen 0.16.1 to receive the updated helper.',
    links: [{ href: '/tooling-queries/', label: 'Generated queries' }],
  },
  {
    date: '2026-09-05',
    title: 'Canonical client snapshots and bounded sync work',
    body: 'React mutation callbacks now use onEnqueued for durable local acceptance. Client state reads use statusSnapshot across direct, worker, and native hosts; getter normalization and individual state commands are removed. Outbox status reads avoid decoding pending bodies, request encoding reads bounded pages, and concurrent SQLite bootstrap misses share one batched image build. Custom image builders must accept rowBatches and return a promise.',
    links: [
      { href: '/platform-react/', label: 'Mutation callback migration' },
      {
        href: '/platform-web-reads-writes/#reading-local-state',
        label: 'Client snapshot migration',
      },
      { href: '/server-storage/', label: 'Image builder migration' },
    ],
  },
  {
    date: '2026-09-05',
    title: 'Query isolation, FIFO batching, and observation ordering',
    body: 'Generated relation plans bind every registered query table occurrence to its authenticated partition. Existing query modules require regeneration. Outbox request batches preserve commit creation order when the next commit exceeds the remaining operation budget, including retries and restarts. Unexpected validator and CRDT failures expose static public messages. Presence and shared status, conflict, and outcome observations discard stale asynchronous results. Commit-log pruning atomically advances the horizon and deletes history with restore-epoch fencing; custom storage adapters require the updated pruning contract and active-cursor aggregate. Inactive reactive observations release their cached rows after a microtask and leave change dispatch immediately.',
    links: [
      { href: '/guide-remote-operations/', label: 'Remote query regeneration' },
      { href: '/concepts-conflicts/', label: 'Outbox ordering' },
      { href: '/server-storage/', label: 'Storage adapter migration' },
    ],
  },
  {
    date: '2026-09-05',
    title: 'Existing-project schema setup',
    body: 'The schema guide documents installing typegen, initializing schema inputs, and generating the client schema inside an existing app. The Tauri guide starts with a framework-independent client and introduces React bindings as an optional step.',
    links: [
      {
        href: '/add-to-existing-app/',
        label: 'Existing-project setup',
      },
      { href: '/platform-tauri/', label: 'Tauri' },
    ],
  },
  {
    date: '2026-08-09',
    title: 'Hosted demo repair and graphical console',
    body: 'The hosted two-pane demo seeds through the epoch-aware server helper and opens the existing graphical SyncularAdmin console against its embedded server worker. The console reads horizon status, metrics, store stats, clients, commits, rows, scope activity, and events without sending demo data to a remote server.',
    links: [{ href: '/demos/', label: 'Live demos' }],
  },
  {
    date: '2026-08-08',
    title: 'Restore fencing and host lifecycle controls',
    body: 'Wire version 2 fences restored partition timelines with log epochs while preserving each client outbox. The client package adds a shared sync scheduler and UTC month-window helpers. Native bindings add runtime header rotation and connectivity adapters. The server adds an authenticated partition registry, and typegen publishes a diagnostic remedy catalog.',
    links: [
      {
        href: '/server-operations/#backup-and-restore',
        label: 'Backup and restore',
      },
      { href: '/guide-server-clients/', label: 'Server-side sync clients' },
      { href: '/concepts-windowing/', label: 'Windowed sync' },
      { href: '/syql/', label: 'SYQL language' },
    ],
  },
  {
    date: '2026-08-08',
    title: 'Docs restructure',
    body: 'One example domain per audience across the site, a dependency-ordered concepts arc, template-locked platform pages, and new pages for subscriptions and the outbox, schema upgrades, partitions, realtime tickets, encryption keys, and the CLI.',
    links: [
      { href: '/concepts-subscriptions/', label: 'Subscriptions & the outbox' },
      { href: '/concepts-schema-upgrades/', label: 'Schema upgrades' },
      { href: '/server-partitions/', label: 'Partitions & multi-tenancy' },
    ],
  },
  {
    date: '2026-08-08',
    title: 'Server-side sync clients on built-in SQLite',
    body: 'SyncClient runs in a CLI, background worker, or long-running service. The SQLite export selects built-in node:sqlite or bun:sqlite, and the server storage package uses the same runtime-selected import.',
    links: [
      { href: '/guide-server-clients/', label: 'Server-side sync clients' },
      { href: '/server-storage/', label: 'Storage backends' },
    ],
  },
  {
    date: '2026-08-07',
    title: 'Remote server operations',
    body: 'SyncRemoteClient is the database-less client for ordinary commits, registered authoritative queries, server-authoritative commands, and live query snapshots, for jobs, webhooks, and machine-to-machine integrations.',
    links: [
      { href: '/guide-remote-operations/', label: 'Remote server operations' },
    ],
  },
  {
    date: '2026-08-07',
    title: 'Durable server reactions',
    body: 'Reactions run application work (email, webhooks, projections) after the server accepts a commit: a planner records bounded JSON inside the authoritative transaction, and a runner delivers it at least once outside it.',
    links: [{ href: '/server-reactions/', label: 'Durable reactions' }],
  },
  {
    date: '2026-08-07',
    title: 'Domain actions and event rows',
    body: 'A documented pattern for recording why state changed: update the affected domain rows and insert one immutable event row in the same mutate() call.',
    links: [
      { href: '/guide-domain-events/', label: 'Domain actions & event rows' },
    ],
  },
  {
    date: '2026-08-03',
    title: 'Storage persistence status',
    body: 'The browser client exposes whether persistent storage has been granted, so an app can request persistence and warn about eviction risk at startup.',
    links: [{ href: '/platform-web/', label: 'Web (browser)' }],
  },
  {
    date: '2026-07-20',
    title: 'Supervised realtime lifecycle',
    body: 'The client core owns the WebSocket loop end to end: reconnects, backoff, and resubscription run inside the sync engine and surface as observable connection state.',
    links: [{ href: '/concepts-realtime/', label: 'Realtime & the WS loop' }],
  },
  {
    date: '2026-07-19',
    title: 'SYQL playground',
    body: 'A browser playground compiles editable SYQL with the same parser, semantic analysis, and lowerer as typegen, and shows the physical SQLite plan, typed inputs, dependencies, and coverage.',
    links: [{ href: '/playground/', label: 'SYQL playground' }],
  },
  {
    date: '2026-07-19',
    title: 'Safe local rebootstrap',
    body: 'A client can discard its local replica and rebuild it from a fresh server bootstrap in one guarded operation.',
    links: [{ href: '/concepts-bootstrap/', label: 'Bootstrap & segments' }],
  },
  {
    date: '2026-07-18',
    title: 'Locked migration history',
    body: 'Typegen records deployed migrations in a compact immutable lock and rejects regenerated output that rewrites history.',
    links: [{ href: '/guide-schema/', label: 'Schema & typegen' }],
  },
  {
    date: '2026-07-18',
    title: 'Rust named-query target',
    body: 'Named queries generate typed Rust functions, joining the TypeScript, Swift, Kotlin, and Dart targets.',
    links: [
      { href: '/tooling-queries/', label: 'Named queries' },
      { href: '/platform-rust/', label: 'Rust' },
    ],
  },
  {
    date: '2026-07-17',
    title: 'Authorized local purge',
    body: 'purgeLocalData() removes synced rows and unsafe pending writes after the application has validated a server-side device, membership, or key revocation.',
    links: [
      { href: '/concepts-local-data-purge/', label: 'Authorized local purge' },
    ],
  },
  {
    date: '2026-07-16',
    title: 'Local full-text search',
    body: 'Typegen can maintain an FTS5 projection beside a synced table, so every client gets full-text search that works offline.',
    links: [
      { href: '/tooling-local-search/', label: 'Local full-text search' },
    ],
  },
  {
    date: '2026-07-15',
    title: 'Durable commit outcomes',
    body: 'The server validates whole commits atomically and stores their outcomes, so a retried push returns the original result and rejections carry structured recovery metadata.',
    links: [
      { href: '/concepts-commits/', label: 'Commits, cursors, idempotency' },
    ],
  },
  {
    date: '2026-07-14',
    title: 'SYQL',
    body: 'A checked query language for named, typed, reactive reads: SQLite plus a small amount of sugar for optional filters, reusable predicates, finite sort choices, bounded limits, and synchronization coverage.',
    links: [{ href: '/syql/', label: 'SYQL language' }],
  },
  {
    date: '2026-07-14',
    title: 'One codebase, web and desktop',
    body: 'The Tauri template scaffolds one React tree that runs over the browser worker on the web and a native Rust core on desktop.',
    links: [{ href: '/platform-tauri/', label: 'Tauri' }],
  },
  {
    date: '2026-07-07',
    title: 'Named queries',
    body: '.sql and .syql files compile to typed query functions, with a formatter, a VS Code grammar, and a language server.',
    links: [{ href: '/tooling-queries/', label: 'Named queries' }],
  },
  {
    date: '2026-07-06',
    title: 'Relational server storage',
    body: 'Server storage lays every synced table out as a real relational table per app, so operators can inspect and index data with plain SQL.',
    links: [{ href: '/server-storage/', label: 'Storage backends' }],
  },
  {
    date: '2026-07-05',
    title: 'Client-side encryption',
    body: 'Designated columns encrypt on the client before upload, symmetric and asymmetric, implemented in both cores with one wire format.',
    links: [{ href: '/concepts-encryption/', label: 'Client-side encryption' }],
  },
  {
    date: '2026-07-05',
    title: 'CRDT columns',
    body: 'A column can be declared CRDT: concurrent edits merge on the server through Yjs-compatible documents supported by both cores.',
    links: [{ href: '/concepts-crdt/', label: 'CRDT columns' }],
  },
  {
    date: '2026-07-05',
    title: 'Blobs',
    body: 'File attachments are content-addressed blobs with presigned upload and download, stored on S3 or R2 with orphan garbage collection.',
    links: [{ href: '/concepts-blobs/', label: 'Blobs' }],
  },
  {
    date: '2026-07-05',
    title: 'Write-validation hooks',
    body: 'The server runs application business rules over every pushed commit before it is accepted.',
    links: [{ href: '/guide-server/', label: 'Server setup' }],
  },
  {
    date: '2026-07-05',
    title: 'Test kit',
    body: '@syncular/testkit stands up a whole backend and N real clients in memory, as plain function calls, so app tests assert what users actually see.',
    links: [{ href: '/tooling-testing/', label: 'Testing your app' }],
  },
  {
    date: '2026-07-04',
    title: 'Windowed sync',
    body: 'A client can hold a partial local replica (the hot projects, the recent months) with per-unit completeness reporting, while the server keeps the full history.',
    links: [{ href: '/concepts-windowing/', label: 'Windowed sync' }],
  },
  {
    date: '2026-07-04',
    title: 'Native platform bindings',
    body: 'Swift, Kotlin, Flutter, React Native, and Tauri bindings run over the Rust core, with generated schema and query code for each language.',
    links: [
      { href: '/platform-swift/', label: 'Swift' },
      { href: '/platform-kotlin/', label: 'Kotlin' },
      { href: '/platform-flutter/', label: 'Flutter' },
      { href: '/platform-react-native/', label: 'React Native' },
      { href: '/platform-tauri/', label: 'Tauri' },
    ],
  },
  {
    date: '2026-07-03',
    title: 'Cloudflare Workers server',
    body: "The sync server runs on Cloudflare's edge: D1 for storage, R2 for segment and blob bytes, and one Durable Object per partition for push serialization and realtime.",
    links: [{ href: '/server-workers/', label: 'Cloudflare Workers' }],
  },
  {
    date: '2026-07-03',
    title: 'Persistent browser client',
    body: 'The whole client core runs in a Web Worker on SQLite (WASM) over OPFS, and multiple tabs share one core and one socket through a leader tab.',
    links: [{ href: '/platform-web/', label: 'Web (browser)' }],
  },
  {
    date: '2026-07-03',
    title: 'React bindings',
    body: 'One hook surface with fine-grained live queries over the browser worker, the direct TypeScript core, the Tauri bridge, and the React Native bridge.',
    links: [{ href: '/platform-react/', label: 'React' }],
  },
  {
    date: '2026-07-03',
    title: 'Postgres storage',
    body: 'Postgres server storage with LISTEN/NOTIFY realtime fanout.',
    links: [{ href: '/server-storage/', label: 'Storage backends' }],
  },
  {
    date: '2026-07-03',
    title: 'Two cores, one conformance catalog',
    body: 'The Rust client core passes the same conformance catalog as the TypeScript core; golden vectors and shared scenarios hold both to SPEC.md.',
    links: [
      {
        href: '/reference/#protocol--conformance',
        label: 'Protocol & conformance',
      },
    ],
  },
];
