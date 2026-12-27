/**
 * Merge rule compares the CREDENTIAL, not self-declared X-Actor-ID names.
 * Real DB, real role-scoped api_tokens verified by the shipped verifier,
 * the shipped task handlers, and the ambient scope established the way the transports do it
 * (tokenRole + tokenPrincipal from the verified principal; `actor` is the X-Actor-ID-derived
 * context actor, i.e. whatever the client said).
 *  (1) build by a worker token + verdict by a critic token merge even when the two calls send the
 *      SAME header actor (names are not consulted); two writes with the SAME scoped credential
 *      fail `actor-differs` even when their headers differ.
 *  (2) a scoped token's stamped actor is the TOKEN'S identity; a disagreeing X-Actor-ID is ignored.
 *      Full tokens keep today's behaviour (derived actor stamped, no credential, names compared).
 *  (3) a client can never forge a `credential` (stripped on update, bulk, create).
 */
import { describe, test, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';

vi.mock('crypto', async (importActual) => await importActual<typeof import('crypto')>());
vi.mock('node:crypto', async (importActual) => await importActual<typeof import('node:crypto')>());

import { db } from '../config/database.js';
import { tasksRoutes } from '../routes/tasks.routes.js';
import { validateToolArguments } from '../middleware/validation.js';
import { runWithProjectScope } from '../services/effectiveProjectScope.js';
import { PUNCH_RULES_CONFIG } from '../config/taskStageConfig.js';
import { createApiTokenVerifier, hashApiToken } from '../services/apiTokenAuth.js';
import { tokenRoleOf, tokenPrincipalOf } from '../middleware/bearerAuth.js';
import { evaluateMergeRule } from '../config/punchMergeRuleConfig.js';

const STAMP = Date.now();
const SHA = 'b'.repeat(40);
const OWNER = 'bbee0000-0000-4000-8000-bbee000000a1';
const OWNER2 = 'bbee0000-0000-4000-8000-bbee000000a2';
const OWNER_NAME = `bbee-owner-${STAMP}`;
const OWNER2_NAME = `bbee-owner2-${STAMP}`;
const TOKENS: Record<string, string> = {
  worker: `mdl_bbee-worker-${STAMP}`, critic: `mdl_bbee-critic-${STAMP}`, full: `mdl_bbee-full-${STAMP}`,
  critic2: `mdl_bbee-critic2-${STAMP}`,
};
const ORIGINAL_MODE = PUNCH_RULES_CONFIG.mode;
let projectId: string;

/** Run `fn` as a request authenticated with the named token, sending `header` as X-Actor-ID. */
async function asToken<T>(name: keyof typeof TOKENS, header: string | undefined, fn: (ctx: { actor?: string }) => Promise<T>): Promise<T> {
  const res = await createApiTokenVerifier(db)(TOKENS[name]);
  if (res.kind !== 'ok') throw new Error(`token ${name} did not verify`);
  const subject = { via: 'api_token' as const, sub: res.principal.principal, tokenRole: res.principal.role };
  const tokenRole = tokenRoleOf({ oauthSubject: subject });
  const tokenPrincipal = tokenPrincipalOf({ oauthSubject: subject });
  // The derived actor: verified principal (legacy ladder: auth > declared) — or the header when
  // there is no principal. Either way it is what a client can influence, which is the point.
  const actor = header ?? res.principal.principal;
  return runWithProjectScope({ tokenRole, tokenPrincipal, actor }, () => fn({ actor }));
}

async function makeTask(stage: string, punch: Record<string, any> | null = null): Promise<string> {
  const r = await db.query(
    `INSERT INTO tasks (project_id, title, type, priority, status, stage, metadata)
     VALUES ($1, 'bbee credential', 'general', 'medium', 'todo', $2, $3::jsonb) RETURNING id`,
    [projectId, stage, JSON.stringify(punch ? { punch } : {})]);
  return r.rows[0].id;
}
const row = async (id: string) => (await db.query('SELECT stage, metadata FROM tasks WHERE id = $1', [id])).rows[0];
const update = (args: any, ctx: any) => tasksRoutes.handleUpdate(validateToolArguments('task_update', { projectId, ...args }), ctx);
const create = (args: any, ctx: any) => tasksRoutes.handleCreate(validateToolArguments('task_create', { projectId, title: 'bbee create', ...args }), ctx);
const bulk = (args: any, ctx: any) => tasksRoutes.handleBulkUpdate(validateToolArguments('task_bulk_update', { projectId, ...args }), ctx);

beforeAll(async () => {
  PUNCH_RULES_CONFIG.mode = 'enforce';
  const p = await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'bbee credential') RETURNING id`, [`bbee-cred-${STAMP}`]);
  projectId = p.rows[0].id;
  for (const [id, name] of [[OWNER, OWNER_NAME], [OWNER2, OWNER2_NAME]]) {
    await db.query(`INSERT INTO principals (id, username, email, password_hash, role, is_active)
      VALUES ($1, $2, $3, 'x', 'admin', true)`, [id, name, `${name}@example.test`]);
  }
  const owners: Record<string, string> = { worker: OWNER, critic: OWNER, full: OWNER, critic2: OWNER2 };
  for (const [name, t] of Object.entries(TOKENS)) {
    const role = name.startsWith('critic') ? 'critic' : name;
    await db.query(`INSERT INTO api_tokens (user_id, name, token_hash, display_prefix, role) VALUES ($1, $2, $3, 'mdl_bbee', $4)`,
      [owners[name], `bbee-${name}-${STAMP}`, hashApiToken(t), role]);
  }
});
afterEach(() => { PUNCH_RULES_CONFIG.mode = 'enforce'; });
afterAll(async () => {
  PUNCH_RULES_CONFIG.mode = ORIGINAL_MODE;
  await db.query('DELETE FROM tasks WHERE project_id = $1', [projectId]);
  await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
  await db.query('DELETE FROM api_tokens WHERE user_id = ANY($1)', [[OWNER, OWNER2]]);
  await db.query('DELETE FROM principals WHERE id = ANY($1)', [[OWNER, OWNER2]]);
});

describe('(1) the distinct-writer check uses the credential', () => {
  test('worker-token build + critic-token verdict merge, even when BOTH send the same X-Actor-ID (one owner: same principal)', async () => {
    const id = await makeTask('claimed');
    const w = await asToken('worker', 'same-name', (c) => update({ taskId: id, stage: 'verifying', punch: { build: { sha: SHA } } }, c));
    expect(w.isError).toBeFalsy();
    const c = await asToken('critic', 'same-name', (ctx) => update({ taskId: id, stage: 'evidence', punch: { verdict: { result: 'PASS', sha: SHA } } }, ctx));
    expect(c.isError).toBeFalsy();
    const m = await asToken('critic', 'same-name', (ctx) => update({ taskId: id, stage: 'merged' }, ctx));
    expect(m.isError).toBeFalsy();
    const after = await row(id);
    expect(after.stage).toBe('merged');
    expect(after.metadata.punch.build.actor).toBe(after.metadata.punch.verdict.actor); // names equal…
    expect([after.metadata.punch.build.credential, after.metadata.punch.verdict.credential]).toEqual(['worker', 'critic']); // …credentials decide
  });

  test('two writes with the SAME scoped credential are refused at merge even though X-Actor-ID headers differ', async () => {
    // Both blocks credentialed "critic" (two different critic tokens, different owners, different headers).
    const id = await makeTask('evidence', {
      build: { sha: SHA, actor: 'owner-a', role: 'critic', credential: 'critic' },
      verdict: { result: 'PASS', sha: SHA, actor: 'owner-b', role: 'critic', credential: 'critic' },
    });
    const r = await asToken('critic2', 'a-different-header', (c) => update({ taskId: id, stage: 'merged' }, c));
    expect(r.isError).toBe(true);
    expect(r.structuredContent!.code).toBe('PUNCH_MERGE_RULE_FAILED');
    expect(r.content[0].text).toMatch(/actor-differs/);
    expect((await row(id)).stage).toBe('evidence');
  });

  test('evaluateMergeRule: credentials decide when both present; names decide otherwise', () => {
    const base = { build: { sha: SHA, role: 'worker' }, verdict: { result: 'PASS', sha: SHA, role: 'critic' } };
    expect(evaluateMergeRule({ build: { ...base.build, actor: 'x', credential: 'worker' }, verdict: { ...base.verdict, actor: 'x', credential: 'critic' } })).toBeNull();
    expect(evaluateMergeRule({ build: { ...base.build, actor: 'x', credential: 'worker' }, verdict: { ...base.verdict, actor: 'y', credential: 'worker' } })!.failed.map((f) => f.check)).toEqual(['actor-differs']);
    // only one side credentialed → today's name comparison
    expect(evaluateMergeRule({ build: { ...base.build, actor: 'x', credential: 'worker' }, verdict: { ...base.verdict, actor: 'x' } })!.failed.map((f) => f.check)).toEqual(['actor-differs']);
    expect(evaluateMergeRule({ build: { ...base.build, actor: 'x' }, verdict: { ...base.verdict, actor: 'y' } })).toBeNull();
  });
});

describe('(2) a scoped token stamps its OWN identity, not X-Actor-ID', () => {
  test.each([['worker', 'build'], ['critic', 'verdict']] as const)('%s token: %s.actor is the token principal; the disagreeing header is ignored', async (tok, block) => {
    const id = await makeTask('claimed', block === 'verdict' ? { build: { sha: SHA, actor: 'z', role: 'worker' } } : null);
    const payload = block === 'build' ? { build: { sha: SHA, actor: 'claimed-in-payload' } } : { verdict: { result: 'PASS', sha: SHA, actor: 'claimed-in-payload' } };
    const stage = block === 'build' ? 'verifying' : 'evidence';
    if (block === 'verdict') await db.query(`UPDATE tasks SET stage='verifying' WHERE id=$1`, [id]);
    const r = await asToken(tok, 'spoofed-header', (c) => update({ taskId: id, stage, punch: payload }, c));
    expect(r.isError).toBeFalsy();
    const stamped = (await row(id)).metadata.punch[block];
    expect(stamped.actor).toBe(OWNER_NAME);
    expect(stamped.actor).not.toBe('spoofed-header');
    expect(stamped.credential).toBe(tok);
  });

  test('full token keeps today\'s behaviour: derived actor stamped, NO credential, names compared (same name refused)', async () => {
    const id = await makeTask('claimed');
    const b = await asToken('full', 'builder', (c) => update({ taskId: id, stage: 'verifying', punch: { build: { sha: SHA, role: 'worker', credential: 'worker' } } }, c));
    expect(b.isError).toBeFalsy();
    const v = await asToken('full', 'builder', (c) => update({ taskId: id, punch: { verdict: { result: 'PASS', sha: SHA, role: 'critic' } } }, c));
    expect(v.isError).toBeFalsy();
    const stamped = (await row(id)).metadata.punch;
    expect(stamped.build.actor).toBe('builder');
    expect(stamped.build.credential).toBeUndefined(); // forged credential stripped
    await db.query(`UPDATE tasks SET stage='evidence' WHERE id=$1`, [id]);
    const m = await asToken('full', 'builder', (c) => update({ taskId: id, stage: 'merged' }, c));
    expect(m.isError).toBe(true);
    expect(m.content[0].text).toMatch(/actor-differs/);
  });
});

describe('(3) a credential cannot be forged by the client', () => {
  test('stripped on update (metadata.punch), bulk and create when the caller holds no scoped token', async () => {
    const forged = { sha: SHA, actor: 'a', role: 'worker', credential: 'critic' };
    const id = await makeTask('claimed');
    await update({ taskId: id, metadata: { punch: { build: forged } } }, { actor: 'a' });
    expect((await row(id)).metadata.punch.build.credential).toBeUndefined();
    const id2 = await makeTask('claimed');
    await bulk({ task_ids: [id2], punch: { build: forged } }, { actor: 'a' });
    expect((await row(id2)).metadata.punch.build.credential).toBeUndefined();
    const created = await create({ punch: { build: forged } }, { actor: 'a' });
    expect(created.isError).toBeFalsy();
    const rows = await db.query(`SELECT metadata FROM tasks WHERE project_id=$1 AND title='bbee create'`, [projectId]);
    expect(rows.rows.length).toBeGreaterThan(0);
    for (const r of rows.rows) expect(r.metadata?.punch?.build?.credential).toBeUndefined();
  });
});
