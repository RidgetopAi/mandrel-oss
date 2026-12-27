/**
 * A Command browser login resolves to its principals principal (W3.2 G2).
 * No database: the loader is injected, the guard is driven with fake req/res objects.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// vitest.setup mocks crypto with ONLY randomUUID; the guard and the signer need real createHmac.
vi.unmock('crypto');
vi.unmock('node:crypto');

import { createHmac } from 'node:crypto';
import { bridgeAuth, verifyCommandJwt } from '../middleware/bearerAuth.js';
import { createPrincipalResolver, type PrincipalLoader } from '../identity/resolvePrincipal.js';
import { PRINCIPAL_REASONS } from '../config/callContextConfig.js';
import type { PrincipalRow } from '../repos/principalsRepo.js';

const SECRET = 'command-jwt-test-secret';
const USER_ID = '44444444-4444-4444-8444-444444444444';
const ROW: PrincipalRow = { id: USER_ID, kind: 'human', username: 'alice', role: 'admin', is_active: true };
const nowSec = () => Math.floor(Date.now() / 1000);

const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
function sign(payload: Record<string, unknown>, secret = SECRET, alg = 'HS256'): string {
  const input = `${enc({ alg, typ: 'JWT' })}.${enc(payload)}`;
  return `${input}.${createHmac('sha256', secret).update(input).digest('base64url')}`;
}
/** The shape mandrel-command AuthService.generateJWT signs. */
const commandToken = (extra: Record<string, unknown> = {}) =>
  sign({ userId: USER_ID, username: 'alice', email: 'alice@example.test', role: 'admin', tokenId: 'tok', exp: nowSec() + 3600, ...extra });

function loader(byId: PrincipalLoader['byId']): PrincipalLoader & { ids: string[] } {
  const ids: string[] = [];
  return {
    ids,
    instance: async () => null,
    byAuthUserId: async () => null,
    byId: async (id) => { ids.push(id); return byId(id); },
  };
}
const holdsRow = () => loader(async (id) => (id === USER_ID ? ROW : null));

describe('resolvePrincipal — browser', () => {
  it('resolves a Command-shaped JWT userId to the loader row', async () => {
    const claims = verifyCommandJwt(commandToken(), SECRET);
    expect(claims).not.toBeNull();
    const r = createPrincipalResolver(holdsRow());
    expect(await r.resolve({ kind: 'browser', claims: { user_id: claims!.userId } })).toEqual({
      status: 'resolved', id: USER_ID, kind: 'human', handle: 'alice', role: 'admin',
    });
  });

  it('userId absent / not a UUID / UUID the loader lacks -> unknown with three distinct reasons', async () => {
    const r = createPrincipalResolver(holdsRow());
    const absent = await r.resolve({ kind: 'browser', claims: {} });
    const notUuid = await r.resolve({ kind: 'browser', claims: { user_id: 'u1' } });
    const missing = await r.resolve({ kind: 'browser', claims: { user_id: '55555555-5555-4555-8555-555555555555' } });
    for (const p of [absent, notUuid, missing]) expect(p.status).toBe('unknown');
    const reasons = [absent, notUuid, missing].map((p) => (p as { reason: string }).reason);
    expect(reasons).toEqual([
      PRINCIPAL_REASONS.browserNoRowId, PRINCIPAL_REASONS.browserRowIdNotUuid, PRINCIPAL_REASONS.browserRowNotFound,
    ]);
    expect(new Set(reasons).size).toBe(3);
  });

  it('a loader that throws -> unchecked (never unknown, never the instance principal)', async () => {
    const r = createPrincipalResolver(loader(async () => { throw new Error('db down'); }));
    const p = await r.resolve({ kind: 'browser', claims: { user_id: USER_ID } });
    expect(p.status).toBe('unchecked');
  });

  it('caches under `browser:<id>`, a key namespace distinct from api_token', async () => {
    const l = holdsRow();
    const r = createPrincipalResolver(l);
    await r.resolve({ kind: 'browser', claims: { user_id: USER_ID } });
    await r.resolve({ kind: 'browser', claims: { user_id: USER_ID } });
    expect(l.ids).toEqual([USER_ID]); // second call served from cache
    // Same id presented as an api_token must NOT hit the browser entry.
    await r.resolve({ kind: 'api_token', claims: { user_id: USER_ID } });
    expect(l.ids).toEqual([USER_ID, USER_ID]);
  });
});

describe('verifyCommandJwt', () => {
  it('returns the verified payload for a valid token and null for each rejection', () => {
    expect(verifyCommandJwt(commandToken(), SECRET)?.userId).toBe(USER_ID);
    expect(verifyCommandJwt(sign({ userId: USER_ID, exp: nowSec() + 60 }, 'wrong'), SECRET)).toBeNull();
    expect(verifyCommandJwt(sign({ userId: USER_ID, exp: nowSec() - 5 }), SECRET)).toBeNull();
    expect(verifyCommandJwt(sign({ userId: USER_ID, nbf: nowSec() + 500 }), SECRET)).toBeNull();
    expect(verifyCommandJwt(sign({ userId: USER_ID }, SECRET, 'RS256'), SECRET)).toBeNull();
    expect(verifyCommandJwt(`${enc({ alg: 'none' })}.${enc({ userId: USER_ID })}.`, SECRET)).toBeNull();
  });
});

describe('bridgeAuth — Command JWT', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.MCP_BRIDGE_AUTH_ENABLED = 'true';
    process.env.MANDREL_JWT_SECRET = SECRET;
    delete process.env.MCP_AUTH_TOKEN;
  });
  afterEach(() => { process.env = { ...saved }; });

  async function run(token: string) {
    const req: any = { header: (n: string) => (n.toLowerCase() === 'authorization' ? `Bearer ${token}` : undefined) };
    let status: number | undefined;
    let body: unknown;
    const res: any = {
      status(c: number) { status = c; return res; },
      json(b: unknown) { body = b; return res; },
    };
    let nexted = false;
    await bridgeAuth()(req, res, () => { nexted = true; });
    return { req, status, body, nexted };
  }

  it('accepts a valid token as kind browser carrying claims.user_id, and adds no sub/via/tokenRole', async () => {
    const { req, nexted, status } = await run(commandToken());
    expect(nexted).toBe(true);
    expect(status).toBeUndefined();
    expect(req.mandrelCredential).toEqual({ kind: 'browser' });
    expect(req.oauthSubject.claims.user_id).toBe(USER_ID);
    // Authorization/attribution consumers read these; they must stay unset.
    expect(req.oauthSubject.sub).toBeUndefined();
    expect(req.oauthSubject.via).toBeUndefined();
    expect(req.oauthSubject.tokenRole).toBeUndefined();
  });

  const rejections: Array<[string, () => string]> = [
    ['bad signature', () => sign({ userId: USER_ID, exp: nowSec() + 60 }, 'other-secret')],
    ['alg none', () => `${enc({ alg: 'none', typ: 'JWT' })}.${enc({ userId: USER_ID })}.`],
    ['alg RS256', () => sign({ userId: USER_ID, exp: nowSec() + 60 }, SECRET, 'RS256')],
    ['expired', () => sign({ userId: USER_ID, exp: nowSec() - 10 })],
  ];
  it.each(rejections)('still rejects %s with 401 and the unchanged body', async (_n, make) => {
    const { status, body, nexted, req } = await run(make());
    expect(nexted).toBe(false);
    expect(status).toBe(401);
    expect(body).toEqual({
      jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized: invalid Bearer token.' },
    });
    expect(req.oauthSubject).toBeUndefined();
  });
});
