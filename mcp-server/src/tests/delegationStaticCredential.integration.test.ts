/**
 * W3.4 delegation — driven through the REAL flat route (POST /mcp/tools/<op>) on a STARTED
 * health server over a real migrated scratch database, with the shipped bearer guards
 * (MCP_BRIDGE_AUTH_ENABLED true). The embedder is a recording fake; everything else is real.
 *
 *   1. static token + X-Mandrel-Delegated-By naming a live user: context_store's op_events row has
 *      principal_id = that user and delegated_by = the instance principal; without the header it
 *      has principal_id = the instance principal and delegated_by null;
 *   2. the header on an admin-owned API token, naming an unknown uuid / an inactive user / a
 *      non-uuid on the static token: 403 `[DELEGATION_REFUSED]`, no contexts row, no op_events row;
 *   3. the principal lookup failing (a database error): 503, no handler run (the embedder was never
 *      called), no row written;
 *   4. a delegated project_create writes principal_id = the delegated user, delegated_by = the instance.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { Pool } from 'pg';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { reserveEphemeralPort } from './helpers/ephemeralPort.js';

vi.mock('crypto', async (importActual) => await importActual<typeof import('crypto')>());
vi.mock('node:crypto', async (importActual) => await importActual<typeof import('node:crypto')>());

/** Ids whose principal lookup is made to fail with a database error. */
const failingLookups = new Set<string>();
vi.mock('../repos/principalsRepo.js', async (importActual) => {
  const actual = await importActual<typeof import('../repos/principalsRepo.js')>();
  return {
    ...actual,
    findPrincipalById: (q: never, id: string) =>
      failingLookups.has(id) ? Promise.reject(new Error('connection terminated unexpectedly')) : actual.findPrincipalById(q, id),
  };
});

const SCRATCH = requireScratchDb('DLG');
const STATIC_TOKEN = 'test-static-token-for-delegation';
const U_OWNER = 'd1e60000-0000-4000-8000-d1e600000001';
const U_DELEGATE = 'd1e60000-0000-4000-8000-d1e600000002';
const U_INACTIVE = 'd1e60000-0000-4000-8000-d1e600000003';
const U_LOOKUP_FAILS = 'd1e60000-0000-4000-8000-d1e600000004';
const ALL_USERS = [U_OWNER, U_DELEGATE, U_INACTIVE, U_LOOKUP_FAILS];
const API_TOKEN = `mdl_${randomBytes(32).toString('base64url')}`;
const DELEGATED_BY = 'X-Mandrel-Delegated-By';
const PROJECT_NAME = `dlg-itest-${randomUUID().slice(0, 8)}`;
const NEW_PROJECT_PREFIX = 'dlg-itest-new-';
const IDENT = { 'X-Connection-ID': 'conn-dlg-1', 'X-Actor-ID': 'dlg-actor', 'X-Mandrel-Project': PROJECT_NAME };

let pool: Pool;
let baseUrl = '';
let projectId = '';
let instanceId = '';
let health: { stop(): Promise<void>; start(): Promise<number>; address(): unknown };
let embedCalls = 0;
const restores: Array<() => void> = [];

const sha = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

interface Reply { status: number; isError: boolean; text: string }

async function callTool(
  tool: string,
  args: Record<string, unknown>,
  headers: Record<string, string> = {},
  bearer: string = STATIC_TOKEN
): Promise<Reply> {
  const res = await fetch(`${baseUrl}/mcp/tools/${tool}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}`, ...headers },
    body: JSON.stringify({ arguments: args }),
  });
  const body = (await res.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
  return {
    status: res.status,
    isError: body.result?.isError === true,
    text: (body.result?.content ?? []).map((c) => c.text ?? '').join('\n'),
  };
}

const storeContext = (content: string, headers: Record<string, string> = {}, bearer?: string): Promise<Reply> =>
  callTool('context_store', { content, type: 'note' }, { ...IDENT, ...headers }, bearer);

const contentOf = (label: string): string => `dlg ${label} ${randomUUID()}`;
const contextRows = async (content: string): Promise<Array<{ id: string }>> =>
  (await pool.query('SELECT id FROM contexts WHERE content = $1', [content])).rows;
const opEventCount = async (opId: string): Promise<number> =>
  Number((await pool.query('SELECT count(*) AS n FROM op_events WHERE op_id = $1 AND (project_id = $2 OR project_id IS NULL)', [opId, projectId])).rows[0].n);
async function eventFor(targetId: string): Promise<{ principal_id: string | null; delegated_by: string | null; op_id: string }> {
  const r = await pool.query('SELECT principal_id, delegated_by, op_id FROM op_events WHERE target_id = $1', [targetId]);
  expect(r.rows).toHaveLength(1);
  return r.rows[0];
}

beforeAll(async () => {
  const port = await reserveEphemeralPort();
  const env: Record<string, string> = {
    DATABASE_NAME: SCRATCH.name,
    DATABASE_USER: SCRATCH.user,
    DATABASE_PASSWORD: SCRATCH.password,
    DATABASE_HOST: SCRATCH.host,
    DATABASE_PORT: SCRATCH.port,
    AIDIS_SKIP_BACKGROUND: 'true',
    AIDIS_SKIP_STDIO: 'true',
    MCP_AUTH_TOKEN: STATIC_TOKEN,
    MCP_BRIDGE_AUTH_ENABLED: 'true',
    MCP_ALLOWED_HOSTS: `127.0.0.1:${port},localhost:${port},127.0.0.1,localhost`,
    MANDREL_AIDIS_MCP_PORT: String(port),
  };
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);

  pool = new Pool({
    user: SCRATCH.user, host: SCRATCH.host, database: SCRATCH.name,
    password: SCRATCH.password, port: parseInt(SCRATCH.port, 10),
  });
  await cleanup();
  const user = async (id: string, name: string, role: string, active = true): Promise<void> => {
    await pool.query(
      `INSERT INTO principals (id, username, email, password_hash, role, is_active)
       VALUES ($1,$2,$3,'$2b$04$notarealhashnotarealhashno',$4,$5)`,
      [id, name, `${name}@x.test`, role, active]
    );
  };
  await user(U_OWNER, 'dlgowner', 'admin');
  await user(U_DELEGATE, 'dlgdelegate', 'user');
  await user(U_INACTIVE, 'dlginactive', 'user', false);
  await user(U_LOOKUP_FAILS, 'dlglookupfails', 'user');
  await pool.query(
    `INSERT INTO api_tokens (user_id, name, token_hash, display_prefix) VALUES ($1,'dlg',$2,$3)`,
    [U_OWNER, sha(API_TOKEN), API_TOKEN.slice(0, 12)]
  );
  instanceId = (await pool.query(`SELECT id FROM principals WHERE kind = 'service' AND is_active = true`)).rows[0].id;
  projectId = (await pool.query('INSERT INTO projects (name) VALUES ($1) RETURNING id', [PROJECT_NAME])).rows[0].id;
  // A delegated user is checked against the project like any user: it holds a grant on the fixture project.
  await pool.query('INSERT INTO project_members (user_id, project_id, granted_by) VALUES ($1, $2, $1)', [U_DELEGATE, projectId]);

  const embedding = await import('../services/embedding.js');
  const embeddingConfig = await import('../config/embeddingConfig.js');
  const dims = embeddingConfig.activeEmbedder().dimensions;
  const spy = vi.spyOn(embedding.embeddingService, 'generateEmbedding').mockImplementation((async () => {
    embedCalls += 1;
    return { embedding: Array.from({ length: dims }, (_, i) => Math.sin(i + 1)), model: 'fake', dimensions: dims };
  }) as never);
  restores.push(() => spy.mockRestore());

  const { routeExecutor } = await import('./helpers/routeExecutorServiceCall.js');
  const { RemoteMcpTransport } = await import('../server/remoteMcpTransport.js');
  const { HealthServer } = await import('../server/healthServer.js');
  health = new HealthServer(
    routeExecutor as never,
    new RemoteMcpTransport({ executeMcpTool: routeExecutor as never, getServerStatus: async () => ({ version: 'test' }) })
  ) as never;
  const started = await health.start();
  const addr = health.address() as AddressInfo | null;
  baseUrl = `http://127.0.0.1:${addr?.port ?? started}`;
}, 120000);

async function cleanup(): Promise<void> {
  await pool.query(`DELETE FROM op_events WHERE project_id IN (SELECT id FROM projects WHERE name = $1 OR name LIKE $2)`, [PROJECT_NAME, `${NEW_PROJECT_PREFIX}%`]);
  await pool.query(`DELETE FROM contexts WHERE project_id IN (SELECT id FROM projects WHERE name = $1)`, [PROJECT_NAME]);
  await pool.query(`DELETE FROM sessions WHERE project_id IN (SELECT id FROM projects WHERE name = $1)`, [PROJECT_NAME]);
  await pool.query('DELETE FROM project_members WHERE user_id = ANY($1)', [ALL_USERS]);
  await pool.query(`DELETE FROM projects WHERE name = $1 OR name LIKE $2`, [PROJECT_NAME, `${NEW_PROJECT_PREFIX}%`]);
  await pool.query('DELETE FROM api_tokens WHERE user_id = ANY($1)', [ALL_USERS]);
  await pool.query('DELETE FROM principals WHERE id = ANY($1)', [ALL_USERS]);
}

afterAll(async () => {
  try {
    for (const r of restores.reverse()) r();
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

beforeEach(() => {
  failingLookups.clear();
  embedCalls = 0;
});

describe('the static credential naming a live user', () => {
  it('context_store: op_events principal_id = the user, delegated_by = the instance principal', async () => {
    const content = contentOf('delegated');
    const r = await storeContext(content, { [DELEGATED_BY]: U_DELEGATE });
    expect(r.status).toBe(200);
    expect(r.isError).toBe(false);
    const rows = await contextRows(content);
    expect(rows).toHaveLength(1);
    expect(await eventFor(rows[0].id)).toEqual({ principal_id: U_DELEGATE, delegated_by: instanceId, op_id: 'context_store' });
  });

  it('the same call without the header: principal_id = the instance principal, delegated_by null', async () => {
    const content = contentOf('plain');
    const r = await storeContext(content);
    expect(r.status).toBe(200);
    expect(r.isError).toBe(false);
    const rows = await contextRows(content);
    expect(rows).toHaveLength(1);
    expect(await eventFor(rows[0].id)).toEqual({ principal_id: instanceId, delegated_by: null, op_id: 'context_store' });
  });

  it('a delegated project_create: op_events principal_id = the user, delegated_by = the instance principal, one grant for the user', async () => {
    const name = `${NEW_PROJECT_PREFIX}${randomUUID().slice(0, 8)}`;
    const r = await callTool('project_create', { name }, { [DELEGATED_BY]: U_DELEGATE });
    expect(r.status).toBe(200);
    expect(r.isError).toBe(false);
    const created = (await pool.query('SELECT id FROM projects WHERE name = $1', [name])).rows;
    expect(created).toHaveLength(1);
    expect(await eventFor(created[0].id)).toEqual({ principal_id: U_DELEGATE, delegated_by: instanceId, op_id: 'project_create' });
    const grants = (await pool.query('SELECT user_id FROM project_members WHERE project_id = $1', [created[0].id])).rows;
    expect(grants).toEqual([{ user_id: U_DELEGATE }]);
  });
});

describe('a delegation header that cannot be honoured is refused first', () => {
  const refusedStart = /^(❌ Error: )?\[DELEGATION_REFUSED\]/;

  it.each([
    ['an admin-owned API token plus the header', { [DELEGATED_BY]: U_DELEGATE }, API_TOKEN],
    ['the static token naming an unknown uuid', { [DELEGATED_BY]: randomUUID() }, STATIC_TOKEN],
    ['the static token naming an inactive user', { [DELEGATED_BY]: U_INACTIVE }, STATIC_TOKEN],
    ['the static token with a header that is not a uuid', { [DELEGATED_BY]: 'not-a-uuid' }, STATIC_TOKEN],
  ])('%s: 403, no contexts row, no op_events row, no handler run', async (_label, headers, bearer) => {
    const content = contentOf('refused');
    const eventsBefore = await opEventCount('context_store');
    const r = await storeContext(content, headers, bearer);
    expect(r.status).toBe(403);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(refusedStart);
    expect(await contextRows(content)).toHaveLength(0);
    expect(await opEventCount('context_store')).toBe(eventsBefore);
    expect(embedCalls).toBe(0);
  });

  it('a read op is refused the same way', async () => {
    const r = await callTool('context_search', { query: 'anything' }, { ...IDENT, [DELEGATED_BY]: 'not-a-uuid' });
    expect(r.status).toBe(403);
    expect(r.text).toMatch(refusedStart);
  });

  it('the instance principal cannot be named as the delegate', async () => {
    const content = contentOf('self');
    const r = await storeContext(content, { [DELEGATED_BY]: instanceId });
    expect(r.status).toBe(403);
    expect(r.text).toMatch(refusedStart);
    expect(await contextRows(content)).toHaveLength(0);
  });

  it('project_create keeps its own code', async () => {
    const name = `${NEW_PROJECT_PREFIX}${randomUUID().slice(0, 8)}`;
    const r = await callTool('project_create', { name }, { [DELEGATED_BY]: 'not-a-uuid' });
    expect(r.status).toBe(403);
    expect(r.text).toContain('[PROJECT_CREATE_DELEGATION_REFUSED]');
    expect((await pool.query('SELECT 1 FROM projects WHERE name = $1', [name])).rows).toHaveLength(0);
  });
});

describe('the principal lookup failing', () => {
  it('answers 503 with no handler run and no row written', async () => {
    failingLookups.add(U_LOOKUP_FAILS);
    const content = contentOf('lookup-fails');
    const eventsBefore = await opEventCount('context_store');
    const r = await storeContext(content, { [DELEGATED_BY]: U_LOOKUP_FAILS });
    expect(r.status).toBe(503);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^(❌ Error: )?\[DELEGATION_REFUSED\]/);
    expect(embedCalls).toBe(0);
    expect(await contextRows(content)).toHaveLength(0);
    expect(await opEventCount('context_store')).toBe(eventsBefore);
  });

  it('project_create answers 503 with its own code and creates nothing', async () => {
    failingLookups.add(U_LOOKUP_FAILS);
    const name = `${NEW_PROJECT_PREFIX}${randomUUID().slice(0, 8)}`;
    const r = await callTool('project_create', { name }, { [DELEGATED_BY]: U_LOOKUP_FAILS });
    expect(r.status).toBe(503);
    expect(r.text).toContain('[PROJECT_CREATE_DELEGATION_REFUSED]');
    expect((await pool.query('SELECT 1 FROM projects WHERE name = $1', [name])).rows).toHaveLength(0);
  });
});
