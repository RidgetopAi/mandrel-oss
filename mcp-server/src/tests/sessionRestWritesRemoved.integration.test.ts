/**
 * Manual session write routes are GONE; the session reads stay.
 *
 * Drives the REAL HealthServer app against a REAL Postgres with the valid service token and a
 * session seeded through SessionTracker.startSession (the path that stays — the automatic flow
 * and the session_start tool both go through it).
 *
 * PROVES:
 *   1. POST /api/v2/sessions/start and POST /api/v2/sessions/<id>/{end,activities,files,
 *      sync-files,productivity} each answer 404, and the seeded session is still open.
 *   2. GET /api/v2/sessions, /stats, /<id>, /<id>/activities and /<id>/files each answer 200.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { reserveEphemeralPort } from './helpers/ephemeralPort.js';

// vitest.setup.ts mocks 'crypto' with only randomUUID; the bearer auth needs the real one.
vi.mock('crypto', async (importActual) => await importActual<typeof import('crypto')>());
vi.mock('node:crypto', async (importActual) => await importActual<typeof import('node:crypto')>());

const TOKEN = 'session-rest-writes-removed-token';
const STAMP = Date.now();
// beforeAll imports the whole server graph and boots a listener; under load that exceeds vitest's 10 s default.
const SETUP_HOOK_TIMEOUT_MS = 120_000;

type Db = typeof import('../config/database.js')['db'];
let db: Db;
let health: import('../server/healthServer.js').HealthServer;
let baseUrl: string;
let projectId: string;
let seededSessionId: string;

const authHeaders = () => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` });

const post = (path: string, body: unknown = {}) =>
  fetch(`${baseUrl}${path}`, { method: 'POST', headers: authHeaders(), body: JSON.stringify(body) });
const get = (path: string) => fetch(`${baseUrl}${path}`, { method: 'GET', headers: authHeaders() });

beforeAll(async () => {
  const port = await reserveEphemeralPort();
  vi.stubEnv('MCP_AUTH_TOKEN', TOKEN);
  vi.stubEnv('MCP_ALLOWED_HOSTS', `127.0.0.1:${port},localhost:${port},127.0.0.1,localhost`);
  vi.stubEnv('MANDREL_AIDIS_MCP_PORT', String(port));
  vi.stubEnv('MCP_BRIDGE_AUTH_ENABLED', 'false');
  vi.stubEnv('AIDIS_SKIP_BACKGROUND', 'true');
  vi.stubEnv('AIDIS_SKIP_STDIO', 'true');

  ({ db } = await import('../config/database.js'));
  const { SessionTracker } = await import('../services/session/SessionTracker.js');
  const { HealthServer } = await import('../server/healthServer.js');

  projectId = (
    await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'session writes removed test') RETURNING id`, [
      `QA-SessionWritesRemoved-${STAMP}`,
    ])
  ).rows[0].id;
  seededSessionId = await SessionTracker.startSession(
    projectId, `writes-removed-${STAMP}`, undefined, undefined, undefined, undefined, undefined,
    undefined, `writes-removed-actor-${STAMP}`,
  );

  const executor = async () => ({ content: [{ type: 'text', text: 'ok' }] });
  health = new HealthServer(executor as any);
  const bound = await health.start();
  const addr = health.address() as AddressInfo | null;
  baseUrl = `http://127.0.0.1:${addr?.port ?? bound}`;
}, SETUP_HOOK_TIMEOUT_MS);

afterAll(async () => {
  try {
    if (health) await health.stop();
  } finally {
    if (db && projectId) {
      await db.query(`DELETE FROM analytics_events WHERE session_id IN (SELECT id FROM sessions WHERE project_id = $1)`, [projectId]).catch(() => {});
      await db.query(`DELETE FROM sessions WHERE project_id = $1`, [projectId]).catch(() => {});
      await db.query(`DELETE FROM projects WHERE id = $1`, [projectId]).catch(() => {});
    }
    vi.unstubAllEnvs();
  }
});

describe('manual session write routes are removed', () => {
  it('POST /api/v2/sessions/start answers 404 and opens no session', async () => {
    const title = `must-not-exist-${STAMP}`;
    const res = await post('/api/v2/sessions/start', { projectId, title });
    expect(res.status).toBe(404);
    const rows = (await db.query(`SELECT id FROM sessions WHERE title = $1`, [title])).rows;
    expect(rows).toEqual([]);
  });

  const SESSION_WRITES: Array<[string, () => string, unknown]> = [
    ['end', () => `/api/v2/sessions/${seededSessionId}/end`, {}],
    ['activities', () => `/api/v2/sessions/${seededSessionId}/activities`, { activityType: 'note', activityData: {} }],
    ['files', () => `/api/v2/sessions/${seededSessionId}/files`, { filePath: 'a.ts', linesAdded: 1, linesDeleted: 0 }],
    ['sync-files', () => `/api/v2/sessions/${seededSessionId}/sync-files`, {}],
    ['productivity', () => `/api/v2/sessions/${seededSessionId}/productivity`, {}],
  ];

  it.each(SESSION_WRITES)('POST /api/v2/sessions/<id>/%s answers 404', async (_name, path, body) => {
    const res = await post(path(), body);
    expect(res.status).toBe(404);
  });

  it('the seeded session is still open after every write attempt', async () => {
    const [row] = (await db.query(`SELECT ended_at FROM sessions WHERE id = $1`, [seededSessionId])).rows;
    expect(row).toBeDefined();
    expect(row.ended_at).toBeNull();
  });
});

describe('session reads stay', () => {
  it.each([
    ['list', () => '/api/v2/sessions'],
    ['stats', () => '/api/v2/sessions/stats'],
    ['detail', () => `/api/v2/sessions/${seededSessionId}`],
    ['activities', () => `/api/v2/sessions/${seededSessionId}/activities`],
    ['files', () => `/api/v2/sessions/${seededSessionId}/files`],
  ])('GET %s answers 200', async (_name, path) => {
    const res = await get(path());
    expect(res.status).toBe(200);
    await res.text();
  });
});
