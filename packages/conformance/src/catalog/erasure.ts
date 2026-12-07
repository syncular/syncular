/**
 * Scope-value erasure (SPEC.md §4.6.1): the erased rows leave every client
 * through ordinary deletes, a fresh bootstrap finds nothing of the binding,
 * and an incremental pull from before the erasure carries no payload of it.
 */
import { check, checkEqual } from '../checks';
import { task } from '../fixture';
import { rawPull, responseLive } from '../raw';
import type { Scenario } from '../scenario';
import { seedTasks, syncFails, syncIdle } from './util';

const BOTH = { project_id: ['p1', 'p2'] } as const;

export const erasureScenarios: readonly Scenario[] = [
  {
    name: 'erasure/scope-value-leaves-clients-bootstrap-and-log',
    specRefs: ['§4.6.1', '§4.5', '§4.7'],
    requires: ['erasure'],
    async run(ctx) {
      const a = await ctx.newClient({
        actorId: 'actor-a',
        clientId: 'client-a',
        allowed: BOTH,
      });
      await a.api.subscribeMany([{ project_id: 'p1' }, { project_id: 'p2' }]);
      await syncIdle(a);
      await seedTasks(ctx, [
        task('t1', 'p1', 'personal'),
        task('t2', 'p1', 'personal too'),
        task('t3', 'p2', 'kept'),
      ]);
      await syncIdle(a);
      checkEqual(
        (await a.api.readRows('tasks')).map((row) => row.rowId),
        ['t1', 't2', 't3'],
        'the client holds both bindings before the erasure',
      );

      // One row per erasure commit: the binding leaves in two commits.
      await ctx.server.eraseScopeValue!('project_id', 'p1', 1);

      await syncIdle(a);
      checkEqual(
        (await a.api.readRows('tasks')).map((row) => row.rowId),
        ['t3'],
        'the erasure deletes reached the client that held the rows',
      );
      checkEqual(
        (await ctx.server.readRows('tasks')).map((row) => row.rowId),
        ['t3'],
        'the server keeps only the other binding',
      );

      const b = await ctx.newClient({
        actorId: 'actor-b',
        clientId: 'client-b',
        allowed: BOTH,
      });
      await b.api.subscribeMany([{ project_id: 'p1' }, { project_id: 'p2' }]);
      await syncIdle(b);
      checkEqual(
        (await b.api.readRows('tasks')).map((row) => row.rowId),
        ['t3'],
        'a fresh bootstrap finds nothing of the erased binding',
      );

      // An incremental pull from before the seed reads the log itself.
      await ctx.server.setAllowedScopes('raw-actor', BOTH);
      const pull = await ctx.rawSync(
        'raw-actor',
        [...rawPull([{ scopes: { project_id: 'p1' }, cursor: 0 }])],
        { clientId: 'raw-client' },
      );
      check(pull.ok, 'incremental pull succeeded');
      if (!pull.ok) return;
      const changes = responseLive(pull.message).commits.flatMap(
        (commit) => commit.changes,
      );
      checkEqual(
        changes.map((change) => `${change.op}:${change.rowId}`).sort(),
        ['delete:t1', 'delete:t2'],
        'the log of the binding holds the erasure deletes and no payload',
      );
    },
  },
  {
    name: 'erasure/replayed-conflict-has-no-server-row',
    specRefs: ['§4.6.1', '§6.3'],
    requires: ['erasure'],
    async run(ctx) {
      const a = await ctx.newClient({
        actorId: 'actor-a',
        clientId: 'client-a',
        allowed: BOTH,
      });
      await seedTasks(ctx, [task('t1', 'p1', 'personal')]);
      await a.api.subscribe({ project_id: 'p1' });
      await syncIdle(a);
      await seedTasks(ctx, [task('t1', 'p1', 'new server value')]);
      const stale = await a.api.patch(
        'tasks',
        't1',
        { title: 'stale edit' },
        1,
      );
      a.faults.dropNextResponses = 1;
      await syncFails(
        a,
        'transport.lost',
        'the original conflict response is lost',
      );

      await ctx.server.eraseScopeValue!('project_id', 'p1', 1);
      await syncIdle(a);
      const conflict = (await a.api.conflicts()).find(
        (value) => value.clientCommitId === stale,
      );
      checkEqual(
        conflict?.serverRow,
        {},
        'the replay preserves the conflict without the erased row',
      );
      checkEqual(
        await a.api.pendingCommitIds(),
        [],
        'the conflict settles the pending commit',
      );
    },
  },
];
