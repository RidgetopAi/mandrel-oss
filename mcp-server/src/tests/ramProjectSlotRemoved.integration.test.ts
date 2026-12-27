/**
 * The RAM project slot is gone (W3.2 punch 18b), driven through the real
 * MandrelMcpServer.executeMcpTool against the run database.
 *
 * A project whose metadata.is_primary is true and a project named aidis-bootstrap exist, so a
 * fallback to either would be visible. The caller is a non-admin principal with no state, no
 * default and exactly two granted projects.
 *
 *   (a) an unbound context_store is refused with [PROJECT_SCOPE_UNRESOLVED] and writes no row:
 *       neither the primary nor the bootstrap project is chosen.
 *   (b) after that caller's project_switch to P2, the same unbound store lands in P2, and a
 *       newly constructed ProjectHandler answers P2 too (the answer lives in the database).
 *   (c) getCurrentProjectId() in a scope with NO CallContext answers null and moves the
 *       missingContext counter by exactly 1.
 *   (d) project_switch in a scope with no CallContext is an error result and writes no
 *       principal_project_state row.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { testCallContext } from './helpers/testCallContext.js';
import type { Principal } from '../identity/resolvePrincipal.js';
import { runWithProjectScope } from '../services/effectiveProjectScope.js';
import { CALL_CONTEXT_UNAVAILABLE_CODE } from '../config/callContextConfig.js';

vi.unmock('crypto');
vi.unmock('node:crypto');
vi.mock('../services/embedding.js', async () => {
  const { embedDim } = await import('./helpers/embedGeometry.js');
  return {
    embeddingService: {
      generateEmbedding: vi.fn(async () => ({
        embedding: new Array(embedDim()).fill(0.01),
        dimensions: embedDim(),
        model: 'stub-local',
      })),
    },
  };
});

const SCRATCH = requireScratchDb('RPS');
const REFUSAL = '[PROJECT_SCOPE_UNRESOLVED]';
const PRINCIPAL_ID = '18b00000-0000-4000-8000-18b000000001';
const STAMP = `rps-${Date.now()}`;
const ACTOR = `${STAMP}-actor`;
const CONN = `${STAMP}-conn`;
const NAMES = { p1: `${STAMP}-p1`, p2: `${STAMP}-p2`, primary: `${STAMP}-primary` };
const BOOTSTRAP = 'aidis-bootstrap';

const principal: Principal = { status: 'resolved', id: PRINCIPAL_ID, kind: 'human', handle: `${STAMP}-h`, role: 'user' };

let pool: Pool;
let server: any;
let summary: typeof import('../identity/callSummary.js');
let handlerModule: typeof import('../handlers/project.js');
let routeExecutor: typeof import('../routes/index.js').routeExecutor;
const id: Record<'p1' | 'p2' | 'primary' | 'bootstrap', string> = { p1: '', p2: '', primary: '', bootstrap: '' };
let ownsBootstrap = false;
let seq = 0;

/** One tool call as a request makes it: a fresh CallContext per call. */
const run = (tool: string, args: Record<string, unknown>) =>
  server['executeMcpTool'](tool, args, {
    connectionId: CONN,
    declaredConnectionId: CONN,
    identified: true,
    actor: ACTOR,
    call: testCallContext({ actor: ACTOR, declared: { connectionId: CONN } }, principal),
  }) as Promise<{ isError?: boolean; content: Array<{ text: string }> }>;

const textOf = (r: { content: Array<{ text: string }> }) => r.content.map((c) => c.text).join('\n');
const storedIn = async (marker: string): Promise<string | null> =>
  (await pool.query('SELECT project_id FROM contexts WHERE content = $1', [marker])).rows[0]?.project_id ?? null;
const stateRows = async (): Promise<number> =>
  (await pool.query('SELECT count(*)::int AS n FROM principal_project_state WHERE principal_id = $1', [PRINCIPAL_ID])).rows[0].n;
const storeUnbound = async () => {
  const marker = `${STAMP}-${seq++}`;
  const res = await run('context_store', { content: marker, type: 'note' });
  return { marker, res };
};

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
  const insert = async (name: string, metadata: object) =>
    (await pool.query('INSERT INTO projects (name, metadata) VALUES ($1, $2::jsonb) RETURNING id', [name, JSON.stringify(metadata)])).rows[0].id as string;
  id.p1 = await insert(NAMES.p1, {});
  id.p2 = await insert(NAMES.p2, {});
  id.primary = await insert(NAMES.primary, { is_primary: true });
  const existing = (await pool.query('SELECT id FROM projects WHERE name = $1', [BOOTSTRAP])).rows[0];
  if (existing) id.bootstrap = existing.id;
  else {
    id.bootstrap = await insert(BOOTSTRAP, {});
    ownsBootstrap = true;
  }
  await pool.query(
    `INSERT INTO principals (id, username, email, password_hash, role, is_active)
     VALUES ($1,$2,$3,'$2b$04$notarealhashnotarealhashno','user',true)`,
    [PRINCIPAL_ID, principal.status === 'resolved' ? principal.handle : '', `${STAMP}@x.test`]
  );
  for (const p of [id.p1, id.p2]) {
    await pool.query('INSERT INTO project_members (user_id, project_id) VALUES ($1,$2)', [PRINCIPAL_ID, p]);
  }

  summary = await import('../identity/callSummary.js');
  handlerModule = await import('../handlers/project.js');
  ({ routeExecutor } = await import('../routes/index.js'));
  const { default: MandrelMcpServer } = await import('../server/MandrelMcpServer.js');
  server = new MandrelMcpServer();
}, 120000);

afterAll(async () => {
  try {
    if (pool) {
      await pool.query('DELETE FROM principal_project_state WHERE principal_id = $1', [PRINCIPAL_ID]);
      for (const t of ['contexts', 'sessions', 'analytics_events']) {
        await pool.query(`DELETE FROM ${t} WHERE project_id = ANY($1::uuid[])`, [[id.p1, id.p2, id.primary]]);
      }
      await pool.query('DELETE FROM project_members WHERE user_id = $1', [PRINCIPAL_ID]);
      await pool.query('DELETE FROM principals WHERE id = $1', [PRINCIPAL_ID]);
      await pool.query('DELETE FROM projects WHERE id = ANY($1::uuid[])', [[id.p1, id.p2, id.primary]]);
      if (ownsBootstrap) await pool.query('DELETE FROM projects WHERE id = $1', [id.bootstrap]);
      await pool.end();
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

describe('the RAM project slot is gone', () => {
  it('(a) a caller with no state, no default and two reachable projects is refused; neither primary nor bootstrap is chosen', async () => {
    const { marker, res } = await storeUnbound();
    expect(res.isError).toBe(true);
    expect(textOf(res).startsWith(REFUSAL)).toBe(true);
    expect(await storedIn(marker)).toBeNull();
    const anywhere = (await pool.query('SELECT count(*)::int AS n FROM contexts WHERE content = $1', [marker])).rows[0].n;
    expect(anywhere).toBe(0);
  }, 60000);

  it('(b) after the caller switches to P2 the same unbound store lands in P2, also through a new ProjectHandler', async () => {
    const sw = await run('project_switch', { project: NAMES.p2 });
    expect(sw.isError).not.toBe(true);

    const { marker, res } = await storeUnbound();
    expect(res.isError).not.toBe(true);
    expect(await storedIn(marker)).toBe(id.p2);

    const Fresh = (handlerModule.projectHandler as any).constructor as new () => typeof handlerModule.projectHandler;
    const fresh = new Fresh();
    expect(fresh).not.toBe(handlerModule.projectHandler);
    const call = testCallContext({ actor: ACTOR, declared: { connectionId: CONN } }, principal);
    const answered = await runWithProjectScope({ connectionId: CONN, actor: ACTOR, call }, () => fresh.getCurrentProjectId());
    expect(answered).toBe(id.p2);
  }, 60000);

  it('(c) getCurrentProjectId() in a scope with no CallContext is null and counts missingContext exactly once', async () => {
    summary.flushCallSummary();
    const answered = await runWithProjectScope({ connectionId: CONN, actor: ACTOR }, () => handlerModule.projectHandler.getCurrentProjectId());
    expect(answered).toBeNull();
    expect(summary.flushCallSummary().scope.missingContext).toBe(1);
  }, 60000);

  it('(d) project_switch in a scope with no CallContext is an error result and writes no state row', async () => {
    const before = await stateRows();
    const noCall = { connectionId: CONN, declaredConnectionId: CONN, identified: true, actor: ACTOR };
    // The transport refuses a call it built no CallContext for before any handler runs (W3.4 M4)…
    const refused = (await server['executeMcpTool']('project_switch', { project: NAMES.p1 }, noCall)) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain(`[${CALL_CONTEXT_UNAVAILABLE_CODE}]`);
    // …and below the transport the switch itself refuses a scope with no CallContext.
    const res = (await routeExecutor('project_switch', { project: NAMES.p1 }, noCall)) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('[PROJECT_ACCESS_UNCHECKED]');
    expect(await stateRows()).toBe(before);
    const total = (await pool.query(`SELECT count(*)::int AS n FROM principal_project_state WHERE project_id = $1`, [id.p1])).rows[0].n;
    expect(total).toBe(0);
  }, 60000);
});
