/**
 * contextCreateDelegation.db.test.ts — `POST /api/contexts` as a logged-in user, against the REAL
 * mcp-server (helpers/liveMcpServer.ts), and the proof that core attributes the write to the human.
 *
 * WHAT THIS PINS: a user logs in and creates a context. The `op_events` row for that context has
 * principal_id = the user's principals id and delegated_by = the instance principal (the service
 * credential the backend authenticates with), and the REST answer is the usual 201.
 *
 * THE OBSERVABLE: the contexts row and the op_events row are read back by raw SQL the product does
 * not share, so a body that merely agrees with itself cannot pass.
 *
 * RUN (throwaway DB — provision FIRST; --runInBand):
 *   bash scripts/provision-test-db.sh ci_ctxcreate
 *   eval "$(bash scripts/provision-test-db.sh ci_ctxcreate --print-env)"
 *   npx jest contextCreateDelegation --runInBand --forceExit
 *   bash scripts/provision-test-db.sh ci_ctxcreate --drop
 */

import request from 'supertest';
import express, { Express } from 'express';
import { v4 as uuidv4 } from 'uuid';

import { projectContextMiddleware } from '../middleware/project';
import { db } from '../database/connection';
import { AuthService } from '../services/auth';
import authRouter from '../routes/auth';
import contextsRouter from '../routes/contexts';
import { describeDb } from './helpers/dbContractGate';

describeDb('POST /api/contexts — the op is attributed to the logged-in user', () => {
  let app: Express;
  let projectId: string;
  let userId: string;
  let token: string;
  let instanceId: string;
  const password = 'ProbePassw0rd!ctxcreate';

  beforeAll(async () => {
    app = express();
    app.use(express.json());
    app.use('/api', projectContextMiddleware);
    app.use('/api/auth', authRouter);
    app.use('/api/contexts', contextsRouter);

    projectId = uuidv4();
    await db.query(
      `INSERT INTO projects (id, name, description, status, created_at)
       VALUES ($1, $2, 'contextCreateDelegation fixture', 'active', NOW())`,
      [projectId, `ctxcreate-${projectId.slice(0, 8)}`],
    );
    userId = uuidv4();
    const username = `ctxcreate_${userId.slice(0, 8)}`;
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
    await db.query('DELETE FROM contexts WHERE project_id = $1', [projectId]);
    await db.query('DELETE FROM sessions WHERE project_id = $1', [projectId]);
    await db.query('DELETE FROM auth_tokens WHERE user_id = $1', [userId]);
    await db.query('DELETE FROM principals WHERE id = $1', [userId]);
    await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
    await db.end();
  });

  it('the op_events row has principal_id = the user and delegated_by = the instance principal', async () => {
    const content = `create route attribution probe ${uuidv4()}`;
    const res = await request(app)
      .post('/api/contexts')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Project-ID', projectId)
      .send({ content, type: 'note' });
    expect(res.status).toBe(201);

    const rows = (await db.query('SELECT id FROM contexts WHERE content = $1 AND project_id = $2', [content, projectId])).rows;
    expect(rows).toHaveLength(1);
    const events = (
      await db.query('SELECT op_id, principal_id, delegated_by FROM op_events WHERE target_id = $1', [rows[0].id])
    ).rows;
    expect(events).toEqual([{ op_id: 'context_store', principal_id: userId, delegated_by: instanceId }]);
  });
});
