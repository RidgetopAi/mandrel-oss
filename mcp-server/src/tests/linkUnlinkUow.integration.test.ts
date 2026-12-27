/**
 * link and unlink run on the unit of work, strict, against the RUN database (op_events exists).
 * Each call goes through the real link / unlink route handler with a CallContext.
 *
 * The database is real. To force an op_events append failure the test wraps the clients the process
 * pool hands out (a spy on `db.connect`); no production test seam exists. Every row assertion filters
 * by this test's own project or target ids; whole tables are never counted.
 *
 * Needs DATABASE_NAME/USER/PASSWORD (+HOST/PORT) or LKUOW_DB_*; no default (helpers/scratchTestDb.ts).
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { testCallContext, TEST_PRINCIPAL_ID } from './helpers/testCallContext.js';

const DB = requireScratchDb('LKUOW');
const FAILING_INSERT = 'INSERT INTO op_events (op_id) VALUES (NULL)';

let appDb: typeof import('../config/database.js');
let linksMod: typeof import('../routes/links.routes.js');
let guard: typeof import('../infra/db/poolScopeGuard.js');
let linkSvc: typeof import('../services/linkEdgeUow.js');
let projectId: string;

const marker = `lkuow-${randomUUID()}`;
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
    { requestId: `req-${randomUUID()}`, actor: 'declared-actor', declared: { connectionId: 'conn-lkuow' } },
    { status: 'resolved', id: TEST_PRINCIPAL_ID, kind: 'service', handle: 'instance', role: 'service' }
  );

async function seedContext(ageMinutes: number): Promise<string> {
  return (
    await appDb.db.query(
      `INSERT INTO contexts (project_id, content, context_type, created_at)
       VALUES ($1, $2, 'completion', now() - ($3 || ' minutes')::interval) RETURNING id`,
      [projectId, `${marker} context`, String(ageMinutes)]
    )
  ).rows[0].id;
}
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

const link = (from: string, to: string, fromType: string, toType: string, edgeType: string, withCall = true) =>
  linksMod.linksRoutes.handleLink(
    { from, to, fromType, toType, edgeType, projectId },
    { connectionId: 'conn-lkuow', call: withCall ? call() : undefined }
  );
const unlink = (from: string, to: string, edgeType: string, withCall = true) =>
  linksMod.linksRoutes.handleUnlink(
    { from, to, edgeType, projectId },
    { connectionId: 'conn-lkuow', call: withCall ? call() : undefined }
  );

const edgeRows = async (from: string, to: string, edgeType: string) =>
  (await appDb.db.query('SELECT * FROM links WHERE from_id = $1 AND to_id = $2 AND edge_type = $3', [from, to, edgeType])).rows;
const eventsFor = async (...ids: string[]) =>
  (await appDb.db.query("SELECT * FROM op_events WHERE project_id = $1 AND target_type = 'link' ORDER BY seq", [projectId])).rows.filter(
    (r: any) => ids.length === 0 || ids.includes(r.target_id)
  );
const allLinkEvents = async () =>
  (await appDb.db.query("SELECT * FROM op_events WHERE project_id = $1 ORDER BY seq", [projectId])).rows;

beforeAll(async () => {
  vi.stubEnv('DATABASE_NAME', DB.name);
  vi.stubEnv('DATABASE_USER', DB.user);
  vi.stubEnv('DATABASE_PASSWORD', DB.password);
  vi.stubEnv('DATABASE_HOST', DB.host);
  vi.stubEnv('DATABASE_PORT', DB.port);
  appDb = await import('../config/database.js');
  guard = await import('../infra/db/poolScopeGuard.js');
  linkSvc = await import('../services/linkEdgeUow.js');
  linksMod = await import('../routes/links.routes.js');
  projectId = (await appDb.db.query('INSERT INTO projects (name) VALUES ($1) RETURNING id', [`lkuow-proj-${randomUUID()}`])).rows[0].id;
});

afterAll(async () => {
  try {
    await appDb.db.query('DELETE FROM op_events WHERE project_id = $1', [projectId]);
    await appDb.db.query('DELETE FROM links WHERE project_id = $1', [projectId]);
    await appDb.db.query('DELETE FROM technical_decisions WHERE project_id = $1', [projectId]);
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

describe('link', () => {
  test('a new edge: one links row and one op_events row; the pool-inside-unit count is 0', async () => {
    const a = await seedContext(20);
    const b = await seedContext(30);
    const poolBefore = guard.poolInsideUnitOfWorkCount();
    const res = await link(a, b, 'context', 'context', 'caused');
    expect(res.isError).toBeFalsy();
    const rows = await edgeRows(a, b, 'caused');
    expect(rows).toHaveLength(1);
    const events = await eventsFor(rows[0].id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op_id: 'link',
      effect: 'write',
      outcome: 'ok',
      target_type: 'link',
      target_id: rows[0].id,
      project_id: projectId,
      principal_id: TEST_PRINCIPAL_ID,
      actor: 'declared-actor',
      entry: 'mcp',
    });
    expect(events[0].data).toEqual({
      edge_type: 'caused',
      from_type: 'context',
      to_type: 'context',
      created: true,
      mint_via: 'link-tool',
    });
    // the unit's statements, in order: BEGIN, edge INSERT, op_events INSERT, COMMIT
    const iBegin = timeline.indexOf('BEGIN');
    const iEdge = timeline.findIndex((s) => /insert into "?links"?/i.test(s));
    const iEv = timeline.findIndex((s) => s.startsWith('INSERT INTO op_events'));
    const iCommit = timeline.indexOf('COMMIT');
    expect(iBegin).toBeGreaterThanOrEqual(0);
    expect(iEdge).toBeGreaterThan(iBegin);
    expect(iEv).toBeGreaterThan(iEdge);
    expect(iCommit).toBeGreaterThan(iEv);
    expect(guard.poolInsideUnitOfWorkCount() - poolBefore).toBe(0);
  });

  test('the same triple again: a second event with created false, and no second links row', async () => {
    const a = await seedContext(20);
    const b = await seedContext(30);
    await link(a, b, 'context', 'context', 'caused');
    const poolBefore = guard.poolInsideUnitOfWorkCount();
    const res = await link(a, b, 'context', 'context', 'caused');
    expect(res.isError).toBeFalsy();
    const rows = await edgeRows(a, b, 'caused');
    expect(rows).toHaveLength(1);
    const events = await eventsFor(rows[0].id);
    expect(events).toHaveLength(2);
    expect(events.map((e: any) => e.data.created)).toEqual([true, false]);
    expect(events[1]).toMatchObject({ op_id: 'link', target_type: 'link', target_id: rows[0].id });
    expect(guard.poolInsideUnitOfWorkCount() - poolBefore).toBe(0);
  });

  test('a backwards-in-time supersedes and an invalid edge type write no links row and no event', async () => {
    const older = await seedDecision(60);
    const newer = await seedDecision(5);
    const before = (await allLinkEvents()).length;
    // older "supersedes" newer: backwards. Context endpoints use the plain mint path.
    const c1 = await seedContext(60);
    const c2 = await seedContext(5);
    const backwardsPlain = await link(c1, c2, 'context', 'context', 'supersedes');
    expect(backwardsPlain.isError).toBe(true);
    expect(backwardsPlain.content[0].text).toContain('Nothing was written.');
    expect(await edgeRows(c1, c2, 'supersedes')).toHaveLength(0);
    const backwardsDecision = await link(older, newer, 'decision', 'decision', 'supersedes');
    expect(backwardsDecision.isError).toBe(true);
    expect(await edgeRows(older, newer, 'supersedes')).toHaveLength(0);
    expect((await appDb.db.query('SELECT superseded_by FROM technical_decisions WHERE id = $1', [newer])).rows[0].superseded_by).toBeNull();
    expect((await appDb.db.query('SELECT superseded_by FROM technical_decisions WHERE id = $1', [older])).rows[0].superseded_by).toBeNull();
    const invalid = await link(c1, c2, 'context', 'context', 'not_an_edge_type');
    expect(invalid.isError).toBe(true);
    expect(invalid.content[0].text).toContain('Cannot create link');
    expect((await appDb.db.query('SELECT count(*)::int AS n FROM links WHERE from_id = $1 AND to_id = $2', [c1, c2])).rows[0].n).toBe(0);
    expect((await allLinkEvents()).length).toBe(before);
  });

  test('a forced append failure on a plain link leaves no links row', async () => {
    const a = await seedContext(20);
    const b = await seedContext(30);
    failOpEventInsert = true;
    const res = await link(a, b, 'context', 'context', 'caused');
    expect(res.isError).toBe(true);
    expect(await edgeRows(a, b, 'caused')).toHaveLength(0);
    expect(timeline).toContain('ROLLBACK');
    expect(timeline).not.toContain('COMMIT');
  });

  test('a decision->decision supersedes writes the pointer, the edge and exactly one event, in one transaction', async () => {
    const older = await seedDecision(60);
    const newer = await seedDecision(5);
    const poolBefore = guard.poolInsideUnitOfWorkCount();
    const res = await link(newer, older, 'decision', 'decision', 'supersedes');
    expect(res.isError).toBeFalsy();
    const rows = await edgeRows(newer, older, 'supersedes');
    expect(rows).toHaveLength(1);
    const d = (await appDb.db.query('SELECT superseded_by, status FROM technical_decisions WHERE id = $1', [older])).rows[0];
    expect(d).toMatchObject({ superseded_by: newer, status: 'superseded' });
    const events = await eventsFor(rows[0].id);
    expect(events).toHaveLength(1);
    expect(events[0].data).toMatchObject({ edge_type: 'supersedes', from_type: 'decision', to_type: 'decision', created: true });
    // ONE transaction: one BEGIN, one COMMIT, the pointer UPDATE inside them
    expect(timeline.filter((s) => s === 'BEGIN')).toHaveLength(1);
    expect(timeline.filter((s) => s === 'COMMIT')).toHaveLength(1);
    const iBegin = timeline.indexOf('BEGIN');
    const iPtr = timeline.findIndex((s) => s.includes('UPDATE technical_decisions'));
    const iCommit = timeline.indexOf('COMMIT');
    expect(iPtr).toBeGreaterThan(iBegin);
    expect(iCommit).toBeGreaterThan(iPtr);
    expect(guard.poolInsideUnitOfWorkCount() - poolBefore).toBe(0);
  });

  test('a forced append failure on a decision->decision supersedes leaves neither the pointer nor the edge', async () => {
    const older = await seedDecision(60);
    const newer = await seedDecision(5);
    failOpEventInsert = true;
    const res = await link(newer, older, 'decision', 'decision', 'supersedes');
    expect(res.isError).toBe(true);
    expect(await edgeRows(newer, older, 'supersedes')).toHaveLength(0);
    const d = (await appDb.db.query('SELECT superseded_by, status FROM technical_decisions WHERE id = $1', [older])).rows[0];
    expect(d.superseded_by).toBeNull();
    expect(d.status).not.toBe('superseded');
    expect(timeline).not.toContain('COMMIT');
  });

  test('a call with no CallContext writes the edge, no event, and moves the without-call counter by 1', async () => {
    const a = await seedContext(20);
    const b = await seedContext(30);
    const before = linkSvc.linkWithoutCallCount();
    const res = await link(a, b, 'context', 'context', 'caused', false);
    expect(res.isError).toBeFalsy();
    const rows = await edgeRows(a, b, 'caused');
    expect(rows).toHaveLength(1);
    expect(await eventsFor(rows[0].id)).toHaveLength(0);
    expect(linkSvc.linkWithoutCallCount()).toBe(before + 1);
  });
});

describe('unlink', () => {
  test('one event with target_id = the removed id and removed true; a second unlink removes nothing and still commits one event', async () => {
    const a = await seedContext(20);
    const b = await seedContext(30);
    await link(a, b, 'context', 'context', 'caused');
    const edgeId = (await edgeRows(a, b, 'caused'))[0].id;
    const poolBefore = guard.poolInsideUnitOfWorkCount();
    const res = await unlink(a, b, 'caused');
    expect(res.isError).toBeFalsy();
    expect(await edgeRows(a, b, 'caused')).toHaveLength(0);
    const events = (await eventsFor(edgeId)).filter((e: any) => e.op_id === 'unlink');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ op_id: 'unlink', target_type: 'link', target_id: edgeId, project_id: projectId });
    expect(events[0].data).toMatchObject({ edge_type: 'caused', to_type: 'context', removed: true });
    const again = await unlink(a, b, 'caused');
    expect(again.isError).toBeFalsy();
    const absent = (await allLinkEvents()).filter((e: any) => e.op_id === 'unlink' && e.target_id === null);
    expect(absent).toHaveLength(1);
    expect(absent[0].data).toMatchObject({ removed: false });
    expect(guard.poolInsideUnitOfWorkCount() - poolBefore).toBe(0);
  });

  test('a forced append failure leaves the edge in place', async () => {
    const a = await seedContext(20);
    const b = await seedContext(30);
    await link(a, b, 'context', 'context', 'caused');
    failOpEventInsert = true;
    const res = await unlink(a, b, 'caused');
    expect(res.isError).toBe(true);
    expect(await edgeRows(a, b, 'caused')).toHaveLength(1);
  });

  test('an invalid edge type writes no event', async () => {
    const a = await seedContext(20);
    const b = await seedContext(30);
    const before = (await allLinkEvents()).length;
    const res = await unlink(a, b, 'not_an_edge_type');
    expect(res.isError).toBe(true);
    expect((await allLinkEvents()).length).toBe(before);
  });
});

describe('the response text equals origin/main (ids masked)', () => {
  const mask = (t: string | undefined): string => (t ?? '').replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<UUID>');
  test('link, link again, unlink, unlink again', async () => {
    const a = await seedContext(20);
    const b = await seedContext(30);
    const arrow = '(record → record: the source caused / led to the target (causal/temporal link))';
    expect(mask((await link(a, b, 'context', 'context', 'caused')).content[0].text)).toBe(
      `🔗 Edge created: context <UUID> —[caused]→ context <UUID>\n   ${arrow}`
    );
    expect(mask((await link(a, b, 'context', 'context', 'caused')).content[0].text)).toBe(
      `🔗 Edge already existed: context <UUID> —[caused]→ context <UUID>\n   ${arrow}`
    );
    expect(mask((await unlink(a, b, 'caused')).content[0].text)).toBe('🔗 Edge removed: <UUID> —[caused]→ <UUID>');
    expect(mask((await unlink(a, b, 'caused')).content[0].text)).toBe(
      'ℹ️  No such edge to remove: <UUID> —[caused]→ <UUID> (already absent)'
    );
  });
});
