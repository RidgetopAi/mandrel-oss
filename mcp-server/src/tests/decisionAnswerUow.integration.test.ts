/**
 * decision_answer and decision_discuss run on the unit of work, strict, against the RUN database (op_events exists).
 * Each call goes through the real route handler with a CallContext.
 *
 * The database is real. To force an op_events append failure, and to record the statements of the unit, the test
 * wraps the clients the process pool hands out (a spy on `db.connect`); no production test seam exists. Every row
 * assertion filters by this test's own project or target ids; whole tables are never counted.
 *
 * Needs DATABASE_NAME/USER/PASSWORD (+HOST/PORT) or DAUOW_DB_*; no default (helpers/scratchTestDb.ts).
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { testCallContext, TEST_PRINCIPAL_ID } from './helpers/testCallContext.js';

const DB = requireScratchDb('DAUOW');
const FAILING_INSERT = 'INSERT INTO op_events (op_id) VALUES (NULL)';

let appDb: typeof import('../config/database.js');
let decisionsMod: typeof import('../routes/decisions.routes.js');
let uowMod: typeof import('../services/decisionAnswerUow.js');
let guard: typeof import('../infra/db/poolScopeGuard.js');
let projectId: string;

const marker = `dauow-${randomUUID()}`;
const LABEL_A = `${marker}-label-alpha`;
const LABEL_B = `${marker}-label-beta`;
const NOTE = `${marker}-note-text`;
let timeline: string[] = [];
let failOpEventInsert = false;
const restores: Array<() => void> = [];
const textOf = (a: unknown): string => String(typeof a === 'string' ? a : (a as { text: string }).text);

function installRecorder(): void {
  const origConnect = appDb.db.connect.bind(appDb.db) as unknown as () => Promise<any>;
  const spy = vi.spyOn(appDb.db as any, 'connect').mockImplementation((async (...a: unknown[]) => {
    if (typeof a[0] === 'function') return (origConnect as any)(...a);
    const c = await origConnect();
    const orig = c.query.bind(c) as (...x: unknown[]) => Promise<unknown>;
    const origRelease = c.release.bind(c);
    c.query = async (...x: unknown[]) => {
      const text = textOf(x[0]);
      timeline.push(text);
      if (failOpEventInsert && text.startsWith('INSERT INTO op_events')) return orig(FAILING_INSERT);
      return orig(...x);
    };
    c.release = (e?: Error | boolean) => {
      c.query = orig;
      return origRelease(e);
    };
    return c;
  }) as any);
  restores.push(() => spy.mockRestore());
}

const call = () =>
  testCallContext(
    { requestId: `req-${randomUUID()}`, actor: 'declared-actor', declared: { connectionId: 'conn-dauow' } },
    { status: 'resolved', id: TEST_PRINCIPAL_ID, kind: 'service', handle: 'instance', role: 'service' }
  );
const ctx = () => ({ connectionId: 'conn-dauow', actor: 'declared-actor', call: call() });

async function seedDecision(answerStatus: 'open' | 'decided' = 'open', existingNote: string | null = null): Promise<string> {
  const options = [
    { key: 'a', label: LABEL_A, pros: ['p'], cons: ['c'] },
    { key: 'b', label: LABEL_B, pros: ['p'], cons: ['c'] },
  ];
  return (
    await appDb.db.query(
      `INSERT INTO technical_decisions
         (project_id, decision_type, title, description, rationale, impact_level, answer_status, question, options, answer_note, chosen)
       VALUES ($1, 'architecture', $2, 'fixture', 'fixture', 'low', $3, 'which?', $4::jsonb, $5, $6)
       RETURNING id`,
      [projectId, `${marker} decision`, answerStatus, JSON.stringify(options), existingNote, answerStatus === 'decided' ? 'a' : null]
    )
  ).rows[0].id;
}

const answer = (decisionId: string, option: string, note?: string) =>
  decisionsMod.decisionsRoutes.handleAnswer({ decisionId, option, note, projectId }, ctx());
const discuss = (decisionId: string, note?: string) =>
  decisionsMod.decisionsRoutes.handleDiscuss({ decisionId, note, projectId }, ctx());

const decisionRow = async (id: string) =>
  (await appDb.db.query('SELECT chosen, answer_status, answer_note, answered_by, alternatives_considered FROM technical_decisions WHERE id = $1', [id])).rows[0];
const eventsFor = async (id: string, opId: string) =>
  (await appDb.db.query('SELECT * FROM op_events WHERE project_id = $1 AND target_id = $2 AND op_id = $3 ORDER BY seq', [projectId, id, opId])).rows;
const allEvents = async () => (await appDb.db.query('SELECT seq FROM op_events WHERE project_id = $1', [projectId])).rows;

beforeAll(async () => {
  vi.stubEnv('DATABASE_NAME', DB.name);
  vi.stubEnv('DATABASE_USER', DB.user);
  vi.stubEnv('DATABASE_PASSWORD', DB.password);
  vi.stubEnv('DATABASE_HOST', DB.host);
  vi.stubEnv('DATABASE_PORT', DB.port);
  appDb = await import('../config/database.js');
  guard = await import('../infra/db/poolScopeGuard.js');
  decisionsMod = await import('../routes/decisions.routes.js');
  uowMod = await import('../services/decisionAnswerUow.js');
  projectId = (await appDb.db.query('INSERT INTO projects (name) VALUES ($1) RETURNING id', [`dauow-proj-${randomUUID()}`])).rows[0].id;
});

afterAll(async () => {
  try {
    await appDb.db.query('DELETE FROM op_events WHERE project_id = $1', [projectId]);
    await appDb.db.query('DELETE FROM links WHERE project_id = $1', [projectId]);
    await appDb.db.query('DELETE FROM technical_decisions WHERE project_id = $1', [projectId]);
    await appDb.db.query('DELETE FROM projects WHERE id = $1', [projectId]);
    await appDb.db.end();
  } finally {
    vi.unstubAllEnvs();
  }
});

beforeEach(() => {
  timeline = [];
  failOpEventInsert = false;
  installRecorder();
});
afterEach(() => {
  while (restores.length) restores.pop()!();
});

describe('decision_answer on the unit of work', () => {
  test('writes the row and exactly one event, in one transaction, with no label or note in the event', async () => {
    const d = await seedDecision();
    const poolBefore = guard.poolInsideUnitOfWorkCount();
    const res = await answer(d, 'a', NOTE);
    expect(res.isError).toBeFalsy();
    expect(await decisionRow(d)).toMatchObject({ chosen: 'a', answer_status: 'decided', answer_note: NOTE });
    const events = await eventsFor(d, 'decision_answer');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op_id: 'decision_answer',
      effect: 'write',
      outcome: 'ok',
      target_type: 'decision',
      target_id: d,
      project_id: projectId,
      principal_id: TEST_PRINCIPAL_ID,
      actor: 'declared-actor',
    });
    expect(events[0].data).toEqual({ answer_status: 'decided' });
    const serialized = JSON.stringify(events[0]);
    for (const secret of [LABEL_A, LABEL_B, NOTE]) expect(serialized).not.toContain(secret);
    expect(timeline.filter((s) => s === 'BEGIN')).toHaveLength(1);
    expect(timeline.filter((s) => s === 'COMMIT')).toHaveLength(1);
    const iBegin = timeline.indexOf('BEGIN');
    const iUpd = timeline.findIndex((s) => /UPDATE technical_decisions/.test(s) && /answer_status = 'decided'/.test(s));
    const iEv = timeline.findIndex((s) => s.startsWith('INSERT INTO op_events'));
    const iCommit = timeline.indexOf('COMMIT');
    expect(iUpd).toBeGreaterThan(iBegin);
    expect(iEv).toBeGreaterThan(iUpd);
    expect(iCommit).toBeGreaterThan(iEv);
    expect(guard.poolInsideUnitOfWorkCount() - poolBefore).toBe(0);
  });

  test('answering an already-decided decision changes nothing, appends no event and returns DECISION_ALREADY_DECIDED', async () => {
    const d = await seedDecision('decided');
    const before = await decisionRow(d);
    const eventsBefore = (await allEvents()).length;
    const res = await answer(d, 'b', NOTE);
    expect(res.isError).toBe(true);
    expect((res as any).structuredContent).toMatchObject({ ok: false, code: 'DECISION_ALREADY_DECIDED' });
    expect(await decisionRow(d)).toEqual(before);
    expect((await allEvents()).length).toBe(eventsBefore);
    expect(timeline).not.toContain('BEGIN');
  });

  test('an unknown option changes nothing, appends no event and returns DECISION_UNKNOWN_OPTION', async () => {
    const d = await seedDecision();
    const before = await decisionRow(d);
    const eventsBefore = (await allEvents()).length;
    const res = await answer(d, 'zzz', NOTE);
    expect(res.isError).toBe(true);
    expect((res as any).structuredContent).toMatchObject({ ok: false, code: 'DECISION_UNKNOWN_OPTION' });
    expect(await decisionRow(d)).toEqual(before);
    expect((await allEvents()).length).toBe(eventsBefore);
    expect(timeline).not.toContain('BEGIN');
  });

  test('a concurrent answer that wins the race makes the UPDATE match zero rows: no event, DECISION_ALREADY_DECIDED', async () => {
    const d = await seedDecision();
    // flip the row between the handler's read and its UPDATE: the first statement of the unit does it
    let flipped = false;
    const origConnect = appDb.db.connect as unknown as (...a: unknown[]) => Promise<any>;
    const spy = vi.spyOn(appDb.db as any, 'connect').mockImplementation((async (...a: unknown[]) => {
      const c = await origConnect(...a);
      const orig = c.query.bind(c);
      c.query = async (...x: unknown[]) => {
        if (!flipped && /UPDATE technical_decisions/.test(textOf(x[0]))) {
          flipped = true;
          await appDb.db.query("UPDATE technical_decisions SET answer_status = 'decided', chosen = 'b' WHERE id = $1", [d]);
        }
        return orig(...x);
      };
      return c;
    }) as any);
    restores.push(() => spy.mockRestore());
    const res = await answer(d, 'a');
    expect(flipped).toBe(true);
    expect(res.isError).toBe(true);
    expect((res as any).structuredContent).toMatchObject({ ok: false, code: 'DECISION_ALREADY_DECIDED' });
    expect(await decisionRow(d)).toMatchObject({ chosen: 'b', answer_status: 'decided' });
    expect(await eventsFor(d, 'decision_answer')).toHaveLength(0);
  });

  test('a forced append failure leaves chosen, answer_status and answer_note exactly as before the call', async () => {
    const d = await seedDecision('open', 'earlier note');
    const before = await decisionRow(d);
    failOpEventInsert = true;
    const poolBefore = guard.poolInsideUnitOfWorkCount();
    const res = await answer(d, 'a', NOTE);
    expect(res.isError).toBe(true);
    expect(await decisionRow(d)).toEqual(before);
    expect(await eventsFor(d, 'decision_answer')).toHaveLength(0);
    expect(timeline).toContain('ROLLBACK');
    expect(timeline).not.toContain('COMMIT');
    expect(guard.poolInsideUnitOfWorkCount() - poolBefore).toBe(0);
  });

  test('with no CallContext the call runs on the pool, is counted, and writes no event', async () => {
    const d = await seedDecision();
    const before = uowMod.decisionInboxWithoutCallCount('decision_answer');
    const res = await decisionsMod.decisionsRoutes.handleAnswer({ decisionId: d, option: 'a', projectId }, { connectionId: 'conn-dauow' } as any);
    expect(res.isError).toBeFalsy();
    expect(await decisionRow(d)).toMatchObject({ chosen: 'a', answer_status: 'decided' });
    expect(uowMod.decisionInboxWithoutCallCount('decision_answer') - before).toBe(1);
    expect(await eventsFor(d, 'decision_answer')).toHaveLength(0);
  });
});

describe('decision_discuss on the unit of work', () => {
  test('writes the row and exactly one event, in one transaction, with no note in the event', async () => {
    const d = await seedDecision('open', 'earlier note');
    const poolBefore = guard.poolInsideUnitOfWorkCount();
    const res = await discuss(d, NOTE);
    expect(res.isError).toBeFalsy();
    expect(await decisionRow(d)).toMatchObject({ answer_status: 'discussing', answer_note: `earlier note\n${NOTE}` });
    const events = await eventsFor(d, 'decision_discuss');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op_id: 'decision_discuss',
      effect: 'write',
      outcome: 'ok',
      target_type: 'decision',
      target_id: d,
      project_id: projectId,
      principal_id: TEST_PRINCIPAL_ID,
    });
    expect(events[0].data).toEqual({ answer_status: 'discussing' });
    const serialized = JSON.stringify(events[0]);
    for (const secret of [LABEL_A, LABEL_B, NOTE, 'earlier note']) expect(serialized).not.toContain(secret);
    expect(timeline.filter((s) => s === 'BEGIN')).toHaveLength(1);
    expect(timeline.filter((s) => s === 'COMMIT')).toHaveLength(1);
    const iUpd = timeline.findIndex((s) => /UPDATE technical_decisions/.test(s) && /'discussing'/.test(s));
    const iEv = timeline.findIndex((s) => s.startsWith('INSERT INTO op_events'));
    expect(iUpd).toBeGreaterThan(timeline.indexOf('BEGIN'));
    expect(iEv).toBeGreaterThan(iUpd);
    expect(timeline.indexOf('COMMIT')).toBeGreaterThan(iEv);
    expect(guard.poolInsideUnitOfWorkCount() - poolBefore).toBe(0);
  });

  test('discussing an already-decided decision changes nothing, appends no event and returns DECISION_ALREADY_DECIDED', async () => {
    const d = await seedDecision('decided');
    const before = await decisionRow(d);
    const eventsBefore = (await allEvents()).length;
    const res = await discuss(d, NOTE);
    expect(res.isError).toBe(true);
    expect((res as any).structuredContent).toMatchObject({ ok: false, code: 'DECISION_ALREADY_DECIDED' });
    expect(await decisionRow(d)).toEqual(before);
    expect((await allEvents()).length).toBe(eventsBefore);
    expect(timeline).not.toContain('BEGIN');
  });

  test('a forced append failure leaves answer_status and answer_note exactly as before the call', async () => {
    const d = await seedDecision('open', 'earlier note');
    const before = await decisionRow(d);
    failOpEventInsert = true;
    const poolBefore = guard.poolInsideUnitOfWorkCount();
    const res = await discuss(d, NOTE);
    expect(res.isError).toBe(true);
    expect(await decisionRow(d)).toEqual(before);
    expect(await eventsFor(d, 'decision_discuss')).toHaveLength(0);
    expect(timeline).toContain('ROLLBACK');
    expect(timeline).not.toContain('COMMIT');
    expect(guard.poolInsideUnitOfWorkCount() - poolBefore).toBe(0);
  });

  test('with no CallContext the call runs on the pool, is counted, and writes no event', async () => {
    const d = await seedDecision();
    const before = uowMod.decisionInboxWithoutCallCount('decision_discuss');
    const res = await decisionsMod.decisionsRoutes.handleDiscuss({ decisionId: d, note: NOTE, projectId }, { connectionId: 'conn-dauow' } as any);
    expect(res.isError).toBeFalsy();
    expect(await decisionRow(d)).toMatchObject({ answer_status: 'discussing' });
    expect(uowMod.decisionInboxWithoutCallCount('decision_discuss') - before).toBe(1);
    expect(await eventsFor(d, 'decision_discuss')).toHaveLength(0);
  });
});
