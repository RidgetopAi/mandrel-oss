/**
 * taskArchiveDelegation.db.test.ts — the Command UI's task Delete / Restore routes delegate to
 * mcp-server's `task_delete` / `task_restore`, so a UI delete is CLAIM-FENCED like a UI edit.
 *
 *   DELETE /api/tasks/:id         → task_delete   (no `force`)
 *   POST   /api/tasks/:id/restore → task_restore
 *
 * Runs against the REAL mcp-server with task claims ENABLED (prod's setting) — see
 * LIVE_MCP_SUITES / helpers/liveMcpServer.ts. Every value asserted is compared with the row READ
 * BACK by raw SQL the product does not share.
 *
 * What it pins:
 *   1. CLAIM FENCE — a task holding an unexpired claim: 409, `success: false`, an `error`
 *      naming the holder, and `archived_at` still NULL. The same task with its claim expired
 *      deletes with 200.
 *   2. ROUND TRIP — delete then restore of an unclaimed task: 200 with the body shapes the
 *      controller has always returned; a second delete reports already_archived; an unknown
 *      uuid is 404 on both routes.
 *
 * RUN (throwaway DB — provision FIRST; --runInBand):
 *   bash scripts/provision-test-db.sh ci_taskarch
 *   eval "$(bash scripts/provision-test-db.sh ci_taskarch --print-env)"
 *   npx jest taskArchiveDelegation --runInBand --forceExit
 *   bash scripts/provision-test-db.sh ci_taskarch --drop
 */

import request from 'supertest';
import express, { Express } from 'express';
import { v4 as uuidv4 } from 'uuid';

import { projectContextMiddleware } from '../middleware/project';
import { db } from '../database/connection';
import { AuthService } from '../services/auth';
import authRouter from '../routes/auth';
import tasksRouter from '../routes/tasks';
import { describeDb } from './helpers/dbContractGate';

describeDb('Task archive routes delegate to task_delete / task_restore (claim-fenced)', () => {
  let app: Express;
  let projectId: string;
  let userId: string;
  let username: string;
  let token: string;
  const password = 'ProbePassw0rd!taskarch';
  const createdTaskIds: string[] = [];

  async function seedTask(): Promise<string> {
    const id = uuidv4();
    createdTaskIds.push(id);
    await db.query(
      `INSERT INTO tasks (id, project_id, title, description, type, status, priority, tags)
       VALUES ($1, $2, $3, 'seeded by taskArchiveDelegation.db.test', 'general', 'todo', 'medium',
               ARRAY['archive-delegation'])`,
      [id, projectId, `archive delegation probe ${id.slice(0, 8)}`],
    );
    return id;
  }

  /** Put a claim on a task; `minutes` negative = already expired. */
  async function seedClaim(id: string, actor: string, minutes: number): Promise<void> {
    await db.query(
      `UPDATE tasks
          SET claim_id = gen_random_uuid(),
              claim_actor = $2,
              claim_expires_at = now() + ($3::text || ' minutes')::interval
        WHERE id = $1`,
      [id, actor, String(minutes)],
    );
  }

  /** The row's archived_at as an ISO string (or null) — the value the bodies must equal. */
  async function rowArchivedAt(id: string): Promise<string | null> {
    const res = await db.query('SELECT archived_at FROM tasks WHERE id = $1', [id]);
    expect(res.rows).toHaveLength(1);
    const v = res.rows[0].archived_at;
    return v === null ? null : new Date(v).toISOString();
  }

  const del = (id: string) =>
    request(app).delete(`/api/tasks/${id}`).set('Authorization', `Bearer ${token}`);
  const restore = (id: string) =>
    request(app).post(`/api/tasks/${id}/restore`).set('Authorization', `Bearer ${token}`);

  beforeAll(async () => {
    app = express();
    app.use(express.json());
    app.use('/api', projectContextMiddleware);
    app.use('/api/auth', authRouter);
    app.use('/api/tasks', tasksRouter);

    projectId = uuidv4();
    await db.query(
      `INSERT INTO projects (id, name, description, status, created_at)
       VALUES ($1, $2, 'taskArchiveDelegation fixture', 'active', NOW())`,
      [projectId, `taskarch-${projectId.slice(0, 8)}`],
    );
    userId = uuidv4();
    username = `taskarch_${userId.slice(0, 8)}`;
    await db.query(
      `INSERT INTO principals (id, username, email, password_hash, role, is_active, must_change_password)
       VALUES ($1, $2, $3, $4, 'admin', true, false)`,
      [userId, username, `${username}@example.com`, await AuthService.hashPassword(password)],
    );
    const login = await request(app).post('/api/auth/login').send({ username, password });
    expect(login.status).toBe(200);
    token = login.body.token as string;
  });

  afterAll(async () => {
    if (createdTaskIds.length) {
      await db.query('DELETE FROM tasks WHERE id = ANY($1::uuid[])', [createdTaskIds]);
    }
    await db.query('DELETE FROM auth_tokens WHERE user_id = $1', [userId]);
    await db.query('DELETE FROM principals WHERE id = $1', [userId]);
    await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
    await db.end();
  });

  describe('CLAIM FENCE', () => {
    it('DELETE of a task holding a LIVE claim -> 409 naming the holder; the row stays live', async () => {
      const id = await seedTask();
      await seedClaim(id, 'holder-fence-A', 45);
      expect(await rowArchivedAt(id)).toBeNull(); // positive control: live before

      const res = await del(id);

      expect(res.status).toBe(409);
      expect(res.body.success).toBe(false);
      expect(typeof res.body.error).toBe('string');
      expect(res.body.error).toContain('holder-fence-A');
      expect(await rowArchivedAt(id)).toBeNull();
    });

    it('the same task with its claim EXPIRED deletes with 200', async () => {
      const id = await seedTask();
      await seedClaim(id, 'holder-fence-B', -5);

      const res = await del(id);
      const archivedAt = await rowArchivedAt(id);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(archivedAt).not.toBeNull();
      expect(res.body.data.archived_at).toBe(archivedAt);
    });
  });

  describe('ROUND TRIP', () => {
    it('delete -> 200 archived, a second delete -> already_archived, restore -> 200 with the task', async () => {
      const id = await seedTask();
      expect(await rowArchivedAt(id)).toBeNull(); // positive control

      const first = await del(id);
      const archivedAt = await rowArchivedAt(id);
      expect(archivedAt).not.toBeNull();
      expect(first.status).toBe(200);
      expect(first.body).toEqual({
        success: true,
        data: {
          message: 'Task deleted successfully',
          archived: true,
          archived_at: archivedAt,
          already_archived: false,
        },
      });

      const second = await del(id);
      expect(await rowArchivedAt(id)).toBe(archivedAt); // not rewritten
      expect(second.status).toBe(200);
      expect(second.body).toEqual({
        success: true,
        data: {
          message: 'Task was already deleted',
          archived: true,
          archived_at: archivedAt,
          already_archived: true,
        },
      });

      const back = await restore(id);
      expect(back.status).toBe(200);
      expect(back.body.success).toBe(true);
      expect(back.body.data.task.id).toBe(id);
      expect(back.body.data.task.archived_at).toBeNull();
      expect(back.body.data.message).toBe('Task restored successfully');
      expect(await rowArchivedAt(id)).toBeNull();
    });

    it('DELETE and RESTORE of an unknown uuid -> 404', async () => {
      const missing = uuidv4();
      const d = await del(missing);
      expect(d.status).toBe(404);
      expect(d.body).toEqual({ success: false, error: 'Task not found' });
      const r = await restore(missing);
      expect(r.status).toBe(404);
      expect(r.body).toEqual({ success: false, error: 'Task not found' });
    });
  });
});
