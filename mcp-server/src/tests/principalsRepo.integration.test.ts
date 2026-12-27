/**
 * principalsRepo against the run database migrated to head (W3.2 punch 7).
 * Needs DATABASE_NAME/USER/PASSWORD (+HOST/PORT) or PRINCIPALS_DB_*; no default.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import {
  findInstancePrincipal,
  findPrincipalByAuthUserId,
  findPrincipalById,
} from '../repos/principalsRepo.js';

const SCRATCH = requireScratchDb('PRINCIPALS');
const ID_ACTIVE = 'b7a10000-0000-4000-8000-0000000000a1';
const ID_INACTIVE = 'b7a10000-0000-4000-8000-0000000000a2';
const AUTH_ACTIVE = 'principals-repo-auth-active';
const AUTH_INACTIVE = 'principals-repo-auth-inactive';

let pool: Pool;
let appDb: typeof import('../config/database.js');

beforeAll(async () => {
  vi.stubEnv('DATABASE_NAME', SCRATCH.name);
  vi.stubEnv('DATABASE_USER', SCRATCH.user);
  vi.stubEnv('DATABASE_PASSWORD', SCRATCH.password);
  vi.stubEnv('DATABASE_HOST', SCRATCH.host);
  vi.stubEnv('DATABASE_PORT', SCRATCH.port);
  appDb = await import('../config/database.js');
  pool = new Pool({ host: SCRATCH.host, port: Number(SCRATCH.port), database: SCRATCH.name, user: SCRATCH.user, password: SCRATCH.password, max: 2 });
  for (const a of [AUTH_ACTIVE, AUTH_INACTIVE]) {
    await pool.query(
      `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, $1, $2, true, now(), now()) ON CONFLICT (id) DO NOTHING`,
      [a, `${a}@test.invalid`]
    );
  }
  await pool.query(
    `INSERT INTO principals (id, username, email, role, is_active, kind, auth_user_id, password_hash) VALUES
       ($1, 'prepo-active', 'prepo-active@test.invalid', 'admin', true, 'human', $3, 'x'),
       ($2, 'prepo-inactive', 'prepo-inactive@test.invalid', 'admin', false, 'human', $4, 'x')
     ON CONFLICT (id) DO NOTHING`,
    [ID_ACTIVE, ID_INACTIVE, AUTH_ACTIVE, AUTH_INACTIVE]
  );
});

afterAll(async () => {
  try {
    await pool?.query('DELETE FROM principals WHERE id = ANY($1)', [[ID_ACTIVE, ID_INACTIVE]]);
    await pool?.query('DELETE FROM "user" WHERE id = ANY($1)', [[AUTH_ACTIVE, AUTH_INACTIVE]]);
    await pool?.end();
    await appDb?.closeDatabase().catch(() => undefined);
  } finally {
    vi.unstubAllEnvs();
  }
});

describe('principalsRepo', () => {
  it('the instance lookup returns the seeded service row', async () => {
    const row = await findInstancePrincipal(pool);
    expect(row).toMatchObject({ kind: 'service', username: 'instance', is_active: true });
    expect(Object.keys(row!).sort()).toEqual(['id', 'is_active', 'kind', 'role', 'username']);
  });

  it('finds a row by id and by auth_user_id', async () => {
    expect(await findPrincipalById(pool, ID_ACTIVE)).toMatchObject({ id: ID_ACTIVE, username: 'prepo-active', kind: 'human', role: 'admin' });
    expect(await findPrincipalByAuthUserId(pool, AUTH_ACTIVE)).toMatchObject({ id: ID_ACTIVE });
  });

  it('an inactive row is not returned', async () => {
    expect(await findPrincipalById(pool, ID_INACTIVE)).toBeNull();
    expect(await findPrincipalByAuthUserId(pool, AUTH_INACTIVE)).toBeNull();
  });

  it('an unknown id / sub returns null', async () => {
    expect(await findPrincipalById(pool, 'b7a10000-0000-4000-8000-0000000000ff')).toBeNull();
    expect(await findPrincipalByAuthUserId(pool, 'nobody')).toBeNull();
  });

  it('every function sends its SQL on the Queryable it was given, not the process pool', async () => {
    const seen: string[] = [];
    const recording = {
      query: (text: any, values?: any[]) => { seen.push(typeof text === 'string' ? text : text.text); return pool.query(text, values); },
    };
    const poolSpy = vi.spyOn(appDb.db, 'query');
    await findInstancePrincipal(recording as any);
    await findPrincipalById(recording as any, ID_ACTIVE);
    await findPrincipalByAuthUserId(recording as any, AUTH_ACTIVE);
    expect(seen).toHaveLength(3);
    expect(seen.every((s) => /FROM principals/.test(s))).toBe(true);
    expect(poolSpy).not.toHaveBeenCalled();
    poolSpy.mockRestore();
  });
});
