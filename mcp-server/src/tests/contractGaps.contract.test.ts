/**
 * RESPONSE-CONTRACT GAPS — contract tests.
 *
 * Four responses that missed their contract (MEASURED by Amp, rounds r6/r7):
 *   1. a context-gateway validation failure carried NO error code (task-gateway refusals do);
 *   2. session_get omitted the session's goal;
 *   3. session_end returned `ended_at: null` (a pre-finalize snapshot);
 *   4. task_details never surfaced the force_override audit event.
 * Every assertion drives the PUBLIC tool surface (dispatchGateway / routeExecutor).
 */
import { describe, test, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { db } from '../config/database.js';
import { routeExecutor } from './helpers/routeExecutorServiceCall.js';
import { dispatchGateway as dispatchGatewayBare } from '../routes/gateway.js';
import { bindTestCall } from './helpers/gatewayDispatch.js';
const dispatchGateway = bindTestCall(dispatchGatewayBare);
import { SESSION_CONFIG } from '../config/sessionConfig.js';
import { ActiveSessionStore } from '../services/session/state/ActiveSessionStore.js';
import { VALIDATION_FAILED_CODE } from '../config/validationErrorConfig.js';
import { TASK_CLAIM_CONFIG } from '../config/claimConfig.js';
import { validateToolArguments } from '../middleware/validation.js';
import { bindConnectionToProject } from './helpers/projectBinding.js';
import { principalCtx } from './helpers/principalCtx.js';

const STAMP = Date.now();
let projectId: string;
let projectName: string;
const sessionIds: string[] = [];
const savedMode = SESSION_CONFIG.resolverMode;
const savedClaim = { ...TASK_CLAIM_CONFIG };

afterEach(() => {
  SESSION_CONFIG.resolverMode = savedMode;
  ActiveSessionStore.clearAll();
});

beforeAll(async () => {
  projectName = `QA-ContractGaps-${STAMP}`;
  const r = await db.query(`INSERT INTO projects (name, description) VALUES ($1, $2) RETURNING id`, [
    projectName,
    'contract gaps',
  ]);
  projectId = r.rows[0].id;
  // The claim feature ships DARK; the force_override audit only exists when it is enabled.
  TASK_CLAIM_CONFIG.enabled = true;
});

afterAll(async () => {
  Object.assign(TASK_CLAIM_CONFIG, savedClaim);
  if (sessionIds.length > 0) {
    await db.query('DELETE FROM analytics_events WHERE session_id = ANY($1::uuid[])', [sessionIds]);
    await db.query('DELETE FROM session_pins WHERE session_id = ANY($1::uuid[])', [sessionIds]);
  }
  await db.query('DELETE FROM task_claim_events WHERE task_id IN (SELECT id FROM tasks WHERE project_id = $1)', [projectId]);
  await db.query('DELETE FROM contexts WHERE project_id = $1', [projectId]);
  await db.query('DELETE FROM tasks WHERE project_id = $1', [projectId]);
  await db.query('DELETE FROM sessions WHERE project_id = $1', [projectId]);
  await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
});

const textOf = (r: any) => r?.content?.map((c: any) => c.text).join('\n') ?? '';

describe('1. context validation failures carry a named error code', () => {
  test('a MISSING required param on context.store → isError + code (gateway)', async () => {
    const r: any = await dispatchGateway('context', { action: 'store', content: 'no type given' });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toBeUndefined();
    expect(textOf(r)).toContain(`Error: [${VALIDATION_FAILED_CODE}] `);
  });

  test('a WRONG-TYPED param on context.store → isError + code (gateway)', async () => {
    const r: any = await dispatchGateway('context', {
      action: 'store',
      content: 'typed wrong',
      type: 'note',
      tags: { not: 'an array' },
    });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toBeUndefined();
    expect(textOf(r)).toContain(`Error: [${VALIDATION_FAILED_CODE}] `);
  });

  test.each([
    ['missing action', {}],
    ['unknown action', { action: 'bogus' }],
  ])('a %s on the context gateway → isError + code', async (_n, args) => {
    const r: any = await dispatchGateway('context', args);
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toBeUndefined();
    expect(textOf(r)).toContain(`Error: [${VALIDATION_FAILED_CODE}] `);
  });

  test('the flat context_store validator throws the same named code', () => {
    let thrown: any;
    try {
      validateToolArguments('context_store', { content: 'x' });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeTruthy();
    expect(thrown.code).toBe(VALIDATION_FAILED_CODE);
  });
});

describe('2/3. session get returns the goal; session end returns the ended_at it wrote', () => {
  test('goal round-trips through session_get; ended_at from session_end equals the stored value', async () => {
    SESSION_CONFIG.resolverMode = 'actor';
    const actor = `orb-gaps-${STAMP}`;
    const connectionId = `gaps-conn-${STAMP}`;
    await bindConnectionToProject(connectionId, projectName, actor);
    const ctx = principalCtx(connectionId, actor);

    const goal = `ship the contract gaps ${STAMP}`;
    const started: any = await routeExecutor('session_start', { title: 'gaps', goal }, ctx);
    const sid: string = started.structuredContent.sessionId;
    sessionIds.push(sid);

    const got: any = await routeExecutor('session_get', { sessionId: sid }, ctx);
    expect(got.structuredContent.identity.goal).toBe(goal);

    // Unset goal → null (not undefined / not "NOT RECORDED").
    await bindConnectionToProject(`gaps-bare-${STAMP}`, projectName, `nogoal-${STAMP}`);
    const bareStart: any = await routeExecutor(
      'session_start',
      { title: 'no goal' },
      principalCtx(`gaps-bare-${STAMP}`, `nogoal-${STAMP}`),
    );
    const bareId: string = bareStart.structuredContent.sessionId;
    sessionIds.push(bareId);
    const bareGot: any = await routeExecutor('session_get', { sessionId: bareId }, ctx);
    expect(bareGot.structuredContent.identity.goal).toBeNull();

    const ended: any = await routeExecutor('session_end', {}, ctx);
    expect(ended.structuredContent.action).toBe('ended');
    expect(ended.structuredContent.sessionId).toBe(sid);
    const endedAt: string | null = ended.structuredContent.session.ended_at;
    expect(endedAt).not.toBeNull();
    expect(Number.isNaN(new Date(endedAt as string).getTime())).toBe(false);

    const stored = await db.query(`SELECT ended_at FROM sessions WHERE id = $1`, [sid]);
    expect(new Date(endedAt as string).getTime()).toBe(new Date(stored.rows[0].ended_at).getTime());
    expect(ended.structuredContent.endedAt).toBe(endedAt);
  });
});

describe('4. task_details lists claim audit events incl. force_override', () => {
  test('a non-holder forced update surfaces a force_override event with actor, time, overridden claim', async () => {
    const t = await db.query(
      `INSERT INTO tasks (project_id, title, type, priority, status, stage)
       VALUES ($1, $2, 'general', 'medium', 'todo', 'draft') RETURNING id`,
      [projectId, `forced-${STAMP}`],
    );
    const taskId: string = t.rows[0].id;
    const claim: any = await routeExecutor('task_claim', validateToolArguments('task_claim', { projectId, taskId, actor: 'holder' }));
    const token: string = claim.structuredContent.claimId;

    const forced: any = await routeExecutor(
      'task_update',
      validateToolArguments('task_update', { projectId, taskId, assignedTo: 'operator', force: true }),
      { actor: 'overrider' },
    );
    expect(forced.isError).toBeFalsy();

    const d: any = await routeExecutor('task_details', validateToolArguments('task_details', { projectId, taskId }));
    const events: any[] = d.structuredContent.claimEvents;
    expect(Array.isArray(events)).toBe(true);
    const fo = events.find((e) => e.eventType === 'force_override');
    expect(fo, 'task_details must surface force_override').toBeTruthy();
    expect(fo.actor).toBe('overrider');
    expect(fo.overrodeActor).toBe('holder');
    expect(new Date(fo.occurredAt).getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(fo.overrodeExpiresAt).toBeTruthy();
    expect(textOf(d)).toContain('force_override');
    // The fencing token is a bearer capability — it must NEVER ride a read surface.
    expect(JSON.stringify(d.structuredContent)).not.toContain(token);
    expect(textOf(d)).not.toContain(token);
  });
});
