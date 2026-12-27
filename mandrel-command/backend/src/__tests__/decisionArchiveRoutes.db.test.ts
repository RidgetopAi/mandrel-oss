/**
 * decisionArchiveRoutes.db.test.ts — PIN (characterization) of the Command decision archive
 * routes: `DELETE /api/decisions/:id` and `POST /api/decisions/:id/restore`.
 *
 * WHAT THIS PINS: the exact status code and the exact JSON body of each route for the six
 * cases a caller can reach — delete of a live decision, a SECOND delete of it, delete of an
 * unknown id, restore of an archived decision, restore of a live decision, restore of an
 * unknown id. It is written to pass UNCHANGED against the raw-SQL implementation and against
 * the implementation that delegates to mcp-server's `decision_delete` / `decision_restore`
 * (a live mcp-server is started for it — see LIVE_MCP_SUITES in helpers/liveMcpServer.ts).
 * The refactor changed WHO writes the row, never what the REST caller sees.
 *
 * THE OBSERVABLE: every `archived_at` asserted is compared with the value READ BACK from the
 * `technical_decisions` row by raw SQL the product does not share, so a body that merely
 * agrees with itself cannot pass.
 *
 * RUN (throwaway DB — provision FIRST; --runInBand):
 *   bash scripts/provision-test-db.sh ci_decarch
 *   eval "$(bash scripts/provision-test-db.sh ci_decarch --print-env)"
 *   npx jest decisionArchiveRoutes --runInBand --forceExit
 *   bash scripts/provision-test-db.sh ci_decarch --drop
 */

import request from 'supertest';
import express, { Express } from 'express';
import { v4 as uuidv4 } from 'uuid';

import { projectContextMiddleware } from '../middleware/project';
import { db } from '../database/connection';
import { AuthService } from '../services/auth';
import authRouter from '../routes/auth';
import decisionsRouter from '../routes/decisions';
import { describeDb } from './helpers/dbContractGate';

describeDb('Decision archive routes — exact status + body (delete / restore)', () => {
  let app: Express;
  let projectId: string;
  let userId: string;
  let username: string;
  let token: string;
  const password = 'ProbePassw0rd!decarch';
  const createdDecisionIds: string[] = [];

  async function seedDecision(archived: boolean): Promise<{ id: string; title: string }> {
    const id = uuidv4();
    const title = `archive route probe ${id.slice(0, 8)}`;
    createdDecisionIds.push(id);
    await db.query(
      `INSERT INTO technical_decisions
         (id, project_id, decision_type, title, description, rationale, impact_level, archived_at)
       VALUES ($1, $2, 'architecture', $3, 'seeded by decisionArchiveRoutes.db.test',
               'seeded rationale', 'medium',
               CASE WHEN $4::boolean THEN now() ELSE NULL END)`,
      [id, projectId, title, archived],
    );
    return { id, title };
  }

  /** The row's archived_at as an ISO string (or null) — the value the bodies must equal. */
  async function rowArchivedAt(id: string): Promise<string | null> {
    const res = await db.query('SELECT archived_at FROM technical_decisions WHERE id = $1', [id]);
    expect(res.rows).toHaveLength(1);
    const v = res.rows[0].archived_at;
    return v === null ? null : new Date(v).toISOString();
  }

  const del = (id: string) =>
    request(app).delete(`/api/decisions/${id}`).set('Authorization', `Bearer ${token}`);
  const restore = (id: string) =>
    request(app).post(`/api/decisions/${id}/restore`).set('Authorization', `Bearer ${token}`);

  beforeAll(async () => {
    app = express();
    app.use(express.json());
    app.use('/api', projectContextMiddleware);
    app.use('/api/auth', authRouter);
    app.use('/api/decisions', decisionsRouter);

    projectId = uuidv4();
    await db.query(
      `INSERT INTO projects (id, name, description, status, created_at)
       VALUES ($1, $2, 'decisionArchiveRoutes fixture', 'active', NOW())`,
      [projectId, `decarch-${projectId.slice(0, 8)}`],
    );
    userId = uuidv4();
    username = `decarch_${userId.slice(0, 8)}`;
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
    if (createdDecisionIds.length) {
      await db.query('DELETE FROM technical_decisions WHERE id = ANY($1::uuid[])', [createdDecisionIds]);
    }
    await db.query('DELETE FROM auth_tokens WHERE user_id = $1', [userId]);
    await db.query('DELETE FROM principals WHERE id = $1', [userId]);
    await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
    await db.end();
  });

  it('DELETE of a live decision -> 200 with archived_at = the row\'s, already_archived false', async () => {
    const { id, title } = await seedDecision(false);
    expect(await rowArchivedAt(id)).toBeNull(); // positive control: live before

    const res = await del(id);
    const archivedAt = await rowArchivedAt(id);
    expect(archivedAt).not.toBeNull();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: { id, archived: true, archived_at: archivedAt, already_archived: false },
      message: `Decision "${title}" deleted successfully`,
    });
  });

  it('a SECOND DELETE -> 200 with already_archived true and the ORIGINAL archived_at', async () => {
    const { id, title } = await seedDecision(false);
    const first = await del(id);
    expect(first.status).toBe(200);
    const firstAt = await rowArchivedAt(id);
    expect(first.body.data.archived_at).toBe(firstAt);

    const second = await del(id);
    const secondAt = await rowArchivedAt(id);
    expect(secondAt).toBe(firstAt); // not rewritten
    expect(second.status).toBe(200);
    expect(second.body).toEqual({
      success: true,
      data: { id, archived: true, archived_at: firstAt, already_archived: true },
      message: `Decision "${title}" was already deleted`,
    });
  });

  it('DELETE of an unknown uuid -> 404 Decision not found', async () => {
    const res = await del(uuidv4());
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, message: 'Decision not found' });
  });

  it('POST restore of an archived decision -> 200, archived false, row archived_at cleared', async () => {
    const { id, title } = await seedDecision(true);
    expect(await rowArchivedAt(id)).not.toBeNull(); // positive control: archived before

    const res = await restore(id);
    expect(await rowArchivedAt(id)).toBeNull();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: { id, archived: false, archived_at: null },
      message: `Decision "${title}" restored successfully`,
    });
  });

  it('POST restore of a live decision -> 200, the same body (idempotent no-op)', async () => {
    const { id, title } = await seedDecision(false);

    const res = await restore(id);
    expect(await rowArchivedAt(id)).toBeNull();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: { id, archived: false, archived_at: null },
      message: `Decision "${title}" restored successfully`,
    });
  });

  it('POST restore of an unknown uuid -> 404 Decision not found', async () => {
    const res = await restore(uuidv4());
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ success: false, message: 'Decision not found' });
  });
});
