/**
 * Decision supersession contract: the pointer (superseded_by, superseded_date, status) and the
 * replacement -> replaced `supersedes` edge are written together, from decision_update and from
 * the link tool; a refused edge writes neither.
 *
 * Real migrated Postgres, own project, decisions seeded at fixed decision_date ages, through
 * validate -> routeExecutor.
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
import { runBackfill } from '../services/backfillTypedEdges.js';

const STAMP = Date.now();
const CONN = `decision-supersession-conn-${STAMP}`;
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
async function seedContext(content: string, ageMinutes: number): Promise<string> {
  return (
    await db.query(
      `INSERT INTO contexts (project_id, content, context_type, created_at)
       VALUES ($1, $2, 'completion', now() - ($3 || ' minutes')::interval) RETURNING id`,
      [projectId, content, String(ageMinutes)]
    )
  ).rows[0].id;
}
const decisionRow = async (id: string) =>
  (await db.query('SELECT * FROM technical_decisions WHERE id = $1', [id])).rows[0];
async function supersedesLinks(from: string, to: string) {
  return (
    await db.query(
      `SELECT provenance_class, mint_via FROM links
        WHERE edge_type = 'supersedes' AND from_id = $1 AND to_id = $2`,
      [from, to]
    )
  ).rows;
}

describe('decision supersession: one repo writes the pointer and the edge in one transaction', () => {
  beforeAll(async () => {
    projectId = (
      await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'supersession') RETURNING id`, [
        `decision-supersession-${STAMP}`,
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

  test('(a) decision_update(D older, supersededBy X newer) writes pointer + one declared edge; repeat adds none', async () => {
    const d = await seedDecision('a older', 60);
    const x = await seedDecision('a newer', 5);

    const resp = await viaTool('decision_update', { decisionId: d, supersededBy: x });
    expect(resp.isError, text(resp)).not.toBe(true);
    const row = await decisionRow(d);
    expect(row.superseded_by).toBe(x);
    expect(row.status).toBe('superseded');
    expect(row.superseded_date).not.toBeNull();
    const links = await supersedesLinks(x, d);
    expect(links).toHaveLength(1);
    expect(links[0].provenance_class).toBe('declared');
    expect(links[0].mint_via).toBe('decision-superseded-by');
    expect(resp.structuredContent.decision.mintedBySource.decision).toBe(1);
    expect(text(resp)).toContain('Edges minted: 1');

    const again = await viaTool('decision_update', { decisionId: d, supersededBy: x });
    expect(again.isError, text(again)).not.toBe(true);
    expect(await supersedesLinks(x, d)).toHaveLength(1);
    expect(again.structuredContent.decision.mintedBySource.decision).toBe(0);
    expect(text(again)).not.toContain('Edges minted');
  });

  test('(b) decision_update(D newer, supersededBy X older, title) is refused and writes nothing', async () => {
    const d = await seedDecision('b newer', 5);
    const x = await seedDecision('b older', 60);
    const before = await decisionRow(d);

    const resp = await viaTool('decision_update', { decisionId: d, supersededBy: x, title: `changed ${STAMP}` });
    expect(resp.isError).toBe(true);
    expect(resp.structuredContent).toMatchObject({
      ok: false,
      action: 'rejected',
      reason: 'direction_backwards_in_time',
    });
    expect(await decisionRow(d)).toEqual(before);
    expect(await supersedesLinks(x, d)).toHaveLength(0);
    expect(await supersedesLinks(d, x)).toHaveLength(0);
  });

  test('(c) link(X newer -> D older, supersedes) mints via link-tool and sets D pointer, status, date', async () => {
    const d = await seedDecision('c older', 60);
    const x = await seedDecision('c newer', 5);

    const resp = await viaTool('link', { from: x, fromType: 'decision', to: d, toType: 'decision', edgeType: 'supersedes' });
    expect(resp.isError, text(resp)).not.toBe(true);
    const links = await supersedesLinks(x, d);
    expect(links).toHaveLength(1);
    expect(links[0].mint_via).toBe('link-tool');
    const row = await decisionRow(d);
    expect(row.superseded_by).toBe(x);
    expect(row.status).toBe('superseded');
    expect(row.superseded_date).not.toBeNull();
    expect((await decisionRow(x)).status).toBe('active');
  });

  test('(d) link(older -> newer, supersedes) is refused and the newer decision is untouched', async () => {
    const older = await seedDecision('d older', 60);
    const newer = await seedDecision('d newer', 5);
    const before = await decisionRow(newer);

    const resp = await viaTool('link', { from: older, fromType: 'decision', to: newer, toType: 'decision', edgeType: 'supersedes' });
    expect(resp.isError).toBe(true);
    expect(resp.structuredContent).toMatchObject({ ok: false, action: 'rejected', reason: 'direction_backwards_in_time' });
    expect(await decisionRow(newer)).toEqual(before);
    expect(await supersedesLinks(older, newer)).toHaveLength(0);
  });

  test('(e) link supersedes between two contexts changes no decision row', async () => {
    const d = await seedDecision('e bystander', 30);
    const before = await decisionRow(d);
    const old = await seedContext(`e old ${STAMP}`, 60);
    const fresh = await seedContext(`e new ${STAMP}`, 5);

    const resp = await viaTool('link', { from: fresh, fromType: 'context', to: old, toType: 'context', edgeType: 'supersedes' });
    expect(resp.isError, text(resp)).not.toBe(true);
    expect(await decisionRow(d)).toEqual(before);
  });

  test('(f) a pointer set by hand with no edge gets its replacement -> replaced link from runBackfill()', async () => {
    const d = await seedDecision('f older', 60);
    const x = await seedDecision('f newer', 5);
    await db.query('UPDATE technical_decisions SET superseded_by = $1 WHERE id = $2', [x, d]);
    expect(await supersedesLinks(x, d)).toHaveLength(0);

    await runBackfill();
    const links = await supersedesLinks(x, d);
    expect(links).toHaveLength(1);
    expect(links[0].mint_via).toBe('decision-superseded-by');
  });
});
