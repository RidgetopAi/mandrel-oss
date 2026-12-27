/**
 * Decision supersession invariant: in one project, a decision has status 'superseded' exactly
 * when superseded_by is set, exactly when a decision -> decision `supersedes` edge points at it
 * from its superseded_by. decision_update(status 'superseded') with no supersededBy on a
 * decision that names no replacement is refused ([DECISION_SUPERSEDED_NEEDS_REPLACEMENT]) and
 * writes nothing; on a decision that already names its replacement it succeeds, because the
 * Command edit form sends `status` back on every save.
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
import { SUPERSEDED_NEEDS_REPLACEMENT_CODE } from '../services/decisionSupersession.js';

const STAMP = Date.now();
const CONN = `decision-supersession-invariant-conn-${STAMP}`;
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

/** Every decision in the test's project: status, pointer and edge say the same thing. */
async function expectInvariantHolds(): Promise<void> {
  const rows = (
    await db.query(
      `SELECT d.id, d.status, d.superseded_by,
              EXISTS (SELECT 1 FROM links l
                       WHERE l.edge_type = 'supersedes'
                         AND l.from_type = 'decision' AND l.to_type = 'decision'
                         AND l.from_id = d.superseded_by AND l.to_id = d.id) AS has_edge
         FROM technical_decisions d
        WHERE d.project_id = $1`,
      [projectId]
    )
  ).rows;
  expect(rows.length).toBeGreaterThan(0);
  for (const r of rows) {
    const isSuperseded = r.status === 'superseded';
    const hasPointer = r.superseded_by !== null;
    expect(isSuperseded, `decision ${r.id}: status ${r.status} vs pointer ${r.superseded_by}`).toBe(hasPointer);
    expect(r.has_edge, `decision ${r.id}: edge vs pointer ${r.superseded_by}`).toBe(hasPointer);
  }
}

describe('decision supersession invariant: status, pointer and edge move together', () => {
  beforeAll(async () => {
    projectId = (
      await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'supersession invariant') RETURNING id`, [
        `decision-supersession-invariant-${STAMP}`,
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

  test("(a) status 'superseded' with no supersededBy on a decision with no pointer is refused and writes nothing", async () => {
    const d = await seedDecision('a live', 30);
    const before = await decisionRow(d);

    const resp = await viaTool('decision_update', { decisionId: d, status: 'superseded', title: `changed ${STAMP}` });
    expect(resp.isError).toBe(true);
    expect(text(resp)).toContain(SUPERSEDED_NEEDS_REPLACEMENT_CODE);
    expect(text(resp)).toContain('[DECISION_SUPERSEDED_NEEDS_REPLACEMENT]');
    expect(await decisionRow(d)).toEqual(before);
  });

  test("(a2) status 'superseded' re-sent on a decision that names its replacement still writes the other fields", async () => {
    const d = await seedDecision('a2 older', 60);
    const x = await seedDecision('a2 newer', 5);
    const first = await viaTool('decision_update', { decisionId: d, supersededBy: x });
    expect(first.isError, text(first)).not.toBe(true);

    const resp = await viaTool('decision_update', { decisionId: d, status: 'superseded', outcomeStatus: 'mixed' });
    expect(resp.isError, text(resp)).not.toBe(true);
    const row = await decisionRow(d);
    expect(row.status).toBe('superseded');
    expect(row.superseded_by).toBe(x);
    expect(row.outcome_status).toBe('mixed');
  });

  test("(b) status 'deprecated' still writes", async () => {
    const d = await seedDecision('b live', 30);
    const resp = await viaTool('decision_update', { decisionId: d, status: 'deprecated' });
    expect(resp.isError, text(resp)).not.toBe(true);
    expect((await decisionRow(d)).status).toBe('deprecated');
  });

  test('(c) after replacements by decision_update and by link, and after refused attempts, the invariant holds for every decision', async () => {
    const older = await seedDecision('c older', 90);
    const newer = await seedDecision('c newer', 10);
    const viaUpdateOld = await seedDecision('c update old', 80);
    const viaUpdateNew = await seedDecision('c update new', 8);
    const bystander = await seedDecision('c bystander', 40);

    expect((await viaTool('decision_update', { decisionId: viaUpdateOld, supersededBy: viaUpdateNew })).isError).not.toBe(true);
    const linked = await viaTool('link', { from: newer, fromType: 'decision', to: older, toType: 'decision', edgeType: 'supersedes' });
    expect(linked.isError, text(linked)).not.toBe(true);

    // A status-only attempt on a live decision, and an older-replacement attempt: both refused.
    const statusOnly = await viaTool('decision_update', { decisionId: bystander, status: 'superseded' });
    expect(statusOnly.isError).toBe(true);
    expect(text(statusOnly)).toContain(SUPERSEDED_NEEDS_REPLACEMENT_CODE);
    const backwards = await viaTool('decision_update', { decisionId: newer, supersededBy: older });
    expect(backwards.isError).toBe(true);

    await expectInvariantHolds();
  });
});
