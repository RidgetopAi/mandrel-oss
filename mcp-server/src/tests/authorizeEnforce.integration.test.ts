/**
 * The enforced answer, always — driven through the REAL flat route (POST /mcp/tools/<op>) and the REST
 * decisions route on a STARTED health server over the run database, with the shipped bearer guards
 * (MCP_BRIDGE_AUTH_ENABLED true). The caller is the static credential plus X-Mandrel-Delegated-By
 * naming a role 'user' row.
 *
 *   - three users are editors of project A; on project B one holds no grant, one an editor grant,
 *     one a viewer grant
 *   - on: the non-member's reach into B (write, read, a B record named by full UUID under A) answers
 *     403 [PROJECT_ACCESS_DENIED] naming B and the reason, runs nothing, leaks nothing; project_list
 *     omits B and its counts follow; GET /api/decisions?projectId=B answers 403
 *   - on: the editor member passes everything; the viewer reads but a write answers (read-only-member);
 *     the instance principal (no delegation) passes and sees every project
 *   - on, the grant reads failing: 503 [PROJECT_ACCESS_UNCHECKED], never 403 and never 200
 *   - MANDREL_AUTHORIZE_MODE is read by nothing: every case runs with it removed from the environment,
 *     and the headline cases re-run with it set to off, shadow, on and garbage, each answering the same
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { Pool } from 'pg';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { reserveEphemeralPort } from './helpers/ephemeralPort.js';

vi.mock('crypto', async (importActual) => await importActual<typeof import('crypto')>());
vi.mock('node:crypto', async (importActual) => await importActual<typeof import('node:crypto')>());
vi.mock('../services/embedding.js', async () => {
  const { embedDim } = await import('./helpers/embedGeometry.js');
  return {
    embeddingService: {
      generateEmbedding: vi.fn(async () => ({ embedding: new Array(embedDim()).fill(0.01), dimensions: embedDim(), model: 'stub-local' })),
    },
  };
});

/** While true, every project_members read rejects. */
const grantReads = vi.hoisted(() => ({ reject: false }));
vi.mock('../repos/projectAccessRepo.js', async (importActual) => {
  const actual = await importActual<typeof import('../repos/projectAccessRepo.js')>();
  const boom = (): Promise<never> => Promise.reject(new Error('connection terminated unexpectedly'));
  return {
    ...actual,
    readProjectMembership: (...a: Parameters<typeof actual.readProjectMembership>) => (grantReads.reject ? boom() : actual.readProjectMembership(...a)),
    readProjectGrantRoles: (...a: Parameters<typeof actual.readProjectGrantRoles>) => (grantReads.reject ? boom() : actual.readProjectGrantRoles(...a)),
  };
});

const SCRATCH = requireScratchDb('AZE');
const STATIC_TOKEN = 'test-static-token-for-authorize-enforce';
const U_NONMEMBER = 'a2e00000-0000-4000-8000-a2e000000001';
const U_EDITOR = 'a2e00000-0000-4000-8000-a2e000000002';
const U_VIEWER = 'a2e00000-0000-4000-8000-a2e000000003';
const ALL_USERS = [U_NONMEMBER, U_EDITOR, U_VIEWER];
const DELEGATED_BY = 'X-Mandrel-Delegated-By';
const DENIED = '[PROJECT_ACCESS_DENIED]';
const UNCHECKED = '[PROJECT_ACCESS_UNCHECKED]';
const PNAMES = ['aze-itest-a', 'aze-itest-b'];
const STAMP = `aze-${randomBytes(4).toString('hex')}`;
const B_CONTENT = `${STAMP} secret content of project b`;
const LIST_LIMIT = 100;

let pool: Pool;
let baseUrl = '';
let projA = '';
let projB = '';
let contextB = '';
let health: { stop(): Promise<void>; start(): Promise<number>; address(): unknown };

interface Reply { status: number; isError: boolean; text: string; structured: Record<string, unknown> | undefined }

async function call(op: string, args: Record<string, unknown>, as: string | null): Promise<Reply> {
  const res = await fetch(`${baseUrl}/mcp/tools/${op}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${STATIC_TOKEN}`,
      'X-Connection-ID': 'aze-conn',
      'X-Actor-ID': 'aze-actor',
      ...(as ? { [DELEGATED_BY]: as } : {}),
    },
    body: JSON.stringify({ arguments: args }),
  });
  const body = (await res.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }>; structuredContent?: Record<string, unknown> } };
  return {
    status: res.status,
    isError: body.result?.isError === true,
    text: (body.result?.content ?? []).map((c) => c.text ?? '').join('\n'),
    structured: body.result?.structuredContent,
  };
}

const store = (as: string | null, projectId: string): Promise<Reply> => call('context_store', { content: `${STAMP} write ${Math.random()}`, type: 'note', projectId }, as);
const search = (as: string | null, projectId: string): Promise<Reply> => call('context_search', { query: STAMP, projectId }, as);
const fetchById = (as: string | null): Promise<Reply> => call('context_search', { id: contextB, projectId: projA }, as);
const list = (as: string | null): Promise<Reply> => call('project_list', { limit: LIST_LIMIT }, as);
const countIn = async (project: string): Promise<number> => Number((await pool.query('SELECT count(*) AS n FROM contexts WHERE project_id = $1', [project])).rows[0].n);
const results = (r: Reply): Array<{ id: string }> => ((r.structured?.results as Array<{ id: string }>) ?? []);

async function decisionsRest(as: string, projectId: string): Promise<{ status: number; body: { ok?: boolean; message?: string } }> {
  const res = await fetch(`${baseUrl}/api/decisions?projectId=${projectId}`, {
    headers: { Authorization: `Bearer ${STATIC_TOKEN}`, 'X-Connection-ID': 'aze-conn', 'X-Actor-ID': 'aze-actor', [DELEGATED_BY]: as },
  });
  return { status: res.status, body: (await res.json()) as { ok?: boolean; message?: string } };
}

async function cleanup(): Promise<void> {
  await pool.query('DELETE FROM principals WHERE id = ANY($1)', [ALL_USERS]);
  const ids = (await pool.query('SELECT id FROM projects WHERE name = ANY($1)', [PNAMES])).rows.map((r) => r.id);
  for (const t of ['contexts', 'technical_decisions', 'sessions', 'op_events']) {
    await pool.query(`DELETE FROM ${t} WHERE project_id = ANY($1)`, [ids]).catch(() => {});
  }
  await pool.query('DELETE FROM projects WHERE name = ANY($1)', [PNAMES]);
}

beforeAll(async () => {
  const port = await reserveEphemeralPort();
  const env: Record<string, string> = {
    DATABASE_NAME: SCRATCH.name, DATABASE_USER: SCRATCH.user, DATABASE_PASSWORD: SCRATCH.password,
    DATABASE_HOST: SCRATCH.host, DATABASE_PORT: SCRATCH.port,
    AIDIS_SKIP_BACKGROUND: 'true', AIDIS_SKIP_STDIO: 'true',
    MCP_AUTH_TOKEN: STATIC_TOKEN, MCP_BRIDGE_AUTH_ENABLED: 'true',
    MCP_ALLOWED_HOSTS: `127.0.0.1:${port},localhost:${port},127.0.0.1,localhost`,
    MANDREL_AIDIS_MCP_PORT: String(port),
  };
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  pool = new Pool({ user: SCRATCH.user, host: SCRATCH.host, database: SCRATCH.name, password: SCRATCH.password, port: parseInt(SCRATCH.port, 10) });
  await cleanup();
  for (const n of PNAMES) await pool.query('INSERT INTO projects (name) VALUES ($1)', [n]);
  const rows = (await pool.query('SELECT id, name FROM projects WHERE name = ANY($1)', [PNAMES])).rows;
  projA = rows.find((r) => r.name === PNAMES[0]).id;
  projB = rows.find((r) => r.name === PNAMES[1]).id;
  for (const [id, handle] of [[U_NONMEMBER, 'azenon'], [U_EDITOR, 'azeeditor'], [U_VIEWER, 'azeviewer']]) {
    await pool.query(
      `INSERT INTO principals (id, username, email, password_hash, role, is_active) VALUES ($1,$2,$3,'$2b$04$notarealhashnotarealhashno','user',true)`,
      [id, handle, `${handle}@x.test`]
    );
    await pool.query(`INSERT INTO project_members (user_id, project_id, role) VALUES ($1,$2,'editor')`, [id, projA]);
  }
  await pool.query(`INSERT INTO project_members (user_id, project_id, role) VALUES ($1,$2,'editor')`, [U_EDITOR, projB]);
  await pool.query(`INSERT INTO project_members (user_id, project_id, role) VALUES ($1,$2,'viewer')`, [U_VIEWER, projB]);

  const { routeExecutor } = await import('../routes/index.js');
  const { RemoteMcpTransport } = await import('../server/remoteMcpTransport.js');
  const { HealthServer } = await import('../server/healthServer.js');
  health = new HealthServer(
    routeExecutor as never,
    new RemoteMcpTransport({ executeMcpTool: routeExecutor as never, getServerStatus: async () => ({ version: 'test' }) })
  ) as never;
  const started = await health.start();
  const addr = health.address() as AddressInfo | null;
  baseUrl = `http://127.0.0.1:${addr?.port ?? started}`;

  // B's context is stored by the instance principal (no delegation), which reaches every project.
  const stored = await call('context_store', { content: B_CONTENT, type: 'note', projectId: projB }, null);
  expect(stored.isError).toBe(false);
  contextB = (await pool.query('SELECT id FROM contexts WHERE content = $1', [B_CONTENT])).rows[0].id;
}, 120000);

afterAll(async () => {
  try {
    if (health) await health.stop();
    if (pool) {
      await cleanup();
      await pool.end();
    }
    const { db } = await import('../config/database.js');
    await db.end().catch(() => {});
  } finally {
    vi.unstubAllEnvs();
  }
});

/** Remove the retired variable from the environment (the default for every case). */
function unsetMode(): void {
  vi.stubEnv('MANDREL_AUTHORIZE_MODE', undefined as unknown as string);
  delete process.env.MANDREL_AUTHORIZE_MODE;
}

beforeEach(() => {
  grantReads.reject = false;
  unsetMode();
});

function expectDenied(r: Reply, reason: string): void {
  expect(r.status).toBe(403);
  expect(r.isError).toBe(true);
  expect(r.text).toContain(DENIED);
  expect(r.text).toContain(projB);
  expect(r.text).toContain(`(${reason})`);
  expect(r.text).not.toContain(B_CONTENT);
}
function expectUnchecked(r: Reply): void {
  expect(r.status).toBe(503);
  expect(r.isError).toBe(true);
  expect(r.text).toContain(UNCHECKED);
  expect(r.text).not.toContain(DENIED);
  expect(r.text).not.toContain(B_CONTENT);
}

describe('enforced: a call authorize denies is not run and answers 403 [PROJECT_ACCESS_DENIED]', () => {
  it('the non-member of B: write, read and a B record by full UUID under project A are refused', async () => {
    const before = await countIn(projB);
    expectDenied(await store(U_NONMEMBER, projB), 'no-membership');
    expectDenied(await search(U_NONMEMBER, projB), 'no-membership');
    expectDenied(await fetchById(U_NONMEMBER), 'no-membership');
    expect(await countIn(projB)).toBe(before);
  });

  it('the denial names the tool in flat form and points at project_list', async () => {
    const r = await store(U_NONMEMBER, projB);
    expect(r.text).toContain('context_store');
    expect(r.text).toContain('project_list');
  });

  it('project_list (limit 100) omits B, includes A, and its total and returned equal the rows returned', async () => {
    const r = await list(U_NONMEMBER);
    expect(r.status).toBe(200);
    expect(r.isError).toBe(false);
    const ids = results(r).map((p) => p.id);
    expect(ids).toContain(projA);
    expect(ids).not.toContain(projB);
    expect(r.structured?.total).toBe(ids.length);
    expect(r.structured?.returned).toBe(ids.length);
  });

  it('GET /api/decisions?projectId=B as the non-member answers 403 with [PROJECT_ACCESS_DENIED] in message', async () => {
    const r = await decisionsRest(U_NONMEMBER, projB);
    expect(r.status).toBe(403);
    expect(r.body.ok).toBe(false);
    expect(r.body.message).toContain(DENIED);
  });
});

describe('enforced: members, a viewer reading, and the instance principal pass', () => {
  it('the editor member of B: 200, not isError, on all four calls; the fetch by id returns the context; project_list has A and B', async () => {
    for (const r of [await store(U_EDITOR, projB), await search(U_EDITOR, projB)]) {
      expect(r.status).toBe(200);
      expect(r.isError).toBe(false);
    }
    const byId = await fetchById(U_EDITOR);
    expect(byId.status).toBe(200);
    expect(byId.isError).toBe(false);
    expect(byId.text).toContain(B_CONTENT);
    const l = await list(U_EDITOR);
    expect(l.status).toBe(200);
    expect(l.isError).toBe(false);
    expect(results(l).map((p) => p.id)).toEqual(expect.arrayContaining([projA, projB]));
  });

  it('the viewer of B: reads answer 200 and project_list has B; context_store to B answers 403 (read-only-member)', async () => {
    for (const r of [await search(U_VIEWER, projB), await fetchById(U_VIEWER)]) {
      expect(r.status).toBe(200);
      expect(r.isError).toBe(false);
    }
    expect(results(await list(U_VIEWER)).map((p) => p.id)).toContain(projB);
    const before = await countIn(projB);
    expectDenied(await store(U_VIEWER, projB), 'read-only-member');
    expect(await countIn(projB)).toBe(before);
  });

  it('the instance principal (no delegation header): 200 on all four, sees A and B', async () => {
    for (const r of [await store(null, projB), await search(null, projB), await fetchById(null)]) {
      expect(r.status).toBe(200);
      expect(r.isError).toBe(false);
    }
    const l = await list(null);
    expect(l.status).toBe(200);
    expect(results(l).map((p) => p.id)).toEqual(expect.arrayContaining([projA, projB]));
  });
});

describe('enforced: access that could not be checked answers 503 [PROJECT_ACCESS_UNCHECKED]', () => {
  it('with every grant read rejecting: the member\'s write and read, and the non-member\'s project_list, answer 503', async () => {
    grantReads.reject = true;
    const before = await countIn(projB);
    expectUnchecked(await store(U_EDITOR, projB));
    expectUnchecked(await search(U_EDITOR, projB));
    expectUnchecked(await list(U_NONMEMBER));
    expect(await countIn(projB)).toBe(before);
  });
});

describe.each(['off', 'shadow', 'on', 'garbage'])('MANDREL_AUTHORIZE_MODE=%s has no effect: the answers are the enforced ones', (mode) => {
  beforeEach(() => vi.stubEnv('MANDREL_AUTHORIZE_MODE', mode));

  it('the non-member\'s write, read and B record by full UUID under A answer 403 [PROJECT_ACCESS_DENIED] with (no-membership)', async () => {
    const before = await countIn(projB);
    expectDenied(await store(U_NONMEMBER, projB), 'no-membership');
    expectDenied(await search(U_NONMEMBER, projB), 'no-membership');
    expectDenied(await fetchById(U_NONMEMBER), 'no-membership');
    expect(await countIn(projB)).toBe(before);
  });

  it('the non-member\'s project_list omits B and includes A', async () => {
    const l = await list(U_NONMEMBER);
    expect(l.status).toBe(200);
    const ids = results(l).map((p) => p.id);
    expect(ids).toContain(projA);
    expect(ids).not.toContain(projB);
  });

  it('with every project_members read rejecting, the member\'s read answers 503 [PROJECT_ACCESS_UNCHECKED]', async () => {
    grantReads.reject = true;
    expectUnchecked(await search(U_EDITOR, projB));
  });
});
