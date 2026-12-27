/**
 * W3.8a: the worker-database resolver. Pure over its env argument —
 * no process.env is touched.
 *
 * Run alone:  npx vitest run src/tests/testWorkerDb.unit.test.ts
 */
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const requireCjs = createRequire(import.meta.url);
const { resolveWorkerDatabases, WORKER_SLOT_COUNT } = requireCjs(
  path.resolve(__dirname, '../../../mandrel-command/shared/testWorkerDb.cjs'),
) as {
  resolveWorkerDatabases: (env?: Record<string, string | undefined>) => { mode: 'serial' } | { mode: 'parallel'; databases: string[] };
  WORKER_SLOT_COUNT: number;
};

const W = (n: number): string => `DATABASE_NAME_SCRATCH_W${n}`;

describe('resolveWorkerDatabases', () => {
  it('declares four slots', () => {
    expect(WORKER_SLOT_COUNT).toBe(4);
  });

  it('none set -> serial', () => {
    expect(resolveWorkerDatabases({})).toEqual({ mode: 'serial' });
  });

  it('only W1 -> serial', () => {
    expect(resolveWorkerDatabases({ [W(1)]: 'db1' })).toEqual({ mode: 'serial' });
  });

  it('W1 + W2 -> parallel with both names in order', () => {
    expect(resolveWorkerDatabases({ [W(2)]: 'db2', [W(1)]: 'db1' })).toEqual({ mode: 'parallel', databases: ['db1', 'db2'] });
  });

  it('W1..W4 -> parallel with four names in order', () => {
    const env = { [W(1)]: 'a', [W(2)]: 'b', [W(3)]: 'c', [W(4)]: 'd' };
    expect(resolveWorkerDatabases(env)).toEqual({ mode: 'parallel', databases: ['a', 'b', 'c', 'd'] });
  });

  it('W1..W4 with MANDREL_TEST_MAX_WORKERS=2 -> 2 databases', () => {
    const env = { [W(1)]: 'a', [W(2)]: 'b', [W(3)]: 'c', [W(4)]: 'd', MANDREL_TEST_MAX_WORKERS: '2' };
    expect(resolveWorkerDatabases(env)).toEqual({ mode: 'parallel', databases: ['a', 'b'] });
  });

  it('a cap of 1 -> serial', () => {
    expect(resolveWorkerDatabases({ [W(1)]: 'a', [W(2)]: 'b', MANDREL_TEST_MAX_WORKERS: '1' })).toEqual({ mode: 'serial' });
  });

  it('a cap above the set count does not add databases', () => {
    expect(resolveWorkerDatabases({ [W(1)]: 'a', [W(2)]: 'b', MANDREL_TEST_MAX_WORKERS: '8' })).toEqual({ mode: 'parallel', databases: ['a', 'b'] });
  });

  it('W1 + W3 (W2 unset) -> throws naming W2', () => {
    expect(() => resolveWorkerDatabases({ [W(1)]: 'a', [W(3)]: 'c' })).toThrow(/DATABASE_NAME_SCRATCH_W2/);
  });

  it('W2 alone -> throws naming W1', () => {
    expect(() => resolveWorkerDatabases({ [W(2)]: 'b' })).toThrow(/DATABASE_NAME_SCRATCH_W1/);
  });

  it('an empty-string value counts as unset (gap and count)', () => {
    expect(resolveWorkerDatabases({ [W(1)]: 'a', [W(2)]: '' })).toEqual({ mode: 'serial' });
    expect(() => resolveWorkerDatabases({ [W(1)]: 'a', [W(2)]: '', [W(3)]: 'c' })).toThrow(/DATABASE_NAME_SCRATCH_W2/);
    expect(resolveWorkerDatabases({ [W(1)]: '', [W(2)]: '' })).toEqual({ mode: 'serial' });
  });

  it('an invalid MANDREL_TEST_MAX_WORKERS still throws', () => {
    expect(() => resolveWorkerDatabases({ [W(1)]: 'a', [W(2)]: 'b', MANDREL_TEST_MAX_WORKERS: 'x' })).toThrow(/MANDREL_TEST_MAX_WORKERS/);
  });
});
