/**
 * REST session list / detail / compare reads — characterization contract (drives REAL Postgres).
 *
 * SessionAnalyticsController.listSessions, getSessionDetail and compareSessions read the
 * v_session_summaries view. This file drives all three through the controller against the
 * disposable migrated CI database (no mocked db) and pins what they return today, so the SQL
 * can move between layers without a silent behaviour change.
 *
 * PINNED AS FOUND (not endorsed): the view projects session_goal, tags and productivity_score
 * as NULL and lines_net as 0. So a tags filter, hasGoal=true and minProductivity each match
 * nothing, and the productivity and loc sorts reduce to `id DESC`.
 *
 * TIE ASSERTIONS: an ORDER BY without the `s.id DESC` tiebreaker returns tied rows in heap
 * (insertion) order. The ids below are sorted ascending and inserted in that order, so a lost
 * tiebreaker reverses every tied pair and these assertions go RED.
 */
import { describe, test, expect, beforeAll, afterAll, vi } from 'vitest';

// Restore real crypto so each session gets a distinct UUID (the global vitest.setup.ts mocks
// randomUUID with a resettable counter).
vi.unmock('crypto');
vi.unmock('node:crypto');

import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { db } from '../config/database.js';
import { SessionAnalyticsController } from '../api/controllers/sessionAnalyticsController.js';
import { DEPLOY_SMOKE_AGENT_TYPE } from '../services/session/types.js';

const STAMP = Date.now();
const controller = new SessionAnalyticsController();

const T0 = Date.parse('2020-01-01T10:00:00Z');
const at = (minutes: number): string => new Date(T0 + minutes * 60_000).toISOString();

// Four ids sorted ascending, inserted in that order (oldest insert = smallest id).
const [idA, idB, idC, idD] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()].sort();
const smokeId = randomUUID();
const otherProjectSessionId = randomUUID();
const unknownId = randomUUID();

// A and B tie on duration (30 min); C is longest, D shortest. started_at order differs from
// insertion order so the default sort is distinguishable from the id tiebreaker.
const SESSIONS = [
  { id: idA, startMin: 60, durMin: 30, status: 'ended', agent: 'claude-code' },
  { id: idB, startMin: 0, durMin: 30, status: 'ended', agent: 'claude-code' },
  { id: idC, startMin: 180, durMin: 60, status: 'active', agent: 'amp' },
  { id: idD, startMin: 120, durMin: 10, status: 'inactive', agent: 'amp' },
];

let projectId: string;
let otherProjectId: string;

async function insertSession(opts: {
  id: string;
  project: string;
  startMin: number;
  durMin: number;
  status: string;
  agent: string;
}): Promise<void> {
  await db.query(
    `INSERT INTO sessions (id, project_id, agent_type, started_at, ended_at, status)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [opts.id, opts.project, opts.agent, at(opts.startMin), at(opts.startMin + opts.durMin), opts.status]
  );
}

beforeAll(async () => {
  projectId = (
    await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'session summary reads') RETURNING id`, [
      `summary-reads-P-${STAMP}`,
    ])
  ).rows[0].id;
  otherProjectId = (
    await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'session summary reads') RETURNING id`, [
      `summary-reads-Q-${STAMP}`,
    ])
  ).rows[0].id;

  for (const s of SESSIONS) await insertSession({ ...s, project: projectId });
  await insertSession({ id: smokeId, project: projectId, startMin: 240, durMin: 5, status: 'ended', agent: DEPLOY_SMOKE_AGENT_TYPE });
  await insertSession({ id: otherProjectSessionId, project: otherProjectId, startMin: 300, durMin: 5, status: 'ended', agent: 'claude-code' });
});

afterAll(async () => {
  try {
    await db.query('DELETE FROM sessions WHERE project_id = ANY($1)', [[projectId, otherProjectId]]);
    await db.query('DELETE FROM projects WHERE id = ANY($1)', [[projectId, otherProjectId]]);
  } catch {
    /* ignore */
  }
  await db.end();
});

interface Captured {
  status: number;
  body: any;
}

async function call(
  method: 'listSessions' | 'getSessionDetail' | 'compareSessions',
  req: { query?: Record<string, unknown>; params?: Record<string, unknown> }
): Promise<Captured> {
  const out: Captured = { status: 200, body: undefined };
  const res = {
    status(code: number) {
      out.status = code;
      return res;
    },
    json(body: unknown) {
      out.body = body;
      return res;
    },
  } as unknown as Response;
  await controller[method]({ query: req.query ?? {}, params: req.params ?? {} } as unknown as Request, res);
  return out;
}

/** List the test project's sessions with extra query params; returns ids in page order. */
async function list(extra: Record<string, unknown> = {}) {
  const r = await call('listSessions', { query: { projectId, ...extra } });
  expect(r.status).toBe(200);
  return {
    ids: (r.body.data.sessions as Array<{ id: string }>).map((s) => s.id),
    totalCount: r.body.data.totalCount as number,
    body: r.body,
  };
}

describe('listSessions', () => {
  test('project filter scopes to the project and excludes deploy-smoke sessions', async () => {
    const { ids, totalCount } = await list();
    expect(totalCount).toBe(4);
    expect([...ids].sort()).toEqual([idA, idB, idC, idD]);
    expect(ids).not.toContain(smokeId);
    expect(ids).not.toContain(otherProjectSessionId);

    const other = await call('listSessions', { query: { projectId: otherProjectId } });
    expect(other.body.data.sessions.map((s: any) => s.id)).toEqual([otherProjectSessionId]);
  });

  test('default order is started_at DESC; response shape carries limit/offset', async () => {
    const { ids, body } = await list();
    expect(ids).toEqual([idC, idD, idA, idB]);
    expect(body.success).toBe(true);
    expect(body.data.limit).toBe(25);
    expect(body.data.offset).toBe(0);
    expect(typeof body.data.formatted).toBe('string');
  });

  test('totalCount is unchanged by limit/offset while the page moves', async () => {
    const first = await list({ limit: '2', offset: '0' });
    const second = await list({ limit: '2', offset: '2' });
    expect(first.ids).toEqual([idC, idD]);
    expect(second.ids).toEqual([idA, idB]);
    expect(first.totalCount).toBe(4);
    expect(second.totalCount).toBe(4);
    const beyond = await list({ limit: '2', offset: '10' });
    expect(beyond.ids).toEqual([]);
    expect(beyond.totalCount).toBe(4);
    expect(second.body.data.limit).toBe(2);
    expect(second.body.data.offset).toBe(2);
  });

  test('sortOrder=asc reverses started_at order', async () => {
    expect((await list({ sortOrder: 'asc' })).ids).toEqual([idB, idA, idD, idC]);
  });

  test('an unknown sortBy falls back to started_at', async () => {
    expect((await list({ sortBy: 'nonsense; DROP TABLE sessions' })).ids).toEqual([idC, idD, idA, idB]);
  });

  test('sortBy=duration orders by length; equal durations order by id DESC', async () => {
    // idA and idB are both 30 minutes; ids ascend with insertion, so the tiebreaker puts idB first.
    expect((await list({ sortBy: 'duration' })).ids).toEqual([idC, idB, idA, idD]);
    expect((await list({ sortBy: 'duration', sortOrder: 'asc' })).ids).toEqual([idD, idB, idA, idC]);
  });

  test('sortBy=loc and sortBy=productivity reduce to id DESC (view projects constants)', async () => {
    const byIdDesc = [idD, idC, idB, idA];
    expect((await list({ sortBy: 'loc' })).ids).toEqual(byIdDesc);
    expect((await list({ sortBy: 'loc', sortOrder: 'asc' })).ids).toEqual(byIdDesc);
    expect((await list({ sortBy: 'productivity' })).ids).toEqual(byIdDesc);
    expect((await list({ sortBy: 'productivity', sortOrder: 'asc' })).ids).toEqual(byIdDesc);
  });

  test('status filter narrows; status=all applies no filter', async () => {
    expect((await list({ status: 'ended' })).ids).toEqual([idA, idB]);
    expect((await list({ status: 'active' })).ids).toEqual([idC]);
    const all = await list({ status: 'all' });
    expect(all.ids).toEqual([idC, idD, idA, idB]);
    expect(all.totalCount).toBe(4);
  });

  test('agentType filter narrows', async () => {
    expect((await list({ agentType: 'amp' })).ids).toEqual([idC, idD]);
    expect((await list({ agentType: 'claude-code' })).ids).toEqual([idA, idB]);
  });

  test('dateFrom / dateTo bound started_at inclusively', async () => {
    expect((await list({ dateFrom: at(90) })).ids).toEqual([idC, idD]);
    expect((await list({ dateTo: at(90) })).ids).toEqual([idA, idB]);
    expect((await list({ dateFrom: at(60), dateTo: at(120) })).ids).toEqual([idD, idA]);
  });

  test('tags, hasGoal=true and minProductivity match nothing; hasGoal=false matches all', async () => {
    for (const extra of [{ tags: 'alpha,beta' }, { hasGoal: 'true' }, { minProductivity: '0' }]) {
      const r = await list(extra);
      expect(r.ids).toEqual([]);
      expect(r.totalCount).toBe(0);
    }
    const noGoal = await list({ hasGoal: 'false' });
    expect(noGoal.ids).toEqual([idC, idD, idA, idB]);
    expect(noGoal.totalCount).toBe(4);
  });
});

describe('getSessionDetail', () => {
  test('returns the session', async () => {
    const r = await call('getSessionDetail', { params: { sessionId: idA } });
    expect(r.status).toBe(200);
    expect(r.body.success).toBe(true);
    expect(r.body.data.session.id).toBe(idA);
    expect(r.body.data.session.project_id).toBe(projectId);
    expect(r.body.data.session.agent_type).toBe('claude-code');
  });

  test('404 for an unknown id', async () => {
    const r = await call('getSessionDetail', { params: { sessionId: unknownId } });
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ success: false, error: 'Session not found' });
  });

  test('404 for a deploy-smoke session', async () => {
    const r = await call('getSessionDetail', { params: { sessionId: smokeId } });
    expect(r.status).toBe(404);
  });
});

describe('compareSessions', () => {
  test('returns both sessions in their own slots, whichever order they are asked in', async () => {
    const r = await call('compareSessions', { query: { sessionId1: idA, sessionId2: idC } });
    expect(r.status).toBe(200);
    expect(r.body.data.session1.id).toBe(idA);
    expect(r.body.data.session2.id).toBe(idC);
    expect(typeof r.body.data.formatted).toBe('string');

    const swapped = await call('compareSessions', { query: { sessionId1: idC, sessionId2: idA } });
    expect(swapped.body.data.session1.id).toBe(idC);
    expect(swapped.body.data.session2.id).toBe(idA);
  });

  test('404 when one id is unknown', async () => {
    const r = await call('compareSessions', { query: { sessionId1: idA, sessionId2: unknownId } });
    expect(r.status).toBe(404);
    expect(r.body.success).toBe(false);
    expect(r.body.error).toContain('One or both sessions not found');
  });
});
