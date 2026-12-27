/**
 * A header-less caller on the real flat /mcp/tools route is keyed by its principal. Principals
 * P and Q call it with NO X-Connection-ID, each with its own default project, arriving as a
 * verified API token (the real buildTransportCall resolves them from principals).
 *   (a) an unbound context_store from each lands in its own default project.
 *   (b) P's branch_open threads P's next store to P's branch; Q's store is not threaded to it.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as http from 'node:http';
import { Pool } from 'pg';
import { requireScratchDb } from './helpers/scratchTestDb.js';

vi.unmock('crypto');
vi.unmock('node:crypto');
vi.mock('../services/embedding.js', async () => {
  const { embedDim } = await import('./helpers/embedGeometry.js');
  const generateEmbedding = vi.fn(async () => ({ embedding: new Array(embedDim()).fill(0.01), dimensions: embedDim(), model: 'stub-local' }));
  return { embeddingService: { generateEmbedding } };
});

const SCRATCH = requireScratchDb('FTP');
const STAMP = `ftp-${Date.now()}`;
const ID_P = '18c00000-0000-4000-8000-18c000000001';
const ID_Q = '18c00000-0000-4000-8000-18c000000002';
const WHO = { P: ID_P, Q: ID_Q } as const;
type Who = keyof typeof WHO;

let pool: Pool;
let server: http.Server;
let baseUrl: string;
let restoreGuard: () => void;
const project: Record<Who | 'shared', string> = { P: '', Q: '', shared: '' };
let spine = '';
let seq = 0;

async function post(who: Who, tool: string, args: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/mcp/tools/${tool}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-principal': who },
    body: JSON.stringify({ arguments: args }),
  });
  const body = (await res.json()) as { result?: { isError?: boolean } };
  expect(body.result?.isError, JSON.stringify(body)).not.toBe(true);
}
const storedIn = async (marker: string) =>
  (await pool.query('SELECT id, project_id FROM contexts WHERE content = $1', [marker])).rows[0] as { id: string; project_id: string } | undefined;
const edgesFrom = async (id: string) =>
  (await pool.query(`SELECT to_id, edge_type FROM links WHERE from_id = $1 AND edge_type = 'informs'`, [id])).rows;

beforeAll(async () => {
  const env = { DATABASE_NAME: SCRATCH.name, DATABASE_USER: SCRATCH.user, DATABASE_PASSWORD: SCRATCH.password, DATABASE_HOST: SCRATCH.host, DATABASE_PORT: SCRATCH.port, AIDIS_SKIP_BACKGROUND: 'true', AIDIS_SKIP_STDIO: 'true' };
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);

  pool = new Pool({
    user: SCRATCH.user, host: SCRATCH.host, database: SCRATCH.name,
    password: SCRATCH.password, port: parseInt(SCRATCH.port, 10),
  });
  for (const k of ['P', 'Q', 'shared'] as const) {
    project[k] = (await pool.query('INSERT INTO projects (name) VALUES ($1) RETURNING id', [`${STAMP}-${k}`])).rows[0].id;
  }
  for (const who of ['P', 'Q'] as const) {
    await pool.query(
      `INSERT INTO principals (id, username, email, password_hash, role, is_active, default_project_id)
       VALUES ($1,$2,$3,'$2b$04$notarealhashnotarealhashno','user',true,$4)`,
      [WHO[who], `${STAMP}-${who}`, `${STAMP}-${who}@x.test`, project[who]]
    );
    for (const p of [project[who], project.shared]) {
      await pool.query('INSERT INTO project_members (user_id, project_id) VALUES ($1,$2)', [WHO[who], p]);
    }
  }
  spine = (
    await pool.query(
      `INSERT INTO tasks (project_id, title, type, status) VALUES ($1, $2, 'feature', 'todo') RETURNING id`,
      [project.shared, `${STAMP}-spine`]
    )
  ).rows[0].id;

  const guard = (await import('../config/callerIdentityConfig.js')).CALLER_IDENTITY_CONFIG;
  const prior = guard.unidentifiedGuardMode;
  guard.unidentifiedGuardMode = 'off';
  restoreGuard = () => { guard.unidentifiedGuardMode = prior; };

  const { default: MandrelMcpServer } = await import('../server/MandrelMcpServer.js');
  const mandrel = new MandrelMcpServer() as unknown as { healthServer: { app: (req: http.IncomingMessage, res: http.ServerResponse) => void } };
  // The test's stand-in for a credential guard: it marks the request the way a verified API
  // token does. Everything after that is the real route.
  server = http.createServer((req, res) => {
    const who = req.headers['x-test-principal'] as Who;
    const r = req as http.IncomingMessage & { mandrelCredential?: unknown; oauthSubject?: unknown };
    r.mandrelCredential = { kind: 'api_token' };
    r.oauthSubject = { sub: `${STAMP}-${who}`, claims: { user_id: WHO[who], api_token_id: `${STAMP}-tok-${who}` }, tokenRole: 'user' };
    mandrel.healthServer.app(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}, 120000);

afterAll(async () => {
  try {
    restoreGuard?.();
    if (server) await new Promise((resolve) => server.close(resolve));
    if (pool) {
      const ids = [project.P, project.Q, project.shared];
      const cleanup: Array<[string, string, unknown[]]> = [
        ...['branch_memberships', 'branch_positions', 'links', 'contexts', 'tasks', 'sessions', 'analytics_events']
          .map((t): [string, string, unknown[]] => [t, 'project_id', [ids]]),
        ['project_members', 'user_id', [[ID_P, ID_Q]]],
        ['principals', 'id', [[ID_P, ID_Q]]],
        ['projects', 'id', [ids]],
      ];
      for (const [t, col, args] of cleanup) await pool.query(`DELETE FROM ${t} WHERE ${col} = ANY($1::uuid[])`, args).catch(() => {});
      await pool.end();
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

describe('a header-less flat caller is keyed by its principal', () => {
  it('(a) an unbound context_store from each of P and Q lands in its own default project', async () => {
    const mp = `${STAMP}-a-${seq++}`;
    const mq = `${STAMP}-a-${seq++}`;
    await post('P', 'context_store', { content: mp, type: 'note' });
    await post('Q', 'context_store', { content: mq, type: 'note' });
    expect((await storedIn(mp))?.project_id).toBe(project.P);
    expect((await storedIn(mq))?.project_id).toBe(project.Q);
  }, 60000);

  it("(b) P's branch_open threads P's next store to P's branch and not Q's", async () => {
    await post('P', 'branch_open', { id: spine, projectId: project.shared });
    const mp = `${STAMP}-b-${seq++}`;
    const mq = `${STAMP}-b-${seq++}`;
    await post('P', 'context_store', { content: mp, type: 'discussion', projectId: project.shared });
    await post('Q', 'context_store', { content: mq, type: 'discussion', projectId: project.shared });
    expect(await edgesFrom((await storedIn(mp))!.id)).toEqual([{ to_id: spine, edge_type: 'informs' }]);
    expect(await edgesFrom((await storedIn(mq))!.id)).toEqual([]);
    const keys = (await pool.query('SELECT session_key FROM branch_positions WHERE project_id = $1', [project.shared])).rows;
    const { composePositionKey } = await import('../config/positionKeyConfig.js');
    // no connection part: the principal id and the declared actor are the whole key.
    expect(keys.map((k) => k.session_key)).toEqual([composePositionKey({ actor: `${STAMP}-P`, principalId: ID_P })]);
    expect(keys[0].session_key.startsWith(`principal:${ID_P}|`)).toBe(true);
  }, 60000);
});
