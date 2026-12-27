/**
 * callSummary partial window: graceful stop writes the partial window as ONE
 * final `call-summary` line (partial true, windowStart, windowEnd); the hourly cadence is unchanged.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { logger } from '../utils/logger.js';
import {
  recordCall,
  recordScopeRefusal,
  startCallSummary,
  stopCallSummary,
} from '../identity/callSummary.js';
import { CALL_SUMMARY_INTERVAL_MS, CALL_SUMMARY_LOG_MESSAGE } from '../config/callContextConfig.js';

const T0 = new Date('2026-01-01T00:00:00.000Z');
const MIN = 60_000;

const shape = {
  entry: 'http',
  credential: 'bearer',
  principal: 'resolved',
  identified: true,
  explicitProject: false,
  effect: 'read',
} as never;

let infoSpy: ReturnType<typeof vi.spyOn>;
const lines = () =>
  infoSpy.mock.calls
    .filter((c) => c[0] === CALL_SUMMARY_LOG_MESSAGE)
    .map((c) => (c[1] as { metadata: Record<string, any> }).metadata);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
});

afterEach(() => {
  stopCallSummary(); // reset module state between tests
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('callSummary partial window', () => {
  test('(a) stop mid-window writes exactly one partial line; a second stop adds none', () => {
    startCallSummary();
    vi.advanceTimersByTime(25 * MIN);
    recordCall(shape);
    recordCall(shape);
    recordScopeRefusal();
    stopCallSummary();

    const out = lines();
    expect(out).toHaveLength(1);
    expect(out[0].partial).toBe(true);
    expect(out[0].calls).toBe(2);
    expect(out[0].scope.refusals).toBe(1);
    expect(out[0].intervalMs).toBe(CALL_SUMMARY_INTERVAL_MS);
    expect(out[0].windowStart).toBe(T0.toISOString());
    expect(out[0].windowEnd).toBe(new Date(T0.getTime() + 25 * MIN).toISOString());

    stopCallSummary();
    expect(lines()).toHaveLength(1);
  });

  test('stop when never started writes nothing', () => {
    stopCallSummary();
    expect(lines()).toHaveLength(0);
  });

  test('(b) hourly line is partial false; empty stop window still writes its line', () => {
    startCallSummary();
    recordCall(shape);
    vi.advanceTimersByTime(CALL_SUMMARY_INTERVAL_MS);
    expect(lines()).toHaveLength(1);
    expect(lines()[0].partial).toBe(false);
    expect(lines()[0].calls).toBe(1);

    stopCallSummary();
    const out = lines();
    expect(out).toHaveLength(2);
    expect(out[1].partial).toBe(true);
    expect(out[1].calls).toBe(0);
    expect(out[1].cells).toEqual([]);
    expect(out[1].scope.refusals).toBe(0);
    // the partial window starts where the hourly window ended
    expect(out[1].windowStart).toBe(out[0].windowEnd);
  });

  test('(c) hourly cadence unchanged', () => {
    startCallSummary();
    vi.advanceTimersByTime(3 * CALL_SUMMARY_INTERVAL_MS - 1);
    expect(lines()).toHaveLength(2);
    expect(lines().every((l) => l.partial === false)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(lines()).toHaveLength(3);
    expect(lines()[2].partial).toBe(false);
  });
});
