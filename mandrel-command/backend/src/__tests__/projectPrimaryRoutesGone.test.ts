/**
 * projectPrimaryRoutesGone.test.ts — POST /api/projects/:id/set-primary and
 * POST /api/projects/clear-primary are DELETED, not merely unused.
 *
 * Neither had a caller (the Settings UI persists the default project through
 * PATCH /api/users/preferences), and both flipped an instance-wide flag on the shared projects
 * table outside the op pipeline. This mounts the REAL routes/index.ts router, authenticates as
 * an ADMIN (so a 401/403 can never be mistaken for "gone"), and asserts each answers 404. A
 * projects route that stays mounted is the control that proves the projects router is still
 * reachable for that same admin.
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
const A_UUID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('the project set-primary and clear-primary routes are gone', () => {
  const app = express();
  app.use(express.json());
  app.use('/api', routes);

  it('control: a projects route that stays mounted does not answer 404 for the same admin', async () => {
    // :id with a non-uuid is refused by validateUUIDParam on the still-mounted /:id route.
    const res = await request(app).get('/api/projects/not-a-uuid').set('Authorization', ADMIN_AUTH);
    expect(res.status).not.toBe(404);
    expect(res.status).toBe(400);
  });

  it('POST /api/projects/<uuid>/set-primary answers 404', async () => {
    const res = await request(app).post(`/api/projects/${A_UUID}/set-primary`).set('Authorization', ADMIN_AUTH).send({});
    expect(res.status).toBe(404);
  });

  it('POST /api/projects/clear-primary answers 404', async () => {
    const res = await request(app).post('/api/projects/clear-primary').set('Authorization', ADMIN_AUTH).send({});
    expect(res.status).toBe(404);
  });
});
