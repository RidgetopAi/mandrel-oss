/**
 * NAMED BRANCHES — the acceptance contract.
 *
 * Drives the FULL PUBLIC PATH (validateToolArguments -> routeExecutor) against the lane's own
 * migrated DB: every branch_open case, the DB-level uniqueness, branchName on all three
 * position renders, and spineTitle's ellipsis. Embeddings are mocked to zeros.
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
import { bindConnectionToProject } from './helpers/projectBinding.js';
import { principalCtx } from './helpers/principalCtx.js';
import { BRANCH_NAME_PREFIXES } from '../config/branchNameConfig.js';
import { resolveMintEndpoint, AmbiguousIdError } from '../utils/idResolver.js';

const STAMP = Date.now();
const projectIds: string[] = [];

async function viaTool(toolName: string, rawArgs: any, conn: string): Promise<any> {
  const validated = validateToolArguments(toolName, rawArgs);
  return routeExecutor(toolName, validated, principalCtx(conn));
}
const text = (r: any): string => r?.content?.map((c: any) => c.text).join('\n') ?? '';

async function freshCase(label: string): Promise<{ projectId: string; conn: string }> {
  const projectId = (
    await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'branch naming fixture') RETURNING id`, [
      `brname-${label}-${STAMP}`,
    ])
  ).rows[0].id;
  projectIds.push(projectId);
  const conn = `brname-conn-${label}-${STAMP}`;
  await bindConnectionToProject(conn, projectId);
  return { projectId, conn };
}
async function spineTask(conn: string, title: string): Promise<string> {
  const r = await viaTool('task_create', { title, type: 'feature' }, conn);
  return r.structuredContent.task.id as string;
}
async function namesRows(projectId: string) {
  return (
    await db.query(`SELECT name, spine_id, is_alias FROM branch_names WHERE project_id = $1 ORDER BY name`, [projectId])
  ).rows;
}
async function positionRow(projectId: string) {
  return (await db.query(`SELECT spine_id, opened_at FROM branch_positions WHERE project_id = $1`, [projectId])).rows;
}

afterAll(async () => {
  for (const pid of projectIds) {
    try {
      await db.query('DELETE FROM links WHERE project_id = $1', [pid]);
      await db.query('DELETE FROM branch_names WHERE project_id = $1', [pid]);
      await db.query('DELETE FROM branch_positions WHERE project_id = $1', [pid]);
      await db.query('DELETE FROM contexts WHERE project_id = $1', [pid]);
      await db.query('DELETE FROM tasks WHERE project_id = $1', [pid]);
      await db.query('DELETE FROM technical_decisions WHERE project_id = $1', [pid]);
      await db.query('DELETE FROM sessions WHERE project_id = $1', [pid]);
      await db.query('DELETE FROM projects WHERE id = $1', [pid]);
    } catch { /* teardown noise */ }
  }
  await db.end();
});

describe('branch_open naming cases (DB-backed)', () => {
  test('id+name names an unnamed spine; branchName rides open/current/history', async () => {
    const { projectId, conn } = await freshCase('name');
    const spine = await spineTask(conn, 'spine A');
    const r = await viaTool('branch_open', { id: spine, name: 'mandrel-branch-naming' }, conn);
    expect(r.structuredContent.ok).toBe(true);
    expect(r.structuredContent.position.branchName).toBe('mandrel-branch-naming');
    expect(r.structuredContent.branchName).toBe('mandrel-branch-naming');
    expect(await namesRows(projectId)).toEqual([{ name: 'mandrel-branch-naming', spine_id: spine, is_alias: false }]);

    const cur = await viaTool('branch_current', {}, conn);
    expect(cur.structuredContent.position.branchName).toBe('mandrel-branch-naming');
    const hist = await viaTool('branch_history', { id: spine }, conn);
    expect(hist.structuredContent.spine.branchName).toBe('mandrel-branch-naming');
    expect(hist.structuredContent.branchName).toBe('mandrel-branch-naming');
  });

  test('an unnamed branch reports branchName null on all three renders', async () => {
    const { conn } = await freshCase('unnamed');
    const spine = await spineTask(conn, 'unnamed spine');
    const open = await viaTool('branch_open', { id: spine }, conn);
    expect(open.structuredContent.position.branchName).toBeNull();
    expect((await viaTool('branch_current', {}, conn)).structuredContent.position.branchName).toBeNull();
    expect((await viaTool('branch_history', { id: spine }, conn)).structuredContent.spine.branchName).toBeNull();
  });

  test('rename: new name current, old name an alias that still opens the same spine by name alone', async () => {
    const { projectId, conn } = await freshCase('rename');
    const a = await spineTask(conn, 'spine A');
    const other = await spineTask(conn, 'spine other');
    await viaTool('branch_open', { id: a, name: 'mandrel-old-name' }, conn);
    const r = await viaTool('branch_open', { id: a, name: 'mandrel-new-name' }, conn);
    expect(r.structuredContent.ok).toBe(true);
    expect(r.structuredContent.position.branchName).toBe('mandrel-new-name');
    expect(await namesRows(projectId)).toEqual([
      { name: 'mandrel-new-name', spine_id: a, is_alias: false },
      { name: 'mandrel-old-name', spine_id: a, is_alias: true },
    ]);
    await viaTool('branch_open', { id: other }, conn); // stand elsewhere
    const byAlias = await viaTool('branch_open', { name: 'mandrel-old-name' }, conn);
    expect(byAlias.structuredContent.ok).toBe(true);
    expect(byAlias.structuredContent.position.spineId).toBe(a);
    expect(byAlias.structuredContent.position.branchName).toBe('mandrel-new-name');
    // renaming back to an own alias promotes it; still exactly one current name
    await viaTool('branch_open', { id: a, name: 'mandrel-old-name' }, conn);
    expect(await namesRows(projectId)).toEqual([
      { name: 'mandrel-new-name', spine_id: a, is_alias: true },
      { name: 'mandrel-old-name', spine_id: a, is_alias: false },
    ]);
  });

  test.each(['name', 'alias'])('a name held as %s by another spine -> nameTaken, nothing written, position unmoved', async (heldAs) => {
    const { projectId, conn } = await freshCase(`taken-${heldAs}`);
    const holder = await spineTask(conn, 'holder spine');
    const intruder = await spineTask(conn, 'intruder spine');
    await viaTool('branch_open', { id: holder, name: 'mandrel-held-name' }, conn);
    if (heldAs === 'alias') await viaTool('branch_open', { id: holder, name: 'mandrel-held-newer' }, conn);
    await viaTool('branch_open', { id: intruder }, conn);

    const namesBefore = await namesRows(projectId);
    const posBefore = await positionRow(projectId);
    const r = await viaTool('branch_open', { id: intruder, name: 'mandrel-held-name' }, conn);

    expect(r.structuredContent.ok).toBe(false);
    expect(r.structuredContent.nameTaken).toEqual({
      name: 'mandrel-held-name',
      spineId: holder,
      spineTitle: 'holder spine',
    });
    expect(r.structuredContent.offer).toBe('branch_open mandrel-held-name');
    expect(text(r)).toContain('branch_open mandrel-held-name');
    expect(await namesRows(projectId)).toEqual(namesBefore);
    expect(await positionRow(projectId)).toEqual(posBefore);
    expect(posBefore[0].spine_id).toBe(intruder);
  });

  test('name alone opens the right spine', async () => {
    const { conn } = await freshCase('alone');
    const a = await spineTask(conn, 'spine A');
    const b = await spineTask(conn, 'spine B');
    await viaTool('branch_open', { id: a, name: 'mandrel-alpha-branch' }, conn);
    await viaTool('branch_open', { id: b, name: 'mandrel-beta-branch' }, conn);
    const r = await viaTool('branch_open', { name: 'mandrel-alpha-branch' }, conn);
    expect(r.structuredContent.ok).toBe(true);
    expect(r.structuredContent.position.spineId).toBe(a);
    expect(r.structuredContent.previousPosition.spineId).toBe(b);
  });

  test('unknown name -> create offer, nothing written, position unchanged', async () => {
    const { projectId, conn } = await freshCase('unknown');
    const a = await spineTask(conn, 'spine A');
    await viaTool('branch_open', { id: a }, conn);
    const posBefore = await positionRow(projectId);
    const r = await viaTool('branch_open', { name: 'mandrel-no-such-branch' }, conn);
    expect(r.structuredContent.ok).toBe(false);
    expect(r.structuredContent.offer).toBe('branch_open <spine id> name:mandrel-no-such-branch');
    expect(text(r)).toContain('branch_open <spine id> name:mandrel-no-such-branch');
    expect(await namesRows(projectId)).toEqual([]);
    expect(await positionRow(projectId)).toEqual(posBefore);
  });

  test('id alone behaves as before; a bad name is refused with the prefixes; neither id nor name is rejected', async () => {
    const { projectId, conn } = await freshCase('idonly');
    const a = await spineTask(conn, 'spine A');
    const r = await viaTool('branch_open', { id: a }, conn);
    expect(r.structuredContent.action).toBe('opened');
    expect(await namesRows(projectId)).toEqual([]);

    const bad = await viaTool('branch_open', { id: a, name: 'widgets-thing' }, conn);
    expect(bad.structuredContent.ok).toBe(false);
    for (const p of BRANCH_NAME_PREFIXES) expect(text(bad)).toContain(p);
    expect(await namesRows(projectId)).toEqual([]);

    expect(() => validateToolArguments('branch_open', {})).toThrow();
  });

  test('a name is never reused after its branch is closed', async () => {
    const { projectId, conn } = await freshCase('closed');
    const a = await spineTask(conn, 'spine A');
    const b = await spineTask(conn, 'spine B');
    await viaTool('branch_open', { id: a, name: 'mandrel-closed-name' }, conn);
    await viaTool('branch_close', {}, conn);
    const r = await viaTool('branch_open', { id: b, name: 'mandrel-closed-name' }, conn);
    expect(r.structuredContent.nameTaken.spineId).toBe(a);
    expect(await namesRows(projectId)).toHaveLength(1);
  });
});

describe('the project\'s own name is a valid branch prefix', () => {
  async function namedProject(name: string): Promise<{ projectId: string; conn: string }> {
    const projectId = (
      await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'branch prefix fixture') RETURNING id`, [name])
    ).rows[0].id;
    projectIds.push(projectId);
    const conn = `brname-conn-${name}-${STAMP}`;
    await bindConnectionToProject(conn, projectId);
    return { projectId, conn };
  }

  test('inside project ridgy `ridgy-core` writes a charter and opens; the same name in project `other` is refused', async () => {
    const ridgy = await namedProject('ridgy');
    const r = await viaTool('branch_open', { name: 'ridgy-core', purpose: 'ridgy core work' }, ridgy.conn);
    expect(r.isError, text(r)).toBeFalsy();
    expect(r.structuredContent.ok).toBe(true);
    expect(r.structuredContent.position.branchName).toBe('ridgy-core');
    const rows = await namesRows(ridgy.projectId);
    expect(rows.map((x: any) => x.name)).toEqual(['ridgy-core']);
    const charter = await db.query(
      `SELECT content FROM contexts WHERE project_id = $1 AND id = $2`, [ridgy.projectId, rows[0].spine_id]);
    expect(charter.rows[0].content).toContain('Branch charter: ridgy-core');

    const other = await namedProject('other');
    const refused = await viaTool('branch_open', { name: 'ridgy-core', purpose: 'not mine' }, other.conn);
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent.nameRefused).toBe(true);
    expect(text(refused)).toContain("this project's prefix 'other'");
    expect(text(refused)).toContain('mandrel, backstory');
    expect(await namesRows(other.projectId)).toEqual([]);
    expect(await positionRow(other.projectId)).toEqual([]);
  });

  test('per-project uniqueness still holds: a second spine opening `ridgy-core` -> nameTaken', async () => {
    // projects.name is UNIQUE, so reuse the project the first test created.
    const { rows } = await db.query(`SELECT id FROM projects WHERE name = 'ridgy'`);
    const projectId = rows[0].id;
    const conn = `brname-conn-ridgy-${STAMP}`;
    const second = await spineTask(conn, 'second spine');
    const r = await viaTool('branch_open', { id: second, name: 'ridgy-core' }, conn);
    expect(r.isError).toBe(true);
    expect(r.structuredContent.nameTaken).toBeDefined();
    expect((await namesRows(projectId)).length).toBe(1);
  });
});

describe('uniqueness is the database\'s (migration 112)', () => {
  test('duplicate (project_id, name) fails on the unique constraint; same name in another project succeeds', async () => {
    const p1 = (await freshCase('uq1')).projectId;
    const p2 = (await freshCase('uq2')).projectId;
    const ins = (pid: string, spine: string, name: string, alias = false) =>
      db.query(
        `INSERT INTO branch_names (project_id, name, spine_id, spine_type, is_alias) VALUES ($1,$2,$3,'task',$4)`,
        [pid, name, spine, alias],
      );
    const s1 = '11111111-1111-4111-8111-111111111111';
    const s2 = '22222222-2222-4222-8222-222222222222';
    await ins(p1, s1, 'mandrel-dup-name');
    await expect(ins(p1, s2, 'mandrel-dup-name')).rejects.toMatchObject({
      code: '23505',
      constraint: 'branch_names_project_name_key',
    });
    await expect(ins(p2, s2, 'mandrel-dup-name')).resolves.toBeDefined();
    // exactly one non-alias name per spine
    await expect(ins(p1, s1, 'mandrel-second-name')).rejects.toMatchObject({ code: '23505' });
    await expect(ins(p1, s1, 'mandrel-second-name', true)).resolves.toBeDefined();
  });
});

describe('spineTitle ellipsis (branch routes)', () => {
  test('a context longer than 60 chars ends in …; a short one does not', async () => {
    const { conn } = await freshCase('title');
    const long = 'L'.repeat(40) + ' ' + 'm'.repeat(40);
    const shortText = 'a short spine context';
    const longCtx = (await viaTool('context_store', { content: long, type: 'note' }, conn)).structuredContent.context.id;
    const shortCtx = (await viaTool('context_store', { content: shortText, type: 'note' }, conn)).structuredContent.context.id;

    const lo = await viaTool('branch_open', { id: longCtx }, conn);
    expect(lo.structuredContent.position.spineTitle).toBe(long.slice(0, 60) + '…');
    const so = await viaTool('branch_open', { id: shortCtx }, conn);
    expect(so.structuredContent.position.spineTitle).toBe(shortText);
    expect(so.structuredContent.position.spineTitle.endsWith('…')).toBe(false);
  });

  test('a task spine and a decision spine each render the record\'s own title', async () => {
    const { projectId, conn } = await freshCase('rectitle');
    const taskTitle = `spine task title ${STAMP}`;
    const decisionTitle = `spine decision title ${STAMP}`;
    const taskId = await spineTask(conn, taskTitle);
    const decisionId = (
      await db.query(
        `INSERT INTO technical_decisions
           (project_id, decision_type, title, description, rationale, impact_level)
         VALUES ($1, 'architecture', $2, 'spine decision description', 'spine decision rationale', 'low')
         RETURNING id`,
        [projectId, decisionTitle],
      )
    ).rows[0].id as string;

    const to = await viaTool('branch_open', { id: taskId }, conn);
    expect(to.structuredContent.position.spineTitle).toBe(taskTitle);
    const dof = await viaTool('branch_open', { id: decisionId }, conn);
    expect(dof.structuredContent.position.spineTitle).toBe(decisionTitle);
  });

  test('the idResolver candidate list follows the same rule', async () => {
    const { projectId, conn } = await freshCase('cand');
    // Two contexts sharing an 8-hex prefix force an ambiguity whose candidates carry labels.
    const prefix = 'abcdef12';
    const mk = async (suffix: string, content: string) => {
      const id = `${prefix}-0000-4000-8000-${suffix}`;
      await db.query(
        `INSERT INTO contexts (id, project_id, context_type, content) VALUES ($1,$2,'note',$3)`,
        [id, projectId, content],
      );
    };
    const long = 'Q'.repeat(90);
    await mk('000000000001', long);
    await mk('000000000002', 'tiny');
    let err: any;
    try {
      await resolveMintEndpoint('context', prefix, projectId);
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(AmbiguousIdError);
    const labels: string[] = err.candidates.map((c: any) => c.label);
    expect(labels.find((l) => l.includes('QQQ'))).toBe(`note: "${'Q'.repeat(60)}…"`);
    expect(labels.find((l) => l.includes('tiny'))).toBe('note: "tiny"');
    void conn;
  });
});
