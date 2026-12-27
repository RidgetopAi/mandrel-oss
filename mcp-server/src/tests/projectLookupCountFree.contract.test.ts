/**
 * PROJECT LOOKUP STOPS COUNTING EVERY CONTEXT (Track D D-3).
 *
 * `getProject()` used to compute COUNT(c.id) over `contexts` on EVERY call, yet 30+ callers
 * use it only as a name/id resolver. The fix is a count-free `resolveProject()` that the
 * event logger, the write echo, binding resolution, session resolution and the write
 * routes now use; the callers that DISPLAY a count (project_info, project_list, switch,
 * briefing) keep `getProject()` / `listProjects()`, whose count is a `count(*)` subquery.
 *
 * Instrument: a QUERY-RECORDING FAKE of the pool (`db`). It records every statement and
 * answers from a seeded in-memory projects/contexts set; a count statement is evaluated
 * HONOURING the predicates present in its SQL text — in particular the archived filter — so
 * a regression that drops `archived_at IS NULL` changes the number, and a regression that
 * routes a resolver through the counting lookup shows up as a recorded statement over
 * `contexts`.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';

interface FakeProject {
  id: string; name: string; description: string | null; status: string;
  created_at: Date; updated_at: Date; git_repo_url: string | null;
  root_directory: string | null; metadata: Record<string, unknown>;
}
interface FakeContext { project_id: string; archived_at: Date | null }

const ID_BIG = '11111111-1111-4111-8111-111111111111';
const ID_EMPTY = '22222222-2222-4222-8222-222222222222';
const NAME_BIG = 'big-project';
const NAME_EMPTY = 'empty-project';
const LIVE = 5;
const ARCHIVED = 3;

const T = new Date('2026-01-01T00:00:00Z');
const projects: FakeProject[] = [
  { id: ID_BIG, name: NAME_BIG, description: 'd', status: 'active', created_at: T, updated_at: T, git_repo_url: null, root_directory: null, metadata: {} },
  { id: ID_EMPTY, name: NAME_EMPTY, description: null, status: 'active', created_at: T, updated_at: T, git_repo_url: null, root_directory: null, metadata: {} },
];
const contexts: FakeContext[] = [
  ...Array.from({ length: LIVE }, () => ({ project_id: ID_BIG, archived_at: null })),
  ...Array.from({ length: ARCHIVED }, () => ({ project_id: ID_BIG, archived_at: T })),
];

const statements: string[] = [];

/** Evaluate the scalar count(*) subquery over `contexts`, honouring the archived predicate. */
function countFor(sql: string, projectId: string): number {
  const liveOnly = /archived_at\s+IS\s+NULL/i.test(sql);
  return contexts.filter((c) => c.project_id === projectId && (!liveOnly || c.archived_at === null)).length;
}

const fakeQuery = vi.fn(async (sql: string, params: unknown[] = []) => {
  statements.push(sql);
  if (/INSERT INTO analytics_events/i.test(sql)) {
    return { rows: [{ event_id: 'e'.repeat(36), timestamp: T }] };
  }
  if (/FROM projects p/i.test(sql)) {
    const field = /WHERE p\.id\s*=/i.test(sql) ? 'id' : /WHERE p\.name\s*=/i.test(sql) ? 'name' : null;
    const rows = projects
      .filter((p) => field === null || (p as any)[field] === params[0])
      .map((p) => (/count\(/i.test(sql) ? { ...p, context_count: String(countFor(sql, p.id)) } : { ...p }));
    return { rows };
  }
  return { rows: [] };
});

vi.mock('../config/database.js', () => ({
  db: { query: (...a: any[]) => (fakeQuery as any)(...a), on: () => undefined, connect: vi.fn() },
  initializeDatabase: vi.fn(),
  closeDatabase: vi.fn(),
}));

// The lookup service resolves `isActive` / the current project through the ambient binding
// first; pin it so no session/DB machinery runs below the handler either.
vi.mock('../services/effectiveProjectScope.js', async (orig) => ({
  ...(await orig<typeof import('../services/effectiveProjectScope.js')>()),
  boundProjectInForce: vi.fn(async () => ({ id: '11111111-1111-4111-8111-111111111111' })),
}));

const { projectHandler } = await import('../handlers/project.js');

/** Statements that touch `contexts` at all, or count anything. */
const touchingContexts = () => statements.filter((s) => /\bcontexts\b/i.test(s) || /count\s*\(/i.test(s));

beforeEach(() => {
  statements.length = 0;
  fakeQuery.mockClear();
  vi.restoreAllMocks();
  // isActive is measured against the caller's current project; pin it so no session/DB
  // machinery runs (this file is about the project lookup statement, not session scope).
  vi.spyOn(projectHandler, 'getCurrentProjectId').mockResolvedValue(ID_BIG);
});

describe('(1) the count-free resolver issues no statement over contexts', () => {
  test('resolveProject by id and by name', async () => {
    const byId = await projectHandler.resolveProject(ID_BIG);
    const byName = await projectHandler.resolveProject(NAME_BIG);
    expect(byId?.id).toBe(ID_BIG);
    expect(byName?.id).toBe(ID_BIG);
    expect(byName?.name).toBe(NAME_BIG);
    expect(byId?.isActive).toBe(true);
    // "not measured", not a fabricated 0
    expect(byId?.contextCount).toBeUndefined();
    expect(await projectHandler.resolveProject('no-such-project')).toBeNull();
    expect(statements.length).toBe(3);
    expect(touchingContexts()).toEqual([]);
  });

  test('getCurrentProjectResolved issues no statement over contexts', async () => {
    const p = await projectHandler.getCurrentProjectResolved();
    expect(p?.id).toBe(ID_BIG);
    expect(touchingContexts()).toEqual([]);
  });

  test('the EVENT LOGGER resolves the current project without counting contexts', async () => {
    vi.spyOn(projectHandler, 'getCurrentProjectId').mockResolvedValue(ID_BIG);
    const { logEvent } = await import('../middleware/eventLogger.js');
    const id = await logEvent({ actor: 'system', event_type: 'test_event', session_id: 'sess-1' } as any);
    expect(id).not.toBe('error');
    const insert = fakeQuery.mock.calls.find(([s]) => /INSERT INTO analytics_events/i.test(s as string))!;
    expect((insert[1] as unknown[])[1]).toBe(ID_BIG); // attributed to the current project
    expect(touchingContexts()).toEqual([]);
  });

  test('the WRITE ECHO resolves the project name without counting contexts', async () => {
    const { buildWriteEcho } = await import('../utils/projectEcho.js');
    const echo = await buildWriteEcho(ID_BIG, true);
    expect(echo).toContain(NAME_BIG);
    expect(touchingContexts()).toEqual([]);
  });

  test('BINDING resolution of an explicit project name does not count contexts', async () => {
    const { resolveProjectBinding } = await import('../services/projectBinding.js');
    const r = await resolveProjectBinding('context_search', { project: NAME_BIG }, NAME_BIG);
    expect(r.projectId).toBe(ID_BIG);
    expect(r.bound).toBe(true);
    expect(touchingContexts()).toEqual([]);
  });

  test('getInteractiveProject resolves the rung-3 record without counting contexts', async () => {
    vi.spyOn(projectHandler, 'getInteractiveProjectId').mockResolvedValue(ID_BIG);
    const p = await projectHandler.getInteractiveProject();
    expect(p?.id).toBe(ID_BIG);
    expect(p?.name).toBe(NAME_BIG);
    expect(touchingContexts()).toEqual([]);
  });

  test('the SWITCH VALIDATOR target lookup does not count contexts', async () => {
    // The validator class is module-private, so assert on its source: the target lookup
    // (which reads only .status) must go through the count-free resolver.
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../services/projectSwitchValidator.ts', import.meta.url), 'utf8');
    const body = src.slice(src.indexOf('private static async validateTargetProject'));
    const fn = body.slice(0, body.indexOf('\n  }\n'));
    expect(fn).toMatch(/handler\.resolveProject\(/);
    expect(fn).not.toMatch(/handler\.getProject\(/);
  });
});

describe('(2) display callers still return count(*) of LIVE contexts', () => {
  test('getProject: live count by default, archived included only on request', async () => {
    const live = await projectHandler.getProject(ID_BIG);
    expect(live?.contextCount).toBe(LIVE);
    const all = await projectHandler.getProject(NAME_BIG, true);
    expect(all?.contextCount).toBe(LIVE + ARCHIVED);
    const empty = await projectHandler.getProject(ID_EMPTY);
    expect(empty?.contextCount).toBe(0);
  });

  test('listProjects(includeStats): same counts; without stats no count is issued', async () => {
    const list = await projectHandler.listProjects(true);
    expect(list.find((p) => p.id === ID_BIG)?.contextCount).toBe(LIVE);
    expect(list.find((p) => p.id === ID_EMPTY)?.contextCount).toBe(0);
    const withArchived = await projectHandler.listProjects(true, true);
    expect(withArchived.find((p) => p.id === ID_BIG)?.contextCount).toBe(LIVE + ARCHIVED);

    statements.length = 0;
    const bare = await projectHandler.listProjects(false);
    expect(bare.every((p) => p.contextCount === undefined)).toBe(true);
    expect(touchingContexts()).toEqual([]);
  });

  test('the count statement is a count(*) (index-servable), never COUNT(c.id)', async () => {
    await projectHandler.getProject(ID_BIG);
    await projectHandler.listProjects(true);
    const counting = statements.filter((s) => /count\s*\(/i.test(s));
    expect(counting.length).toBe(2);
    for (const s of counting) {
      expect(s).toMatch(/count\(\*\)/i);
      expect(s).not.toMatch(/count\(\s*c\.id\s*\)/i);
      expect(s).toMatch(/archived_at\s+IS\s+NULL/i);
    }
  });
});
