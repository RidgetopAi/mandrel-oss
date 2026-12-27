/**
 * session activity — contract test (Sessions live 3a).
 * Drives the REAL tool through routeExecutor and the REAL REST read model against a REAL Postgres.
 *
 * PROVES:
 *   (1) on an OPEN session it stores a row via ActivityRepo with kind, detail, taskId,
 *       onBehalfOf and toSessionId, and /api/v2/sessions/:id/activities returns those fields;
 *   (2) refusals with a NAMED error and NO row written: ended session, unknown kind, missing
 *       toSessionId, toSessionId in another project, detail over the cap;
 *   (3) gateway discovery lists session.activity, the flat alias resolves, strict params
 *       reject an undeclared field.
 */
import { describe, test, expect, afterAll, beforeAll } from 'vitest';

import { db } from '../config/database.js';
import { routeExecutor } from './helpers/routeExecutorServiceCall.js';
import { SessionTracker } from '../services/session/SessionTracker.js';
import { ActivityRepo } from '../services/session/infra/db/ActivityRepo.js';
import { OP_REGISTRY } from '../config/opRegistry.js';
import { actionsForGateway, resolveGatewayAction } from '../config/gatewayResolver.js';
import { validateToolArguments } from '../middleware/validation.js';
import { SessionAnalyticsController } from '../api/controllers/sessionAnalyticsController.js';
import { SESSION_ACTIVITY_DETAIL_MAX, SESSION_ACTIVITY_KINDS } from '../config/sessionActivityConfig.js';

const STAMP = Date.now();
let projectId: string;
let otherProjectId: string;
let taskId: string;
const created: string[] = [];
const actor = `act-actor-${STAMP}`;

// A caller with a principal needs a current project before a write resolves one: switch to the
// fixture project under the call's own connection and actor, then make the call.
const act = async (args: Record<string, unknown>, ctx: { connectionId?: string; actor?: string }) => {
  await routeExecutor('project_switch', { project: `QA-Activity-${STAMP}` }, ctx);
  return routeExecutor('session_activity', args, ctx);
};

async function makeSession(conn: string, project = projectId, who = actor): Promise<string> {
  const id = await SessionTracker.startSession(
    project, undefined, undefined, undefined, undefined, undefined, undefined, conn, who
  );
  created.push(id);
  return id;
}
const countFor = async (sid: string) =>
  (await db.query('SELECT count(*)::int AS n FROM session_activities WHERE session_id = $1', [sid])).rows[0].n as number;

beforeAll(async () => {
  const p1 = await db.query(`INSERT INTO projects (name, description) VALUES ($1, $2) RETURNING id`,
    [`QA-Activity-${STAMP}`, 'session activity test']);
  projectId = p1.rows[0].id;
  const p2 = await db.query(`INSERT INTO projects (name, description) VALUES ($1, $2) RETURNING id`,
    [`QA-Activity-Other-${STAMP}`, 'session activity test (other project)']);
  otherProjectId = p2.rows[0].id;
  const t = await db.query(
    `INSERT INTO tasks (project_id, title, type, status) VALUES ($1, $2, 'general', 'todo') RETURNING id`,
    [projectId, `activity-task-${STAMP}`]);
  taskId = t.rows[0].id;
});

afterAll(async () => {
  for (const pid of [projectId, otherProjectId]) {
    await db.query('DELETE FROM session_activities WHERE session_id IN (SELECT id FROM sessions WHERE project_id = $1)', [pid]);
    await db.query('DELETE FROM analytics_events WHERE session_id IN (SELECT id FROM sessions WHERE project_id = $1)', [pid]).catch(() => undefined);
    await db.query('DELETE FROM tasks WHERE project_id = $1', [pid]);
    await db.query('DELETE FROM sessions WHERE project_id = $1', [pid]);
    await db.query('DELETE FROM projects WHERE id = $1', [pid]);
  }
});

describe('session activity — write + read model round trip (done-when 1)', () => {
  test('open session: stores kind/detail/taskId/onBehalfOf/toSessionId and the REST read model returns them', async () => {
    const conn = `conn-act-1-${STAMP}`;
    const s = await makeSession(conn);
    const peer = await makeSession(`conn-act-1p-${STAMP}`, projectId, `${actor}-peer`);
    await db.query(`UPDATE sessions SET last_activity_at = now() - interval '2 hours' WHERE id = $1`, [s]);
    const before = (await db.query('SELECT last_activity_at FROM sessions WHERE id = $1', [s])).rows[0];

    const resp = await act(
      { kind: 'assigned', detail: 'assigned by picker', toSessionId: peer, taskId, onBehalfOf: 'picker' },
      { connectionId: conn, actor },
    );
    expect(resp.isError).not.toBe(true);
    expect(resp.structuredContent).toMatchObject({
      ok: true, action: 'activity', sessionId: s, kind: 'assigned', toSessionId: peer, taskId, onBehalfOf: 'picker',
    });

    // The row, via ActivityRepo (the same store the REST endpoint serves).
    const rows = await ActivityRepo.listBySession(s);
    expect(rows).toHaveLength(1);
    expect(rows[0].activity_type).toBe('assigned');
    expect(rows[0].to_session_id).toBe(peer);
    expect(rows[0].activity_data).toMatchObject({ detail: 'assigned by picker', taskId, onBehalfOf: 'picker', recordedBy: actor });

    // DOES count as activity (unlike the heartbeat).
    const after = (await db.query('SELECT last_activity_at, activity_count FROM sessions WHERE id = $1', [s])).rows[0];
    expect(new Date(after.last_activity_at).getTime()).toBeGreaterThan(new Date(before.last_activity_at).getTime());
    expect(after.activity_count).toBe(1);

    // The REAL REST handler: GET /api/v2/sessions/:id/activities.
    let body: any;
    const res: any = { json: (b: unknown) => { body = b; }, status: () => res };
    await new SessionAnalyticsController().getActivities({ params: { sessionId: s }, query: {} } as any, res);
    expect(body.success).toBe(true);
    expect(body.data.items).toHaveLength(1);
    expect(body.data.items[0]).toMatchObject({
      kind: 'assigned', detail: 'assigned by picker', taskId, onBehalfOf: 'picker',
      recordedBy: actor, toSessionId: peer, source: 'session_activity',
    });
  });

  test('toSessionId and taskId accept the 8-hex short form (resolved to full ids)', async () => {
    const conn = `conn-act-short-${STAMP}`;
    await makeSession(conn, projectId, `${actor}-short`);
    const peer = await makeSession(`conn-act-shortp-${STAMP}`, projectId, `${actor}-shortp`);
    const resp = await act(
      { kind: 'received', detail: 'short ids', toSessionId: peer.slice(0, 8), taskId: taskId.slice(0, 8) },
      { connectionId: conn, actor: `${actor}-short` },
    );
    expect(resp.isError).not.toBe(true);
    expect(resp.structuredContent).toMatchObject({ toSessionId: peer, taskId });
  });

  test('toSessionId / taskId / onBehalfOf are optional', async () => {
    const conn = `conn-act-min-${STAMP}`;
    const s = await makeSession(conn, projectId, `${actor}-min`);
    const resp = await act({ kind: 'note', detail: 'plain' }, { connectionId: conn, actor: `${actor}-min` });
    expect(resp.isError).not.toBe(true);
    const rows = await ActivityRepo.listBySession(s);
    expect(rows[0].to_session_id).toBeNull();
  });
});

describe('session activity — refusals write nothing (done-when 2)', () => {
  test('ended session: session_ended, no row, not reopened', async () => {
    const conn = `conn-act-end-${STAMP}`;
    const s = await makeSession(conn, projectId, `${actor}-end`);
    await SessionTracker.endSession(s);
    const resp = await act({ kind: 'note', detail: 'late' }, { connectionId: conn, actor: `${actor}-end` });
    expect(resp.isError).toBe(true);
    expect(['session_ended', 'no_open_session']).toContain(resp.structuredContent?.error);
    expect(await countFor(s)).toBe(0);
    expect((await db.query('SELECT ended_at FROM sessions WHERE id = $1', [s])).rows[0].ended_at).not.toBeNull();
  });

  test('repo-level guard: an ended session cannot receive a row even if the handler check raced', async () => {
    const s = await makeSession(`conn-act-race-${STAMP}`, projectId, `${actor}-race`);
    await SessionTracker.endSession(s);
    expect(await ActivityRepo.insertLinked({ sessionId: s, kind: 'note', data: { detail: 'x' } })).toBeNull();
    expect(await countFor(s)).toBe(0);
  });

  test('unknown kind: unknown_kind, no row', async () => {
    const conn = `conn-act-kind-${STAMP}`;
    const s = await makeSession(conn, projectId, `${actor}-kind`);
    const resp = await act({ kind: 'exploded', detail: 'x' }, { connectionId: conn, actor: `${actor}-kind` });
    expect(resp.isError).toBe(true);
    expect(resp.structuredContent).toMatchObject({ ok: false, error: 'unknown_kind' });
    expect(await countFor(s)).toBe(0);
  });

  test('toSessionId that does not exist: to_session_not_found, no row', async () => {
    const conn = `conn-act-nf-${STAMP}`;
    const s = await makeSession(conn, projectId, `${actor}-nf`);
    const resp = await act(
      { kind: 'note', detail: 'x', toSessionId: '00000000-0000-4000-8000-000000000000' },
      { connectionId: conn, actor: `${actor}-nf` },
    );
    expect(resp.isError).toBe(true);
    expect(resp.structuredContent).toMatchObject({ ok: false, error: 'to_session_not_found' });
    expect(await countFor(s)).toBe(0);
  });

  test('toSessionId in another project: to_session_other_project, no row', async () => {
    const conn = `conn-act-xp-${STAMP}`;
    const s = await makeSession(conn, projectId, `${actor}-xp`);
    const foreign = await makeSession(`conn-act-xpf-${STAMP}`, otherProjectId, `${actor}-xpf`);
    const resp = await act({ kind: 'note', detail: 'x', toSessionId: foreign }, { connectionId: conn, actor: `${actor}-xp` });
    expect(resp.isError).toBe(true);
    expect(resp.structuredContent).toMatchObject({ ok: false, error: 'to_session_other_project' });
    expect(await countFor(s)).toBe(0);
  });

  test('detail over the cap: detail_too_long, no row; exactly at the cap is accepted', async () => {
    const conn = `conn-act-long-${STAMP}`;
    const s = await makeSession(conn, projectId, `${actor}-long`);
    const over = await act({ kind: 'note', detail: 'x'.repeat(SESSION_ACTIVITY_DETAIL_MAX + 1) }, { connectionId: conn, actor: `${actor}-long` });
    expect(over.isError).toBe(true);
    expect(over.structuredContent).toMatchObject({ ok: false, error: 'detail_too_long' });
    expect(await countFor(s)).toBe(0);
    const ok = await act({ kind: 'note', detail: 'x'.repeat(SESSION_ACTIVITY_DETAIL_MAX) }, { connectionId: conn, actor: `${actor}-long` });
    expect(ok.isError).not.toBe(true);
    expect(await countFor(s)).toBe(1);
  });

  test('never starts a session: no open session -> no_open_session, zero rows minted', async () => {
    const conn = `conn-act-none-${STAMP}`;
    const n0 = (await db.query('SELECT count(*)::int AS n FROM sessions WHERE connection_id = $1', [conn])).rows[0].n;
    const resp = await act({ kind: 'note', detail: 'x' }, { connectionId: conn, actor: `${actor}-none` });
    expect(resp.isError).toBe(true);
    expect(resp.structuredContent).toMatchObject({ ok: false, error: 'no_open_session' });
    expect((await db.query('SELECT count(*)::int AS n FROM sessions WHERE connection_id = $1', [conn])).rows[0].n).toBe(n0);
  });
});

describe('session activity — surface (done-when 3)', () => {
  test('registry + discover: session.activity is a gateway write action with a flat alias', () => {
    const op = OP_REGISTRY.find((o) => o.opId === 'session_activity')!;
    expect(op).toMatchObject({ kind: 'gateway', gateway: 'session', action: 'activity', effect: 'write' });
    expect(actionsForGateway('session')).toContain('activity');
    expect(resolveGatewayAction('session', 'activity')?.opId).toBe('session_activity');
  });

  test('strict params: a valid call passes, an undeclared field / bad enum / over-long detail is rejected', () => {
    const good = { kind: 'assigned', detail: 'd', toSessionId: 'abcdef12', taskId: 'abcdef12', onBehalfOf: 'picker' };
    expect(() => validateToolArguments('session_activity', good)).not.toThrow();
    expect(() => validateToolArguments('session_activity', { ...good, bogus: 1 })).toThrow();
    expect(() => validateToolArguments('session_activity', { ...good, kind: 'nope' })).toThrow();
    expect(() => validateToolArguments('session_activity', { ...good, detail: 'x'.repeat(SESSION_ACTIVITY_DETAIL_MAX + 1) })).toThrow();
    for (const k of SESSION_ACTIVITY_KINDS) {
      expect(() => validateToolArguments('session_activity', { kind: k, detail: 'd' })).not.toThrow();
    }
  });
});
