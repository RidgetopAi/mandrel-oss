/**
 * unitOfWork.run against an injected RECORDING pool (no database): what the op_events policy registry
 * makes run() send, and not send.
 */
import { describe, test, expect, vi } from 'vitest';
vi.mock('../config/database.js', () => ({ db: { connect: vi.fn(), query: vi.fn() } }));

import { run, type UnitOfWorkMode } from '../infra/db/unitOfWork.js';

const WHO = {
  principalId: null, delegatedBy: null, credentialKind: null, credentialId: null,
  actor: null, connectionKey: null, sessionId: null, requestId: null, entry: null,
};
const EVENT = { targetType: 'context' as const, targetId: null, projectId: null, data: {} };

function recordingPool() {
  const sent: string[] = [];
  let connects = 0;
  let releasedWith: unknown = 'unset';
  const client = {
    query: async (q: unknown) => { sent.push(typeof q === 'string' ? q : (q as { text: string }).text); return { rows: [], rowCount: 0 }; },
    release: (e?: unknown) => { releasedWith = e; },
  };
  const pool = { connect: async () => { connects += 1; return client as never; } };
  return { pool, sent, connects: () => connects, releasedWith: () => releasedWith };
}
const spec = (opId: string, mode: UnitOfWorkMode = 'strict') => ({ opId, effect: 'write' as const, mode, who: WHO });
const hasInsert = (sent: string[]) => sent.some((s) => /INSERT INTO op_events/i.test(s));
const hasLock = (sent: string[]) => sent.some((s) => /advisory/i.test(s));

describe('unitOfWork.run and the op_events policy registry', () => {
  test('an undeclared op id rejects, takes no connection and sends no BEGIN', async () => {
    const r = recordingPool();
    await expect(run(spec('not_an_op'), async () => ({ result: 1, event: EVENT }), { pool: r.pool })).rejects.toThrow(/no entry in the op_events policy registry/);
    expect(r.sent).toEqual([]);
    expect(r.connects()).toBe(0);
  });

  test.each(['strict', 'shadow'] as const)('a meaningful-change op returning event null COMMITs with no op_events INSERT and no advisory lock (%s)', async (mode) => {
    const r = recordingPool();
    const out = await run(spec('task_renew', mode), async () => ({ result: 'renewed', event: null }), { pool: r.pool });
    expect(out).toBe('renewed');
    expect(r.sent).toEqual(['BEGIN', 'COMMIT']);
    expect(hasInsert(r.sent)).toBe(false);
    expect(hasLock(r.sent)).toBe(false);
  });

  test('options.isolation changes only the BEGIN; absent, BEGIN stays plain', async () => {
    const withLevel = recordingPool();
    await run(spec('task_renew'), async () => ({ result: 1, event: null }), { pool: withLevel.pool, isolation: 'READ COMMITTED' });
    expect(withLevel.sent).toEqual(['BEGIN ISOLATION LEVEL READ COMMITTED', 'COMMIT']);
    const plain = recordingPool();
    await run(spec('task_renew'), async () => ({ result: 1, event: null }), { pool: plain.pool });
    expect(plain.sent).toEqual(['BEGIN', 'COMMIT']);
  });

  test('an unknown isolation level rejects before a connection is taken', async () => {
    const r = recordingPool();
    await expect(
      run(spec('task_renew'), async () => ({ result: 1, event: null }), { pool: r.pool, isolation: 'READ UNCOMMITTED; DROP TABLE x' as never })
    ).rejects.toThrow(/unknown isolation level/);
    expect(r.connects()).toBe(0);
  });

  test('an always op returning event null rolls back in strict mode', async () => {
    const r = recordingPool();
    await expect(run(spec('context_store', 'strict'), async () => ({ result: 1, event: null }), { pool: r.pool })).rejects.toThrow(/declared 'always'/);
    expect(r.sent).toEqual(['BEGIN', 'ROLLBACK']);
    expect(hasInsert(r.sent)).toBe(false);
  });
});
