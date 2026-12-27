/**
 * NAMED BRANCHES IN THE BOOT BLOCK + BRIEFING.
 *
 * Against the lane's own migrated DB, through the real write path (branch_open with a name,
 * context_store handoff with a spine) and the real gather + render:
 *   - the branch section heading carries `<name> [spine:<id8>]` for a named spine;
 *   - the handoff's carried-spine line shows the name INSTEAD OF the body excerpt;
 *   - an unnamed spine renders exactly as before (`[spine:<id8>]` alone; the excerpt).
 */
import { describe, test, expect, beforeAll, afterAll, vi } from 'vitest';
import { embedDim, patternEmbedding } from './helpers/embedGeometry.js';

vi.mock('../services/embedding.js', () => ({
  embeddingService: {
    generateEmbedding: vi.fn(async () => ({
      embedding: patternEmbedding(),
      dimensions: embedDim(),
      model: 'stub',
    })),
  },
}));

import { db } from '../config/database.js';
import { routeExecutor } from '../routes/index.js';
import { buildProjectBriefing, briefingConfig } from '../services/projectBriefing.js';
import { principalCtx } from './helpers/principalCtx.js';

const STAMP = Date.now();
const CONN = `brief-name-conn-${STAMP}`;
const PROJ_NAME = `brief-name-P-${STAMP}`;
const SPINE_NAME = 'mandrel-briefing-names';
const NAMED_BODY = `NAMED-SPINE-BODY-${STAMP} some long body text`;
const UNNAMED_BODY = `UNNAMED-SPINE-BODY-${STAMP} other body text`;

let projectId = '';
let namedTask = '';
let unnamedTask = '';
let namedCtx = '';
let unnamedCtx = '';

const via = (tool: string, args: any): Promise<any> => routeExecutor(tool, args, principalCtx(CONN));
const flagOn = () => ({ ...briefingConfig(), branchScopeEnabled: true });
const short = (id: string) => id.slice(0, 8);

async function render(spineId: string | undefined): Promise<string> {
  const b = await buildProjectBriefing(projectId, PROJ_NAME, db, flagOn(), spineId);
  return b.markdown;
}
const line = (md: string, prefix: string) => md.split('\n').find((l) => l.startsWith(prefix));

describe('briefing shows the branch NAME', () => {
  beforeAll(async () => {
    projectId = (
      await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'branch name briefing') RETURNING id`, [PROJ_NAME])
    ).rows[0].id;
    await via('project_switch', { project: projectId });
    namedTask = (await via('task_create', { title: `named spine ${STAMP}`, type: 'general' })).structuredContent.task.id;
    unnamedTask = (await via('task_create', { title: `unnamed spine ${STAMP}`, type: 'general' })).structuredContent.task.id;
    namedCtx = (await via('context_store', { content: NAMED_BODY, type: 'planning' })).structuredContent.context.id;
    unnamedCtx = (await via('context_store', { content: UNNAMED_BODY, type: 'planning' })).structuredContent.context.id;

    expect((await via('branch_open', { id: namedTask, name: SPINE_NAME })).structuredContent.ok).toBe(true);
    await via('branch_close', {});
    // Name a CONTEXT spine too, for the carried line (whose unnamed form is the body excerpt).
    const ctxOpen = await via('branch_open', { id: namedCtx, name: 'mandrel-named-context' });
    expect(ctxOpen.structuredContent.ok).toBe(true);
    await via('branch_close', {});
  });

  afterAll(async () => {
    try {
      await db.query('DELETE FROM branch_names WHERE project_id = $1', [projectId]);
      await db.query('DELETE FROM branch_positions WHERE project_id = $1', [projectId]);
      await db.query('DELETE FROM branch_memberships WHERE project_id = $1', [projectId]);
      await db.query('DELETE FROM links WHERE project_id = $1', [projectId]);
      await db.query('DELETE FROM contexts WHERE project_id = $1', [projectId]);
      await db.query('DELETE FROM tasks WHERE project_id = $1', [projectId]);
      await db.query('DELETE FROM sessions WHERE project_id = $1', [projectId]);
      await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
    } catch { /* ignore */ }
    await db.end();
  });

  test('named spine: the branch section heading contains the name and the spine id8', async () => {
    await via('branch_open', { id: namedTask });
    const md = await render(namedTask);
    const h = line(md, '## On this branch');
    expect(h).toBeDefined();
    expect(h).toContain(`On this branch ${SPINE_NAME} [spine:${short(namedTask)}]`);
    await via('branch_close', {});
  });

  test('unnamed spine: the branch section heading is exactly the pre-change form', async () => {
    await via('branch_open', { id: unnamedTask });
    const md = await render(unnamedTask);
    const h = line(md, '## On this branch');
    expect(h).toBeDefined();
    expect(h!.startsWith(`## On this branch [spine:${short(unnamedTask)}]`)).toBe(true);
    await via('branch_close', {});
  });

  test('named spine: the carried-spine line shows the name instead of the body excerpt', async () => {
    await via('context_store', { content: 'handoff naming a named spine', type: 'handoff', spine: namedCtx, mode: 'build' });
    const md = await render(undefined);
    const l = line(md, 'SPINE:') ?? md.split('\n').find((x) => x.includes('SPINE:') && x.includes(short(namedCtx)));
    expect(l, md).toBeDefined();
    expect(l).toContain('mandrel-named-context');
    expect(l).not.toContain(NAMED_BODY.slice(0, 20));
  });

  test('unnamed spine: the carried-spine line keeps the "<type>: <body>" excerpt', async () => {
    await via('context_store', { content: 'handoff naming an unnamed spine', type: 'handoff', spine: unnamedCtx, mode: 'build' });
    const md = await render(undefined);
    const l = md.split('\n').find((x) => x.includes('SPINE:') && x.includes(short(unnamedCtx)));
    expect(l, md).toBeDefined();
    expect(l).toBe(`SPINE: context ${unnamedCtx} — planning: ${UNNAMED_BODY}  [source: field]`);
  });
});
