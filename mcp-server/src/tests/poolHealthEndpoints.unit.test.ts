/**
 * /readyz and /health/database REPORT THE POOL EVERY TOOL USES.
 *
 * The health routes read their counts, and run their readiness `SELECT 1`, through
 * `infra/db/poolHealth.ts`, which defaults to `db` from config/database.ts. This file serves
 * a real HealthServer over HTTP with that `db` replaced by a fake pool whose counters and
 * `query` the test controls, so each assertion is about what the routes publish for a known
 * pool — not about a live database.
 *
 * DB-free: `config/database` is mocked, so no connection is ever opened.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as http from 'node:http';
import { logger } from '@/utils/logger';

interface FakePool {
  totalCount: number;
  idleCount: number;
  waitingCount: number;
  options: { max: number };
  query: ReturnType<typeof vi.fn>;
}

const fake = vi.hoisted(() => ({
  pool: undefined as unknown as FakePool,
}));

vi.mock('@/config/database', () => {
  fake.pool = {
    totalCount: 6,
    idleCount: 2,
    waitingCount: 0,
    options: { max: 20 },
    query: vi.fn(),
  };
  return {
    db: fake.pool,
    initializeDatabase: vi.fn(),
    closeDatabase: vi.fn(),
  };
});

const TEST_ENV: Record<string, string> = {
  DATABASE_NAME: process.env.DATABASE_NAME || 'poolhealth_test',
  DATABASE_USER: process.env.DATABASE_USER || 'test_user',
  DATABASE_PASSWORD: process.env.DATABASE_PASSWORD || 'test_pass',
  DATABASE_HOST: process.env.DATABASE_HOST || 'localhost',
  AIDIS_SKIP_DATABASE: 'true',
  AIDIS_SKIP_BACKGROUND: 'true',
  AIDIS_SKIP_STDIO: 'true',
};

function get(baseUrl: string, path: string): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    http
      .get(`${baseUrl}${path}`, (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(raw) }));
      })
      .on('error', reject);
  });
}

describe('/readyz and /health/database publish the pool every tool uses', () => {
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    for (const [k, v] of Object.entries(TEST_ENV)) vi.stubEnv(k, v);
    const { HealthServer } = await import('@/server/healthServer');
    const health = new HealthServer();
    health.setDatabaseHealth(true);
    server = http.createServer((health as any).app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    fake.pool.totalCount = 6;
    fake.pool.idleCount = 2;
    fake.pool.waitingCount = 0;
    fake.pool.options = { max: 20 };
    fake.pool.query.mockReset();
    fake.pool.query.mockResolvedValue({ rows: [{ '?column?': 1 }] });
  });

  it('/readyz reports the fake pool and ran SELECT 1 through it', async () => {
    const { status, body } = await get(baseUrl, '/readyz');
    expect(status).toBe(200);
    expect(body.status).toBe('ready');
    expect(body.pool).toEqual({
      healthy: true,
      total_connections: 6,
      active_connections: 4,
      pool_utilization: '20.0%',
      health_status: 'healthy',
    });
    expect(fake.pool.query).toHaveBeenCalledWith('SELECT 1');
  });

  it('/readyz is 503 not_ready, pool.healthy false, when the pool query is refused with 53300', async () => {
    // The health check WARNs on failure. Stub the logger so the SIMULATED exhaustion never
    // reaches the real log transport: the CI gate's DB-capacity tripwire
    // scans AIDIS_LOG_DIR for SQLSTATE 53300 and would mistake this forged signal for a real one.
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);
    try {
      fake.pool.query.mockRejectedValue(
        Object.assign(new Error('remaining connection slots are reserved'), { code: '53300' }),
      );
      const { status, body } = await get(baseUrl, '/readyz');
      expect(status).toBe(503);
      expect(body.status).toBe('not_ready');
      expect(body.pool.healthy).toBe(false);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Database pool health check FAILED'),
        expect.objectContaining({ metadata: expect.objectContaining({ code: '53300' }) }),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('utilization is checked-out over the pool max: 19 of 20 out is unhealthy', async () => {
    fake.pool.totalCount = 19;
    fake.pool.idleCount = 0;
    const { body } = await get(baseUrl, '/readyz');
    expect(body.pool.pool_utilization).toBe('95.0%');
    expect(body.pool.health_status).toBe('unhealthy');
  });

  it('15 of 20 out is degraded', async () => {
    fake.pool.totalCount = 15;
    fake.pool.idleCount = 0;
    const { body } = await get(baseUrl, '/readyz');
    expect(body.pool.pool_utilization).toBe('75.0%');
    expect(body.pool.health_status).toBe('degraded');
  });

  it('/health/database reports the same pool under its own field names', async () => {
    const { status, body } = await get(baseUrl, '/health/database');
    expect(status).toBe(200);
    expect(body.pool).toEqual({ total: 6, active: 4, idle: 2, utilization: '20.0%' });
  });
});
