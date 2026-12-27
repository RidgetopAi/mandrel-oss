/**
 * projectCreationGrantsCreator.db.test.ts — `POST /api/projects` creates the project AND
 * grants its creator access, by delegating to mcp-server's `project_create`.
 *
 * WHAT THIS PINS (the OUTCOME, against the live mcp-server and a real database):
 *   - a role 'user' login creates a project -> 201, the body's id is the id of the row with
 *     that name, `project_members` holds exactly one row for it (that user's), and the
 *     real projectContextMiddleware then lets that user through to it;
 *   - a body naming another user (createdBy / user_id / granted_by) still grants only the
 *     logged-in user; an admin creator gets exactly one row too;
 *   - a taken name -> 409 with one row of that name; no Authorization -> 401 and no row;
 *   - DELEGATION IS REAL: with the mcp-server unreachable the route answers 500 and no
 *     project row exists, which a backend-side INSERT could not do.
 *
 * The transaction that writes project + grant together is the mcp-server's own proof; this
 * suite proves both are visible through this backend's routes.
 *
 * RUN (throwaway DB — provision FIRST; --runInBand):
 *   bash scripts/provision-test-db.sh ci_projcreate
 *   eval "$(bash scripts/provision-test-db.sh ci_projcreate --print-env)"
 *   npx jest projectCreationGrantsCreator --runInBand --forceExit
 *   bash scripts/provision-test-db.sh ci_projcreate --drop
 */

import { createServer, AddressInfo } from 'net';
import request from 'supertest';
import express, { Express, Response } from 'express';
import { v4 as uuidv4 } from 'uuid';

import { projectContextMiddleware } from '../middleware/project';
import { db } from '../database/connection';
import { AuthService } from '../services/auth';
import authRouter from '../routes/auth';
import projectsRouter from '../routes/projects';
import { getRequestProjectId } from '../services/projectScopeResolver';
import { AuthenticatedRequest } from '../types/auth';
import { describeDb } from './helpers/dbContractGate';

describeDb('POST /api/projects — creator grant through project_create', () => {
  let app: Express;
  const password = 'ProbePassw0rd!projcreate';
  const userIds: string[] = [];
  const names: string[] = [];

  interface Login { id: string; token: string }

  async function seedUser(role: 'user' | 'admin'): Promise<Login> {
    const id = uuidv4();
    const username = `projcreate_${role}_${id.slice(0, 8)}`;
    userIds.push(id);
    await db.query(
      `INSERT INTO principals (id, username, email, password_hash, role, is_active, must_change_password)
       VALUES ($1, $2, $3, $4, $5, true, false)`,
      [id, username, `${username}@example.com`, await AuthService.hashPassword(password), role],
    );
    const login = await request(app).post('/api/auth/login').send({ username, password });
    expect(login.status).toBe(200);
    return { id, token: login.body.token as string };
  }

  const freshName = () => {
    const name = `projcreate-${uuidv4().slice(0, 8)}`;
    names.push(name);
    return name;
  };

  const post = (token: string | null, body: Record<string, unknown>) => {
    const req = request(app).post('/api/projects');
    return (token ? req.set('Authorization', `Bearer ${token}`) : req).send(body);
  };

  const projectRows = async (name: string) =>
    (await db.query('SELECT id FROM projects WHERE name = $1', [name])).rows as Array<{ id: string }>;
  const grantRows = async (projectId: string) =>
    (await db.query('SELECT user_id FROM project_members WHERE project_id = $1', [projectId])).rows as Array<{ user_id: string }>;

  beforeAll(async () => {
    app = express();
    app.use(express.json());
    app.use('/api', projectContextMiddleware);
    // Probe standing in for the controllers: reaching it is the privilege.
    app.get('/api/probe', (req, res: Response) =>
      res.json({ projectId: getRequestProjectId(req as AuthenticatedRequest) ?? null }));
    app.use('/api/auth', authRouter);
    app.use('/api/projects', projectsRouter);
  });

  afterAll(async () => {
    await db.query('DELETE FROM projects WHERE name = ANY($1::text[])', [names]);
    await db.query('DELETE FROM auth_tokens WHERE user_id = ANY($1::uuid[])', [userIds]);
    await db.query('DELETE FROM project_members WHERE user_id = ANY($1::uuid[])', [userIds]);
    await db.query('DELETE FROM principals WHERE id = ANY($1::uuid[])', [userIds]);
    await db.end();
  });

  it('a role user creates a project -> 201, one grant row for that user, and the middleware lets them in', async () => {
    const user = await seedUser('user');
    const name = freshName();

    const res = await post(user.token, { name, description: 'made by a non-admin' });
    expect(res.status).toBe(201);

    const rows = await projectRows(name);
    expect(rows).toHaveLength(1);
    expect(res.body.data.project.id).toBe(rows[0].id);
    expect(res.body.data.project.name).toBe(name);
    expect(res.body.data.project.description).toBe('made by a non-admin');

    expect(await grantRows(rows[0].id)).toEqual([{ user_id: user.id }]);

    const probe = await request(app)
      .get('/api/probe')
      .query({ project_id: rows[0].id })
      .set('Authorization', `Bearer ${user.token}`);
    expect(probe.status).toBe(200);
    expect(probe.body.projectId).toBe(rows[0].id);
  });

  it('a body naming another user still grants only the logged-in user', async () => {
    const user = await seedUser('user');
    const other = await seedUser('user');
    const name = freshName();

    const res = await post(user.token, { name, createdBy: other.id, user_id: other.id, granted_by: other.id });
    expect(res.status).toBe(201);

    const [row] = await projectRows(name);
    expect(await grantRows(row.id)).toEqual([{ user_id: user.id }]);
  });

  it('an admin creator also gets exactly one grant row', async () => {
    const admin = await seedUser('admin');
    const name = freshName();

    const res = await post(admin.token, { name });
    expect(res.status).toBe(201);

    const [row] = await projectRows(name);
    expect(await grantRows(row.id)).toEqual([{ user_id: admin.id }]);
  });

  it('a taken name -> 409 and still one row with that name', async () => {
    const user = await seedUser('user');
    const name = freshName();
    expect((await post(user.token, { name })).status).toBe(201);

    const again = await post(user.token, { name });
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('Project name already exists');
    expect(await projectRows(name)).toHaveLength(1);
  });

  it('no Authorization -> 401 and no row', async () => {
    const name = freshName();
    const res = await post(null, { name });
    expect(res.status).toBe(401);
    expect(await projectRows(name)).toHaveLength(0);
  });

  it('DELEGATION IS REAL: with no mcp-server reachable, POST answers 500 and no project row exists', async () => {
    const user = await seedUser('user');
    const name = freshName();
    const saved = process.env.MANDREL_MCP_URL;
    // A port just freed by a listener that was closed: nothing answers there.
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', () => r()));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));
    process.env.MANDREL_MCP_URL = `http://127.0.0.1:${port}`;
    try {
      const res = await post(user.token, { name });
      expect(res.status).toBe(500);
    } finally {
      if (saved === undefined) delete process.env.MANDREL_MCP_URL;
      else process.env.MANDREL_MCP_URL = saved;
    }
    expect(await projectRows(name)).toHaveLength(0);
  });
});
