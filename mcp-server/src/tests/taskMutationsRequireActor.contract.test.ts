/**
 * REQUIRE_ACTOR covers EVERY mutating task op, in BOTH actor-mode resolvers.
 * Measured defect: with MANDREL_SESSION_REQUIRE_ACTOR=true a caller with
 * no X-Actor-ID could still task_claim, because the requirement lived only in the
 * ACTION_TOOLS gate (context_store, task_create, decision_record) and claim/renew/release/
 * update were never in it. The set is now derived from the op registry.
 *
 * POPULATION: all `Task Management` ops with effect 'write', enumerated from OP_REGISTRY and
 * cross-checked against a hand-written list so a new write op forces a conscious decision.
 * Reads (task_list, task_details, task_progress_summary) stay allowed without an actor.
 * DB: the disposable CI database. NEVER prod.
 */
import { describe, test, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { patternEmbedding } from './helpers/embedGeometry.js';

vi.unmock('crypto');
vi.unmock('node:crypto');
vi.mock('../services/embedding.js', () => ({
  embeddingService: { generateEmbedding: vi.fn(async () => ({ embedding: patternEmbedding() })) },
}));

import { db } from '../config/database.js';
import { ACTOR_REQUIRED_TASK_OPS } from '../routes/index.js';
import { routeExecutor } from './helpers/routeExecutorServiceCall.js';
import { SESSION_CONFIG } from '../config/sessionConfig.js';
import { TASK_CLAIM_CONFIG } from '../config/claimConfig.js';
import { OP_REGISTRY } from '../config/opRegistry.js';

const STAMP = Date.now();
let projectId: string;
const SAVED = { requireActor: SESSION_CONFIG.requireActor, resolverMode: SESSION_CONFIG.resolverMode };
const SAVED_CLAIM = { ...TASK_CLAIM_CONFIG };

const EXPECTED_MUTATING = [
  'attachment_delete', 'attachment_put', 'cancel_task', 'task_bulk_update', 'task_claim', 'task_create', 'task_delete',
  'task_release', 'task_renew', 'task_restore', 'task_update',
];
const READS = ['task_list', 'task_details', 'task_progress_summary'];
const MODES = ['actor', 'connection'] as const;

afterEach(() => {
  SESSION_CONFIG.requireActor = SAVED.requireActor;
  SESSION_CONFIG.resolverMode = SAVED.resolverMode;
});
beforeAll(async () => {
  Object.assign(TASK_CLAIM_CONFIG, SAVED_CLAIM, { enabled: true });
  projectId = (await db.query(
    `INSERT INTO projects (name, description) VALUES ($1,'task mutations require actor') RETURNING id`,
    [`QA-TaskReqActor-${STAMP}`])).rows[0].id;
});
afterAll(async () => {
  Object.assign(TASK_CLAIM_CONFIG, SAVED_CLAIM);
  await db.query('DELETE FROM tasks WHERE project_id = $1', [projectId]);
  await db.query('DELETE FROM sessions WHERE project_id = $1', [projectId]);
  await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
  await db.end();
});

async function makeTask(title: string): Promise<string> {
  return (await db.query(
    `INSERT INTO tasks (project_id, title, type, priority, status, progress)
     VALUES ($1,$2,'general','medium','todo',10) RETURNING id`, [projectId, title])).rows[0].id;
}
const row = async (id: string) =>
  (await db.query(`SELECT status, claim_id::text AS claim_id FROM tasks WHERE id=$1`, [id])).rows[0];
const isRefusal = (r: any) =>
  r?.isError === true && String(r?.content?.[0]?.text ?? '').includes('X-Actor-ID');

describe('enumeration — the guarded population is the registry\'s task write ops', () => {
  test('exactly the expected mutating ops; no read op is guarded', () => {
    expect([...ACTOR_REQUIRED_TASK_OPS].sort()).toEqual(EXPECTED_MUTATING);
    const regWrites = OP_REGISTRY.filter((o) => o.category === 'Task Management' && o.effect === 'write').map((o) => o.opId).sort();
    expect(regWrites).toEqual(EXPECTED_MUTATING);
    for (const r of READS) expect(ACTOR_REQUIRED_TASK_OPS.has(r)).toBe(false);
  });
});

for (const mode of MODES) {
  describe(`REQUIRE_ACTOR on, resolver mode '${mode}'`, () => {
    test('anonymous task_claim is refused with the named error and the task stays unclaimed', async () => {
      SESSION_CONFIG.requireActor = true; SESSION_CONFIG.resolverMode = mode;
      const t = await makeTask(`claim-anon-${mode}`);
      const r = await routeExecutor('task_claim', { projectId, taskId: t }, { connectionId: `c-${mode}-${STAMP}` });
      expect(isRefusal(r)).toBe(true);
      expect((await row(t)).claim_id).toBeNull();
    });

    test('the same caller WITH an actor can claim', async () => {
      SESSION_CONFIG.requireActor = true; SESSION_CONFIG.resolverMode = mode;
      const t = await makeTask(`claim-actor-${mode}`);
      const r: any = await routeExecutor('task_claim', { projectId, taskId: t }, { connectionId: `c-${mode}-${STAMP}`, actor: 'coordinator' });
      expect(r?.isError).not.toBe(true);
      expect((await row(t)).claim_id).not.toBeNull();
    });

    test('every other mutating op is refused anonymously (renew, release, update, create, ...)', async () => {
      SESSION_CONFIG.requireActor = true; SESSION_CONFIG.resolverMode = mode;
      const t = await makeTask(`mut-${mode}`);
      const ctx = { connectionId: `m-${mode}-${STAMP}` };
      const args: Record<string, any> = {
        task_create: { projectId, title: 'should not exist' },
        task_update: { projectId, taskId: t, status: 'in_progress' },
        task_bulk_update: { projectId, task_ids: [t], status: 'in_progress' },
        task_delete: { projectId, taskId: t },
        cancel_task: { projectId, taskId: t },
        task_restore: { projectId, taskId: t },
        task_claim: { projectId, taskId: t },
        task_renew: { projectId, taskId: t, claimId: '00000000-0000-4000-8000-000000000000' },
        task_release: { projectId, taskId: t, claimId: '00000000-0000-4000-8000-000000000000' },
        attachment_put: { projectId, taskId: t, filename: 'a.txt', mime: 'text/plain', bytes: 'aGk=' },
        attachment_delete: { projectId, attachmentId: '00000000-0000-4000-8000-000000000000' },
      };
      expect(Object.keys(args).sort()).toEqual(EXPECTED_MUTATING);
      for (const op of EXPECTED_MUTATING) {
        const r = await routeExecutor(op, args[op], ctx);
        expect(isRefusal(r), `${op} must be refused without an actor`).toBe(true);
      }
      expect((await row(t)).status).toBe('todo');
      const n = (await db.query(`SELECT count(*)::int n FROM tasks WHERE project_id=$1 AND title='should not exist'`, [projectId])).rows[0].n;
      expect(n).toBe(0);
    });

    test('reads stay allowed without an actor', async () => {
      SESSION_CONFIG.requireActor = true; SESSION_CONFIG.resolverMode = mode;
      const t = await makeTask(`read-${mode}`);
      const ctx = { connectionId: `r-${mode}-${STAMP}` };
      for (const [op, a] of [['task_list', { projectId }], ['task_details', { projectId, taskId: t }]] as const) {
        const r: any = await routeExecutor(op, a as any, ctx);
        expect(r?.isError, op).not.toBe(true);
      }
    });

    test('REQUIRE_ACTOR unset: anonymous claim behaves as before (succeeds)', async () => {
      SESSION_CONFIG.requireActor = false; SESSION_CONFIG.resolverMode = mode;
      const t = await makeTask(`off-${mode}`);
      const r: any = await routeExecutor('task_claim', { projectId, taskId: t }, { connectionId: `o-${mode}-${STAMP}` });
      expect(r?.isError).not.toBe(true);
      expect((await row(t)).claim_id).not.toBeNull();
    });
  });
}
