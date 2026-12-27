/**
 * project_switch persistence (W3.2 punch 15), driven through
 * routeExecutor against the run database.
 *
 *   1. A switch writes principal_project_state ONLY, and after a restart the principal's
 *      unbound context_store and getInteractiveProjectId still answer the switched project (C-1).
 *   2. A failed upsert FAILS the switch (error result, next resolution unchanged). An unresolved
 *      principal is refused with [PROJECT_SCOPE_UNRESOLVED]; a call with no CallContext is refused.
 *   3. The sweep deletes exactly the stale 'transport' row.
 *
 * Env is set with vi.stubEnv and restored with vi.unstubAllEnvs in afterAll inside a finally.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { testCallContext } from './helpers/testCallContext.js';
import type { Principal } from '../identity/resolvePrincipal.js';
import type { RouteContext } from '../routes/index.js';
import { TRANSPORT_STATE_SWEEP_AGE_SEC } from '../config/scopeResolutionConfig.js';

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

/** The repo's upsert, passed through unless `fail.on` is set (a test double, not a spy on a mock DB). */
const fail = vi.hoisted(() => ({ on: false }));
vi.mock('../repos/principalProjectStateRepo.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../repos/principalProjectStateRepo.js')>();
  return {
    ...real,
    upsertPrincipalProjectState: vi.fn(async (...args: Parameters<typeof real.upsertPrincipalProjectState>) => {
      if (fail.on) throw new Error('stub upsert failure');
      return real.upsertPrincipalProjectState(...args);
    }),
  };
});

const SCRATCH = requireScratchDb('PSP');
const PRINCIPAL_ID = '15a00000-0000-4000-8000-15a000000001';
const PNAMES = ['psp-itest-p1', 'psp-itest-p2', 'psp-itest-p3'];
const ACTOR = 'psp-actor';
const CONN = 'c1';
const STAMP = `psp-${Date.now()}`;
const principal: Principal = { status: 'resolved', id: PRINCIPAL_ID, kind: 'human', handle: 'psp-a', role: 'admin' };

let pool: Pool;
let pid: [string, string, string];
let handler: typeof import('../handlers/project.js').projectHandler;
let routes: typeof import('../routes/index.js');
let scope: typeof import('../services/effectiveProjectScope.js');
let sweeper: typeof import('../services/principalStateSweeper.js');
let handleKey: string;
let appDb: { query: (...a: unknown[]) => Promise<unknown>; end: () => Promise<void> };
let seq = 0;

/** A fresh RouteContext (a fresh CallContext, as every request builds) for the fixture principal. */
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

async function storeUnbound(): Promise<string | null> {
  const marker = `${STAMP}-${seq++}`;
  const res = await call('context_store', { content: marker, type: 'note' });
  expect(res.isError).not.toBe(true);
  return (await pool.query('SELECT project_id FROM contexts WHERE content = $1', [marker])).rows[0]?.project_id ?? null;
}
const stateRows = async () =>
  (await pool.query('SELECT scope_key, key_kind, project_id FROM principal_project_state WHERE principal_id = $1 ORDER BY scope_key', [PRINCIPAL_ID])).rows;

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
     VALUES ($1,'psp-a','psp-a@x.test','$2b$04$notarealhashnotarealhashno','admin',true)`,
    [PRINCIPAL_ID]
  );

  handler = (await import('../handlers/project.js')).projectHandler;
  routes = await import('../routes/index.js');
  scope = await import('../services/effectiveProjectScope.js');
  sweeper = await import('../services/principalStateSweeper.js');
  handleKey = (await import('../services/actorProjectDefaults.js')).actorProjectKey(ACTOR) as string;
  appDb = (await import('../config/database.js')).db as never;
}, 120000);

afterAll(async () => {
  try {
    if (pool) {
      const ids = pid ?? [];
      await pool.query('DELETE FROM contexts WHERE content LIKE $1', [`${STAMP}-%`]).catch(() => {});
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
  vi.restoreAllMocks();
  fail.on = false;
  await pool.query('DELETE FROM principal_project_state WHERE principal_id = $1', [PRINCIPAL_ID]);
});

describe('principal: a switch persists only principal_project_state', () => {
  it('writes no RAM slot, and survives a restart (C-1)', async () => {
    const sw = await call('project_switch', { project: PNAMES[1] });
    expect(sw.isError).not.toBe(true);

    expect(await stateRows()).toEqual([
      { scope_key: handleKey, key_kind: 'handle', project_id: pid[1] },
      { scope_key: `${handleKey}|${CONN}`, key_kind: 'declared', project_id: pid[1] },
    ]);

    expect(await storeUnbound()).toBe(pid[1]);
    const fresh = ctx();
    const interactive = await scope.runWithProjectScope(
      { connectionId: CONN, actor: ACTOR, call: fresh.call },
      () => handler.getInteractiveProjectId()
    );
    expect(interactive).toBe(pid[1]);
  }, 60000);

  it('a call with no CallContext is refused and writes nothing', async () => {
    await expect(
      scope.runWithProjectScope({ connectionId: CONN, actor: ACTOR }, () => handler.switchProject(PNAMES[2], CONN))
    ).rejects.toThrow('[PROJECT_SCOPE_UNRESOLVED]');
    expect(await stateRows()).toEqual([]);
  }, 60000);
});

describe('principal: a switch that cannot be persisted fails', () => {
  it('a rejecting upsert returns an error result and the next unbound resolution is unchanged', async () => {
    expect((await call('project_switch', { project: PNAMES[0] })).isError).not.toBe(true);
    expect(await storeUnbound()).toBe(pid[0]);

    fail.on = true;
    const sw = await call('project_switch', { project: PNAMES[1] });
    expect(sw.isError).toBe(true);
    expect(textOf(sw)).toContain('stub upsert failure');
    fail.on = false;

    expect((await stateRows()).map((r) => r.project_id)).toEqual([pid[0], pid[0]]);
    expect(await storeUnbound()).toBe(pid[0]);
  }, 60000);

  it('an unresolved principal naming a project is refused 403 [PROJECT_ACCESS_DENIED] and nothing is written', async () => {
    const unknown: Principal = { status: 'unknown', reason: 'psp-test' };
    const sw = await call('project_switch', { project: PNAMES[1] }, ctx(unknown));
    expect(sw.isError).toBe(true);
    expect(textOf(sw)).toContain('[PROJECT_ACCESS_DENIED]');
    expect(await stateRows()).toEqual([]);
  }, 60000);

});

describe('the transport-row sweep', () => {
  const insert = (scopeKey: string, kind: string, ageSec: number) =>
    pool.query(
      `INSERT INTO principal_project_state (principal_id, scope_key, key_kind, project_id, updated_at)
       VALUES ($1,$2,$3,$4, now() - make_interval(secs => $5))`,
      [PRINCIPAL_ID, scopeKey, kind, pid[0], ageSec]
    );
  const seed = async () => {
    const stale = TRANSPORT_STATE_SWEEP_AGE_SEC + 3600;
    await insert('psp-a|old-transport', 'transport', stale);
    await insert('psp-a', 'handle', stale);
    await insert('psp-a|old-declared', 'declared', stale);
    await insert('psp-a|new-transport', 'transport', 60);
  };
  const keys = async () => (await stateRows()).map((r) => r.scope_key);

  it('deletes exactly the old transport row', async () => {
    await seed();
    const run = await sweeper.PrincipalStateSweeper.runOnce(appDb as never);
    expect(run.skipped).toBe(false);
    expect(await keys()).toEqual(['psp-a', 'psp-a|new-transport', 'psp-a|old-declared']);
  }, 60000);
});
