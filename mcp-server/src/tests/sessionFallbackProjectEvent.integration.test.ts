/**
 * The fallback personal project a session start creates when no project resolves is written as ONE unit of work:
 * its INSERT and exactly one `project_create` op_events row naming it commit together or not at all.
 *
 * Driven the way the /mcp connect path drives it: resolveOrCreateSession('mcp_initialize', conn, actor, 'connect')
 * inside runWithProjectScope. The three earlier rungs of the resolution order are forced empty with test doubles
 * (effectiveProjectRecord, readBootstrapProject, projectHandler.getCurrentProjectId), because a shared scratch DB
 * may hold projects that would otherwise resolve. projects.name is UNIQUE, so every case begins with no fallback
 * row and asserts its project was created IN THAT CASE (a row reused from another case would hide a failure).
 *
 * To witness which client ran each statement and to force the op_events append to fail, the test wraps the clients
 * the process pool hands out (a spy on `db.connect`, as sessionStartUow.integration.test.ts does).
 *
 * Needs DATABASE_NAME/USER/PASSWORD (+HOST/PORT) or SESSFALLBACKPROJ_DB_*; no default (helpers/scratchTestDb.ts).
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { testCallContext } from './helpers/testCallContext.js';

const DB = requireScratchDb('SESSFALLBACKPROJ');
const FAILING_INSERT = 'INSERT INTO op_events (op_id) VALUES (NULL)';
const FALLBACK_NAME = 'Personal Project';
/** A fixture principal that is NOT the instance (service) principal. */
const FIXTURE_PRINCIPAL_ID = '00000000-0000-4000-8000-0000000007a8';

vi.mock('../services/projectLookup.js', async (orig) => ({
  ...(await orig<typeof import('../services/projectLookup.js')>()),
  effectiveProjectRecord: vi.fn(async () => null),
}));
vi.mock('../repos/projectsRepo.js', async (orig) => ({
  ...(await orig<typeof import('../repos/projectsRepo.js')>()),
  readBootstrapProject: vi.fn(async () => ({ rows: [] })),
}));

let appDb: typeof import('../config/database.js');
let routes: typeof import('../routes/index.js');
let scope: typeof import('../services/effectiveProjectScope.js');
let handlerMod: typeof import('../handlers/project.js');

const actors: string[] = [];
let seq = 0;
const uniq = (): string => `${Date.now().toString(36)}${(seq += 1)}`;
const marker = `sessfbproj${uniq()}`;

interface Stmt { client: number; text: string }
let timeline: Stmt[] = [];
let failOpEventInsert = false;
let clientSeq = 0;
const restores: Array<() => void> = [];
const textOf = (a: unknown): string => String(typeof a === 'string' ? a : (a as { text: string }).text);

function installRecorders(): void {
  const origConnect = appDb.db.connect.bind(appDb.db) as unknown as () => Promise<any>;
  const spy = vi.spyOn(appDb.db as any, 'connect').mockImplementation((async (...a: unknown[]) => {
    if (typeof a[0] === 'function') return (origConnect as any)(...a);
    const c = await origConnect();
    const id = (clientSeq += 1);
    const orig = c.query.bind(c) as (...x: unknown[]) => Promise<unknown>;
    const origRelease = c.release.bind(c);
    c.query = async (...x: unknown[]) => {
      const text = textOf(x[0]);
      timeline.push({ client: id, text });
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

async function removeFallbackRows(): Promise<void> {
  const ids = (await appDb.db.query('SELECT id FROM projects WHERE name = $1', [FALLBACK_NAME])).rows.map((r: { id: string }) => r.id);
  if (ids.length === 0) return;
  await appDb.db.query('DELETE FROM op_events WHERE project_id = ANY($1::uuid[]) OR target_id = ANY($1::uuid[])', [ids]);
  await appDb.db.query('DELETE FROM analytics_events WHERE project_id = ANY($1::uuid[])', [ids]);
  await appDb.db.query('DELETE FROM sessions WHERE project_id = ANY($1::uuid[])', [ids]);
  await appDb.db.query('DELETE FROM projects WHERE id = ANY($1::uuid[])', [ids]);
}

const fallbackRows = async () =>
  (await appDb.db.query('SELECT id, name, metadata FROM projects WHERE name = $1', [FALLBACK_NAME])).rows as Array<{ id: string; name: string; metadata: any }>;
const projectEvents = async (projectId: string) =>
  (await appDb.db.query("SELECT * FROM op_events WHERE target_type = 'project' AND target_id = $1", [projectId])).rows;

/** The connect path: resolveOrCreateSession inside runWithProjectScope, with an optional CallContext in scope. */
async function connect(actor: string, call: ReturnType<typeof testCallContext> | undefined): Promise<string> {
  const conn = `${marker}-conn-${uniq()}`;
  timeline = [];
  return scope.runWithProjectScope({ connectionId: conn, actor, call }, () =>
    routes.resolveOrCreateSession('mcp_initialize', conn, actor, 'connect')
  );
}
const newActor = (): string => {
  const a = `${marker}-actor-${uniq()}`;
  actors.push(a);
  return a;
};

beforeAll(async () => {
  vi.stubEnv('DATABASE_NAME', DB.name);
  vi.stubEnv('DATABASE_USER', DB.user);
  vi.stubEnv('DATABASE_PASSWORD', DB.password);
  vi.stubEnv('DATABASE_HOST', DB.host);
  vi.stubEnv('DATABASE_PORT', DB.port);
  appDb = await import('../config/database.js');
  scope = await import('../services/effectiveProjectScope.js');
  handlerMod = await import('../handlers/project.js');
  routes = await import('../routes/index.js');
});

afterAll(async () => {
  try {
    await removeFallbackRows();
    await appDb.db.query('DELETE FROM op_events WHERE actor = ANY($1::text[])', [actors]);
    await appDb.db.query('DELETE FROM sessions WHERE actor = ANY($1::text[])', [actors]);
    await appDb.db.end();
  } finally {
    vi.unstubAllEnvs();
  }
});

beforeEach(async () => {
  failOpEventInsert = false;
  timeline = [];
  await removeFallbackRows();
  // Rung 1b: no ambient current project.
  vi.spyOn(handlerMod.projectHandler, 'getCurrentProjectId').mockResolvedValue(null as never);
  installRecorders();
});
afterEach(async () => {
  while (restores.length) restores.pop()!();
  vi.restoreAllMocks();
  await removeFallbackRows();
});

describe('the session fallback personal project and its project_create event', () => {
  test('with a CallContext in scope: the project is created in this case and one project_create event names it and the call principal', async () => {
    expect(await fallbackRows()).toHaveLength(0);
    const actor = newActor();
    const call = testCallContext(
      { requestId: `req-${randomUUID()}`, actor },
      { status: 'resolved', id: FIXTURE_PRINCIPAL_ID, kind: 'human', handle: 'fixture', role: 'admin' }
    );
    const sid = await connect(actor, call);

    const rows = await fallbackRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata.ts010_fallback).toBe(true);
    const projectId = rows[0].id;
    const session = (await appDb.db.query('SELECT project_id FROM sessions WHERE id = $1', [sid])).rows[0];
    expect(session.project_id).toBe(projectId);

    const ev = await projectEvents(projectId);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({
      op_id: 'project_create', target_type: 'project', target_id: projectId, project_id: projectId,
      principal_id: FIXTURE_PRINCIPAL_ID, request_id: call.requestId, outcome: 'ok',
    });
  });

  test('with no CallContext in scope: the project is still created in this case and one project_create event names it', async () => {
    expect(await fallbackRows()).toHaveLength(0);
    const actor = newActor();
    const sid = await connect(actor, undefined);

    const rows = await fallbackRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata.ts010_fallback).toBe(true);
    const projectId = rows[0].id;
    expect((await appDb.db.query('SELECT project_id FROM sessions WHERE id = $1', [sid])).rows[0].project_id).toBe(projectId);

    const ev = await projectEvents(projectId);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ op_id: 'project_create', target_type: 'project', target_id: projectId, project_id: projectId, principal_id: null });
  });

  test('when the op_events append fails: the project INSERT and the failing append ran on one client, and the project does not exist afterwards', async () => {
    expect(await fallbackRows()).toHaveLength(0);
    failOpEventInsert = true;
    const actor = newActor();
    const call = testCallContext({ requestId: `req-${randomUUID()}`, actor }, { status: 'resolved', id: FIXTURE_PRINCIPAL_ID, kind: 'human', handle: 'fixture', role: 'admin' });
    await connect(actor, call).catch(() => undefined);

    const insertProject = timeline.find((s) => /^\s*INSERT INTO projects/.test(s.text));
    const append = timeline.find((s) => s.text.startsWith('INSERT INTO op_events'));
    expect(insertProject).toBeDefined();
    expect(append).toBeDefined();
    expect(insertProject!.client).toBe(append!.client);
    const unit = timeline.filter((s) => s.client === insertProject!.client).map((s) => s.text);
    expect(unit.indexOf('BEGIN')).toBeGreaterThanOrEqual(0);
    expect(unit.findIndex((t) => /^\s*INSERT INTO projects/.test(t))).toBeGreaterThan(unit.indexOf('BEGIN'));
    expect(unit).toContain('ROLLBACK');
    expect(unit).not.toContain('COMMIT');

    expect(await fallbackRows()).toHaveLength(0);
  });
});
