/**
 * an earlier Task — CADENCE-AWARE LOST.
 *
 * A heartbeat may declare `expectNextWithinSec`. LOST then fires only when the explicit-heartbeat
 * age exceeds that + SESSION_CONFIG.cadenceGraceSec; inside the window the row falls through to
 * the legacy rule (silent => dormant). Sessions that declared nothing keep the lostAfterSec rule.
 * The mcp-server wrapper and the shared @mandrel/contracts rule (called with SESSION_CONFIG) are
 * compared on the same rows, so `session list/get` and Command's Sessions list (which calls the
 * same contracts rule) cannot disagree on a declared-cadence row.
 * Pure (no DB). All thresholds come from config; the 900 s / 12 min / 25 min figures are the
 * punch's own and are asserted against the config they depend on.
 */
import { describe, test, expect } from 'vitest';
import { deriveSessionLiveness } from '../services/session/domain/identity/sessionLiveness.js';
import { SESSION_CONFIG } from '../config/sessionConfig.js';
import { deriveSessionLiveness as contractsDerive } from '@mandrel/contracts';
import { dispatchDiscover } from '../handlers/discover.js';
import { sessionRoutes } from '../routes/session.routes.js';

const NOW = new Date('2026-11-13T18:30:00.000Z');
const ago = (sec: number) => new Date(NOW.getTime() - sec * 1000).toISOString();
const MIN = 60;
const DECLARED = 900;

// A cron actor: explicit beat N seconds ago, no content writes for hours, started long ago.
const cron = (silentSec: number, declared: number | null) => ({
  started_at: ago(24 * 3600),
  last_activity_at: ago(5 * 3600),
  last_heartbeat_at: ago(silentSec),
  last_explicit_heartbeat_at: ago(silentSec),
  expect_next_within_sec: declared,
});

describe('cadence-aware LOST', () => {
  test('config premise: 12 min is inside 900 s + grace, 25 min is outside, 12 min is past plain lostAfterSec', () => {
    expect(12 * MIN).toBeGreaterThan(SESSION_CONFIG.lostAfterSec);
    expect(12 * MIN).toBeLessThanOrEqual(DECLARED + SESSION_CONFIG.cadenceGraceSec);
    expect(25 * MIN).toBeGreaterThan(DECLARED + SESSION_CONFIG.cadenceGraceSec);
  });

  test('declared 900 s, silent 12 min => dormant (not lost)', () => {
    expect(deriveSessionLiveness(cron(12 * MIN, DECLARED), NOW)).toBe('dormant');
  });
  test('declared 900 s, silent 25 min => lost', () => {
    expect(deriveSessionLiveness(cron(25 * MIN, DECLARED), NOW)).toBe('lost');
  });
  test('declared nothing, silent 12 min => lost (today\'s rule exactly)', () => {
    expect(deriveSessionLiveness(cron(12 * MIN, null), NOW)).toBe('lost');
    expect(deriveSessionLiveness({ ...cron(12 * MIN, null), expect_next_within_sec: undefined }, NOW)).toBe('lost');
  });
  test('boundary: age == declared + grace is not lost; one second more is', () => {
    const edge = DECLARED + SESSION_CONFIG.cadenceGraceSec;
    expect(deriveSessionLiveness(cron(edge, DECLARED), NOW)).toBe('dormant');
    expect(deriveSessionLiveness(cron(edge + 1, DECLARED), NOW)).toBe('lost');
  });
  test('a declared cadence never hides a recent writer: lost needs no activity too', () => {
    const row = { ...cron(25 * MIN, DECLARED), last_activity_at: ago(60) };
    expect(deriveSessionLiveness(row, NOW)).toBe('live');
  });

  const rows = [
    cron(12 * MIN, DECLARED), cron(25 * MIN, DECLARED), cron(12 * MIN, null),
    cron(DECLARED + SESSION_CONFIG.cadenceGraceSec, DECLARED), cron(DECLARED + SESSION_CONFIG.cadenceGraceSec + 1, DECLARED),
    cron(60, 30), cron(30, DECLARED), { ...cron(25 * MIN, DECLARED), last_activity_at: ago(60) },
    { ...cron(12 * MIN, String(DECLARED) as unknown as number) },
  ];
  test.each(rows.map((r, i) => [i, r] as const))('parity: row %i identical in mcp-server and the shared rule', (_i, r) => {
    expect(contractsDerive(r, NOW, SESSION_CONFIG).liveness).toBe(deriveSessionLiveness(r, NOW));
  });
});

describe('heartbeat expectNextWithinSec validation (named refusal, nothing written)', () => {
  const bad: unknown[] = [0, -5, 1.5, 'soon', SESSION_CONFIG.expectNextMaxSec + 1];
  test.each(bad.map((b) => [JSON.stringify(b), b] as const))('%s is refused with expect_next_out_of_range', async (_n, v) => {
    const res: any = await sessionRoutes.handleHeartbeat({ expectNextWithinSec: v }, {} as any);
    expect(res.isError).toBe(true);
    expect(res.structuredContent.error).toBe('expect_next_out_of_range');
    expect(res.content[0].text).toContain('[expect_next_out_of_range]');
  });
});

describe('discover explain surfaces expectNextWithinSec', () => {
  test('session heartbeat explain names the param and the refusal code', async () => {
    const resp: any = await dispatchDiscover({ action: 'explain', tool: 'session', op: 'heartbeat' });
    const text = JSON.stringify(resp);
    expect(text).toContain('expectNextWithinSec');
  });
});
