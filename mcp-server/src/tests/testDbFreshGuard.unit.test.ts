/**
 * The used-database guard (mandrel-command/shared/testDbFreshGuard.cjs) — pure decision + the enforcing
 * glue, both driven with an INJECTED query function / Client (no database).
 *
 * Run alone:  npx vitest run src/tests/testDbFreshGuard.unit.test.ts
 */
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';

type Verdict =
  | { outcome: 'skip' }
  | { outcome: 'proceed'; db: string; firstRun: string }
  | { outcome: 'refuse'; db: string; firstRun: string }
  | { outcome: 'could-not-measure'; reason: string };

const requireCjs = createRequire(import.meta.url);
const guard = requireCjs(path.resolve(__dirname, '../../../mandrel-command/shared/testDbFreshGuard.cjs')) as {
  ENV_FLAG: string;
  EXIT_REFUSED: number;
  decide: (a: { env: Record<string, string | undefined>; query: (sql: string) => Promise<unknown[]>; now?: () => Date }) => Promise<Verdict>;
  enforce: (a: {
    Client: new (cfg: object) => { connect(): Promise<void>; query(sql: string): Promise<{ rows: unknown[] }>; end(): Promise<void> };
    env: Record<string, string | undefined>;
    exit: (code: number) => void;
    write: (line: string) => void;
    now?: () => Date;
  }) => Promise<Verdict>;
};

const NOW = new Date('2026-12-21T10:00:00.000Z');
const ON = { MANDREL_TEST_REQUIRE_FRESH_DB: '1', DATABASE_NAME: 'unit_guard_db' };
const pgError = (code: string): Error => Object.assign(new Error(`pg ${code}`), { code });

describe('decide', () => {
  it('requirement off (unset, 0, true, empty): no query is made', async () => {
    for (const v of [undefined, '0', 'true', '', 'yes']) {
      const query = vi.fn(async () => []);
      const r = await guard.decide({ env: { MANDREL_TEST_REQUIRE_FRESH_DB: v, DATABASE_NAME: 'unit_guard_db' }, query });
      expect(r).toEqual({ outcome: 'skip' });
      expect(query).not.toHaveBeenCalled();
    }
  });

  it('requirement on, no marker: the marker is created with the time and the result is proceed', async () => {
    const sqls: string[] = [];
    const query = async (sql: string): Promise<unknown[]> => {
      sqls.push(sql);
      if (sql.startsWith('SELECT')) throw pgError('42P01');
      return [];
    };
    const r = await guard.decide({ env: { ...ON }, query, now: () => NOW });
    expect(r).toEqual({ outcome: 'proceed', db: 'unit_guard_db', firstRun: '2026-12-21T10:00:00.000Z' });
    const create = sqls.find((s) => s.startsWith('CREATE TABLE'));
    expect(create).toContain('2026-12-21T10:00:00.000Z');
  });

  it('after proceed, the same environment object (as a child process inherits it) makes no query and skips', async () => {
    const env: Record<string, string | undefined> = { ...ON };
    const first = await guard.decide({
      env,
      query: async (sql) => { if (sql.startsWith('SELECT')) throw pgError('42P01'); return []; },
      now: () => NOW,
    });
    expect(first.outcome).toBe('proceed');
    expect(env.MANDREL_TEST_REQUIRE_FRESH_DB).toBeUndefined();

    const childEnv = { ...env }; // what a spawned child copies from the run's own environment
    const query = vi.fn(async () => [{ first_run: NOW }]); // a marker now exists: a re-check would refuse
    expect(await guard.decide({ env: childEnv, query })).toEqual({ outcome: 'skip' });
    expect(query).not.toHaveBeenCalled();
  });

  it('refuse and could-not-measure never reach the proceed state: the flag stays set', async () => {
    const used: Record<string, string | undefined> = { ...ON };
    expect((await guard.decide({ env: used, query: async () => [{ first_run: NOW }] })).outcome).toBe('refuse');
    expect(used.MANDREL_TEST_REQUIRE_FRESH_DB).toBe('1');
    const broken: Record<string, string | undefined> = { ...ON };
    expect((await guard.decide({ env: broken, query: async () => { throw pgError('08006'); } })).outcome).toBe('could-not-measure');
    expect(broken.MANDREL_TEST_REQUIRE_FRESH_DB).toBe('1');
  });

  it('requirement on, marker present: the result is refuse with the marker time, and nothing is written', async () => {
    const sqls: string[] = [];
    const query = async (sql: string): Promise<unknown[]> => {
      sqls.push(sql);
      return [{ first_run: new Date('2026-12-20T08:30:00.000Z') }];
    };
    const r = await guard.decide({ env: ON, query, now: () => NOW });
    expect(r).toEqual({ outcome: 'refuse', db: 'unit_guard_db', firstRun: '2026-12-20T08:30:00.000Z' });
    expect(sqls.some((s) => /CREATE|INSERT|DROP|DELETE/i.test(s))).toBe(false);
  });

  it('a query error is could-not-measure, never proceed (read error, and create error)', async () => {
    const readFails = await guard.decide({ env: ON, query: async () => { throw pgError('08006'); } });
    expect(readFails.outcome).toBe('could-not-measure');
    const createFails = await guard.decide({
      env: ON,
      query: async (sql) => { if (sql.startsWith('SELECT')) throw pgError('42P01'); throw pgError('42501'); },
    });
    expect(createFails.outcome).toBe('could-not-measure');
  });

  it('losing the create race to a concurrent run reads as used', async () => {
    let reads = 0;
    const query = async (sql: string): Promise<unknown[]> => {
      if (sql.startsWith('SELECT')) { reads += 1; if (reads === 1) throw pgError('42P01'); return [{ first_run: '2026-12-21T09:59:59.000Z' }]; }
      throw pgError('42P07');
    };
    const r = await guard.decide({ env: ON, query, now: () => NOW });
    expect(r).toEqual({ outcome: 'refuse', db: 'unit_guard_db', firstRun: '2026-12-21T09:59:59.000Z' });
  });

  it('requirement on but DATABASE_NAME unset is could-not-measure', async () => {
    const r = await guard.decide({ env: { MANDREL_TEST_REQUIRE_FRESH_DB: '1' }, query: async () => [] });
    expect(r.outcome).toBe('could-not-measure');
  });
});

describe('enforce (exit code and lines)', () => {
  const built = { n: 0 };
  const fakeClient = (rows: () => unknown[] | Error) =>
    class {
      constructor() { built.n += 1; }
      async connect(): Promise<void> { /* ok */ }
      async query(): Promise<{ rows: unknown[] }> { const r = rows(); if (r instanceof Error) throw r; return { rows: r }; }
      async end(): Promise<void> { /* ok */ }
    };

  it('refuse prints TEST-DB-USED db=<name> first-run=<time> and exits 2', async () => {
    const exit = vi.fn(); const lines: string[] = [];
    await guard.enforce({ Client: fakeClient(() => [{ first_run: '2026-12-20T08:30:00.000Z' }]), env: ON, exit, write: (l) => lines.push(l) });
    expect(lines[0]).toBe('TEST-DB-USED db=unit_guard_db first-run=2026-12-20T08:30:00.000Z');
    expect(exit).toHaveBeenCalledWith(2);
  });

  it('could-not-measure (connect/query failure) exits 2 and never proceeds', async () => {
    const exit = vi.fn(); const lines: string[] = [];
    await guard.enforce({ Client: fakeClient(() => new Error('connection refused')), env: ON, exit, write: (l) => lines.push(l) });
    expect(lines[0]).toMatch(/^COULD NOT MEASURE:/);
    expect(exit).toHaveBeenCalledWith(2);
  });

  it('refuse exits 2 and leaves the flag set (it never reaches the proceed state)', async () => {
    const exit = vi.fn(); const env: Record<string, string | undefined> = { ...ON };
    await guard.enforce({ Client: fakeClient(() => [{ first_run: '2026-12-20T08:30:00.000Z' }]), env, exit, write: () => undefined });
    expect(exit).toHaveBeenCalledWith(2);
    expect(env.MANDREL_TEST_REQUIRE_FRESH_DB).toBe('1');
  });

  it('requirement off: no Client is built and the process is not exited', async () => {
    built.n = 0;
    const exit = vi.fn(); const C = fakeClient(() => []);
    const r = await guard.enforce({ Client: C, env: { DATABASE_NAME: 'unit_guard_db' }, exit, write: () => undefined });
    expect(r).toEqual({ outcome: 'skip' });
    expect(built.n).toBe(0);
    expect(exit).not.toHaveBeenCalled();
  });
});
