/**
 * project_switch and project_delete on the unit of work, driven through routeExecutor with a
 * CallContext against the run database.
 *
 *   1. A switch writes its principal_project_state rows and EXACTLY ONE op_events row
 *      (op_id project_switch, effect scope-switch, target and project the switched-to id,
 *      data.key_kinds the kinds of key written).
 *   2. A forced op_events append failure rolls the state rows back and the switch returns an error.
 *   3. An unresolved principal's switch writes no state row and no event.
 *   4. project_delete with confirm writes exactly one op_events row (op_id project_delete, target
 *      the project), and that row, and an earlier row naming the project, are still present after
 *      the delete (op_events has no foreign key to projects).
 *
 * Env is set with vi.stubEnv and restored with vi.unstubAllEnvs in afterAll inside a finally.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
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

const SCRATCH = requireScratchDb('PSD');
const PRINCIPAL_ID = '33a00000-0000-4000-8000-33a000000001';
const PNAMES = ['psd-itest-p1', 'psd-itest-p2', 'psd-itest-doomed'];
const ACTOR = 'psd-actor';
const CONN = 'c1';
const principal: Principal = { status: 'resolved', id: PRINCIPAL_ID, kind: 'human', handle: 'psd-a', role: 'admin' };

let pool: Pool;
let pid: [string, string, string];
let routes: typeof import('../routes/index.js');
let appDb: { end: () => Promise<void> };

const ctx = (p: Principal = principal): RouteContext => ({
  connectionId: CONN,
  declaredConnectionId: CONN,
  identified: true,
  actor: ACTOR,
  call: testCallContext({ actor: ACTOR, declared: { connectionId: CONN } }, p),
});
const call = (tool: string, args: Record<string, unknown> = {}, c: RouteContext = ctx()) =>
  routes.routeExecutor(tool, args, c) as Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
const textOf = (r: { content: Array<{ text: string }> }) => r.content.map((c) => c.text).join('\n');
const stateRows = async () =>
  (await pool.query('SELECT key_kind, project_id FROM principal_project_state WHERE principal_id = $1 ORDER BY scope_key', [PRINCIPAL_ID])).rows;
const events = async (opId: string, projectId: string) =>
  (await pool.query('SELECT * FROM op_events WHERE op_id = $1 AND project_id = $2 ORDER BY seq', [opId, projectId])).rows;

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
  await pool.query('DELETE FROM projects WHERE name = ANY($1)', [PNAMES]);
  for (const n of PNAMES) await pool.query('INSERT INTO projects (name) VALUES ($1)', [n]);
  const rows = (await pool.query('SELECT id, name FROM projects WHERE name = ANY($1)', [PNAMES])).rows;
  pid = PNAMES.map((n) => rows.find((r) => r.name === n).id as string) as [string, string, string];
  await pool.query(
    `INSERT INTO principals (id, username, email, password_hash, role, is_active)
     VALUES ($1,'psd-a','psd-a@x.test','$2b$04$notarealhashnotarealhashno','admin',true)`,
    [PRINCIPAL_ID]
  );
  routes = await import('../routes/index.js');
  appDb = (await import('../config/database.js')).db as never;
}, 120000);

afterAll(async () => {
  try {
    if (pool) {
      const ids = pid ?? [];
      await pool.query('DELETE FROM op_events WHERE project_id = ANY($1)', [ids]).catch(() => {});
      await pool.query('DELETE FROM principal_project_state WHERE principal_id = $1', [PRINCIPAL_ID]).catch(() => {});
      await pool.query('DELETE FROM sessions WHERE project_id = ANY($1)', [ids]).catch(() => {});
      await pool.query('DELETE FROM principals WHERE id = $1', [PRINCIPAL_ID]);
      await pool.query('DELETE FROM projects WHERE name = ANY($1)', [PNAMES]);
      await pool.end();
    }
    if (appDb) await appDb.end().catch(() => {});
  } finally {
    vi.unstubAllEnvs();
  }
});

beforeEach(async () => {
  fail.on = false;
  await pool.query('DELETE FROM principal_project_state WHERE principal_id = $1', [PRINCIPAL_ID]);
  await pool.query('DELETE FROM op_events WHERE op_id = ANY($1) AND project_id = ANY($2)', [['project_switch', 'project_delete'], pid]);
});

describe('project_switch runs on the unit of work', () => {
  it('writes its state rows and exactly one scope-switch op_events row', async () => {
    const sw = await call('project_switch', { project: PNAMES[1] });
    expect(sw.isError).not.toBe(true);

    expect(await stateRows()).toEqual([
      { key_kind: 'handle', project_id: pid[1] },
      { key_kind: 'declared', project_id: pid[1] },
    ]);
    const rows = await events('project_switch', pid[1]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      op_id: 'project_switch',
      effect: 'scope-switch',
      outcome: 'ok',
      target_type: 'project',
      target_id: pid[1],
      project_id: pid[1],
      principal_id: PRINCIPAL_ID,
      data: { key_kinds: 'declared,handle' },
    });
  }, 60000);

  it('a forced append failure leaves no new state row and the switch returns an error', async () => {
    expect((await call('project_switch', { project: PNAMES[0] })).isError).not.toBe(true);
    const before = await stateRows();

    fail.on = true;
    const sw = await call('project_switch', { project: PNAMES[1] });
    fail.on = false;

    expect(sw.isError).toBe(true);
    expect(textOf(sw)).toContain('stub append failure');
    expect(await stateRows()).toEqual(before);
    expect(before.every((r: { project_id: string }) => r.project_id === pid[0])).toBe(true);
    expect(await events('project_switch', pid[1])).toHaveLength(0);
  }, 60000);

  it('an unresolved principal writes no state row and no event', async () => {
    const unknown: Principal = { status: 'unknown', reason: 'psd-test' };
    const sw = await call('project_switch', { project: PNAMES[1] }, ctx(unknown));
    expect(sw.isError).toBe(true);
    expect(textOf(sw)).toContain('[PROJECT_ACCESS_DENIED]');
    expect(await stateRows()).toEqual([]);
    expect(await events('project_switch', pid[1])).toHaveLength(0);
  }, 60000);
});

describe('project_delete runs on the unit of work', () => {
  const seedChild = () =>
    pool.query(`INSERT INTO contexts (project_id, context_type, content) VALUES ($1, 'note', 'psd-child')`, [pid[2]]);

  it('with confirm writes one event, and it survives the delete along with an earlier row naming the project', async () => {
    await seedChild();
    await pool.query(
      `INSERT INTO op_events (event_id, op_id, effect, outcome, project_id, target_type, target_id, schema_version)
       VALUES (gen_random_uuid(), 'project_update', 'write', 'ok', $1, 'project', $1, 1)`,
      [pid[2]]
    );

    const del = await call('project_delete', { project: PNAMES[2], confirm: true });
    expect(del.isError).not.toBe(true);
    expect((await pool.query('SELECT 1 FROM projects WHERE id = $1', [pid[2]])).rowCount).toBe(0);

    const rows = await events('project_delete', pid[2]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ op_id: 'project_delete', effect: 'write', outcome: 'ok', target_type: 'project', target_id: pid[2], principal_id: PRINCIPAL_ID });
    expect(await events('project_update', pid[2])).toHaveLength(1);
  }, 60000);

  it('a forced append failure rolls the delete back', async () => {
    await pool.query('DELETE FROM contexts WHERE content = $1', ['psd-child']);
    await pool.query('INSERT INTO projects (id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING', [pid[2], PNAMES[2]]);
    fail.on = true;
    const del = await call('project_delete', { project: PNAMES[2], confirm: true });
    fail.on = false;
    expect(del.isError).toBe(true);
    expect((await pool.query('SELECT 1 FROM projects WHERE id = $1', [pid[2]])).rowCount).toBe(1);
    expect(await events('project_delete', pid[2])).toHaveLength(0);
  }, 60000);
});
