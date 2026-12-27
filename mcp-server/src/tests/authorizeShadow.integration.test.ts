/**
 * Authorize, enforced, driven through routeExecutor (the seam both surfaces share) against the run
 * database. The contracts authorize function is asked about every call; a denial is a call that is not
 * run (403 [PROJECT_ACCESS_DENIED]), one throttled `authorize-denied` line and a count; a call that could
 * not be checked is 503 [PROJECT_ACCESS_UNCHECKED]. No environment variable changes that.
 *
 *   - a role 'user' principal granted one project: a store naming an ungranted project answers 403 and
 *     stores nothing; its store into the granted project and an admin's store into any project run
 *   - the grant's stored role is the membership role authorize receives: a new grant reads back
 *     'editor' and the table refuses any role but viewer, editor, manager; with the grant set to viewer
 *     a store into it answers 403 (read-only-member), a read naming it runs and a read naming the
 *     ungranted project answers 403; with it set to manager a store runs
 *   - an unbound store whose principal default is an ungranted project answers 403 and stores nothing;
 *     with the granted default it stores
 *   - unknown principal naming a project answers 403 (no-principal); unchecked answers 503;
 *     a failing membership read answers 503 and nothing is stored
 *   - ten identical non-member denials write one line and count ten
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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

const SCRATCH = requireScratchDb('AZS');
const ID_USER = '5c000000-0000-4000-8000-5c0000000001';
const ID_ADMIN = '5c000000-0000-4000-8000-5c0000000002';
const PRINCIPAL_IDS = [ID_USER, ID_ADMIN];
const PNAMES = ['azs-itest-granted', 'azs-itest-other'];
const ACTOR = 'azs-actor';
const CONN = 'azs-conn';
const STAMP = `azs-${Date.now()}`;
const MEMBERSHIP_SQL = 'FROM project_members WHERE user_id = $1 AND project_id = $2';

const principals = {
  user: { status: 'resolved', id: ID_USER, kind: 'human', handle: 'azs-user', role: 'user' },
  admin: { status: 'resolved', id: ID_ADMIN, kind: 'human', handle: 'azs-admin', role: 'admin' },
  unknown: { status: 'unknown', reason: 'azs-test-unknown' },
  unchecked: { status: 'unchecked', reason: 'azs-test-unchecked' },
} as const satisfies Record<string, Principal>;
type Who = keyof typeof principals;

let pool: Pool;
let granted: string;
let other: string;
let summary: typeof import('../identity/callSummary.js');
let routes: typeof import('../routes/index.js');
let enforce: typeof import('../services/authorizeEnforce.js');
let cfg: typeof import('../config/authorizeConfig.js');
let loggerMod: typeof import('../utils/logger.js');
let appDb: { query: (...a: unknown[]) => Promise<unknown>; end: () => Promise<void> };
let seq = 0;

const ctxFor = (who: Who): RouteContext => ({
  connectionId: CONN,
  declaredConnectionId: CONN,
  identified: true,
  actor: ACTOR,
  call: testCallContext({ actor: ACTOR, declared: { connectionId: CONN }, credential: { kind: 'static' } }, principals[who]),
});

type Res = { isError?: boolean; transportStatus?: number; structuredContent?: unknown; content: Array<{ text: string }> };
const text = (r: Res) => r.content.map((c) => c.text).join('\n');
const DENIED = '[PROJECT_ACCESS_DENIED]';
const UNCHECKED = '[PROJECT_ACCESS_UNCHECKED]';
/** The call was refused 403: not run, naming the project and the reason. */
const expectDenied = (r: Res, project: string, reason: string): void => {
  expect(r.isError).toBe(true);
  expect(r.transportStatus).toBe(403);
  expect(text(r)).toContain(DENIED);
  expect(text(r)).toContain(project);
  expect(text(r)).toContain(`(${reason})`);
};
const store = async (who: Who, projectId?: string) => {
  const marker = `${STAMP}-${who}-${seq++}`;
  const args: Record<string, unknown> = { content: marker, type: 'note' };
  if (projectId) args.projectId = projectId;
  const res = (await routes.routeExecutor('context_store', args, ctxFor(who))) as Res;
  return { marker, res };
};
const storedProject = async (marker: string): Promise<string | null> =>
  (await pool.query('SELECT project_id FROM contexts WHERE content = $1', [marker])).rows[0]?.project_id ?? null;

let warn: ReturnType<typeof vi.spyOn>;
const deniedLines = () => warn.mock.calls.filter((c) => c[0] === cfg.AUTHORIZE_DENIED_LOG_MESSAGE);
const counts = () => summary.flushCallSummary().authorize;
const membershipReads = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.filter((c) => typeof c[0] === 'string' && (c[0] as string).includes(MEMBERSHIP_SQL));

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
  const rows = (await pool.query('SELECT id, name FROM projects WHERE name = ANY($1)', [PNAMES])).rows;
  granted = rows.find((r) => r.name === PNAMES[0]).id;
  other = rows.find((r) => r.name === PNAMES[1]).id;
  for (const [id, handle, role] of [[ID_USER, 'azs-user', 'user'], [ID_ADMIN, 'azs-admin', 'admin']]) {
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
  cfg = await import('../config/authorizeConfig.js');
  loggerMod = await import('../utils/logger.js');
  appDb = (await import('../config/database.js')).db as never;
}, 120000);

afterAll(async () => {
  try {
    if (pool) {
      const ids = [granted, other].filter(Boolean);
      await pool.query('DELETE FROM contexts WHERE content LIKE $1', [`${STAMP}-%`]).catch(() => {});
      await pool.query('DELETE FROM principal_project_state WHERE principal_id = ANY($1)', [PRINCIPAL_IDS]).catch(() => {});
      await pool.query('DELETE FROM sessions WHERE project_id = ANY($1)', [ids]).catch(() => {});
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
  warn = vi.spyOn(loggerMod.logger, 'warn');
  enforce.resetAuthorizeLogDedupe();
  summary.flushCallSummary();
  await pool.query('DELETE FROM principal_project_state WHERE principal_id = ANY($1)', [PRINCIPAL_IDS]);
  await pool.query('UPDATE principals SET default_project_id = NULL WHERE id = ANY($1)', [PRINCIPAL_IDS]);
});

describe('a non-member is refused 403, logged and counted, and nothing runs', () => {
  it('a user storing into an ungranted project answers 403, stores nothing, writes one denied line, counts 1', async () => {
    const { marker, res } = await store('user', other);
    expectDenied(res, other, 'no-membership');
    expect(await storedProject(marker)).toBeNull();
    const lines = deniedLines();
    expect(lines).toHaveLength(1);
    const meta = (lines[0][1] as { metadata: Record<string, unknown> }).metadata;
    expect(meta).toMatchObject({ principal: ID_USER, op: 'context_store', projectId: other, reason: 'no-membership' });
    expect(meta.scopeSource).toEqual(expect.any(String));
    expect(JSON.stringify(lines[0])).not.toContain(marker);
    expect(counts()).toEqual({ evaluated: 1, wouldDeny: 1, couldNotCheck: 0 });
  }, 60000);

  it('a user storing into its granted project, and an admin storing anywhere, run and count 0 denials', async () => {
    const own = await store('user', granted);
    expect(own.res.isError).not.toBe(true);
    expect(await storedProject(own.marker)).toBe(granted);
    expect(counts()).toEqual({ evaluated: 1, wouldDeny: 0, couldNotCheck: 0 });

    const adm = await store('admin', other);
    expect(adm.res.isError).not.toBe(true);
    expect(await storedProject(adm.marker)).toBe(other);
    expect(counts()).toEqual({ evaluated: 1, wouldDeny: 0, couldNotCheck: 0 });
    expect(deniedLines()).toHaveLength(0);
  }, 60000);

  it('an unbound store whose principal default is an ungranted project answers 403 and stores nothing', async () => {
    await pool.query('UPDATE principals SET default_project_id = $1 WHERE id = $2', [other, ID_USER]);
    const { marker, res } = await store('user');
    expectDenied(res, other, 'no-membership');
    expect(await storedProject(marker)).toBeNull();
    expect(counts()).toEqual({ evaluated: 1, wouldDeny: 1, couldNotCheck: 0 });
    const meta = (deniedLines()[0][1] as { metadata: Record<string, unknown> }).metadata;
    expect(meta).toMatchObject({ projectId: other, scopeSource: 'principal-default' });
  }, 60000);

  it('an unbound store whose principal default is the granted project stores', async () => {
    await pool.query('UPDATE principals SET default_project_id = $1 WHERE id = $2', [granted, ID_USER]);
    const { marker, res } = await store('user');
    expect(res.isError).not.toBe(true);
    expect(await storedProject(marker)).toBe(granted);
    expect(counts().wouldDeny).toBe(0);
  }, 60000);
});

describe('the grant carries the membership role', () => {
  const setRole = (role: string) =>
    pool.query('UPDATE project_members SET role = $1 WHERE user_id = $2 AND project_id = $3', [role, ID_USER, granted]);
  afterEach(async () => {
    await setRole('editor');
  });

  it('a grant inserted without a role reads back editor; an UPDATE to owner is refused by the role check', async () => {
    const row = await pool.query('SELECT role FROM project_members WHERE user_id = $1 AND project_id = $2', [ID_USER, granted]);
    expect(row.rows[0].role).toBe('editor');
    await expect(setRole('owner')).rejects.toThrow(/user_project_access_role_check/);
  });

  it('a viewer storing into its granted project answers 403 (read-only-member) and stores nothing', async () => {
    await setRole('viewer');
    const { marker, res } = await store('user', granted);
    expectDenied(res, granted, 'read-only-member');
    expect(await storedProject(marker)).toBeNull();
    expect(counts()).toEqual({ evaluated: 1, wouldDeny: 1, couldNotCheck: 0 });
    const lines = deniedLines();
    expect(lines).toHaveLength(1);
    expect((lines[0][1] as { metadata: Record<string, unknown> }).metadata).toMatchObject({
      principal: ID_USER, projectId: granted, reason: 'read-only-member',
    });
  }, 60000);

  it('a viewer reading the ungranted project answers 403; reading its granted project runs', async () => {
    await setRole('viewer');
    const search = (projectId: string) =>
      routes.routeExecutor('context_search', { query: STAMP, projectId }, ctxFor('user')) as Promise<Res>;
    expect((await search(granted)).isError).not.toBe(true);
    expect(counts().wouldDeny).toBe(0);
    expectDenied(await search(other), other, 'no-membership');
    expect(counts().wouldDeny).toBe(1);
  }, 60000);

  it('a manager storing into its granted project runs', async () => {
    await setRole('manager');
    const { marker, res } = await store('user', granted);
    expect(res.isError).not.toBe(true);
    expect(await storedProject(marker)).toBe(granted);
    expect(counts()).toEqual({ evaluated: 1, wouldDeny: 0, couldNotCheck: 0 });
    expect(deniedLines()).toHaveLength(0);
  }, 60000);
});

describe('unknown, unchecked and failing evaluations', () => {
  it('a call naming a project whose principal is unknown answers 403 (no-principal)', async () => {
    const { marker, res } = await store('unknown', other);
    expectDenied(res, other, 'no-principal');
    expect(await storedProject(marker)).toBeNull();
    expect(counts()).toEqual({ evaluated: 1, wouldDeny: 1, couldNotCheck: 0 });
    expect((deniedLines()[0][1] as { metadata: Record<string, unknown> }).metadata).toMatchObject({
      principal: 'unknown', reason: 'no-principal',
    });
  }, 60000);

  it('a call whose principal is unchecked answers 503 [PROJECT_ACCESS_UNCHECKED], counts could-not-check 1, denied 0', async () => {
    const { marker, res } = await store('unchecked', other);
    expect(res.isError).toBe(true);
    expect(res.transportStatus).toBe(503);
    expect(text(res)).toContain(UNCHECKED);
    expect(text(res)).not.toContain(DENIED);
    expect(await storedProject(marker)).toBeNull();
    expect(counts()).toEqual({ evaluated: 1, wouldDeny: 0, couldNotCheck: 1 });
    expect(deniedLines()).toHaveLength(0);
  }, 60000);

  it('a failing membership read answers 503 and nothing is stored', async () => {
    const real = appDb.query.bind(appDb);
    vi.spyOn(appDb, 'query').mockImplementation(async (...a: unknown[]) => {
      if (typeof a[0] === 'string' && a[0].includes(MEMBERSHIP_SQL)) throw new Error('membership read failed');
      return real(...a);
    });
    const { marker, res } = await store('user', other);
    expect(res.isError).toBe(true);
    expect(res.transportStatus).toBe(503);
    expect(text(res)).toContain(UNCHECKED);
    expect(await storedProject(marker)).toBeNull();
    expect(counts()).toEqual({ evaluated: 1, wouldDeny: 0, couldNotCheck: 1 });
    expect(deniedLines()).toHaveLength(0);
  }, 60000);
});

describe('the log throttle and the all-project roles', () => {
  it('ten identical non-member denials inside the window write one line and count ten', async () => {
    for (let i = 0; i < 10; i++) expectDenied((await store('user', other)).res, other, 'no-membership');
    expect(deniedLines()).toHaveLength(1);
    expect(counts()).toEqual({ evaluated: 10, wouldDeny: 10, couldNotCheck: 0 });
  }, 120000);

  it('an admin causes no membership read', async () => {
    const q = vi.spyOn(appDb, 'query');
    await store('admin', other);
    expect(membershipReads(q)).toHaveLength(0);
  }, 60000);
});
