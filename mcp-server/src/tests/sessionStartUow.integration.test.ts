/**
 * session_start runs its create-or-resume, its details and its analytics row on the unit of work, strict, against
 * the RUN database (op_events exists). Driven through the real route (routeExecutor) with a CallContext, as
 * sessionEndUow.integration.test.ts does.
 *
 * To witness statement order and to force an op_events append failure, the test wraps the clients the process pool
 * hands out (a spy on `db.connect`). No production test seam exists. Every row assertion filters by this test's own
 * actors and sessions; the whole table is never counted.
 *
 * Needs DATABASE_NAME/USER/PASSWORD (+HOST/PORT) or SESSSTARTUOW_DB_*; no default (helpers/scratchTestDb.ts).
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { testCallContext, TEST_PRINCIPAL_ID } from './helpers/testCallContext.js';

const DB = requireScratchDb('SESSSTARTUOW');
const FAILING_INSERT = 'INSERT INTO op_events (op_id) VALUES (NULL)';

let appDb: typeof import('../config/database.js');
let routes: typeof import('../routes/index.js');
let tracker: typeof import('../services/session/SessionTracker.js');
let guard: typeof import('../infra/db/poolScopeGuard.js');
let config: typeof import('../config/sessionConfig.js');
let uow: typeof import('../services/sessionStartUow.js');
let instancePrincipalId: string;

const projectIds: string[] = [];
const sessionIds: string[] = [];
const actors: string[] = [];
let seq = 0;
/** A per-process unique suffix: no reliance on randomUUID, which the test setup may pin. */
const uniq = (): string => `${Date.now().toString(36)}${(seq += 1)}`;
const marker = `sessstartuow${uniq()}`;

let timeline: string[] = [];
let failOpEventInsert = false;
/** Holds the sessions INSERT this long, so two concurrent starts overlap deterministically instead of by luck. */
let delaySessionInsertMs = 0;
const restores: Array<() => void> = [];
let originalMode: import('../config/sessionConfig.js').ResolverMode;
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
      if (delaySessionInsertMs > 0 && /^\s*INSERT INTO sessions/.test(text)) await new Promise((r) => setTimeout(r, delaySessionInsertMs));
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

async function newProject(): Promise<{ id: string; name: string }> {
  const name = `${marker}-proj-${uniq()}`;
  const id = (await appDb.db.query('INSERT INTO projects (name) VALUES ($1) RETURNING id', [name])).rows[0].id as string;
  projectIds.push(id);
  return { id, name };
}

const callFor = (actor: string, conn: string) =>
  testCallContext(
    { requestId: `req-${randomUUID()}`, actor, declared: { connectionId: conn } },
    { status: 'resolved', id: instancePrincipalId, kind: 'service', handle: 'instance', role: 'service' }
  );

interface Who { actor: string; conn: string; projectId: string }
const newWho = (projectId: string): Who => {
  const w = { projectId, actor: `${marker}-actor-${uniq()}`, conn: `${marker}-conn-${uniq()}` };
  actors.push(w.actor);
  return w;
};
const ctx = (w: Who, call: ReturnType<typeof callFor> | null, conn = w.conn) =>
  ({ connectionId: conn, actor: w.actor, projectBinding: w.projectId, call: call ?? undefined });
const startCall = (w: Who, args: Record<string, unknown> = {}, call: ReturnType<typeof callFor> | null = callFor(w.actor, w.conn)) =>
  (timeline = [], routes.routeExecutor('session_start', args, ctx(w, call))) as Promise<any>;

/** An open session for `actor` on connection `conn`, made with no call (so no event). */
async function openSession(projectId: string, conn: string, actor: string): Promise<string> {
  const id = await tracker.SessionTracker.startSession(projectId, undefined, undefined, undefined, undefined, undefined, undefined, conn, actor);
  sessionIds.push(id);
  return id;
}
/** An open actor-keyed session (actor mode), made with no call. */
async function openActorSession(w: Who): Promise<string> {
  const id = await tracker.SessionTracker.ensureSessionForActor({ actor: w.actor, connectionId: w.conn, projectId: w.projectId, creationReason: 'automatic-write' });
  sessionIds.push(id);
  return id;
}
const track = (res: any): string => {
  const id = res.structuredContent.sessionId as string;
  sessionIds.push(id);
  if (res.structuredContent.endedSessionId) sessionIds.push(res.structuredContent.endedSessionId);
  return id;
};

const sessionRow = async (sid: string) => (await appDb.db.query('SELECT status, ended_at, title, session_goal, project_id FROM sessions WHERE id = $1', [sid])).rows[0];
const sessionsOf = async (actor: string) => (await appDb.db.query('SELECT id, ended_at FROM sessions WHERE actor = $1', [actor])).rows as Array<{ id: string; ended_at: Date | null }>;
const analyticsStarts = async (sid: string) =>
  (await appDb.db.query("SELECT event_id FROM analytics_events WHERE session_id = $1 AND event_type = 'session_start'", [sid])).rows;
const eventsOf = async (opId: string, actor: string) =>
  (await appDb.db.query('SELECT * FROM op_events WHERE op_id = $1 AND actor = $2 ORDER BY seq', [opId, actor])).rows;

beforeAll(async () => {
  vi.stubEnv('DATABASE_NAME', DB.name);
  vi.stubEnv('DATABASE_USER', DB.user);
  vi.stubEnv('DATABASE_PASSWORD', DB.password);
  vi.stubEnv('DATABASE_HOST', DB.host);
  vi.stubEnv('DATABASE_PORT', DB.port);
  appDb = await import('../config/database.js');
  guard = await import('../infra/db/poolScopeGuard.js');
  uow = await import('../services/sessionStartUow.js');
  config = await import('../config/sessionConfig.js');
  routes = await import('../routes/index.js');
  tracker = await import('../services/session/SessionTracker.js');
  originalMode = config.SESSION_CONFIG.resolverMode;
  instancePrincipalId = (await appDb.db.query("SELECT id FROM principals WHERE kind = 'service' ORDER BY created_at LIMIT 1")).rows[0]?.id ?? TEST_PRINCIPAL_ID;
});

afterAll(async () => {
  try {
    config.SESSION_CONFIG.resolverMode = originalMode;
    await appDb.db.query('DELETE FROM op_events WHERE project_id = ANY($1::uuid[]) OR actor = ANY($2::text[])', [projectIds, actors]);
    await appDb.db.query('DELETE FROM analytics_events WHERE session_id = ANY($1::uuid[]) OR project_id = ANY($2::uuid[])', [sessionIds, projectIds]);
    await appDb.db.query('DELETE FROM sessions WHERE project_id = ANY($1::uuid[]) OR actor = ANY($2::text[])', [projectIds, actors]);
    await appDb.db.query('DELETE FROM projects WHERE id = ANY($1::uuid[])', [projectIds]);
    await appDb.db.end();
  } finally {
    vi.unstubAllEnvs();
  }
});

beforeEach(() => {
  timeline = [];
  failOpEventInsert = false;
  delaySessionInsertMs = 0;
  installRecorders();
});
afterEach(() => {
  config.SESSION_CONFIG.resolverMode = originalMode;
  while (restores.length) restores.pop()!();
});

describe('session_start on the unit of work', () => {
  test('connection mode: a start that creates a session gives exactly one session_start row, the analytics row, in one transaction', async () => {
    const { id: projectId } = await newProject();
    const w = newWho(projectId);
    const call = callFor(w.actor, w.conn);
    const res = await startCall(w, { title: 'created title' }, call);
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ action: 'started', endedSessionId: null });
    const sid = track(res);

    expect((await sessionRow(sid)).title).toBe('created title');
    expect(await analyticsStarts(sid)).toHaveLength(1);
    const ev = await eventsOf('session_start', w.actor);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({
      op_id: 'session_start', effect: 'write', outcome: 'ok', target_type: null, target_id: null, project_id: projectId,
      session_id: sid, principal_id: instancePrincipalId, request_id: call.requestId,
    });
    expect(ev[0].data).toEqual({ outcome: 'created', ended_prior: 0 });

    const iBegin = timeline.indexOf('BEGIN');
    const iInsert = timeline.findIndex((s) => /INSERT INTO sessions/.test(s));
    const iAnalytics = timeline.findIndex((s) => /INSERT INTO analytics_events/.test(s));
    const iEv = timeline.findIndex((s) => s.startsWith('INSERT INTO op_events'));
    const iCommit = timeline.indexOf('COMMIT');
    expect(iBegin).toBeGreaterThanOrEqual(0);
    expect(iInsert).toBeGreaterThan(iBegin);
    expect(iAnalytics).toBeGreaterThan(iInsert);
    expect(iEv).toBeGreaterThan(iAnalytics);
    expect(iCommit).toBeGreaterThan(iEv);
    // One transaction: the only BEGIN and the only COMMIT of the start's own statements.
    expect(timeline.filter((s) => s === 'BEGIN')).toHaveLength(1);
    expect(timeline.filter((s) => s === 'COMMIT')).toHaveLength(1);
  });

  test('actor mode: a start that resumes an open session gives exactly one row (resumed), writes the details, no new analytics row', async () => {
    config.SESSION_CONFIG.resolverMode = 'actor';
    const { id: projectId } = await newProject();
    const w = newWho(projectId);
    const open = await openActorSession(w);
    const analyticsBefore = (await analyticsStarts(open)).length;
    const call = callFor(w.actor, w.conn);
    const res = await startCall(w, { title: 'resumed title', goal: 'resumed goal' }, call);
    expect(res.isError).toBeFalsy();
    expect(track(res)).toBe(open);

    const row = await sessionRow(open);
    expect(row).toMatchObject({ title: 'resumed title', session_goal: 'resumed goal', status: 'active' });
    expect((await analyticsStarts(open)).length).toBe(analyticsBefore);
    expect(await sessionsOf(w.actor)).toHaveLength(1);
    const ev = await eventsOf('session_start', w.actor);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ session_id: open, project_id: projectId, request_id: call.requestId });
    expect(ev[0].data).toEqual({ outcome: 'resumed', ended_prior: 0 });
  });

  test('actor mode: a start that creates gives one row (created) and one analytics row', async () => {
    config.SESSION_CONFIG.resolverMode = 'actor';
    const { id: projectId } = await newProject();
    const w = newWho(projectId);
    const res = await startCall(w, { title: 'fresh' });
    expect(res.isError).toBeFalsy();
    const sid = track(res);
    expect(await analyticsStarts(sid)).toHaveLength(1);
    expect((await sessionRow(sid)).title).toBe('fresh');
    const ev = await eventsOf('session_start', w.actor);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ session_id: sid });
    expect(ev[0].data).toEqual({ outcome: 'created', ended_prior: 0 });
  });

  test('a start that ends a prior session gives one session_end row for the prior and one session_start row, both with the call request_id (connection mode)', async () => {
    const { id: projectId } = await newProject();
    const w = newWho(projectId);
    const prior = await openSession(projectId, w.conn, w.actor);
    const call = callFor(w.actor, w.conn);
    const res = await startCall(w, {}, call);
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.endedSessionId).toBe(prior);
    const sid = track(res);
    expect(sid).not.toBe(prior);
    expect((await sessionRow(prior)).ended_at).not.toBeNull();

    const ends = await eventsOf('session_end', w.actor);
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ session_id: prior, request_id: call.requestId });
    const starts = await eventsOf('session_start', w.actor);
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ session_id: sid, request_id: call.requestId });
    expect(starts[0].data).toEqual({ outcome: 'created', ended_prior: 1 });
    expect(Number(ends[0].seq)).toBeLessThan(Number(starts[0].seq));
  });

  test('a start that ends a prior session of another project gives one session_end row and one session_start row (actor mode)', async () => {
    config.SESSION_CONFIG.resolverMode = 'actor';
    const a = await newProject();
    const b = await newProject();
    const w = newWho(a.id);
    const prior = await openActorSession(w);
    const call = callFor(w.actor, w.conn);
    const res = await startCall({ ...w, projectId: b.id }, { project: b.name }, call);
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.endedSessionId).toBe(prior);
    const sid = track(res);
    expect(sid).not.toBe(prior);
    expect((await sessionRow(sid)).project_id).toBe(b.id);

    const ends = await eventsOf('session_end', w.actor);
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ session_id: prior, request_id: call.requestId });
    const starts = await eventsOf('session_start', w.actor);
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ session_id: sid, request_id: call.requestId, project_id: b.id });
    expect(starts[0].data).toEqual({ outcome: 'created', ended_prior: 1 });
  });

  test('a forced op_events append failure on a creating start leaves no sessions row for the actor, no analytics row, and an error', async () => {
    for (const mode of ['legacy', 'actor'] as const) {
      config.SESSION_CONFIG.resolverMode = mode;
      const { id: projectId } = await newProject();
      const w = newWho(projectId);
      failOpEventInsert = true;
      const res = await startCall(w, { title: 'never' });
      expect(res.isError).toBe(true);
      expect(timeline).toContain('ROLLBACK');
      failOpEventInsert = false;

      expect(await sessionsOf(w.actor)).toHaveLength(0);
      expect((await appDb.db.query('SELECT count(*)::int AS n FROM analytics_events WHERE project_id = $1', [projectId])).rows[0].n).toBe(0);
      expect(await eventsOf('session_start', w.actor)).toHaveLength(0);
    }
  });

  test('a forced op_events append failure on a resuming start leaves the details and status unchanged, and an error', async () => {
    config.SESSION_CONFIG.resolverMode = 'actor';
    const { id: projectId } = await newProject();
    const w = newWho(projectId);
    const open = await openActorSession(w);
    await appDb.db.query("UPDATE sessions SET status = 'dormant', title = 'before' WHERE id = $1", [open]);
    failOpEventInsert = true;
    const res = await startCall(w, { title: 'after', goal: 'after goal' });
    expect(res.isError).toBe(true);
    failOpEventInsert = false;

    expect(await sessionRow(open)).toMatchObject({ title: 'before', session_goal: null, status: 'dormant' });
    expect(await eventsOf('session_start', w.actor)).toHaveLength(0);
    expect(await sessionsOf(w.actor)).toHaveLength(1);
  });

  test('two concurrent starts for one actor leave exactly one open session, and each call row names it', async () => {
    config.SESSION_CONFIG.resolverMode = 'actor';
    const { id: projectId } = await newProject();
    const w = newWho(projectId);
    const calls = [callFor(w.actor, `${w.conn}-1`), callFor(w.actor, `${w.conn}-2`)];
    delaySessionInsertMs = 150;
    const results = await Promise.all([
      routes.routeExecutor('session_start', {}, ctx(w, calls[0], `${w.conn}-1`)) as Promise<any>,
      routes.routeExecutor('session_start', {}, ctx(w, calls[1], `${w.conn}-2`)) as Promise<any>,
    ]);
    for (const r of results) expect(r.isError).toBeFalsy();
    const ids = results.map(track);
    expect(ids[0]).toBe(ids[1]);

    const open = (await sessionsOf(w.actor)).filter((s) => s.ended_at === null);
    expect(open).toHaveLength(1);
    expect(open[0].id).toBe(ids[0]);
    const ev = await eventsOf('session_start', w.actor);
    expect(ev).toHaveLength(2);
    expect(ev.map((e) => e.session_id)).toEqual([ids[0], ids[0]]);
    expect(ev.map((e) => e.request_id).sort()).toEqual(calls.map((c) => c.requestId).sort());
    expect(ev.map((e) => e.data.outcome).sort()).toEqual(['created', 'resumed']);
    expect(await analyticsStarts(ids[0])).toHaveLength(1);
  });

  test('the pool-inside-unit-of-work count of the session_start unit is 0 (creating and resuming, both modes)', async () => {
    const before = guard.poolInsideUnitOfWorkCount();
    for (const mode of ['legacy', 'actor'] as const) {
      config.SESSION_CONFIG.resolverMode = mode;
      const { id: projectId } = await newProject();
      const w = newWho(projectId);
      track(await startCall(w, { title: 't' }));
      track(await startCall(w, { title: 't2' }));
    }
    expect(guard.poolInsideUnitOfWorkCount() - before).toBe(0);
  });

  test('a call with no CallContext is not run: 503 [PROJECT_ACCESS_UNCHECKED], no session starts, nothing is written, the without-call counter does not move', async () => {
    const { id: projectId } = await newProject();
    const w = newWho(projectId);
    const before = uow.sessionStartWithoutCallCount();
    const res = await startCall(w, {}, null);
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toContain('[PROJECT_ACCESS_UNCHECKED]');
    expect(JSON.stringify(res)).not.toMatch(/sessionId/);
    expect(await eventsOf('session_start', w.actor)).toHaveLength(0);
    expect(uow.sessionStartWithoutCallCount() - before).toBe(0);
  });
});
