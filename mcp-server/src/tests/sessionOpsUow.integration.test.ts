/**
 * session_activity and session_pin run on the unit of work, strict, against the RUN database (op_events exists).
 * Driven through the real route (routeExecutor) with a CallContext, as contextUpdateUow.integration.test.ts does.
 *
 * To witness statement order and to force an op_events append failure, the test wraps the clients the process pool
 * hands out (a spy on `db.connect`). No production test seam exists. Every row assertion filters by this test's own
 * sessions; the whole table is never counted.
 *
 * Needs DATABASE_NAME/USER/PASSWORD (+HOST/PORT) or SESSOPSUOW_DB_*; no default (helpers/scratchTestDb.ts).
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { testCallContext, TEST_PRINCIPAL_ID } from './helpers/testCallContext.js';

const DB = requireScratchDb('SESSOPSUOW');
const FAILING_INSERT = 'INSERT INTO op_events (op_id) VALUES (NULL)';

let appDb: typeof import('../config/database.js');
let routes: typeof import('../routes/index.js');
let tracker: typeof import('../services/session/SessionTracker.js');
let guard: typeof import('../infra/db/poolScopeGuard.js');
let uow: typeof import('../services/sessionOpsUow.js');
let instancePrincipalId: string;

const projectIds: string[] = [];
const sessionIds: string[] = [];
let seq = 0;
/** A per-process unique suffix: no reliance on randomUUID, which the test setup may pin. */
const uniq = (): string => `${Date.now().toString(36)}${(seq += 1)}`;
const marker = `sessopsuow${uniq()}`;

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
const act = (w: Who, args: Record<string, unknown>, call: ReturnType<typeof callFor> | null = callFor(w.actor, w.conn)) =>
  (timeline = [], routes.routeExecutor('session_activity', { kind: 'note', detail: `${marker} secret-detail`, ...args }, ctx(w, call))) as Promise<any>;
const pin = (w: Who, args: Record<string, unknown>, call: ReturnType<typeof callFor> | null = callFor(w.actor, w.conn)) =>
  (timeline = [], routes.routeExecutor('session_pin', args, ctx(w, call))) as Promise<any>;

const activityRows = async (sid: string) => (await appDb.db.query('SELECT id, activity_type FROM session_activities WHERE session_id = $1 ORDER BY id', [sid])).rows;
const activityCount = async (sid: string) => (await appDb.db.query('SELECT activity_count FROM sessions WHERE id = $1', [sid])).rows[0].activity_count as number;
const pinRows = async (actor: string) => (await appDb.db.query('SELECT session_id FROM session_pins WHERE actor = $1', [actor])).rows;
const events = async (opId: string, sid: string) =>
  (await appDb.db.query('SELECT * FROM op_events WHERE op_id = $1 AND (session_id = $2 OR data->>\'session_id\' = $2) ORDER BY seq', [opId, sid])).rows;
const normActor = (a: string) => a.trim().toLowerCase();

beforeAll(async () => {
  vi.stubEnv('DATABASE_NAME', DB.name);
  vi.stubEnv('DATABASE_USER', DB.user);
  vi.stubEnv('DATABASE_PASSWORD', DB.password);
  vi.stubEnv('DATABASE_HOST', DB.host);
  vi.stubEnv('DATABASE_PORT', DB.port);
  appDb = await import('../config/database.js');
  guard = await import('../infra/db/poolScopeGuard.js');
  uow = await import('../services/sessionOpsUow.js');
  routes = await import('../routes/index.js');
  tracker = await import('../services/session/SessionTracker.js');
  instancePrincipalId = (await appDb.db.query("SELECT id FROM principals WHERE kind = 'service' ORDER BY created_at LIMIT 1")).rows[0]?.id ?? TEST_PRINCIPAL_ID;
});

afterAll(async () => {
  try {
    await appDb.db.query('DELETE FROM op_events WHERE project_id = ANY($1::uuid[]) OR session_id = ANY($2::text[])', [projectIds, sessionIds]);
    await appDb.db.query('DELETE FROM session_pins WHERE session_id = ANY($1::uuid[])', [sessionIds]);
    await appDb.db.query('DELETE FROM session_activities WHERE session_id = ANY($1::uuid[])', [sessionIds]);
    await appDb.db.query('DELETE FROM tasks WHERE project_id = ANY($1::uuid[])', [projectIds]);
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

describe('session_activity on the unit of work', () => {
  test('exactly one op_events row: kind and activity id only, no detail; the count moves by exactly 1', async () => {
    const projectId = await newProject();
    const w = newWho(projectId);
    const sid = await openSession(projectId, w.conn, w.actor);
    const countBefore = await activityCount(sid);
    const call = callFor(w.actor, w.conn);
    const res = await act(w, { kind: 'note' }, call); 
    expect(res.isError).toBeFalsy();
    const rows = await activityRows(sid);
    expect(rows).toHaveLength(1);
    expect(await activityCount(sid)).toBe(countBefore + 1);

    const ev = await events('session_activity', sid);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({
      op_id: 'session_activity', effect: 'write', outcome: 'ok', target_type: null, target_id: null, project_id: projectId,
      session_id: sid, principal_id: instancePrincipalId, request_id: call.requestId,
    });
    expect(ev[0].data).toEqual({ kind: 'note', activity_id: rows[0].id });
    expect(JSON.stringify(ev[0])).not.toContain('secret-detail');

    const iBegin = timeline.indexOf('BEGIN');
    const iRow = timeline.findIndex((s) => s.startsWith('INSERT INTO session_activities'));
    const iCount = timeline.findIndex((s) => /UPDATE sessions\s+SET activity_count/.test(s));
    const iEv = timeline.findIndex((s) => s.startsWith('INSERT INTO op_events'));
    const iCommit = timeline.indexOf('COMMIT');
    expect(iBegin).toBeGreaterThanOrEqual(0);
    expect(iRow).toBeGreaterThan(iBegin);
    expect(iCount).toBeGreaterThan(iRow);
    expect(iEv).toBeGreaterThan(iCount);
    expect(iCommit).toBeGreaterThan(iEv);
  });

  test('a refused activity (no open session) writes no row and no event', async () => {
    const w = newWho(await newProject());
    const before = (await appDb.db.query('SELECT count(*)::int AS n FROM op_events WHERE actor = $1', [w.actor])).rows[0].n;
    const res = await act(w, {});
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({ ok: false, error: 'no_open_session' });
    expect((await appDb.db.query('SELECT count(*)::int AS n FROM op_events WHERE actor = $1', [w.actor])).rows[0].n).toBe(before);
    expect(timeline).not.toContain('COMMIT');
  });

  test('a refused activity (ended session) writes no row and no event', async () => {
    const projectId = await newProject();
    const w = newWho(projectId);
    const sid = await openSession(projectId, w.conn, w.actor);
    await appDb.db.query('UPDATE sessions SET ended_at = now() WHERE id = $1', [sid]);
    const res = await act(w, {});
    expect(res.isError).toBe(true);
    expect(await activityRows(sid)).toHaveLength(0);
    expect(await events('session_activity', sid)).toHaveLength(0);
    expect(timeline).not.toContain('COMMIT');
  });

  test('a refused activity (unknown task) writes no row and no event', async () => {
    const projectId = await newProject();
    const w = newWho(projectId);
    const sid = await openSession(projectId, w.conn, w.actor);
    const res = await act(w, { taskId: randomUUID() });
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({ ok: false, error: 'task_not_found' });
    expect(await activityRows(sid)).toHaveLength(0);
    expect(await activityCount(sid)).toBe(0);
    expect(await events('session_activity', sid)).toHaveLength(0);
    expect(timeline).not.toContain('COMMIT');
  });

  test('a refused activity (unknown short task id) writes no row and no event', async () => {
    const projectId = await newProject();
    const w = newWho(projectId);
    const sid = await openSession(projectId, w.conn, w.actor);
    const res = await act(w, { taskId: 'deadbeef' });
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({ ok: false, error: 'task_not_found' });
    expect(await activityRows(sid)).toHaveLength(0);
    expect(await activityCount(sid)).toBe(0);
    expect(await events('session_activity', sid)).toHaveLength(0);
    expect(timeline).not.toContain('COMMIT');
  });

  test('a forced op_events append failure leaves session_activities and the count as before, and the call errors', async () => {
    const projectId = await newProject();
    const w = newWho(projectId);
    const sid = await openSession(projectId, w.conn, w.actor);
    expect((await act(w, {})).isError).toBeFalsy();
    const rowsBefore = await activityRows(sid);
    const countBefore = await activityCount(sid);
    failOpEventInsert = true;
    const res = await act(w, {});
    expect(res.isError).toBe(true);
    expect(await activityRows(sid)).toEqual(rowsBefore);
    expect(await activityCount(sid)).toBe(countBefore);
    expect(await events('session_activity', sid)).toHaveLength(1);
    expect(timeline).toContain('ROLLBACK');
  });

  test('the pool-inside-unit-of-work count for the call is 0', async () => {
    const projectId = await newProject();
    const w = newWho(projectId);
    await openSession(projectId, w.conn, w.actor);
    const before = guard.poolInsideUnitOfWorkCount();
    expect((await act(w, {})).isError).toBeFalsy();
    expect(guard.poolInsideUnitOfWorkCount() - before).toBe(0);
  });

  test('a call with no CallContext is not run: 503 [PROJECT_ACCESS_UNCHECKED], nothing is written, the without-call counter does not move', async () => {
    const projectId = await newProject();
    const w = newWho(projectId);
    const sid = await openSession(projectId, w.conn, w.actor);
    const before = uow.sessionOpWithoutCallCount('session_activity');
    const res = await act(w, {}, null);
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toContain('[PROJECT_ACCESS_UNCHECKED]');
    expect(await activityRows(sid)).toHaveLength(0);
    expect(await activityCount(sid)).toBe(0);
    expect(await events('session_activity', sid)).toHaveLength(0);
    expect(uow.sessionOpWithoutCallCount('session_activity') - before).toBe(0);
  });
});

describe('session_pin on the unit of work', () => {
  test('set gives exactly one op_events row naming only pinned=true and the session id; clear gives exactly one with pinned=false', async () => {
    const projectId = await newProject();
    const w = newWho(projectId);
    const sid = await openSession(projectId, w.conn, w.actor);
    const call = callFor(w.actor, w.conn);
    const res = await pin(w, { action: 'set', sessionId: sid }, call);
    expect(res.isError).toBeFalsy();
    expect(await pinRows(normActor(w.actor))).toEqual([{ session_id: sid }]);
    let ev = await events('session_pin', sid);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ op_id: 'session_pin', effect: 'write', outcome: 'ok', target_type: null, target_id: null, request_id: call.requestId });
    expect(ev[0].data).toEqual({ pinned: true, session_id: sid });

    const iBegin = timeline.indexOf('BEGIN');
    const iRow = timeline.findIndex((s) => s.startsWith('INSERT INTO session_pins'));
    const iEv = timeline.findIndex((s) => s.startsWith('INSERT INTO op_events'));
    const iCommit = timeline.indexOf('COMMIT');
    expect(iRow).toBeGreaterThan(iBegin);
    expect(iEv).toBeGreaterThan(iRow);
    expect(iCommit).toBeGreaterThan(iEv);

    const cleared = await pin(w, { action: 'clear' });
    expect(cleared.isError).toBeFalsy();
    expect(cleared.structuredContent).toMatchObject({ ok: true, removed: true });
    expect(await pinRows(normActor(w.actor))).toHaveLength(0);
    ev = await events('session_pin', sid);
    expect(ev).toHaveLength(2);
    expect(ev[1].data).toEqual({ pinned: false, session_id: sid });
  });

  test('clearing with no pin writes no row change and no event, and answers as today', async () => {
    const w = newWho(await newProject());
    const before = (await appDb.db.query('SELECT count(*)::int AS n FROM op_events WHERE actor = $1', [w.actor])).rows[0].n;
    const res = await pin(w, { action: 'clear' });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ ok: true, action: 'clear', removed: false });
    expect((await appDb.db.query('SELECT count(*)::int AS n FROM op_events WHERE actor = $1', [w.actor])).rows[0].n).toBe(before);
    expect(timeline).not.toContain('COMMIT');
  });

  test('a forced op_events append failure leaves session_pins as before on set and on clear, and the call errors', async () => {
    const projectId = await newProject();
    const w = newWho(projectId);
    const s1 = await openSession(projectId, w.conn, w.actor);
    const s2 = await openSession(projectId, `${w.conn}-2`, `${w.actor}-2`);
    // set with nothing pinned: no pin appears
    failOpEventInsert = true;
    let res = await pin(w, { action: 'set', sessionId: s1 });
    expect(res.isError).toBe(true);
    expect(await pinRows(normActor(w.actor))).toHaveLength(0);
    // set over an existing pin: the old pin stays
    failOpEventInsert = false;
    expect((await pin(w, { action: 'set', sessionId: s1 })).isError).toBeFalsy();
    failOpEventInsert = true;
    res = await pin(w, { action: 'set', sessionId: s2 });
    expect(res.isError).toBe(true);
    expect(await pinRows(normActor(w.actor))).toEqual([{ session_id: s1 }]);
    // clear: the pin stays
    res = await pin(w, { action: 'clear' });
    expect(res.isError).toBe(true);
    expect(await pinRows(normActor(w.actor))).toEqual([{ session_id: s1 }]);
    expect(timeline).toContain('ROLLBACK');
    failOpEventInsert = false;
    expect(await events('session_pin', s2)).toHaveLength(0);
    expect(await events('session_pin', s1)).toHaveLength(1);
  });

  test('the pool-inside-unit-of-work count for set and clear is 0', async () => {
    const projectId = await newProject();
    const w = newWho(projectId);
    const sid = await openSession(projectId, w.conn, w.actor);
    const before = guard.poolInsideUnitOfWorkCount();
    expect((await pin(w, { action: 'set', sessionId: sid })).isError).toBeFalsy();
    expect((await pin(w, { action: 'clear' })).isError).toBeFalsy();
    expect(guard.poolInsideUnitOfWorkCount() - before).toBe(0);
  });

  test('a call with no CallContext is not run: 503 [PROJECT_ACCESS_UNCHECKED], nothing is pinned, the without-call counter does not move', async () => {
    const projectId = await newProject();
    const w = newWho(projectId);
    const sid = await openSession(projectId, w.conn, w.actor);
    const before = uow.sessionOpWithoutCallCount('session_pin');
    const res = await pin(w, { action: 'set', sessionId: sid }, null);
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toContain('[PROJECT_ACCESS_UNCHECKED]');
    expect(await pinRows(normActor(w.actor))).toEqual([]);
    expect(await events('session_pin', sid)).toHaveLength(0);
    expect(uow.sessionOpWithoutCallCount('session_pin') - before).toBe(0);
  });
});
