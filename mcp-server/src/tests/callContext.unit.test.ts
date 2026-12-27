/**
 * CallContext + principal resolver (W3.2 punch 7). The loader is INJECTED: no database, no env.
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { fromTransport, system, type CallContext } from '../identity/callContext.js';
import { createPrincipalResolver, type PrincipalLoader, type Principal } from '../identity/resolvePrincipal.js';
import { CONNECTION_KEY_DELIMITER, PRINCIPAL_CACHE_TTL_MS, CREDENTIAL_KINDS } from '../config/callContextConfig.js';
import type { PrincipalRow } from '../repos/principalsRepo.js';
import { testCallContext } from './helpers/testCallContext.js';

const INSTANCE: PrincipalRow = { id: '11111111-1111-4111-8111-111111111111', kind: 'service', username: 'instance', role: 'service', is_active: true };
const ALICE: PrincipalRow = { id: '22222222-2222-4222-8222-222222222222', kind: 'human', username: 'alice', role: 'admin', is_active: true };
const BOB_ID = '33333333-3333-4333-8333-333333333333';

function fakeLoader(overrides: Partial<PrincipalLoader> = {}): PrincipalLoader & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    instance: overrides.instance ?? (async () => { calls.push('instance'); return INSTANCE; }),
    byId: overrides.byId ?? (async (id) => { calls.push(`byId:${id}`); return id === ALICE.id ? ALICE : null; }),
    byAuthUserId: overrides.byAuthUserId ?? (async (s) => { calls.push(`byAuthUserId:${s}`); return s === 'linked-sub' ? ALICE : null; }),
  };
}
const resolved = (row: PrincipalRow): Principal => ({ status: 'resolved', id: row.id, kind: row.kind as 'human', handle: row.username, role: row.role });
const FACTS = { requestId: 'r1', entry: 'mcp' as const, credential: { kind: 'static' as const }, actor: 'actor-x' };

afterEach(() => { vi.useRealTimers(); });

describe('CallContext', () => {
  it('(a) is frozen at every level: assignment throws TypeError in strict mode', () => {
    'use strict';
    const ctx = fromTransport({ ...FACTS, declared: { handle: 'h', loopId: 'L' } }, resolved(ALICE)) as any;
    expect(() => { ctx.actor = 'x'; }).toThrow(TypeError);
    expect(() => { ctx.principal.id = 'x'; }).toThrow(TypeError);
    expect(() => { ctx.declared.handle = 'x'; }).toThrow(TypeError);
    expect(() => { ctx.credential.kind = 'none'; }).toThrow(TypeError);
  });

  it('(b) same facts + principal -> equal connectionKey; different principal ids differ', () => {
    const f = { ...FACTS, declared: { connectionId: 'conn-1' } };
    const a1 = fromTransport(f, resolved(ALICE));
    const a2 = fromTransport(f, resolved(ALICE));
    const other = fromTransport(f, resolved({ ...ALICE, id: BOB_ID }));
    expect(a1.connectionKey).toBe(`${ALICE.id}${CONNECTION_KEY_DELIMITER}conn-1`);
    expect(a1.connectionKey).toBe(a2.connectionKey);
    expect(other.connectionKey).not.toBe(a1.connectionKey);
  });

  it('(c) connectionKind: declared / transport / none; unresolved principal -> null key', () => {
    const declared = fromTransport({ ...FACTS, declared: { connectionId: 'c' }, transportConnectionId: 't' }, resolved(ALICE));
    expect(declared.connectionKind).toBe('declared');
    expect(declared.connectionKey).toBe(`${ALICE.id}|c`);
    const transport = fromTransport({ ...FACTS, transportConnectionId: 't' }, resolved(ALICE));
    expect(transport.connectionKind).toBe('transport');
    expect(transport.connectionKey).toBe(`${ALICE.id}|t`);
    const neither = fromTransport(FACTS, resolved(ALICE));
    expect(neither.connectionKind).toBeNull();
    expect(neither.connectionKey).toBeNull();
    for (const p of [{ status: 'unknown', reason: 'r' }, { status: 'unchecked', reason: 'r' }] as Principal[]) {
      expect(fromTransport({ ...FACTS, declared: { connectionId: 'c' } }, p).connectionKey).toBeNull();
    }
  });

  it('(d) the loop id is in declared.loopId and not in connectionKey', () => {
    const ctx = fromTransport({ ...FACTS, declared: { connectionId: 'c', loopId: 'LOOP-9' } }, resolved(ALICE));
    expect(ctx.declared.loopId).toBe('LOOP-9');
    expect(ctx.connectionKey).not.toContain('LOOP-9');
  });

  it('(e) system(job): entry system, credential system, the instance principal', async () => {
    const ctx = await system('reembed', createPrincipalResolver(fakeLoader()));
    expect(ctx.entry).toBe('system');
    expect(ctx.credential.kind).toBe('system');
    expect(ctx.principal).toEqual(resolved(INSTANCE));
    expect(ctx.actor).toBe('system:reembed');
    expect(ctx.delegatedBy).toBeUndefined();
    await expect(system('  ', createPrincipalResolver(fakeLoader()))).rejects.toThrow();
  });

  it('(f) a plain object literal is not a CallContext', () => {
    const real = testCallContext();
    const need = (_c: CallContext): void => {};
    need(real);
    // @ts-expect-error a literal with the same fields lacks the brand
    need({ requestId: 'r', entry: 'mcp', principal: real.principal, delegatedBy: undefined, credential: real.credential, actor: 'a', connectionKey: null, connectionKind: null, declared: {} });
  });

  it('does not freeze or alias the caller\'s objects', () => {
    const declared = { handle: 'h' };
    const ctx = fromTransport({ ...FACTS, declared }, resolved(ALICE));
    expect(Object.isFrozen(declared)).toBe(false);
    expect(ctx.declared).not.toBe(declared);
  });
});

describe('principal resolver', () => {
  it('static, stdio, system and none resolve to the instance principal', async () => {
    const r = createPrincipalResolver(fakeLoader());
    for (const kind of ['static', 'stdio', 'system', 'none'] as const) {
      expect(await r.resolve({ kind })).toEqual(resolved(INSTANCE));
    }
  });

  it('instance row missing -> unknown no-instance-principal', async () => {
    const r = createPrincipalResolver(fakeLoader({ instance: async () => null }));
    expect(await r.resolve({ kind: 'static' })).toEqual({ status: 'unknown', reason: 'no-instance-principal' });
  });

  it('api_token resolves by claims.user_id through byId, never by username or sub', async () => {
    const loader = fakeLoader();
    const r = createPrincipalResolver(loader);
    const p = await r.resolve({ kind: 'api_token', sub: 'alice', claims: { user_id: ALICE.id, api_token_id: 't1' } });
    expect(p).toEqual(resolved(ALICE));
    expect(loader.calls).toEqual([`byId:${ALICE.id}`]);
    // no user_id claim: the sub is NOT used
    const noClaim = await createPrincipalResolver(fakeLoader()).resolve({ kind: 'api_token', sub: ALICE.id, claims: {} });
    expect(noClaim.status).toBe('unknown');
  });

  it('oauth: a linked sub resolves; an unlinked sub is unknown, never a default', async () => {
    const r = createPrincipalResolver(fakeLoader());
    expect(await r.resolve({ kind: 'oauth', sub: 'linked-sub' })).toEqual(resolved(ALICE));
    expect(await r.resolve({ kind: 'oauth', sub: 'nobody' })).toEqual({ status: 'unknown', reason: 'oauth-sub-not-linked' });
    expect((await r.resolve({ kind: 'oauth' })).status).toBe('unknown');
  });

  it('browser with no row id resolves to unknown', async () => {
    expect((await createPrincipalResolver(fakeLoader()).resolve({ kind: 'browser' })).status).toBe('unknown');
  });

  it('a rejecting loader yields unchecked, never the instance principal, for every lookup kind', async () => {
    const boom = async () => { throw new Error('db down'); };
    const r = createPrincipalResolver({ instance: boom, byId: boom, byAuthUserId: boom });
    for (const kind of CREDENTIAL_KINDS) {
      const p = await r.resolve({ kind, sub: 's', claims: { user_id: ALICE.id } });
      expect(p.status).toBe('unchecked');
    }
  });

  it('caches inside the TTL and asks the loader again after it', async () => {
    vi.useFakeTimers();
    const loader = fakeLoader();
    const r = createPrincipalResolver(loader);
    await r.resolve({ kind: 'oauth', sub: 'linked-sub' });
    await r.resolve({ kind: 'oauth', sub: 'linked-sub' });
    expect(loader.calls).toEqual(['byAuthUserId:linked-sub']);
    vi.advanceTimersByTime(PRINCIPAL_CACHE_TTL_MS + 1);
    await r.resolve({ kind: 'oauth', sub: 'linked-sub' });
    expect(loader.calls).toHaveLength(2);
  });

  it('does not cache an unchecked answer', async () => {
    let fail = true;
    const loader = fakeLoader({ instance: async () => { if (fail) throw new Error('x'); return INSTANCE; } });
    const r = createPrincipalResolver(loader);
    expect((await r.resolve({ kind: 'static' })).status).toBe('unchecked');
    fail = false;
    expect((await r.resolve({ kind: 'static' })).status).toBe('resolved');
  });
});
