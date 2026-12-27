/**
 * superseded_by → `supersedes` edge DIRECTION contract.
 *
 * `technical_decisions.superseded_by = X` on decision D means X REPLACES D. A `supersedes`
 * edge runs FROM the newer record TO the one it demotes, so the mirror must mint X → D.
 * It used to mint D → X: the normal case (X newer) was refused by the chronology guard and
 * left no edge at all, and the rare case (X older) minted an edge that demoted X, the
 * decision nobody retired.
 *
 * Real migrated Postgres, the FULL public path (validate → routeExecutor), plus the
 * backfill entry point (mintReplacementSupersedesEdge called directly).
 *   (a) record D then X; decision_update(D, supersededBy: X) → exactly one declared
 *       supersedes link X → D; D's trust band is 'superseded', X's is not.
 *   (b) record X then D; decision_update(D, supersededBy: X) → no supersedes link into X,
 *       and X's band is not 'superseded'.
 *   (c) mintReplacementSupersedesEdge(D, X) → created, link X → D.
 */

import { describe, test, expect, beforeAll, afterAll, vi } from 'vitest';
import { zeroEmbedding } from './helpers/embedGeometry.js';

// Deterministic, offline embeddings (same idiom as typedEdges.contract.test.ts).
vi.mock('../services/embedding.js', () => ({
  embeddingService: {
    generateEmbedding: vi.fn(async () => ({
      embedding: zeroEmbedding(),
      model: 'stub',
    })),
  },
}));

import { db } from '../config/database.js';
import { routeExecutor } from './helpers/routeExecutorServiceCall.js';
import { validateToolArguments } from '../middleware/validation.js';
import { trustForRecord } from '../services/trust.js';
import { mintReplacementSupersedesEdge } from '../services/decisionSupersession.js';

const STAMP = Date.now();
const CONN = `superseded-by-direction-conn-${STAMP}`;
const PROJ_NAME = `superseded-by-direction-${STAMP}`;

let projectId: string;

function responseText(resp: any): string {
  return resp?.content?.map((c: any) => c.text).join('\n') ?? '';
}
function parseId(resp: any): string {
  const m = responseText(resp).match(/ID:\s*([0-9a-f-]{36})/i);
  if (!m) throw new Error(`Could not parse id from response: ${responseText(resp).slice(0, 200)}`);
  return m[1];
}

/** Run a tool through the FULL public path: validate THEN routeExecutor. */
async function viaTool(toolName: string, rawArgs: any): Promise<any> {
  const validated = validateToolArguments(toolName, rawArgs);
  return routeExecutor(toolName, validated, { connectionId: CONN });
}

async function recordDecision(title: string): Promise<string> {
  const resp = await viaTool('decision_record', {
    decisionType: 'architecture',
    title,
    description: `${title} — description`,
    rationale: `${title} — rationale`,
    impactLevel: 'low',
    projectId,
  });
  return parseId(resp);
}

/** Every supersedes link touching either decision, as {from, to, provenance}. */
async function supersedesBetween(a: string, b: string) {
  const { rows } = await db.query(
    `SELECT from_id::text AS from_id, to_id::text AS to_id, provenance_class
       FROM links
      WHERE edge_type = 'supersedes' AND (from_id IN ($1, $2) OR to_id IN ($1, $2))`,
    [a, b]
  );
  return rows;
}

describe('superseded_by mirror mints the supersedes edge replacement → replaced', () => {
  beforeAll(async () => {
    projectId = (
      await db.query(
        `INSERT INTO projects (name, description) VALUES ($1, 'superseded_by direction') RETURNING id`,
        [PROJ_NAME]
      )
    ).rows[0].id;
    await routeExecutor('project_switch', { project: projectId }, { connectionId: CONN });
  });

  afterAll(async () => {
    try {
      if (projectId) {
        await db.query('DELETE FROM links WHERE project_id = $1', [projectId]);
        await db.query('DELETE FROM technical_decisions WHERE project_id = $1', [projectId]);
        await db.query('DELETE FROM sessions WHERE project_id = $1', [projectId]);
        await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
      }
    } catch { /* ignore */ }
    await db.end();
  });

  test('(a) the replacement is NEWER: one declared edge replacement → replaced; only the replaced is demoted', async () => {
    const d = await recordDecision(`replaced older ${STAMP}`);
    const x = await recordDecision(`replacement newer ${STAMP}`);

    const resp = await viaTool('decision_update', { decisionId: d, supersededBy: x });
    expect(resp.isError, responseText(resp).slice(0, 300)).not.toBe(true);

    const edges = await supersedesBetween(d, x);
    expect(edges.map((e: any) => ({ from: e.from_id, to: e.to_id }))).toEqual([{ from: x, to: d }]);
    expect(edges[0].provenance_class).toBe('declared');

    expect((await trustForRecord({ id: d, type: 'decision' })).band).toBe('superseded');
    expect((await trustForRecord({ id: x, type: 'decision' })).band).not.toBe('superseded');
  });

  test('(b) the "replacement" is OLDER: no edge into it, and it is NOT demoted', async () => {
    const x = await recordDecision(`older named replacement ${STAMP}`);
    const d = await recordDecision(`newer named replaced ${STAMP}`);

    await viaTool('decision_update', { decisionId: d, supersededBy: x });

    const edges = await supersedesBetween(d, x);
    expect(edges.filter((e: any) => e.to_id === x)).toEqual([]);
    expect((await trustForRecord({ id: x, type: 'decision' })).band).not.toBe('superseded');
  });

  test('(c) the backfill path (mintReplacementSupersedesEdge called directly) mints one replacement → replaced edge', async () => {
    const d = await recordDecision(`backfill replaced ${STAMP}`);
    const x = await recordDecision(`backfill replacement ${STAMP}`);
    // The column set by hand, so no edge exists yet — exactly what the backfill sees.
    await db.query('UPDATE technical_decisions SET superseded_by = $1 WHERE id = $2', [x, d]);

    const res = await mintReplacementSupersedesEdge(
      { decisionId: d, replacementId: x, projectId, createdBy: 'direction-contract' },
      db
    );
    expect(res.created).toBe(true);

    const edges = await supersedesBetween(d, x);
    expect(edges.map((e: any) => ({ from: e.from_id, to: e.to_id }))).toEqual([{ from: x, to: d }]);
  });
});
