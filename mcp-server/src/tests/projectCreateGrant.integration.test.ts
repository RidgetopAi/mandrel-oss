/**
 * project_create is exempt from the G2 guard and writes the project AND its creator grant in
 * ONE transaction — driven through the REAL flat route (POST /mcp/tools/project_create) on a
 * STARTED health server over a real migrated scratch database, with the shipped bearer guards
 * (MCP_BRIDGE_AUTH_ENABLED true).
 *
 *   1. static token + a live delegated id, NO X-Connection-ID / X-Mandrel-Project: created,
 *      exactly one grant for the delegated user;
 *   2. static token + a delegated id no principals row has (or an inactive / non-uuid one):
 *      403, [PROJECT_CREATE_DELEGATION_REFUSED], nothing created;
 *   3. the header with an admin-owned API token, and with a Command browser JWT: refused;
 *   4. no header: API token -> the token owner; browser JWT -> that user; static -> no grant;
 *   5. one transaction: a grant insert that fails leaves no project row;
 *   6. every successful create (with or without a grantee) commits exactly one project_create
 *      op_events row naming the new project, in the same strict unit; when the append fails
 *      (a test trigger on op_events), nothing is created: no project row and no grant row.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { Pool } from 'pg';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { reserveEphemeralPort } from './helpers/ephemeralPort.js';

vi.mock('crypto', async (importActual) => await importActual<typeof import('crypto')>());
vi.mock('node:crypto', async (importActual) => await importActual<typeof import('node:crypto')>());

const SCRATCH = requireScratchDb('PCG');
const STATIC_TOKEN = 'test-static-token-for-project-create-grant';
const JWT_SECRET = 'test-command-jwt-secret-for-project-create-grant';
const U_ADMIN = '9c0c0000-0000-4000-8000-9c0c000000a1';
const U_BROWSER = '9c0c0000-0000-4000-8000-9c0c000000b2';
const U_DELEGATE = '9c0c0000-0000-4000-8000-9c0c000000c3';
const U_FAILING = '9c0c0000-0000-4000-8000-9c0c000000d4';
const U_INACTIVE = '9c0c0000-0000-4000-8000-9c0c000000e5';
const ALL_USERS = [U_ADMIN, U_BROWSER, U_DELEGATE, U_FAILING, U_INACTIVE];
const API_TOKEN = `mdl_${randomBytes(32).toString('base64url')}`;
const DELEGATED_BY = 'X-Mandrel-Delegated-By';
const REFUSED = '[PROJECT_CREATE_DELEGATION_REFUSED]';
const NAME_PREFIX = 'pcg-itest-';
const TRIGGER_FN = 'pcg_itest_refuse_grant';
const TRIGGER = 'pcg_itest_refuse_grant_trg';
const EVENT_TRIGGER_FN = 'pcg_itest_refuse_event';
const EVENT_TRIGGER = 'pcg_itest_refuse_event_trg';
const EVENT_FAIL_PREFIX = `${NAME_PREFIX}noevent-`;

let pool: Pool;
let baseUrl = '';
let health: { stop(): Promise<void>; start(): Promise<number>; address(): unknown };

const sha = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');
const b64 = (o: object): string => Buffer.from(JSON.stringify(o)).toString('base64url');
function browserJwt(userId: string): string {
  const input = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ userId, exp: Math.floor(Date.now() / 1000) + 3600 })}`;
  return `${input}.${createHmac('sha256', JWT_SECRET).update(input).digest('base64url')}`;
}
const nameOf = (label: string): string => `${NAME_PREFIX}${label}-${randomUUID().slice(0, 8)}`;

interface Reply { status: number; isError: boolean; text: string }

async function createProject(name: string, headers: Record<string, string> = {}, bearer = STATIC_TOKEN): Promise<Reply> {
  const res = await fetch(`${baseUrl}/mcp/tools/project_create`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}`, ...headers },
    body: JSON.stringify({ arguments: { name } }),
  });
  const body = (await res.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
  return {
    status: res.status,
    isError: body.result?.isError === true,
    text: (body.result?.content ?? []).map((c) => c.text ?? '').join('\n'),
  };
}

async function projectRows(name: string): Promise<string[]> {
  return (await pool.query('SELECT id FROM projects WHERE name = $1', [name])).rows.map((r) => r.id);
}
async function grantsFor(name: string): Promise<Array<{ user_id: string; granted_by: string }>> {
  return (
    await pool.query(
      `SELECT a.user_id, a.granted_by FROM project_members a JOIN projects p ON p.id = a.project_id WHERE p.name = $1`,
      [name]
    )
  ).rows;
}

interface EventRow { op_id: string; target_type: string; target_id: string; project_id: string; principal_id: string | null }
async function eventsFor(projectId: string): Promise<EventRow[]> {
  return (
    await pool.query(
      `SELECT op_id, target_type, target_id, project_id, principal_id FROM op_events
        WHERE target_id = $1 OR project_id = $1`,
      [projectId]
    )
  ).rows;
}
/** Assert the one project_create event for the named project; principal checked when given. */
async function expectOneCreateEvent(name: string, principal: string | null): Promise<void> {
  const ids = await projectRows(name);
  expect(ids).toHaveLength(1);
  const events = await eventsFor(ids[0]);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ op_id: 'project_create', target_type: 'project', target_id: ids[0], project_id: ids[0] });
  if (principal !== null) expect(events[0].principal_id).toBe(principal);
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
    MANDREL_JWT_SECRET: JWT_SECRET,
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
  await user(U_ADMIN, 'pcgadmin', 'admin');
  await user(U_BROWSER, 'pcgbrowser', 'user');
  await user(U_DELEGATE, 'pcgdelegate', 'user');
  await user(U_FAILING, 'pcgfailing', 'user');
  await user(U_INACTIVE, 'pcginactive', 'user', false);
  await pool.query(
    `INSERT INTO api_tokens (user_id, name, token_hash, display_prefix) VALUES ($1,'pcg',$2,$3)`,
    [U_ADMIN, sha(API_TOKEN), API_TOKEN.slice(0, 12)]
  );
  // The grant insert for U_FAILING is made to fail, so the one-transaction case has a real failure to roll back.
  await pool.query(`
    CREATE OR REPLACE FUNCTION ${TRIGGER_FN}() RETURNS trigger LANGUAGE plpgsql AS $f$
    BEGIN
      IF NEW.user_id = '${U_FAILING}'::uuid THEN RAISE EXCEPTION 'pcg itest: grant refused'; END IF;
      RETURN NEW;
    END $f$`);
  await pool.query(
    `CREATE TRIGGER ${TRIGGER} BEFORE INSERT ON project_members FOR EACH ROW EXECUTE FUNCTION ${TRIGGER_FN}()`
  );
  // The op_events append is made to fail for a project whose name carries EVENT_FAIL_PREFIX (the
  // project row inserted earlier in the same transaction is visible to the trigger).
  await pool.query(`
    CREATE OR REPLACE FUNCTION ${EVENT_TRIGGER_FN}() RETURNS trigger LANGUAGE plpgsql AS $f$
    BEGIN
      IF NEW.op_id = 'project_create' AND EXISTS (
        SELECT 1 FROM projects p WHERE p.id = NEW.project_id AND p.name LIKE '${EVENT_FAIL_PREFIX}%'
      ) THEN RAISE EXCEPTION 'pcg itest: op_events append refused'; END IF;
      RETURN NEW;
    END $f$`);
  await pool.query(
    `CREATE TRIGGER ${EVENT_TRIGGER} BEFORE INSERT ON op_events FOR EACH ROW EXECUTE FUNCTION ${EVENT_TRIGGER_FN}()`
  );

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
}, 120000);

async function cleanup(): Promise<void> {
  await pool.query(`DROP TRIGGER IF EXISTS ${EVENT_TRIGGER} ON op_events`);
  await pool.query(`DROP FUNCTION IF EXISTS ${EVENT_TRIGGER_FN}()`);
  await pool.query(`DROP TRIGGER IF EXISTS ${TRIGGER} ON project_members`);
  await pool.query(`DROP FUNCTION IF EXISTS ${TRIGGER_FN}()`);
  await pool.query(`DELETE FROM projects WHERE name LIKE $1`, [`${NAME_PREFIX}%`]);
  await pool.query('DELETE FROM api_tokens WHERE user_id = ANY($1)', [ALL_USERS]);
  await pool.query('DELETE FROM principals WHERE id = ANY($1)', [ALL_USERS]);
}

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

describe('static credential with a delegated user', () => {
  it('creates the project with exactly one grant for the delegated user, with no connection or project header', async () => {
    const name = nameOf('delegated');
    const r = await createProject(name, { [DELEGATED_BY]: U_DELEGATE });
    expect(r.isError).toBe(false);
    expect(r.status).toBe(200);
    expect(await projectRows(name)).toHaveLength(1);
    expect(await grantsFor(name)).toEqual([{ user_id: U_DELEGATE, granted_by: U_DELEGATE }]);
    await expectOneCreateEvent(name, U_DELEGATE);
  });

  it.each([
    ['a random uuid no principals row has', randomUUID()],
    ['an inactive user', U_INACTIVE],
    ['a value that is not a uuid', 'not-a-uuid'],
  ])('refuses %s with 403 and creates nothing', async (_label, id) => {
    const name = nameOf('unknown');
    const r = await createProject(name, { [DELEGATED_BY]: id });
    expect(r.status).toBe(403);
    expect(r.isError).toBe(true);
    expect(r.text).toContain(REFUSED);
    expect(await projectRows(name)).toHaveLength(0);
  });
});

describe('the delegation header is honoured for the static credential only', () => {
  it('an admin-owned API token presenting the header is refused', async () => {
    const name = nameOf('token-header');
    const r = await createProject(name, { [DELEGATED_BY]: U_DELEGATE }, API_TOKEN);
    expect(r.status).toBe(403);
    expect(r.isError).toBe(true);
    expect(r.text).toContain(REFUSED);
    expect(await projectRows(name)).toHaveLength(0);
  });

  it('a Command browser JWT presenting the header is refused', async () => {
    const name = nameOf('browser-header');
    const r = await createProject(name, { [DELEGATED_BY]: U_DELEGATE }, browserJwt(U_BROWSER));
    expect(r.status).toBe(403);
    expect(r.isError).toBe(true);
    expect(r.text).toContain(REFUSED);
    expect(await projectRows(name)).toHaveLength(0);
  });
});

describe('with no delegation header the grantee is the call\'s own principal', () => {
  it('an admin-owned API token grants only its owner', async () => {
    const name = nameOf('token');
    const r = await createProject(name, {}, API_TOKEN);
    expect(r.isError).toBe(false);
    expect(await grantsFor(name)).toEqual([{ user_id: U_ADMIN, granted_by: U_ADMIN }]);
    await expectOneCreateEvent(name, U_ADMIN);
  });

  it('a browser JWT grants only that JWT\'s user', async () => {
    const name = nameOf('browser');
    const r = await createProject(name, {}, browserJwt(U_BROWSER));
    expect(r.isError).toBe(false);
    expect(await grantsFor(name)).toEqual([{ user_id: U_BROWSER, granted_by: U_BROWSER }]);
    await expectOneCreateEvent(name, U_BROWSER);
  });

  it('the static token creates the project with zero grant rows', async () => {
    const name = nameOf('static');
    const r = await createProject(name);
    expect(r.isError).toBe(false);
    expect(r.status).toBe(200);
    expect(await projectRows(name)).toHaveLength(1);
    expect(await grantsFor(name)).toEqual([]);
    await expectOneCreateEvent(name, null);
  });
});

describe('one transaction', () => {
  it('a failing grant insert answers isError and leaves no project row', async () => {
    const name = nameOf('atomic');
    const r = await createProject(name, { [DELEGATED_BY]: U_FAILING });
    expect(r.isError).toBe(true);
    expect(await projectRows(name)).toHaveLength(0);
  });
});

describe('the op event is part of the same strict unit', () => {
  it('a static-token create (no grantee) whose op_events append fails answers isError and creates nothing', async () => {
    const name = `${EVENT_FAIL_PREFIX}static-${randomUUID().slice(0, 8)}`;
    const r = await createProject(name);
    expect(r.isError).toBe(true);
    expect(await projectRows(name)).toHaveLength(0);
    expect(await grantsFor(name)).toEqual([]);
  });

  it('an API-token create (with a grantee) whose op_events append fails answers isError and leaves no project and no grant', async () => {
    const name = `${EVENT_FAIL_PREFIX}token-${randomUUID().slice(0, 8)}`;
    const r = await createProject(name, {}, API_TOKEN);
    expect(r.isError).toBe(true);
    expect(await projectRows(name)).toHaveLength(0);
    expect(await grantsFor(name)).toEqual([]);
  });
});
