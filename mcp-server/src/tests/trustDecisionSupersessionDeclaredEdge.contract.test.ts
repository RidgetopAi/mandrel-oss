/**
 * Trust reads a decision's supersession from the DECLARED EDGE only.
 *
 * Four decisions on a real migrated Postgres, scored by trustForRecord (the canonical trust read):
 *   (a) pointer + declared replacement edge  -> superseded, receipt names the replacement
 *   (b) declared edge, no pointer            -> superseded, receipt names the replacement
 *   (c) neither                              -> not superseded
 *   (d) pointer with NO edge                 -> NOT superseded
 *
 * (a)-(c) are the bands origin/main already gives. (d) is the DELIBERATE CHANGE: on origin/main
 * the superseded_by column was itself a receipt, so (d) was banded superseded with an invented
 * receipt; now the column is a pointer and only a declared edge supersedes.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { db } from '../config/database.js';
import { EDGE_MINT_VIA } from '../config/edgeProvenanceConfig.js';
import { trustForRecord } from '../services/trust.js';

const STAMP = Date.now();
let projectId: string;
let replacementId: string;

async function seedDecision(title: string, supersededBy: string | null = null): Promise<string> {
  return (
    await db.query(
      `INSERT INTO technical_decisions
         (project_id, decision_type, title, description, rationale, impact_level, superseded_by)
       VALUES ($1, 'architecture', $2, 'fixture', 'fixture', 'low', $3)
       RETURNING id`,
      [projectId, `${title} ${STAMP}`, supersededBy]
    )
  ).rows[0].id;
}

async function declareEdge(fromId: string, toId: string): Promise<void> {
  await db.query(
    `INSERT INTO links (from_id, from_type, to_id, to_type, edge_type, project_id, created_by, mint_via, metadata)
     VALUES ($1, 'decision', $2, 'decision', 'supersedes', $3, 'link', $4, '{}'::jsonb)`,
    [fromId, toId, projectId, EDGE_MINT_VIA.linkTool]
  );
}

describe('trust — decision supersession is read from the declared edge only', () => {
  beforeAll(async () => {
    projectId = (
      await db.query(
        `INSERT INTO projects (name, description) VALUES ($1, 'trust declared-edge contract') RETURNING id`,
        [`trust-declared-edge-P-${STAMP}`]
      )
    ).rows[0].id;
    replacementId = await seedDecision('replacement');
  });

  afterAll(async () => {
    try {
      await db.query('DELETE FROM links WHERE project_id = $1', [projectId]);
      await db.query('DELETE FROM technical_decisions WHERE project_id = $1', [projectId]);
      await db.query('DELETE FROM sessions WHERE project_id = $1', [projectId]);
      await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
    } catch { /* ignore */ }
    await db.end();
  });

  test('(a) pointer + declared edge -> superseded, receipt names the replacement', async () => {
    const id = await seedDecision('a-pointer-and-edge', replacementId);
    await declareEdge(replacementId, id);
    const trust = await trustForRecord({ id, type: 'decision' });
    expect(trust.superseded).toBe(true);
    expect(trust.supersession?.supersededBy).toBe(replacementId);
    expect(trust.supersession?.tier).toBe('declared');
  });

  test('(b) declared edge, no pointer -> superseded, receipt names the replacement', async () => {
    const id = await seedDecision('b-edge-only');
    await declareEdge(replacementId, id);
    const trust = await trustForRecord({ id, type: 'decision' });
    expect(trust.superseded).toBe(true);
    expect(trust.supersession?.supersededBy).toBe(replacementId);
    expect(trust.supersession?.tier).toBe('declared');
  });

  test('(c) neither pointer nor edge -> not superseded', async () => {
    const id = await seedDecision('c-neither');
    const trust = await trustForRecord({ id, type: 'decision' });
    expect(trust.superseded).toBe(false);
    expect(trust.supersession ?? null).toBeNull();
  });

  test('(d) pointer with NO edge -> NOT superseded (the deliberate change)', async () => {
    const id = await seedDecision('d-pointer-only', replacementId);
    const trust = await trustForRecord({ id, type: 'decision' });
    expect(trust.superseded).toBe(false);
    expect(trust.supersession ?? null).toBeNull();
    // And a caller-passed pointer is not a signal either.
    const passed = await trustForRecord({ id, type: 'decision', createdAt: new Date() });
    expect(passed.superseded).toBe(false);
  });
});
