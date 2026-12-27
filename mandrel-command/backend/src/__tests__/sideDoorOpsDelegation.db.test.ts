/**
 * sideDoorOpsDelegation.db.test.ts — `POST /api/feedback` and the two TreeWalker pin routes, and
 * the proof that each delegates to its mcp-server op (`mandrel_feedback`, `branch_pin`) AS THE
 * LOGGED-IN USER with the wire unchanged.
 *
 * Drives the real Express app with real JWTs against the migrated database and a LIVE mcp-server
 * (this file is in LIVE_MCP_SUITES). Every stored value is read back by raw SQL the product does not
 * share: the feedback row's `user_id`, the pin rows, and the `op_events` row each write leaves.
 */
import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import app from '../server';
import { AuthService } from '../services/auth';
import { db } from '../database/connection';
import { TREEWALKER_CONFIG } from '../config/treewalkerConfig';
import { FEEDBACK_MESSAGE_MAX } from '@mandrel/contracts';
import { describeDb } from './helpers/dbContractGate';

describeDb('feedback and pin routes delegate to their ops as the logged-in user', () => {
  const U = uuidv4();
  const U_OTHER = uuidv4();
  const P = uuidv4();
  const Q = uuidv4();
  const NAME = `sdop_${U.slice(0, 8)}`;
  let token: string;
  let tokenOther: string;
  let drawerP: string;
  let drawerP2: string;
  let drawerQ: string;
  const feedbackIds: string[] = [];

  const mintToken = async (id: string, name: string) => {
    await db.query(
      `INSERT INTO principals (id, username, email, password_hash, role, is_active)
       VALUES ($1,$2,$3,$4,'admin',true)`,
      [id, name, `${name}@x.test`, '$2b$04$notarealhashnotarealhashno']);
    const { tokenId } = await AuthService.createSession(id);
    return AuthService.generateJWT({ id, username: name, email: `${name}@x.test`, role: 'admin' } as never, tokenId);
  };

  const drawer = async (project: string, title: string): Promise<string> => {
    const spine = uuidv4();
    const leaf = uuidv4();
    await db.query(
      `INSERT INTO tasks (id, project_id, title, status, type, tags, created_at)
       VALUES ($1,$2,$3,'in_progress','feature','{}',NOW())`, [spine, project, title]);
    await db.query(
      `INSERT INTO contexts (id, project_id, context_type, content, tags, created_at)
       VALUES ($1,$2,'discussion',$3,'{}',NOW())`, [leaf, project, `leaf of ${title}`]);
    await db.query(
      `INSERT INTO branch_memberships (record_id, record_type, spine_id, spine_type,
          attached_to_id, attached_to_type, source, project_id, created_at)
       VALUES ($1,'context',$2,'task',$2,'task','recorded',$3,NOW())`, [leaf, spine, project]);
    return spine;
  };

  const feedback = (body: Record<string, unknown>, as: string = token) =>
    request(app).post('/api/feedback').set('Authorization', `Bearer ${as}`).send(body);
  const pin = (spine: string, project: string = P, as: string = token) =>
    request(app).put(`/api/treewalker/branches/${spine}/pin`)
      .set('Authorization', `Bearer ${as}`).set('X-Project-ID', project);
  const unpin = (spine: string, project: string = P, as: string = token) =>
    request(app).delete(`/api/treewalker/branches/${spine}/pin`)
      .set('Authorization', `Bearer ${as}`).set('X-Project-ID', project);
  const pinEvents = async (spine: string) =>
    (await db.query(
      `SELECT principal_id, project_id, data FROM op_events
        WHERE op_id = 'branch_pin' AND data->>'spineId' = $1 ORDER BY seq`, [spine])).rows;

  beforeAll(async () => {
    await db.query(`INSERT INTO projects (id, name) VALUES ($1,$2),($3,$4)`, [P, `sdop-p-${P}`, Q, `sdop-q-${Q}`]);
    token = await mintToken(U, NAME);
    tokenOther = await mintToken(U_OTHER, `${NAME}_o`);
    drawerP = await drawer(P, 'drawer p');
    drawerP2 = await drawer(P, 'drawer p2');
    drawerQ = await drawer(Q, 'drawer q');
  });

  afterAll(async () => {
    await db.query('DELETE FROM op_events WHERE principal_id = ANY($1::uuid[])', [[U, U_OTHER]]);
    await db.query('DELETE FROM feedback WHERE user_id = ANY($1::uuid[]) OR id = ANY($2::uuid[])', [[U, U_OTHER], feedbackIds]);
    await db.query('DELETE FROM branch_memberships WHERE project_id = ANY($1::uuid[])', [[P, Q]]);
    await db.query('DELETE FROM tasks WHERE project_id = ANY($1::uuid[])', [[P, Q]]);
    await db.query('DELETE FROM contexts WHERE project_id = ANY($1::uuid[])', [[P, Q]]);
    await db.query('DELETE FROM projects WHERE id = ANY($1::uuid[])', [[P, Q]]);
    await db.query('DELETE FROM auth_tokens WHERE user_id = ANY($1::uuid[])', [[U, U_OTHER]]);
    await db.query('DELETE FROM principals WHERE id = ANY($1::uuid[])', [[U, U_OTHER]]);
    await db.end();
  });

  describe('POST /api/feedback', () => {
    it('201 with the unchanged body keys; the row and the op_events row belong to the logged-in user', async () => {
      const res = await feedback({ type: 'idea', severity: 'high', message: '  a delegated note  ', page: '/somewhere' });
      expect(res.status).toBe(201);
      expect(Object.keys(res.body).sort()).toEqual(['data', 'message', 'success']);
      expect(res.body.success).toBe(true);
      expect(res.body.message).toBe('Thanks — got it');
      expect(Object.keys(res.body.data)).toEqual(['feedback']);
      const fb = res.body.data.feedback;
      expect(Object.keys(fb).sort()).toEqual(['created_at', 'id', 'message', 'page', 'severity', 'type', 'username']);
      expect(fb).toMatchObject({ username: NAME, type: 'idea', severity: 'high', message: 'a delegated note', page: '/somewhere' });
      feedbackIds.push(fb.id);

      const row = (await db.query('SELECT user_id, username, message FROM feedback WHERE id = $1', [fb.id])).rows[0];
      expect(row.user_id).toBe(U);
      expect(row.username).toBe(NAME);
      const events = (await db.query(
        `SELECT principal_id, effect, outcome FROM op_events WHERE op_id = 'mandrel_feedback' AND data->>'feedbackId' = $1`, [fb.id])).rows;
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ principal_id: U, effect: 'write', outcome: 'ok' });
    });

    it('defaults type bug / severity medium and stores no page when none is sent', async () => {
      const res = await feedback({ message: 'defaults' });
      expect(res.status).toBe(201);
      feedbackIds.push(res.body.data.feedback.id);
      expect(res.body.data.feedback).toMatchObject({ type: 'bug', severity: 'medium', page: null });
    });

    it('a different logged-in user owns their own row', async () => {
      const res = await feedback({ message: 'from the other user' }, tokenOther);
      expect(res.status).toBe(201);
      feedbackIds.push(res.body.data.feedback.id);
      const row = (await db.query('SELECT user_id FROM feedback WHERE id = $1', [res.body.data.feedback.id])).rows[0];
      expect(row.user_id).toBe(U_OTHER);
    });

    it('an over-long message, a bad type and a bad severity answer the unchanged 400 bodies and write nothing', async () => {
      const before = Number((await db.query('SELECT count(*) AS n FROM feedback WHERE user_id = $1', [U])).rows[0].n);
      const long = await feedback({ message: 'x'.repeat(FEEDBACK_MESSAGE_MAX + 1) });
      const badType = await feedback({ message: 'ok', type: 'rant' });
      const badSeverity = await feedback({ message: 'ok', severity: 'urgent' });
      expect(long.status).toBe(400);
      expect(long.body).toEqual({ success: false, error: 'Bad Request', message: `Message must be ${FEEDBACK_MESSAGE_MAX} characters or fewer` });
      expect(badType.status).toBe(400);
      expect(badType.body).toEqual({ success: false, error: 'Bad Request', message: 'Invalid type. Must be one of: bug, idea, question' });
      expect(badSeverity.status).toBe(400);
      expect(badSeverity.body).toEqual({ success: false, error: 'Bad Request', message: 'Invalid severity. Must be one of: low, medium, high' });
      const after = Number((await db.query('SELECT count(*) AS n FROM feedback WHERE user_id = $1', [U])).rows[0].n);
      expect(after).toBe(before);
    });
  });

  describe('TreeWalker pin routes', () => {
    it('PUT answers 200 {spineId, pinned:true}, writes the user\'s pin and one op_events row; DELETE answers pinned:false', async () => {
      const put = await pin(drawerP);
      expect(put.status).toBe(200);
      expect(put.body.data).toEqual({ spineId: drawerP, pinned: true });
      expect((await db.query('SELECT 1 FROM user_branch_pins WHERE user_id=$1 AND project_id=$2 AND spine_id=$3', [U, P, drawerP])).rowCount).toBe(1);
      const events = await pinEvents(drawerP);
      expect(events).toHaveLength(1);
      expect(events[0].principal_id).toBe(U);
      expect(events[0].project_id).toBe(P);
      expect(events[0].data).toEqual({ spineId: drawerP, pinned: true });

      // idempotent: a repeat writes no second event
      expect((await pin(drawerP)).status).toBe(200);
      expect(await pinEvents(drawerP)).toHaveLength(1);

      const del = await unpin(drawerP);
      expect(del.status).toBe(200);
      expect(del.body.data).toEqual({ spineId: drawerP, pinned: false });
      expect((await db.query('SELECT 1 FROM user_branch_pins WHERE user_id=$1 AND spine_id=$2', [U, drawerP])).rowCount).toBe(0);
      const after = await pinEvents(drawerP);
      expect(after).toHaveLength(2);
      expect(after[1].principal_id).toBe(U);
      expect(after[1].data).toEqual({ spineId: drawerP, pinned: false });

      // idempotent: unpinning what is not pinned still answers 200 and writes nothing more
      expect((await unpin(drawerP)).status).toBe(200);
      expect(await pinEvents(drawerP)).toHaveLength(2);
    });

    it('a spine outside the caller\'s scope, an unknown uuid both answer 404 "Branch not found"', async () => {
      const cross = await pin(drawerQ, P);
      const unknown = await pin(uuidv4(), P);
      for (const r of [cross, unknown]) {
        expect(r.status).toBe(404);
        expect(r.body.error).toBe('Branch not found');
      }
      expect((await db.query('SELECT 1 FROM user_branch_pins WHERE spine_id = $1', [drawerQ])).rowCount).toBe(0);
      expect(await pinEvents(drawerQ)).toHaveLength(0);
    });

    it('pinning past the cap answers 409 with the unchanged message and writes nothing', async () => {
      const cap = TREEWALKER_CONFIG.pinsMax;
      // fixture rows: the user already holds `cap` pins in P
      const fillers = Array.from({ length: cap }, () => uuidv4());
      for (const spine of fillers) {
        await db.query('INSERT INTO user_branch_pins (user_id, project_id, spine_id) VALUES ($1,$2,$3)', [U, P, spine]);
      }
      try {
        const over = await pin(drawerP2);
        expect(over.status).toBe(409);
        expect(over.body.error).toBe(`pin limit reached (${cap})`);
        expect((await db.query('SELECT 1 FROM user_branch_pins WHERE spine_id = $1', [drawerP2])).rowCount).toBe(0);
        expect(await pinEvents(drawerP2)).toHaveLength(0);
      } finally {
        await db.query('DELETE FROM user_branch_pins WHERE user_id = $1 AND spine_id = ANY($2::uuid[])', [U, fillers]);
      }
    });

    it('the pin is the caller\'s own: another user\'s DELETE does not remove it', async () => {
      expect((await pin(drawerP2)).status).toBe(200);
      expect((await unpin(drawerP2, P, tokenOther)).status).toBe(200);
      expect((await db.query('SELECT 1 FROM user_branch_pins WHERE user_id=$1 AND spine_id=$2', [U, drawerP2])).rowCount).toBe(1);
      expect((await unpin(drawerP2)).status).toBe(200);
    });
  });
});
