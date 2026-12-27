/**
 * contextBulkDeleteDelegation.db.test.ts — `DELETE /api/contexts/bulk/delete` and the proof that it
 * delegates to mcp-server's `context_bulk_delete`.
 *
 * WHAT THIS PINS: a caller granted ONE project (P1) sends four ids — a live context of P1, a live
 * context of P2, an already-archived context of P1 and a random uuid. The answer is 200 with
 * `data.deleted` 1 and the message '1 contexts deleted successfully'; only the first context is
 * archived; exactly one `context_bulk_delete` op_events row exists for P1 (none for P2). With
 * MANDREL_MCP_URL pointing where nothing listens, the same request answers 500 and archives nothing,
 * which a raw UPDATE could not do. An empty ids array still answers 400.
 *
 * THE OBSERVABLE: every `archived_at` and every op_events row is read back by raw SQL the product
 * does not share, so a body that merely agrees with itself cannot pass.
 *
 * RUN (throwaway DB — provision FIRST; --runInBand):
 *   bash scripts/provision-test-db.sh ci_ctxbulk
 *   eval "$(bash scripts/provision-test-db.sh ci_ctxbulk --print-env)"
 *   npx jest contextBulkDeleteDelegation --runInBand --forceExit
 *   bash scripts/provision-test-db.sh ci_ctxbulk --drop
 */

import { createServer, AddressInfo } from 'net';
import request from 'supertest';
import express, { Express } from 'express';
import { v4 as uuidv4 } from 'uuid';

import { projectContextMiddleware } from '../middleware/project';
import { db } from '../database/connection';
import { AuthService } from '../services/auth';
import { McpService } from '../services/mcp';
import { CONTEXT_BULK_DELETE_MAX_IDS } from '@mandrel/contracts';
import authRouter from '../routes/auth';
import contextsRouter from '../routes/contexts';
import { describeDb } from './helpers/dbContractGate';

describeDb('Context bulk delete route — status + body, and real delegation', () => {
  let app: Express;
  let p1: string;
  let p2: string;
  let userId: string;
  let username: string;
  let token: string;
  const password = 'ProbePassw0rd!ctxbulk';
  const createdContextIds: string[] = [];

  async function seedContext(projectId: string, archived: boolean): Promise<string> {
    const id = uuidv4();
    createdContextIds.push(id);
    await db.query(
      `INSERT INTO contexts (id, project_id, context_type, content, archived_at)
       VALUES ($1, $2, 'completion', $3, CASE WHEN $4::boolean THEN now() ELSE NULL END)`,
      [id, projectId, `bulk delete route probe ${id.slice(0, 8)}`, archived],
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

  const bulkEvents = async (projectId: string): Promise<number> =>
    (await db.query(
      `SELECT count(*)::int AS n FROM op_events WHERE op_id = 'context_bulk_delete' AND project_id = $1`,
      [projectId],
    )).rows[0].n;

  const bulk = (ids: string[]) =>
    request(app)
      .delete('/api/contexts/bulk/delete')
      .set('Authorization', `Bearer ${token}`)
      .send({ ids });

  beforeAll(async () => {
    app = express();
    app.use(express.json());
    app.use('/api', projectContextMiddleware);
    app.use('/api/auth', authRouter);
    app.use('/api/contexts', contextsRouter);

    p1 = uuidv4();
    p2 = uuidv4();
    for (const [id, tag] of [[p1, 'p1'], [p2, 'p2']] as const) {
      await db.query(
        `INSERT INTO projects (id, name, description, status, created_at)
         VALUES ($1, $2, 'contextBulkDeleteDelegation fixture', 'active', NOW())`,
        [id, `ctxbulk-${tag}-${id.slice(0, 8)}`],
      );
    }
    // A NON-ADMIN granted P1 only. The role is the point: 'admin' resolves to ALL_PROJECTS.
    userId = uuidv4();
    username = `ctxbulk_${userId.slice(0, 8)}`;
    await db.query(
      `INSERT INTO principals (id, username, email, password_hash, role, is_active, must_change_password)
       VALUES ($1, $2, $3, $4, 'user', true, false)`,
      [userId, username, `${username}@example.com`, await AuthService.hashPassword(password)],
    );
    await db.query('INSERT INTO project_members (user_id, project_id) VALUES ($1, $2)', [userId, p1]);
    const login = await request(app).post('/api/auth/login').send({ username, password });
    expect(login.status).toBe(200);
    token = login.body.token as string;
  });

  afterAll(async () => {
    await db.query('DELETE FROM op_events WHERE project_id = ANY($1::uuid[])', [[p1, p2]]);
    if (createdContextIds.length) {
      await db.query('DELETE FROM contexts WHERE id = ANY($1::uuid[])', [createdContextIds]);
    }
    await db.query('DELETE FROM sessions WHERE project_id = ANY($1::uuid[])', [[p1, p2]]);
    await db.query('DELETE FROM project_members WHERE user_id = $1', [userId]);
    await db.query('DELETE FROM auth_tokens WHERE user_id = $1', [userId]);
    await db.query('DELETE FROM principals WHERE id = $1', [userId]);
    await db.query('DELETE FROM projects WHERE id = ANY($1::uuid[])', [[p1, p2]]);
    await db.end();
  });

  it('a P1-only caller: [live P1, live P2, archived P1, random uuid] -> 200, deleted 1, only the live P1 row archived, one op_events row for P1', async () => {
    const liveP1 = await seedContext(p1, false);
    const liveP2 = await seedContext(p2, false);
    const archivedP1 = await seedContext(p1, true);
    const archivedBefore = await rowArchivedAt(archivedP1);
    const eventsP1 = await bulkEvents(p1);

    const res = await bulk([liveP1, liveP2, archivedP1, uuidv4()]);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual({ deleted: 1 });
    expect(res.body.message).toBe('1 contexts deleted successfully');
    expect(await rowArchivedAt(liveP1)).not.toBeNull();
    expect(await rowArchivedAt(liveP2)).toBeNull();
    expect(await rowArchivedAt(archivedP1)).toBe(archivedBefore);
    expect(await bulkEvents(p1)).toBe(eventsP1 + 1);
    expect(await bulkEvents(p2)).toBe(0);
  });

  it('the op is called ONCE per project with ONLY the live ids resolved inside the caller scope, as the logged-in user', async () => {
    const liveP1 = await seedContext(p1, false);
    const liveP2 = await seedContext(p2, false);
    const archivedP1 = await seedContext(p1, true);
    const spy = jest.spyOn(McpService, 'callTool');
    try {
      const res = await bulk([liveP1, liveP2, archivedP1, uuidv4()]);
      expect(res.status).toBe(200);
      const calls = spy.mock.calls.filter((c) => c[0] === 'context_bulk_delete');
      expect(calls).toHaveLength(1);
      expect(calls[0][1]).toEqual({ contextIds: [liveP1], projectId: p1 });
      expect(calls[0][2]).toBe(username);
      expect(calls[0][3]).toBe(userId);
    } finally {
      spy.mockRestore();
    }
  });

  it('a request larger than the op id cap is split into calls of at most the cap, and every row is archived', async () => {
    const total = CONTEXT_BULK_DELETE_MAX_IDS * 2 + 1;
    const ids = (await db.query(
      `INSERT INTO contexts (project_id, context_type, content)
       SELECT $1, 'completion', 'bulk delete chunk probe ' || g FROM generate_series(1, $2) g RETURNING id`,
      [p1, total],
    )).rows.map((r) => r.id as string);
    createdContextIds.push(...ids);
    const spy = jest.spyOn(McpService, 'callTool');
    try {
      const res = await bulk(ids);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ deleted: total });
      expect(res.body.message).toBe(`${total} contexts deleted successfully`);
      const sizes = spy.mock.calls.filter((c) => c[0] === 'context_bulk_delete').map((c) => c[1].contextIds.length);
      expect(sizes.sort((a, b) => b - a)).toEqual([CONTEXT_BULK_DELETE_MAX_IDS, CONTEXT_BULK_DELETE_MAX_IDS, 1]);
    } finally {
      spy.mockRestore();
    }
    const still = await db.query('SELECT count(*)::int AS n FROM contexts WHERE id = ANY($1::uuid[]) AND archived_at IS NULL', [ids]);
    expect(still.rows[0].n).toBe(0);
  });

  it('DELEGATION IS REAL: with no mcp-server reachable, the same request answers 500 and archives nothing', async () => {
    const liveP1 = await seedContext(p1, false);
    const saved = process.env.MANDREL_MCP_URL;
    // A port just freed by a listener that was closed: nothing answers there.
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', () => r()));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));
    process.env.MANDREL_MCP_URL = `http://127.0.0.1:${port}`;
    try {
      const res = await bulk([liveP1]);
      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
      expect(res.body.message).toBe('Failed to bulk delete contexts');
    } finally {
      if (saved === undefined) delete process.env.MANDREL_MCP_URL;
      else process.env.MANDREL_MCP_URL = saved;
    }
    expect(await rowArchivedAt(liveP1)).toBeNull();
  });

  it('an empty ids array still answers 400', async () => {
    const res = await bulk([]);
    expect(res.status).toBe(400);
    // The body is the route validator's, unchanged from before the delegation.
    expect(res.body).toEqual({
      success: false,
      error: {
        type: 'validation',
        message: 'Validation failed',
        details: [{ field: 'ids', message: 'At least one context ID is required', code: 'too_small' }],
      },
    });
  });
});
