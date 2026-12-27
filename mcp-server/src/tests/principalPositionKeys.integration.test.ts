/**
 * Branch positions keyed by principal (W3.2 punch 16),
 * driven through routeExecutor against the run database.
 *
 *   1. Two principals that declare the SAME connection id and the SAME actor each get their own
 *      position: A's branch_open is invisible to B, and B's branch_open leaves A's untouched.
 *   2. Read-through: a row under today's key is reported to the instance principal (kind
 *      'service') only, and its next branch_open leaves one row, under the principal-keyed key.
 *      A 'human' principal never sees the old-key row.
 *   3. A call with no CallContext: resolvePositionKeys returns today's single key.
 *
 * Env is set with vi.stubEnv and restored with vi.unstubAllEnvs in afterAll inside a finally.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { testCallContext } from './helpers/testCallContext.js';
import type { Principal } from '../identity/resolvePrincipal.js';
import type { RouteContext } from '../routes/index.js';
import { composePositionKey } from '../config/positionKeyConfig.js';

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

const SCRATCH = requireScratchDb('PPK');
const STAMP = `ppk-${Date.now()}`;
const CONN = 'c1';
const ACTOR = 'a1';
const ID_A = '16a00000-0000-4000-8000-16a000000001';
const ID_B = '16a00000-0000-4000-8000-16a000000002';
const principals: Record<'A' | 'B' | 'SERVICE' | 'HUMAN', Principal> = {
  A: { status: 'resolved', id: ID_A, kind: 'human', handle: 'ppk-a', role: 'admin' },
  B: { status: 'resolved', id: ID_B, kind: 'agent', handle: 'ppk-b', role: 'admin' },
  SERVICE: { status: 'resolved', id: ID_A, kind: 'service', handle: 'ppk-svc', role: 'admin' },
  HUMAN: { status: 'resolved', id: ID_B, kind: 'human', handle: 'ppk-human', role: 'admin' },
};
type Who = keyof typeof principals;

let pool: Pool;
let projectId: string;
let spines: string[] = [];
let routes: typeof import('../routes/index.js');
let scope: typeof import('../services/effectiveProjectScope.js');
let handler: typeof import('../handlers/project.js').projectHandler;
let appDb: { end: () => Promise<void> };

/** The SAME connection id and actor for every principal. */
const ctxFor = (who: Who): RouteContext => ({
  connectionId: CONN,
  declaredConnectionId: CONN,
  identified: true,
  actor: ACTOR,
  call: testCallContext({ actor: ACTOR, declared: { connectionId: CONN } }, principals[who]),
});
type Res = { isError?: boolean; structuredContent?: { position?: { spineId?: string } | null }; content: Array<{ text: string }> };
const call = (who: Who, tool: string, args: Record<string, unknown> = {}) =>
  routes.routeExecutor(tool, { projectId, ...args }, ctxFor(who)) as Promise<Res>;
const open = async (who: Who, spine: number) => {
  const r = await call(who, 'branch_open', { id: spines[spine] });
  expect(r.isError).not.toBe(true);
};
const current = async (who: Who) => (await call(who, 'branch_current')).structuredContent?.position?.spineId ?? null;
const keyRows = async () =>
  (await pool.query('SELECT session_key, spine_id FROM branch_positions WHERE project_id = $1 ORDER BY session_key', [projectId])).rows;
const clearRows = () => pool.query('DELETE FROM branch_positions WHERE project_id = $1', [projectId]);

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
  projectId = (await pool.query('INSERT INTO projects (name) VALUES ($1) RETURNING id', [STAMP])).rows[0].id;
  for (const n of [1, 2]) {
    spines.push(
      (await pool.query(
        `INSERT INTO tasks (project_id, title, type, status) VALUES ($1, $2, 'feature', 'todo') RETURNING id`,
        [projectId, `${STAMP}-s${n}`]
      )).rows[0].id
    );
  }
  routes = await import('../routes/index.js');
  scope = await import('../services/effectiveProjectScope.js');
  handler = (await import('../handlers/project.js')).projectHandler;
  appDb = (await import('../config/database.js')).db as never;
}, 120000);

afterAll(async () => {
  try {
    if (pool) {
      await pool.query('DELETE FROM branch_memberships WHERE project_id = $1', [projectId]).catch(() => {});
      await pool.query('DELETE FROM branch_positions WHERE project_id = $1', [projectId]).catch(() => {});
      await pool.query('DELETE FROM links WHERE project_id = $1', [projectId]).catch(() => {});
      await pool.query('DELETE FROM contexts WHERE project_id = $1', [projectId]).catch(() => {});
      await pool.query('DELETE FROM tasks WHERE project_id = $1', [projectId]).catch(() => {});
      await pool.query('DELETE FROM sessions WHERE project_id = $1', [projectId]).catch(() => {});
      await pool.query('DELETE FROM projects WHERE id = $1', [projectId]).catch(() => {});
      await pool.end();
    }
    if (appDb) await appDb.end().catch(() => {});
  } finally {
    vi.unstubAllEnvs();
  }
});

beforeEach(async () => {
  await clearRows();
});

describe('principal mode: positions are per principal', () => {
  it('A and B sharing connection id and actor never share a position', async () => {
    await open('A', 0);
    expect(await current('A')).toBe(spines[0]);
    expect(await current('B')).toBeNull();
    await open('B', 1);
    expect(await current('B')).toBe(spines[1]);
    expect(await current('A')).toBe(spines[0]);
    const rows = await keyRows();
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.session_key).sort()).toEqual(
      [
        composePositionKey({ connectionId: CONN, actor: ACTOR, principalId: ID_A }),
        composePositionKey({ connectionId: CONN, actor: ACTOR, principalId: ID_B }),
      ].sort()
    );
  });
});

describe('principal mode: read-through of today\'s key for the instance principal only', () => {
  const oldKey = composePositionKey({ connectionId: CONN, actor: ACTOR });
  const seed = () =>
    pool.query(
      `INSERT INTO branch_positions (project_id, session_key, spine_id, spine_type) VALUES ($1, $2, $3, 'task')`,
      [projectId, oldKey, spines[0]]
    );

  it('the service principal reads the old-key row and the next branch_open converges it', async () => {
    await seed();
    expect(await current('SERVICE')).toBe(spines[0]);
    await open('SERVICE', 1);
    const rows = await keyRows();
    expect(rows.map((r) => r.session_key)).toEqual([
      composePositionKey({ connectionId: CONN, actor: ACTOR, principalId: ID_A }),
    ]);
    expect(rows[0].spine_id).toBe(spines[1]);
    expect(await current('SERVICE')).toBe(spines[1]);
  });

  it('a human principal on the same connection and actor does not see the old-key row', async () => {
    await seed();
    expect(await current('HUMAN')).toBeNull();
    expect((await keyRows()).map((r) => r.session_key)).toEqual([oldKey]);
  });
});

describe('a call with no CallContext keeps today\'s single key', () => {
  it("resolvePositionKeys('c1') is exactly today's key", () => {
    const keys = scope.runWithProjectScope({ connectionId: CONN, actor: ACTOR, loopId: 'L1' }, () => handler.resolvePositionKeys(CONN));
    expect(keys).toEqual({ keys: [composePositionKey({ connectionId: CONN, actor: ACTOR, loopId: 'L1' })] });
    const noLoop = scope.runWithProjectScope({ connectionId: CONN, actor: ACTOR }, () => handler.resolvePositionKeys(CONN));
    expect(noLoop.keys).toEqual(['c1#actor:a1']);
  });
});
