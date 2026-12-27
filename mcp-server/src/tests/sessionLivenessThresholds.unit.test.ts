/**
 * Session liveness in mcp-server: SESSION_CONFIG's five thresholds, the env name that overrides
 * each, and the derivation at every boundary. The numbers are written out here on purpose — a
 * test that read them from the constant could not notice the constant moving. Pure: no database.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { SESSION_CONFIG } from '../config/sessionConfig.js';
import { deriveSessionLiveness } from '../services/session/domain/identity/sessionLiveness.js';

const NOW = new Date('2026-11-08T12:00:00.000Z');
const ago = (sec: number) => new Date(NOW.getTime() - sec * 1000).toISOString();
const SILENT = 5 * 3600;

describe('SESSION_CONFIG liveness thresholds', () => {
  test('ship these five numbers', () => {
    expect(SESSION_CONFIG.heartbeatFreshSec).toBe(180);
    expect(SESSION_CONFIG.quietAfterSec).toBe(600);
    expect(SESSION_CONFIG.lostAfterSec).toBe(600);
    expect(SESSION_CONFIG.liveActivityWithinSec).toBe(1800);
    expect(SESSION_CONFIG.cadenceGraceSec).toBe(300);
  });

  describe('each env name overrides its own threshold', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.resetModules();
    });

    const cases: Array<[string, 'heartbeatFreshSec' | 'quietAfterSec' | 'lostAfterSec' | 'liveActivityWithinSec' | 'cadenceGraceSec']> = [
      ['MANDREL_SESSION_HEARTBEAT_FRESH_SEC', 'heartbeatFreshSec'],
      ['MANDREL_SESSION_QUIET_AFTER_SEC', 'quietAfterSec'],
      ['MANDREL_SESSION_LOST_AFTER_SEC', 'lostAfterSec'],
      ['MANDREL_SESSION_LIVE_ACTIVITY_WITHIN_SEC', 'liveActivityWithinSec'],
      ['MANDREL_SESSION_CADENCE_GRACE_SEC', 'cadenceGraceSec'],
    ];
    test.each(cases)('%s -> %s', async (env, field) => {
      vi.stubEnv(env, '4321');
      vi.resetModules();
      const mod = await import('../config/sessionConfig.js');
      expect(mod.SESSION_CONFIG[field]).toBe(4321);
      const others = cases.map(([, f]) => f).filter((f) => f !== field);
      const shipped = { heartbeatFreshSec: 180, quietAfterSec: 600, lostAfterSec: 600, liveActivityWithinSec: 1800, cadenceGraceSec: 300 };
      for (const f of others) expect(mod.SESSION_CONFIG[f]).toBe(shipped[f]);
    });
  });
});

describe('deriveSessionLiveness boundaries', () => {
  const beat = (hbSec: number, wroteSec: number, explicit = false) => ({
    started_at: ago(24 * 3600),
    last_activity_at: ago(wroteSec),
    last_heartbeat_at: ago(hbSec),
    last_explicit_heartbeat_at: explicit ? ago(hbSec) : null,
  });

  test('beat 180s + wrote 599s is live', () => {
    expect(deriveSessionLiveness(beat(180, 599), NOW)).toBe('live');
  });
  test('beat 180s + wrote 600s is quiet', () => {
    expect(deriveSessionLiveness(beat(180, 600), NOW)).toBe('quiet');
  });
  test('presence beat 181s + wrote 1800s is live', () => {
    expect(deriveSessionLiveness(beat(181, 1800), NOW)).toBe('live');
  });
  test('presence beat 181s + wrote 1801s is dormant', () => {
    expect(deriveSessionLiveness(beat(181, 1801), NOW)).toBe('dormant');
  });
  test('explicit beat 600s, silent, is dormant', () => {
    expect(deriveSessionLiveness(beat(600, SILENT, true), NOW)).toBe('dormant');
  });
  test('explicit beat 601s, silent, is lost', () => {
    expect(deriveSessionLiveness(beat(601, SILENT, true), NOW)).toBe('lost');
  });
  test('explicit beat 601s + wrote 1800s is live', () => {
    expect(deriveSessionLiveness(beat(601, 1800, true), NOW)).toBe('live');
  });
  test('declared cadence 900 + explicit beat 1200s is dormant', () => {
    expect(deriveSessionLiveness({ ...beat(1200, SILENT, true), expect_next_within_sec: 900 }, NOW)).toBe('dormant');
  });
  test('declared cadence 900 + explicit beat 1201s is lost', () => {
    expect(deriveSessionLiveness({ ...beat(1201, SILENT, true), expect_next_within_sec: 900 }, NOW)).toBe('lost');
  });
  test('ended_at wins over everything', () => {
    expect(deriveSessionLiveness({ ...beat(601, SILENT, true), ended_at: ago(10) }, NOW)).toBe('ended');
  });
  test('no timestamps at all is live', () => {
    expect(deriveSessionLiveness({}, NOW)).toBe('live');
  });
});
