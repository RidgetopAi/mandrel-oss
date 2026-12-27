/** ForcePasswordChange submits through api.users.changePassword (http spied; no network). */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { message } from 'antd';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import ForcePasswordChange from './ForcePasswordChange';
import { http } from '../api/request';
import { queryKeys } from '../lib/queryKeys';

vi.mock('../contexts/AuthContext', () => ({
  useAuthContext: () => ({ user: { username: 'alice' }, logout: vi.fn() }),
}));

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

function setValue(placeholder: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function submit(current: string, next: string, confirm = next) {
  const placeholders = Array.from(container.querySelectorAll('input')).map((i) => i.placeholder);
  setValue(placeholders[0], current);
  setValue('Enter new password', next);
  setValue('Confirm new password', confirm);
  const button = Array.from(container.querySelectorAll('button')).find((b) =>
    b.textContent?.includes('Update Password')
  )!;
  await act(async () => {
    button.click();
    await new Promise((r) => setTimeout(r, 50));
  });
}

beforeEach(() => {
  // antd's grid breakpoints read matchMedia, which jsdom does not implement.
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
    onchange: null,
  })) as unknown as typeof window.matchMedia;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  queryClient = new QueryClient();
  root = createRoot(container);
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <ForcePasswordChange />
      </QueryClientProvider>
    );
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe('ForcePasswordChange', () => {
  test('posts { currentPassword, newPassword }, welcomes, and invalidates the profile key', async () => {
    const post = vi.spyOn(http, 'post').mockResolvedValue({ success: true } as never);
    const success = vi.spyOn(message, 'success').mockImplementation((() => undefined) as never);
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    await submit('Old-pass-1', 'New-pass-2!');
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toBe('/users/change-password');
    expect(post.mock.calls[0][1]).toEqual({ currentPassword: 'Old-pass-1', newPassword: 'New-pass-2!' });
    expect(success).toHaveBeenCalledWith('Password updated. Welcome!');
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.auth.profile() });
  });

  test("shows the server's policy list from the rejection's details.details", async () => {
    vi.spyOn(http, 'post').mockRejectedValue({
      message: 'Bad password',
      status: 400,
      details: { success: false, details: ['a', 'b'] },
    });
    const error = vi.spyOn(message, 'error').mockImplementation((() => undefined) as never);
    await submit('Old-pass-1', 'New-pass-2!');
    expect(error).toHaveBeenCalledWith('Password requirements not met: a; b', 6);
  });

  test('refuses a mismatched confirmation without sending a request', async () => {
    const post = vi.spyOn(http, 'post');
    const error = vi.spyOn(message, 'error').mockImplementation((() => undefined) as never);
    await submit('Old-pass-1', 'New-pass-2!', 'Different-3!');
    expect(post).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith('New passwords do not match');
  });
});
