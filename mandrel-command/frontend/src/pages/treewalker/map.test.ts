/** Map layout — unit tests on the pure module. Pixel/threshold values are read from MAP_CONFIG. */
import { describe, it, expect } from 'vitest';
import { buildMap, unbranchedStrip, type MapInput } from './map';
import { MAP_CONFIG } from './config';
import type { BranchSummary } from '../../api/domains/treewalker';

const DAY = 86_400_000;
const NOW = Date.parse('2026-10-30T12:00:00.000Z');
const WINDOW = 45;
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();

let seq = 0;
const branch = (over: Partial<BranchSummary> & { first: number; last: number }): BranchSummary => {
  const n = ++seq;
  const { first, last, ...rest } = over;
  return {
    spineId: `${(0xa000 + n).toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`,
    spineType: 'task',
    name: `b${n}`,
    named: true,
    members: 3,
    firstActiveAt: ago(first),
    lastActiveAt: ago(last),
    milestones: [],
    open: false,
    isTopLevel: true,
    sectionCount: 0,
    pinned: false,
    ...rest,
  };
};
const input = (branches: BranchSummary[], extra: Partial<MapInput> = {}): MapInput => ({
  branches,
  trunk: undefined,
  sinceDays: WINDOW,
  now: NOW,
  ...extra,
});
/** The scale re-derived independently of the module under test. */
const expectedX = (iso: string, plotLeft: number, plotRight: number, start = NOW - WINDOW * DAY) =>
  plotLeft + ((Date.parse(iso) - start) / (NOW - start)) * (plotRight - plotLeft);

describe('row packing', () => {
  it('puts two overlapping branches on different rows', () => {
    const a = branch({ first: 30, last: 10 });
    const b = branch({ first: 20, last: 2 });
    const m = buildMap(input([a, b]));
    const rowOf = (id: string) => m.branches.find((x) => x.spineId === id)!.row;
    expect(rowOf(a.spineId)).not.toBe(rowOf(b.spineId));
  });

  it('lets two non-overlapping branches share a row', () => {
    const a = branch({ first: 44, last: 40, name: 'a' });
    const b = branch({ first: 10, last: 5, name: 'b' });
    const m = buildMap(input([a, b]));
    expect(m.branches[0].row).toBe(m.branches[1].row);
    expect(m.branches[0].y).toBe(m.branches[1].y);
  });

  it('never lets two branches on one row overlap, across a busy mix', () => {
    const many = [
      branch({ first: 44, last: 30 }), branch({ first: 40, last: 12 }), branch({ first: 33, last: 20 }),
      branch({ first: 25, last: 3 }), branch({ first: 15, last: 14 }), branch({ first: 8, last: 1 }),
      branch({ first: 2, last: 0 }),
    ];
    const m = buildMap(input(many));
    for (const x of m.branches) {
      for (const y of m.branches) {
        if (x === y || x.row !== y.row) continue;
        const [l, r] = x.x0 <= y.x0 ? [x, y] : [y, x];
        expect(l.x1).toBeLessThan(r.x0);
      }
    }
  });

  it('alternates rows above and below the trunk, nearest row first', () => {
    const m = buildMap(input([branch({ first: 40, last: 5 }), branch({ first: 39, last: 4 }), branch({ first: 38, last: 3 })]));
    expect(m.branches.map((b) => b.side)).toEqual(['above', 'below', 'above']);
    expect(m.branches.map((b) => b.level)).toEqual([0, 0, 1]);
    for (const b of m.branches) expect(b.side === 'above' ? b.y < m.trunk.y : b.y > m.trunk.y).toBe(true);
    // rows of one side are distinct heights
    const ys = m.branches.filter((b) => b.side === 'above').map((b) => b.y);
    expect(new Set(ys).size).toBe(ys.length);
  });

  it('joins both ends of every line to the trunk with a connector', () => {
    const m = buildMap(input([branch({ first: 30, last: 10 })]));
    const b = m.branches[0];
    expect(b.connectors.map((k) => k.x)).toEqual([b.x0, b.x1]);
    for (const k of b.connectors) {
      expect(k.y0).toBe(b.y);
      expect(k.y1).toBe(m.trunk.y);
    }
  });
});

describe('x positions and stations', () => {
  it("puts each station at its milestone date's x on the same scale as the lines", () => {
    const at1 = ago(33);
    const at2 = ago(12);
    const b = branch({
      first: 40,
      last: 5,
      milestones: [
        { id: 'm1', createdAt: at1, title: 'First' },
        { id: 'm2', createdAt: at2, title: 'Second' },
      ],
    });
    const m = buildMap(input([b]));
    const [s1, s2] = m.branches[0].stations;
    expect(s1.x).toBeCloseTo(expectedX(at1, m.plotLeft, m.plotRight, m.start), 6);
    expect(s2.x).toBeCloseTo(expectedX(at2, m.plotLeft, m.plotRight, m.start), 6);
    expect(s2.x - s1.x).toBeCloseTo((21 / ((NOW - m.start) / DAY)) * (m.plotRight - m.plotLeft), 6); // NOT evenly spaced by index
    expect(s1.y).toBe(m.branches[0].y);
    expect(m.branches[0].x0).toBeCloseTo(expectedX(b.firstActiveAt, m.plotLeft, m.plotRight, m.start), 6);
  });

  it('is monotonic in time', () => {
    const m = buildMap(input([branch({ first: 40, last: 30 }), branch({ first: 10, last: 2 })]));
    expect(m.branches[0].x0).toBeLessThan(m.branches[1].x0);
  });

  it('cuts a line that began before the window at the left edge and says so', () => {
    const m = buildMap(input([branch({ first: 80, last: 20 })]));
    expect(m.branches[0].x0).toBe(m.plotLeft);
    expect(m.branches[0].clippedStart).toBe(true);
  });
});

describe('labels', () => {
  it('names the branch, its member count and its id8', () => {
    const b = branch({ first: 30, last: 20, name: 'Backstory build', members: 17 });
    const m = buildMap(input([b]));
    expect(m.branches[0].label.text).toBe(`Backstory build · 17 · ${b.spineId.slice(0, 8)}`);
  });

  it("right-aligns the label of a branch ending at the window's right edge, inside the plot", () => {
    const b = branch({ first: 3, last: 0, name: 'A fairly long branch name here' });
    const m = buildMap(input([b]));
    const l = m.branches[0].label;
    expect(l.align).toBe('end');
    expect(l.right).toBeLessThanOrEqual(m.plotRight);
    expect(l.right).toBeLessThanOrEqual(m.width);
    expect(l.x).toBeGreaterThanOrEqual(0);
    expect(l.right).toBeCloseTo(m.branches[0].x1, 6);
  });

  it('left-aligns a label that fits', () => {
    const m = buildMap(input([branch({ first: 40, last: 30, name: 'x' })]));
    expect(m.branches[0].label.align).toBe('start');
    expect(m.branches[0].label.x).toBe(m.branches[0].x0);
  });

  it('keeps every label inside the plot for branches at any date', () => {
    const m = buildMap(input([0, 1, 2, 5, 9, 20, 44].map((d) => branch({ first: d + 1, last: d, name: 'n'.repeat(60) }))));
    for (const b of m.branches) {
      expect(b.label.right).toBeLessThanOrEqual(m.plotRight);
      expect(b.label.x).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('trunk', () => {
  const trunk = {
    count: 214,
    headId: 'h1',
    entries: [
      { id: 'h1', title: 'newest', createdAt: ago(1), superseded: false },
      { id: 'h2', title: 'older', createdAt: ago(9), superseded: true },
      { id: 'h0', title: 'outside the window', createdAt: ago(90), superseded: true },
    ],
  };
  it('states the full handoff count and marks you-are-here at the head handoff', () => {
    const m = buildMap(input([], { trunk }));
    expect(m.trunk.countLabel).toBe('214 handoffs');
    expect(m.trunk.head).toMatchObject({ id: 'h1', label: MAP_CONFIG.youAreHereLabel, clamped: false });
    expect(m.trunk.head!.x).toBeCloseTo(expectedX(ago(1), m.plotLeft, m.plotRight), 6);
    expect(m.trunk.ticks.map((t) => t.id)).toEqual(['h1', 'h2']);
  });
  it('has no head marker without a handoff', () => {
    expect(buildMap(input([])).trunk.head).toBeNull();
  });
});

describe('unbranched strip', () => {
  it('states the served share as a whole percent over the served window', () => {
    expect(unbranchedStrip({ unbranched: 37, total: 100, windowDays: 60 }).text).toBe(
      'Not on any branch: 37% of records in the last 60 days',
    );
    expect(unbranchedStrip({ unbranched: 1, total: 3, windowDays: 60 }).pct).toBe(33);
  });
  it('does not divide by zero on an empty window', () => {
    const s = unbranchedStrip({ unbranched: 0, total: 0, windowDays: 60 });
    expect(s.pct).toBeNull();
    expect(s.text).toBe('No records in the last 60 days.');
  });
});

describe('axis fit', () => {
  it('starts within the margin of the earliest branch, not at now - sinceDays', () => {
    const early = branch({ first: 4, last: 1 });
    const m = buildMap(input([early, branch({ first: 3, last: 0 })]));
    expect(m.start).toBe(NOW - 4 * DAY - MAP_CONFIG.fitMarginDays * DAY);
    expect(m.start).toBeGreaterThan(NOW - WINDOW * DAY);
  });

  it('keeps at least the configured px per day between branches one day apart', () => {
    const a = branch({ first: 4, last: 2 });
    const b = branch({ first: 3, last: 1 });
    const m = buildMap(input([a, b]));
    const x0 = (id: string) => m.branches.find((x) => x.spineId === id)!.x0;
    expect(x0(b.spineId) - x0(a.spineId)).toBeGreaterThanOrEqual(MAP_CONFIG.minPxPerDay);
  });

  it('with no branches the window is now - sinceDays, unchanged', () => {
    const m = buildMap(input([]));
    expect(m.start).toBe(NOW - WINDOW * DAY);
    expect(m.width).toBe(Math.max(MAP_CONFIG.minPlotPx, Math.round(WINDOW * MAP_CONFIG.pxPerDay) + MAP_CONFIG.padLeftPx + MAP_CONFIG.padRightPx));
  });

  it('counts only the handoffs on the narrowed axis', () => {
    const trunk = { count: 214, headId: 'h1', entries: [
      { id: 'h1', title: 't', createdAt: ago(1), superseded: false },
      { id: 'h2', title: 't', createdAt: ago(30), superseded: true },
    ] };
    expect(buildMap(input([branch({ first: 4, last: 1 })], { trunk })).trunk.countLabel).toBe('1 handoff');
  });
});

describe('buildMap — fills the available width', () => {
  const four = () => [branch({ first: 4, last: 0 }), branch({ first: 2, last: 1 })];
  const pad = MAP_CONFIG.padLeftPx + MAP_CONFIG.padRightPx;

  it('stretches a 4-day window to the measured width', () => {
    const m = buildMap(input(four()), {});
    const wide = buildMap(input(four(), { availableWidth: 1800 }));
    expect(wide.width).toBeGreaterThanOrEqual(1800);
    expect(wide.plotRight - wide.plotLeft).toBeGreaterThanOrEqual(1800 - pad);
    expect(wide.width).toBeGreaterThan(m.width);
  });

  it('a narrow box falls back to the floor scale, never narrower than without it', () => {
    const base = buildMap(input(four()));
    const narrow = buildMap(input(four(), { availableWidth: 300 }));
    expect(narrow.width).toBe(base.width);
    expect(narrow.width).toBeGreaterThanOrEqual(MAP_CONFIG.minPlotPx);
  });

  it('the newest station plus the label room fits inside the width', () => {
    for (const availableWidth of [0, 300, 1800]) {
      const m = buildMap(input([branch({ first: 4, last: 0 })], { availableWidth }));
      const newest = Math.max(...m.branches.map((b) => b.x1), m.trunk.head?.x ?? 0);
      expect(newest + MAP_CONFIG.labelRoomPx).toBeLessThanOrEqual(m.width);
    }
  });
});

describe('Selected only window', () => {
  const NOW31 = Date.parse('2026-10-31T12:00:00.000Z');
  const at = (iso: string) => iso;
  const b = {
    ...branch({ first: 0, last: 0 }),
    firstActiveAt: at('2026-10-26T06:00:00.000Z'),
    lastActiveAt: at('2026-10-28T18:00:00.000Z'),
  };
  const trunk = {
    count: 3,
    headId: 'h31',
    entries: [
      { id: 'h31', title: 'newest', createdAt: '2026-10-31T09:00:00.000Z', superseded: false },
      { id: 'h27', title: 'inside', createdAt: '2026-10-27T12:00:00.000Z', superseded: true },
      { id: 'h25', title: 'before', createdAt: '2026-10-25T00:00:00.000Z', superseded: true },
    ],
  };
  const run = (selectedOnly: boolean) =>
    buildMap({ branches: [b], trunk, sinceDays: WINDOW, now: NOW31, selectedOnly });

  it('ends the axis at the branch margin, not now; trunk counts only handoffs inside; no head', () => {
    const m = run(true);
    const last = Date.parse(b.lastActiveAt);
    expect(m.end).toBeLessThanOrEqual(last + MAP_CONFIG.selectedEndMarginDays * DAY);
    expect(m.end).toBeGreaterThanOrEqual(last);
    expect(m.end).toBeLessThan(NOW31);
    expect(m.trunk.x1).toBeLessThanOrEqual(m.plotRight);
    expect(m.trunk.ticks.map((t) => t.id)).toEqual(['h27']);
    expect(m.trunk.count).toBe(1);
    expect(m.trunk.head).toBeNull();
  });

  it('All branches keeps end = now, every handoff on the fitted axis, and the head', () => {
    const m = run(false);
    expect(m.end).toBe(NOW31);
    expect(m.trunk.ticks.map((t) => t.id)).toEqual(['h31', 'h27']);
    expect(m.trunk.head).toMatchObject({ id: 'h31' });
  });
});

describe('Selected only with a chosen set', () => {
  const NOWJ = Date.parse('2026-08-15T12:00:00.000Z');
  const mk = (first: string, last: string) => ({ ...branch({ first: 0, last: 0 }), firstActiveAt: first, lastActiveAt: last });
  const A = mk('2026-03-01T00:00:00.000Z', '2026-03-05T00:00:00.000Z');
  const B = mk('2026-06-10T00:00:00.000Z', '2026-06-20T00:00:00.000Z');
  const entry = (id: string, createdAt: string) => ({ id, title: id, createdAt, superseded: false });
  const trunk = {
    count: 5,
    headId: 'h-jul',
    entries: [
      entry('h-jul', '2026-07-30T00:00:00.000Z'), entry('h-jun', '2026-06-15T00:00:00.000Z'),
      entry('h-apr', '2026-04-15T00:00:00.000Z'), entry('h-mar', '2026-03-03T00:00:00.000Z'),
      entry('h-feb', '2026-02-01T00:00:00.000Z'),
    ],
  };
  const run = (branches: BranchSummary[], selectedOnly = true) =>
    buildMap({ branches, trunk, sinceDays: 400, now: NOWJ, selectedOnly });

  it('spans both branches to scale on one clipped trunk, with no head', () => {
    const m = run([B, A]);
    const margin = Math.max(MAP_CONFIG.fitMarginDays, MAP_CONFIG.selectedEndMarginDays) * DAY;
    expect(Math.abs(m.start - Date.parse(A.firstActiveAt))).toBeLessThanOrEqual(margin);
    expect(m.start).toBeLessThanOrEqual(Date.parse(A.firstActiveAt));
    expect(m.end).toBeGreaterThanOrEqual(Date.parse(B.lastActiveAt));
    expect(m.end - Date.parse(B.lastActiveAt)).toBeLessThanOrEqual(margin);
    const a = m.branches.find((x) => x.spineId === A.spineId)!;
    const b = m.branches.find((x) => x.spineId === B.spineId)!;
    expect(a.x1).toBeLessThan(b.x0);
    const px = (ms: number) => m.plotLeft + ((ms - m.start) / (m.end - m.start)) * (m.plotRight - m.plotLeft);
    expect(a.x0).toBeCloseTo(px(Date.parse(A.firstActiveAt)), 5);
    expect(a.x1).toBeCloseTo(px(Date.parse(A.lastActiveAt)), 5);
    expect(b.x0).toBeCloseTo(px(Date.parse(B.firstActiveAt)), 5);
    expect(b.x1).toBeCloseTo(px(Date.parse(B.lastActiveAt)), 5);
    expect(m.trunk.ticks.map((t) => t.id).sort()).toEqual(['h-apr', 'h-jun', 'h-mar']);
    expect(m.trunk.count).toBe(3);
    expect(m.trunk.head).toBeNull();
  });

  it('a set of one branch lays out as the single Selected only Map; All branches is unchanged', () => {
    const one = run([B]);
    expect(one.start).toBeGreaterThanOrEqual(Date.parse(B.firstActiveAt) - MAP_CONFIG.fitMarginDays * DAY);
    expect(one.end).toBeLessThanOrEqual(Date.parse(B.lastActiveAt) + MAP_CONFIG.selectedEndMarginDays * DAY);
    expect(one.trunk.ticks.map((t) => t.id)).toEqual(['h-jun']);
    expect(one.trunk.count).toBe(1);
    expect(one.trunk.head).toBeNull();
    const all = run([A, B], false);
    expect(all.end).toBe(NOWJ);
    expect(all.trunk.head).toMatchObject({ id: 'h-jul' });
  });
});
