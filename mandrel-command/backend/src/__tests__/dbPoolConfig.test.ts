/**
 * dbPoolConfig.test.ts — the two product pools take their size from
 * DATABASE_POOL_MAX / DATABASE_POOL_IDLE_TIMEOUT_MS (config/dbPool.ts), and the old
 * literals are the defaults. Asserts the options of the pg Pool each module ACTUALLY
 * constructs: connection.ts's exported `db`, and what poolManager's initialize() passes
 * to `new Pool`. Opens no connection (pg is replaced by a recording Pool).
 */
const POOL_MAX = 'DATABASE_POOL_MAX';
const POOL_IDLE = 'DATABASE_POOL_IDLE_TIMEOUT_MS';

interface Opts { max?: number; min?: number; idleTimeoutMillis?: number }

// Recording Pool: captures constructor options, never connects.
function fakePg(recorded: Opts[]) {
  class Pool {
    options: Opts;
    constructor(o: Opts) { this.options = o; recorded.push(o); }
    on() { return this; }
    async end() { /* nothing to close */ }
    async query() { return { rows: [], rowCount: 0 }; }
    async connect() { return { query: async () => ({ rows: [{ current_time: new Date() }] }), release() { /* no-op */ } }; }
  }
  return { Pool };
}

function withEnv(env: Record<string, string | undefined>, fn: () => void): void {
  const saved = { [POOL_MAX]: process.env[POOL_MAX], [POOL_IDLE]: process.env[POOL_IDLE] };
  try {
    for (const k of [POOL_MAX, POOL_IDLE]) {
      if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k];
    }
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

/** Options of the pool connection.ts constructs, under the given env. */
function adminOptions(env: Record<string, string | undefined>): Opts {
  const recorded: Opts[] = [];
  withEnv(env, () => {
    jest.isolateModules(() => {
      jest.doMock('pg', () => fakePg(recorded));
      require('../database/connection');
    });
  });
  jest.dontMock('pg');
  return recorded[0];
}

/** Options poolManager's initialize() passes to new Pool, under the given env. */
async function serviceOptions(env: Record<string, string | undefined>): Promise<Opts> {
  const recorded: Opts[] = [];
  let backendPool: { initialize(): Promise<void>; close(): Promise<void> } | undefined;
  withEnv(env, () => {
    jest.isolateModules(() => {
      jest.doMock('pg', () => fakePg(recorded));
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      backendPool = require('../database/poolManager').backendPool;
    });
  });
  jest.dontMock('pg');
  // initialize() reads the env at call time, so keep the env set across it.
  const saved = { [POOL_MAX]: process.env[POOL_MAX], [POOL_IDLE]: process.env[POOL_IDLE] };
  try {
    for (const k of [POOL_MAX, POOL_IDLE]) {
      if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k];
    }
    await backendPool?.initialize();
  } finally {
    await backendPool?.close();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
  return recorded[0];
}

describe('Command backend pool sizing (DATABASE_POOL_MAX / DATABASE_POOL_IDLE_TIMEOUT_MS)', () => { // db-gate-exempt: pg is replaced by a recording Pool; no connection is opened
  it('neither variable set: the old values', async () => {
    const env = {};
    const admin = adminOptions(env);
    expect(admin.max).toBe(10);
    expect(admin.idleTimeoutMillis).toBe(30000);
    const svc = await serviceOptions(env);
    expect(svc.max).toBe(15);
    expect(svc.min).toBe(3);
    expect(svc.idleTimeoutMillis).toBe(30000);
  });

  it("DATABASE_POOL_MAX '7' and DATABASE_POOL_IDLE_TIMEOUT_MS '1234': both pools follow", async () => {
    const env = { [POOL_MAX]: '7', [POOL_IDLE]: '1234' };
    const admin = adminOptions(env);
    expect(admin.max).toBe(7);
    expect(admin.idleTimeoutMillis).toBe(1234);
    const svc = await serviceOptions(env);
    expect(svc.max).toBe(7);
    expect(svc.idleTimeoutMillis).toBe(1234);
    expect(svc.min).toBe(3);
  });

  it("DATABASE_POOL_MAX '2': the service pool's min is capped at its max", async () => {
    const env = { [POOL_MAX]: '2' };
    expect((await serviceOptions(env)).min).toBe(2);
    expect((await serviceOptions(env)).max).toBe(2);
    expect(adminOptions(env).max).toBe(2);
  });

  it.each(['', 'abc', '0', '-3', '2.5'])('non-positive-integer %j falls back to the defaults', async (bad) => {
    const env = { [POOL_MAX]: bad, [POOL_IDLE]: bad };
    const admin = adminOptions(env);
    expect(admin.max).toBe(10);
    expect(admin.idleTimeoutMillis).toBe(30000);
    const svc = await serviceOptions(env);
    expect(svc.max).toBe(15);
    expect(svc.min).toBe(3);
    expect(svc.idleTimeoutMillis).toBe(30000);
  });
});
