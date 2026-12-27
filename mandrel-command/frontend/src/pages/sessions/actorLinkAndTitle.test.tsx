/**
 * Sessions card: title-first layout + rule-driven actor links.
 * Vendor-shaped URLs appear ONLY in this fixture; product code carries none.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('./hooks', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('./hooks');
  return {
    ...actual,
    useSessionDetail: () => ({ data: undefined, isLoading: false, error: null }),
  };
});
// Runtime rules come from GET /ui-config; no network in this file.
vi.mock('../../services/api', () => ({ default: { get: () => Promise.resolve({ data: { actorLinkRules: [] } }) } }));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));

import StreamCard from './StreamCard';
import { ActorChip } from './parts';
import type { SessionListRow } from './hooks';
import { parseActorLinkRules } from '../../config/actorLinks';

const RULES = parseActorLinkRules(
  JSON.stringify([{ match: '^T-[0-9a-f-]+$', url: 'https://threads.example.test/t/{actor}' }]),
);

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const now = new Date().toISOString();
const ROW: SessionListRow = {
  id: '22222222-2222-4222-8222-222222222222',
  project_name: 'proj',
  title: 'Puck · Builder',
  actor: 't-01abc',
  actor_declared: 'T-01AbC',
  started_at: now,
  last_activity_at: now,
};

function renderCard(row: SessionListRow) {
  act(() => root.render(<StreamCard row={row} status="live" />));
}
function renderChip(props: React.ComponentProps<typeof ActorChip>) {
  act(() => root.render(<ActorChip {...props} />));
}

describe('title-first card', () => {
  it('a titled card leads with the title; the actor sits beneath it as secondary text', () => {
    renderCard(ROW);
    const title = container.querySelector('[data-testid="card-title"]');
    expect(title?.textContent).toBe('Puck · Builder');
    const block = title!.parentElement!;
    // actor chip is a sibling AFTER the title inside the same block
    expect(block.children[0]).toBe(title);
    expect(block.children[1].textContent).toBe('t-01abc');
    expect(block.children[1].className).toMatch(/actorChipSecondary/);
  });

  it('an untitled card keeps today\'s layout (actor chip primary, fallback title faint, no title block)', () => {
    renderCard({ ...ROW, title: undefined });
    expect(container.querySelector('[data-testid="card-title"]')).toBeNull();
    const text = container.textContent ?? '';
    expect(text).toContain('t-01abc');
    expect(text).toContain('Session 22222222');
    expect(text.indexOf('t-01abc')).toBeLessThan(text.indexOf('Session 22222222'));
  });
});

describe('actor link rules', () => {
  it('no rules → plain text, no link', () => {
    renderChip({ actor: 't-01abc', declared: 'T-01AbC', linkRules: [] });
    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toBe('t-01abc');
  });

  it('matching rule → new-tab, noopener link built from the DECLARED (original-case) actor', () => {
    renderChip({ actor: 't-01abc', declared: 'T-01a0-bc', linkRules: RULES });
    const a = container.querySelector('a')!;
    expect(a.getAttribute('href')).toBe('https://threads.example.test/t/T-01a0-bc');
    expect(a.getAttribute('target')).toBe('_blank');
    expect(a.getAttribute('rel')).toContain('noopener');
  });

  it('case: link contains the declared case, never the lowercased key', () => {
    renderChip({ actor: 't-01abc', declared: 'T-01AbC', linkRules: parseActorLinkRules(
      JSON.stringify([{ match: '^T-', url: 'https://threads.example.test/t/{actor}' }])) });
    const href = container.querySelector('a')!.getAttribute('href')!;
    expect(href).toContain('T-01AbC');
    expect(href).not.toContain('t-01abc');
  });

  it('non-matching actor stays plain text', () => {
    renderChip({ actor: 'coordinator', declared: null, linkRules: RULES });
    expect(container.querySelector('a')).toBeNull();
  });

  it('a template value is URL-encoded', () => {
    renderChip({ actor: 'a-b', declared: 'A b/c', linkRules: parseActorLinkRules(
      JSON.stringify([{ match: '.*', url: 'https://threads.example.test/t/{actor}' }])) });
    expect(container.querySelector('a')!.getAttribute('href')).toBe('https://threads.example.test/t/A%20b%2Fc');
  });

  it('with the deployment default (no ACTOR_LINK_RULES served) a whole card renders no link', () => {
    // Actor deliberately matches the canonical thread-id shape (^T-[0-9a-f-]+$) so a hard-coded
    // vendor rule in product code would render a link here and turn this RED.
    renderCard({ ...ROW, actor: 't-01a0-bc', actor_declared: 'T-01a0-bc' });
    expect(container.querySelector('a')).toBeNull();
  });
});
