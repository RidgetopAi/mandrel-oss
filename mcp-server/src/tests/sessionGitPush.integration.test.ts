/**
 * session_git_push runs on the unit of work, strict, against the RUN database (op_events exists,
 * migration 129). It is driven through its real route handler with a CallContext, as
 * contextBulkDelete.integration.test.ts does for the bulk archive.
 *
 * To force an op_events append failure the test wraps the clients the process pool hands out (a spy on
 * `db.connect`); no production test seam exists. Every row assertion filters by this test's own ids.
 *
 * Needs DATABASE_NAME/USER/PASSWORD (+HOST/PORT) or GITPUSH_DB_*; no default (helpers/scratchTestDb.ts).
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { testCallContext, TEST_PRINCIPAL_ID } from './helpers/testCallContext.js';

const DB = requireScratchDb('GITPUSH');
const FAILING_INSERT = 'INSERT INTO op_events (op_id) VALUES (NULL)';

let appDb: typeof import('../config/database.js');
let handler: typeof import('../handlers/sessionGitPush.js');
let instancePrincipalId: string;

const projectIds: string[] = [];
let failOpEventInsert = false;
const restores: Array<() => void> = [];
const textOf = (a: unknown): string => String(typeof a === 'string' ? a : (a as { text: string }).text);

/** A 40-hex sha that is unique to this run. */
const sha = (): string => (randomUUID() + randomUUID()).replace(/-/g, '').slice(0, 40);

/** Wrap the clients the process pool hands out so the op_events INSERT can be made to fail. */
function installRecorder(): void {
  const origConnect = appDb.db.connect.bind(appDb.db) as unknown as () => Promise<any>;
  const spy = vi.spyOn(appDb.db as any, 'connect').mockImplementation((async (...a: unknown[]) => {
    if (typeof a[0] === 'function') return (origConnect as any)(...a);
    const c = await origConnect();
    const orig = c.query.bind(c) as (...x: unknown[]) => Promise<unknown>;
    const origRelease = c.release.bind(c);
    c.query = async (...x: unknown[]) => {
      if (failOpEventInsert && textOf(x[0]).startsWith('INSERT INTO op_events')) return orig(FAILING_INSERT);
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

async function newProjectWithSession(): Promise<{ projectId: string; sessionId: string }> {
  const projectId = (await appDb.db.query('INSERT INTO projects (name) VALUES ($1) RETURNING id', [`gitpush-proj-${randomUUID()}`])).rows[0].id as string;
  projectIds.push(projectId);
  const sessionId = (await appDb.db.query(`INSERT INTO sessions (project_id, agent_type, display_id) VALUES ($1, 'test', $2) RETURNING id`, [projectId, `gp-${randomUUID().slice(0, 8)}`])).rows[0].id as string;
  return { projectId, sessionId };
}

const count = async (table: string, projectId: string): Promise<number> =>
  Number((await appDb.db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id = $1`, [projectId])).rows[0].n);
const eventsFor = async (projectId: string) =>
  (await appDb.db.query(`SELECT * FROM op_events WHERE op_id = 'session_git_push' AND project_id = $1 ORDER BY seq`, [projectId])).rows;

const callFor = () =>
  testCallContext(
    { requestId: `req-${randomUUID()}`, actor: 'declared-actor', declared: { connectionId: 'conn-gitpush' } },
    { status: 'resolved', id: instancePrincipalId, kind: 'service', handle: 'instance', role: 'service' }
  );

beforeAll(async () => {
  vi.stubEnv('DATABASE_NAME', DB.name);
  vi.stubEnv('DATABASE_USER', DB.user);
  vi.stubEnv('DATABASE_PASSWORD', DB.password);
  vi.stubEnv('DATABASE_HOST', DB.host);
  vi.stubEnv('DATABASE_PORT', DB.port);
  appDb = await import('../config/database.js');
  handler = await import('../handlers/sessionGitPush.js');
  instancePrincipalId = (await appDb.db.query("SELECT id FROM principals WHERE kind = 'service' ORDER BY created_at LIMIT 1")).rows[0]?.id ?? TEST_PRINCIPAL_ID;
});

afterAll(async () => {
  try {
    await appDb.db.query('DELETE FROM op_events WHERE project_id = ANY($1::uuid[])', [projectIds]);
    await appDb.db.query('DELETE FROM sessions WHERE project_id = ANY($1::uuid[])', [projectIds]);
    await appDb.db.query('DELETE FROM projects WHERE id = ANY($1::uuid[])', [projectIds]);
    await appDb.db.end();
  } finally {
    vi.unstubAllEnvs();
  }
});

beforeEach(() => {
  failOpEventInsert = false;
  installRecorder();
});
afterEach(() => {
  while (restores.length) restores.pop()!();
});

describe('session_git_push', () => {
  test('one call writes every row and exactly one op_events row, in the same transaction', async () => {
    const { projectId, sessionId } = await newProjectWithSession();
    const call = callFor();
    const good = sha();

    const res = await handler.handleSessionGitPush({
      sessionId, projectId,
      commits: [
        { sha: good, message: 'm', files: [{ path: 'a.ts', linesAdded: 3, linesRemoved: 1 }, { path: 'b.ts', linesAdded: 2 }] },
        { sha: 'not-a-sha' },
      ],
    }, { call });

    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      action: 'git_push', commitsCreated: 1, commitsSkipped: 1, filesCreated: 2, linksCreated: 1, totalCommitsProcessed: 2,
    });
    expect(await count('git_commits', projectId)).toBe(1);
    expect(await count('git_file_changes', projectId)).toBe(2);
    expect(await count('commit_session_links', projectId)).toBe(1);
    const agg = (await appDb.db.query('SELECT files_modified_count, lines_added, lines_deleted, lines_net FROM sessions WHERE id = $1', [sessionId])).rows[0];
    expect(agg).toEqual({ files_modified_count: 2, lines_added: 5, lines_deleted: 1, lines_net: 4 });

    const events = await eventsFor(projectId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op_id: 'session_git_push', effect: 'write', outcome: 'ok', target_type: null, target_id: null,
      project_id: projectId, principal_id: instancePrincipalId, actor: 'declared-actor', session_id: sessionId,
      request_id: call.requestId, entry: 'mcp',
    });
    expect(events[0].data).toEqual({
      commitsCreated: 1, commitsSkipped: 1, filesCreated: 2, linksCreated: 1, totalCommitsProcessed: 2,
    });
    // Same transaction: the event row committed with the commit row (xmin is the writing transaction's id).
    const sameTx = (await appDb.db.query(
      `SELECT (SELECT xmin::text FROM git_commits WHERE project_id = $1) = (SELECT xmin::text FROM op_events WHERE op_id = 'session_git_push' AND project_id = $1) AS same`,
      [projectId])).rows[0].same;
    expect(sameTx).toBe(true);
  });

  test('a repeat creates nothing and links nothing, and the session file totals do not double', async () => {
    const { projectId, sessionId } = await newProjectWithSession();
    const body = { sessionId, projectId, commits: [{ sha: sha(), files: [{ path: 'a.ts', linesAdded: 4 }] }] };
    await handler.handleSessionGitPush(body, { call: callFor() });

    const again = await handler.handleSessionGitPush(body, { call: callFor() });

    expect(again.structuredContent).toMatchObject({ commitsCreated: 0, commitsSkipped: 1, filesCreated: 0, linksCreated: 0, totalCommitsProcessed: 1 });
    expect(await count('git_commits', projectId)).toBe(1);
    expect((await appDb.db.query('SELECT lines_added FROM sessions WHERE id = $1', [sessionId])).rows[0].lines_added).toBe(4);
  });

  test('with the event append forced to fail, no git_commits row is written and the call errors', async () => {
    const { projectId, sessionId } = await newProjectWithSession();
    failOpEventInsert = true;

    const res = await handler.handleSessionGitPush(
      { sessionId, projectId, commits: [{ sha: sha(), files: [{ path: 'a.ts', linesAdded: 1 }] }] },
      { call: callFor() }
    );

    expect(res.isError).toBe(true);
    expect(await count('git_commits', projectId)).toBe(0);
    expect(await count('git_file_changes', projectId)).toBe(0);
    expect(await count('commit_session_links', projectId)).toBe(0);
    expect((await appDb.db.query('SELECT COUNT(*) AS n FROM session_files WHERE session_id = $1', [sessionId])).rows[0].n).toBe('0');
    expect(await eventsFor(projectId)).toHaveLength(0);
  });

  test('an unknown session fails the whole write: nothing is kept', async () => {
    const { projectId } = await newProjectWithSession();
    const res = await handler.handleSessionGitPush(
      { sessionId: randomUUID(), projectId, commits: [{ sha: sha(), files: [{ path: 'a.ts' }] }] },
      { call: callFor() }
    );
    expect(res.isError).toBe(true);
    expect(await count('git_commits', projectId)).toBe(0);
    expect(await eventsFor(projectId)).toHaveLength(0);
  });

  test('the op rejects an empty commit list and a missing session id', async () => {
    const { validateToolArguments } = await import('../middleware/validation.js');
    expect(() => validateToolArguments('session_git_push', { sessionId: randomUUID(), projectId: randomUUID(), commits: [{ sha: sha() }] })).not.toThrow();
    expect(() => validateToolArguments('session_git_push', { sessionId: randomUUID(), projectId: randomUUID(), commits: [] })).toThrow();
    expect(() => validateToolArguments('session_git_push', { projectId: randomUUID(), commits: [{ sha: sha() }] })).toThrow();
  });
});
