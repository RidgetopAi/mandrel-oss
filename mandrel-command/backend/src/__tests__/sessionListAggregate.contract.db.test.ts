/**
 * SESSIONS LIST: ONE AGGREGATE PASS, SAME RESULTS.
 *
 * The list used to evaluate 7 correlated subqueries per row (context / decision / task /
 * completed-task counts, then the rate re-embedding task + completed). It now scans each
 * child table once, grouped by session_id, restricted to the page. Three guarantees:
 *
 *   1. EQUIVALENCE — the new SQL and the LEGACY SQL (frozen below, verbatim from before the
 *      change) return identical rows, order and values: default list, a filtered list
 *      (actor; project = RULE 2), and a page beyond the first.
 *   2. NO GROWTH — statement count AND child-table scan loops are the same for a page of 2
 *      and a page of 20. A correlated subquery is ONE statement to the driver but executes
 *      once per row, so the plan's "Actual Loops" on the child tables is what is counted too.
 *   3. DERIVED RATE — task_completion_rate comes from the row's own counts.
 *
 * MUTATION PROOF: (a) drop `archived_at IS NULL` from the new context count, (b) drop the
 * completed filter from the completed-task count, (c) restore per-row correlated subqueries
 * → each turns this suite RED (recorded in the task report).
 */
import { Pool } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { db } from '../database/connection';
import { SessionAnalyticsService } from '../services/sessionAnalytics';
import {
  contextCountSql,
  taskCountSql,
  completedTaskCountSql,
  decisionCountSql,
  taskCompletionRateSql,
} from '../services/sessionCounts';
import { contractDbConfig, describeDb } from './helpers/dbContractGate';
import { allProjects, projectsScope } from '../services/projectListScope';

/** The pre-change list query, reconstructed around the legacy per-row builders. */
function legacySql(whereClause: string, limitIdx: number, projRef?: string): string {
  return `
        SELECT
          s.id, s.display_id, s.project_id, s.title, s.description, s.session_goal, s.tags,
          s.updated_at, s.started_at, s.ended_at, s.last_activity_at, s.last_heartbeat_at,
          s.last_explicit_heartbeat_at, s.expect_next_within_sec, s.creation_reason,
          s.input_tokens, s.output_tokens, s.total_tokens, s.tasks_updated, s.lines_added,
          s.lines_deleted, s.lines_net, s.files_modified_count, s.productivity_score,
          s.activity_count,
          p.name as project_name,
          EXTRACT(EPOCH FROM (COALESCE(s.ended_at, CURRENT_TIMESTAMP) - s.started_at)) / 60 as duration_minutes,
          ${contextCountSql('s', projRef)} as contexts_count,
          ${taskCountSql('s', projRef)} as tasks_count,
          ${completedTaskCountSql('s', projRef)} as tasks_completed_count,
          ${decisionCountSql('s', projRef)} as decisions_count,
          s.status, s.agent_type as type, s.ai_model, s.actor, s.actor_declared,
          ${taskCompletionRateSql('s', projRef)} as task_completion_rate
        FROM sessions s
        LEFT JOIN projects p ON s.project_id = p.id
        ${whereClause}
        ORDER BY s.started_at DESC, s.id DESC
        LIMIT $${limitIdx} OFFSET $${limitIdx + 1}
      `;
}

const CHILD_TABLES = ['contexts', 'tasks', 'technical_decisions'];

describeDb('sessions list: one aggregate pass, same results', () => {
  let pool: Pool;
  const projectA = uuidv4();
  const projectB = uuidv4();
  const ACTOR = `agg-probe-${projectA.slice(0, 8)}`;
  const N_SESSIONS = 24;
  const ids: string[] = [];

  /** Run the service with the query capture on; returns the captured sessions SQL + params. */
  async function capture(opts: Parameters<typeof SessionAnalyticsService.getSessionsList>[0]) {
    const spy = jest.spyOn(db, 'query');
    try {
      const out = await SessionAnalyticsService.getSessionsList(opts);
      const calls = spy.mock.calls.map((c) => ({ text: String(c[0]), params: (c[1] ?? []) as any[] }));
      const listCall = calls.find((c) => /WITH page AS/.test(c.text));
      if (!listCall) throw new Error('list query not issued');
      return { out, calls, listCall };
    } finally {
      spy.mockRestore();
    }
  }

  /** Legacy SQL + params equivalent to a captured new-shape call (same WHERE, same params). */
  function legacyFor(call: { text: string; params: any[] }) {
    const where = /LEFT JOIN projects p ON s\.project_id = p\.id\s*(WHERE[^\n]*)?\s*--/.exec(call.text)?.[1] ?? '';
    const proj = /c\.project_id = (ANY\(\$\d+::uuid\[\]\))/.exec(call.text)?.[1];
    return { text: legacySql(where, call.params.length - 1, proj), params: call.params };
  }

  async function expectSameRows(opts: Parameters<typeof SessionAnalyticsService.getSessionsList>[0]) {
    const { listCall } = await capture(opts);
    const legacy = legacyFor(listCall);
    const [neu, old] = await Promise.all([
      pool.query(listCall.text, listCall.params),
      pool.query(legacy.text, legacy.params),
    ]);
    expect(old.rows.length).toBeGreaterThan(0);
    expect(neu.rows.length).toBe(old.rows.length);
    for (let i = 0; i < old.rows.length; i++) {
      // Row by row, field by field. COUNT(*) is bigint (string) in both shapes; the COALESCE
      // around the old subqueries and the new join columns must agree on type too.
      // duration_minutes of a still-open session reads CURRENT_TIMESTAMP, which differs between
      // two statements by the milliseconds between them: compare it to 1s, everything else exactly.
      const { duration_minutes: dNew, ...restNew } = neu.rows[i];
      const { duration_minutes: dOld, ...restOld } = old.rows[i];
      expect(restNew).toEqual(restOld);
      expect(Math.abs(Number(dNew) - Number(dOld))).toBeLessThan(1 / 60);
    }
    return neu.rows;
  }

  async function execPlanLoops(call: { text: string; params: any[] }): Promise<Record<string, number>> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // A semi-join could legitimately be planned as a nested loop; SubPlans (the shape this
      // test guards against) are unaffected by this setting, so pin it for a stable reading.
      await client.query('SET LOCAL enable_nestloop = off');
      const r = await client.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${call.text}`, call.params);
      await client.query('ROLLBACK');
      const loops: Record<string, number> = Object.fromEntries(CHILD_TABLES.map((t) => [t, 0]));
      const walk = (n: any) => {
        if (n['Relation Name'] in loops) loops[n['Relation Name']] += n['Actual Loops'] ?? 1;
        for (const c of n.Plans ?? []) walk(c);
      };
      walk(r.rows[0]['QUERY PLAN'][0].Plan);
      return loops;
    } finally {
      client.release();
    }
  }

  beforeAll(async () => {
    pool = new Pool(contractDbConfig);
    for (const [id, nm] of [[projectA, 'A'], [projectB, 'B']]) {
      await pool.query(`INSERT INTO projects (id, name, description, created_at) VALUES ($1,$2,'agg',NOW())`, [id, `agg-${nm}-${id.slice(0, 8)}`]);
    }
    for (let i = 0; i < N_SESSIONS; i++) {
      const id = uuidv4();
      ids.push(id);
      // i=0,1 tie on started_at (exercises the PK tiebreak); i=2 ended; every 3rd has other actor.
      const started = i < 2 ? `NOW() - INTERVAL '1 day'` : `NOW() - INTERVAL '${i + 1} hours'`;
      await pool.query(
        `INSERT INTO sessions (id, project_id, agent_type, actor, title, started_at, ended_at, last_activity_at)
         VALUES ($1,$2,'claude-code',$3,$4,${started}, ${i === 2 ? 'NOW()' : 'NULL'}, NOW())`,
        [id, projectA, i % 3 === 0 ? 'someone-else' : ACTOR, `agg session ${i}`]
      );
    }
    // Differing child counts: session i gets (i % 5) contexts, (i % 4) decisions, (i % 6) tasks,
    // plus archived decoys and a cross-project spread; sessions with i % 7 === 6 get nothing.
    const statuses = ['completed', 'pending', 'in_progress', 'completed', 'blocked', 'completed'];
    for (let i = 0; i < N_SESSIONS; i++) {
      if (i % 7 === 6) continue;
      const sid = ids[i];
      for (let k = 0; k < i % 5; k++) {
        await pool.query(`INSERT INTO contexts (id, project_id, session_id, content, context_type) VALUES ($1,$2,$3,'c','note')`, [uuidv4(), k % 2 ? projectB : projectA, sid]);
      }
      await pool.query(`INSERT INTO contexts (id, project_id, session_id, content, context_type, archived_at) VALUES ($1,$2,$3,'arch','note',NOW())`, [uuidv4(), projectA, sid]);
      for (let k = 0; k < i % 4; k++) {
        await pool.query(
          `INSERT INTO technical_decisions (id, project_id, session_id, decision_type, title, description, rationale, status)
           VALUES ($1,$2,$3,'architecture','d','d','r','active')`, [uuidv4(), k % 2 ? projectB : projectA, sid]);
      }
      await pool.query(
        `INSERT INTO technical_decisions (id, project_id, session_id, decision_type, title, description, rationale, status, archived_at)
         VALUES ($1,$2,$3,'architecture','d','d','r','active',NOW())`, [uuidv4(), projectA, sid]);
      for (let k = 0; k < i % 6; k++) {
        await pool.query(`INSERT INTO tasks (id, project_id, session_id, title, type, status, priority) VALUES ($1,$2,$3,'t','general',$4,'medium')`,
          [uuidv4(), k % 2 ? projectB : projectA, sid, statuses[(i + k) % statuses.length]]);
      }
      await pool.query(`INSERT INTO tasks (id, project_id, session_id, title, type, status, priority, archived_at) VALUES ($1,$2,$3,'t','general','completed','medium',NOW())`, [uuidv4(), projectA, sid]);
    }
  });

  afterAll(async () => {
    if (!pool) return;
    try {
      await pool.query(`DELETE FROM tasks WHERE project_id = ANY($1)`, [[projectA, projectB]]);
      await pool.query(`DELETE FROM technical_decisions WHERE project_id = ANY($1)`, [[projectA, projectB]]);
      await pool.query(`DELETE FROM contexts WHERE project_id = ANY($1)`, [[projectA, projectB]]);
      await pool.query(`DELETE FROM sessions WHERE project_id = ANY($1)`, [[projectA, projectB]]);
      await pool.query(`DELETE FROM projects WHERE id = ANY($1)`, [[projectA, projectB]]);
    } catch {
      /* best-effort cleanup */
    } finally {
      await pool.end();
    }
  });

  test('fixture is discriminating: varied counts, a bare session, archived decoys', async () => {
    const rows = await expectSameRows({ scope: projectsScope([projectA, projectB]), limit: 100 });
    const col = (k: string) => new Set(rows.map((r) => r[k]));
    expect(col('contexts_count').size).toBeGreaterThan(3);
    expect(col('tasks_count').size).toBeGreaterThan(3);
    expect(col('decisions_count').size).toBeGreaterThan(2);
    expect(rows.some((r) => String(r.contexts_count) === '0' && String(r.tasks_count) === '0' && String(r.decisions_count) === '0')).toBe(true);
    expect(col('task_completion_rate').size).toBeGreaterThan(2);
  });

  test('default list (all projects scope) == legacy, row by row', async () => {
    const rows = await expectSameRows({ scope: allProjects });
    expect(rows.length).toBeGreaterThanOrEqual(N_SESSIONS);
  });

  test('filtered list (actor + RULE 2 project scope + status) == legacy, row by row', async () => {
    const rows = await expectSameRows({ scope: projectsScope([projectA]), actor: ACTOR, status: 'active', limit: 100 });
    expect(rows.length).toBeGreaterThan(0);
    await expectSameRows({ scope: allProjects, actor: ACTOR, status: 'active', limit: 100 });
    // a project-filtered view must apply RULE 2 (child's own project) in both shapes
    await expectSameRows({ scope: projectsScope([projectA]), limit: 100 });
  });

  test('a page beyond the first == legacy, row by row, and does not overlap page 1', async () => {
    const scope = projectsScope([projectA]);
    const p1 = await expectSameRows({ scope, limit: 10, offset: 0 });
    const p2 = await expectSameRows({ scope, limit: 10, offset: 10 });
    expect(p2.length).toBe(10);
    expect(new Set([...p1, ...p2].map((r) => r.id)).size).toBe(20);
  });

  test('statement count and child-table scan loops do not grow with page size (2 vs 20)', async () => {
    const scope = projectsScope([projectA]);
    const small = await capture({ scope, limit: 2 });
    const big = await capture({ scope, limit: 20 });
    expect(small.out.sessions.length).toBe(2);
    expect(big.out.sessions.length).toBe(20);
    // driver-visible statements
    expect(big.calls.length).toBe(small.calls.length);
    // executed subplans: each child table is read once regardless of page size
    const loopsSmall = await execPlanLoops(small.listCall);
    const loopsBig = await execPlanLoops(big.listCall);
    expect(loopsBig).toEqual(loopsSmall);
    for (const t of CHILD_TABLES) expect(loopsBig[t]).toBeLessThanOrEqual(1);
  });

  test('completion rate is the row\'s own counts, and the list SQL runs no count subquery twice', async () => {
    const { out, listCall } = await capture({ scope: projectsScope([projectA]), limit: 100 });
    for (const s of out.sessions) {
      const expected = s.tasks_created > 0 ? (Math.round((s.tasks_completed / s.tasks_created) * 10000) / 100).toFixed(2) : '0';
      expect(Number(s.task_completion_rate)).toBeCloseTo(Number(expected), 2);
    }
    // no correlated per-row count subquery survives in the list statement
    expect(listCall.text).not.toMatch(/SELECT COUNT\(\*\) FROM (contexts|tasks|technical_decisions) \w+ WHERE \w+\.session_id = s\.id/);
    expect((listCall.text.match(/FROM tasks t/g) ?? []).length).toBe(1);
  });
});
