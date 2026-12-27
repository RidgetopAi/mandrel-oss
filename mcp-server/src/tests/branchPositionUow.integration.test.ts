/**
 * branch_open, branch_close and the thread_set / thread_clear aliases run on the unit of work,
 * strict, against the RUN database (op_events exists). Each call goes through the real route
 * handler with a CallContext.
 *
 * To force an op_events append failure, and to force a name claim to lose its race, the test wraps
 * the clients the process pool hands out (a spy on `db.connect`); no production test seam exists.
 * Every row assertion filters by the project of the case.
 *
 * Needs DATABASE_NAME/USER/PASSWORD (+HOST/PORT) or BPUOW_DB_*; no default (helpers/scratchTestDb.ts).
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { testCallContext, TEST_PRINCIPAL_ID } from './helpers/testCallContext.js';
import { zeroEmbedding } from './helpers/embedGeometry.js';

vi.mock('../services/embedding.js', () => ({
  embeddingService: {
    generateEmbedding: vi.fn(async () => ({ embedding: zeroEmbedding(), model: 'stub' })),
  },
}));

const DB = requireScratchDb('BPUOW');
const FAILING_INSERT = 'INSERT INTO op_events (op_id) VALUES (NULL)';

let appDb: typeof import('../config/database.js');
let branchMod: typeof import('../routes/branch.routes.js');
let threadMod: typeof import('../routes/thread.routes.js');
let guard: typeof import('../infra/db/poolScopeGuard.js');
let uow: typeof import('../services/branchPositionUow.js');

const projectIds: string[] = [];
let projectId: string;
let conn: string;
let timeline: string[] = [];
let failOpEventInsert = false;
/** When set, the first INSERT INTO branch_names on a unit connection is preceded by a committed rival claim. */
let rival: { name: string; spineId: string } | null = null;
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
      if (rival && /insert into "?branch_names"?/i.test(text)) {
        const r = rival;
        rival = null;
        await appDb.db.query(
          `INSERT INTO branch_names (project_id, name, spine_id, spine_type) VALUES ($1, $2, $3, 'context')`,
          [projectId, r.name, r.spineId]
        );
      }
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
    { requestId: `req-${randomUUID()}`, actor: 'declared-actor', declared: { connectionId: conn } },
    { status: 'resolved', id: TEST_PRINCIPAL_ID, kind: 'service', handle: 'instance', role: 'service' }
  );
const ctx = (withCall: boolean) => ({ connectionId: conn, call: withCall ? call() : undefined }) as any;

/** A branch name the rule accepts and no other case uses: letters only. */
const freshName = () =>
  `mandrel-${randomUUID().replace(/-/g, '').slice(0, 10).replace(/[0-9]/g, (d) => 'ghijklmnop'[Number(d)])}`;

const open = (args: Record<string, unknown>, withCall = true) =>
  branchMod.branchRoutes.handleOpen({ projectId, ...args }, ctx(withCall));
const close = (withCall = true) => branchMod.branchRoutes.handleClose({ projectId }, ctx(withCall));
const threadSet = (args: Record<string, unknown>, withCall = true) =>
  threadMod.threadRoutes.handleSet({ projectId, ...args }, ctx(withCall));
const threadClear = (withCall = true) => threadMod.threadRoutes.handleClear({ projectId }, ctx(withCall));

async function seedContext(): Promise<string> {
  return (
    await appDb.db.query(
      `INSERT INTO contexts (project_id, content, context_type) VALUES ($1, $2, 'completion') RETURNING id`,
      [projectId, `bpuow context ${randomUUID()}`]
    )
  ).rows[0].id;
}
async function seedTask(): Promise<string> {
  return (
    await appDb.db.query(`INSERT INTO tasks (project_id, title) VALUES ($1, $2) RETURNING id`, [
      projectId,
      `bpuow task ${randomUUID()}`,
    ])
  ).rows[0].id;
}

const positions = async () => (await appDb.db.query('SELECT * FROM branch_positions WHERE project_id = $1', [projectId])).rows;
const names = async () => (await appDb.db.query('SELECT * FROM branch_names WHERE project_id = $1 ORDER BY name', [projectId])).rows;
const events = async (op?: string) =>
  (
    await appDb.db.query('SELECT * FROM op_events WHERE project_id = $1 ORDER BY seq', [projectId])
  ).rows.filter((e: any) => !op || e.op_id === op);

beforeAll(async () => {
  vi.stubEnv('DATABASE_NAME', DB.name);
  vi.stubEnv('DATABASE_USER', DB.user);
  vi.stubEnv('DATABASE_PASSWORD', DB.password);
  vi.stubEnv('DATABASE_HOST', DB.host);
  vi.stubEnv('DATABASE_PORT', DB.port);
  appDb = await import('../config/database.js');
  guard = await import('../infra/db/poolScopeGuard.js');
  uow = await import('../services/branchPositionUow.js');
  branchMod = await import('../routes/branch.routes.js');
  threadMod = await import('../routes/thread.routes.js');
});

afterAll(async () => {
  try {
    for (const pid of projectIds) {
      for (const t of ['op_events', 'links', 'branch_memberships', 'branch_names', 'branch_positions', 'contexts', 'tasks', 'sessions']) {
        await appDb.db.query(`DELETE FROM ${t} WHERE project_id = $1`, [pid]).catch(() => undefined);
      }
      await appDb.db.query('DELETE FROM projects WHERE id = $1', [pid]).catch(() => undefined);
    }
    await appDb.db.end();
  } finally {
    vi.unstubAllEnvs();
  }
});

beforeEach(async () => {
  timeline = [];
  failOpEventInsert = false;
  rival = null;
  projectId = (await appDb.db.query('INSERT INTO projects (name) VALUES ($1) RETURNING id', [`bpuow-proj-${randomUUID()}`])).rows[0].id;
  projectIds.push(projectId);
  conn = `bpuow-conn-${randomUUID()}`;
  installRecorder();
});
afterEach(() => {
  while (restores.length) restores.pop()!();
});

describe('branch_open', () => {
  test('by id: one position, exactly one branch_open event targeting the spine; one transaction; pool count 0', async () => {
    const spine = await seedContext();
    const poolBefore = guard.poolInsideUnitOfWorkCount();
    const res = await open({ id: spine });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ ok: true, action: 'opened' });
    expect((await positions()).map((p: any) => p.spine_id)).toEqual([spine]);
    const evs = await events();
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({
      op_id: 'branch_open',
      effect: 'write',
      outcome: 'ok',
      target_type: 'context',
      target_id: spine,
      project_id: projectId,
      principal_id: TEST_PRINCIPAL_ID,
    });
    expect(evs[0].data).toEqual({ outcome: 'opened', named: false });
    expect(timeline.filter((s) => s === 'BEGIN')).toHaveLength(1);
    const iEv = timeline.findIndex((s) => s.startsWith('INSERT INTO op_events'));
    expect(iEv).toBeGreaterThan(timeline.findIndex((s) => /insert into branch_positions/i.test(s)));
    expect(timeline.indexOf('COMMIT')).toBeGreaterThan(iEv);
    expect(guard.poolInsideUnitOfWorkCount() - poolBefore).toBe(0);
  });

  test('a task spine is targeted as a task; re-opening another spine reports outcome moved', async () => {
    const t = await seedTask();
    const c = await seedContext();
    await open({ id: c });
    const res = await open({ id: t });
    expect(res.structuredContent).toMatchObject({ ok: true, action: 'opened' });
    const evs = await events('branch_open');
    expect(evs).toHaveLength(2);
    expect(evs[1]).toMatchObject({ target_type: 'task', target_id: t });
    expect(evs[1].data).toEqual({ outcome: 'moved', named: false });
    expect((await positions()).map((p: any) => p.spine_id)).toEqual([t]);
  });

  test('id with a name: the name claim, the position and one event commit together (named: true)', async () => {
    const spine = await seedContext();
    const name = freshName();
    const poolBefore = guard.poolInsideUnitOfWorkCount();
    const res = await open({ id: spine, name });
    expect(res.structuredContent).toMatchObject({ ok: true, nameChange: { outcome: 'named', name } });
    expect((await names()).map((n: any) => [n.name, n.spine_id])).toEqual([[name, spine]]);
    expect((await positions())[0].spine_id).toBe(spine);
    const evs = await events();
    expect(evs).toHaveLength(1);
    expect(evs[0].data).toEqual({ outcome: 'opened', named: true });
    expect(timeline.filter((s) => s === 'BEGIN')).toHaveLength(1);
    expect(guard.poolInsideUnitOfWorkCount() - poolBefore).toBe(0);
  });

  test('name and purpose: one context_store row for the charter and one branch_open row (started, named)', async () => {
    const name = freshName();
    const poolBefore = guard.poolInsideUnitOfWorkCount();
    const res = await open({ name, purpose: 'prove the unit of work' });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({ ok: true, action: 'started' });
    const charterId = (res.structuredContent as any).charter.id;
    const stores = await events('context_store');
    expect(stores).toHaveLength(1);
    expect(stores[0].target_id).toBe(charterId);
    const opens = await events('branch_open');
    expect(opens).toHaveLength(1);
    expect(opens[0]).toMatchObject({ target_type: 'context', target_id: charterId });
    expect(opens[0].data).toEqual({ outcome: 'started', named: true });
    expect((await names()).map((n: any) => n.spine_id)).toEqual([charterId]);
    expect((await positions())[0].spine_id).toBe(charterId);
    expect(guard.poolInsideUnitOfWorkCount() - poolBefore).toBe(0);
  });

  test('by an existing name opens that branch without a claim (named: false)', async () => {
    const spine = await seedContext();
    const name = freshName();
    await open({ id: spine, name });
    const other = await seedContext();
    await open({ id: other });
    const res = await open({ name });
    expect(res.isError).toBeFalsy();
    const evs = await events('branch_open');
    expect(evs).toHaveLength(3);
    expect(evs[2]).toMatchObject({ target_id: spine });
    expect(evs[2].data).toEqual({ outcome: 'moved', named: false });
  });

  test('refusals (bad name, unknown name, purpose without name, taken name) write no position, name or event', async () => {
    const spine = await seedContext();
    const holderSpine = await seedContext();
    const taken = freshName();
    await open({ id: holderSpine, name: taken });
    const baseEvents = (await events()).length;
    const basePositions = await positions();
    const baseNames = await names();

    const cases: Array<Record<string, unknown>> = [
      { id: spine, name: 'not a valid name' },
      { name: freshName() },
      { id: spine, purpose: 'purpose with no name' },
      { id: spine, name: taken },
      { name: taken, purpose: 'a purpose for a held name' },
    ];
    for (const args of cases) {
      const res = await open(args);
      expect(res.isError, JSON.stringify(args)).toBe(true);
    }
    expect(await positions()).toEqual(basePositions);
    expect(await names()).toEqual(baseNames);
    expect((await events()).length).toBe(baseEvents);
  });

  test('a forced op_events append failure leaves branch_positions and branch_names exactly as before, and errors', async () => {
    const first = await seedContext();
    await open({ id: first });
    const spine = await seedContext();
    const basePositions = await positions();
    const baseNames = await names();
    const baseEvents = (await events()).length;
    failOpEventInsert = true;
    const res = await open({ id: spine, name: freshName() });
    expect(res.isError).toBe(true);
    expect(await positions()).toEqual(basePositions);
    expect(await names()).toEqual(baseNames);
    expect((await events()).length).toBe(baseEvents);
    expect(timeline).toContain('ROLLBACK');
  });

  test('a name claim that loses its race leaves the charter archived with exactly one context_delete event naming it', async () => {
    const rivalSpine = await seedContext();
    const name = freshName();
    rival = { name, spineId: rivalSpine };
    const basePositions = await positions();
    const res = await open({ name, purpose: 'a charter that loses the race' });
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({ ok: false, action: 'name-taken' });
    const stores = await events('context_store');
    expect(stores).toHaveLength(1);
    const charterId = stores[0].target_id;
    const row = (await appDb.db.query('SELECT archived_at FROM contexts WHERE id = $1', [charterId])).rows[0];
    expect(row.archived_at).not.toBeNull();
    const deletes = await events('context_delete');
    expect(deletes).toHaveLength(1);
    expect(deletes[0].target_id).toBe(charterId);
    expect(await events('branch_open')).toHaveLength(0);
    expect((await names()).map((n: any) => n.spine_id)).toEqual([rivalSpine]);
    expect(await positions()).toEqual(basePositions);
  });

  test('a call with no CallContext still writes, writes no event, and moves the without-call counter by 1', async () => {
    const spine = await seedContext();
    const before = uow.branchPositionWithoutCallCount();
    const name = freshName();
    const res = await open({ id: spine, name }, false);
    expect(res.isError).toBeFalsy();
    expect((await positions())[0].spine_id).toBe(spine);
    expect((await names()).map((n: any) => n.name)).toEqual([name]);
    expect(await events()).toHaveLength(0);
    expect(uow.branchPositionWithoutCallCount()).toBe(before + 1);
  });
});

describe('branch_close', () => {
  test('with a position open: one branch_close event targeting the closed spine, the position gone; pool count 0', async () => {
    const spine = await seedContext();
    await open({ id: spine });
    const poolBefore = guard.poolInsideUnitOfWorkCount();
    const res = await close();
    expect(res.structuredContent).toMatchObject({ ok: true, action: 'closed' });
    expect(await positions()).toHaveLength(0);
    const evs = await events('branch_close');
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({ target_type: 'context', target_id: spine, project_id: projectId, outcome: 'ok' });
    expect(guard.poolInsideUnitOfWorkCount() - poolBefore).toBe(0);
  });

  test('with nothing open writes nothing and no event', async () => {
    const before = (await events()).length;
    const res = await close();
    expect(res.structuredContent).toMatchObject({ ok: true, action: 'absent' });
    expect((await events()).length).toBe(before);
    expect(await positions()).toHaveLength(0);
  });

  test('a forced append failure leaves the position open and errors', async () => {
    const spine = await seedContext();
    await open({ id: spine });
    failOpEventInsert = true;
    const res = await close();
    expect(res.isError).toBe(true);
    expect((await positions()).map((p: any) => p.spine_id)).toEqual([spine]);
    expect(await events('branch_close')).toHaveLength(0);
  });

  test('a call with no CallContext still closes, writes no event, and moves the without-call counter by 1', async () => {
    const spine = await seedContext();
    await open({ id: spine }, false);
    const before = uow.branchPositionWithoutCallCount();
    const res = await close(false);
    expect(res.structuredContent).toMatchObject({ ok: true, action: 'closed' });
    expect(await positions()).toHaveLength(0);
    expect(await events()).toHaveLength(0);
    expect(uow.branchPositionWithoutCallCount()).toBe(before + 1);
  });
});

describe('thread_set / thread_clear aliases', () => {
  test('thread_set writes exactly one event with op_id thread_set and no branch_open event for the request', async () => {
    const t = await seedTask();
    const callCtx = call();
    const res = await threadMod.threadRoutes.handleSet({ projectId, task: t }, { connectionId: conn, call: callCtx } as any);
    expect(res.isError).toBeFalsy();
    const evs = await events();
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({ op_id: 'thread_set', target_type: 'task', target_id: t, request_id: callCtx.requestId });
    expect(evs.filter((e: any) => e.op_id === 'branch_open' && e.request_id === callCtx.requestId)).toHaveLength(0);
    expect((await positions())[0].spine_id).toBe(t);
  });

  test('thread_clear writes exactly one event with op_id thread_clear; with nothing open it writes none', async () => {
    const t = await seedTask();
    await threadSet({ task: t });
    const res = await threadClear();
    expect(res.isError).toBeFalsy();
    expect(await positions()).toHaveLength(0);
    const clears = await events('thread_clear');
    expect(clears).toHaveLength(1);
    expect(clears[0]).toMatchObject({ target_type: 'task', target_id: t });
    expect(await events('branch_close')).toHaveLength(0);
    const before = (await events()).length;
    await threadClear();
    expect((await events()).length).toBe(before);
  });

  test('a call with no CallContext still writes and writes no event', async () => {
    const t = await seedTask();
    const res = await threadSet({ task: t }, false);
    expect(res.isError).toBeFalsy();
    expect(await positions()).toHaveLength(1);
    await threadClear(false);
    expect(await positions()).toHaveLength(0);
    expect(await events()).toHaveLength(0);
  });
});
