/**
 * navLinks reads its short-id floor through @mandrel/contracts shortIdFloorFromEnv: a zero,
 * negative, fractional or non-numeric VITE_NAV_SHORT_ID_MIN_LENGTH gives the shared default.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { SHORT_ID_MIN_LENGTH } from '@mandrel/contracts';

async function floorUnder(value: string): Promise<number> {
  vi.stubEnv('VITE_NAV_SHORT_ID_MIN_LENGTH', value);
  vi.resetModules();
  const { navLinksConfig } = await import('./navLinks');
  return navLinksConfig.shortIdMinLength;
}

describe('navLinks shortIdMinLength env floor', () => {
  beforeEach(() => {
    vi.resetModules();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each(['0', '-1', '6.5', '12abc', 'abc'])('%p gives SHORT_ID_MIN_LENGTH', async (value) => {
    expect(await floorUnder(value)).toBe(SHORT_ID_MIN_LENGTH);
  });

  it.each([
    ['6', 6],
    ['12', 12],
  ])('%p is honoured', async (value, expected) => {
    expect(await floorUnder(value)).toBe(expected);
  });
});
