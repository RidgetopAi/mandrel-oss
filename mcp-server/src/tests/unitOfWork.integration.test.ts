/**
 * behavioural proof of infra/db/unitOfWork.ts and the
 * pool-inside-unit-of-work detector (infra/db/poolScopeGuard.ts) against a REAL scratch
 * Postgres. The table is created by this test and dropped after it.
 *
 * Needs DATABASE_NAME/USER/PASSWORD (+HOST/PORT) or UOW_DB_*; no default (helpers/scratchTestDb.ts).
 */
import { describe, test, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { Pool } from 'pg';
import { requireScratchDb } from './helpers/scratchTestDb.js';

const SCRATCH = requireScratchDb('UOW');
vi.stubEnv('DATABASE_NAME', SCRATCH.name);
vi.stubEnv('DATABASE_USER', SCRATCH.user);
vi.stubEnv('DATABASE_PASSWORD', SCRATCH.password);
vi.stubEnv('DATABASE_HOST', SCRATCH.host);
vi.stubEnv('DATABASE_PORT', SCRATCH.port);

const TABLE = `uow_scratch_${process.pid}`;
const poolConfig = () => ({
  host: SCRATCH.host,
  port: Number(SCRATCH.port),
  database: SCRATCH.name,
  user: SCRATCH.user,
  password: SCRATCH.password,
});

let rawUow: typeof import('../infra/db/unitOfWork.js');
// W3.2-6: run now takes the op spec and its callback returns { result, event }. These tests are about the
// transaction and savepoint mechanics, so they go through this adapter, which supplies a strict spec and an
// empty event and leaves every call (and every assertion) below as it was.
const SPEC = {
  opId: 'context_store', effect: 'write', mode: 'strict',
  who: { principalId: null, delegatedBy: null, credentialKind: null, credentialId: null, actor: null, connectionKey: null, sessionId: null, requestId: null, entry: null },
} as const;
const EVENT = { targetType: null, targetId: null, projectId: null, data: {} } as const;
const uow = {
  run: <T,>(fn: (h: import('../infra/db/unitOfWork.js').UnitOfWorkHandle) => Promise<T>, options?: import('../infra/db/unitOfWork.js').UnitOfWorkOptions): Promise<T> =>
    rawUow.run(SPEC, async (h) => ({ result: await fn(h), event: EVENT }), options),
};
let guard: typeof import('../infra/db/poolScopeGuard.js');
let appDb: typeof import('../config/database.js');
const pools: Pool[] = [];
const newPool = (max = 1): Pool => {
  const p = new Pool({ ...poolConfig(), max });
  pools.push(p);
  return p;
};
const count = async (p: Pick<Pool, 'query'>, id: number): Promise<number> =>
  (await p.query(`SELECT count(*)::int AS n FROM ${TABLE} WHERE id = $1`, [id])).rows[0].n;
const timeout = (ms: number) => new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), ms));

beforeAll(async () => {
  rawUow = await import('../infra/db/unitOfWork.js');
  guard = await import('../infra/db/poolScopeGuard.js');
  appDb = await import('../config/database.js');
  await newPool().query(`CREATE TABLE ${TABLE} (id int PRIMARY KEY)`);
});
afterEach(() => vi.unstubAllEnvs() && vi.stubEnv('DATABASE_NAME', SCRATCH.name));
afterAll(async () => {
  await newPool().query(`DROP TABLE IF EXISTS ${TABLE}`);
  await Promise.all(pools.map((p) => p.end()));
  await appDb.db.end();
});

describe('unitOfWork.run on a pool of max 1', () => {
  test('a callback that inserts then throws: rejects with that same error, row absent, client released, pool usable', async () => {
    const pool = newPool(1);
    const boom = new Error('boom');
    await expect(
      uow.run(async (h) => {
        await h.query(`INSERT INTO ${TABLE} VALUES (1)`);
        throw boom;
      }, { pool })
    ).rejects.toBe(boom);
    expect(await count(pool, 1)).toBe(0);
    expect(pool.idleCount).toBe(1);
    expect(await Promise.race([pool.query('SELECT 1'), timeout(2000)])).not.toBe('timeout');
  });

  test('a callback that inserts and returns: run resolves with its value, row present', async () => {
    const pool = newPool(1);
    const v = await uow.run(async (h) => {
      await h.query(`INSERT INTO ${TABLE} VALUES (2)`);
      return 'value-2';
    }, { pool });
    expect(v).toBe('value-2');
    expect(await count(pool, 2)).toBe(1);
    expect(pool.idleCount).toBe(1);
  });

  test('attempt: a failing statement returns ok false; a later insert in the same run commits', async () => {
    const pool = newPool(1);
    const res = await uow.run(async (h) => {
      const a = await h.attempt('sp_fail', async (x) => {
        await x.query(`INSERT INTO ${TABLE} VALUES (3)`);
        await x.query(`INSERT INTO ${TABLE} VALUES (3)`); // duplicate key
      });
      await h.query(`INSERT INTO ${TABLE} VALUES (4)`);
      const b = await h.attempt('sp_ok', async (x) => (await x.query('SELECT 7 AS n')).rows[0].n);
      return { a, b };
    }, { pool });
    expect(res.a.ok).toBe(false);
    if (!res.a.ok) expect((res.a.error as { code?: string }).code).toBe('23505');
    expect(res.b).toEqual({ ok: true, value: 7 });
    expect(await count(pool, 3)).toBe(0); // rolled back to the savepoint
    expect(await count(pool, 4)).toBe(1);
  });

  test('attempt with a non-identifier name throws and no SAVEPOINT is sent', async () => {
    const pool = newPool(1);
    const sent: string[] = [];
    const recording = {
      connect: async () => {
        const c = await pool.connect();
        const orig = c.query.bind(c) as (...a: unknown[]) => unknown;
        (c as unknown as { query: unknown }).query = (...a: unknown[]) => {
          sent.push(String(typeof a[0] === 'string' ? a[0] : (a[0] as { text: string }).text));
          return orig(...a);
        };
        return c;
      },
    };
    for (const bad of ['a; DROP TABLE x', '1abc', '', 'has space', 'x'.repeat(64)]) {
      await expect(uow.run(async (h) => h.attempt(bad, async () => 1), { pool: recording })).rejects.toThrow(/savepoint name/);
    }
    expect(sent.some((q) => /SAVEPOINT/i.test(q))).toBe(false);
    expect(sent).toContain('BEGIN');
    expect(sent).toContain('ROLLBACK');
    expect(pool.idleCount).toBe(1);
  });

  test('a COMMIT that fails releases the client WITH the error (pg destroys it)', async () => {
    const pool = newPool(1);
    const released: unknown[] = [];
    const fake = {
      connect: async () => {
        const c = await pool.connect();
        const origQuery = c.query.bind(c) as (...a: unknown[]) => unknown;
        const origRelease = c.release.bind(c);
        (c as unknown as { query: unknown }).query = (q: unknown, ...r: unknown[]) =>
          q === 'COMMIT' ? Promise.reject(new Error('commit failed')) : origQuery(q, ...r);
        (c as unknown as { release: unknown }).release = (e?: Error | boolean) => {
          released.push(e);
          return origRelease(e);
        };
        return c;
      },
    };
    await expect(uow.run(async (h) => h.query('SELECT 1'), { pool: fake })).rejects.toThrow('commit failed');
    expect(released).toHaveLength(1);
    expect(released[0]).toBeInstanceOf(Error);
    expect(await Promise.race([pool.query('SELECT 1'), timeout(2000)])).not.toBe('timeout');
  });

  test('the handle refuses queries after the unit of work finished', async () => {
    const pool = newPool(1);
    let leaked: import('../infra/db/unitOfWork.js').UnitOfWorkHandle | undefined;
    await uow.run(async (h) => { leaked = h; }, { pool });
    await expect(leaked!.query('SELECT 1')).rejects.toThrow(/after the unit of work finished/);
  });
});

describe('pool-inside-unit-of-work detector (process pool db)', () => {
  const db = () => appDb.db;

  test('MANDREL_UOW_POOL_GUARD=throw: a db.query inside run rejects and writes nothing', async () => {
    vi.stubEnv('MANDREL_UOW_POOL_GUARD', 'throw');
    const before = guard.poolInsideUnitOfWorkCount();
    let seen: unknown;
    await uow.run(async () => {
      seen = await db().query(`INSERT INTO ${TABLE} VALUES (10)`).catch((e: unknown) => e);
    });
    expect(seen).toBeInstanceOf(guard.PoolInsideUnitOfWorkError);
    expect(await count(db(), 10)).toBe(0);
    expect(guard.poolInsideUnitOfWorkCount()).toBe(before);
  });

  test('throw mode also refuses db.connect() inside run', async () => {
    vi.stubEnv('MANDREL_UOW_POOL_GUARD', 'throw');
    let seen: unknown;
    await uow.run(async () => { seen = await db().connect().catch((e: unknown) => e); });
    expect(seen).toBeInstanceOf(guard.PoolInsideUnitOfWorkError);
  });

  test('default (unset): the query runs and the counter rises by exactly 1; db.connect() also by 1', async () => {
    vi.stubEnv('MANDREL_UOW_POOL_GUARD', '');
    const c0 = guard.poolInsideUnitOfWorkCount();
    await uow.run(async () => { await db().query(`INSERT INTO ${TABLE} VALUES (11)`); });
    expect(guard.poolInsideUnitOfWorkCount()).toBe(c0 + 1);
    expect(await count(db(), 11)).toBe(1);
    const c1 = guard.poolInsideUnitOfWorkCount();
    await uow.run(async () => { (await db().connect()).release(); });
    expect(guard.poolInsideUnitOfWorkCount()).toBe(c1 + 1);
  });

  test('a db.query from a chain started before run, awaited while run is open, is not counted', async () => {
    const c0 = guard.poolInsideUnitOfWorkCount();
    const early = (async () => { await new Promise((r) => setTimeout(r, 0)); return db().query('SELECT 1'); })();
    const earlyDirect = db().query('SELECT 2');
    await uow.run(async () => { await early; await earlyDirect; });
    expect(guard.poolInsideUnitOfWorkCount()).toBe(c0);
  });

  test("queries through the run's own handle never change the counter", async () => {
    const c0 = guard.poolInsideUnitOfWorkCount();
    await uow.run(async (h) => {
      await h.query(`INSERT INTO ${TABLE} VALUES (12)`);
      await h.attempt('sp_h', async (x) => x.query('SELECT 1'));
    });
    expect(guard.poolInsideUnitOfWorkCount()).toBe(c0);
    expect(await count(db(), 12)).toBe(1);
  });
});
