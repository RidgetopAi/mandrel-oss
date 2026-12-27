/**
 * Un-superseding a decision: decision_update moving a superseded decision to any status other
 * than 'superseded' clears its superseded_by / superseded_date pointer and removes every
 * decision -> decision `supersedes` edge into it, in one transaction. Another decision in the
 * same project that stays superseded keeps its status, pointer and edge.
 *
 * Real migrated Postgres, own project, through validate -> routeExecutor.
 */
import { describe, test, expect, beforeAll, afterAll, vi } from 'vitest';
import { zeroEmbedding } from './helpers/embedGeometry.js';

vi.mock('../services/embedding.js', () => ({
  embeddingService: {
    generateEmbedding: vi.fn(async () => ({ embedding: zeroEmbedding(), model: 'stub' })),
  },
}));

import { db } from '../config/database.js';
import { routeExecutor } from './helpers/routeExecutorServiceCall.js';
import { validateToolArguments } from '../middleware/validation.js';

const STAMP = Date.now();
const CONN = `decision-unsupersede-conn-${STAMP}`;
let projectId: string;

async function viaTool(toolName: string, rawArgs: any): Promise<any> {
  const validated = validateToolArguments(toolName, rawArgs);
  return routeExecutor(toolName, validated, { connectionId: CONN });
}
const text = (r: any): string => r?.content?.map((c: any) => c.text).join('\n') ?? '';

async function seedDecision(title: string, ageMinutes: number): Promise<string> {
  return (
    await db.query(
      `INSERT INTO technical_decisions
         (project_id, decision_type, title, description, rationale, impact_level, decision_date)
       VALUES ($1, 'architecture', $2, 'fixture', 'fixture', 'low', now() - ($3 || ' minutes')::interval)
       RETURNING id`,
      [projectId, `${title} ${STAMP}`, String(ageMinutes)]
    )
  ).rows[0].id;
}
const decisionRow = async (id: string) =>
  (await db.query('SELECT * FROM technical_decisions WHERE id = $1', [id])).rows[0];
const edgesInto = async (id: string) =>
  (
    await db.query(
      `SELECT from_id FROM links
        WHERE edge_type = 'supersedes' AND from_type = 'decision' AND to_type = 'decision' AND to_id = $1`,
      [id]
    )
  ).rows;

describe('decision un-supersede: pointer and inbound supersedes edges are cleared with the status', () => {
  beforeAll(async () => {
    projectId = (
      await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'unsupersede') RETURNING id`, [
        `decision-unsupersede-${STAMP}`,
      ])
    ).rows[0].id;
    await routeExecutor('project_switch', { project: projectId }, { connectionId: CONN });
  });

  afterAll(async () => {
    try {
      if (projectId) {
        await db.query('DELETE FROM links WHERE project_id = $1', [projectId]);
        await db.query('DELETE FROM technical_decisions WHERE project_id = $1', [projectId]);
        await db.query('DELETE FROM contexts WHERE project_id = $1', [projectId]);
        await db.query('DELETE FROM sessions WHERE project_id = $1', [projectId]);
        await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
      }
    } catch { /* ignore */ }
    await db.end();
  });

  test("(a) status 'active' after decision_update(supersededBy) clears pointer, date and edge", async () => {
    const d = await seedDecision('a older', 60);
    const x = await seedDecision('a newer', 5);
    const sup = await viaTool('decision_update', { decisionId: d, supersededBy: x });
    expect(sup.isError, text(sup)).not.toBe(true);
    expect((await decisionRow(d)).status).toBe('superseded');
    expect(await edgesInto(d)).toHaveLength(1);

    const resp = await viaTool('decision_update', { decisionId: d, status: 'active' });
    expect(resp.isError, text(resp)).not.toBe(true);
    const row = await decisionRow(d);
    expect(row.status).toBe('active');
    expect(row.superseded_by).toBeNull();
    expect(row.superseded_date).toBeNull();
    expect(await edgesInto(d)).toHaveLength(0);
  });

  test("(b) status 'deprecated' after two link(supersedes) edges removes both and leaves no pointer", async () => {
    const d = await seedDecision('b oldest', 90);
    const x = await seedDecision('b newer one', 20);
    const y = await seedDecision('b newer two', 10);
    for (const from of [x, y]) {
      const linked = await viaTool('link', { from, fromType: 'decision', to: d, toType: 'decision', edgeType: 'supersedes' });
      expect(linked.isError, text(linked)).not.toBe(true);
    }
    expect(await edgesInto(d)).toHaveLength(2);

    const resp = await viaTool('decision_update', { decisionId: d, status: 'deprecated' });
    expect(resp.isError, text(resp)).not.toBe(true);
    const row = await decisionRow(d);
    expect(row.status).toBe('deprecated');
    expect(row.superseded_by).toBeNull();
    expect(row.superseded_date).toBeNull();
    expect(await edgesInto(d)).toHaveLength(0);
  });

  test("(c) a second decision_update(status 'active') on the un-superseded decision is not an error and changes nothing", async () => {
    const d = await seedDecision('c older', 60);
    const x = await seedDecision('c newer', 5);
    await viaTool('decision_update', { decisionId: d, supersededBy: x });
    await viaTool('decision_update', { decisionId: d, status: 'active' });

    const resp = await viaTool('decision_update', { decisionId: d, status: 'active' });
    expect(resp.isError, text(resp)).not.toBe(true);
    const row = await decisionRow(d);
    expect(row.status).toBe('active');
    expect(row.superseded_by).toBeNull();
    expect(row.superseded_date).toBeNull();
    expect(await edgesInto(d)).toHaveLength(0);
  });

  test('(d) another decision superseded in the same project keeps status, pointer and its one edge', async () => {
    const keep = await seedDecision('d kept older', 70);
    const keepBy = await seedDecision('d kept newer', 6);
    const d = await seedDecision('d moved older', 60);
    const x = await seedDecision('d moved newer', 5);
    await viaTool('decision_update', { decisionId: keep, supersededBy: keepBy });
    await viaTool('decision_update', { decisionId: d, supersededBy: x });

    const resp = await viaTool('decision_update', { decisionId: d, status: 'under_review' });
    expect(resp.isError, text(resp)).not.toBe(true);

    const row = await decisionRow(keep);
    expect(row.status).toBe('superseded');
    expect(row.superseded_by).toBe(keepBy);
    expect(await edgesInto(keep)).toEqual([{ from_id: keepBy }]);
    expect((await decisionRow(d)).superseded_by).toBeNull();
  });
});
