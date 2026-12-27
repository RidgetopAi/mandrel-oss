/**
 * reportBrowseFilters.db.test.ts — the Reports list, unread count and mark-read, all on
 * the EXISTING contexts routes (`GET /api/contexts`, `PUT /api/contexts/:id`).
 *
 * WHAT THIS PINS, through supertest + routes/contexts + a real migrated DB:
 *   - `?type=report&source=digest` returns only the LIVE digest report (the validator
 *     must declare `source`, or it is stripped and scout rows leak in).
 *   - `?type=report&unread=true&limit=1` reports total 2 (the unread live rows), while
 *     returning one row — the windowed total, not the page size.
 *   - `PUT /:id {metadata:{readAt}}` on an unread row keeps its metadata.source and
 *     metadata.title (shallow merge, not replace), after which the unread total is 1.
 *
 * RUN (throwaway DB — provision FIRST; --runInBand):
 *   bash scripts/provision-test-db.sh ci_rptfilter
 *   eval "$(bash scripts/provision-test-db.sh ci_rptfilter --print-env)"
 *   npx jest reportBrowseFilters --runInBand --forceExit
 *   bash scripts/provision-test-db.sh ci_rptfilter --drop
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

describeDb('Reports browse filters — source, unread, mark-read', () => {
  let app: Express;
  let projectId: string;
  let userId: string;
  let token: string;
  const password = 'ProbePassw0rd!rptfilter';
  let scoutUnread: string;
  let scoutRead: string;
  let digestUnread: string;
  let digestArchived: string;

  async function seedReport(
    source: string,
    title: string,
    opts: { read?: boolean; archived?: boolean } = {},
  ): Promise<string> {
    const id = uuidv4();
    const metadata: Record<string, unknown> = { source, title };
    if (opts.read) metadata.readAt = '2026-01-01T00:00:00.000Z';
    await db.query(
      `INSERT INTO contexts (id, project_id, context_type, content, metadata, archived_at)
       VALUES ($1, $2, 'report', $3, $4::jsonb, CASE WHEN $5::boolean THEN now() ELSE NULL END)`,
      [id, projectId, `report fixture ${title}`, JSON.stringify(metadata), !!opts.archived],
    );
    return id;
  }

  const list = (qs: string) =>
    request(app).get(`/api/contexts?${qs}`).set('Authorization', `Bearer ${token}`);

  beforeAll(async () => {
    app = express();
    app.use(express.json());
    app.use('/api', projectContextMiddleware);
    app.use('/api/auth', authRouter);
    app.use('/api/contexts', contextsRouter);

    projectId = uuidv4();
    await db.query(
      `INSERT INTO projects (id, name, description, status, created_at)
       VALUES ($1, $2, 'reportBrowseFilters fixture', 'active', NOW())`,
      [projectId, `rptfilter-${projectId.slice(0, 8)}`],
    );
    userId = uuidv4();
    const username = `rptfilter_${userId.slice(0, 8)}`;
    await db.query(
      `INSERT INTO principals (id, username, email, password_hash, role, is_active, must_change_password)
       VALUES ($1, $2, $3, $4, 'admin', true, false)`,
      [userId, username, `${username}@example.com`, await AuthService.hashPassword(password)],
    );
    const login = await request(app).post('/api/auth/login').send({ username, password });
    expect(login.status).toBe(200);
    token = login.body.token as string;

    scoutUnread = await seedReport('scout', 'scout unread');
    scoutRead = await seedReport('scout', 'scout read', { read: true });
    digestUnread = await seedReport('digest', 'digest unread');
    digestArchived = await seedReport('digest', 'digest archived', { archived: true });
  });

  afterAll(async () => {
    await db.query('DELETE FROM contexts WHERE project_id = $1', [projectId]);
    await db.query('DELETE FROM auth_tokens WHERE user_id = $1', [userId]);
    await db.query('DELETE FROM principals WHERE id = $1', [userId]);
    await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
    await db.end();
  });

  const scoped = (qs: string) => `project_id=${projectId}&${qs}`;

  it('?type=report&source=digest returns only the live digest row', async () => {
    const res = await list(scoped('type=report&source=digest'));
    expect(res.status).toBe(200);
    const ids = res.body.data.contexts.map((c: { id: string }) => c.id);
    expect(ids).toEqual([digestUnread]);
    expect(res.body.data.total).toBe(1);
  });

  it('?type=report without filters lists every live report (control)', async () => {
    const res = await list(scoped('type=report'));
    const ids = res.body.data.contexts.map((c: { id: string }) => c.id).sort();
    expect(ids).toEqual([scoutUnread, scoutRead, digestUnread].sort());
    expect(ids).not.toContain(digestArchived);
  });

  it('?type=report&unread=true&limit=1 returns one row and total 2', async () => {
    const res = await list(scoped('type=report&unread=true&limit=1'));
    expect(res.status).toBe(200);
    expect(res.body.data.contexts).toHaveLength(1);
    expect(res.body.data.total).toBe(2);
  });

  it('PUT metadata.readAt keeps source and title, and the unread total drops to 1', async () => {
    const readAt = new Date().toISOString();
    const put = await request(app)
      .put(`/api/contexts/${scoutUnread}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ metadata: { readAt } });
    expect(put.status).toBe(200);

    const row = await db.query('SELECT metadata FROM contexts WHERE id = $1', [scoutUnread]);
    expect(row.rows[0].metadata).toMatchObject({ source: 'scout', title: 'scout unread', readAt });

    const res = await list(scoped('type=report&unread=true&limit=1'));
    expect(res.body.data.total).toBe(1);
    expect(res.body.data.contexts[0].id).toBe(digestUnread);
  });
});
