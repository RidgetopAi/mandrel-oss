/**
 * resolveDelegation — the edge's decision on X-Mandrel-Delegated-By: pure, loader injected.
 * And fromTransport carries the outcome: an honoured delegation makes the delegate the call's
 * principal with the instance as delegatedBy; a refusal rides on the context.
 */
import { describe, expect, it, vi } from 'vitest';
import { resolveDelegation } from '../identity/resolveDelegation.js';
import { fromTransport } from '../identity/callContext.js';
import type { Principal } from '../identity/resolvePrincipal.js';
import type { PrincipalRow } from '../repos/principalsRepo.js';

const INSTANCE_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
const USER_ID = 'bbbbbbbb-0000-4000-8000-000000000002';
const instance: Principal = { status: 'resolved', id: INSTANCE_ID, kind: 'service', handle: 'instance', role: 'admin' };
const row = (over: Partial<PrincipalRow> = {}): PrincipalRow => ({ id: USER_ID, kind: 'human', username: 'u', role: 'user', is_active: true, ...over });
const loader = (r: PrincipalRow | null | Error) => ({
  byId: vi.fn(async () => {
    if (r instanceof Error) throw r;
    return r;
  }),
});

describe('resolveDelegation', () => {
  it('no header: nothing to decide, and the loader is never asked', async () => {
    const l = loader(row());
    expect(await resolveDelegation(undefined, 'static', instance, l)).toBeUndefined();
    expect(await resolveDelegation('   ', 'static', instance, l)).toBeUndefined();
    expect(l.byId).not.toHaveBeenCalled();
  });

  it('static + a live user: honoured, by the instance principal', async () => {
    const out = await resolveDelegation(` ${USER_ID} `, 'static', instance, loader(row()));
    expect(out).toMatchObject({ kind: 'honoured', by: { id: INSTANCE_ID }, principal: { status: 'resolved', id: USER_ID } });
  });

  it.each(['api_token', 'browser', 'oauth', 'stdio', 'system', 'none'] as const)('credential kind %s: refused 403 without a lookup', async (kind) => {
    const l = loader(row());
    expect(await resolveDelegation(USER_ID, kind, instance, l)).toMatchObject({ kind: 'refused', refusal: { key: 'credentialKind', status: 403 } });
    expect(l.byId).not.toHaveBeenCalled();
  });

  it('not a uuid: 403 without a lookup', async () => {
    const l = loader(row());
    expect(await resolveDelegation('nope', 'static', instance, l)).toMatchObject({ kind: 'refused', refusal: { key: 'notUuid', status: 403 } });
    expect(l.byId).not.toHaveBeenCalled();
  });

  it('unknown / unrecognised-kind rows: 403', async () => {
    expect(await resolveDelegation(USER_ID, 'static', instance, loader(null))).toMatchObject({ refusal: { key: 'notLive', status: 403 } });
    expect(await resolveDelegation(USER_ID, 'static', instance, loader(row({ kind: 'martian' })))).toMatchObject({ refusal: { key: 'notLive', status: 403 } });
  });

  it('the instance principal named as the delegate: 403', async () => {
    expect(await resolveDelegation(INSTANCE_ID, 'static', instance, loader(row({ id: INSTANCE_ID, kind: 'service' })))).toMatchObject({ refusal: { key: 'isInstance', status: 403 } });
  });

  it('a lookup that throws: 503; an instance principal that did not resolve: 503', async () => {
    expect(await resolveDelegation(USER_ID, 'static', instance, loader(new Error('db down')))).toMatchObject({ refusal: { key: 'lookupFailed', status: 503 } });
    const unchecked: Principal = { status: 'unchecked', reason: 'lookup-failed:Error' };
    expect(await resolveDelegation(USER_ID, 'static', unchecked, loader(row()))).toMatchObject({ refusal: { key: 'noInstance', status: 503 } });
  });
});

describe('fromTransport carries the delegation outcome', () => {
  const facts = { requestId: 'r', entry: 'flat', credential: { kind: 'static' }, actor: 'a', declared: { delegatedBy: USER_ID } } as const;

  it('honoured: the delegate is the principal, delegatedBy is the instance, frozen', async () => {
    const out = await resolveDelegation(USER_ID, 'static', instance, loader(row()));
    const ctx = fromTransport(facts, instance, out);
    expect(ctx.principal).toMatchObject({ id: USER_ID });
    expect(ctx.delegatedBy).toEqual({ id: INSTANCE_ID });
    expect(ctx.delegationRefusal).toBeNull();
    expect(Object.isFrozen(ctx.delegatedBy)).toBe(true);
  });

  it('refused: the credential\'s principal stays, the refusal is carried', async () => {
    const out = await resolveDelegation('nope', 'static', instance, loader(row()));
    const ctx = fromTransport(facts, instance, out);
    expect(ctx.principal).toMatchObject({ id: INSTANCE_ID });
    expect(ctx.delegatedBy).toBeUndefined();
    expect(ctx.delegationRefusal).toMatchObject({ key: 'notUuid', status: 403 });
  });

  it('no outcome: no delegation, no refusal', () => {
    const ctx = fromTransport(facts, instance);
    expect(ctx.delegatedBy).toBeUndefined();
    expect(ctx.delegationRefusal).toBeNull();
  });
});
