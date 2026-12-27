/**
 * project_list under enforced authorize, driven through routeExecutor against the run database.
 *
 *   - a role 'user' principal granted one of >= 2 projects gets only that project (total 1, returned 1);
 *     an admin and a service principal get every project and issue no grant query; a viewer grant is visible;
 *     an unchecked principal, and a grant read that fails, answer 503 [PROJECT_ACCESS_UNCHECKED]
 *   - visibleProjectsFor: the user sees exactly the granted project (also as a viewer); admin and
 *     service see every row or null; an unknown principal sees none.
 *   - the route pages over projectsForListing: a strict-subset listing is what total/returned/text report.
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

const listingOverride = vi.hoisted(() => ({ pick: null as null | ((rows: unknown[]) => unknown[]) }));
vi.mock('../services/projectListVisibility.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../services/projectListVisibility.js')>();
  return {
    ...real,
    projectsForListing: vi.fn(async (rows: { id: string }[], call: never) =>
      listingOverride.pick ? (listingOverride.pick(rows) as { id: string }[]) : real.projectsForListing(rows, call)
    ),
  };
});

const SCRATCH = requireScratchDb('AZPL');
const ID_USER = '5d000000-0000-4000-8000-5d0000000001';
const ID_ADMIN = '5d000000-0000-4000-8000-5d0000000002';
const ID_SERVICE = '5d000000-0000-4000-8000-5d0000000003';
const ID_NOBODY = '5d000000-0000-4000-8000-5d0000000009';
const PRINCIPAL_IDS = [ID_USER, ID_ADMIN, ID_SERVICE];
const PNAMES = ['azpl-itest-granted', 'azpl-itest-other'];
const ACTOR = 'azpl-actor';
const CONN = 'azpl-conn';
const GRANT_SQL = 'SELECT project_id, role FROM project_members WHERE user_id = $1';

const principals = {
  user: { status: 'resolved', id: ID_USER, kind: 'human', handle: 'azpl-user', role: 'user' },
  admin: { status: 'resolved', id: ID_ADMIN, kind: 'human', handle: 'azpl-admin', role: 'admin' },
  service: { status: 'resolved', id: ID_SERVICE, kind: 'service', handle: 'azpl-service', role: 'service' },
  unknown: { status: 'unknown', reason: 'azpl-test-unknown' },
  unchecked: { status: 'unchecked', reason: 'azpl-test-unchecked' },
} as const satisfies Record<string, Principal>;
type Who = keyof typeof principals;

let pool: Pool;
let granted: string;
let summary: typeof import('../identity/callSummary.js');
let routes: typeof import('../routes/index.js');
let enforce: typeof import('../services/authorizeEnforce.js');
let vis: typeof import('../services/projectListVisibility.js');
let appDb: { query: (...a: unknown[]) => Promise<unknown>; end: () => Promise<void> };

const ctxFor = (who: Who): RouteContext => ({
  connectionId: CONN,
  declaredConnectionId: CONN,
  identified: true,
  actor: ACTOR,
  call: testCallContext({ actor: ACTOR, declared: { connectionId: CONN }, credential: { kind: 'static' } }, principals[who]),
});

type Res = { isError?: boolean; transportStatus?: number; structuredContent?: any; content: Array<{ text: string }> };
const list = async (who: Who, args: Record<string, unknown> = { limit: 100 }) =>
  (await routes.routeExecutor('project_list', { includeStats: false, ...args }, ctxFor(who))) as Res;

const grantReads = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.filter((c) => typeof c[0] === 'string' && (c[0] as string).includes(GRANT_SQL));
const ids = (res: Res): string[] => res.structuredContent.results.map((r: { id: string }) => r.id);
const setRole = (role: string) =>
  pool.query('UPDATE project_members SET role = $1 WHERE user_id = $2 AND project_id = $3', [role, ID_USER, granted]);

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
  await pool.query('DELETE FROM principals WHERE id = ANY($1)', [PRINCIPAL_IDS]);
  await pool.query('DELETE FROM projects WHERE name = ANY($1)', [PNAMES]);
  for (const n of PNAMES) await pool.query('INSERT INTO projects (name) VALUES ($1)', [n]);
  granted = (await pool.query('SELECT id FROM projects WHERE name = $1', [PNAMES[0]])).rows[0].id;
  for (const [id, handle, role] of [[ID_USER, 'azpl-user', 'user'], [ID_ADMIN, 'azpl-admin', 'admin'], [ID_SERVICE, 'azpl-service', 'service']]) {
    await pool.query(
      `INSERT INTO principals (id, username, email, password_hash, role, is_active)
       VALUES ($1,$2,$3,'$2b$04$notarealhashnotarealhashno',$4,true)`,
      [id, handle, `${handle}@x.test`, role]
    );
  }
  await pool.query('INSERT INTO project_members (user_id, project_id) VALUES ($1,$2)', [ID_USER, granted]);

  summary = await import('../identity/callSummary.js');
  routes = await import('../routes/index.js');
  enforce = await import('../services/authorizeEnforce.js');
  vis = await import('../services/projectListVisibility.js');
  appDb = (await import('../config/database.js')).db as never;
}, 120000);

afterAll(async () => {
  try {
    if (pool) {
      await pool.query('DELETE FROM sessions WHERE project_id IN (SELECT id FROM projects WHERE name = ANY($1))', [PNAMES]).catch(() => {});
      await pool.query('DELETE FROM principals WHERE id = ANY($1)', [PRINCIPAL_IDS]);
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
  listingOverride.pick = null;
  enforce.resetAuthorizeLogDedupe();
  summary.flushCallSummary();
  await setRole('editor');
});

describe('project_list shows a caller only the projects it holds a grant for', () => {
  it('a user gets only its granted project (total 1, returned 1); admin and service get every project and read no grants', async () => {
    const adminRes = await list('admin');
    expect(adminRes.isError).not.toBe(true);
    const total = adminRes.structuredContent.total as number;
    expect(total).toBeGreaterThanOrEqual(2);

    const probe = vi.spyOn(appDb, 'query');
    const userRes = await list('user');
    expect(grantReads(probe)).toHaveLength(1); // the spy can see the grant-list read
    probe.mockRestore();
    expect(userRes.isError).not.toBe(true);
    expect(ids(userRes)).toEqual([granted]);
    expect(userRes.structuredContent.total).toBe(1);
    expect(userRes.structuredContent.returned).toBe(1);
    expect(JSON.stringify(userRes)).not.toContain(PNAMES[1]);

    const q = vi.spyOn(appDb, 'query');
    for (const who of ['admin', 'service'] as const) {
      const res = await list(who);
      expect(ids(res)).toEqual(ids(adminRes));
    }
    expect(grantReads(q)).toHaveLength(0);
  }, 60000);

  it('a viewer grant is visible', async () => {
    await setRole('viewer');
    expect(ids(await list('user'))).toEqual([granted]);
  }, 60000);

  it('an unchecked principal answers 503 [PROJECT_ACCESS_UNCHECKED]', async () => {
    const res = await list('unchecked');
    expect(res.isError).toBe(true);
    expect(res.transportStatus).toBe(503);
    expect(res.content.map((c) => c.text).join('\n')).toContain('[PROJECT_ACCESS_UNCHECKED]');
  }, 60000);

  it('a grant read that fails answers 503, never the whole list', async () => {
    const real = appDb.query.bind(appDb);
    vi.spyOn(appDb, 'query').mockImplementation(async (...a: unknown[]) => {
      if (typeof a[0] === 'string' && a[0].includes(GRANT_SQL)) throw new Error('grant read failed');
      return real(...a);
    });
    const res = await list('user');
    expect(res.isError).toBe(true);
    expect(res.transportStatus).toBe(503);
    expect(res.content.map((c) => c.text).join('\n')).toContain('[PROJECT_ACCESS_UNCHECKED]');
  }, 60000);
});

describe('visibleProjectsFor', () => {
  it('returns exactly the granted project for the user, also as a viewer; every row or null for all-project roles; none for unknown', async () => {
    const rows = (await list('admin')).structuredContent.results as { id: string }[];
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect((await vis.visibleProjectsFor(ctxFor('user').call, rows))!.map((r) => r.id)).toEqual([granted]);
    await setRole('viewer');
    expect((await vis.visibleProjectsFor(ctxFor('user').call, rows))!.map((r) => r.id)).toEqual([granted]);
    for (const who of ['admin', 'service'] as const) {
      const v = await vis.visibleProjectsFor(ctxFor(who).call, rows);
      expect(v === null || v.length === rows.length).toBe(true);
    }
    expect(await vis.visibleProjectsFor(ctxFor('unknown').call, rows)).toEqual([]);
    expect(await vis.visibleProjectsFor(ctxFor('unchecked').call, rows)).toBeNull();
  }, 60000);

  it('a resolved principal with no grants sees none', async () => {
    const rows = (await list('admin')).structuredContent.results as { id: string }[];
    const call = testCallContext({ actor: ACTOR }, { status: 'resolved', id: ID_NOBODY, kind: 'human', handle: 'azpl-nobody', role: 'user' });
    expect(await vis.visibleProjectsFor(call, rows)).toEqual([]);
  }, 60000);
});

describe('the route pages over the list projectsForListing returns', () => {
  it('a one-row subset of a >= 2 row list reports total 1, returned 1, truncated false, and Projects (1 of 1)', async () => {
    const full = await list('admin');
    expect(full.structuredContent.total).toBeGreaterThanOrEqual(2);
    const keep = full.structuredContent.results.find((r: { id: string }) => r.id === granted);
    listingOverride.pick = (rows) => (rows as { id: string }[]).filter((r) => r.id === granted);
    const res = await list('admin', { limit: 1 });
    expect(res.structuredContent.total).toBe(1);
    expect(res.structuredContent.returned).toBe(1);
    expect(res.structuredContent.truncated).toBe(false);
    expect(res.structuredContent.results).toHaveLength(1);
    expect(res.structuredContent.results[0].id).toBe(keep.id);
    expect(res.content[0].text).toContain('Projects (1 of 1)');
  }, 60000);
});
