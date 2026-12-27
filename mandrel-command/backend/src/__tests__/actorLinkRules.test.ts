/**
 * actorLinkRules.test.ts — runtime actor link rules.
 * The fleet ships ONE frontend build; two backend instances with different ACTOR_LINK_RULES
 * must serve different rules from the same code. DB-free: real authenticateToken over a mocked
 * AuthService, real uiConfig router.
 */
import request from 'supertest';
import express from 'express';

const VALID_TOKEN = 'aaa.bbb.ccc';
jest.mock('../services/auth', () => ({
  AuthService: {
    verifyJWT: (t: string) => (t === VALID_TOKEN ? { userId: 'user-1', tokenId: 'token-1' } : null),
    validateSession: async () => true,
    findUserById: async () => ({
      id: 'user-1', username: 'coordinator', email: 'r@example.com', role: 'admin', theme: 'dark',
      is_active: true, created_at: new Date(), updated_at: new Date(),
    }),
  },
}));
const warn = jest.fn();
jest.mock('../config/logger', () => ({ logger: { warn: (...a: unknown[]) => warn(...a), info: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import uiConfigRoutes from '../routes/uiConfig';
import {
  ACTOR_LINK_RULES_ENV,
  getActorLinkRules,
  parseActorLinkRulesEnv,
  resetActorLinkRulesCache,
} from '../config/actorLinkRules';

const RULE = { match: '^T-[0-9a-f-]+$', url: 'https://threads.example.test/t/{actor}' };
const app = express().use('/api/ui-config', uiConfigRoutes);
const auth = { Authorization: `Bearer ${VALID_TOKEN}` };

/** One "instance": the same app code, a different env. */
async function serve(env: string | undefined) {
  if (env === undefined) delete process.env[ACTOR_LINK_RULES_ENV];
  else process.env[ACTOR_LINK_RULES_ENV] = env;
  const res = await request(app).get('/api/ui-config').set(auth);
  return res;
}

const saved = process.env[ACTOR_LINK_RULES_ENV];
beforeEach(() => { warn.mockClear(); resetActorLinkRulesCache(); });
afterAll(() => { if (saved === undefined) delete process.env[ACTOR_LINK_RULES_ENV]; else process.env[ACTOR_LINK_RULES_ENV] = saved; });

describe('GET /ui-config actorLinkRules', () => {
  it('requires authentication', async () => {
    expect((await request(app).get('/api/ui-config')).status).toBe(401);
  });

  it('empty / unset env → no rules, nothing logged', async () => {
    expect((await serve(undefined)).body.data.actorLinkRules).toEqual([]);
    resetActorLinkRulesCache();
    expect((await serve('')).body.data.actorLinkRules).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('two instances with different env serve different rules from the SAME code', async () => {
    const operator = await serve(JSON.stringify([RULE]));
    const other = await serve(undefined);
    expect(operator.body.data.actorLinkRules).toEqual([RULE]);
    expect(other.body.data.actorLinkRules).toEqual([]);
    expect(operator.body.data.actorLinkRules).not.toEqual(other.body.data.actorLinkRules);
  });

  it('invalid JSON → 200 with no rules, reported ONCE naming the env var and not echoing the value', async () => {
    const bad = '{not json SECRETVALUE';
    for (let i = 0; i < 3; i++) {
      const res = await serve(bad);
      expect(res.status).toBe(200);
      expect(res.body.data.actorLinkRules).toEqual([]);
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain(ACTOR_LINK_RULES_ENV);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('SECRETVALUE');
  });

  it('invalid regex → entry dropped (page still gets the good rule), never throws', async () => {
    const res = await serve(JSON.stringify([{ match: '(', url: 'https://x.example.test/{actor}' }, RULE]));
    expect(res.status).toBe(200);
    expect(res.body.data.actorLinkRules).toEqual([RULE]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain(ACTOR_LINK_RULES_ENV);
    expect(warn.mock.calls[0][0]).not.toContain('x.example.test'); // url never echoed
  });
});

describe('parseActorLinkRulesEnv', () => {
  it('drops non-array, bad shape, non-http scheme, missing placeholder', () => {
    const r = jest.fn();
    expect(parseActorLinkRulesEnv('{"a":1}', r)).toEqual([]);
    expect(parseActorLinkRulesEnv(JSON.stringify([
      null, { match: 'a' }, { match: 'a', url: 'javascript:{actor}' }, { match: 'a', url: 'https://x.test/' }, RULE,
    ]), r)).toEqual([RULE]);
    expect(r).toHaveBeenCalledTimes(5);
  });
  it('getActorLinkRules reads the env at call time', () => {
    process.env[ACTOR_LINK_RULES_ENV] = JSON.stringify([RULE]);
    expect(getActorLinkRules()).toEqual([RULE]);
  });
});
