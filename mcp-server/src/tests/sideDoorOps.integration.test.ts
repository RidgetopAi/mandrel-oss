/**
 * mandrel_feedback and branch_pin run on the unit of work, strict, against the RUN database
 * (op_events exists, migration 129). Driven through their real route handlers with a CallContext, as
 * sessionGitPush.integration.test.ts does.
 *
 * Needs DATABASE_NAME/USER/PASSWORD (+HOST/PORT) or SIDEDOOR_DB_*; no default (helpers/scratchTestDb.ts).
 */
import { describe, test, expect, beforeAll, afterAll, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { testCallContext } from './helpers/testCallContext.js';

const DB = requireScratchDb('SIDEDOOR');

let appDb: typeof import('../config/database.js');
let handlers: typeof import('../handlers/sideDoorOps.js');

const userId = randomUUID();
const projectId = randomUUID();
const feedbackIds: string[] = [];
let spine: string;

const callFor = (id: string = userId) =>
  testCallContext(
    { requestId: `req-${randomUUID()}`, actor: 'side-door-actor', declared: { connectionId: 'conn-sidedoor' } },
    { status: 'resolved', id, kind: 'human', handle: 'side-door-user', role: 'admin' }
  );
const noPrincipal = () =>
  testCallContext({ requestId: `req-${randomUUID()}` }, { status: 'unknown', reason: 'no row' });

const pinRows = async (): Promise<number> =>
  (await appDb.db.query('SELECT 1 FROM user_branch_pins WHERE user_id = $1 AND spine_id = $2', [userId, spine])).rowCount ?? 0;
const pinEvents = async () =>
  (await appDb.db.query(`SELECT * FROM op_events WHERE op_id = 'branch_pin' AND project_id = $1 ORDER BY seq`, [projectId])).rows;

beforeAll(async () => {
  vi.stubEnv('DATABASE_NAME', DB.name);
  vi.stubEnv('DATABASE_USER', DB.user);
  vi.stubEnv('DATABASE_PASSWORD', DB.password);
  vi.stubEnv('DATABASE_HOST', DB.host);
  vi.stubEnv('DATABASE_PORT', DB.port);
  appDb = await import('../config/database.js');
  handlers = await import('../handlers/sideDoorOps.js');
  await appDb.db.query(`INSERT INTO principals (id, username, email, password_hash, role, is_active) VALUES ($1,$2,$3,'x','admin',true)`, [userId, `sd_${userId.slice(0, 8)}`, `sd_${userId.slice(0, 8)}@x.test`]);
  await appDb.db.query('INSERT INTO projects (id, name) VALUES ($1, $2)', [projectId, `sidedoor-${projectId}`]);
  spine = randomUUID();
  const leaf = randomUUID();
  await appDb.db.query(`INSERT INTO tasks (id, project_id, title, status, type, tags) VALUES ($1,$2,'spine','in_progress','feature','{}')`, [spine, projectId]);
  await appDb.db.query(`INSERT INTO contexts (id, project_id, context_type, content, tags) VALUES ($1,$2,'discussion','leaf','{}')`, [leaf, projectId]);
  await appDb.db.query(
    `INSERT INTO branch_memberships (record_id, record_type, spine_id, spine_type, attached_to_id, attached_to_type, source, project_id)
     VALUES ($1,'context',$2,'task',$2,'task','recorded',$3)`, [leaf, spine, projectId]);
});

afterAll(async () => {
  try {
    await appDb.db.query('DELETE FROM op_events WHERE principal_id = $1', [userId]);
    await appDb.db.query('DELETE FROM feedback WHERE user_id = $1', [userId]);
    await appDb.db.query('DELETE FROM branch_memberships WHERE project_id = $1', [projectId]);
    await appDb.db.query('DELETE FROM tasks WHERE project_id = $1', [projectId]);
    await appDb.db.query('DELETE FROM contexts WHERE project_id = $1', [projectId]);
    await appDb.db.query('DELETE FROM projects WHERE id = $1', [projectId]);
    await appDb.db.query('DELETE FROM principals WHERE id = $1', [userId]);
    await appDb.db.end();
  } finally {
    vi.unstubAllEnvs();
  }
});

describe('mandrel_feedback', () => {
  test('the row is owned by the call\'s principal, with one op_events row in the same transaction', async () => {
    const call = callFor();
    const res = await handlers.handleFeedback({ message: ' hello ', type: 'idea', severity: 'low', page: '/p', username: 'label' }, { call });
    expect(res.isError).toBeFalsy();
    const fb = (res.structuredContent as { feedback: { id: string } }).feedback;
    feedbackIds.push(fb.id);
    const row = (await appDb.db.query('SELECT user_id, username, message, page FROM feedback WHERE id = $1', [fb.id])).rows[0];
    expect(row).toEqual({ user_id: userId, username: 'label', message: 'hello', page: '/p' });
    const events = (await appDb.db.query(`SELECT * FROM op_events WHERE op_id = 'mandrel_feedback' AND data->>'feedbackId' = $1`, [fb.id])).rows;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ principal_id: userId, effect: 'write', outcome: 'ok', request_id: call.requestId });
    expect(events[0].data).toEqual({ feedbackId: fb.id, type: 'idea', severity: 'low' });
    const sameTx = (await appDb.db.query(
      `SELECT (SELECT xmin::text FROM feedback WHERE id::text = $1::text) = (SELECT xmin::text FROM op_events WHERE op_id = 'mandrel_feedback' AND data->>'feedbackId' = $1::text) AS same`, [fb.id])).rows[0].same;
    expect(sameTx).toBe(true);
  });

  test('a call with no resolved principal writes nothing', async () => {
    const before = Number((await appDb.db.query('SELECT count(*) AS n FROM feedback')).rows[0].n);
    const res = await handlers.handleFeedback({ message: 'orphan' }, { call: noPrincipal() });
    expect(res.isError).toBe(true);
    expect(Number((await appDb.db.query('SELECT count(*) AS n FROM feedback')).rows[0].n)).toBe(before);
  });
});

describe('branch_pin', () => {
  test('pin writes the principal\'s row and one event; a repeat writes none; unpin removes it with one event', async () => {
    const pinned = await handlers.handleBranchPin({ spineId: spine, projectId }, { call: callFor() });
    expect(pinned.structuredContent).toMatchObject({ outcome: 'pinned', pinned: true });
    expect(await pinRows()).toBe(1);
    expect(await pinEvents()).toHaveLength(1);
    expect((await pinEvents())[0]).toMatchObject({ principal_id: userId, project_id: projectId });

    const again = await handlers.handleBranchPin({ spineId: spine, projectId }, { call: callFor() });
    expect(again.structuredContent).toMatchObject({ outcome: 'pinned' });
    expect(await pinEvents()).toHaveLength(1);

    const gone = await handlers.handleBranchPin({ spineId: spine, projectId, pinned: false }, { call: callFor() });
    expect(gone.structuredContent).toMatchObject({ outcome: 'unpinned', pinned: false });
    expect(await pinRows()).toBe(0);
    expect(await pinEvents()).toHaveLength(2);

    const absent = await handlers.handleBranchPin({ spineId: spine, projectId, pinned: false }, { call: callFor() });
    expect(absent.structuredContent).toMatchObject({ outcome: 'absent' });
    expect(await pinEvents()).toHaveLength(2);
  });

  test('a spine that is not a live top-level branch of the project is not_found and writes nothing', async () => {
    const res = await handlers.handleBranchPin({ spineId: randomUUID(), projectId }, { call: callFor() });
    expect(res.structuredContent).toMatchObject({ outcome: 'not_found' });
    const archived = randomUUID();
    await appDb.db.query(`INSERT INTO tasks (id, project_id, title, status, type, tags, archived_at) VALUES ($1,$2,'gone','in_progress','feature','{}', NOW())`, [archived, projectId]);
    await appDb.db.query(
      `INSERT INTO branch_memberships (record_id, record_type, spine_id, spine_type, attached_to_id, attached_to_type, source, project_id)
       VALUES ($1,'context',$2,'task',$2,'task','recorded',$3)`, [randomUUID(), archived, projectId]);
    const gone = await handlers.handleBranchPin({ spineId: archived, projectId }, { call: callFor() });
    expect(gone.structuredContent).toMatchObject({ outcome: 'not_found' });
    expect(await pinEvents()).toHaveLength(2);
  });

  test('a pin past the cap is limit, and a per-call max can only lower the cap', async () => {
    const filler = randomUUID();
    await appDb.db.query('INSERT INTO user_branch_pins (user_id, project_id, spine_id) VALUES ($1,$2,$3)', [userId, projectId, filler]);
    const lowered = await handlers.handleBranchPin({ spineId: spine, projectId, max: 1 }, { call: callFor() });
    expect(lowered.structuredContent).toMatchObject({ outcome: 'limit', max: 1 });
    expect(await pinRows()).toBe(0);
    const raised = await handlers.handleBranchPin({ spineId: spine, projectId, max: 1_000_000 }, { call: callFor() });
    const config = await import('../config/branchPinConfig.js');
    expect(raised.structuredContent).toMatchObject({ outcome: 'pinned', max: config.BRANCH_PIN_MAX });
    await appDb.db.query('DELETE FROM user_branch_pins WHERE user_id = $1', [userId]);
  });

  test('a call with no resolved principal writes nothing', async () => {
    const res = await handlers.handleBranchPin({ spineId: spine, projectId }, { call: noPrincipal() });
    expect(res.isError).toBe(true);
    expect(await pinRows()).toBe(0);
  });
});
