/**
 * context_store mints its tag and explicit-link edges INSIDE its unit of work, each in an attempt
 * savepoint, against the RUN database (op_events exists). Driven through the real route with a
 * CallContext, as contextStoreUow.integration.test.ts drives the handler.
 *
 * To witness statement order and force a failure, the test wraps the clients the process pool hands
 * out (a spy on `db.connect`): every statement is recorded, and one chosen `links` INSERT is
 * rewritten to a statement Postgres rejects (the way contextStoreUow.integration.test.ts rewrites
 * the op_events INSERT). No production test seam exists. Row assertions filter by this test's own
 * ids; the whole table is never counted.
 *
 * Needs DATABASE_NAME/USER/PASSWORD (+HOST/PORT) or CSEDGEIT_DB_*; no default (helpers/scratchTestDb.ts).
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

const DB = requireScratchDb('CSEDGEIT');
const FAILING_LINK_INSERT = 'INSERT INTO links (from_id) VALUES (NULL)';

let appDb: typeof import('../config/database.js');
let routes: typeof import('../routes/index.js');
let guard: typeof import('../infra/db/poolScopeGuard.js');
let ctx: any;
let projectId: string;
let decisionId: string;
let taskId: string;
let otherTaskId: string;

const projectIds: string[] = [];
const restores: Array<() => void> = [];
const marker = `csedgeit-${randomUUID()}`;
const CONN = `csedgeit-conn-${randomUUID()}`;

/** Every statement the process pool's clients sent, in order. */
let timeline: string[] = [];
/** When set, the `links` INSERT whose parameters include this id is rewritten to fail. */
let failLinkInsertTo: string | null = null;

const id8 = (uuid: string) => uuid.replace(/-/g, '').slice(0, 8);
const respText = (resp: any): string => resp?.content?.map((c: any) => c.text).join('\n') ?? '';

function installRecorder(): void {
  const origConnect = appDb.db.connect.bind(appDb.db) as unknown as () => Promise<any>;
  const connectSpy = vi.spyOn(appDb.db as any, 'connect').mockImplementation((async (...a: unknown[]) => {
    if (typeof a[0] === 'function') return (origConnect as any)(...a);
    const c = await origConnect();
    const orig = c.query.bind(c) as (...x: unknown[]) => Promise<unknown>;
    const origRelease = c.release.bind(c);
    c.query = async (...x: unknown[]) => {
      const text = String(typeof x[0] === 'string' ? x[0] : (x[0] as { text: string }).text);
      const isLinkInsert = /^\s*insert into "links"/i.test(text);
      timeline.push(isLinkInsert ? `INSERT INTO links -> ${JSON.stringify(x[1] ?? [])}` : text);
      if (isLinkInsert && failLinkInsertTo && JSON.stringify(x[1] ?? []).includes(failLinkInsertTo)) {
        return orig(FAILING_LINK_INSERT);
      }
      return orig(...x);
    };
    c.release = (e?: Error | boolean) => {
      c.query = orig; // the client goes back to the shared pool unwrapped
      return origRelease(e);
    };
    return c;
  }) as any);
  restores.push(() => connectSpy.mockRestore());
}

beforeAll(async () => {
  vi.stubEnv('DATABASE_NAME', DB.name);
  vi.stubEnv('DATABASE_USER', DB.user);
  vi.stubEnv('DATABASE_PASSWORD', DB.password);
  vi.stubEnv('DATABASE_HOST', DB.host);
  vi.stubEnv('DATABASE_PORT', DB.port);
  appDb = await import('../config/database.js');
  routes = await import('../routes/index.js');
  guard = await import('../infra/db/poolScopeGuard.js');
  const principalId =
    (await appDb.db.query("SELECT id FROM principals WHERE kind = 'service' ORDER BY created_at LIMIT 1")).rows[0]?.id ?? TEST_PRINCIPAL_ID;
  // A call's scope answer is write-once, so the switch and everything after it use separate calls.
  const mkCtx = () => ({
    connectionId: CONN,
    call: testCallContext(
      { requestId: `req-${randomUUID()}`, actor: 'csedgeit-actor', declared: { connectionId: CONN } },
      { status: 'resolved', id: principalId, kind: 'service', handle: 'instance', role: 'service' }
    ),
  });
  ctx = mkCtx();
  projectId = (await appDb.db.query('INSERT INTO projects (name) VALUES ($1) RETURNING id', [`csedgeit-proj-${randomUUID()}`])).rows[0].id as string;
  projectIds.push(projectId);
  await routes.routeExecutor('project_switch', { project: projectId }, ctx);
  ctx = mkCtx();
  const decision = await routes.routeExecutor(
    'decision_record',
    { decisionType: 'architecture', title: `${marker} decision`, description: 'd', rationale: 'r', impactLevel: 'medium' },
    ctx
  );
  decisionId = decision.structuredContent!.decision.id;
  const mkTask = async (title: string): Promise<string> =>
    (await appDb.db.query('SELECT id::text AS id FROM tasks WHERE project_id = $1 AND title = $2', [
      projectId,
      (await routes.routeExecutor('task_create', { title }, ctx), title),
    ])).rows[0].id;
  taskId = await mkTask(`${marker} task one`);
  otherTaskId = await mkTask(`${marker} task two`);
  await routes.routeExecutor('branch_close', {}, ctx);
});

afterAll(async () => {
  try {
    for (const t of ['links', 'contexts', 'technical_decisions', 'tasks', 'sessions']) {
      await appDb.db.query(`DELETE FROM ${t} WHERE project_id = ANY($1::uuid[])`, [projectIds]);
    }
    await appDb.db.query('DELETE FROM op_events WHERE project_id = ANY($1::uuid[])', [projectIds]);
    await appDb.db.query('DELETE FROM projects WHERE id = ANY($1::uuid[])', [projectIds]);
    await appDb.db.end();
  } finally {
    vi.unstubAllEnvs();
  }
});

beforeEach(() => {
  timeline = [];
  failLinkInsertTo = null;
  installRecorder();
});
afterEach(() => {
  while (restores.length) restores.pop()!();
});

const storeWithEdges = async (content: string) => {
  const resp = await routes.routeExecutor(
    'context_store',
    {
      content,
      type: 'discussion',
      tags: [`decision:${id8(decisionId)}`],
      links: [{ task: id8(taskId) }, { task: id8(otherTaskId) }],
    },
    ctx
  );
  const id: string = (respText(resp).match(/ID:\s*([0-9a-f-]{36})/i) ?? [])[1];
  return { resp, id };
};
const linksFrom = async (id: string) =>
  (await appDb.db.query('SELECT to_id::text AS to_id, edge_type, mint_via FROM links WHERE from_id = $1 ORDER BY edge_type, to_id', [id])).rows;
const eventRowsFor = async (id: string) => (await appDb.db.query('SELECT op_id, outcome, data FROM op_events WHERE target_id = $1 ORDER BY seq', [id])).rows;

describe('the mints run inside the unit of work', () => {
  test('pool-inside-unit-of-work count for the whole call is 0', async () => {
    const before = guard.poolInsideUnitOfWorkCount();
    await storeWithEdges(`${marker} pool count`);
    expect(guard.poolInsideUnitOfWorkCount() - before).toBe(0);
  });

  test('each mint sits between the context INSERT and the op_events append, inside a SAVEPOINT', async () => {
    const { id } = await storeWithEdges(`${marker} order witness`);
    expect(await linksFrom(id)).toHaveLength(3);
    const iBegin = timeline.indexOf('BEGIN');
    const iCtx = timeline.findIndex((s) => s.includes('INSERT INTO contexts'));
    const iEv = timeline.findIndex((s) => s.startsWith('INSERT INTO op_events'));
    const iCommit = timeline.indexOf('COMMIT');
    const linkInserts = timeline.map((s, i) => [s, i] as const).filter(([s]) => s.startsWith('INSERT INTO links'));
    expect(linkInserts).toHaveLength(3);
    expect(iBegin).toBeGreaterThanOrEqual(0);
    expect(iCtx).toBeGreaterThan(iBegin);
    for (const [, i] of linkInserts) {
      expect(i).toBeGreaterThan(iCtx);
      expect(i).toBeLessThan(iEv);
      // the nearest SAVEPOINT before it is still open (not yet released), and it is released after
      const before = timeline.slice(0, i);
      const openAt = Math.max(before.lastIndexOf('SAVEPOINT mint_tag_edge'), before.lastIndexOf('SAVEPOINT mint_link_edge'));
      expect(openAt).toBeGreaterThan(iCtx);
      expect(before.slice(openAt)).not.toContain('RELEASE SAVEPOINT mint_tag_edge');
      expect(before.slice(openAt)).not.toContain('RELEASE SAVEPOINT mint_link_edge');
      const after = timeline.slice(i);
      expect(after.findIndex((s) => s.startsWith('RELEASE SAVEPOINT mint_'))).toBeGreaterThan(0);
    }
    expect(iEv).toBeGreaterThan(Math.max(...linkInserts.map(([, i]) => i)));
    expect(iCommit).toBeGreaterThan(iEv);
    // the event is unchanged: one context_store row
    const events = await eventRowsFor(id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ op_id: 'context_store', outcome: 'ok', data: { context_type: 'discussion', embedded: true } });
  });
});

describe('a mint the database rejects never fails the store', () => {
  test('one forced links INSERT failure leaves the context, its event and every other edge committed', async () => {
    failLinkInsertTo = otherTaskId;
    const { resp, id } = await storeWithEdges(`${marker} forced link failure`);
    expect((await appDb.db.query('SELECT 1 FROM contexts WHERE id = $1', [id])).rows).toHaveLength(1);
    expect(await eventRowsFor(id)).toHaveLength(1);
    expect(await linksFrom(id)).toEqual([
      { to_id: decisionId, edge_type: 'decided_by', mint_via: 'tag' },
      { to_id: taskId, edge_type: 'informs', mint_via: 'links-param' },
    ]);
    expect(timeline).toContain('COMMIT');
    expect(timeline).not.toContain('ROLLBACK');
    expect(timeline.some((s) => s.startsWith('ROLLBACK TO SAVEPOINT mint_link_edge'))).toBe(true);
    // reported as not minted: a warning for that link, and absent from the minted ledger
    const text = respText(resp);
    expect(text).toContain('failed to mint link (');
    expect(text).not.toContain(`informs → task ${otherTaskId}`);
    expect(text).toContain(`informs → task ${taskId} (via links)`);
    const out = resp.structuredContent!.context;
    expect(out.linkWarnings).toHaveLength(1);
    expect(out.linkWarnings[0].spec).toEqual({ task: id8(otherTaskId) });
    expect(out.edgesMinted.map((e: { toId: string }) => e.toId).sort()).toEqual([decisionId, taskId].sort());
  });

  test('one forced tag INSERT failure is reported as a skipped tag and the store still commits', async () => {
    failLinkInsertTo = decisionId;
    const { resp, id } = await storeWithEdges(`${marker} forced tag failure`);
    expect(await eventRowsFor(id)).toHaveLength(1);
    expect(await linksFrom(id)).toEqual(
      [taskId, otherTaskId].sort().map((to_id) => ({ to_id, edge_type: 'informs', mint_via: 'links-param' }))
    );
    const out = resp.structuredContent!.context;
    expect(out.tagEdgeSkips).toHaveLength(1);
    expect(out.tagEdgeSkips[0]).toMatchObject({ toType: 'decision', code: 'mint_failed' });
    expect(respText(resp)).toContain('Tag edges skipped:');
  });
});
