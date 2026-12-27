/**
 * monitoringControlRoutesGone.test.ts — six /api/monitoring routes are DELETED, not merely unused.
 *
 * GET /alert-rules, PUT /alert-rules/:ruleId, POST /start, POST /stop, GET /status and
 * GET /dashboard had no caller (not the Command UI, not mcp-server, not any in-repo script), and
 * the three writes let any logged-in user stop the monitor or rewrite alert rules. This
 * mounts the REAL routes/index.ts router, authenticates as an ADMIN (so a 401/403 can never
 * be mistaken for "gone"), and asserts each answers 404. GET /stats — a route the UI uses —
 * is the control that proves the monitoring router is still mounted and reachable.
 */
import express from 'express';
import request from 'supertest';

jest.mock('../services/auth', () => ({
  AuthService: {
    verifyJWT: jest.fn(() => ({ userId: 'admin-1', tokenId: 'tok-1' })),
    validateSession: jest.fn(async () => true),
    findUserById: jest.fn(async () => ({ id: 'admin-1', username: 'admin', role: 'admin', is_active: true })),
  },
}));

import routes from '../routes';

const ADMIN_AUTH = 'Bearer aaa.bbb.ccc';

describe('six /api/monitoring control and read routes are gone', () => {
  const app = express();
  app.use(express.json());
  app.use('/api', routes);

  it('control: GET /api/monitoring/stats (a live route) does not 404 for the same admin', async () => {
    const res = await request(app).get('/api/monitoring/stats').set('Authorization', ADMIN_AUTH);
    expect(res.status).not.toBe(404);
    expect(res.status).toBe(200);
  });

  it('GET /api/monitoring/alert-rules answers 404', async () => {
    const res = await request(app).get('/api/monitoring/alert-rules').set('Authorization', ADMIN_AUTH);
    expect(res.status).toBe(404);
  });

  it('PUT /api/monitoring/alert-rules/x answers 404', async () => {
    const res = await request(app)
      .put('/api/monitoring/alert-rules/x')
      .set('Authorization', ADMIN_AUTH)
      .send({ enabled: false });
    expect(res.status).toBe(404);
  });

  it('POST /api/monitoring/start answers 404', async () => {
    const res = await request(app).post('/api/monitoring/start').set('Authorization', ADMIN_AUTH).send({});
    expect(res.status).toBe(404);
  });

  it('POST /api/monitoring/stop answers 404', async () => {
    const res = await request(app).post('/api/monitoring/stop').set('Authorization', ADMIN_AUTH).send({});
    expect(res.status).toBe(404);
  });

  it('GET /api/monitoring/status answers 404', async () => {
    const res = await request(app).get('/api/monitoring/status').set('Authorization', ADMIN_AUTH);
    expect(res.status).toBe(404);
  });

  it('GET /api/monitoring/dashboard answers 404', async () => {
    const res = await request(app).get('/api/monitoring/dashboard').set('Authorization', ADMIN_AUTH);
    expect(res.status).toBe(404);
  });
});
