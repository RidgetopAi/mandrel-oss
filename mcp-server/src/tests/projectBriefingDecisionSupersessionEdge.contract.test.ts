/**
 * PROJECT BRIEFING — DECISION SUPERSESSION READ FROM A DECLARED EDGE.
 *
 * THE DEFECT THIS PINS. The briefing's live-decision read and its dead-end-decision read
 * looked only at `status` and the `superseded_by` pointer. A decision demoted only by a
 * `supersedes` edge (no pointer, status still 'active' — the edge-only shape older link-tool
 * writes left) therefore still read as current guidance, while services/trust.ts already
 * treats that edge as a declared supersession.
 *
 * THE RULE (same as trust.ts): a `supersedes` edge into the decision counts unless its
 * created_by is BELIEF_EDGE_CREATED_BY (the belief adjudicator's soft signal).
 *
 * Real migrated DB, own project, through gatherBriefingData and renderBriefing.
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { db } from '../config/database.js';
import { BELIEF_EDGE_CREATED_BY } from '../config/beliefConfig.js';
import { briefingConfig, gatherBriefingData, renderBriefing } from '../services/projectBriefing.js';

const PROJECT_NAME = `briefing-decision-supersession-edge-${process.pid}`;
const FIXTURE_EDGE_AUTHOR = 'fixture:decision-edge-author';
const LINK_TOOL_MINT_VIA = 'link-tool';

let projectId: string;
const ids: Record<string, string> = {};

async function decision(title: string): Promise<string> {
  const r = await db.query(
    `INSERT INTO technical_decisions
       (project_id, decision_type, title, description, rationale, status)
     VALUES ($1, 'architecture', $2::varchar, $2::text, $2::text, 'active') RETURNING id`,
    [projectId, title],
  );
  return r.rows[0].id;
}

async function supersedesEdge(from: string, to: string, createdBy: string, mintVia: string) {
  await db.query(
    `INSERT INTO links (from_id, from_type, to_id, to_type, edge_type, project_id, created_by, mint_via)
     VALUES ($1,'decision',$2,'decision','supersedes',$3,$4,$5)`,
    [from, to, projectId, createdBy, mintVia],
  );
}

beforeAll(async () => {
  projectId = (
    await db.query(
      `INSERT INTO projects (name, description) VALUES ($1, 'decision supersession edge contract') RETURNING id`,
      [PROJECT_NAME],
    )
  ).rows[0].id;

  ids.plain = await decision('SEDGE-PLAIN');
  ids.older = await decision('SEDGE-OLDER-DECLARED');
  ids.newer = await decision('SEDGE-NEWER-DECLARED');
  ids.softA = await decision('SEDGE-SOFT-A');
  ids.softB = await decision('SEDGE-SOFT-B');

  // Edge-only supersession: no pointer, status stays 'active'.
  await supersedesEdge(ids.newer, ids.older, FIXTURE_EDGE_AUTHOR, LINK_TOOL_MINT_VIA);
  // The adjudicator's edge must NOT demote either side.
  await supersedesEdge(ids.softB, ids.softA, BELIEF_EDGE_CREATED_BY, LINK_TOOL_MINT_VIA);
});

afterAll(async () => {
  await db.query(`DELETE FROM links WHERE project_id = $1`, [projectId]);
  await db.query(`DELETE FROM technical_decisions WHERE project_id = $1`, [projectId]);
  await db.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
  await db.end?.();
});

describe('briefing reads decision supersession from a declared supersedes edge', () => {
  test('an edge-only superseded decision leaves the live list and is the ONLY decision dead end', async () => {
    const data = await gatherBriefingData(projectId, PROJECT_NAME, briefingConfig(), db, null);
    const liveIds = data.decisions.map((d) => d.id);

    expect(liveIds).not.toContain(ids.older);
    expect(liveIds).toContain(ids.plain);
    expect(liveIds).toContain(ids.newer);

    const deadDecisions = data.deadEnds.filter((e) => e.kind === 'decision');
    expect(deadDecisions).toHaveLength(1);
    expect(deadDecisions[0].id).toBe(ids.older);
    expect(deadDecisions[0].basis).toBe('superseded');
    const reason = `superseded by decision ${ids.newer.slice(0, 8)}`;
    expect(deadDecisions[0].reason).toBe(reason);

    const md = renderBriefing(data, briefingConfig()).markdown;
    expect(md).toContain(reason);
  });

  test("the belief adjudicator's edge demotes neither decision and adds no dead end", async () => {
    const data = await gatherBriefingData(projectId, PROJECT_NAME, briefingConfig(), db, null);
    const liveIds = data.decisions.map((d) => d.id);
    expect(liveIds).toContain(ids.softA);
    expect(liveIds).toContain(ids.softB);
    expect(data.deadEnds.map((e) => e.id)).not.toContain(ids.softA);
    expect(data.deadEnds.map((e) => e.id)).not.toContain(ids.softB);
  });
});
