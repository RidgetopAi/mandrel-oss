/**
 * D6 role-scoped API tokens on punch writes (an earlier decision D6).
 * Real DB; the scoped role is established the way the transports establish it
 * (runWithProjectScope({ tokenRole })), and the SHIPPED handlers run.
 *  (a) worker: verdict write refused; move to evidence/merged refused; build write allowed.
 *  (b) critic: build write refused; verdict write allowed and role STAMPED 'critic'.
 *  (c) full / OAuth-equivalent (no scoped role): self-declared roles kept, nothing refused.
 *  (d) MANDREL_PUNCH_RULES=off: scoped refusals and stamp do not apply; observe/enforce do.
 *  (e) the verifier reads api_tokens.role and bearerAuth carries it to the request.
 */
import { describe, test, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';

vi.mock('crypto', async (importActual) => await importActual<typeof import('crypto')>());
vi.mock('node:crypto', async (importActual) => await importActual<typeof import('node:crypto')>());

import { Pool } from 'pg';
import { db } from '../config/database.js';
import { tasksRoutes } from '../routes/tasks.routes.js';
import { validateToolArguments } from '../middleware/validation.js';
import { runWithProjectScope } from '../services/effectiveProjectScope.js';
import { PUNCH_RULES_CONFIG, type PunchRulesMode } from '../config/taskStageConfig.js';
import type { ScopedTokenRole } from '../config/punchTokenRoleConfig.js';
import { createApiTokenVerifier, hashApiToken } from '../services/apiTokenAuth.js';
import { tokenRoleOf } from '../middleware/bearerAuth.js';

const STAMP = Date.now();
let projectId: string;
const ORIGINAL_MODE = PUNCH_RULES_CONFIG.mode;
const SHA = 'a'.repeat(40);
const build = (over: Record<string, any> = {}) => ({ sha: SHA, actor: 'alice', role: 'worker', ...over });
const verdict = (over: Record<string, any> = {}) => ({ result: 'PASS', sha: SHA, actor: 'bob', role: 'critic', ...over });

const as = <T>(role: ScopedTokenRole | undefined, fn: () => Promise<T>): Promise<T> =>
  runWithProjectScope({ tokenRole: role }, fn);

async function makeTask(stage: string, punch: Record<string, any> | null = null): Promise<string> {
  const r = await db.query(
    `INSERT INTO tasks (project_id, title, type, priority, status, stage, metadata)
     VALUES ($1, 'token role fuse', 'general', 'medium', 'todo', $2, $3::jsonb) RETURNING id`,
    [projectId, stage, JSON.stringify(punch ? { punch } : {})]);
  return r.rows[0].id;
}
async function row(id: string) {
  return (await db.query('SELECT stage, metadata FROM tasks WHERE id = $1', [id])).rows[0];
}
const update = (args: any) => tasksRoutes.handleUpdate(validateToolArguments('task_update', { projectId, ...args }));
const bulk = (args: any) => tasksRoutes.handleBulkUpdate(validateToolArguments('task_bulk_update', { projectId, ...args }));
const create = (args: any) => tasksRoutes.handleCreate(validateToolArguments('task_create', { projectId, title: 'tr create', ...args }));
const setMode = (m: PunchRulesMode) => { PUNCH_RULES_CONFIG.mode = m; };
const refused = (r: any, re: RegExp) => {
  expect(r.isError).toBe(true);
  expect(r.structuredContent.code).toBe('PUNCH_TOKEN_ROLE_REFUSED');
  expect(r.content[0].text).toMatch(re);
};

beforeAll(async () => {
  const p = await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'punch token role') RETURNING id`, [`punch-token-role-${STAMP}`]);
  projectId = p.rows[0].id;
});
afterEach(() => { PUNCH_RULES_CONFIG.mode = ORIGINAL_MODE; });
afterAll(async () => {
  await db.query('DELETE FROM tasks WHERE project_id = $1', [projectId]);
  await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
});

describe.each(['enforce', 'observe'] as const)('mode %s', (mode) => {
  beforeAll(() => setMode(mode));

  test('worker token: verdict write refused (punch arg and metadata.punch), row unchanged', async () => {
    setMode(mode);
    const id = await makeTask('verifying', { build: build() });
    const before = await row(id);
    refused(await as('worker', () => update({ taskId: id, punch: { verdict: verdict() } })), /may not write punch\.verdict/);
    refused(await as('worker', () => update({ taskId: id, metadata: { punch: { verdict: verdict() } } })), /punch\.verdict/);
    expect((await row(id)).metadata).toEqual(before.metadata);
  });

  test.each(['evidence', 'merged'])('worker token: move to %s refused', async (to) => {
    setMode(mode);
    const id = await makeTask('verifying', { build: build(), verdict: verdict() });
    refused(await as('worker', () => update({ taskId: id, stage: to })), new RegExp(`stage "${to}"`));
    expect((await row(id)).stage).toBe('verifying');
    refused(await as('worker', () => bulk({ task_ids: [id], stage: to })), new RegExp(`stage "${to}"`));
    expect((await row(id)).stage).toBe('verifying');
  });

  test('worker token: build write and move up to verifying allowed; role stamped from token', async () => {
    setMode(mode);
    const id = await makeTask('claimed');
    const r = await as('worker', () => update({ taskId: id, stage: 'verifying', punch: { build: build({ role: 'critic' }) } }));
    expect(r.isError).toBeFalsy();
    const after = await row(id);
    expect(after.stage).toBe('verifying');
    expect(after.metadata.punch.build.role).toBe('worker');
  });

  test('critic token: build write refused (punch arg, metadata.punch, bulk, create)', async () => {
    setMode(mode);
    const id = await makeTask('verifying');
    refused(await as('critic', () => update({ taskId: id, punch: { build: build() } })), /may not write punch\.build/);
    refused(await as('critic', () => update({ taskId: id, metadata: { punch: { build: build() } } })), /punch\.build/);
    refused(await as('critic', () => bulk({ task_ids: [id], punch: { build: build() } })), /punch\.build/);
    refused(await as('critic', () => create({ punch: { build: build() } })), /punch\.build/);
    expect((await row(id)).metadata.punch).toBeUndefined();
  });

  test('critic token: verdict stored with role=critic even when payload says worker; verifying->evidence ok', async () => {
    setMode(mode);
    const id = await makeTask('verifying', { build: build() });
    const r = await as('critic', () => update({ taskId: id, stage: 'evidence', punch: { verdict: verdict({ role: 'worker' }) } }));
    expect(r.isError).toBeFalsy();
    const after = await row(id);
    expect(after.stage).toBe('evidence');
    expect(after.metadata.punch.verdict.role).toBe('critic');
    // and via metadata.punch + bulk
    const id2 = await makeTask('verifying', { build: build() });
    await as('critic', () => update({ taskId: id2, metadata: { punch: { verdict: verdict({ role: 'worker' }) } } }));
    expect((await row(id2)).metadata.punch.verdict.role).toBe('critic');
    const id3 = await makeTask('verifying', { build: build() });
    await as('critic', () => bulk({ task_ids: [id3], punch: { verdict: verdict({ role: 'worker' }) } }));
    expect((await row(id3)).metadata.punch.verdict.role).toBe('critic');
  });

  test('critic token may omit role from its verdict (stamped before the shape check)', async () => {
    setMode(mode);
    const id = await makeTask('verifying', { build: build() });
    const { role: _r, ...noRole } = verdict();
    const r = await as('critic', () => update({ taskId: id, punch: { verdict: noRole } }));
    expect(r.isError).toBeFalsy();
    expect((await row(id)).metadata.punch.verdict.role).toBe('critic');
  });

  test('full token / OAuth (no scoped role): self-declared roles kept, nothing refused', async () => {
    setMode(mode);
    const id = await makeTask('verifying');
    const r = await as(undefined, () => update({ taskId: id, punch: { build: build({ role: 'human' }), verdict: verdict({ role: 'human' }) } }));
    expect(r.isError).toBeFalsy();
    const m = (await row(id)).metadata.punch;
    expect(m.build.role).toBe('human');
    expect(m.verdict.role).toBe('human');
    const r2 = await update({ taskId: id, stage: 'evidence' }); // no scope store at all
    expect(r2.isError).toBeFalsy();
  });
});

describe('MANDREL_PUNCH_RULES=off', () => {
  test('scoped refusals and the stamp do not apply', async () => {
    setMode('off');
    const id = await makeTask('verifying', { build: build() });
    const r = await as('worker', () => update({ taskId: id, stage: 'merged', punch: { verdict: verdict({ role: 'worker' }) } }));
    expect(r.isError).toBeFalsy();
    const after = await row(id);
    expect(after.stage).toBe('merged');
    expect(after.metadata.punch.verdict.role).toBe('worker');
    const id2 = await makeTask('verifying');
    const r2 = await as('critic', () => update({ taskId: id2, punch: { build: build({ role: 'x' }) } }));
    expect(r2.isError).toBeFalsy();
    expect((await row(id2)).metadata.punch.build.role).toBe('x');
  });
});

describe('credential -> role (verifier + request)', () => {
  const U = 'c4db0000-0000-4000-8000-c4db000000a1';
  const tokens: Record<string, string> = { full: 'mdl_c4db-full', worker: 'mdl_c4db-worker', critic: 'mdl_c4db-critic' };
  beforeAll(async () => {
    await db.query(`INSERT INTO principals (id, username, email, password_hash, role, is_active)
      VALUES ($1, 'c4db-owner', 'c4db@example.test', 'x', 'admin', true) ON CONFLICT (id) DO NOTHING`, [U]);
    for (const [role, t] of Object.entries(tokens)) {
      await db.query(`INSERT INTO api_tokens (user_id, name, token_hash, display_prefix, role) VALUES ($1, $2, $3, 'mdl_c4db', $4)`,
        [U, `c4db-${role}`, hashApiToken(t), role]);
    }
  });
  afterAll(async () => {
    await db.query('DELETE FROM api_tokens WHERE user_id = $1', [U]);
    await db.query('DELETE FROM principals WHERE id = $1', [U]);
  });

  test.each(['full', 'worker', 'critic'])('verifier returns role %s', async (role) => {
    const res = await createApiTokenVerifier(db)(tokens[role]);
    expect(res.kind).toBe('ok');
    if (res.kind === 'ok') expect(res.principal.role).toBe(role);
  });

  test('tokenRoleOf: scoped roles surface, full / oauth / static do not', () => {
    expect(tokenRoleOf({ oauthSubject: { via: 'api_token', tokenRole: 'worker' } })).toBe('worker');
    expect(tokenRoleOf({ oauthSubject: { via: 'api_token', tokenRole: 'critic' } })).toBe('critic');
    expect(tokenRoleOf({ oauthSubject: { via: 'api_token', tokenRole: 'full' } })).toBeUndefined();
    expect(tokenRoleOf({ oauthSubject: { tokenRole: 'worker' } })).toBeUndefined(); // not an api_token subject
    expect(tokenRoleOf({})).toBeUndefined();
  });

  test('the database refuses an unknown role', async () => {
    const raw = new Pool({ database: process.env.DATABASE_NAME, user: process.env.DATABASE_USER, password: process.env.DATABASE_PASSWORD, host: process.env.DATABASE_HOST, port: Number(process.env.DATABASE_PORT) });
    try {
      await expect(raw.query(`INSERT INTO api_tokens (user_id, name, token_hash, display_prefix, role) VALUES ($1,'bad',$2,'mdl_c4db','god')`,
        [U, hashApiToken('mdl_c4db-bad')])).rejects.toThrow(/api_tokens_role_check/);
    } finally { await raw.end(); }
  });
});
