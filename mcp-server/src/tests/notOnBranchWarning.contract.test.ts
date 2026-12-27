/**
 * NOT-ON-BRANCH WARNING (an earlier decision rule 6): a context_store,
 * task_create or decision_record made while the caller has no branch position carries a
 * `not-on-branch` entry in positional.warnings (and in the text response). The write itself
 * is unchanged. No warning when positioned; none for handoff contexts (trunk by design).
 *
 * Driven through validate → routeExecutor, the HTTP bridge's path. Embeddings mocked.
 */

import { describe, test, expect, afterAll, vi } from 'vitest';
import { zeroEmbedding } from './helpers/embedGeometry.js';

vi.mock('../services/embedding.js', () => ({
  embeddingService: {
    generateEmbedding: vi.fn(async () => ({ embedding: zeroEmbedding(), model: 'stub' })),
  },
}));

import { db } from '../config/database.js';
import { routeExecutor } from '../routes/index.js';
import { validateToolArguments } from '../middleware/validation.js';
import {
  NOT_ON_BRANCH_WARNING_CODE,
  NOT_ON_BRANCH_WARNING_TEXT,
} from '../config/notOnBranchConfig.js';
import { principalCtx } from './helpers/principalCtx.js';

const STAMP = Date.now();
const projectIds: string[] = [];

async function viaTool(toolName: string, rawArgs: any, conn: string): Promise<any> {
  const validated = validateToolArguments(toolName, rawArgs);
  return routeExecutor(toolName, validated, principalCtx(conn));
}
const responseText = (resp: any): string => resp?.content?.map((c: any) => c.text).join('\n') ?? '';
const id8 = (uuid: string) => uuid.replace(/-/g, '').slice(0, 8);

async function freshCase(label: string): Promise<string> {
  const projectId = (
    await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'not-on-branch fixture') RETURNING id`, [
      `notonbranch-${label}-${STAMP}`,
    ])
  ).rows[0].id;
  projectIds.push(projectId);
  const conn = `notonbranch-conn-${label}-${STAMP}`;
  await routeExecutor('project_switch', { project: projectId }, principalCtx(conn));
  return conn;
}

const notOnBranch = (positional: any) =>
  (positional.warnings as Array<{ code: string; text: string }>).filter((w) => w.code === NOT_ON_BRANCH_WARNING_CODE);

const decisionArgs = (title: string) => ({
  decisionType: 'architecture', title, description: 'd', rationale: 'r', impactLevel: 'low',
});

afterAll(async () => {
  for (const pid of projectIds) {
    try {
      await db.query('DELETE FROM links WHERE project_id = $1', [pid]);
      await db.query('DELETE FROM branch_positions WHERE project_id = $1', [pid]);
      await db.query('DELETE FROM contexts WHERE project_id = $1', [pid]);
      await db.query('DELETE FROM technical_decisions WHERE project_id = $1', [pid]);
      await db.query('DELETE FROM tasks WHERE project_id = $1', [pid]);
      await db.query('DELETE FROM sessions WHERE project_id = $1', [pid]);
      await db.query('DELETE FROM projects WHERE id = $1', [pid]);
    } catch { /* teardown noise */ }
  }
  await db.end();
});

describe('unpositioned writes warn (done-when 1)', () => {
  test('context_store: warns, record created, offer unchanged', async () => {
    const conn = await freshCase('ctx');
    const resp = await viaTool('context_store', { content: 'nothing open', type: 'discussion' }, conn);
    const ctx = resp.structuredContent.context;
    const w = notOnBranch(ctx.positional);
    expect(w).toHaveLength(1);
    expect(w[0].text).toContain('branch_open');
    expect(w[0].text).toBe(NOT_ON_BRANCH_WARNING_TEXT);
    expect(ctx.positional.offer).toBe(`branch_open ${id8(ctx.id)}`);
    expect(ctx.positional.edges).toEqual([]);
    expect((await db.query('SELECT 1 FROM contexts WHERE id = $1', [ctx.id])).rowCount).toBe(1);
    expect(responseText(resp)).toContain(NOT_ON_BRANCH_WARNING_TEXT);
  });

  test('task_create: warns, record created, still auto-opens its branch', async () => {
    const conn = await freshCase('task');
    const resp = await viaTool('task_create', { title: 'unpositioned task', type: 'feature' }, conn);
    const task = resp.structuredContent.task;
    const w = notOnBranch(task.positional);
    expect(w).toHaveLength(1);
    expect(w[0].text).toContain('branch_open');
    expect(task.positional.autoOpened).toBe(true);
    expect((await db.query('SELECT 1 FROM tasks WHERE id = $1', [task.id])).rowCount).toBe(1);
    expect(responseText(resp)).toContain(NOT_ON_BRANCH_WARNING_TEXT);
  });

  test('decision_record: warns, record created, still auto-opens its branch', async () => {
    const conn = await freshCase('dec');
    const resp = await viaTool('decision_record', decisionArgs('unpositioned decision'), conn);
    const dec = resp.structuredContent.decision;
    const w = notOnBranch(dec.positional);
    expect(w).toHaveLength(1);
    expect(w[0].text).toContain('branch_open');
    expect(dec.positional.autoOpened).toBe(true);
    expect((await db.query('SELECT 1 FROM technical_decisions WHERE id = $1', [dec.id])).rowCount).toBe(1);
    expect(responseText(resp)).toContain(NOT_ON_BRANCH_WARNING_TEXT);
  });
});

describe('positioned and handoff writes do not warn (done-when 2)', () => {
  test('after branch_open on a spine, none of the three writes warns', async () => {
    const conn = await freshCase('pos');
    const spine = (await viaTool('decision_record', decisionArgs('the spine'), conn)).structuredContent.decision.id;
    await viaTool('branch_open', { id: id8(spine) }, conn);

    const ctx = await viaTool('context_store', { content: 'on the branch', type: 'discussion' }, conn);
    const task = await viaTool('task_create', { title: 'on the branch', type: 'feature' }, conn);
    const dec = await viaTool('decision_record', decisionArgs('on the branch'), conn);
    expect(notOnBranch(ctx.structuredContent.context.positional)).toEqual([]);
    expect(notOnBranch(task.structuredContent.task.positional)).toEqual([]);
    expect(notOnBranch(dec.structuredContent.decision.positional)).toEqual([]);
    expect(responseText(ctx)).not.toContain(NOT_ON_BRANCH_WARNING_TEXT);
  });

  test('an unpositioned handoff context carries no not-on-branch warning', async () => {
    const conn = await freshCase('handoff');
    const resp = await viaTool('context_store', { content: 'resume point', type: 'handoff' }, conn);
    expect(notOnBranch(resp.structuredContent.context.positional)).toEqual([]);
    expect(responseText(resp)).not.toContain(NOT_ON_BRANCH_WARNING_TEXT);
  });
});
