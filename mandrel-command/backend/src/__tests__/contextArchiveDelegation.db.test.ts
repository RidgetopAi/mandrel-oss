/**
 * contextArchiveDelegation.db.test.ts — the Command context archive routes
 * (`DELETE /api/contexts/:id`, `POST /api/contexts/:id/restore`) and the proof that they
 * delegate to mcp-server's `context_delete` / `context_restore`.
 *
 * WHAT THIS PINS: status and body of each route for the six reachable cases, plus one case
 * that points the backend at a URL where nothing listens: the delete must then FAIL (500) and
 * leave the row live, which a raw UPDATE could not do.
 *
 * THE OBSERVABLE: every `archived_at` asserted is compared with the value READ BACK from the
 * `contexts` row by raw SQL the product does not share, so a body that merely
 * agrees with itself cannot pass.
 *
 * RUN (throwaway DB — provision FIRST; --runInBand):
 *   bash scripts/provision-test-db.sh ci_ctxarch
 *   eval "$(bash scripts/provision-test-db.sh ci_ctxarch --print-env)"
 *   npx jest contextArchiveDelegation --runInBand --forceExit
 *   bash scripts/provision-test-db.sh ci_ctxarch --drop
 */

import { createServer, AddressInfo } from 'net';
import request from 'supertest';
import express, { Express } from 'express';
import { v4 as uuidv4 } from 'uuid';

import { projectContextMiddleware } from '../middleware/project';
import { db } from '../database/connection';
import { AuthService } from '../services/auth';
import authRouter from '../routes/auth';
import contextsRouter from '../routes/contexts';
import { describeDb } from './helpers/dbContractGate';

describeDb('Context archive routes — status + body, and real delegation', () => {
  let app: Express;
  let projectId: string;
  let userId: string;
  let username: string;
  let token: string;
  const password = 'ProbePassw0rd!ctxarch';
  const createdContextIds: string[] = [];

  async function seedContext(archived: boolean): Promise<string> {
    const id = uuidv4();
    createdContextIds.push(id);
    await db.query(
      `INSERT INTO contexts (id, project_id, context_type, content, archived_at)
       VALUES ($1, $2, 'completion', $3, CASE WHEN $4::boolean THEN now() ELSE NULL END)`,
      [id, projectId, `archive route probe ${id.slice(0, 8)}`, archived],
    );
    return id;
  }

  /** The row's archived_at as an ISO string (or null) — read by SQL the product does not share. */
  async function rowArchivedAt(id: string): Promise<string | null> {
    const res = await db.query('SELECT archived_at FROM contexts WHERE id = $1', [id]);
    expect(res.rows).toHaveLength(1);
    const v = res.rows[0].archived_at;
    return v === null ? null : new Date(v).toISOString();
  }

  const del = (id: string) =>
    request(app).delete(`/api/contexts/${id}`).set('Authorization', `Bearer ${token}`);
  const restore = (id: string) =>
    request(app).post(`/api/contexts/${id}/restore`).set('Authorization', `Bearer ${token}`);

  beforeAll(async () => {
    app = express();
    app.use(express.json());
    app.use('/api', projectContextMiddleware);
    app.use('/api/auth', authRouter);
    app.use('/api/contexts', contextsRouter);

    projectId = uuidv4();
    await db.query(
      `INSERT INTO projects (id, name, description, status, created_at)
       VALUES ($1, $2, 'contextArchiveDelegation fixture', 'active', NOW())`,
      [projectId, `ctxarch-${projectId.slice(0, 8)}`],
    );
    userId = uuidv4();
    username = `ctxarch_${userId.slice(0, 8)}`;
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
    if (createdContextIds.length) {
      await db.query('DELETE FROM contexts WHERE id = ANY($1::uuid[])', [createdContextIds]);
    }
    await db.query('DELETE FROM auth_tokens WHERE user_id = $1', [userId]);
    await db.query('DELETE FROM principals WHERE id = $1', [userId]);
    await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
    await db.end();
  });

  it('DELETE of a live context -> 200 with archived_at = the row\'s, already_archived false', async () => {
    const id = await seedContext(false);
    expect(await rowArchivedAt(id)).toBeNull();

    const res = await del(id);
    const archivedAt = await rowArchivedAt(id);
    expect(archivedAt).not.toBeNull();
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ id, archived: true, archived_at: archivedAt, already_archived: false });
  });

  it('a SECOND DELETE -> 200 with already_archived true and the SAME archived_at', async () => {
    const id = await seedContext(false);
    const first = await del(id);
    expect(first.status).toBe(200);
    const firstAt = await rowArchivedAt(id);

    const second = await del(id);
    expect(await rowArchivedAt(id)).toBe(firstAt);
    expect(second.status).toBe(200);
    expect(second.body.data).toEqual({ id, archived: true, archived_at: firstAt, already_archived: true });
  });

  it('DELETE of an unknown uuid -> 404', async () => {
    const res = await del(uuidv4());
    expect(res.status).toBe(404);
  });

  it('POST restore of an archived context -> 200, row archived_at cleared', async () => {
    const id = await seedContext(true);
    expect(await rowArchivedAt(id)).not.toBeNull();

    const res = await restore(id);
    expect(await rowArchivedAt(id)).toBeNull();
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ id, archived: false, archived_at: null });
  });

  it('POST restore of a live context -> 200, the same data', async () => {
    const id = await seedContext(false);

    const res = await restore(id);
    expect(await rowArchivedAt(id)).toBeNull();
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ id, archived: false, archived_at: null });
  });

  it('POST restore of an unknown uuid -> 404', async () => {
    const res = await restore(uuidv4());
    expect(res.status).toBe(404);
  });

  it('DELEGATION IS REAL: with no mcp-server reachable, DELETE answers 500 and the row stays live', async () => {
    const id = await seedContext(false);
    const saved = process.env.MANDREL_MCP_URL;
    // A port just freed by a listener that was closed: nothing answers there.
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', () => r()));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));
    process.env.MANDREL_MCP_URL = `http://127.0.0.1:${port}`;
    try {
      const res = await del(id);
      expect(res.status).toBe(500);
    } finally {
      if (saved === undefined) delete process.env.MANDREL_MCP_URL;
      else process.env.MANDREL_MCP_URL = saved;
    }
    expect(await rowArchivedAt(id)).toBeNull();
  });
});
