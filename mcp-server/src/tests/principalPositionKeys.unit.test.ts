/**
 * W3.2 punch 16: composePositionKey's literal output with no principal id (the switched-off keys),
 * the principal-keyed shape, and positionKeysFor. No database.
 */
import { describe, expect, it } from 'vitest';
import {
  composePositionKey,
  POSITION_KEY_PRINCIPAL_PREFIX,
  POSITION_KEY_PRINCIPAL_SEPARATOR,
} from '../config/positionKeyConfig.js';
import { positionKeysFor } from '../services/principalPositionKeys.js';
import { testCallContext } from './helpers/testCallContext.js';
import type { Principal } from '../identity/resolvePrincipal.js';

const service: Principal = { status: 'resolved', id: 'p-service', kind: 'service', handle: 'svc', role: 'admin' };

describe('composePositionKey without a principal id is byte-identical to today', () => {
  it('pins the literal strings', () => {
    expect(composePositionKey({ connectionId: 'c1', loopId: 'L1' })).toBe('loop:L1');
    expect(composePositionKey({ connectionId: 'c1', actor: 'a1' })).toBe('c1#actor:a1');
    expect(composePositionKey({ connectionId: 'c1' })).toBe('c1');
  });
  it('principal id: prefix, id, separator, then today\'s composition', () => {
    const p = POSITION_KEY_PRINCIPAL_PREFIX;
    const s = POSITION_KEY_PRINCIPAL_SEPARATOR;
    expect(composePositionKey({ connectionId: 'c1', actor: 'a1', principalId: 'P' })).toBe(`${p}P${s}c1#actor:a1`);
    expect(composePositionKey({ connectionId: 'c1', loopId: 'L1', principalId: 'P' })).toBe(`${p}P${s}loop:L1`);
    expect(composePositionKey({ connectionId: 'c1', principalId: 'P' })).toBe(`${p}P${s}c1`);
  });
});

describe('positionKeysFor', () => {
  it('a resolved service principal: its own key first, today\'s key second', () => {
    const call = testCallContext({ actor: 'a1' }, service);
    expect(positionKeysFor('c1', { actor: 'a1', loopId: 'L1', call })).toEqual([
      composePositionKey({ connectionId: 'c1', actor: 'a1', loopId: 'L1', principalId: 'p-service' }),
      composePositionKey({ connectionId: 'c1', actor: 'a1', loopId: 'L1' }),
    ]);
  });
  it('a resolved human principal: only its own key', () => {
    const human: Principal = { status: 'resolved', id: 'p-human', kind: 'human', handle: 'hum', role: 'user' };
    const call = testCallContext({ actor: 'a1' }, human);
    expect(positionKeysFor('c1', { actor: 'a1', call })).toEqual([
      composePositionKey({ connectionId: 'c1', actor: 'a1', principalId: 'p-human' }),
    ]);
  });
  it('no CallContext, or an unresolved principal: exactly today\'s single key', () => {
    expect(positionKeysFor('c1', { actor: 'a1' })).toEqual(['c1#actor:a1']);
    const unknown: Principal = { status: 'unknown', reason: 'test' };
    const call = testCallContext({ actor: 'a1' }, unknown);
    expect(positionKeysFor('c1', { actor: 'a1', call })).toEqual(['c1#actor:a1']);
  });
});
