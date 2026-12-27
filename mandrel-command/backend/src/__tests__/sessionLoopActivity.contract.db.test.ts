/**
 * Contract test: the Sessions read models carry the LOOP activity (an earlier decision
 * items 1/5/6) — a picker → worker → walkthrough chain, as the mcp-server's
 * `session({action:'activity'})` (migration 116) stores it.
 *
 * Proves, against the REAL migrated schema:
 *   1. LIST: each session carries its newest loop activity (`latest_activity`) and the newest
 *      activity that names a punch (`punch_activity`, with the task TITLE resolved);
 *   2. the declared link is resolved to a displayable session ref (`to_session`) — id, actor,
 *      title — and `on_behalf_of` / `recorded_by` ride along;
 *   3. DETAIL: `loop_activities` is newest-first and EXCLUDES the tracker's own auto-recorded
 *      rows (no `source` marker) — a write that is not a loop handoff never shows as one;
 *   4. a session with no loop activity has `latest_activity: null` (honest absence).
 *
 * Requires a reachable migrated Postgres (CI provisions one). See dbContractGate.
 */
import { Pool } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { SessionAnalyticsService } from '../services/sessionAnalytics';
import { SessionDetailService } from '../services/sessionDetail';
import { LOOP_ACTIVITY_SOURCE } from '../config/sessionLoopActivity';
import { contractDbConfig, describeContract, assertDbReachable } from './helpers/dbContractGate';
import { projectsScope } from '../services/projectListScope';

describeContract('session read models carry loop activity (contract)', () => {
  let pool: Pool;
  const projectId = uuidv4();
  const picker = uuidv4();
  const worker = uuidv4();
  const walkthrough = uuidv4();
  const bystander = uuidv4();
  const punchTask = uuidv4();

  const act = (sessionId: string, kind: string, minsAgo: number, data: Record<string, unknown>, to: string | null = null) =>
    pool.query(
      `INSERT INTO session_activities (session_id, activity_type, activity_data, to_session_id, occurred_at)
         VALUES ($1, $2, $3::jsonb, $4, NOW() - ($5 || ' minutes')::interval)`,
      [sessionId, kind, JSON.stringify(data), to, String(minsAgo)]
    );

  beforeAll(async () => {
    pool = new Pool(contractDbConfig);
    await assertDbReachable(pool);
    await pool.query(`INSERT INTO projects (id, name, description, created_at) VALUES ($1, $2, 'loop activity contract', NOW())`, [
      projectId,
      `loopact-${projectId.slice(0, 8)}`,
    ]);
    const ins = (id: string, actor: string, title: string) =>
      pool.query(
        `INSERT INTO sessions (id, project_id, agent_type, actor, title, started_at, last_activity_at)
           VALUES ($1, $2, 'claude-code', $3, $4, NOW() - INTERVAL '60 minutes', NOW())`,
        [id, projectId, actor, title]
      );
    await ins(picker, 'picker', 'picker run');
    await ins(worker, 'worker', '☁ cloud worker for punch');
    await ins(walkthrough, 'walkthrough', 'walkthrough run');
    await ins(bystander, 'bystander', 'no loop activity');
    await pool.query(
      `INSERT INTO tasks (id, project_id, session_id, title, type, status, priority, created_at)
         VALUES ($1, $2, $3, 'The punch under test', 'general', 'in_progress', 'medium', NOW())`,
      [punchTask, projectId, picker]
    );
    await act(worker, 'assigned', 40, { source: LOOP_ACTIVITY_SOURCE, taskId: punchTask, recordedBy: 'picker', onBehalfOf: 'worker', detail: 'picked' }, picker);
    await act(worker, 'built', 10, { source: LOOP_ACTIVITY_SOURCE, taskId: punchTask, detail: 'handing over' }, walkthrough);
    await act(worker, 'note', 5, { source: LOOP_ACTIVITY_SOURCE, detail: 'merge gate running' });
    // The tracker's own auto-recorded row: NO source marker → must never show as a loop event.
    await act(worker, 'context_store', 1, { note: 'tracker row' });
  });

  afterAll(async () => {
    if (!pool) return;
    try {
      await pool.query(`DELETE FROM session_activities WHERE session_id = ANY($1)`, [[picker, worker, walkthrough, bystander]]);
      await pool.query(`DELETE FROM tasks WHERE project_id = $1`, [projectId]);
      await pool.query(`DELETE FROM sessions WHERE project_id = $1`, [projectId]);
      await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    } catch {
      /* best-effort cleanup */
    } finally {
      await pool.end();
    }
  });

  test('LIST: latest activity is the newest LOOP row; punch resolves the task title', async () => {
    const { sessions } = await SessionAnalyticsService.getSessionsList({ scope: projectsScope([projectId]) });
    const w = sessions.find((s) => s.id === worker);
    expect(w.latest_activity.kind).toBe('note');
    expect(w.latest_activity.detail).toBe('merge gate running');
    expect(new Date(w.latest_activity.occurred_at).getTime()).toBeLessThan(Date.now());
    // punch = newest activity that names a task: the 'built' row, not the later taskless note.
    expect(w.punch_activity.kind).toBe('built');
    expect(w.punch_activity.task_id).toBe(punchTask);
    expect(w.punch_activity.task_title).toBe('The punch under test');
  });

  test('LIST: the declared link resolves to a displayable session ref', async () => {
    const { sessions } = await SessionAnalyticsService.getSessionsList({ scope: projectsScope([projectId]) });
    const w = sessions.find((s) => s.id === worker);
    expect(w.punch_activity.to_session_id).toBe(walkthrough);
    expect(w.punch_activity.to_session).toEqual({ id: walkthrough, title: 'walkthrough run', actor: 'walkthrough', display_id: expect.anything() });
  });

  test('LIST: newest inbound ("assigned") and outbound ("built") links are surfaced separately', async () => {
    const { sessions } = await SessionAnalyticsService.getSessionsList({ scope: projectsScope([projectId]) });
    const w = sessions.find((s) => s.id === worker);
    expect(w.inbound_link_activity.kind).toBe('assigned');
    expect(w.inbound_link_activity.to_session_id).toBe(picker);
    expect(w.outbound_link_activity.kind).toBe('built');
    expect(w.outbound_link_activity.to_session_id).toBe(walkthrough);
    // the walkthrough session has no inbound/outbound link of its own in this fixture
    const wt = sessions.find((s) => s.id === walkthrough);
    expect(wt.inbound_link_activity).toBeNull();
    expect(wt.outbound_link_activity).toBeNull();
  });

  test('LIST: a session with no loop activity reports null (honest absence)', async () => {
    const { sessions } = await SessionAnalyticsService.getSessionsList({ scope: projectsScope([projectId]) });
    const b = sessions.find((s) => s.id === bystander);
    expect(b.latest_activity).toBeNull();
    expect(b.punch_activity).toBeNull();
    expect(b.inbound_link_activity).toBeNull();
    expect(b.outbound_link_activity).toBeNull();
  });

  test('DETAIL: loop_activities newest-first, tracker rows excluded, onBehalfOf/recordedBy carried', async () => {
    const d = await SessionDetailService.getSessionDetail(worker);
    expect(d!.loop_activities.map((a) => a.kind)).toEqual(['note', 'built', 'assigned']);
    const assigned = d!.loop_activities[2];
    expect(assigned.on_behalf_of).toBe('worker');
    expect(assigned.recorded_by).toBe('picker');
    expect(assigned.to_session).toMatchObject({ id: picker, actor: 'picker' });
  });
});
