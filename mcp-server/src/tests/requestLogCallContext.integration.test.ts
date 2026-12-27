/**
 * The request-log project lookup carries the call's CallContext (W3.2).
 *
 * `MandrelMcpServer.executeMcpTool` resolves the log context's projectId BEFORE routeExecutor
 *   opens its own scope. That first scope used to carry no CallContext, so the log lookup took
 *   the no-CallContext branch (RAM slot) and could name a different project than the one the
 *   ladder gave the tool.
 *
 *   1. a scope with NO CallContext still counts missingContext exactly once (real call-less
 *      paths stay visible).
 *   2. real executeMcpTool, RequestLogger.wrapOperation spied: the RAM slot
 *      names project A, the ladder names project B; the logged projectId and the tool's own
 *      current project are both B.
 *
 * Runs against the disposable migrated database the gate provisions.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { testCallContext } from './helpers/testCallContext.js';
import { patternEmbedding } from './helpers/embedGeometry.js';
import type { Principal } from '../identity/resolvePrincipal.js';

vi.unmock('crypto');
vi.unmock('node:crypto');
vi.mock('../services/embedding.js', () => ({
  embeddingService: {
    generateEmbedding: vi.fn(async () => ({ embedding: patternEmbedding() })),
  },
}));

const SCRATCH = requireScratchDb('RLC');
const PRINCIPAL_ID = '3d000000-0000-4000-8000-3d0000000021';
const HANDLE = 'rlc-h1';
const PNAME = ['rlc-itest-a', 'rlc-itest-b'];
const CONN = 'rlc-conn';
const principal: Principal = { status: 'resolved', id: PRINCIPAL_ID, kind: 'human', handle: HANDLE, role: 'admin' };

let pool: Pool;
let ids: string[] = [];
let server: any;
let handler: typeof import('../handlers/project.js').projectHandler;
let scope: typeof import('../services/effectiveProjectScope.js');
let summary: typeof import('../identity/callSummary.js');
let appDb: { end: () => Promise<void> };
let RequestLogger: typeof import('../middleware/requestLogger.js').RequestLogger;

const callCtx = () => testCallContext({ actor: HANDLE, declared: { connectionId: 'c1' } }, principal);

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
  await pool.query('DELETE FROM principals WHERE id = $1', [PRINCIPAL_ID]);
  await pool.query(
    `INSERT INTO principals (id, username, email, password_hash, role, is_active)
     VALUES ($1,$2,'rlc-h1@x.test','$2b$04$notarealhashnotarealhashno','admin',true)`,
    [PRINCIPAL_ID, HANDLE]
  );
  await pool.query('DELETE FROM projects WHERE name = ANY($1)', [PNAME]);
  for (const n of PNAME) await pool.query('INSERT INTO projects (name) VALUES ($1)', [n]);
  ids = (await pool.query('SELECT id FROM projects WHERE name = ANY($1) ORDER BY name', [PNAME])).rows.map((r) => r.id);

  handler = (await import('../handlers/project.js')).projectHandler;
  scope = await import('../services/effectiveProjectScope.js');
  summary = await import('../identity/callSummary.js');
  RequestLogger = (await import('../middleware/requestLogger.js')).RequestLogger;
  appDb = (await import('../config/database.js')).db as never;
  const { default: MandrelMcpServer } = await import('../server/MandrelMcpServer.js');
  server = new MandrelMcpServer();
}, 120000);

afterAll(async () => {
  try {
    if (pool) {
      await pool.query('DELETE FROM principal_project_state WHERE principal_id = $1', [PRINCIPAL_ID]);
      await pool.query('DELETE FROM sessions WHERE project_id = ANY($1::uuid[])', [ids]);
      await pool.query('DELETE FROM principals WHERE id = $1', [PRINCIPAL_ID]);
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
  summary.flushCallSummary();
  await pool.query('DELETE FROM principal_project_state WHERE principal_id = $1', [PRINCIPAL_ID]);
  // the principal's connection row: scope key `<handle>|<connection>` -> B
  await pool.query(
    `INSERT INTO principal_project_state (principal_id, scope_key, key_kind, project_id)
     VALUES ($1, $2, 'declared', $3)`,
    [PRINCIPAL_ID, `${HANDLE}|c1`, ids[1]]
  );
});

/** Run one tool call through the REAL executeMcpTool; returns what the log context carried and the tool's text. */
async function runCall(tool: string): Promise<{ loggedProjectId: string | undefined; text: string }> {
  const captured: Array<string | undefined> = [];
  const spy = vi
    .spyOn(RequestLogger, 'wrapOperation')
    .mockImplementation(async (_t: any, _a: any, op: any, ctx: any) => {
      captured.push(ctx?.projectId);
      return op();
    });
  let result: any;
  try {
    result = await server['executeMcpTool'](tool, {}, {
      connectionId: CONN,
      identified: true,
      actor: HANDLE,
      call: callCtx(),
    });
  } finally {
    spy.mockRestore();
  }
  expect(captured.length).toBe(1); // zero would make every assertion vacuous
  return { loggedProjectId: captured[0], text: JSON.stringify(result) };
}

describe('a scope with no CallContext still counts', () => {
  it('runWithProjectScope without a call, getCurrentProjectId: missingContext +1 under shadow', async () => {
    const before = summary.flushCallSummary().scope;

    await scope.runWithProjectScope({ connectionId: CONN, actor: HANDLE }, async () => {
      await handler.getCurrentProjectId();
      await handler.getCurrentProjectId();
    });

    const after = summary.flushCallSummary().scope;
    expect(after.missingContext - before.missingContext).toBe(1);
  });
});

describe('principal: the log line names the project the ladder gave the tool', () => {
  it('the ladder says B: logged projectId and the tool both say B', async () => {
    const { loggedProjectId, text } = await runCall('project_current');

    expect(loggedProjectId).toBe(ids[1]);
    expect(loggedProjectId).not.toBe(ids[0]);
    expect(text).toContain(PNAME[1]);
    expect(text).not.toContain(PNAME[0]);
    expect(summary.flushCallSummary().scope.missingContext).toBe(0);
  }, 60000);
});
