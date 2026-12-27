/**
 * Authorize, ops that reach a project other than the call's scope: a record named by its full UUID
 * is evaluated against the project the record lives in (scopeSource `record:<param>`), and a project named
 * as the target of project_update / project_move_record against that project (`target:<param>`).
 * Driven through routeExecutor against the run database. Enforced: a denied call is not run.
 *
 *   - a role 'user' principal granted project A, a context and a decision stored in project B: context_search
 *     with id = the context's UUID (projectId A) answers 403 [PROJECT_ACCESS_DENIED] naming B, returns no B
 *     content, writes one denied line for B and counts 1; decision_get likewise with scopeSource record:decisionId
 *   - with the user also granted B, and for an admin, those calls run and count 0 denials
 *   - project_update naming B by name answers 403 (target:project) and B's row is unchanged; naming A by id runs
 *   - project_move_record of B's context into A answers 403 and the context stays in B
 *   - the record-project query is issued for a call that names a record by full UUID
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

const SCRATCH = requireScratchDb('AZR');
const ID_USER = '5d000000-0000-4000-8000-5d0000000001';
const ID_ADMIN = '5d000000-0000-4000-8000-5d0000000002';
const PRINCIPAL_IDS = [ID_USER, ID_ADMIN];
const PNAMES = ['azr-itest-a', 'azr-itest-b'];
const STAMP = `azr-${Date.now()}`;
const RECORD_PROJECT_SQL = 'FROM contexts WHERE id = ANY';

const principals = {
  user: { status: 'resolved', id: ID_USER, kind: 'human', handle: 'azr-user', role: 'user' },
  admin: { status: 'resolved', id: ID_ADMIN, kind: 'human', handle: 'azr-admin', role: 'admin' },
} as const satisfies Record<string, Principal>;
type Who = keyof typeof principals;

let pool: Pool;
let projA: string;
let projB: string;
let contextId: string;
let decisionId: string;
let summary: typeof import('../identity/callSummary.js');
let routes: typeof import('../routes/index.js');
let enforce: typeof import('../services/authorizeEnforce.js');
let cfg: typeof import('../config/authorizeConfig.js');
let loggerMod: typeof import('../utils/logger.js');
let appDb: { query: (...a: unknown[]) => Promise<unknown>; end: () => Promise<void> };

const ctxFor = (who: Who): RouteContext => ({
  connectionId: 'azr-conn',
  declaredConnectionId: 'azr-conn',
  identified: true,
  actor: 'azr-actor',
  call: testCallContext({ actor: 'azr-actor', declared: { connectionId: 'azr-conn' }, credential: { kind: 'static' } }, principals[who]),
});

type Res = { isError?: boolean; transportStatus?: number; structuredContent?: unknown; content: Array<{ text: string }> };
const run = (who: Who, op: string, args: Record<string, unknown>) => routes.routeExecutor(op, args, ctxFor(who)) as Promise<Res>;

let warn: ReturnType<typeof vi.spyOn>;
const deniedLines = () => warn.mock.calls.filter((c) => c[0] === cfg.AUTHORIZE_DENIED_LOG_MESSAGE);
const lineMeta = (i = 0) => (deniedLines()[i][1] as { metadata: Record<string, unknown> }).metadata;
const counts = () => summary.flushCallSummary().authorize;
const text = (r: Res) => r.content.map((c) => c.text).join('\n');
/** The call was refused 403 naming project B: not run, no B content returned. */
const expectDeniedOnB = (r: Res): void => {
  expect(r.isError).toBe(true);
  expect(r.transportStatus).toBe(403);
  expect(text(r)).toContain('[PROJECT_ACCESS_DENIED]');
  expect(text(r)).toContain(projB);
  expect(text(r)).toContain('(no-membership)');
  expect(text(r)).not.toContain(STAMP + '-context');
  expect(text(r)).not.toContain(STAMP + '-decision');
};
const projectOf = async (table: string, id: string): Promise<string> =>
  (await pool.query(`SELECT project_id FROM ${table} WHERE id = $1`, [id])).rows[0]?.project_id;

const search = (who: Who) => run(who, 'context_search', { id: contextId, projectId: projA });
const getDecision = (who: Who) => run(who, 'decision_get', { decisionId, projectId: projA });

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
  projA = rows.find((r) => r.name === PNAMES[0]).id;
  projB = rows.find((r) => r.name === PNAMES[1]).id;
  for (const [id, handle, role] of [[ID_USER, 'azr-user', 'user'], [ID_ADMIN, 'azr-admin', 'admin']]) {
    await pool.query(
      `INSERT INTO principals (id, username, email, password_hash, role, is_active)
       VALUES ($1,$2,$3,'$2b$04$notarealhashnotarealhashno',$4,true)`,
      [id, handle, `${handle}@x.test`, role]
    );
  }
  await pool.query('UPDATE principals SET default_project_id = $1 WHERE id = $2', [projA, ID_USER]);
  await pool.query('INSERT INTO project_members (user_id, project_id) VALUES ($1,$2)', [ID_USER, projA]);

  summary = await import('../identity/callSummary.js');
  routes = await import('../routes/index.js');
  enforce = await import('../services/authorizeEnforce.js');
  cfg = await import('../config/authorizeConfig.js');
  loggerMod = await import('../utils/logger.js');
  appDb = (await import('../config/database.js')).db as never;

  // Both records are stored by the admin, in project B.
  const stored = await run('admin', 'context_store', { content: `${STAMP}-context`, type: 'note', projectId: projB });
  expect(stored.isError).not.toBe(true);
  contextId = (await pool.query('SELECT id FROM contexts WHERE content = $1', [`${STAMP}-context`])).rows[0].id;
  const decided = await run('admin', 'decision_record', {
    projectId: projB, decisionType: 'architecture', title: `${STAMP}-decision`,
    description: `${STAMP} description text`, rationale: `${STAMP} rationale text`, impactLevel: 'medium',
  });
  expect(decided.isError).not.toBe(true);
  decisionId = (await pool.query('SELECT id FROM technical_decisions WHERE title = $1', [`${STAMP}-decision`])).rows[0].id;
  expect(await projectOf('contexts', contextId)).toBe(projB);
  expect(await projectOf('technical_decisions', decisionId)).toBe(projB);
}, 120000);

afterAll(async () => {
  try {
    if (pool) {
      const ids = [projA, projB].filter(Boolean);
      await pool.query('DELETE FROM contexts WHERE project_id = ANY($1)', [ids]).catch(() => {});
      await pool.query('DELETE FROM technical_decisions WHERE project_id = ANY($1)', [ids]).catch(() => {});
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
  await pool.query('DELETE FROM project_members WHERE user_id = $1 AND project_id = $2', [ID_USER, projB]);
  await pool.query('DELETE FROM principal_project_state WHERE principal_id = ANY($1)', [PRINCIPAL_IDS]);
});

describe('a record named by full UUID is evaluated against the record\'s own project', () => {
  it('context_search id of a project B context by a user granted only A answers 403 naming B, returns nothing, counts 1', async () => {
    const res = await search('user');
    expectDeniedOnB(res);
    const lines = deniedLines();
    expect(lines).toHaveLength(1);
    expect(lineMeta()).toMatchObject({
      principal: ID_USER, op: 'context_search', projectId: projB,
      scopeSource: 'record:id', reason: 'no-membership',
    });
    expect(JSON.stringify(lines[0])).not.toContain(contextId);
    expect(counts()).toEqual({ evaluated: 1, wouldDeny: 1, couldNotCheck: 0 });
  }, 60000);

  it('decision_get of a project B decision by the same user answers 403 with scopeSource record:decisionId', async () => {
    const res = await getDecision('user');
    expectDeniedOnB(res);
    expect(deniedLines()).toHaveLength(1);
    expect(lineMeta()).toMatchObject({ op: 'decision_get', projectId: projB, scopeSource: 'record:decisionId', reason: 'no-membership' });
    expect(counts()).toEqual({ evaluated: 1, wouldDeny: 1, couldNotCheck: 0 });
  }, 60000);

  it('with the user also granted B, and for an admin, both calls run, return the records and count 0 denials', async () => {
    await pool.query('INSERT INTO project_members (user_id, project_id) VALUES ($1,$2)', [ID_USER, projB]);
    for (const who of ['user', 'admin'] as const) {
      const s1 = await search(who);
      expect(s1.isError).not.toBe(true);
      expect(text(s1)).toContain(`${STAMP}-context`);
      expect(counts()).toEqual({ evaluated: 1, wouldDeny: 0, couldNotCheck: 0 });
      const d1 = await getDecision(who);
      expect(d1.isError).not.toBe(true);
      expect(text(d1)).toContain(`${STAMP}-decision`);
      expect(counts()).toEqual({ evaluated: 1, wouldDeny: 0, couldNotCheck: 0 });
    }
    expect(deniedLines()).toHaveLength(0);
  }, 60000);

  it('a short id is not looked up: it resolves inside the call\'s own project, which the scope check evaluates', async () => {
    const res = await run('user', 'context_search', { id: contextId.slice(0, 8), projectId: projA });
    expect(text(res)).not.toContain(`${STAMP}-context`);
    expect(counts().wouldDeny).toBe(0);
  }, 60000);

  it('the record-project query is issued for a call that names a record by full UUID', async () => {
    const spy = vi.spyOn(appDb, 'query');
    await search('user');
    expect(spy.mock.calls.filter((c) => typeof c[0] === 'string' && c[0].includes(RECORD_PROJECT_SQL))).toHaveLength(1);
  }, 60000);
});

describe('a named target project is evaluated against that project', () => {
  it('project_update naming B by name answers 403 (target:project) and B is unchanged; naming A by id runs', async () => {
    const before = (await pool.query('SELECT description FROM projects WHERE id = $1', [projB])).rows[0].description;
    const res = await run('user', 'project_update', { project: PNAMES[1], description: `${STAMP} edited` });
    expect(res.isError).toBe(true);
    expect(res.transportStatus).toBe(403);
    expect(text(res)).toContain('[PROJECT_ACCESS_DENIED]');
    expect(text(res)).toContain(projB);
    expect(deniedLines()).toHaveLength(1);
    expect(lineMeta()).toMatchObject({ op: 'project_update', projectId: projB, scopeSource: 'target:project', reason: 'no-membership' });
    expect(counts()).toEqual({ evaluated: 1, wouldDeny: 1, couldNotCheck: 0 });
    expect((await pool.query('SELECT description FROM projects WHERE id = $1', [projB])).rows[0].description).toBe(before);

    enforce.resetAuthorizeLogDedupe();
    const own = await run('user', 'project_update', { project: projA, description: `${STAMP} own` });
    expect(own.isError).not.toBe(true);
    expect(counts()).toEqual({ evaluated: 1, wouldDeny: 0, couldNotCheck: 0 });
  }, 60000);

  it('project_move_record of B\'s context into A by the user answers 403 on B (record:recordId) and the context stays in B', async () => {
    const moved = await run('admin', 'context_store', { content: `${STAMP}-moved`, type: 'note', projectId: projB });
    expect(moved.isError).not.toBe(true);
    const id = (await pool.query('SELECT id FROM contexts WHERE content = $1', [`${STAMP}-moved`])).rows[0].id;
    summary.flushCallSummary();
    enforce.resetAuthorizeLogDedupe();
    warn.mockClear();

    const res = await run('user', 'project_move_record', { recordType: 'context', recordId: id, toProject: projA });
    expect(res.isError).toBe(true);
    expect(res.transportStatus).toBe(403);
    expect(text(res)).toContain('[PROJECT_ACCESS_DENIED]');
    expect(await projectOf('contexts', id)).toBe(projB);
    expect(deniedLines()).toHaveLength(1);
    expect(lineMeta()).toMatchObject({ op: 'project_move_record', projectId: projB, scopeSource: 'record:recordId', reason: 'no-membership' });
    expect(counts()).toEqual({ evaluated: 1, wouldDeny: 1, couldNotCheck: 0 });
  }, 60000);
});
