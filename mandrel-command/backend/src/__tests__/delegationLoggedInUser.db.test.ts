/**
 * delegationLoggedInUser.db.test.ts — every context, decision and project tool call the
 * Command backend makes on behalf of a logged-in user names that user in the delegation
 * header, so core can attribute the op to the human and not to the instance credential.
 *
 * WHAT THIS PINS: a user (an principals row) logs in, then drives each call site through its
 * route. A RECORDING STAND-IN for the mcp-server, reached through MANDREL_MCP_URL, captures
 * every tool request. For each site the request carries
 *   X-Mandrel-Delegated-By == the user's principals id   and   X-Actor-ID == the username.
 *
 * THE SITES (19): context search/create; decision record/search/stats/get/update/answer/
 * discuss/delete/restore; context update (field edit + move), delete, restore, bulk update
 * (field edit + move); project update/delete.
 *
 * NEGATIVE CONTROL: the same service functions, called with no delegated user (the shape a
 * caller without a logged-in user has), send NO delegation header — the request bytes are
 * unchanged for them.
 *
 * RUN (throwaway DB — provision FIRST; --runInBand):
 *   bash scripts/provision-test-db.sh ci_deleg
 *   eval "$(bash scripts/provision-test-db.sh ci_deleg --print-env)"
 *   npx jest delegationLoggedInUser --runInBand --forceExit
 *   bash scripts/provision-test-db.sh ci_deleg --drop
 */

import http from 'http';
import { AddressInfo } from 'net';
import request from 'supertest';
import express, { Express } from 'express';
import { v4 as uuidv4 } from 'uuid';

import { projectContextMiddleware } from '../middleware/project';
import { db } from '../database/connection';
import { AuthService } from '../services/auth';
import { ContextService } from '../services/context';
import { ProjectService } from '../services/project';
import { DELEGATED_BY_HEADER } from '../services/mcp';
import authRouter from '../routes/auth';
import contextsRouter from '../routes/contexts';
import decisionsRouter from '../routes/decisions';
import projectsRouter from '../routes/projects';
import { describeDb } from './helpers/dbContractGate';

interface RecordedCall {
  tool: string;
  delegatedBy: string | undefined;
  actor: string | undefined;
}

describeDb('Logged-in user is named in the delegation header at every context/decision/project site', () => {
  let app: Express;
  let stub: http.Server;
  let savedMcpUrl: string | undefined;
  const calls: RecordedCall[] = [];

  let p1: string;
  let p2: string;
  let contextId: string;
  let decisionId: string;
  let userId: string;
  let username: string;
  let token: string;
  const password = 'ProbePassw0rd!delegation';
  const createdProjects: string[] = [];

  /** Run `act`, return exactly the tool calls it caused. */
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
       VALUES ($1, $2, 'delegationLoggedInUser fixture', 'active', NOW())`,
      [id, `deleg-${tag}-${id.slice(0, 8)}`],
    );
    return id;
  }

  beforeAll(async () => {
    savedMcpUrl = process.env.MANDREL_MCP_URL;
    stub = http.createServer((req, res) => {
      const tool = (req.url ?? '').replace('/mcp/tools/', '');
      const hdr = (n: string): string | undefined => {
        const v = req.headers[n.toLowerCase()];
        return Array.isArray(v) ? v[0] : v;
      };
      req.resume();
      req.on('end', () => {
        calls.push({ tool, delegatedBy: hdr(DELEGATED_BY_HEADER), actor: hdr('x-actor-id') });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        // One answer shaped for every tool the routes read back: applied, found, and the
        // record the archive/restore services insist on.
        const record = { id: uuidv4() };
        res.end(JSON.stringify({ result: { data: { ok: true, found: true, context: record, decision: record } } }));
      });
    });
    await new Promise<void>((r) => stub.listen(0, '127.0.0.1', () => r()));
    process.env.MANDREL_MCP_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;

    app = express();
    app.use(express.json());
    app.use('/api', projectContextMiddleware);
    app.use('/api/auth', authRouter);
    app.use('/api/contexts', contextsRouter);
    app.use('/api/decisions', decisionsRouter);
    app.use('/api/projects', projectsRouter);

    p1 = await seedProject('p1');
    p2 = await seedProject('p2');
    contextId = uuidv4();
    await db.query(
      `INSERT INTO contexts (id, project_id, context_type, content) VALUES ($1, $2, 'completion', 'delegation probe')`,
      [contextId, p1],
    );
    decisionId = uuidv4();
    await db.query(
      `INSERT INTO technical_decisions (id, project_id, decision_type, title, description, rationale, impact_level)
       VALUES ($1, $2, 'architecture', 'delegation probe', 'seeded', 'seeded', 'medium')`,
      [decisionId, p1],
    );

    userId = uuidv4();
    username = `deleg_${userId.slice(0, 8)}`;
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
    await db.query('DELETE FROM contexts WHERE id = $1', [contextId]);
    await db.query('DELETE FROM technical_decisions WHERE id = $1', [decisionId]);
    await db.query('DELETE FROM auth_tokens WHERE user_id = $1', [userId]);
    await db.query('DELETE FROM principals WHERE id = $1', [userId]);
    await db.query('DELETE FROM projects WHERE id = ANY($1::uuid[])', [createdProjects]);
    await db.end();
  });

  describe('context routes', () => {
    it('GET /api/contexts (search) -> context_search', async () => {
      expectDelegated(await capture(() => authed(request(app).get('/api/contexts?query=probe'))), ['context_search']);
    });

    it('POST /api/contexts (create) -> context_store', async () => {
      expectDelegated(
        await capture(() => authed(request(app).post('/api/contexts')).send({ content: 'hello', type: 'note' })),
        ['context_store'],
      );
    });

    it('PUT /api/contexts/:id with a field edit and a move -> context_update, project_move_record', async () => {
      expectDelegated(
        await capture(() => authed(request(app).put(`/api/contexts/${contextId}`)).send({ content: 'edited content probe', project_id: p2 })),
        ['context_update', 'project_move_record'],
      );
    });

    it('DELETE /api/contexts/:id -> context_delete', async () => {
      expectDelegated(await capture(() => authed(request(app).delete(`/api/contexts/${contextId}`))), ['context_delete']);
    });

    it('POST /api/contexts/:id/restore -> context_restore', async () => {
      expectDelegated(await capture(() => authed(request(app).post(`/api/contexts/${contextId}/restore`))), ['context_restore']);
    });

    it('POST /api/contexts/bulk/update with a field edit and a move -> context_update, project_move_record', async () => {
      expectDelegated(
        await capture(() =>
          authed(request(app).post('/api/contexts/bulk/update')).send({ ids: [contextId], updates: { tags: ['a'], project_id: p2 } }),
        ),
        ['context_update', 'project_move_record'],
      );
    });
  });

  describe('decision routes', () => {
    it('POST /api/decisions -> decision_record', async () => {
      expectDelegated(
        await capture(() => authed(request(app).post('/api/decisions')).send({ title: 't', problem: 'p', decision: 'd' })),
        ['decision_record'],
      );
    });

    it('GET /api/decisions -> decision_search', async () => {
      expectDelegated(await capture(() => authed(request(app).get('/api/decisions'))), ['decision_search']);
    });

    it('GET /api/decisions/stats -> decision_stats', async () => {
      expectDelegated(await capture(() => authed(request(app).get('/api/decisions/stats'))), ['decision_stats']);
    });

    it('GET /api/decisions/:id -> decision_get', async () => {
      expectDelegated(await capture(() => authed(request(app).get(`/api/decisions/${decisionId}`))), ['decision_get']);
    });

    it('PUT /api/decisions/:id -> decision_update', async () => {
      expectDelegated(
        await capture(() => authed(request(app).put(`/api/decisions/${decisionId}`)).send({ status: 'implemented' })),
        ['decision_update'],
      );
    });

    it('POST /api/decisions/:id/answer -> decision_answer', async () => {
      expectDelegated(
        await capture(() => authed(request(app).post(`/api/decisions/${decisionId}/answer`)).send({ option: 'a' })),
        ['decision_answer'],
      );
    });

    it('POST /api/decisions/:id/discuss -> decision_discuss', async () => {
      expectDelegated(
        await capture(() => authed(request(app).post(`/api/decisions/${decisionId}/discuss`)).send({})),
        ['decision_discuss'],
      );
    });

    it('DELETE /api/decisions/:id -> decision_delete', async () => {
      expectDelegated(await capture(() => authed(request(app).delete(`/api/decisions/${decisionId}`))), ['decision_delete']);
    });

    it('POST /api/decisions/:id/restore -> decision_restore', async () => {
      expectDelegated(await capture(() => authed(request(app).post(`/api/decisions/${decisionId}/restore`))), ['decision_restore']);
    });
  });

  describe('project routes', () => {
    it('PUT /api/projects/:id -> project_update', async () => {
      expectDelegated(
        await capture(() => authed(request(app).put(`/api/projects/${p2}`)).send({ description: 'renamed' })),
        ['project_update'],
      );
    });

    it('DELETE /api/projects/:id?confirm=true -> project_delete', async () => {
      // The stand-in deletes nothing, so a throwaway empty project keeps p1/p2 for the other cases.
      const doomed = await seedProject('doomed');
      expectDelegated(
        await capture(() => authed(request(app).delete(`/api/projects/${doomed}?confirm=true`))),
        ['project_delete'],
      );
    });
  });

  describe('a call with no logged-in user (the delegated argument is undefined)', () => {
    it('sends no delegation header for the service functions that now take one', async () => {
      const seen = await capture(async () => {
        await ContextService.updateContext(contextId, { content: 'edited content probe', project_id: p2 });
        await ContextService.deleteContext(contextId);
        await ContextService.restoreContext(contextId);
        // The stand-in answers no project record, so these two throw after the request is
        // sent; the request bytes are what this case measures.
        await ProjectService.updateProject(p2, { description: 'no user' }).catch(() => undefined);
        await ProjectService.deleteProject(p2, false).catch(() => undefined);
      });
      expect(seen.map((c) => c.tool)).toEqual([
        'context_update', 'project_move_record', 'context_delete', 'context_restore', 'project_update', 'project_delete',
      ]);
      for (const c of seen) {
        expect(c.delegatedBy).toBeUndefined();
        expect(c.actor).toBeUndefined();
      }
    });
  });
});
