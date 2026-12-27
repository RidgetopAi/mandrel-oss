/**
 * EDGE PROVENANCE METER — the DB reads, characterized against a real migrated Postgres.
 *
 * Drives readProvenanceMeter, countDeclaredInWindow and measureSourceLiveness (no mocked db)
 * with `links` rows this file inserts itself — at chosen ages, sources, mint_via values and
 * project ids — and removes afterwards. It pins what the four statements return: the weekly
 * class rollup and source grain (window, project filter, ordering), the declared count's
 * rolling window, and source liveness (threshold, lookback, window, ordering).
 *
 * links has no foreign key on its endpoints, so edges carry random endpoint ids; each fixture
 * project is a real projects row with an id the test chooses. Edge ages are anchored to the
 * start of the current week (+1 second) for the weekly reads, so a run near a week boundary
 * cannot move an edge into a neighbouring week; the rolling-window reads use real day ages.
 * Every fixture whose order is asserted is inserted OPPOSITE to that order.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { db } from '../config/database.js';
import {
  readProvenanceMeter,
  countDeclaredInWindow,
  measureSourceLiveness,
} from '../services/provenanceMeter.js';

const STAMP = `${Date.now()}`;
const DECLARED_VIA = 'tag';
const GUESSED_VIA = 'inference';
const UNCLASSIFIED_VIA = 'unclassified-fixture-stamp';

const projectIds: string[] = [];
const edgeIds: string[] = [];

async function freshProject(id: string, label: string): Promise<string> {
  await db.query(`INSERT INTO projects (id, name, description) VALUES ($1, $2, 'provenance meter reads fixture')`, [
    id,
    `provreads-${label}-${STAMP}`,
  ]);
  projectIds.push(id);
  return id;
}

interface EdgeAt {
  projectId: string | null;
  createdBy: string | null;
  mintVia: string;
  /** SQL timestamptz expression for created_at. */
  at: string;
}

async function insertEdges(count: number, e: EdgeAt): Promise<void> {
  for (let i = 0; i < count; i++) {
    const row = await db.query(
      `INSERT INTO links (from_id, from_type, to_id, to_type, edge_type, project_id, created_by, mint_via, created_at)
       VALUES ($1, 'context', $2, 'context', 'related_to', $3, $4, $5, ${e.at}) RETURNING id::text AS id`,
      [randomUUID(), randomUUID(), e.projectId, e.createdBy, e.mintVia]
    );
    edgeIds.push(row.rows[0].id);
  }
}

/** One second into the week `k` weeks before the current one. */
const weekAnchor = (k: number): string => `date_trunc('week', now()) - ${k} * interval '1 week' + interval '1 second'`;
const daysAgo = (d: number): string => `now() - ${d} * interval '1 day'`;

async function weekStartText(k: number): Promise<string> {
  return (await db.query(`SELECT (date_trunc('week', now()) - ${k} * interval '1 week')::date::text AS w`)).rows[0].w;
}

afterAll(async () => {
  if (edgeIds.length) await db.query(`DELETE FROM links WHERE id = ANY($1::uuid[])`, [edgeIds]);
  if (projectIds.length) {
    await db.query(`DELETE FROM links WHERE project_id = ANY($1::uuid[])`, [projectIds]);
    await db.query(`DELETE FROM projects WHERE id = ANY($1::uuid[])`, [projectIds]);
  }
});

describe('readProvenanceMeter — scoped class rows and source grain', () => {
  let p1 = '';
  let p2 = '';
  const src = (n: string) => `fixture:${STAMP}:${n}`;

  beforeAll(async () => {
    p1 = await freshProject(randomUUID(), 'scoped');
    p2 = await freshProject(randomUUID(), 'other');
    // Oldest week first, and fewest edges first: the opposite of the order asserted below.
    await insertEdges(1, { projectId: p1, createdBy: src('a'), mintVia: DECLARED_VIA, at: weekAnchor(2) });
    await insertEdges(1, { projectId: p1, createdBy: src('c'), mintVia: GUESSED_VIA, at: weekAnchor(1) });
    await insertEdges(3, { projectId: p1, createdBy: src('a'), mintVia: DECLARED_VIA, at: weekAnchor(1) });
    await insertEdges(1, { projectId: p1, createdBy: src('d'), mintVia: UNCLASSIFIED_VIA, at: weekAnchor(0) });
    await insertEdges(2, { projectId: p1, createdBy: src('a'), mintVia: DECLARED_VIA, at: weekAnchor(0) });
    await insertEdges(3, { projectId: p1, createdBy: src('c'), mintVia: GUESSED_VIA, at: weekAnchor(0) });
    await insertEdges(4, { projectId: p1, createdBy: src('b'), mintVia: GUESSED_VIA, at: weekAnchor(0) });
    // Another project's edges must never leak into a scoped read.
    await insertEdges(5, { projectId: p2, createdBy: src('x'), mintVia: DECLARED_VIA, at: weekAnchor(0) });
    await insertEdges(5, { projectId: p2, createdBy: src('x'), mintVia: DECLARED_VIA, at: weekAnchor(1) });
  });

  test('class rows for a two-week window: newest week first, counts and a numeric declaredRate', async () => {
    const meter = await readProvenanceMeter({ projectId: p1, weeks: 2 });
    expect(meter.scope).toEqual({ weeks: 2, projectId: p1 });
    expect(meter.byClass).toEqual([
      { weekStart: await weekStartText(0), projectId: p1, declared: 2, guessed: 7, unclassified: 1, total: 10, declaredRate: 0.2 },
      { weekStart: await weekStartText(1), projectId: p1, declared: 3, guessed: 1, unclassified: 0, total: 4, declaredRate: 0.75 },
    ]);
    for (const r of meter.byClass) expect(typeof r.declaredRate).toBe('number');
  });

  test('source rows for the same window: by week newest first, then edge count descending', async () => {
    const meter = await readProvenanceMeter({ projectId: p1, weeks: 2 });
    const w0 = await weekStartText(0);
    const w1 = await weekStartText(1);
    expect(meter.bySource).toEqual([
      { weekStart: w0, projectId: p1, createdBy: src('b'), provenanceClass: 'guessed', edges: 4 },
      { weekStart: w0, projectId: p1, createdBy: src('c'), provenanceClass: 'guessed', edges: 3 },
      { weekStart: w0, projectId: p1, createdBy: src('a'), provenanceClass: 'declared', edges: 2 },
      { weekStart: w0, projectId: p1, createdBy: src('d'), provenanceClass: 'unclassified', edges: 1 },
      { weekStart: w1, projectId: p1, createdBy: src('a'), provenanceClass: 'declared', edges: 3 },
      { weekStart: w1, projectId: p1, createdBy: src('c'), provenanceClass: 'guessed', edges: 1 },
    ]);
  });

  test('a project with no edges gives no rows', async () => {
    const empty = await freshProject(randomUUID(), 'empty');
    const meter = await readProvenanceMeter({ projectId: empty, weeks: 6 });
    expect(meter.byClass).toEqual([]);
    expect(meter.bySource).toEqual([]);
    expect(meter.scope).toEqual({ weeks: 6, projectId: empty });
  });
});

describe('readProvenanceMeter — the week window', () => {
  let p3 = '';

  beforeAll(async () => {
    p3 = await freshProject(randomUUID(), 'window');
    // One declared edge in each of the 14 weeks back from now (0..13), oldest first.
    for (let k = 13; k >= 0; k--) {
      await insertEdges(1, { projectId: p3, createdBy: `fixture:${STAMP}:w`, mintVia: DECLARED_VIA, at: weekAnchor(k) });
    }
  });

  test.each([1, 3, 6])('weeks=%i returns that many weeks, current week included', async (weeks) => {
    const meter = await readProvenanceMeter({ projectId: p3, weeks });
    expect(meter.scope.weeks).toBe(weeks);
    expect(meter.byClass.map((r) => r.weekStart)).toEqual(
      await Promise.all(Array.from({ length: weeks }, (_, k) => weekStartText(k)))
    );
    expect(meter.bySource).toHaveLength(weeks);
  });

  test.each([
    ['missing', undefined],
    ['0', 0],
    ['1.5', 1.5],
  ])('weeks %s is reported and applied as 12', async (_label, weeks) => {
    const meter = await readProvenanceMeter({ projectId: p3, ...(weeks === undefined ? {} : { weeks }) });
    expect(meter.scope.weeks).toBe(12);
    expect(meter.byClass).toHaveLength(12);
    expect(meter.byClass[0].weekStart).toBe(await weekStartText(0));
    expect(meter.byClass[11].weekStart).toBe(await weekStartText(11));
    expect(meter.bySource).toHaveLength(12);
  });
});

describe('readProvenanceMeter — unscoped', () => {
  test('lists two projects in one week ordered by project id', async () => {
    // Fixed id prefixes fix the order; the higher id is inserted first.
    const high = await freshProject(`ffffffff-${randomUUID().slice(9)}`, 'high');
    const low = await freshProject(`00000000-${randomUUID().slice(9)}`, 'low');
    await insertEdges(2, { projectId: high, createdBy: `fixture:${STAMP}:u`, mintVia: DECLARED_VIA, at: weekAnchor(0) });
    await insertEdges(1, { projectId: low, createdBy: `fixture:${STAMP}:u`, mintVia: GUESSED_VIA, at: weekAnchor(0) });

    const meter = await readProvenanceMeter({ weeks: 1 });
    expect(meter.scope).toEqual({ weeks: 1, projectId: null });
    const mine = meter.byClass.filter((r) => r.projectId === low || r.projectId === high);
    expect(mine.map((r) => [r.projectId, r.total])).toEqual([
      [low, 1],
      [high, 2],
    ]);
    expect(new Set(mine.map((r) => r.weekStart))).toEqual(new Set([await weekStartText(0)]));
  });
});

describe('countDeclaredInWindow', () => {
  test('counts a declared edge three days old in a five-day window, not in a one-day window, and never a guessed one', async () => {
    const before5 = await countDeclaredInWindow(5);
    const before1 = await countDeclaredInWindow(1);
    await insertEdges(1, { projectId: null, createdBy: `fixture:${STAMP}:d`, mintVia: DECLARED_VIA, at: daysAgo(3) });
    await insertEdges(2, { projectId: null, createdBy: `fixture:${STAMP}:g`, mintVia: GUESSED_VIA, at: daysAgo(3) });
    expect(await countDeclaredInWindow(5)).toBe(before5 + 1);
    expect(await countDeclaredInWindow(1)).toBe(before1);
  });
});

describe('measureSourceLiveness', () => {
  const name = (n: string) => `liveness:${STAMP}:${n}`;
  const mine = (rows: Awaited<ReturnType<typeof measureSourceLiveness>>) =>
    rows.filter((r) => r.source.startsWith(`liveness:${STAMP}:`));

  beforeAll(async () => {
    // Inserted c, b, a — the opposite of the source order asserted.
    // c: peak 4 six weeks back; nothing recent.
    await insertEdges(4, { projectId: null, createdBy: name('c'), mintVia: GUESSED_VIA, at: weekAnchor(6) });
    // b: peak 3 two weeks back; nothing recent.
    await insertEdges(3, { projectId: null, createdBy: name('b'), mintVia: DECLARED_VIA, at: weekAnchor(2) });
    // a: peak 4 two weeks back; one edge a day old and one five days old.
    await insertEdges(4, { projectId: null, createdBy: name('a'), mintVia: DECLARED_VIA, at: weekAnchor(2) });
    await insertEdges(1, { projectId: null, createdBy: name('a'), mintVia: GUESSED_VIA, at: daysAgo(1) });
    await insertEdges(1, { projectId: null, createdBy: name('a'), mintVia: GUESSED_VIA, at: daysAgo(5) });
  });

  test('lists only sources at or above activePerWeek in the lookback, with peak and in-window, ordered by source', async () => {
    const rows = mine(await measureSourceLiveness({ windowDays: 2, lookbackWeeks: 8, activePerWeek: 4 }));
    expect(rows).toEqual([
      { source: name('a'), peakWeekly: 4, inWindow: 1 },
      { source: name('c'), peakWeekly: 4, inWindow: 0 },
    ]);
  });

  test('a lower threshold admits the others', async () => {
    const rows = mine(await measureSourceLiveness({ windowDays: 2, lookbackWeeks: 8, activePerWeek: 3 }));
    expect(rows.map((r) => [r.source, r.peakWeekly, r.inWindow])).toEqual([
      [name('a'), 4, 1],
      [name('b'), 3, 0],
      [name('c'), 4, 0],
    ]);
  });

  test('a shorter lookback drops the older source and a longer one admits it', async () => {
    const short = mine(await measureSourceLiveness({ windowDays: 2, lookbackWeeks: 4, activePerWeek: 4 }));
    expect(short.map((r) => r.source)).toEqual([name('a')]);
    const long = mine(await measureSourceLiveness({ windowDays: 2, lookbackWeeks: 8, activePerWeek: 4 }));
    expect(long.map((r) => r.source)).toEqual([name('a'), name('c')]);
  });

  test('the in-window count follows windowDays, not the lookback', async () => {
    const wide = mine(await measureSourceLiveness({ windowDays: 7, lookbackWeeks: 8, activePerWeek: 4 }));
    expect(wide.find((r) => r.source === name('a'))?.inWindow).toBe(2);
    const narrow = mine(await measureSourceLiveness({ windowDays: 0.5, lookbackWeeks: 8, activePerWeek: 4 }));
    expect(narrow.find((r) => r.source === name('a'))?.inWindow).toBe(0);
  });
});
