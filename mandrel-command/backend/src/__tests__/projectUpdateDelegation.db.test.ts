/**
 * projectUpdateDelegation.db.test.ts — `PUT /api/projects/:id` and the proof that it
 * delegates to mcp-server's `project_update`.
 *
 * WHAT THIS PINS: status and body for a full update, an unknown id and a rename collision,
 * plus one case that points the backend at a URL where nothing listens: the update must then
 * FAIL (500) and leave the row unchanged, which a raw UPDATE could not do.
 *
 * THE OBSERVABLE: every value asserted is compared with the `projects` row READ BACK by raw
 * SQL the product does not share, so a body that merely agrees with itself cannot pass.
 *
 * RUN (throwaway DB — provision FIRST; --runInBand):
 *   bash scripts/provision-test-db.sh ci_projupd
 *   eval "$(bash scripts/provision-test-db.sh ci_projupd --print-env)"
 *   npx jest projectUpdateDelegation --runInBand --forceExit
 *   bash scripts/provision-test-db.sh ci_projupd --drop
 */

import { createServer, AddressInfo } from 'net';
import request from 'supertest';
import express, { Express } from 'express';
import { v4 as uuidv4 } from 'uuid';

import { projectContextMiddleware } from '../middleware/project';
import { db } from '../database/connection';
import { AuthService } from '../services/auth';
import authRouter from '../routes/auth';
import projectsRouter from '../routes/projects';
import { describeDb } from './helpers/dbContractGate';

describeDb('PUT /api/projects/:id — status + body, and real delegation', () => {
  let app: Express;
  let userId: string;
  let username: string;
  let token: string;
  const password = 'ProbePassw0rd!projupd';
  const createdProjectIds: string[] = [];

  async function seedProject(): Promise<{ id: string; name: string }> {
    const id = uuidv4();
    const name = `projupd-${id.slice(0, 8)}`;
    createdProjectIds.push(id);
    await db.query(
      `INSERT INTO projects (id, name, description, status, git_repo_url, root_directory, metadata, created_at)
       VALUES ($1, $2, 'projectUpdateDelegation fixture', 'active', 'https://example.com/old.git', '/old/root', '{"old":true}'::jsonb, NOW())`,
      [id, name],
    );
    return { id, name };
  }

  async function row(id: string) {
    const res = await db.query(
      'SELECT name, description, git_repo_url, root_directory, metadata FROM projects WHERE id = $1',
      [id],
    );
    expect(res.rows).toHaveLength(1);
    return res.rows[0];
  }

  const put = (id: string, body: Record<string, unknown>) =>
    request(app).put(`/api/projects/${id}`).set('Authorization', `Bearer ${token}`).send(body);

  beforeAll(async () => {
    app = express();
    app.use(express.json());
    app.use('/api', projectContextMiddleware);
    app.use('/api/auth', authRouter);
    app.use('/api/projects', projectsRouter);

    userId = uuidv4();
    username = `projupd_${userId.slice(0, 8)}`;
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
    if (createdProjectIds.length) {
      await db.query('DELETE FROM projects WHERE id = ANY($1::uuid[])', [createdProjectIds]);
    }
    await db.query('DELETE FROM auth_tokens WHERE user_id = $1', [userId]);
    await db.query('DELETE FROM principals WHERE id = $1', [userId]);
    await db.end();
  });

  it('UPDATE: name, description, git_repo_url, root_directory and metadata -> 200, body and row hold them', async () => {
    const { id } = await seedProject();
    const sent = {
      name: `projupd-renamed-${id.slice(0, 8)}`,
      description: 'updated through the route',
      git_repo_url: 'https://example.com/new.git',
      root_directory: '/new/root',
      metadata: { fresh: 'yes', n: 2 },
    };

    const res = await put(id, sent);
    expect(res.status).toBe(200);
    expect(res.body.data.project.id).toBe(id);
    for (const key of Object.keys(sent) as Array<keyof typeof sent>) {
      expect(res.body.data.project[key]).toEqual(sent[key]);
    }

    const stored = await row(id);
    expect(stored.name).toBe(sent.name);
    expect(stored.description).toBe(sent.description);
    expect(stored.git_repo_url).toBe(sent.git_repo_url);
    expect(stored.root_directory).toBe(sent.root_directory);
    expect(stored.metadata).toEqual(sent.metadata);
  });

  it('PUT on an unknown uuid -> 404', async () => {
    const res = await put(uuidv4(), { description: 'nobody home' });
    expect(res.status).toBe(404);
  });

  it('COLLISION: renaming onto another project\'s name -> 409, the row keeps its old name', async () => {
    const a = await seedProject();
    const b = await seedProject();

    const res = await put(a.id, { name: b.name });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('Project name already exists');
    expect((await row(a.id)).name).toBe(a.name);
  });

  it('DELEGATION IS REAL: with no mcp-server reachable, PUT answers 500 and the row is unchanged', async () => {
    const { id } = await seedProject();
    const saved = process.env.MANDREL_MCP_URL;
    // A port just freed by a listener that was closed: nothing answers there.
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', () => r()));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));
    process.env.MANDREL_MCP_URL = `http://127.0.0.1:${port}`;
    try {
      const res = await put(id, { description: 'must not land' });
      expect(res.status).toBe(500);
    } finally {
      if (saved === undefined) delete process.env.MANDREL_MCP_URL;
      else process.env.MANDREL_MCP_URL = saved;
    }
    expect((await row(id)).description).toBe('projectUpdateDelegation fixture');
  });
});
