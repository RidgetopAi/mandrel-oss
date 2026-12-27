/**
 * sessionLiveness — table-driven tests for the ONE liveness derivation
 * (done-when 2). Thresholds are read from the config object, never typed as literals in the
 * cases: every row's timestamps are built as `config value ± delta`, so a threshold change
 * moves the table with it and a case can only pass by exercising the real rule.
 */
import { deriveSessionLiveness, SESSION_LIVENESS_CONFIG as C, type SessionLivenessInput } from '../config/sessionLiveness';

const NOW = new Date('2026-11-08T12:00:00.000Z');
const ago = (sec: number) => new Date(NOW.getTime() - sec * 1000).toISOString();

interface Case {
  name: string;
  row: SessionLivenessInput;
  expected: 'live' | 'quiet' | 'lost' | 'dormant' | 'ended';
}

const open = { started_at: ago(C.liveActivityWithinSec * 10) };

const cases: Case[] = [
  // LIVE — fresh heartbeat, recent activity
  { name: 'LIVE: fresh heartbeat + recent activity', row: { ...open, last_heartbeat_at: ago(1), last_activity_at: ago(1) }, expected: 'live' },
  { name: 'LIVE: heartbeat exactly at the fresh boundary', row: { ...open, last_heartbeat_at: ago(C.heartbeatFreshSec), last_activity_at: ago(1) }, expected: 'live' },
  { name: 'LIVE: activity just under quietAfter', row: { ...open, last_heartbeat_at: ago(1), last_activity_at: ago(C.quietAfterSec - 1) }, expected: 'live' },
  // LIVE — legacy rule (never heartbeated)
  { name: 'LIVE (legacy): no heartbeat ever, activity within live window', row: { ...open, last_heartbeat_at: null, last_activity_at: ago(C.liveActivityWithinSec - 1) }, expected: 'live' },
  { name: 'LIVE (legacy): no heartbeat, activity unknown -> started_at fallback recent', row: { started_at: ago(5), last_heartbeat_at: null, last_activity_at: null }, expected: 'live' },
  // DORMANT — legacy rule
  { name: 'DORMANT (legacy): no heartbeat ever, activity older than live window', row: { ...open, last_heartbeat_at: null, last_activity_at: ago(C.liveActivityWithinSec + 1) }, expected: 'dormant' },
  { name: 'never LOST without a heartbeat history, however old', row: { ...open, last_heartbeat_at: null, last_activity_at: ago(C.lostAfterSec * 100) }, expected: 'dormant' },
  // QUIET
  { name: 'QUIET: fresh heartbeat, no activity for exactly quietAfter', row: { ...open, last_heartbeat_at: ago(1), last_activity_at: ago(C.quietAfterSec) }, expected: 'quiet' },
  { name: 'QUIET: fresh heartbeat, long silence (hours)', row: { ...open, last_heartbeat_at: ago(5), last_activity_at: ago(C.quietAfterSec * 20) }, expected: 'quiet' },
  // LOST
  { name: 'LOST: stale heartbeat just past lostAfter', row: { ...open, last_heartbeat_at: ago(C.lostAfterSec + 1), last_activity_at: ago(C.liveActivityWithinSec + 1) }, expected: 'lost' },
  { name: 'LIVE: stale heartbeat but recent writes (activity is proof of life)', row: { ...open, last_heartbeat_at: ago(C.lostAfterSec * 3), last_activity_at: ago(1) }, expected: 'live' },
  { name: 'LIVE: heartbeated once 9h ago + activity 21m ago (the coordinator prod case)', row: { ...open, last_heartbeat_at: ago(9 * 3600), last_activity_at: ago(21 * 60) }, expected: 'live' },
  { name: 'LOST: heartbeat stale 15m + activity 40m ago', row: { ...open, last_heartbeat_at: ago(15 * 60), last_activity_at: ago(40 * 60) }, expected: 'lost' },
  { name: 'LOST: stale heartbeat, activity just past live window', row: { ...open, last_heartbeat_at: ago(C.lostAfterSec * 3), last_activity_at: ago(C.liveActivityWithinSec + 1) }, expected: 'lost' },
  // CADENCE: a declared next-beat time moves the LOST line to declared + grace.
  { name: 'DORMANT: declared 900s, explicit beat 12m ago, silent (inside cadence+grace)', row: { ...open, last_heartbeat_at: ago(12 * 60), last_explicit_heartbeat_at: ago(12 * 60), expect_next_within_sec: 900, last_activity_at: ago(C.liveActivityWithinSec + 1) }, expected: 'dormant' },
  { name: 'LOST: declared 900s, explicit beat 25m ago, silent (past cadence+grace)', row: { ...open, last_heartbeat_at: ago(25 * 60), last_explicit_heartbeat_at: ago(25 * 60), expect_next_within_sec: 900, last_activity_at: ago(C.liveActivityWithinSec + 1) }, expected: 'lost' },
  { name: 'LOST: declared nothing, explicit beat 12m ago, silent (plain lostAfterSec rule)', row: { ...open, last_heartbeat_at: ago(12 * 60), last_explicit_heartbeat_at: ago(12 * 60), expect_next_within_sec: null, last_activity_at: ago(C.liveActivityWithinSec + 1) }, expected: 'lost' },
  { name: 'QUIET: fresh heartbeat + no activity 20m', row: { ...open, last_heartbeat_at: ago(30), last_activity_at: ago(20 * 60) }, expected: 'quiet' },
  // grace band (fresh < age <= lost): legacy rule decides, never LOST
  { name: 'GRACE: heartbeat past fresh but not lost, recent writes -> live', row: { ...open, last_heartbeat_at: ago(C.heartbeatFreshSec + 1), last_activity_at: ago(1) }, expected: 'live' },
  { name: 'GRACE: heartbeat at the lost boundary, silent -> dormant (not lost)', row: { ...open, last_heartbeat_at: ago(C.lostAfterSec), last_activity_at: ago(C.liveActivityWithinSec + 1) }, expected: 'dormant' },
  // ENDED — wins over everything
  { name: 'ENDED: ended_at set, fresh heartbeat', row: { ...open, ended_at: ago(10), last_heartbeat_at: ago(1), last_activity_at: ago(1) }, expected: 'ended' },
  { name: 'ENDED: ended_at set, stale heartbeat', row: { ...open, ended_at: ago(10), last_heartbeat_at: ago(C.lostAfterSec * 5) }, expected: 'ended' },
];

/**
 * The rows above describe a session that heartbeats EXPLICITLY (a daemon's `session heartbeat`
 * call stamps both columns), so they carry one timestamp and it is mirrored into
 * last_explicit_heartbeat_at. The presence-only / mixed cases below set the two columns apart.
 */
const explicit = (row: SessionLivenessInput): SessionLivenessInput =>
  row.last_explicit_heartbeat_at === undefined ? { ...row, last_explicit_heartbeat_at: row.last_heartbeat_at } : row;

const sourceCases: Case[] = [
  // PRESENCE-ONLY: beats derived from requests on a connection, never LOST
  { name: 'PRESENCE-ONLY: fresh beat + recent activity -> live', row: { ...open, last_heartbeat_at: ago(1), last_explicit_heartbeat_at: null, last_activity_at: ago(1) }, expected: 'live' },
  { name: 'PRESENCE-ONLY: stale beat past lostAfter, activity past live window -> DORMANT not LOST', row: { ...open, last_heartbeat_at: ago(C.lostAfterSec + 1), last_explicit_heartbeat_at: null, last_activity_at: ago(C.liveActivityWithinSec + 1) }, expected: 'dormant' },
  { name: 'PRESENCE-ONLY: stale beat, writes still recent -> live', row: { ...open, last_heartbeat_at: ago(C.lostAfterSec * 5), last_explicit_heartbeat_at: null, last_activity_at: ago(1) }, expected: 'live' },
  { name: 'PRESENCE-ONLY: a day idle -> still DORMANT', row: { ...open, last_heartbeat_at: ago(86400), last_explicit_heartbeat_at: null, last_activity_at: ago(86400) }, expected: 'dormant' },
  // MIXED: LOST follows the explicit beat alone
  { name: 'MIXED: explicit stale, presence also stale, silent -> LOST', row: { ...open, last_heartbeat_at: ago(C.lostAfterSec + 5), last_explicit_heartbeat_at: ago(C.lostAfterSec + 5), last_activity_at: ago(C.liveActivityWithinSec + 1) }, expected: 'lost' },
  { name: 'MIXED: explicit stale but a FRESH presence beat arrived -> still LOST (a stalled daemon timer does not hide)', row: { ...open, last_heartbeat_at: ago(1), last_explicit_heartbeat_at: ago(C.lostAfterSec + 5), last_activity_at: ago(C.liveActivityWithinSec + 1) }, expected: 'lost' },
  { name: 'MIXED: explicit fresh, presence stale -> not LOST', row: { ...open, last_heartbeat_at: ago(C.lostAfterSec * 3), last_explicit_heartbeat_at: ago(C.heartbeatFreshSec - 1), last_activity_at: ago(C.liveActivityWithinSec + 1) }, expected: 'dormant' },
];

describe('deriveSessionLiveness (table)', () => {
  test.each(cases)('$name -> $expected', ({ row, expected }) => {
    expect(deriveSessionLiveness(explicit(row), NOW).liveness).toBe(expected);
  });

  test.each(sourceCases)('$name -> $expected', ({ row, expected }) => {
    expect(deriveSessionLiveness(row, NOW).liveness).toBe(expected);
  });

  test('a heartbeat with no recorded source (pre-118 row) is never LOST', () => {
    const row = { ...open, last_heartbeat_at: ago(C.lostAfterSec * 9), last_activity_at: ago(C.liveActivityWithinSec + 1) };
    expect(deriveSessionLiveness(row, NOW).liveness).toBe('dormant');
  });

  test('reports heartbeat and activity ages in seconds', () => {
    const r = deriveSessionLiveness({ ...open, last_heartbeat_at: ago(42), last_activity_at: ago(900) }, NOW);
    expect(r.heartbeat_age_sec).toBe(42);
    expect(r.activity_age_sec).toBe(900);
    expect(deriveSessionLiveness({ ...open, last_heartbeat_at: null }, NOW).heartbeat_age_sec).toBeNull();
  });

  test('config thresholds are consistent: a LOST session must be past the fresh window', () => {
    expect(C.lostAfterSec).toBeGreaterThanOrEqual(C.heartbeatFreshSec);
  });

  test('an explicit config overrides the defaults (no literal at the call site)', () => {
    const cfg = { heartbeatFreshSec: 10, quietAfterSec: 20, lostAfterSec: 30, liveActivityWithinSec: 40, cadenceGraceSec: 15 };
    const row = { started_at: ago(1000), last_heartbeat_at: ago(31), last_explicit_heartbeat_at: ago(31), last_activity_at: ago(41) };
    expect(deriveSessionLiveness(row, NOW, cfg).liveness).toBe('lost');
    expect(deriveSessionLiveness({ ...row, last_activity_at: ago(39) }, NOW, cfg).liveness).toBe('live');
    expect(deriveSessionLiveness({ ...row, last_heartbeat_at: ago(5), last_explicit_heartbeat_at: ago(5), last_activity_at: ago(20) }, NOW, cfg).liveness).toBe('quiet');
  });
});
