/**
 * WORKED-HERE EDGES — an earlier task (part 1 of 2 of an earlier change).
 *
 * A meaningful update made from a DECLARED branch position mints ONE `worked_on` edge
 * record → spine; a repeat update appends to that edge's metadata `changes`; membership
 * never moves. NO edge for: a tag-only / title-only / same-value update, an auto-opened
 * position, a system actor from the config list, a record already a member of the branch.
 *
 * Driven through the FULL public path (validate → routeExecutor) against the disposable
 * migrated DB. Embeddings mocked to zeros.
 */
import { describe, test, expect, afterAll, vi } from 'vitest';
import { zeroEmbedding } from './helpers/embedGeometry.js';

vi.mock('../services/embedding.js', () => ({
  embeddingService: {
    generateEmbedding: vi.fn(async () => ({ embedding: zeroEmbedding(), model: 'stub' })),
  },
}));

import { db } from '../config/database.js';
import { routeExecutor } from './helpers/routeExecutorWithCall.js';
import { validateToolArguments } from '../middleware/validation.js';
import { EDGE_TYPES } from '../config/edgeTypes.js';
import { OUTCOME_OUT_EDGE_TYPES } from '../services/trust.js';
import {
  WORKED_ON_CONFIG,
  WORKED_ON_MEANINGFUL_FIELDS,
} from '../config/workedOnConfig.js';
import { describeMeaningfulChanges, isWorkedOnSystemActor } from '../services/workedOn.js';

const STAMP = Date.now();
const projectIds: string[] = [];

// The position key includes the ambient ACTOR (positionKeyConfig), so every call a case makes
// as the same caller must carry the same actor — default 'coordinator'.
// A connection's switch is keyed under the actor that made it, so each (connection, actor) pair
// switches to the connection's project the first time it is used.
const connProject = new Map<string, string>();
const switched = new Set<string>();
async function viaTool(toolName: string, rawArgs: any, conn: string, actor: string = 'coordinator'): Promise<any> {
  const validated = validateToolArguments(toolName, rawArgs);
  const pair = `${conn}|${actor}`;
  if (!switched.has(pair) && connProject.has(conn)) {
    switched.add(pair);
    await routeExecutor('project_switch', { project: connProject.get(conn) }, { connectionId: conn, actor });
  }
  return routeExecutor(toolName, validated, { connectionId: conn, actor });
}

async function freshCase(label: string) {
  const projectId = (
    await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'worked_on fixture') RETURNING id`, [
      `wo-${label}-${STAMP}`,
    ])
  ).rows[0].id;
  projectIds.push(projectId);
  const mk = async (suffix: string) => {
    const conn = `wo-conn-${label}-${suffix}-${STAMP}`;
    connProject.set(conn, projectId);
    return conn;
  };
  return { projectId, worker: await mk('worker'), other: await mk('other') };
}

const id8 = (u: string) => u.replace(/-/g, '').slice(0, 8);
const makeTask = async (conn: string, title: string): Promise<string> =>
  (await viaTool('task_create', { title, type: 'feature' }, conn)).structuredContent.task.id;

async function workedOnEdges(fromId: string, toId?: string) {
  return (
    await db.query(
      `SELECT id, to_id, created_by, metadata FROM links
        WHERE from_id = $1 AND edge_type = 'worked_on' AND ($2::uuid IS NULL OR to_id = $2)`,
      [fromId, toId ?? null]
    )
  ).rows;
}
const memberships = async (recordId: string) =>
  (await db.query(`SELECT spine_id FROM branch_memberships WHERE record_id = $1 ORDER BY spine_id`, [recordId])).rows.map(
    (r) => r.spine_id
  );

afterAll(async () => {
  for (const pid of projectIds) {
    try {
      await db.query('DELETE FROM links WHERE project_id = $1', [pid]);
      await db.query('DELETE FROM branch_memberships WHERE project_id = $1', [pid]);
      await db.query('DELETE FROM branch_positions WHERE project_id = $1', [pid]);
      await db.query('DELETE FROM contexts WHERE project_id = $1', [pid]);
      await db.query('DELETE FROM technical_decisions WHERE project_id = $1', [pid]);
      await db.query('DELETE FROM tasks WHERE project_id = $1', [pid]);
      await db.query('DELETE FROM sessions WHERE project_id = $1', [pid]);
      await db.query('DELETE FROM projects WHERE id = $1', [pid]);
    } catch {
      /* best-effort fixture teardown */
    }
  }
});

describe('vocabulary (DONE WHEN 1)', () => {
  test('worked_on is in EDGE_TYPES and the DB CHECK accepts it; it is not an outcome edge', async () => {
    expect(EDGE_TYPES).toContain('worked_on');
    const def = (
      await db.query(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'links_edge_type_check'`)
    ).rows[0].d as string;
    expect(def).toContain("'worked_on'");
    expect(OUTCOME_OUT_EDGE_TYPES as readonly string[]).not.toContain('worked_on');
  });

  test('the meaningful-field / system-actor / cap lists come from the ONE named config', () => {
    expect(WORKED_ON_MEANINGFUL_FIELDS.task.change).toEqual(['status', 'stage']);
    expect(WORKED_ON_CONFIG.systemActors).toEqual(expect.arrayContaining(['picker', 'merge-actor', 'tick']));
    expect(WORKED_ON_CONFIG.maxChanges).toBeGreaterThan(0);
    expect(isWorkedOnSystemActor('tick')).toBe(true);
    expect(isWorkedOnSystemActor('coordinator')).toBe(false);
  });

  test('describeMeaningfulChanges: pure rules per record type', () => {
    expect(describeMeaningfulChanges('task', { status: 'todo' }, { status: 'completed' })).toEqual(['status todo->completed']);
    expect(describeMeaningfulChanges('task', { status: 'todo' }, { status: 'todo' })).toEqual([]);
    expect(describeMeaningfulChanges('task', {}, { tags: ['x'], title: 't', description: 'd', metadata: { a: 1 } })).toEqual([]);
    expect(describeMeaningfulChanges('task', {}, { notes: 'did a thing' })).toEqual(['note added']);
    expect(describeMeaningfulChanges('decision', { answerStatus: 'open' }, { answerStatus: 'decided' })).toEqual(['answered']);
    expect(describeMeaningfulChanges('decision', { outcomeStatus: 'unknown' }, { outcomeStatus: 'successful' })).toEqual([
      'outcomeStatus unknown->successful',
    ]);
    expect(describeMeaningfulChanges('context', {}, { content: 'new' })).toEqual(['content edited']);
    expect(describeMeaningfulChanges('context', {}, { tags: ['a'] })).toEqual([]);
  });
});

describe('minting (DONE WHEN 2)', () => {
  test('record homed on ANOTHER branch: one edge record→spine; repeat appends; membership unchanged; response names the edge', async () => {
    const { worker, other } = await freshCase('home');
    const home = await makeTask(other, 'home branch');
    await viaTool('branch_open', { id: id8(home) }, other);
    const rec = await makeTask(other, 'record homed on H'); // member of H
    expect(await memberships(rec)).toEqual([home]);

    const spine = await makeTask(worker, 'worker spine');
    await viaTool('branch_open', { id: id8(spine) }, worker);

    const r1 = await viaTool('task_update', { taskId: id8(rec), status: 'in_progress' }, worker, 'coordinator');
    const wo1 = r1.structuredContent.positional.workedOn;
    expect(wo1.status).toBe('minted');
    expect(wo1.toId).toBe(spine);
    expect(wo1.edgeType).toBe('worked_on');
    const edges = await workedOnEdges(rec);
    expect(edges).toHaveLength(1);
    expect(edges[0].to_id).toBe(spine);
    expect(wo1.edgeId).toBe(edges[0].id);
    expect(edges[0].metadata.changes).toHaveLength(1);
    expect(edges[0].metadata.changes[0]).toMatchObject({ actor: 'coordinator', what: 'status todo->in_progress' });
    expect(await memberships(rec)).toEqual([home]);
    expect(r1.content[0].text).toContain('worked_on: minted');

    // a SECOND meaningful update: no new edge, changes appended
    const r2 = await viaTool('task_update', { taskId: id8(rec), status: 'completed' }, worker, 'coordinator');
    expect(r2.structuredContent.positional.workedOn.status).toBe('existing');
    const after = await workedOnEdges(rec);
    expect(after).toHaveLength(1);
    expect(after[0].id).toBe(edges[0].id);
    expect(after[0].metadata.changes.map((c: any) => c.what)).toEqual([
      'status todo->in_progress',
      'status in_progress->completed',
    ]);
    expect(await memberships(rec)).toEqual([home]);
  });

  test('record homed on NO branch, via a note; decision answered/status; context content edit', async () => {
    const { worker, other, projectId } = await freshCase('kinds');
    const spine = await makeTask(worker, 'worker spine');
    await viaTool('branch_open', { id: id8(spine) }, worker);

    const t = await makeTask(other, 'homeless task');
    const rt = await viaTool('task_update', { taskId: id8(t), notes: 'triaged' }, worker, 'coordinator');
    expect(rt.structuredContent.positional.workedOn.status).toBe('minted');
    expect((await workedOnEdges(t))[0].metadata.changes[0].what).toBe('note added');

    const d = (
      await viaTool(
        'decision_record',
        { decisionType: 'architecture', title: 'to answer', description: 'd', rationale: 'r', impactLevel: 'low' },
        other
      )
    ).structuredContent.decision.id;
    const rd = await viaTool('decision_update', { decisionId: id8(d), outcomeStatus: 'successful' }, worker, 'coordinator');
    expect(rd.structuredContent.positional.workedOn.status).toBe('minted');
    expect(rd.structuredContent.positional.workedOn.toId).toBe(spine);
    expect((await workedOnEdges(d))).toHaveLength(1);

    // answered: open -> decided
    const open = (
      await db.query(
        `INSERT INTO technical_decisions (project_id, decision_type, title, description, rationale, impact_level, answer_status, question, options)
         VALUES ($1,'architecture','open q','d','r','low','open','which?',$2::jsonb) RETURNING id`,
        [
          projectId,
          JSON.stringify([
            { label: 'a', pros: ['p'], cons: ['c'] },
            { label: 'b', pros: ['p'], cons: ['c'] },
          ]),
        ]
      )
    ).rows[0].id;
    const ra = await viaTool('decision_update', { decisionId: id8(open), answerStatus: 'decided' }, worker, 'coordinator');
    expect(ra.structuredContent.positional.workedOn.status).toBe('minted');
    expect((await workedOnEdges(open))[0].metadata.changes[0].what).toBe('answered');

    const c = (await viaTool('context_store', { content: 'orig', type: 'note' }, other)).structuredContent.context.id;
    const rc = await viaTool('context_update', { contextId: id8(c), content: 'edited' }, worker, 'coordinator');
    expect(rc.structuredContent.positional.workedOn.status).toBe('minted');
    expect((await workedOnEdges(c))[0].metadata.changes[0].what).toBe('content edited');
  });

  test('changes list is capped by config (oldest dropped)', async () => {
    const { worker, other } = await freshCase('cap');
    const spine = await makeTask(worker, 'spine');
    await viaTool('branch_open', { id: id8(spine) }, worker);
    const rec = await makeTask(other, 'capped');
    const cfg = WORKED_ON_CONFIG as { maxChanges: number };
    const prev = cfg.maxChanges;
    cfg.maxChanges = 3;
    try {
      for (let i = 0; i < 5; i++) {
        await viaTool('task_update', { taskId: id8(rec), notes: `n${i}` }, worker, 'coordinator');
      }
    } finally {
      cfg.maxChanges = prev;
    }
    const edges = await workedOnEdges(rec);
    expect(edges).toHaveLength(1);
    expect(edges[0].metadata.changes).toHaveLength(3);
  });
});

describe('NO edge (DONE WHEN 3)', () => {
  async function setup(label: string) {
    const c = await freshCase(label);
    const spine = await makeTask(c.worker, 'spine');
    await viaTool('branch_open', { id: id8(spine) }, c.worker);
    const rec = await makeTask(c.other, 'a record');
    return { ...c, spine, rec };
  }

  test('tag-only / title-only / description-only / metadata-only / same-status updates mint nothing', async () => {
    const { worker, rec } = await setup('notmeaningful');
    for (const args of [{ tags: ['x'] }, { title: 'new title' }, { description: 'new desc' }, { metadata: { k: 1 } }, { status: 'todo' }]) {
      const r = await viaTool('task_update', { taskId: id8(rec), ...args }, worker, 'coordinator');
      expect(r.structuredContent.positional.workedOn).toMatchObject({ status: 'skipped', reason: 'not-meaningful' });
    }
    expect(await workedOnEdges(rec)).toHaveLength(0);
  });

  test('an AUTO-opened position mints nothing', async () => {
    const { projectId, other } = await freshCase('auto');
    const mine = await makeTask(other, 'auto-opens on itself'); // origin=auto
    const rec2 = (
      await db.query(`INSERT INTO tasks (project_id, title, type) VALUES ($1,'same project rec','feature') RETURNING id`, [projectId])
    ).rows[0].id;
    const pos = (await db.query(`SELECT origin FROM branch_positions WHERE project_id=$1`, [projectId])).rows[0];
    expect(pos.origin).toBe('auto');
    const r = await viaTool('task_update', { taskId: id8(rec2), status: 'in_progress' }, other, 'coordinator');
    expect(r.structuredContent.positional.workedOn).toMatchObject({ status: 'skipped', reason: 'not-declared-position' });
    expect(await workedOnEdges(rec2)).toHaveLength(0);
    expect(mine).toBeTruthy();
  });

  test('a system actor from the config list mints nothing', async () => {
    const { worker, rec, spine } = await setup('sys');
    for (const actor of WORKED_ON_CONFIG.systemActors) {
      // stand on the spine AS this actor, so the position exists and ONLY the actor rule skips
      await viaTool('branch_open', { id: id8(spine) }, worker, actor);
      const r = await viaTool('task_update', { taskId: id8(rec), notes: `by ${actor}` }, worker, actor);
      expect(r.structuredContent.positional.workedOn).toMatchObject({ status: 'skipped', reason: 'system-actor' });
    }
    expect(await workedOnEdges(rec)).toHaveLength(0);
  });

  test('a record already a member of the current branch mints nothing', async () => {
    const { worker, spine } = await setup('member');
    const born = await makeTask(worker, 'born on the branch'); // member of spine
    expect(await memberships(born)).toEqual([spine]);
    const r = await viaTool('task_update', { taskId: id8(born), status: 'completed' }, worker, 'coordinator');
    expect(r.structuredContent.positional.workedOn).toMatchObject({ status: 'skipped', reason: 'already-member' });
    expect(await workedOnEdges(born)).toHaveLength(0);
  });

  test('no position at all mints nothing', async () => {
    const { projectId, other } = await freshCase('nopos');
    const rec = (
      await db.query(`INSERT INTO tasks (project_id, title, type) VALUES ($1,'rec','feature') RETURNING id`, [projectId])
    ).rows[0].id;
    const r = await viaTool('task_update', { taskId: id8(rec), status: 'in_progress' }, other, 'coordinator');
    // in_progress opens a byproduct position AFTER the mint decision; nothing was minted
    expect(r.structuredContent.positional.workedOn).toMatchObject({ status: 'skipped', reason: 'no-position' });
    expect(await workedOnEdges(rec)).toHaveLength(0);
  });
});
