/**
 * context_store's tag and explicit-link edges, characterized THROUGH THE REAL ROUTE.
 *
 * One store carries two threading tags (a resolvable `decision:` and an unresolvable `task:`)
 * and four links (one good, one self-link, one unknown edge type, one unresolvable ref). The test
 * asserts the exact `links` rows the store writes and the exact skip / warning text it reports.
 * It makes no claim about WHEN the edges are minted (inside the store's transaction or after
 * it), so it passes on a tree that mints after COMMIT and on one that mints inside it; the
 * ordering is contracted in contextStoreEdges.integration.test.ts.
 *
 * The self-link needs the new record's id before the INSERT, so the recording pool rewrites the
 * context INSERT to carry a chosen id (the same trick contextStoreUow.integration.test.ts uses to
 * force an op_events failure). Embeddings are mocked; the database is the run database.
 *
 * Needs DATABASE_NAME/USER/PASSWORD (+HOST/PORT) or CSEDGE_DB_*; no default (helpers/scratchTestDb.ts).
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

const DB = requireScratchDb('CSEDGE');

let appDb: typeof import('../config/database.js');
let routes: typeof import('../routes/index.js');

const projectIds: string[] = [];
const restores: Array<() => void> = [];
const marker = `csedge-${randomUUID()}`;
const CONN = `csedge-conn-${randomUUID()}`;

const id8 = (uuid: string) => uuid.replace(/-/g, '').slice(0, 8);
const respText = (resp: any): string => resp?.content?.map((c: any) => c.text).join('\n') ?? '';

/** Make the next context INSERT carry `id`, on whichever connection runs it. */
function pinNextContextId(id: string): void {
  const rewrite = (text: string): string =>
    /^\s*INSERT INTO contexts\s*\(/.test(text)
      ? text.replace(/INSERT INTO contexts\s*\(/, 'INSERT INTO contexts (id, ').replace(/VALUES\s*\(/, `VALUES ('${id}'::uuid, `)
      : text;
  const origConnect = appDb.db.connect.bind(appDb.db) as unknown as () => Promise<any>;
  const connectSpy = vi.spyOn(appDb.db as any, 'connect').mockImplementation((async (...a: unknown[]) => {
    if (typeof a[0] === 'function') return (origConnect as any)(...a);
    const c = await origConnect();
    const orig = c.query.bind(c) as (...x: unknown[]) => Promise<unknown>;
    const origRelease = c.release.bind(c);
    c.query = (...x: unknown[]) => orig(...[typeof x[0] === 'string' ? rewrite(x[0]) : x[0], ...x.slice(1)]);
    c.release = (e?: Error | boolean) => {
      c.query = orig;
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
  /* each test pins its own id */
});
afterEach(() => {
  while (restores.length) restores.pop()!();
});

describe('context_store tag and explicit-link edges, through the route', () => {
  test('exact links rows written, and the exact skip / warning text reported', async () => {
    const projectId = (await appDb.db.query('INSERT INTO projects (name) VALUES ($1) RETURNING id', [`csedge-proj-${randomUUID()}`])).rows[0].id as string;
    projectIds.push(projectId);
    const principalId =
      (await appDb.db.query("SELECT id FROM principals WHERE kind = 'service' ORDER BY created_at LIMIT 1")).rows[0]?.id ?? TEST_PRINCIPAL_ID;
    // A CallContext memoises its scope answer, so every tool call below gets its own (as a request does).
    const ctxFor = () =>
      ({
        connectionId: CONN,
        call: testCallContext(
          { requestId: `req-${randomUUID()}`, actor: 'csedge-actor', declared: { connectionId: CONN } },
          { status: 'resolved', id: principalId, kind: 'service', handle: 'instance', role: 'service' }
        ),
      }) as any;
    await routes.routeExecutor('project_switch', { project: projectId }, ctxFor());

    const decision = await routes.routeExecutor(
      'decision_record',
      { decisionType: 'architecture', title: `${marker} decision`, description: 'd', rationale: 'r', impactLevel: 'medium' },
      ctxFor()
    );
    const decisionId: string = decision.structuredContent!.decision.id;
    const task = await routes.routeExecutor('task_create', { title: `${marker} task` }, ctxFor());
    const taskId: string = (respText(task).match(/ID:\s*([0-9a-f-]{36})/i) ?? [])[1] ?? task.structuredContent?.task?.id;
    expect(taskId).toMatch(/^[0-9a-f-]{36}$/);
    await routes.routeExecutor('branch_close', {}, ctxFor());

    const newId = randomUUID();
    pinNextContextId(newId);
    const resp = await routes.routeExecutor(
      'context_store',
      {
        content: `${marker} the store under test`,
        type: 'discussion',
        tags: [`decision:${id8(decisionId)}`, 'task:deadbeef'],
        links: [
          { task: id8(taskId) }, // good: shorthand
          { context: newId }, // self-link: the new record's own id
          { edgeType: 'frobnicates', to: id8(decisionId), toType: 'decision' }, // unknown edge type
          { decision: 'cafe1234' }, // unresolvable ref
        ],
      },
      ctxFor()
    );

    const rows = (
      await appDb.db.query(
        `SELECT from_id::text AS from_id, to_id::text AS to_id, edge_type, mint_via, provenance_class
           FROM links WHERE from_id = $1 ORDER BY edge_type, to_id`,
        [newId]
      )
    ).rows;
    expect(rows).toEqual([
      { from_id: newId, to_id: decisionId, edge_type: 'decided_by', mint_via: 'tag', provenance_class: 'declared' },
      { from_id: newId, to_id: taskId, edge_type: 'informs', mint_via: 'links-param', provenance_class: 'declared' },
    ]);

    const text = respText(resp);
    expect(text).toContain(`ID: ${newId}`);
    expect(text).toContain('Tag edges skipped:\n   - task "deadbeef" not found in this project');
    expect(text).toContain('self-link skipped (a record cannot link to itself)');
    expect(text).toContain('unknown edgeType "frobnicates"');
    expect(text).toContain('decision "cafe1234" not found in this project');
    expect(text).toContain(`decided_by → decision ${decisionId} (via tag "decision:${id8(decisionId)}")`);
    expect(text).toContain(`informs → task ${taskId} (via links)`);

    const ctxOut = resp.structuredContent!.context;
    expect(ctxOut.tagEdgeSkips).toEqual([
      { ref: 'deadbeef', toType: 'task', reason: 'task "deadbeef" not found in this project', code: 'not_found' },
    ]);
    expect(ctxOut.linkWarnings.map((w: { reason: string }) => w.reason)).toEqual([
      'self-link skipped (a record cannot link to itself)',
      expect.stringContaining('unknown edgeType "frobnicates"'),
      'decision "cafe1234" not found in this project',
    ]);
    expect(ctxOut.tagEdgesMinted).toBe(1);
  });
});
