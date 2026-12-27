/**
 * Principal scope resolution (W3.2 punch 14), driven through routeExecutor — the seam
 * both surfaces share — against the run database.
 *
 *   1. C-7: two principals declaring the SAME actor and the SAME connection id. A switches to
 *      PA; B (default PB, no state row) then runs an unbound context_store: it lands in PB.
 *   2. C-6: A with no state row and default PA lands in PA though B's default is PC.
 *   3. Refusal: a non-admin principal with no state, no default and exactly two granted projects
 *      is refused with [PROJECT_SCOPE_UNRESOLVED] (isError, no structuredContent, no row, counter
 *      at 1); its project_list is not refused.
 *
 * Env is set with vi.stubEnv and restored with vi.unstubAllEnvs in afterAll inside a finally.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { testCallContext } from './helpers/testCallContext.js';
import type { Principal } from '../identity/resolvePrincipal.js';
import type { RouteContext } from '../routes/index.js';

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

const SCRATCH = requireScratchDb('PSR');
const REFUSAL = '[PROJECT_SCOPE_UNRESOLVED]';
const ID_A = '14a00000-0000-4000-8000-14a000000001';
const ID_B = '14a00000-0000-4000-8000-14a000000002';
const ID_C = '14a00000-0000-4000-8000-14a000000003';
const PRINCIPAL_IDS = [ID_A, ID_B, ID_C];
const PNAMES = ['psr-itest-pa', 'psr-itest-pb', 'psr-itest-pc', 'psr-itest-pd'];
const ACTOR = 'psr-shared-actor';
const CONN = 'psr-shared-conn';
const STAMP = `psr-${Date.now()}`;

const principals: Record<'A' | 'B' | 'C', Principal> = {
  A: { status: 'resolved', id: ID_A, kind: 'human', handle: 'psr-a', role: 'admin' },
  B: { status: 'resolved', id: ID_B, kind: 'human', handle: 'psr-b', role: 'admin' },
  C: { status: 'resolved', id: ID_C, kind: 'human', handle: 'psr-c', role: 'user' },
};

let pool: Pool;
let pid: Record<'PA' | 'PB' | 'PC' | 'PD', string>;
let summary: typeof import('../identity/callSummary.js');
let routes: typeof import('../routes/index.js');
let appDb: { query: (...a: unknown[]) => Promise<unknown>; end: () => Promise<void> };
let seq = 0;

type Who = 'A' | 'B' | 'C';
/** A RouteContext for `who`: the SAME actor and connection id for every principal. */
const ctxFor = (who: Who): RouteContext => ({
  connectionId: CONN,
  declaredConnectionId: CONN,
  identified: true,
  actor: ACTOR,
  call: testCallContext(
    {
      actor: ACTOR,
      declared: { connectionId: CONN },
      credential: { kind: who === 'B' ? 'api_token' : 'static' },
    },
    principals[who]
  ),
});

const call = (who: Who, tool: string, args: Record<string, unknown> = {}) =>
  routes.routeExecutor(tool, args, ctxFor(who)) as Promise<{
    isError?: boolean;
    structuredContent?: unknown;
    content: Array<{ text: string }>;
  }>;
const textOf = (r: { content: Array<{ text: string }> }) => r.content.map((c) => c.text).join('\n');

/** An unbound context_store by `who`; returns the marker so the row can be found. */
async function storeUnbound(who: Who) {
  const marker = `${STAMP}-${who}-${seq++}`;
  const res = await call(who, 'context_store', { content: marker, type: 'note' });
  return { marker, res };
}
const storedProject = async (marker: string): Promise<string | null> =>
  (await pool.query('SELECT project_id FROM contexts WHERE content = $1', [marker])).rows[0]?.project_id ?? null;

async function setDefaults(a: string | null, b: string | null) {
  await pool.query('UPDATE principals SET default_project_id = $1 WHERE id = $2', [a, ID_A]);
  await pool.query('UPDATE principals SET default_project_id = $1 WHERE id = $2', [b, ID_B]);
}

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
  await pool.query('DELETE FROM principals WHERE id = ANY($1)', [PRINCIPAL_IDS]);
  await pool.query('DELETE FROM projects WHERE name = ANY($1)', [PNAMES]);
  for (const n of PNAMES) await pool.query('INSERT INTO projects (name) VALUES ($1)', [n]);
  const rows = (await pool.query('SELECT id, name FROM projects WHERE name = ANY($1)', [PNAMES])).rows;
  const idOf = (n: string) => rows.find((r) => r.name === n).id as string;
  pid = { PA: idOf(PNAMES[0]), PB: idOf(PNAMES[1]), PC: idOf(PNAMES[2]), PD: idOf(PNAMES[3]) };
  for (const [id, handle, role] of [[ID_A, 'psr-a', 'admin'], [ID_B, 'psr-b', 'admin'], [ID_C, 'psr-c', 'user']]) {
    await pool.query(
      `INSERT INTO principals (id, username, email, password_hash, role, is_active)
       VALUES ($1,$2,$3,'$2b$04$notarealhashnotarealhashno',$4,true)`,
      [id, handle, `${handle}@x.test`, role]
    );
  }
  // C reaches exactly two projects, by grant (never by counting the projects table).
  for (const p of [pid.PA, pid.PB]) {
    await pool.query('INSERT INTO project_members (user_id, project_id) VALUES ($1,$2)', [ID_C, p]);
  }

  summary = await import('../identity/callSummary.js');
  routes = await import('../routes/index.js');
  appDb = (await import('../config/database.js')).db as never;
}, 120000);

afterAll(async () => {
  try {
    if (pool) {
      const ids = Object.values(pid ?? {});
      await pool.query('DELETE FROM contexts WHERE content LIKE $1', [`${STAMP}-%`]).catch(() => {});
      await pool.query('DELETE FROM principal_project_state WHERE principal_id = ANY($1)', [PRINCIPAL_IDS]).catch(() => {});
      await pool.query('DELETE FROM sessions WHERE project_id = ANY($1)', [ids]).catch(() => {});
      await pool.query('DELETE FROM principals WHERE id = ANY($1)', [PRINCIPAL_IDS]);
      await pool.query('DELETE FROM projects WHERE name = ANY($1)', [PNAMES]);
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
  await pool.query('DELETE FROM principal_project_state WHERE principal_id = ANY($1)', [PRINCIPAL_IDS]);
  await setDefaults(null, null);
});

describe('principal: the ladder answers, per principal', () => {
  it('C-7: B (default PB, no state) is not carried to PA by A\'s switch on the same actor + connection', async () => {
    await setDefaults(null, pid.PB);
    const sw = await call('A', 'project_switch', { project: PNAMES[0] });
    expect(sw.isError).not.toBe(true);
    const { marker, res } = await storeUnbound('B');
    expect(res.isError).not.toBe(true);
    expect(await storedProject(marker)).toBe(pid.PB);
  }, 60000);

  it('C-6: A with no state row and default PA lands in PA though B\'s default is PC', async () => {
    await setDefaults(pid.PA, pid.PC);
    const { marker, res } = await storeUnbound('A');
    expect(res.isError).not.toBe(true);
    expect(await storedProject(marker)).toBe(pid.PA);
  }, 60000);

  it('a principal\'s own switch is read back from its state row', async () => {
    await call('A', 'project_switch', { project: PNAMES[3] });
    const { marker } = await storeUnbound('A');
    expect(await storedProject(marker)).toBe(pid.PD);
  }, 60000);
});

describe('principal: an unresolved write or scoped read is refused', () => {
  it('C (no state, no default, two grants): refused, nothing written, counter 1; project_list not refused', async () => {
    const { marker, res } = await storeUnbound('C');
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toBeUndefined();
    const text = textOf(res);
    expect(text.startsWith(REFUSAL)).toBe(true);
    expect(text).toContain('projectId');
    expect(text).toContain('X-Mandrel-Project');
    expect(text).toContain('project_switch');
    expect(await storedProject(marker)).toBeNull();
    expect(summary.flushCallSummary().scope.refusals).toBe(1);

    const list = await call('C', 'project_list', {});
    expect(textOf(list)).not.toContain(REFUSAL);
    expect(summary.flushCallSummary().scope.refusals).toBe(0);
  }, 60000);

  it('a call that names its project is not refused', async () => {
    const marker = `${STAMP}-explicit-${seq++}`;
    const res = await call('C', 'context_store', { content: marker, type: 'note', projectId: pid.PA });
    expect(textOf(res)).not.toContain(REFUSAL);
    expect(await storedProject(marker)).toBe(pid.PA);
    expect(summary.flushCallSummary().scope.refusals).toBe(0);
  }, 60000);
});
