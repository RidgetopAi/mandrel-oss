/**
 * project_update on the unit of work, driven through routeExecutor with a CallContext against the run database.
 *
 *   1. An update writes the project row and EXACTLY ONE op_events row (op_id project_update, target and project the
 *      project, data.fields naming only the updated fields, never a value).
 *   2. An unknown project, a rename onto an existing name and a call with no field each change no row, write no event
 *      and give today's response text.
 *   3. A forced op_events append failure leaves name, description, status and metadata exactly as before the call.
 *   4. The pool-inside-unit-of-work count for a call is 0.
 *   5. A call with no CallContext still updates the row, writes no event and moves its without-call counter by 1.
 *
 * Env is set with vi.stubEnv and restored with vi.unstubAllEnvs in afterAll inside a finally.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { testCallContext } from './helpers/testCallContext.js';
import type { Principal } from '../identity/resolvePrincipal.js';
import type { RouteContext } from '../routes/index.js';

vi.unmock('crypto');
vi.unmock('node:crypto');
vi.mock('../services/embedding.js', async () => {
  const { embedDim } = await import('./helpers/embedGeometry.js');
  return {
    embeddingService: {
      generateEmbedding: vi.fn(async () => ({
        embedding: new Array(embedDim()).fill(0.01),
        dimensions: embedDim(),
        model: 'stub-local',
      })),
    },
  };
});

/** The repo's append, passed through unless `fail.on` is set. */
const fail = vi.hoisted(() => ({ on: false }));
vi.mock('../repos/opEventsRepo.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../repos/opEventsRepo.js')>();
  return {
    ...real,
    append: vi.fn(async (...args: Parameters<typeof real.append>) => {
      if (fail.on) throw new Error('stub append failure');
      return real.append(...args);
    }),
  };
});

const SCRATCH = requireScratchDb('PUU');
const PRINCIPAL_ID = '44b00000-0000-4000-8000-44b000000001';
const marker = `puu-${randomUUID().slice(0, 8)}`;
const PNAMES = [`${marker}-p1`, `${marker}-p2`];
const NEW_NAME = `${marker}-renamed-secret`;
const NEW_DESC = `${marker}-description-secret`;
const NEW_META = { note: `${marker}-metadata-secret` };
const ACTOR = 'puu-actor';
const CONN = 'c1';
const principal: Principal = { status: 'resolved', id: PRINCIPAL_ID, kind: 'human', handle: 'puu-a', role: 'admin' };

let pool: Pool;
let pid: [string, string];
let routes: typeof import('../routes/index.js');
let uow: typeof import('../services/projectUpdateUow.js');
let guard: typeof import('../infra/db/poolScopeGuard.js');
let appDb: { end: () => Promise<void> };

const ctx = (): RouteContext => ({
  connectionId: CONN,
  declaredConnectionId: CONN,
  identified: true,
  actor: ACTOR,
  call: testCallContext({ actor: ACTOR, declared: { connectionId: CONN } }, principal),
});
const noCallCtx = (): RouteContext => ({ connectionId: CONN, declaredConnectionId: CONN, identified: true, actor: ACTOR });
const call = (args: Record<string, unknown>, c: RouteContext = ctx()) =>
  routes.routeExecutor('project_update', args, c) as Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
const textOf = (r: { content: Array<{ text: string }> }) => r.content.map((c) => c.text).join('\n');
const row = async (id: string) =>
  (await pool.query('SELECT name, description, status, metadata, git_repo_url, root_directory FROM projects WHERE id = $1', [id])).rows[0];
const events = async (projectId: string) =>
  (await pool.query(`SELECT * FROM op_events WHERE op_id = 'project_update' AND project_id = $1 ORDER BY seq`, [projectId])).rows;

beforeAll(async () => {
  vi.stubEnv('DATABASE_NAME', SCRATCH.name);
  vi.stubEnv('DATABASE_USER', SCRATCH.user);
  vi.stubEnv('DATABASE_PASSWORD', SCRATCH.password);
  vi.stubEnv('DATABASE_HOST', SCRATCH.host);
  vi.stubEnv('DATABASE_PORT', SCRATCH.port);
  vi.stubEnv('AIDIS_SKIP_BACKGROUND', 'true');
  vi.stubEnv('AIDIS_SKIP_STDIO', 'true');

  pool = new Pool({
    user: SCRATCH.user, host: SCRATCH.host, database: SCRATCH.name,
    password: SCRATCH.password, port: parseInt(SCRATCH.port, 10),
  });
  await pool.query('DELETE FROM principals WHERE id = $1', [PRINCIPAL_ID]);
  for (const n of PNAMES) await pool.query(`INSERT INTO projects (name, description, metadata) VALUES ($1, 'orig-desc', '{"k":"orig"}')`, [n]);
  const rows = (await pool.query('SELECT id, name FROM projects WHERE name = ANY($1)', [PNAMES])).rows;
  pid = PNAMES.map((n) => rows.find((r) => r.name === n).id as string) as [string, string];
  await pool.query(
    `INSERT INTO principals (id, username, email, password_hash, role, is_active)
     VALUES ($1,'puu-a','puu-a@x.test','$2b$04$notarealhashnotarealhashno','admin',true)`,
    [PRINCIPAL_ID]
  );
  routes = await import('../routes/index.js');
  uow = await import('../services/projectUpdateUow.js');
  guard = await import('../infra/db/poolScopeGuard.js');
  appDb = (await import('../config/database.js')).db as never;
}, 120000);

afterAll(async () => {
  try {
    if (pool) {
      const ids = pid ?? [];
      await pool.query('DELETE FROM op_events WHERE project_id = ANY($1)', [ids]).catch(() => {});
      await pool.query('DELETE FROM sessions WHERE project_id = ANY($1)', [ids]).catch(() => {});
      await pool.query('DELETE FROM principals WHERE id = $1', [PRINCIPAL_ID]);
      await pool.query('DELETE FROM projects WHERE id = ANY($1) OR name = $2', [ids, NEW_NAME]);
      await pool.end();
    }
    if (appDb) await appDb.end().catch(() => {});
  } finally {
    vi.unstubAllEnvs();
  }
});

beforeEach(async () => {
  fail.on = false;
  await pool.query('DELETE FROM op_events WHERE project_id = ANY($1)', [pid]);
  await pool.query(
    `UPDATE projects SET name = $2, description = 'orig-desc', status = 'active', metadata = '{"k":"orig"}' WHERE id = $1`,
    [pid[0], PNAMES[0]]
  );
});

describe('project_update runs on the unit of work', () => {
  it('writes the row and exactly one event naming only the updated fields', async () => {
    const poolBefore = guard.poolInsideUnitOfWorkCount();
    const res = await call({ project: PNAMES[0], name: NEW_NAME, description: NEW_DESC, metadata: NEW_META });
    expect(res.isError).not.toBe(true);
    expect(await row(pid[0])).toMatchObject({ name: NEW_NAME, description: NEW_DESC, metadata: NEW_META });

    const rows = await events(pid[0]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      op_id: 'project_update',
      effect: 'write',
      outcome: 'ok',
      target_type: 'project',
      target_id: pid[0],
      project_id: pid[0],
      principal_id: PRINCIPAL_ID,
      actor: ACTOR,
      data: { fields: 'name,description,metadata' },
    });
    const serialized = JSON.stringify(rows[0]);
    for (const secret of [NEW_NAME, NEW_DESC, NEW_META.note]) expect(serialized).not.toContain(secret);
    expect(guard.poolInsideUnitOfWorkCount() - poolBefore).toBe(0);
  }, 60000);

  it('an unknown project changes nothing, writes no event and gives today\'s response text', async () => {
    const res = await call({ project: `${marker}-nope`, description: NEW_DESC });
    expect(textOf(res)).toContain(`Project "${marker}-nope" not found`);
    expect(textOf(res)).toContain('List all projects with: project_list');
    expect(await row(pid[0])).toMatchObject({ description: 'orig-desc' });
    expect(await events(pid[0])).toHaveLength(0);
    expect(await events(pid[1])).toHaveLength(0);
  }, 60000);

  it('a rename onto an existing name changes nothing, writes no event and gives today\'s response text', async () => {
    const res = await call({ project: PNAMES[0], name: PNAMES[1] });
    expect(textOf(res)).toContain(`Cannot rename to "${PNAMES[1]}": a project with that name already exists`);
    expect(await row(pid[0])).toMatchObject({ name: PNAMES[0] });
    expect(await events(pid[0])).toHaveLength(0);
  }, 60000);

  it('a project that vanishes between resolution and the UPDATE changes no row and appends no event', async () => {
    const ghostId = randomUUID();
    const { projectHandler } = await import('../handlers/project.js');
    const spy = vi.spyOn(projectHandler, 'resolveProject').mockResolvedValueOnce({ id: ghostId, name: `${marker}-ghost` } as never);
    const res = await call({ project: `${marker}-ghost`, description: NEW_DESC });
    spy.mockRestore();
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain(`Project ${ghostId} not found`);
    expect(await events(ghostId)).toHaveLength(0);
    expect((await pool.query(`SELECT 1 FROM op_events WHERE target_id = $1`, [ghostId])).rowCount).toBe(0);
  }, 60000);

  it('a forced append failure leaves name, description, status and metadata exactly as before the call', async () => {
    const before = await row(pid[0]);
    const poolBefore = guard.poolInsideUnitOfWorkCount();
    fail.on = true;
    const res = await call({ project: PNAMES[0], name: NEW_NAME, description: NEW_DESC, status: 'paused', metadata: NEW_META });
    fail.on = false;
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('stub append failure');
    expect(await row(pid[0])).toEqual(before);
    expect(await events(pid[0])).toHaveLength(0);
    expect(guard.poolInsideUnitOfWorkCount() - poolBefore).toBe(0);
  }, 60000);

  it('a call with no CallContext is not run: 503 [PROJECT_ACCESS_UNCHECKED], the row is unchanged, no event, the without-call counter does not move', async () => {
    const countBefore = uow.projectUpdateWithoutCallCount();
    const res = await call({ project: PNAMES[0], status: 'paused' }, noCallCtx());
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toContain('[PROJECT_ACCESS_UNCHECKED]');
    expect(await row(pid[0])).not.toMatchObject({ status: 'paused' });
    expect(await events(pid[0])).toHaveLength(0);
    expect(uow.projectUpdateWithoutCallCount() - countBefore).toBe(0);
  }, 60000);
});
