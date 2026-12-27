/**
 * Runtime actor link rules: the SAME frontend build renders different links
 * depending on what the instance's backend serves on GET /ui-config; a bad/failed config never
 * breaks the page.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const get = vi.fn();
vi.mock('../services/api', () => ({ default: { get: (...a: unknown[]) => get(...a) } }));

import { ActorChip } from '../pages/sessions/parts';
import { resetActorLinkRulesFetch, UI_CONFIG_PATH } from './actorLinks';

const RULE = { match: '^T-[0-9a-f-]+$', url: 'https://threads.example.test/t/{actor}' };
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  get.mockReset();
  resetActorLinkRulesFetch();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function renderWith(served: () => Promise<unknown>) {
  get.mockImplementation(served);
  await act(async () => {
    root.render(<ActorChip actor="t-01abc" declared="T-01a0-bc" />);
  });
  return container.querySelector('[data-testid="actor-link"]') as HTMLAnchorElement | null;
}

describe('runtime actor link rules (no linkRules prop)', () => {
  it('instance WITH the rule links; instance WITHOUT it shows a plain actor — same build', async () => {
    const link = await renderWith(async () => ({ data: { actorLinkRules: [RULE] } }));
    expect(get).toHaveBeenCalledWith(UI_CONFIG_PATH);
    expect(link?.getAttribute('href')).toBe('https://threads.example.test/t/T-01a0-bc');

    act(() => root.unmount());
    resetActorLinkRulesFetch();
    root = createRoot(container);
    const plain = await renderWith(async () => ({ data: { actorLinkRules: [] } }));
    expect(plain).toBeNull();
    expect(container.textContent).toContain('t-01abc');
  });

  it('a failed fetch → plain actor, page intact', async () => {
    const link = await renderWith(async () => { throw new Error('network'); });
    expect(link).toBeNull();
    expect(container.textContent).toContain('t-01abc');
  });

  it('a malformed payload (bad regex / not an array) never throws', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const link = await renderWith(async () => ({ data: { actorLinkRules: [{ match: '(', url: 'https://x.test/{actor}' }] } }));
    expect(link).toBeNull();
    act(() => root.unmount());
    resetActorLinkRulesFetch();
    root = createRoot(container);
    expect(await renderWith(async () => ({ data: { actorLinkRules: 'oops' } }))).toBeNull();
  });
});
