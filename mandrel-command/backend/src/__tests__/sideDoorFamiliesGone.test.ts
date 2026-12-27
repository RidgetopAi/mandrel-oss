/**
 * sideDoorFamiliesGone.test.ts — the /api/session-code and /api/validation families are
 * DELETED, not merely unused.
 *
 * Neither family had a caller: not the Command frontend, not mcp-server, not scripts. This
 * mounts the REAL routes/index.ts router and asserts a read and a write of each family
 * answer 404, so a resurrected mount is RED. DB-free: a 404 never reaches a handler or the
 * database.
 */
import express from 'express';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import routes from '../routes';

describe('/api/session-code and /api/validation are gone', () => {
  const app = express();
  app.use(express.json());
  app.use('/api', routes);

  it('control: the real router is mounted (a live route does not 404)', async () => {
    const res = await request(app).get('/api/livez');
    expect(res.status).not.toBe(404);
  });

  it('GET /api/session-code/current answers 404', async () => {
    expect((await request(app).get('/api/session-code/current')).status).toBe(404);
  });

  it('GET /api/session-code/session/<uuid> answers 404', async () => {
    expect((await request(app).get(`/api/session-code/session/${randomUUID()}`)).status).toBe(404);
  });

  it('POST /api/session-code/correlate answers 404', async () => {
    expect((await request(app).post('/api/session-code/correlate').send({})).status).toBe(404);
  });

  it('GET /api/validation/health answers 404', async () => {
    expect((await request(app).get('/api/validation/health')).status).toBe(404);
  });

  it('POST /api/validation/stats/reset answers 404', async () => {
    expect((await request(app).post('/api/validation/stats/reset').send({})).status).toBe(404);
  });
});
