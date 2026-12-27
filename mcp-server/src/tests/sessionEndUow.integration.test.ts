/**
 * session_end runs its terminalizing writes on the unit of work, strict, against the RUN database (op_events exists).
 * Driven through the real route (routeExecutor) with a CallContext, as contextUpdateUow.integration.test.ts does.
 *
 * To witness statement order and to force an op_events append failure, the test wraps the clients the process pool
 * hands out (a spy on `db.connect`). No production test seam exists. Every row assertion filters by this test's own
 * sessions; the whole table is never counted.
 *
 * Needs DATABASE_NAME/USER/PASSWORD (+HOST/PORT) or SESSENDUOW_DB_*; no default (helpers/scratchTestDb.ts).
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { testCallContext, TEST_PRINCIPAL_ID } from './helpers/testCallContext.js';

const DB = requireScratchDb('SESSENDUOW');
const FAILING_INSERT = 'INSERT INTO op_events (op_id) VALUES (NULL)';

let appDb: typeof import('../config/database.js');
let routes: typeof import('../routes/index.js');
let tracker: typeof import('../services/session/SessionTracker.js');
let guard: typeof import('../infra/db/poolScopeGuard.js');
let trackers: { token: typeof import('../services/session/domain/tracking/index.js').TokenTracker; ops: typeof import('../services/session/domain/tracking/index.js').OperationTracker };
let uow: typeof import('../services/sessionEndUow.js');
let instancePrincipalId: string;

const projectIds: string[] = [];
const sessionIds: string[] = [];
let seq = 0;
/** A per-process unique suffix: no reliance on randomUUID, which the test setup may pin. */
const uniq = (): string => `${Date.now().toString(36)}${(seq += 1)}`;
const marker = `sessenduow${uniq()}`;

let timeline: string[] = [];
let failOpEventInsert = false;
const restores: Array<() => void> = [];
const textOf = (a: unknown): string => String(typeof a === 'string' ? a : (a as { text: string }).text);

function installRecorders(): void {
  const origConnect = appDb.db.connect.bind(appDb.db) as unknown as () => Promise<any>;
  const connectSpy = vi.spyOn(appDb.db as any, 'connect').mockImplementation((async (...a: unknown[]) => {
    if (typeof a[0] === 'function') return (origConnect as any)(...a);
    const c = await origConnect();
    const orig = c.query.bind(c) as (...x: unknown[]) => Promise<unknown>;
    const origRelease = c.release.bind(c);
    c.query = async (...x: unknown[]) => {
      const text = textOf(x[0]);
      timeline.push(text);
      if (failOpEventInsert && text.startsWith('INSERT INTO op_events')) return orig(FAILING_INSERT);
      return orig(...x);
    };
    c.release = (e?: Error | boolean) => {
      c.query = orig;
      return origRelease(e);
    };
    return c;
  }) as any);
  restores.push(() => connectSpy.mockRestore());
}

async function newProject(): Promise<string> {
  const id = (await appDb.db.query('INSERT INTO projects (name) VALUES ($1) RETURNING id', [`${marker}-proj-${uniq()}`])).rows[0].id as string;
  projectIds.push(id);
  return id;
}

/** An open session for `actor` on connection `conn`. */
async function openSession(projectId: string, conn: string, actor: string): Promise<string> {
  const id = await tracker.SessionTracker.startSession(projectId, undefined, undefined, undefined, undefined, undefined, undefined, conn, actor);
  sessionIds.push(id);
  return id;
}

const callFor = (actor: string, conn: string) =>
  testCallContext(
    { requestId: `req-${randomUUID()}`, actor, declared: { connectionId: conn } },
    { status: 'resolved', id: instancePrincipalId, kind: 'service', handle: 'instance', role: 'service' }
  );

interface Who { actor: string; conn: string; projectId: string }
const newWho = (projectId: string): Who => ({ projectId, actor: `${marker}-actor-${uniq()}`, conn: `${marker}-conn-${uniq()}` });
const ctx = (w: Who, call: ReturnType<typeof callFor> | null) => ({ connectionId: w.conn, actor: w.actor, projectBinding: w.projectId, call: call ?? undefined });
const endCall = (w: Who, call: ReturnType<typeof callFor> | null = callFor(w.actor, w.conn)) =>
  (timeline = [], routes.routeExecutor('session_end', {}, ctx(w, call))) as Promise<any>;

const COUNTERS = 'tasks_created, tasks_updated, tasks_completed, contexts_created, input_tokens, output_tokens, total_tokens';
const counters = async (sid: string): Promise<Record<string, number>> =>
  Object.fromEntries(Object.entries((await appDb.db.query(`SELECT ${COUNTERS} FROM sessions WHERE id = $1`, [sid])).rows[0] as Record<string, unknown>).map(([k, v]) => [k, Number(v)]));
const sessionRow = async (sid: string) => (await appDb.db.query('SELECT status, ended_at, productivity_score FROM sessions WHERE id = $1', [sid])).rows[0];
const analyticsEnds = async (sid: string) =>
  (await appDb.db.query("SELECT event_id FROM analytics_events WHERE session_id = $1 AND event_type = 'session_end'", [sid])).rows;
const events = async (sid: string) =>
  (await appDb.db.query("SELECT * FROM op_events WHERE op_id = 'session_end' AND session_id = $1 ORDER BY seq", [sid])).rows;

beforeAll(async () => {
  vi.stubEnv('DATABASE_NAME', DB.name);
  vi.stubEnv('DATABASE_USER', DB.user);
  vi.stubEnv('DATABASE_PASSWORD', DB.password);
  vi.stubEnv('DATABASE_HOST', DB.host);
  vi.stubEnv('DATABASE_PORT', DB.port);
  appDb = await import('../config/database.js');
  guard = await import('../infra/db/poolScopeGuard.js');
  uow = await import('../services/sessionEndUow.js');
  const tracking = await import('../services/session/domain/tracking/index.js');
  trackers = { token: tracking.TokenTracker, ops: tracking.OperationTracker };
  routes = await import('../routes/index.js');
  tracker = await import('../services/session/SessionTracker.js');
  instancePrincipalId = (await appDb.db.query("SELECT id FROM principals WHERE kind = 'service' ORDER BY created_at LIMIT 1")).rows[0]?.id ?? TEST_PRINCIPAL_ID;
});

afterAll(async () => {
  try {
    await appDb.db.query('DELETE FROM op_events WHERE project_id = ANY($1::uuid[]) OR session_id = ANY($2::text[])', [projectIds, sessionIds]);
    await appDb.db.query('DELETE FROM analytics_events WHERE session_id = ANY($1::uuid[])', [sessionIds]);
    await appDb.db.query('DELETE FROM sessions WHERE project_id = ANY($1::uuid[])', [projectIds]);
    await appDb.db.query('DELETE FROM projects WHERE id = ANY($1::uuid[])', [projectIds]);
    await appDb.db.end();
  } finally {
    vi.unstubAllEnvs();
  }
});

beforeEach(() => {
  timeline = [];
  failOpEventInsert = false;
  installRecorders();
});
afterEach(() => {
  while (restores.length) restores.pop()!();
});

/** Put an un-flushed delta in the in-memory stores: 1 task created, 2 contexts, 100/50 tokens. */
function recordDelta(sid: string): void {
  trackers.ops.recordTaskCreated(sid);
  trackers.ops.recordContextCreated(sid);
  trackers.ops.recordContextCreated(sid);
  trackers.token.record(sid, 100, 50);
}

describe('session_end on the unit of work', () => {
  test('exactly one op_events row (success_status only); the session is ended with exactly one analytics session_end row; one transaction', async () => {
    const projectId = await newProject();
    const w = newWho(projectId);
    const sid = await openSession(projectId, w.conn, w.actor);
    const call = callFor(w.actor, w.conn);
    const res = await endCall(w, call);
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ action: 'ended', sessionId: sid });

    const row = await sessionRow(sid);
    expect(row.ended_at).not.toBeNull();
    expect(row.status).toBe('ended');
    expect(await analyticsEnds(sid)).toHaveLength(1);

    const ev = await events(sid);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({
      op_id: 'session_end', effect: 'write', outcome: 'ok', target_type: null, target_id: null, project_id: projectId,
      session_id: sid, principal_id: instancePrincipalId, request_id: call.requestId,
    });
    expect(ev[0].data).toEqual({ success_status: 'abandoned' });

    const iBegin = timeline.indexOf('BEGIN');
    const iFinish = timeline.findIndex((s) => /UPDATE sessions\s+SET status = 'ended'/.test(s));
    const iScore = timeline.findIndex((s) => s.startsWith('UPDATE sessions SET productivity_score'));
    const iAnalytics = timeline.findIndex((s) => /INSERT INTO analytics_events/.test(s));
    const iEv = timeline.findIndex((s) => s.startsWith('INSERT INTO op_events'));
    const iCommit = timeline.indexOf('COMMIT');
    expect(iBegin).toBeGreaterThanOrEqual(0);
    expect(iFinish).toBeGreaterThan(iBegin);
    expect(iScore).toBeGreaterThan(iFinish);
    expect(iAnalytics).toBeGreaterThan(iScore);
    expect(iEv).toBeGreaterThan(iAnalytics);
    expect(iCommit).toBeGreaterThan(iEv);
  });

  test('with no open session nothing is written and there is no event', async () => {
    const w = newWho(await newProject());
    const before = (await appDb.db.query('SELECT count(*)::int AS n FROM op_events WHERE actor = $1', [w.actor])).rows[0].n;
    const res = await endCall(w);
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ ok: true, action: 'noop', sessionId: null });
    expect((await appDb.db.query('SELECT count(*)::int AS n FROM op_events WHERE actor = $1', [w.actor])).rows[0].n).toBe(before);
    expect(timeline).not.toContain('COMMIT');
    expect(timeline.some((s) => /INSERT INTO analytics_events/.test(s))).toBe(false);
  });

  test('a forced op_events append failure leaves the session open, no analytics row, an error, and the delta persisted once', async () => {
    const projectId = await newProject();
    const w = newWho(projectId);
    const sid = await openSession(projectId, w.conn, w.actor);
    const pre = await counters(sid);
    recordDelta(sid);
    failOpEventInsert = true;
    const res = await endCall(w);
    expect(res.isError).toBe(true);
    expect(timeline).toContain('ROLLBACK');
    failOpEventInsert = false;

    expect((await sessionRow(sid)).ended_at).toBeNull();
    expect((await sessionRow(sid)).status).not.toBe('ended');
    expect(await analyticsEnds(sid)).toHaveLength(0);
    expect(await events(sid)).toHaveLength(0);
    const after = await counters(sid);
    expect(after).toEqual({
      ...pre,
      tasks_created: Number(pre.tasks_created) + 1,
      contexts_created: Number(pre.contexts_created) + 2,
      input_tokens: Number(pre.input_tokens) + 100,
      output_tokens: Number(pre.output_tokens) + 50,
      total_tokens: Number(pre.total_tokens) + 150,
    });

    // The retry ends the session and does not add the consumed delta a second time.
    const retry = await endCall(w);
    expect(retry.isError).toBeFalsy();
    expect((await sessionRow(sid)).ended_at).not.toBeNull();
    expect(await analyticsEnds(sid)).toHaveLength(1);
    expect(await events(sid)).toHaveLength(1);
    expect(await counters(sid)).toEqual(after);
  });

  test('the pool-inside-unit-of-work count for the call is 0', async () => {
    const projectId = await newProject();
    const w = newWho(projectId);
    const sid = await openSession(projectId, w.conn, w.actor);
    recordDelta(sid);
    const before = guard.poolInsideUnitOfWorkCount();
    expect((await endCall(w)).isError).toBeFalsy();
    expect(guard.poolInsideUnitOfWorkCount() - before).toBe(0);
  });

  test('a call with no CallContext is not run: 503 [PROJECT_ACCESS_UNCHECKED], the session stays open, nothing is written, the without-call counter does not move', async () => {
    const projectId = await newProject();
    const w = newWho(projectId);
    const sid = await openSession(projectId, w.conn, w.actor);
    const before = uow.sessionEndWithoutCallCount();
    const res = await endCall(w, null);
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toContain('[PROJECT_ACCESS_UNCHECKED]');
    expect((await sessionRow(sid)).ended_at).toBeNull();
    expect(await analyticsEnds(sid)).toHaveLength(0);
    expect(await events(sid)).toHaveLength(0);
    expect(uow.sessionEndWithoutCallCount() - before).toBe(0);
  });
});
