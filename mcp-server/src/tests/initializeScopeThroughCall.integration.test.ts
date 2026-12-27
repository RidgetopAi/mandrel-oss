/**
 * The streamable /mcp `initialize` resolves its project through the handshake's CallContext
 * (W3.2 punch 18b), driven through the real transport against the run database.
 *
 * An unbound client sends X-Connection-ID and X-Actor-ID; its principal (the static token's
 * instance principal) has default project P. Across the handshake:
 *   - the initialize result's `instructions` names P,
 *   - the presence session row opened at connect carries project_id = P,
 *   - the scope `missingContext` counter moves by exactly 0 (neither the instructions
 *     resolution nor the presence open ran without a CallContext).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { reserveEphemeralPort } from './helpers/ephemeralPort.js';

vi.unmock('crypto');
vi.unmock('node:crypto');

const SCRATCH = requireScratchDb('ISC');
const TEST_TOKEN = 'initialize-scope-token';
const STAMP = `isc-${Date.now()}`;
const ACTOR = `${STAMP}-actor`;
const CONN = `${STAMP}-conn`;
const P_NAME = `${STAMP}-default-project`;

let pool: Pool;
let health: any;
let baseUrl: string;
let summary: typeof import('../identity/callSummary.js');
let projectId: string;
let instanceId: string;
let priorDefault: string | null;

beforeAll(async () => {
  const testPort = await reserveEphemeralPort();
  vi.stubEnv('DATABASE_NAME', SCRATCH.name);
  vi.stubEnv('DATABASE_USER', SCRATCH.user);
  vi.stubEnv('DATABASE_PASSWORD', SCRATCH.password);
  vi.stubEnv('DATABASE_HOST', SCRATCH.host);
  vi.stubEnv('DATABASE_PORT', SCRATCH.port);
  vi.stubEnv('MCP_AUTH_TOKEN', TEST_TOKEN);
  vi.stubEnv('MCP_ALLOWED_HOSTS', `127.0.0.1:${testPort},localhost:${testPort},127.0.0.1,localhost`);
  vi.stubEnv('MANDREL_AIDIS_MCP_PORT', String(testPort));
  vi.stubEnv('AIDIS_SKIP_BACKGROUND', 'true');
  vi.stubEnv('AIDIS_SKIP_STDIO', 'true');

  pool = new Pool({
    user: SCRATCH.user, host: SCRATCH.host, database: SCRATCH.name,
    password: SCRATCH.password, port: parseInt(SCRATCH.port, 10),
  });
  projectId = (await pool.query('INSERT INTO projects (name) VALUES ($1) RETURNING id', [P_NAME])).rows[0].id;
  const instance = (await pool.query(`SELECT id, default_project_id FROM principals WHERE kind = 'service' ORDER BY created_at LIMIT 1`)).rows[0];
  instanceId = instance.id;
  priorDefault = instance.default_project_id;
  await pool.query('UPDATE principals SET default_project_id = $1 WHERE id = $2', [projectId, instanceId]);

  summary = await import('../identity/callSummary.js');
  const { RemoteMcpTransport } = await import('../server/remoteMcpTransport.js');
  const { HealthServer } = await import('../server/healthServer.js');
  const remoteMcp = new RemoteMcpTransport({
    executeMcpTool: (async () => ({ content: [{ type: 'text', text: 'stub' }], structuredContent: { ok: true } })) as any,
    getServerStatus: async () => ({ version: 'test' }),
  } as any);
  health = new HealthServer((async () => ({})) as any, remoteMcp);
  const port = await health.start();
  baseUrl = `http://127.0.0.1:${(health.address()?.port ?? port) as number}`;
}, 120000);

afterAll(async () => {
  try {
    if (health) await health.stop();
    if (pool) {
      await pool.query('UPDATE principals SET default_project_id = $1 WHERE id = $2', [priorDefault, instanceId]);
      await pool.query('DELETE FROM principal_project_state WHERE project_id = $1', [projectId]);
      for (const t of ['contexts', 'sessions', 'analytics_events']) {
        await pool.query(`DELETE FROM ${t} WHERE project_id = $1`, [projectId]);
      }
      await pool.query('DELETE FROM projects WHERE id = $1', [projectId]);
      await pool.end();
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

describe('initialize resolves its project through the handshake CallContext', () => {
  it('names the principal default project, opens the presence session in it, and counts no missing context', async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
    const client = new Client({ name: 'initialize-scope-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${TEST_TOKEN}`, 'X-Connection-ID': CONN, 'X-Actor-ID': ACTOR } },
    });

    summary.flushCallSummary();
    await client.connect(transport); // the real initialize
    const instructions = client.getInstructions();
    const missingAcrossHandshake = summary.flushCallSummary().scope.missingContext;
    await client.close();

    expect(instructions).toContain(P_NAME);
    expect(missingAcrossHandshake).toBe(0);

    const presence = (await pool.query(
      'SELECT project_id FROM sessions WHERE actor = $1 ORDER BY started_at DESC',
      [ACTOR]
    )).rows;
    expect(presence.length).toBeGreaterThan(0);
    expect(presence.map((r) => r.project_id)).toEqual(presence.map(() => projectId));
  }, 60000);
});
