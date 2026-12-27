/**
 * The Sessions screens word the liveness rule with millisecond thresholds. They are pinned here
 * as literals so a change to the shared defaults surfaces as a failing test, not a silent drift.
 */
import { describe, expect, test } from 'vitest';
import { SESSIONS_CONFIG } from './config';
import { SESSION_DETAIL_CONFIG } from '../sessionDetail/config';

describe('Sessions liveness thresholds (ms)', () => {
  test('list: live window, fresh heartbeat, lost-after', () => {
    expect(SESSIONS_CONFIG.liveWithinMs).toBe(1800000);
    expect(SESSIONS_CONFIG.heartbeatFreshMs).toBe(180000);
    expect(SESSIONS_CONFIG.lostAfterMs).toBe(600000);
  });
  test('detail: live window', () => {
    expect(SESSION_DETAIL_CONFIG.liveWithinMs).toBe(1800000);
  });
});
