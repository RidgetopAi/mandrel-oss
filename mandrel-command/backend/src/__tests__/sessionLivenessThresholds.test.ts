/**
 * Session liveness in the Command backend: SESSION_LIVENESS_CONFIG's five thresholds, the env
 * name that overrides each, and the derivation at every boundary. The numbers are written out
 * here on purpose — a test that read them from the constant could not notice the constant
 * moving. Pure: no database.
 */
import { deriveSessionLiveness, SESSION_LIVENESS_CONFIG } from '../config/sessionLiveness';

const NOW = new Date('2026-11-08T12:00:00.000Z');
const ago = (sec: number) => new Date(NOW.getTime() - sec * 1000).toISOString();
const SILENT = 5 * 3600;
const live = (row: Parameters<typeof deriveSessionLiveness>[0]) => deriveSessionLiveness(row, NOW).liveness;

describe('SESSION_LIVENESS_CONFIG thresholds', () => {
  test('ship these five numbers', () => {
    expect(SESSION_LIVENESS_CONFIG.heartbeatFreshSec).toBe(180);
    expect(SESSION_LIVENESS_CONFIG.quietAfterSec).toBe(600);
    expect(SESSION_LIVENESS_CONFIG.lostAfterSec).toBe(600);
    expect(SESSION_LIVENESS_CONFIG.liveActivityWithinSec).toBe(1800);
    expect(SESSION_LIVENESS_CONFIG.cadenceGraceSec).toBe(300);
  });

  describe('each env name overrides its own threshold', () => {
    const saved = { ...process.env };
    afterEach(() => {
      process.env = { ...saved };
      jest.resetModules();
    });

    const cases: Array<[string, keyof typeof SESSION_LIVENESS_CONFIG]> = [
      ['MANDREL_SESSION_HEARTBEAT_FRESH_SEC', 'heartbeatFreshSec'],
      ['MANDREL_SESSION_QUIET_AFTER_SEC', 'quietAfterSec'],
      ['MANDREL_SESSION_LOST_AFTER_SEC', 'lostAfterSec'],
      ['MANDREL_SESSION_LIVE_ACTIVITY_WITHIN_SEC', 'liveActivityWithinSec'],
      ['MANDREL_SESSION_CADENCE_GRACE_SEC', 'cadenceGraceSec'],
    ];
    test.each(cases)('%s -> %s', (env, field) => {
      process.env[env] = '4321';
      jest.resetModules();
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const mod = require('../config/sessionLiveness') as typeof import('../config/sessionLiveness');
      expect(mod.SESSION_LIVENESS_CONFIG[field]).toBe(4321);
      const shipped = { heartbeatFreshSec: 180, quietAfterSec: 600, lostAfterSec: 600, liveActivityWithinSec: 1800, cadenceGraceSec: 300 };
      for (const [, f] of cases.filter(([, f]) => f !== field)) expect(mod.SESSION_LIVENESS_CONFIG[f]).toBe(shipped[f]);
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
    expect(live(beat(180, 599))).toBe('live');
  });
  test('beat 180s + wrote 600s is quiet', () => {
    expect(live(beat(180, 600))).toBe('quiet');
  });
  test('presence beat 181s + wrote 1800s is live', () => {
    expect(live(beat(181, 1800))).toBe('live');
  });
  test('presence beat 181s + wrote 1801s is dormant', () => {
    expect(live(beat(181, 1801))).toBe('dormant');
  });
  test('explicit beat 600s, silent, is dormant', () => {
    expect(live(beat(600, SILENT, true))).toBe('dormant');
  });
  test('explicit beat 601s, silent, is lost', () => {
    expect(live(beat(601, SILENT, true))).toBe('lost');
  });
  test('explicit beat 601s + wrote 1800s is live', () => {
    expect(live(beat(601, 1800, true))).toBe('live');
  });
  test('declared cadence 900 + explicit beat 1200s is dormant', () => {
    expect(live({ ...beat(1200, SILENT, true), expect_next_within_sec: 900 })).toBe('dormant');
  });
  test('declared cadence 900 + explicit beat 1201s is lost', () => {
    expect(live({ ...beat(1201, SILENT, true), expect_next_within_sec: 900 })).toBe('lost');
  });
  test('ended_at wins over everything', () => {
    expect(live({ ...beat(601, SILENT, true), ended_at: ago(10) })).toBe('ended');
  });
  test('no timestamps at all is live', () => {
    expect(live({})).toBe('live');
  });
});
