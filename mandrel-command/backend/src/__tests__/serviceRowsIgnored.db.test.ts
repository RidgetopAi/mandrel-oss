/**
 * W3.2-3: a role 'service' principals row is the instance
 * principal, not a person. The real app on the real migrated schema (better-auth seam mocked,
 * as in dashboardSingleLogin.db.test.ts) must never let it sign in, resolve for a session, or
 * be read as a user — even with its CORRECT password (the credential CHECK forces a hash on
 * the fixture until the principal row is seeded without one) — while a role NULL row and a
 * role 'admin' row are unaffected (the filter is IS DISTINCT FROM, never <>).
 */

import { describeDb, assertDbReachable } from './helpers/dbContractGate';

jest.mock('../utils/featureFlags', () => ({
  ensureFeatureFlags: jest.fn(async () => ({
    getMetadata: () => ({ version: 'test', updatedAt: new Date().toISOString() }),
    getAllFlags: () => ({}),
  })),
}));

jest.mock('../services/mcp', () => ({
  McpService: {
    callTool: jest.fn(async () => ({ success: true, data: { id: 'stubbed' } })),
    authHeader: () => ({}),
    resolveMcpTarget: () => ({ hostname: '127.0.0.1', port: 1 }),
  },
}));

jest.mock('../services/betterAuthSignIn', () => ({
  signInThroughBetterAuth: jest.fn(),
}));

import request from 'supertest';
import { randomBytes } from 'crypto';
import app from '../server';
import { AuthService } from '../services/auth';
import { UserService } from '../services/user';
import { db } from '../database/connection';
import { signInThroughBetterAuth } from '../services/betterAuthSignIn';

const signIn = signInThroughBetterAuth as jest.MockedFunction<typeof signInThroughBetterAuth>;

// Dedicated `a120` prefix: this suite shares ONE database with the others.
const U_SERVICE = 'a1200000-0000-4000-8000-a12000000001';
const U_NULL = 'a1200000-0000-4000-8000-a12000000002';
const U_ADMIN = 'a1200000-0000-4000-8000-a12000000003';
const USERS = [U_SERVICE, U_NULL, U_ADMIN];
const BA_SERVICE = `a120-ba-service-${randomBytes(4).toString('hex')}`;
const BA_NONE = `a120-ba-none-${randomBytes(4).toString('hex')}`;
const BA_USERS = [BA_SERVICE, BA_NONE];
const PW = 'Service-Row-Passw0rd!';

describeDb('W3.2-3: role service rows are ignored by login, session and user lookups', () => {
  const pool = db;

  const cleanup = async () => {
    await pool.query('DELETE FROM auth_tokens WHERE user_id = ANY($1::uuid[])', [USERS]);
    await pool.query('DELETE FROM principals WHERE id = ANY($1::uuid[])', [USERS]);
    await pool.query('DELETE FROM "user" WHERE id = ANY($1::text[])', [BA_USERS]);
  };

  const login = (username: string, password: string) =>
    request(app).post('/api/auth/login').send({ username, password });

  beforeAll(async () => {
    await assertDbReachable(pool);
    await cleanup();
    for (const id of BA_USERS) {
      await pool.query(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, $1, $2, true)`, [id, `${id}@customer.test`]);
    }
    const hash = await AuthService.hashPassword(PW);
    await pool.query(
      `INSERT INTO principals (id, username, email, password_hash, role, is_active, auth_user_id) VALUES
         ($1, 'a120-service', 'a120-service@x.test', $4, 'service', true, $5),
         ($2, 'a120-null',    'a120-null@x.test',    $4, NULL,      true, NULL),
         ($3, 'a120-admin',   'a120-admin@x.test',   $4, 'admin',   true, NULL)`,
      [U_SERVICE, U_NULL, U_ADMIN, hash, BA_SERVICE]
    );
  }, 120000);

  afterAll(async () => {
    await cleanup();
    await pool.end();
  });

  beforeEach(() => signIn.mockReset());

  it("login with the service row's CORRECT password is 401, identical to an unknown username", async () => {
    const svc = await login('a120-service', PW);
    const unknown = await login('a120-no-such-user', PW);
    expect(svc.status).toBe(401);
    expect(svc.body).toEqual(unknown.body);
    expect(svc.body.token).toBeUndefined();
  });

  it('a role NULL row and a role admin row both sign in', async () => {
    expect((await login('a120-null', PW)).status).toBe(200);
    expect((await login('a120-admin', PW)).status).toBe(200);
  });

  it('a session minted directly for the service row is 401 on GET /api/auth/profile', async () => {
    const { tokenId } = await AuthService.createSession(U_SERVICE);
    const jwt = AuthService.generateJWT(
      { id: U_SERVICE, username: 'a120-service', email: 'a120-service@x.test', role: 'service' } as never,
      tokenId
    );
    const r = await request(app).get('/api/auth/profile').set('Authorization', `Bearer ${jwt}`);
    expect(r.status).toBe(401);
  });

  it('better-auth ok for the user linked to the service row is 403, same as an unlinked user', async () => {
    signIn.mockResolvedValueOnce({ kind: 'ok', authUserId: BA_SERVICE, email: `${BA_SERVICE}@customer.test`, authSessionId: 'x' });
    const svc = await login(`${BA_SERVICE}@customer.test`, 'right');
    signIn.mockResolvedValueOnce({ kind: 'ok', authUserId: BA_NONE, email: `${BA_NONE}@customer.test`, authSessionId: 'x' });
    const none = await login(`${BA_NONE}@customer.test`, 'right');
    expect(svc.status).toBe(403);
    expect(none.status).toBe(403);
    expect(svc.body).toEqual(none.body);
    expect(svc.body.token).toBeUndefined();
  });

  it('UserService.getUserById is null for the service row and returns the NULL-role row', async () => {
    expect(await UserService.getUserById(U_SERVICE)).toBeNull();
    expect(await UserService.getUserById(U_NULL)).toMatchObject({ id: U_NULL });
  });
});
