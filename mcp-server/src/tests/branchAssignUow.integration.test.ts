/**
 * branch_assign and branch_unassign run on the unit of work, strict, against the RUN database
 * (op_events exists). Each call goes through the real branch route handler with a CallContext.
 *
 * To force an op_events append failure the test wraps the clients the process pool hands out (a
 * spy on `db.connect`); no production test seam exists. Every row assertion filters by this
 * test's own project or record ids.
 *
 * Needs DATABASE_NAME/USER/PASSWORD (+HOST/PORT) or BAUOW_DB_*; no default (helpers/scratchTestDb.ts).
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { testCallContext, TEST_PRINCIPAL_ID } from './helpers/testCallContext.js';

const DB = requireScratchDb('BAUOW');
const FAILING_INSERT = 'INSERT INTO op_events (op_id) VALUES (NULL)';
const REASON_TEXT = 'secret-reason-text-do-not-log';

let appDb: typeof import('../config/database.js');
let branchMod: typeof import('../routes/branch.routes.js');
let guard: typeof import('../infra/db/poolScopeGuard.js');
let uow: typeof import('../services/branchMembershipUow.js');
let projectId: string;

const marker = `bauow-${randomUUID()}`;
let timeline: string[] = [];
let failOpEventInsert = false;
const restores: Array<() => void> = [];
const textOf = (a: unknown): string => String(typeof a === 'string' ? a : (a as { text: string }).text);

function installRecorder(): void {
  const origConnect = appDb.db.connect.bind(appDb.db) as unknown as () => Promise<any>;
  const spy = vi.spyOn(appDb.db as any, 'connect').mockImplementation((async (...a: unknown[]) => {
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
  restores.push(() => spy.mockRestore());
}

const call = () =>
  testCallContext(
    { requestId: `req-${randomUUID()}`, actor: 'declared-actor', declared: { connectionId: 'conn-bauow' } },
    { status: 'resolved', id: TEST_PRINCIPAL_ID, kind: 'service', handle: 'instance', role: 'service' }
  );

async function seedContext(): Promise<string> {
  return (
    await appDb.db.query(
      `INSERT INTO contexts (project_id, content, context_type) VALUES ($1, $2, 'completion') RETURNING id`,
      [projectId, `${marker} context`]
    )
  ).rows[0].id;
}

const assign = (id: string, spine: string, withCall = true, extra: Record<string, unknown> = {}) =>
  branchMod.branchRoutes.handleAssign(
    { id, spine, projectId, ...extra },
    { connectionId: 'conn-bauow', call: withCall ? call() : undefined } as any
  );
const unassign = (id: string, withCall = true, extra: Record<string, unknown> = {}) =>
  branchMod.branchRoutes.handleUnassign(
    { id, projectId, ...extra },
    { connectionId: 'conn-bauow', call: withCall ? call() : undefined } as any
  );

const memberRows = async (id: string) =>
  (await appDb.db.query('SELECT * FROM branch_memberships WHERE record_id = $1', [id])).rows;
const moveRows = async (id: string) =>
  (await appDb.db.query('SELECT * FROM branch_membership_moves WHERE record_id = $1 ORDER BY moved_at, id', [id])).rows;
const eventsFor = async (id: string) =>
  (await appDb.db.query('SELECT * FROM op_events WHERE project_id = $1 AND target_id = $2 ORDER BY seq', [projectId, id])).rows;
const allProjectEvents = async () =>
  (await appDb.db.query('SELECT * FROM op_events WHERE project_id = $1', [projectId])).rows;

beforeAll(async () => {
  vi.stubEnv('DATABASE_NAME', DB.name);
  vi.stubEnv('DATABASE_USER', DB.user);
  vi.stubEnv('DATABASE_PASSWORD', DB.password);
  vi.stubEnv('DATABASE_HOST', DB.host);
  vi.stubEnv('DATABASE_PORT', DB.port);
  appDb = await import('../config/database.js');
  guard = await import('../infra/db/poolScopeGuard.js');
  uow = await import('../services/branchMembershipUow.js');
  branchMod = await import('../routes/branch.routes.js');
  projectId = (await appDb.db.query('INSERT INTO projects (name) VALUES ($1) RETURNING id', [`bauow-proj-${randomUUID()}`])).rows[0].id;
});

afterAll(async () => {
  try {
    await appDb.db.query('DELETE FROM op_events WHERE project_id = $1', [projectId]);
    await appDb.db.query('DELETE FROM branch_membership_moves WHERE project_id = $1', [projectId]);
    await appDb.db.query('DELETE FROM branch_memberships WHERE project_id = $1', [projectId]);
    await appDb.db.query('DELETE FROM contexts WHERE project_id = $1', [projectId]);
    await appDb.db.query('DELETE FROM projects WHERE id = $1', [projectId]);
    await appDb.db.end();
  } finally {
    vi.unstubAllEnvs();
  }
});

beforeEach(() => {
  timeline = [];
  failOpEventInsert = false;
  installRecorder();
});
afterEach(() => {
  while (restores.length) restores.pop()!();
});

describe('branch_assign', () => {
  test('a first assign: one membership, one move row, exactly one event naming the member; no reason text; pool count 0', async () => {
    const m = await seedContext();
    const s1 = await seedContext();
    const poolBefore = guard.poolInsideUnitOfWorkCount();
    const res = await assign(m, s1, true, { reason: REASON_TEXT });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ ok: true, action: 'assigned' });
    expect(await memberRows(m)).toHaveLength(1);
    const moves = await moveRows(m);
    expect(moves).toHaveLength(1);
    expect(moves[0]).toMatchObject({ from_spine_id: null, to_spine_id: s1, reason: REASON_TEXT });
    const events = await eventsFor(m);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op_id: 'branch_assign',
      effect: 'write',
      outcome: 'ok',
      target_type: 'context',
      target_id: m,
      project_id: projectId,
      principal_id: TEST_PRINCIPAL_ID,
      actor: 'declared-actor',
      entry: 'mcp',
    });
    expect(events[0].data).toEqual({ spine_id: s1, from_spine_id: null, outcome: 'assigned' });
    expect(JSON.stringify(events[0])).not.toContain(REASON_TEXT);
    // ONE transaction: BEGIN, writes, op_events INSERT, COMMIT
    expect(timeline.filter((s) => s === 'BEGIN')).toHaveLength(1);
    const iEv = timeline.findIndex((s) => s.startsWith('INSERT INTO op_events'));
    expect(iEv).toBeGreaterThan(timeline.findIndex((s) => /insert into "?branch_membership_moves"?/i.test(s)));
    expect(timeline.indexOf('COMMIT')).toBeGreaterThan(iEv);
    expect(guard.poolInsideUnitOfWorkCount() - poolBefore).toBe(0);
  });

  test('a re-assign to another spine: one more event (moved, from_spine_id the old spine) and one more move row', async () => {
    const m = await seedContext();
    const s1 = await seedContext();
    const s2 = await seedContext();
    await assign(m, s1);
    const poolBefore = guard.poolInsideUnitOfWorkCount();
    const res = await assign(m, s2);
    expect(res.structuredContent).toMatchObject({ ok: true, action: 'moved' });
    expect((await memberRows(m))[0].spine_id).toBe(s2);
    expect(await moveRows(m)).toHaveLength(2);
    const events = await eventsFor(m);
    expect(events).toHaveLength(2);
    expect(events[1].op_id).toBe('branch_assign');
    expect(events[1].data).toEqual({ spine_id: s2, from_spine_id: s1, outcome: 'moved' });
    expect(guard.poolInsideUnitOfWorkCount() - poolBefore).toBe(0);
  });

  test('assigning to the spine it already has, and assigning a record to itself, write no change, no move row and no event', async () => {
    const m = await seedContext();
    const s1 = await seedContext();
    await assign(m, s1);
    const beforeEvents = (await allProjectEvents()).length;
    const same = await assign(m, s1);
    expect(same.structuredContent).toMatchObject({ ok: true, action: 'unchanged' });
    expect(await moveRows(m)).toHaveLength(1);
    expect((await memberRows(m))[0].spine_id).toBe(s1);
    const self = await assign(s1, s1);
    expect(self.isError).toBe(true);
    expect(await memberRows(s1)).toHaveLength(0);
    expect(await moveRows(s1)).toHaveLength(0);
    expect((await allProjectEvents()).length).toBe(beforeEvents);
  });

  test('a forced append failure on a first assign leaves no membership and no move row, and the call errors', async () => {
    const m = await seedContext();
    const s1 = await seedContext();
    failOpEventInsert = true;
    const res = await assign(m, s1);
    expect(res.isError).toBe(true);
    expect(await memberRows(m)).toHaveLength(0);
    expect(await moveRows(m)).toHaveLength(0);
    expect(await eventsFor(m)).toHaveLength(0);
    expect(timeline).toContain('ROLLBACK');
    expect(timeline).not.toContain('COMMIT');
  });

  test('a forced append failure on a move leaves the old spine and no new move row', async () => {
    const m = await seedContext();
    const s1 = await seedContext();
    const s2 = await seedContext();
    await assign(m, s1);
    failOpEventInsert = true;
    const res = await assign(m, s2);
    expect(res.isError).toBe(true);
    expect((await memberRows(m))[0].spine_id).toBe(s1);
    expect(await moveRows(m)).toHaveLength(1);
    expect(await eventsFor(m)).toHaveLength(1);
  });

  test('a call with no CallContext still writes, writes no event, and moves the without-call counter by 1', async () => {
    const m = await seedContext();
    const s1 = await seedContext();
    const before = uow.branchMembershipWithoutCallCount();
    const res = await assign(m, s1, false);
    expect(res.isError).toBeFalsy();
    expect(await memberRows(m)).toHaveLength(1);
    expect(await moveRows(m)).toHaveLength(1);
    expect(await eventsFor(m)).toHaveLength(0);
    expect(uow.branchMembershipWithoutCallCount()).toBe(before + 1);
  });
});

describe('branch_unassign', () => {
  test('a member: one event (previous_spine_id), one move row with to_spine_id null, the membership gone; pool count 0', async () => {
    const m = await seedContext();
    const s1 = await seedContext();
    await assign(m, s1);
    const poolBefore = guard.poolInsideUnitOfWorkCount();
    const res = await unassign(m, true, { reason: REASON_TEXT });
    expect(res.structuredContent).toMatchObject({ ok: true, action: 'unassigned' });
    expect(await memberRows(m)).toHaveLength(0);
    const moves = await moveRows(m);
    expect(moves).toHaveLength(2);
    expect(moves[1]).toMatchObject({ from_spine_id: s1, to_spine_id: null });
    const events = (await eventsFor(m)).filter((e: any) => e.op_id === 'branch_unassign');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ target_type: 'context', target_id: m, project_id: projectId, outcome: 'ok' });
    expect(events[0].data).toEqual({ previous_spine_id: s1 });
    expect(JSON.stringify(events[0])).not.toContain(REASON_TEXT);
    expect(guard.poolInsideUnitOfWorkCount() - poolBefore).toBe(0);
  });

  test('a non-member writes nothing and no event', async () => {
    const m = await seedContext();
    const before = (await allProjectEvents()).length;
    const res = await unassign(m);
    expect(res.structuredContent).toMatchObject({ ok: true, action: 'absent' });
    expect(await moveRows(m)).toHaveLength(0);
    expect((await allProjectEvents()).length).toBe(before);
  });

  test('a forced append failure leaves the membership and the move log exactly as before', async () => {
    const m = await seedContext();
    const s1 = await seedContext();
    await assign(m, s1);
    failOpEventInsert = true;
    const res = await unassign(m);
    expect(res.isError).toBe(true);
    expect(await memberRows(m)).toHaveLength(1);
    expect((await memberRows(m))[0].spine_id).toBe(s1);
    expect(await moveRows(m)).toHaveLength(1);
    expect(await eventsFor(m)).toHaveLength(1);
  });

  test('a call with no CallContext still removes, writes no event, and moves the without-call counter by 1', async () => {
    const m = await seedContext();
    const s1 = await seedContext();
    await assign(m, s1, false);
    const before = uow.branchMembershipWithoutCallCount();
    const res = await unassign(m, false);
    expect(res.isError).toBeFalsy();
    expect(await memberRows(m)).toHaveLength(0);
    expect(await moveRows(m)).toHaveLength(2);
    expect(await eventsFor(m)).toHaveLength(0);
    expect(uow.branchMembershipWithoutCallCount()).toBe(before + 1);
  });
});
