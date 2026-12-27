/**
 * taskDelegationLoggedInUser.db.test.ts — every task, attachment and tool-proxy call the Command
 * backend makes on behalf of a logged-in user names that user in the delegation header.
 *
 * WHAT THIS PINS: a user (an principals row) logs in, then drives each call site through its
 * route. A RECORDING STAND-IN for the mcp-server, reached through MANDREL_MCP_URL, captures every
 * request. For each site the request carries
 *   X-Mandrel-Delegated-By == the user's principals id   and   X-Actor-ID == the username.
 *
 * THE SITES (11): task create/update/delete/restore/bulk status/bulk move; attachment upload/
 * bytes/delete; the generic tool proxy's POST /api/mcp/tools/:toolName and GET /api/mcp/tools.
 *
 * NEGATIVE CONTROL: the same service functions, called with no delegated user, send NO
 * delegation header.
 *
 * RUN (throwaway DB — provision FIRST; --runInBand):
 *   bash scripts/provision-test-db.sh ci_taskdeleg
 *   eval "$(bash scripts/provision-test-db.sh ci_taskdeleg --print-env)"
 *   npx jest taskDelegationLoggedInUser --runInBand --forceExit
 *   bash scripts/provision-test-db.sh ci_taskdeleg --drop
 */

import http from 'http';
import { AddressInfo } from 'net';
import request from 'supertest';
import express, { Express } from 'express';
import { v4 as uuidv4 } from 'uuid';

import { projectContextMiddleware } from '../middleware/project';
import { db } from '../database/connection';
import { AuthService } from '../services/auth';
import { TaskService } from '../services/task';
import { TaskAttachmentService } from '../services/taskAttachment';
import { DELEGATED_BY_HEADER } from '../services/mcp';
import authRouter from '../routes/auth';
import mcpRouter from '../routes/mcp';
import taskRoutes from '../routes/tasks';
import { taskScopedAttachmentRoutes, attachmentRoutes } from '../routes/taskAttachments';
import { describeDb } from './helpers/dbContractGate';

interface RecordedCall {
  method: string;
  url: string;
  tool: string;
  delegatedBy: string | undefined;
  actor: string | undefined;
}

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108020000009077' +
    '53de0000000c4944415408d763f8ffff3f0005fe02fea739662500000000' +
    '49454e44ae426082',
  'hex',
);

describeDb('Logged-in user is named in the delegation header at every task/attachment/proxy site', () => {
  let app: Express;
  let stub: http.Server;
  let savedMcpUrl: string | undefined;
  const calls: RecordedCall[] = [];

  let p1: string;
  let p2: string;
  let taskId: string;
  let attachmentId: string;
  let userId: string;
  let username: string;
  let token: string;
  const password = 'ProbePassw0rd!taskdeleg';
  const createdProjects: string[] = [];

  /** Run `act`, return exactly the requests it caused. */
  async function capture(act: () => PromiseLike<unknown>): Promise<RecordedCall[]> {
    const mark = calls.length;
    await act();
    return calls.slice(mark);
  }

  function expectDelegated(seen: RecordedCall[], tools: string[]): void {
    expect(seen.map((c) => c.tool)).toEqual(tools);
    for (const c of seen) {
      expect(c.delegatedBy).toBe(userId);
      expect(c.actor).toBe(username);
    }
  }

  const authed = (r: request.Test) => r.set('Authorization', `Bearer ${token}`).set('X-Project-ID', p1);

  async function seedProject(tag: string): Promise<string> {
    const id = uuidv4();
    createdProjects.push(id);
    await db.query(
      `INSERT INTO projects (id, name, description, status, created_at)
       VALUES ($1, $2, 'taskDelegationLoggedInUser fixture', 'active', NOW())`,
      [id, `taskdeleg-${tag}-${id.slice(0, 8)}`],
    );
    return id;
  }

  async function seedTask(): Promise<string> {
    const id = uuidv4();
    await db.query(
      `INSERT INTO tasks (id, project_id, title, description, type, status, priority)
       VALUES ($1, $2, 'delegation probe', 'seeded', 'general', 'todo', 'medium')`,
      [id, p1],
    );
    return id;
  }

  beforeAll(async () => {
    savedMcpUrl = process.env.MANDREL_MCP_URL;
    stub = http.createServer((req, res) => {
      const hdr = (n: string): string | undefined => {
        const v = req.headers[n.toLowerCase()];
        return Array.isArray(v) ? v[0] : v;
      };
      req.resume();
      req.on('end', () => {
        const url = req.url ?? '';
        calls.push({
          method: req.method ?? '',
          url,
          tool: url.replace('/mcp/tools/', '').replace(/^\/mcp\/tools$/, '(list)'),
          delegatedBy: hdr(DELEGATED_BY_HEADER),
          actor: hdr('x-actor-id'),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        // One answer shaped for every tool the routes read back; what a route does with it is
        // not measured here — the request headers are.
        const record = { id: uuidv4() };
        res.end(JSON.stringify({ result: { data: { ok: true, found: true, task: record, updatedTaskIds: [] } } }));
      });
    });
    await new Promise<void>((r) => stub.listen(0, '127.0.0.1', () => r()));
    process.env.MANDREL_MCP_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;

    app = express();
    app.use(express.json());
    app.use('/api', projectContextMiddleware);
    app.use('/api/auth', authRouter);
    app.use('/api/tasks', taskScopedAttachmentRoutes);
    app.use('/api/tasks', taskRoutes);
    app.use('/api/attachments', attachmentRoutes);
    app.use('/api/mcp', mcpRouter);

    p1 = await seedProject('p1');
    p2 = await seedProject('p2');
    taskId = await seedTask();
    const seeded = await db.query(
      `INSERT INTO task_attachments (task_id, project_id, kind, filename, mime, byte_size, data, created_by)
       VALUES ($1, $2, 'before', 'before.png', 'image/png', 4, '\\x89504e47'::bytea, 'seed') RETURNING id`,
      [taskId, p1],
    );
    attachmentId = seeded.rows[0].id;

    userId = uuidv4();
    username = `taskdeleg_${userId.slice(0, 8)}`;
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
    if (savedMcpUrl === undefined) delete process.env.MANDREL_MCP_URL;
    else process.env.MANDREL_MCP_URL = savedMcpUrl;
    await new Promise<void>((r) => stub.close(() => r()));
    await db.query('DELETE FROM task_attachments WHERE project_id = ANY($1::uuid[])', [createdProjects]);
    await db.query('DELETE FROM tasks WHERE project_id = ANY($1::uuid[])', [createdProjects]);
    await db.query('DELETE FROM auth_tokens WHERE user_id = $1', [userId]);
    await db.query('DELETE FROM principals WHERE id = $1', [userId]);
    await db.query('DELETE FROM projects WHERE id = ANY($1::uuid[])', [createdProjects]);
    await db.end();
  });

  describe('task routes', () => {
    it('POST /api/tasks -> task_create', async () => {
      expectDelegated(
        await capture(() => authed(request(app).post('/api/tasks')).send({ title: 'delegation probe', priority: 'medium', project_id: p1 })),
        ['task_create'],
      );
    });

    it('PUT /api/tasks/:id -> task_update', async () => {
      expectDelegated(
        await capture(() => authed(request(app).put(`/api/tasks/${taskId}`)).send({ title: 'renamed' })),
        ['task_update'],
      );
    });

    it('DELETE /api/tasks/:id -> task_delete', async () => {
      expectDelegated(await capture(() => authed(request(app).delete(`/api/tasks/${taskId}`))), ['task_delete']);
    });

    it('POST /api/tasks/:id/restore -> task_restore', async () => {
      expectDelegated(await capture(() => authed(request(app).post(`/api/tasks/${taskId}/restore`))), ['task_restore']);
    });

    it('POST /api/tasks/bulk-update -> task_bulk_update', async () => {
      expectDelegated(
        await capture(() => authed(request(app).post('/api/tasks/bulk-update')).send({ updates: [{ id: taskId, status: 'done' }] })),
        ['task_bulk_update'],
      );
    });

    it('POST /api/tasks/bulk/move -> project_move_record', async () => {
      expectDelegated(
        await capture(() => authed(request(app).post('/api/tasks/bulk/move')).send({ ids: [taskId], project_id: p2 })),
        ['project_move_record'],
      );
    });
  });

  describe('attachment routes', () => {
    it('POST /api/tasks/:id/attachments -> attachment_put', async () => {
      expectDelegated(
        await capture(() =>
          authed(request(app).post(`/api/tasks/${taskId}/attachments`))
            .field('kind', 'before')
            .attach('file', PNG_1X1, { filename: 'before.png', contentType: 'image/png' }),
        ),
        ['attachment_put'],
      );
    });

    it('GET /api/attachments/:id -> attachment_get', async () => {
      expectDelegated(await capture(() => authed(request(app).get(`/api/attachments/${attachmentId}`))), ['attachment_get']);
    });

    it('DELETE /api/attachments/:id -> attachment_delete', async () => {
      expectDelegated(await capture(() => authed(request(app).delete(`/api/attachments/${attachmentId}`))), ['attachment_delete']);
    });
  });

  describe('the generic tool proxy', () => {
    it('POST /api/mcp/tools/:toolName forwards the user id', async () => {
      expectDelegated(
        await capture(() => authed(request(app).post('/api/mcp/tools/mandrel_ping')).send({ arguments: {} })),
        ['mandrel_ping'],
      );
    });

    it('GET /api/mcp/tools forwards the user id', async () => {
      const seen = await capture(() => authed(request(app).get('/api/mcp/tools')));
      expect(seen.map((c) => [c.method, c.url])).toEqual([['GET', '/mcp/tools']]);
      expect(seen[0].delegatedBy).toBe(userId);
      expect(seen[0].actor).toBe(username);
    });
  });

  describe('a call with no logged-in user (the delegated argument is undefined)', () => {
    it('sends no delegation header for the service functions that now take one', async () => {
      const seen = await capture(async () => {
        await TaskService.deleteTask(taskId).catch(() => undefined);
        await TaskService.restoreTask(taskId).catch(() => undefined);
        await TaskAttachmentService.getWithData(attachmentId).catch(() => undefined);
      });
      expect(seen.map((c) => c.tool)).toEqual(['task_delete', 'task_restore', 'attachment_get']);
      for (const c of seen) {
        expect(c.delegatedBy).toBeUndefined();
        expect(c.actor).toBeUndefined();
      }
    });
  });
});
