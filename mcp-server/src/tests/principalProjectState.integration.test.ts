/**
 * principal_project_state — the switch writer and the boot seeds (W3.2 punch 10), against a
 * real migrated scratch database.
 *
 *   1. project_switch: writes the connection row + the handle row; transport key_kind; a second
 *      switch updates both; anonymous writes only the connection row; an unknown principal is
 *      refused and writes nothing.
 *   2. boot seed (ensureInstanceDefault): 'aidis-bootstrap' > most recently updated (metadata.is_primary is not read);
 *      never overwrites; zero projects leaves NULL.
 *
 * Seed cases run inside a transaction that always rolls back. Env is set with
 * vi.stubEnv in beforeAll and restored in afterAll inside a finally.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool, type PoolClient } from 'pg';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { testCallContext } from './helpers/testCallContext.js';
import type { Principal } from '../identity/resolvePrincipal.js';
import type { Queryable } from '../infra/db/unitOfWork.js';

const SCRATCH = requireScratchDb('PPS');
const TABLE = 'principal_project_state';
const H1_ID = '9a000000-0000-4000-8000-9a0000000001';
const PNAME = ['pps-itest-p1', 'pps-itest-p2', 'pps-itest-p3'];

let pool: Pool;
let projectIds: string[] = [];
let handler: typeof import('../handlers/project.js').projectHandler;
let scope: typeof import('../services/effectiveProjectScope.js');
let svc: typeof import('../services/principalProjectState.js');
let appDb: { query: (...a: unknown[]) => Promise<unknown>; end: () => Promise<void> };
let instanceId = '';

const h1: Principal = { status: 'resolved', id: H1_ID, kind: 'human', handle: 'h1', role: 'admin' };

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
  await pool.query('DELETE FROM principals WHERE id = $1', [H1_ID]);
  await pool.query(
    `INSERT INTO principals (id, username, email, password_hash, role, is_active)
     VALUES ($1,'h1','h1-pps@x.test','$2b$04$notarealhashnotarealhashno','admin',true)`,
    [H1_ID]
  );
  await pool.query('DELETE FROM projects WHERE name = ANY($1)', [PNAME]);
  for (const n of PNAME) await pool.query('INSERT INTO projects (name) VALUES ($1)', [n]);
  projectIds = (await pool.query('SELECT id FROM projects WHERE name = ANY($1) ORDER BY name', [PNAME])).rows.map((r) => r.id);
  instanceId = (await pool.query(`SELECT id FROM principals WHERE kind = 'service' AND is_active = true`)).rows[0].id;

  handler = (await import('../handlers/project.js')).projectHandler;
  scope = await import('../services/effectiveProjectScope.js');
  svc = await import('../services/principalProjectState.js');
  appDb = (await import('../config/database.js')).db as never;
}, 120000);

afterAll(async () => {
  try {
    if (pool) {
      await pool.query('DELETE FROM principals WHERE id = $1', [H1_ID]);
      await pool.query('DELETE FROM projects WHERE name = ANY($1)', [PNAME]);
      await pool.end();
    }
    if (appDb) await appDb.end().catch(() => {});
  } finally {
    vi.unstubAllEnvs();
  }
});

beforeEach(async () => {
  vi.restoreAllMocks();
  await pool.query('DELETE FROM principal_project_state WHERE principal_id = $1', [H1_ID]);
});

const rowsOf = async (principalId = H1_ID) =>
  (await pool.query(
    `SELECT scope_key, key_kind, project_id, updated_at FROM ${TABLE} WHERE principal_id = $1 ORDER BY scope_key`,
    [principalId]
  )).rows;

type CallArgs = Parameters<typeof testCallContext>;

/**
 * Switch to project index `i` in one call, then return the id getCurrentProjectId reports in the
 * NEXT call (a fresh CallContext of the same shape: a call's ladder answer is write-once).
 */
async function switchAs(i: number, ...args: CallArgs): Promise<string | null> {
  const conn = 'pps-conn';
  const first = testCallContext(...args);
  await scope.runWithProjectScope({ connectionId: conn, actor: first.actor, call: first }, () => handler.switchProject(PNAME[i], conn));
  const next = testCallContext(...args);
  return scope.runWithProjectScope({ connectionId: conn, actor: next.actor, call: next }, () => handler.getCurrentProjectId());
}

function recordStatements(): string[] {
  const seen: string[] = [];
  const real = appDb.query.bind(appDb);
  vi.spyOn(appDb as never, 'query' as never).mockImplementation(((...a: unknown[]) => {
    const t = a[0];
    seen.push(typeof t === 'string' ? t : String((t as { text?: string })?.text ?? ''));
    return real(...a);
  }) as never);
  return seen;
}

describe('project_switch writes principal_project_state', () => {
  it('declared connection: exactly the connection row and the handle row', async () => {
    const call: CallArgs = [{ actor: 'h1', declared: { connectionId: 'c1' } }, h1];
    expect(await switchAs(0, ...call)).toBe(projectIds[0]);
    const rows = await rowsOf();
    expect(rows.map((r) => [r.scope_key, r.key_kind, r.project_id])).toEqual([
      ['h1', 'handle', projectIds[0]],
      ['h1|c1', 'declared', projectIds[0]],
    ]);
  });

  it('transport-minted connection: the connection row key_kind is transport', async () => {
    const call: CallArgs = [{ actor: 'h1', transportConnectionId: 'tc1' }, h1];
    await switchAs(0, ...call);
    expect((await rowsOf()).map((r) => [r.scope_key, r.key_kind])).toEqual([['h1', 'handle'], ['h1|tc1', 'transport']]);
  });

  it('a second switch to another project updates both rows (project_id and updated_at)', async () => {
    const call: CallArgs = [{ actor: 'h1', declared: { connectionId: 'c1' } }, h1];
    await switchAs(0, ...call);
    const before = await rowsOf();
    expect(await switchAs(1, ...call)).toBe(projectIds[1]);
    const after = await rowsOf();
    expect(after).toHaveLength(2);
    for (let i = 0; i < 2; i++) {
      expect(after[i].project_id).toBe(projectIds[1]);
      expect(after[i].updated_at.getTime()).toBeGreaterThan(before[i].updated_at.getTime());
    }
  });

  it('an anonymous actor writes only the connection row', async () => {
    const call: CallArgs = [{ actor: 'anonymous', declared: { connectionId: 'c1' } }, h1];
    expect(await switchAs(2, ...call)).toBe(projectIds[2]);
    expect((await rowsOf()).map((r) => [r.scope_key, r.key_kind])).toEqual([['h1|c1', 'declared']]);
  });

  it('an unknown principal is refused with [PROJECT_SCOPE_UNRESOLVED] and writes nothing', async () => {
    const seen = recordStatements();
    const call: CallArgs = [{ actor: 'h1', declared: { connectionId: 'c1' } },
      { status: 'unknown', reason: 'lookup-failed' }];
    await expect(switchAs(0, ...call)).rejects.toThrow('[PROJECT_SCOPE_UNRESOLVED]');
    expect(seen.filter((s) => s.includes(TABLE))).toEqual([]);
    expect(await rowsOf()).toEqual([]);
  });
});

/** Run `fn` in a transaction that always rolls back, with the projects table emptied first. */
async function inRolledBackTxn(fn: (c: PoolClient) => Promise<void>): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('UPDATE principals SET default_project_id = NULL');
    await c.query('DELETE FROM projects');
    await fn(c);
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

async function addProject(c: Queryable, name: string, updatedAt: string, primary = false): Promise<string> {
  const r = await c.query(
    `INSERT INTO projects (name, updated_at, metadata) VALUES ($1, $2, $3::jsonb) RETURNING id`,
    [name, updatedAt, JSON.stringify(primary ? { is_primary: true } : {})]
  );
  return r.rows[0].id;
}

const instanceDefault = async (c: Queryable): Promise<string | null> =>
  (await c.query('SELECT default_project_id FROM principals WHERE id = $1', [instanceId])).rows[0].default_project_id;

describe('ensureInstanceDefault (boot seed)', () => {
  it('an older flagged project and a newer unflagged one: the newer is the instance default', () =>
    inRolledBackTxn(async (c) => {
      await addProject(c, 'old-flagged', '2026-01-01', true);
      const newer = await addProject(c, 'newer', '2026-03-01');
      expect(await svc.ensureInstanceDefault(c)).toBe(newer);
      expect(await instanceDefault(c)).toBe(newer);
    }));

  it("a newer flagged project and an older 'aidis-bootstrap': aidis-bootstrap wins", () =>
    inRolledBackTxn(async (c) => {
      await addProject(c, 'new-flagged', '2026-03-01', true);
      const boot = await addProject(c, 'aidis-bootstrap', '2026-01-01');
      expect(await svc.ensureInstanceDefault(c)).toBe(boot);
      expect(await instanceDefault(c)).toBe(boot);
    }));

  it("no flag and an 'aidis-bootstrap' project: picks it though another was updated more recently", () =>
    inRolledBackTxn(async (c) => {
      await addProject(c, 'newest', '2026-03-01');
      const boot = await addProject(c, 'aidis-bootstrap', '2026-01-01');
      await svc.ensureInstanceDefault(c);
      expect(await instanceDefault(c)).toBe(boot);
    }));

  it('neither: picks the most recently updated', () =>
    inRolledBackTxn(async (c) => {
      await addProject(c, 'older', '2026-01-01');
      const newest = await addProject(c, 'newest', '2026-03-01');
      await svc.ensureInstanceDefault(c);
      expect(await instanceDefault(c)).toBe(newest);
    }));

  it('already set: changes nothing', () =>
    inRolledBackTxn(async (c) => {
      const kept = await addProject(c, 'kept', '2026-01-01');
      await addProject(c, 'primary', '2026-02-01', true);
      await c.query('UPDATE principals SET default_project_id = $1 WHERE id = $2', [kept, instanceId]);
      expect(await svc.ensureInstanceDefault(c)).toBeNull();
      expect(await instanceDefault(c)).toBe(kept);
    }));

  it('zero projects: leaves NULL', () =>
    inRolledBackTxn(async (c) => {
      expect(await svc.ensureInstanceDefault(c)).toBeNull();
      expect(await instanceDefault(c)).toBeNull();
    }));

});
