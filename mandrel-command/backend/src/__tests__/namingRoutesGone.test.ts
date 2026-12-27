/**
 * namingRoutesGone.test.ts — the /api/naming family is DELETED, not merely unused.
 *
 * mcp-server declares no naming_* op, so every route in that family either forwarded to a
 * tool that fails validation or wrote raw SQL behind the pipeline. This mounts the REAL
 * routes/index.ts router and asserts both a read and a destructive request answer 404, so a
 * resurrected mount is RED. DB-free: a 404 never reaches a handler or the database.
 */
import express from 'express';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import routes from '../routes';

describe('/api/naming is gone', () => {
  const app = express();
  app.use(express.json());
  app.use('/api', routes);

  it('control: the real router is mounted (a live route does not 404)', async () => {
    const res = await request(app).get('/api/livez');
    expect(res.status).not.toBe(404);
  });

  it('GET /api/naming/stats answers 404', async () => {
    const res = await request(app).get('/api/naming/stats');
    expect(res.status).toBe(404);
  });

  it('DELETE /api/naming/<uuid> answers 404', async () => {
    const res = await request(app).delete(`/api/naming/${randomUUID()}`);
    expect(res.status).toBe(404);
  });
});
