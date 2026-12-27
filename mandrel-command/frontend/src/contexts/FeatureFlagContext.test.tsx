/** FeatureFlagProvider reads flags through api.meta.featureFlags (http spied; no network). */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { FeatureFlagProvider, useFeatureFlags, type FeatureFlagContextValue } from './FeatureFlagContext';
import { http } from '../api/request';

let container: HTMLDivElement;
let root: Root;
let latest: FeatureFlagContextValue;

const Probe: React.FC = () => {
  latest = useFeatureFlags();
  return null;
};

async function mount() {
  await act(async () => {
    root.render(
      <FeatureFlagProvider>
        <Probe />
      </FeatureFlagProvider>
    );
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
});

describe('FeatureFlagProvider', () => {
  test('requests GET /feature-flags and exposes the returned flags', async () => {
    const spy = vi.spyOn(http, 'get').mockResolvedValue({ flags: { beta: true } } as never);
    await mount();
    expect(spy.mock.calls[0][0]).toBe('/feature-flags');
    expect(latest.flags).toEqual({ beta: true });
    expect(latest.isEnabled('beta')).toBe(true);
    expect(latest.loading).toBe(false);
    expect(latest.error).toBeNull();
  });

  test('an invalid payload sets the error', async () => {
    vi.spyOn(http, 'get').mockResolvedValue({ nope: 1 } as never);
    await mount();
    expect(latest.error?.message).toBe('Invalid feature flag payload');
    expect(latest.loading).toBe(false);
  });
});
