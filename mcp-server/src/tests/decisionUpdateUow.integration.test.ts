/**
 * decision_update runs on the unit of work, strict, against the RUN database (op_events exists).
 * Each call goes through the real decision_update route handler with a CallContext.
 *
 * The database is real. To force an op_events append failure, and to record the statements of
 * the unit, the test wraps the clients the process pool hands out (a spy on `db.connect`); no
 * production test seam exists. Every row assertion filters by this test's own project or target
 * ids; whole tables are never counted.
 *
 * Needs DATABASE_NAME/USER/PASSWORD (+HOST/PORT) or DUUOW_DB_*; no default (helpers/scratchTestDb.ts).
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { testCallContext, TEST_PRINCIPAL_ID } from './helpers/testCallContext.js';

const DB = requireScratchDb('DUUOW');
const FAILING_INSERT = 'INSERT INTO op_events (op_id) VALUES (NULL)';

let appDb: typeof import('../config/database.js');
let decisionsMod: typeof import('../routes/decisions.routes.js');
let linksMod: typeof import('../routes/links.routes.js');
let guard: typeof import('../infra/db/poolScopeGuard.js');
let projectId: string;

const marker = `duuow-${randomUUID()}`;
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
    { requestId: `req-${randomUUID()}`, actor: 'declared-actor', declared: { connectionId: 'conn-duuow' } },
    { status: 'resolved', id: TEST_PRINCIPAL_ID, kind: 'service', handle: 'instance', role: 'service' }
  );

async function seedDecision(ageMinutes: number): Promise<string> {
  return (
    await appDb.db.query(
      `INSERT INTO technical_decisions
         (project_id, decision_type, title, description, rationale, impact_level, decision_date)
       VALUES ($1, 'architecture', $2, 'fixture', 'fixture', 'low', now() - ($3 || ' minutes')::interval)
       RETURNING id`,
      [projectId, `${marker} decision`, String(ageMinutes)]
    )
  ).rows[0].id;
}

const update = (decisionId: string, fields: Record<string, unknown>) =>
  decisionsMod.decisionsRoutes.handleUpdate(
    { decisionId, projectId, ...fields },
    { connectionId: 'conn-duuow', call: call() }
  );

const decisionRow = async (id: string) =>
  (await appDb.db.query('SELECT superseded_by, superseded_date, status, title FROM technical_decisions WHERE id = $1', [id])).rows[0];
const inboundEdges = async (id: string) =>
  (await appDb.db.query("SELECT from_id FROM links WHERE to_id = $1 AND edge_type = 'supersedes' AND from_type = 'decision'", [id])).rows.map(
    (r: any) => r.from_id
  );
const eventsFor = async (id: string) =>
  (await appDb.db.query("SELECT * FROM op_events WHERE project_id = $1 AND target_id = $2 AND op_id = 'decision_update' ORDER BY seq", [projectId, id])).rows;
const allEvents = async () => (await appDb.db.query('SELECT seq FROM op_events WHERE project_id = $1', [projectId])).rows;

beforeAll(async () => {
  vi.stubEnv('DATABASE_NAME', DB.name);
  vi.stubEnv('DATABASE_USER', DB.user);
  vi.stubEnv('DATABASE_PASSWORD', DB.password);
  vi.stubEnv('DATABASE_HOST', DB.host);
  vi.stubEnv('DATABASE_PORT', DB.port);
  appDb = await import('../config/database.js');
  guard = await import('../infra/db/poolScopeGuard.js');
  decisionsMod = await import('../routes/decisions.routes.js');
  linksMod = await import('../routes/links.routes.js');
  projectId = (await appDb.db.query('INSERT INTO projects (name) VALUES ($1) RETURNING id', [`duuow-proj-${randomUUID()}`])).rows[0].id;
});

afterAll(async () => {
  try {
    await appDb.db.query('DELETE FROM op_events WHERE project_id = $1', [projectId]);
    await appDb.db.query('DELETE FROM links WHERE project_id = $1', [projectId]);
    await appDb.db.query('DELETE FROM technical_decisions WHERE project_id = $1', [projectId]);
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

describe('decision_update on the unit of work', () => {
  test('supersededBy writes the pointer, the status, one replacement->replaced edge and exactly one event, in one transaction', async () => {
    const older = await seedDecision(60);
    const newer = await seedDecision(5);
    const poolBefore = guard.poolInsideUnitOfWorkCount();
    const res = await update(older, { supersededBy: newer, supersededReason: 'replaced' });
    expect(res.isError).toBeFalsy();
    expect(await decisionRow(older)).toMatchObject({ superseded_by: newer, status: 'superseded' });
    expect(await inboundEdges(older)).toEqual([newer]);
    const events = await eventsFor(older);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op_id: 'decision_update',
      effect: 'write',
      outcome: 'ok',
      target_type: 'decision',
      target_id: older,
      project_id: projectId,
      principal_id: TEST_PRINCIPAL_ID,
      actor: 'declared-actor',
      entry: 'mcp',
    });
    expect(events[0].data).toEqual({ superseded: true, unsuperseded: false });
    // the unit: one BEGIN, the UPDATE and the pointer UPDATE inside it, the op_events INSERT last, one COMMIT
    expect(timeline.filter((s) => s === 'BEGIN')).toHaveLength(1);
    expect(timeline.filter((s) => s === 'COMMIT')).toHaveLength(1);
    const iBegin = timeline.indexOf('BEGIN');
    const iPtr = timeline.findIndex((s) => /superseded_by\s*=/.test(s));
    const iEv = timeline.findIndex((s) => s.startsWith('INSERT INTO op_events'));
    const iCommit = timeline.indexOf('COMMIT');
    expect(iPtr).toBeGreaterThan(iBegin);
    expect(iEv).toBeGreaterThan(iPtr);
    expect(iCommit).toBeGreaterThan(iEv);
    expect(guard.poolInsideUnitOfWorkCount() - poolBefore).toBe(0);
  });

  test('moving a superseded decision back to active clears the pointer, removes every inbound decision supersedes edge and writes one event', async () => {
    const older = await seedDecision(60);
    const newer = await seedDecision(5);
    const other = await seedDecision(2);
    await update(older, { supersededBy: newer });
    // a second declared supersession, minted through the link tool
    const linked = await linksMod.linksRoutes.handleLink(
      { from: other, to: older, fromType: 'decision', toType: 'decision', edgeType: 'supersedes', projectId },
      { connectionId: 'conn-duuow', call: call() }
    );
    expect(linked.isError).toBeFalsy();
    expect((await inboundEdges(older)).sort()).toEqual([newer, other].sort());
    const eventsBefore = (await eventsFor(older)).length;
    timeline = [];
    const poolBefore = guard.poolInsideUnitOfWorkCount();
    const res = await update(older, { status: 'active' });
    expect(res.isError).toBeFalsy();
    expect(await decisionRow(older)).toMatchObject({ superseded_by: null, superseded_date: null, status: 'active' });
    expect(await inboundEdges(older)).toEqual([]);
    const events = await eventsFor(older);
    expect(events).toHaveLength(eventsBefore + 1);
    expect(events[events.length - 1].data).toEqual({ superseded: false, unsuperseded: true });
    expect(timeline.filter((s) => s === 'BEGIN')).toHaveLength(1);
    expect(timeline.filter((s) => s === 'COMMIT')).toHaveLength(1);
    expect(guard.poolInsideUnitOfWorkCount() - poolBefore).toBe(0);
  });

  test('a forced append failure leaves pointer, status and edges as before the call (supersede and un-supersede)', async () => {
    const older = await seedDecision(60);
    const newer = await seedDecision(5);
    const beforeSupersede = await decisionRow(older);
    failOpEventInsert = true;
    const res = await update(older, { supersededBy: newer });
    expect(res.isError).toBe(true);
    expect(await decisionRow(older)).toEqual(beforeSupersede);
    expect(await inboundEdges(older)).toEqual([]);
    expect(await eventsFor(older)).toHaveLength(0);
    expect(timeline).toContain('ROLLBACK');
    expect(timeline).not.toContain('COMMIT');

    failOpEventInsert = false;
    expect((await update(older, { supersededBy: newer })).isError).toBeFalsy();
    const superseded = await decisionRow(older);
    const eventsSuperseded = (await eventsFor(older)).length;
    failOpEventInsert = true;
    timeline = [];
    const res2 = await update(older, { status: 'active' });
    expect(res2.isError).toBe(true);
    expect(await decisionRow(older)).toEqual(superseded);
    expect(await inboundEdges(older)).toEqual([newer]);
    expect(await eventsFor(older)).toHaveLength(eventsSuperseded);
    expect(timeline).not.toContain('COMMIT');
  });

  test('a plain title edit writes one event and touches no edge', async () => {
    const d = await seedDecision(30);
    const res = await update(d, { title: `${marker} renamed` });
    expect(res.isError).toBeFalsy();
    expect((await decisionRow(d)).title).toBe(`${marker} renamed`);
    const events = await eventsFor(d);
    expect(events).toHaveLength(1);
    expect(events[0].data).toEqual({ superseded: false, unsuperseded: false });
    expect(timeline.some((s) => /\blinks\b/i.test(s) && !s.startsWith('INSERT INTO op_events'))).toBe(false);
    expect(timeline.some((s) => /superseded_by\s*=\s*NULL/i.test(s))).toBe(false);
  });

  test('a backwards-in-time supersededBy writes nothing and no event', async () => {
    const older = await seedDecision(60);
    const newer = await seedDecision(5);
    const eventsBefore = (await allEvents()).length;
    const res = await update(newer, { supersededBy: older });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('Nothing was written.');
    expect(await decisionRow(newer)).toMatchObject({ superseded_by: null });
    expect(await inboundEdges(newer)).toEqual([]);
    expect((await allEvents()).length).toBe(eventsBefore);
  });
});
