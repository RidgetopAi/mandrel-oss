/**
 * W1.7b — behavioural proof of `withAnnSearchTransaction`
 * (infra/db/annSearch.ts) against a REAL scratch Postgres with pgvector.
 *
 *  (1) inside the helper `SHOW ivfflat.probes` is the configured value; after it returns,
 *      the SAME physical connection (a pool of max 1) shows the server default; when the
 *      caller's function throws, the transaction is rolled back, the client is released and
 *      the setting has not leaked onto the connection.
 *  (2) database.ts no longer sets ivfflat.probes on connect: a fresh pooled connection that
 *      never entered the helper shows the server default.
 *
 * Needs a scratch DB with the `vector` extension: DATABASE_NAME/USER/PASSWORD (+HOST/PORT)
 * or ANN_DB_* — there is deliberately no default (helpers/scratchTestDb.ts).
 */
import { describe, test, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { Pool } from 'pg';
import { requireScratchDb } from './helpers/scratchTestDb.js';

const SCRATCH = requireScratchDb('ANN');
vi.stubEnv('DATABASE_NAME', SCRATCH.name);
vi.stubEnv('DATABASE_USER', SCRATCH.user);
vi.stubEnv('DATABASE_PASSWORD', SCRATCH.password);
vi.stubEnv('DATABASE_HOST', SCRATCH.host);
vi.stubEnv('DATABASE_PORT', SCRATCH.port);

const PROBES = 37; // deliberately not any embedder default (10/20) nor the server default (1)

const poolConfig = () => ({
  host: SCRATCH.host,
  port: Number(SCRATCH.port),
  database: SCRATCH.name,
  user: SCRATCH.user,
  password: SCRATCH.password,
});

let helper: typeof import('../infra/db/annSearch.js');
let appDb: typeof import('../config/database.js');
let serverDefault: string;
const pools: Pool[] = [];
const newPool = (max = 1): Pool => {
  const p = new Pool({ ...poolConfig(), max });
  pools.push(p);
  return p;
};

// `ivfflat.probes` is defined by the vector library, which a backend loads on first use of
// the vector type (as the first ANN query does in production). Prime that load before SHOW so
// the read is the GUC's real value, not an unknown-parameter error / empty placeholder.
const show = async (q: { query: Pool['query'] }): Promise<string> => {
  await q.query("SELECT '[1]'::vector");
  return (await q.query('SHOW ivfflat.probes')).rows[0]['ivfflat.probes'];
};

beforeAll(async () => {
  helper = await import('../infra/db/annSearch.js');
  appDb = await import('../config/database.js');
  const p = newPool();
  await p.query('CREATE EXTENSION IF NOT EXISTS vector');
  serverDefault = await show(p);
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()));
  vi.unstubAllEnvs();
});

describe('withAnnSearchTransaction — SET LOCAL scope', () => {
  test('control: the probe value under test differs from the server default', () => {
    expect(String(PROBES)).not.toBe(serverDefault);
  });

  test('inside the helper SHOW is the configured value; after it returns the SAME connection shows the server default', async () => {
    const pool = newPool(1);
    let pidInside = 0;
    const seen = await helper.withAnnSearchTransaction(
      async (client) => {
        pidInside = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        return show(client);
      },
      { pool, probes: PROBES }
    );
    expect(seen).toBe(String(PROBES));

    // pool max=1 => the next checkout is the same physical backend.
    await pool.query("SELECT '[1]'::vector"); // load the GUC's library (see show())
    const after = await pool.query("SELECT pg_backend_pid() AS pid, current_setting('ivfflat.probes') AS probes");
    expect(after.rows[0].pid).toBe(pidInside);
    expect(after.rows[0].probes).toBe(serverDefault);
    expect(pool.totalCount).toBe(1);
  });

  test('the default probe count is the active embedder\'s indexProbes (no new setting)', async () => {
    const { activeEmbedder } = await import('../config/embeddingConfig.js');
    const pool = newPool(1);
    const seen = await helper.withAnnSearchTransaction((c) => show(c), { pool });
    expect(seen).toBe(String(activeEmbedder().indexProbes));
  });

  test('a throwing caller: ROLLBACK, client released, error re-thrown unchanged, nothing leaked', async () => {
    const pool = newPool(1);
    const boom = new Error('caller failed');
    let pidInside = 0;
    await expect(
      helper.withAnnSearchTransaction(
        async (client) => {
          pidInside = (await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
          await client.query('CREATE TEMP TABLE ann_rollback_probe (x int)');
          await client.query('INSERT INTO ann_rollback_probe VALUES (1)');
          throw boom;
        },
        { pool, probes: PROBES }
      )
    ).rejects.toBe(boom);

    // client released: with max=1 a hung checkout would time out here.
    expect(pool.idleCount).toBe(1);
    expect(pool.waitingCount).toBe(0);
    await pool.query("SELECT '[1]'::vector"); // load the GUC's library (see show())
    const after = await pool.query(
      "SELECT pg_backend_pid() AS pid, current_setting('ivfflat.probes') AS probes, " +
        "to_regclass('pg_temp.ann_rollback_probe') AS tmp"
    );
    expect(after.rows[0].pid).toBe(pidInside); // same connection, reused — not destroyed
    expect(after.rows[0].probes).toBe(serverDefault); // setting did not leak
    expect(after.rows[0].tmp).toBeNull(); // the transaction's DDL was rolled back
  });

  test('a SQL error inside the caller (aborted transaction) still rolls back and releases', async () => {
    const pool = newPool(1);
    await expect(
      helper.withAnnSearchTransaction(
        async (client) => {
          await client.query('SELECT 1 FROM no_such_table_ann');
        },
        { pool, probes: PROBES }
      )
    ).rejects.toBeDefined();
    expect(pool.idleCount).toBe(1);
    expect(await show(pool)).toBe(serverDefault);
  });

  test('a failed ROLLBACK destroys the connection instead of re-pooling it', async () => {
    const pool = newPool(1);
    await expect(
      helper.withAnnSearchTransaction(
        async (client) => {
          const real = client.query.bind(client) as (...a: unknown[]) => unknown;
          (client as unknown as { query: unknown }).query = (...a: unknown[]) =>
            typeof a[0] === 'string' && a[0] === 'ROLLBACK' ? Promise.reject(new Error('rollback boom')) : real(...a);
          throw new Error('caller failed');
        },
        { pool, probes: PROBES }
      )
    ).rejects.toThrow('caller failed');
    expect(pool.totalCount).toBe(0); // destroyed, not returned to the pool
  });

  test.each([0, -1, 1.5, NaN, 32769, Number.POSITIVE_INFINITY])('rejects invalid probes %s before touching the pool', async (bad) => {
    const pool = newPool(1);
    await expect(helper.withAnnSearchTransaction(async () => 1, { pool, probes: bad })).rejects.toThrow(/ivfflat\.probes must be an integer/);
    expect(pool.totalCount).toBe(0);
  });

  test('the connect hook is gone: the application pool hands out a connection showing the server default', async () => {
    // The shared pool (config/database.ts) opens a brand-new connection here; before this
    // change its 'connect' listener ran `SET ivfflat.probes = <embedder value>` on it.
    const client = await appDb.db.connect();
    try {
      expect(await show(client)).toBe(serverDefault);
    } finally {
      client.release();
    }
  });
});

describe('source guard', () => {
  test('database.ts sets no ivfflat.probes (no SET at all outside comments)', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../config/database.ts', import.meta.url), 'utf8')
      .split('\n')
      .filter((l) => !l.trim().startsWith('//'))
      .join('\n');
    expect(src).not.toMatch(/ivfflat/);
  });
});
