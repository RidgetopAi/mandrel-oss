/**
 * latestSessionProject — the one-row replacement for the app-wide "fetch every session"
 * (mandrel-refactor W1.3, Track D D-1).
 *
 * THE PROBLEM: the frontend's ProjectContext fetched EVERY session — each with a per-row
 * child-count subquery — only to read the most recent one's project as a fallback. 19% of
 * prod DB time. `ProjectService.getLatestSessionProject` answers exactly that question in
 * one row.
 *
 * WHAT IS ASSERTED (against the real migrated schema — this is a `describeDb` suite):
 *   1. it returns the NEWEST session's project within the caller's scope;
 *   2. a project OUTSIDE the scope is excluded even when its session is the newest overall
 *      (the accessible-projects filter is the load-bearing line);
 *   3. it issues EXACTLY ONE SQL statement and that statement has LIMIT 1 and no count
 *      subquery;
 *   4. SAME ANSWER AS BEFORE: for the same seeded data, it names the same project the old
 *      client-side pick (`selectMostRecentSessionProject` over `getAllSessions`) chose;
 *   5. the empty scope / a scope with no qualifying session answers null, never "any".
 */
import { Pool } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { describeDb, contractDbConfig } from './helpers/dbContractGate';
import { ProjectService } from '../services/project';
import { db } from '../database/connection';
import { projectsScope } from '../services/projectListScope';
import { UNASSIGNED_PROJECT_ID, UUID_REGEX } from '../utils/uuid';

/**
 * TRANSCRIPTION of the pre-change client pick (frontend/src/contexts/projectResolution.ts
 * `selectMostRecentSessionProject`) applied to the rows `getAllSessions` returns: valid
 * non-sentinel project ids, newest first by `last_activity_at || started_at || created_at`
 * (the list payload carries only `created_at` = started_at), first one that maps to a real
 * project in the list. Kept here as the ORACLE the new endpoint must agree with.
 */
function oldClientPick(
  sessions: Array<{ project_id: string | null; created_at: Date | string | null }>,
  visibleProjectIds: Set<string>,
): string | null {
  const ts = (v: Date | string | null) => (v ? new Date(v).getTime() : 0);
  const candidates = sessions
    .filter(
      (s) => !!s.project_id && s.project_id !== UNASSIGNED_PROJECT_ID && UUID_REGEX.test(s.project_id),
    )
    .sort((a, b) => ts(b.created_at) - ts(a.created_at));
  for (const s of candidates) {
    if (visibleProjectIds.has(s.project_id as string)) return s.project_id as string;
  }
  return null;
}

describeDb('ProjectService.getLatestSessionProject (DB integration)', () => {
  let pool: Pool;
  const A = uuidv4(); // accessible, older session
  const B = uuidv4(); // accessible, NEWEST accessible session
  const C = uuidv4(); // INACCESSIBLE, newest overall
  const D = uuidv4(); // accessible, but never any session
  const sessionIds: string[] = [];

  const insertSession = async (projectId: string | null, minutesAgo: number) => {
    const id = uuidv4();
    sessionIds.push(id);
    await pool.query(
      `INSERT INTO sessions (id, project_id, agent_type, display_id, started_at)
       VALUES ($1, $2, 'claude-code', $3, now() - ($4 || ' minutes')::interval)`,
      [id, projectId, `lsp-${id.slice(0, 8)}`, String(minutesAgo)],
    );
    return id;
  };

  beforeAll(async () => {
    pool = new Pool({ ...contractDbConfig });
    for (const [id, tag] of [[A, 'a'], [B, 'b'], [C, 'c'], [D, 'd']] as const) {
      await pool.query(
        `INSERT INTO projects (id, name, status) VALUES ($1, $2, 'active')`,
        [id, `latest-session-${tag}-${id.slice(0, 8)}`],
      );
    }
    await insertSession(A, 300);
    await insertSession(B, 120);
    await insertSession(C, 2); // newest project session — but C is not in scope
    await insertSession(null, 1); // newer still, no project at all
  });

  afterAll(async () => {
    await pool.query('DELETE FROM sessions WHERE id = ANY($1::uuid[])', [sessionIds]);
    await pool.query('DELETE FROM projects WHERE id = ANY($1::uuid[])', [[A, B, C, D]]);
    await pool.end();
  });

  it('returns the newest session\'s project within scope — and excludes an inaccessible project', async () => {
    const row = await ProjectService.getLatestSessionProject(projectsScope([A, B, D]));
    expect(row).not.toBeNull();
    // C holds the newest session overall; it must NOT win, because it is out of scope.
    expect(row!.project_id).toBe(B);
    expect(row!.project_name).toMatch(/^latest-session-b-/);
  });

  it('with C in scope, C wins (proves the exclusion above is the scope, not the data)', async () => {
    const row = await ProjectService.getLatestSessionProject(projectsScope([A, B, C]));
    expect(row!.project_id).toBe(C);
  });

  it('issues EXACTLY ONE SQL statement: LIMIT 1, no count subquery', async () => {
    const spy = jest.spyOn(db, 'query');
    try {
      await ProjectService.getLatestSessionProject(projectsScope([A, B, D]));
      expect(spy).toHaveBeenCalledTimes(1);
      const sql = String(spy.mock.calls[0][0]);
      expect(sql).toMatch(/LIMIT 1\b/i);
      expect(sql).not.toMatch(/COUNT\s*\(/i);
      expect(sql).not.toMatch(/\bcontexts\b|\btasks\b|\bdecisions\b/i);
    } finally {
      spy.mockRestore();
    }
  });

  it('is the SAME pick the old client made over the full list, for the same data', async () => {
    for (const ids of [[A, B, D], [A, B, C], [A], [D], [A, D]]) {
      const scope = projectsScope(ids);
      const all = await ProjectService.getAllSessions({ scope });
      const expected = oldClientPick(all, new Set(ids));
      const row = await ProjectService.getLatestSessionProject(scope);
      expect(row?.project_id ?? null).toBe(expected);
    }
  });

  it('answers null when nothing in scope qualifies (never falls back to "any project")', async () => {
    expect(await ProjectService.getLatestSessionProject(projectsScope([D]))).toBeNull();
    expect(await ProjectService.getLatestSessionProject(projectsScope([]))).toBeNull();
  });

  it('skips the UNASSIGNED sentinel project', async () => {
    const row = await ProjectService.getLatestSessionProject(
      projectsScope([UNASSIGNED_PROJECT_ID, A]),
    );
    expect(row?.project_id).toBe(A);
  });
});
