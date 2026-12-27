/**
 * taskAttachmentDelegation.db.test.ts — `POST /api/tasks/:id/attachments` as a logged-in user,
 * against the REAL mcp-server (helpers/liveMcpServer.ts), and the proof that core attributes the
 * write to the human.
 *
 * WHAT THIS PINS: a user logs in and uploads an attachment. The `attachment_put` `op_events` row
 * has principal_id = the user's principals id and delegated_by = the instance principal (the
 * service credential the backend authenticates with), and the REST answer is the usual 201.
 *
 * THE OBSERVABLE: the op_events row is read back by raw SQL the product does not share.
 *
 * RUN (throwaway DB — provision FIRST; --runInBand):
 *   bash scripts/provision-test-db.sh ci_attdeleg
 *   eval "$(bash scripts/provision-test-db.sh ci_attdeleg --print-env)"
 *   npx jest taskAttachmentDelegation --runInBand --forceExit
 *   bash scripts/provision-test-db.sh ci_attdeleg --drop
 */

import request from 'supertest';
import express, { Express } from 'express';
import { v4 as uuidv4 } from 'uuid';

import { projectContextMiddleware } from '../middleware/project';
import { db } from '../database/connection';
import { AuthService } from '../services/auth';
import authRouter from '../routes/auth';
import { taskScopedAttachmentRoutes } from '../routes/taskAttachments';
import { describeDb } from './helpers/dbContractGate';

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108020000009077' +
    '53de0000000c4944415408d763f8ffff3f0005fe02fea739662500000000' +
    '49454e44ae426082',
  'hex',
);

describeDb('POST /api/tasks/:id/attachments — the op is attributed to the logged-in user', () => {
  let app: Express;
  let projectId: string;
  let taskId: string;
  let userId: string;
  let token: string;
  let instanceId: string;
  const password = 'ProbePassw0rd!attdeleg';

  beforeAll(async () => {
    app = express();
    app.use(express.json());
    app.use('/api', projectContextMiddleware);
    app.use('/api/auth', authRouter);
    app.use('/api/tasks', taskScopedAttachmentRoutes);

    projectId = uuidv4();
    await db.query(
      `INSERT INTO projects (id, name, description, status, created_at)
       VALUES ($1, $2, 'taskAttachmentDelegation fixture', 'active', NOW())`,
      [projectId, `attdeleg-${projectId.slice(0, 8)}`],
    );
    taskId = uuidv4();
    await db.query(
      `INSERT INTO tasks (id, project_id, title, type, status, priority)
       VALUES ($1, $2, 'attachment attribution probe', 'general', 'todo', 'medium')`,
      [taskId, projectId],
    );
    userId = uuidv4();
    const username = `attdeleg_${userId.slice(0, 8)}`;
    await db.query(
      `INSERT INTO principals (id, username, email, password_hash, role, is_active, must_change_password)
       VALUES ($1, $2, $3, $4, 'admin', true, false)`,
      [userId, username, `${username}@example.com`, await AuthService.hashPassword(password)],
    );
    instanceId = (await db.query(`SELECT id FROM principals WHERE kind = 'service' AND is_active = true`)).rows[0].id;
    const login = await request(app).post('/api/auth/login').send({ username, password });
    expect(login.status).toBe(200);
    token = login.body.token as string;
  });

  afterAll(async () => {
    await db.query('DELETE FROM op_events WHERE project_id = $1', [projectId]);
    await db.query('DELETE FROM task_attachments WHERE project_id = $1', [projectId]);
    await db.query('DELETE FROM tasks WHERE project_id = $1', [projectId]);
    await db.query('DELETE FROM sessions WHERE project_id = $1', [projectId]);
    await db.query('DELETE FROM auth_tokens WHERE user_id = $1', [userId]);
    await db.query('DELETE FROM principals WHERE id = $1', [userId]);
    await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
    await db.end();
  });

  it('the op_events row has principal_id = the user and delegated_by = the instance principal', async () => {
    const res = await request(app)
      .post(`/api/tasks/${taskId}/attachments`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Project-ID', projectId)
      .field('kind', 'before')
      .attach('file', PNG_1X1, { filename: 'before.png', contentType: 'image/png' });
    expect(res.status).toBe(201);

    const events = (
      await db.query(
        `SELECT op_id, principal_id, delegated_by FROM op_events WHERE project_id = $1 AND op_id = 'attachment_put'`,
        [projectId],
      )
    ).rows;
    expect(events).toEqual([{ op_id: 'attachment_put', principal_id: userId, delegated_by: instanceId }]);
  });
});
