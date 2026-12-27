/**
 * The handoff-lane repair left the schema runner (PLAN-v2 W0.3).
 * scripts/migrate.ts no longer references it; scripts/repair-handoff-lanes.ts is the home, and its
 * exported entry removes a cross-lane auto edge while keeping a same-lane one (same behaviour as
 * the handoffLaneRepair contract test, driven through the script).
 */
import { describe, test, expect, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from '../config/database.js';
import { mintEdge } from '../services/links.js';
import { EDGE_MINT_VIA } from '../config/edgeProvenanceConfig.js';
import { HANDOFF_SUPERSESSION_CREATED_BY } from '../services/handoffSupersession.js';
import {
  READ_HANDOFF_LANE_TAG_PREFIX as PFX,
  READ_HANDOFF_DEFAULT_LANE as DEF,
} from '../config/handoffLaneConfig.js';
import { runHandoffLaneRepair } from '../../scripts/repair-handoff-lanes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STAMP = Date.now();
let projectId: string | undefined;

async function mkCtx(tags: string[], label: string): Promise<string> {
  return (
    await db.query(
      `INSERT INTO contexts (project_id, context_type, content, tags) VALUES ($1, 'handoff', $2, $3) RETURNING id`,
      [projectId, `${label} ${STAMP}`, tags]
    )
  ).rows[0].id;
}

afterAll(async () => {
  if (projectId) {
    await db.query(`DELETE FROM links WHERE project_id = $1`, [projectId]);
    await db.query(`DELETE FROM contexts WHERE project_id = $1`, [projectId]);
    await db.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
  }
  await db.end?.();
});

describe('migrate.ts is schema-only', () => {
  test('contains no reference to the handoff repair', () => {
    const src = readFileSync(path.resolve(__dirname, '../../scripts/migrate.ts'), 'utf8');
    expect(src).not.toContain('repairCrossLaneHandoffSupersession');
    expect(src).not.toContain('handoffLaneRepair');
    expect(src).toMatch(/^const BASELINE_THROUGH = 132;/m);
  });
});

describe('scripts/repair-handoff-lanes.ts', () => {
  test('removes the cross-lane auto edge, keeps the same-lane one, idempotent', async () => {
    projectId = (await db.query(`INSERT INTO projects (name) VALUES ($1) RETURNING id`, [`lane-repair-script-${STAMP}`])).rows[0].id as string;
    const untagged = await mkCtx([], 'untagged');
    const coordinator = await mkCtx([`${PFX()}${DEF()}`], 'coordinator');
    const research = await mkCtx([`${PFX()}research`], 'research');
    const edge = (from: string, to: string) =>
      mintEdge(
        { fromId: from, fromType: 'context', toId: to, toType: 'context', edgeType: 'supersedes',
          projectId: projectId as string, createdBy: HANDOFF_SUPERSESSION_CREATED_BY, via: EDGE_MINT_VIA.handoffTimeline, metadata: {} },
        db
      );
    await edge(research, coordinator); // cross-lane -> removed
    await edge(coordinator, untagged); // same lane -> kept

    expect(await runHandoffLaneRepair(db)).toBe(1);
    const left = (await db.query(`SELECT from_id || '>' || to_id AS k FROM links WHERE project_id = $1`, [projectId])).rows.map((r) => r.k);
    expect(left).toEqual([`${coordinator}>${untagged}`]);
    expect(await runHandoffLaneRepair(db)).toBe(0);
  });
});
