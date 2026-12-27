/** ThemeProvider reads the stored theme through api.auth.profile (http spied; no network). */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ThemeProvider } from './ThemeContext';
import { http } from '../api/request';

let container: HTMLDivElement;
let root: Root;

async function mount() {
  await act(async () => {
    root.render(
      <ThemeProvider>
        <div>child</div>
      </ThemeProvider>
    );
  });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('ThemeProvider', () => {
  test('with a stored token, reads the theme via /auth/profile and applies it', async () => {
    localStorage.setItem('aidis_token', 'tok');
    const spy = vi
      .spyOn(http, 'get')
      .mockResolvedValue({ success: true, data: { user: { id: 'u1', theme: 'light' } } } as never);
    await mount();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toBe('/auth/profile');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(container.textContent).toContain('child');
  });

  test('with no token, sends no request and still initializes', async () => {
    const spy = vi.spyOn(http, 'get');
    await mount();
    expect(spy).not.toHaveBeenCalled();
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(container.textContent).toContain('child');
  });

  test('a profile failure leaves the stored theme and still initializes', async () => {
    localStorage.setItem('aidis_token', 'tok');
    localStorage.setItem('app_theme', 'light');
    vi.spyOn(http, 'get').mockRejectedValue({ message: 'down', status: 500 });
    await mount();
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(container.textContent).toContain('child');
  });
});
