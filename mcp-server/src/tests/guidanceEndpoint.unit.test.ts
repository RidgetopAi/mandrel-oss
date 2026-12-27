/**
 * GET GUIDANCE_PATH over a real HealthServer, no database, no Authorization header
 *. Mirrors bridgeAuth.test.ts' DB-free harness.
 */
import * as http from 'node:http';

// vitest.setup mocks crypto with ONLY randomUUID; the version hash needs the real createHash.
vi.unmock('crypto');
vi.unmock('node:crypto');

const TEST_ENV: Record<string, string> = {
  DATABASE_NAME: process.env.DATABASE_NAME || 'aidis_guidance_test',
  DATABASE_USER: process.env.DATABASE_USER || 'test_user',
  DATABASE_PASSWORD: process.env.DATABASE_PASSWORD || 'test_pass',
  DATABASE_HOST: process.env.DATABASE_HOST || 'localhost',
  AIDIS_SKIP_DATABASE: 'true',
  AIDIS_SKIP_BACKGROUND: process.env.AIDIS_SKIP_BACKGROUND || 'true',
  AIDIS_SKIP_STDIO: process.env.AIDIS_SKIP_STDIO || 'true',
};

describe('GET guidance endpoint (unauthenticated, DB-free)', () => {
  let server: http.Server;
  let baseUrl: string;
  let guidance: typeof import('@/services/guidanceBlock');

  beforeAll(async () => {
    for (const [k, v] of Object.entries(TEST_ENV)) vi.stubEnv(k, v);
    guidance = await import('@/services/guidanceBlock');
    const { HealthServer } = await import('@/server/healthServer');
    const health = new HealthServer(async () => ({ content: [{ type: 'text', text: 'ok' }] }));
    server = http.createServer((health as any).app);
    await new Promise<void>((r) => server.listen(0, r));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  });

  afterAll(async () => {
    try {
      await new Promise<void>((r) => server.close(() => r()));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('JSON by default: 200, deep-equals buildGuidanceBlock(), ETag === version', async () => {
    const res = await fetch(`${baseUrl}${guidance.GUIDANCE_PATH}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
    const body = await res.json();
    const expected = guidance.buildGuidanceBlock();
    expect(body).toEqual(expected);
    expect(res.headers.get('etag')).toBe(expected.version);
  });

  it('?format=text: text/markdown, body === renderGuidanceText(block), ETag === version', async () => {
    const res = await fetch(`${baseUrl}${guidance.GUIDANCE_PATH}?format=text`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/markdown/);
    const block = guidance.buildGuidanceBlock();
    expect(await res.text()).toBe(guidance.renderGuidanceText(block));
    expect(res.headers.get('etag')).toBe(block.version);
  });

  it('If-None-Match with the current version → 304', async () => {
    const v = guidance.buildGuidanceBlock().version;
    const res = await fetch(`${baseUrl}${guidance.GUIDANCE_PATH}`, { headers: { 'If-None-Match': v } });
    expect(res.status).toBe(304);
  });
});
