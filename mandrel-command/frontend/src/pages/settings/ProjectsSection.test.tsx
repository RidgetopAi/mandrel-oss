/**
 * ProjectsSection — the default-project control also says where unbound AGENT sessions
 * land, and the indicator follows the setter. SettingsContext is mocked
 * with real state so a change through the Select re-renders the indicator.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, it, expect, vi, afterEach } from 'vitest';

const PROJECTS = [
  { id: 'p-a', name: 'daily log' },
  { id: 'p-b', name: 'matop' },
];

vi.mock('../../contexts/ProjectContext', () => ({
  useProjectContext: () => ({ allProjects: PROJECTS }),
}));

const setSpy = vi.fn();
vi.mock('../../contexts/SettingsContext', async () => {
  const R = await import('react');
  return {
    useSettings: () => {
      const [id, setId] = R.useState<string | null>('p-a');
      return {
        defaultProjectId: id,
        defaultProjectName: PROJECTS.find((p) => p.id === id)?.name ?? null,
        setDefaultProjectId: async (next: string | null) => {
          setSpy(next);
          setId(next);
        },
      };
    },
  };
});

import { ProjectsSection } from './ProjectsSection';

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const indicator = () =>
  host!.querySelector('[data-testid="default-agent-sessions-indicator"]')?.textContent;

describe('ProjectsSection — agent-session default indicator', () => {
  it('shows the default for agent sessions and updates when the default changes', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => root!.render(<ProjectsSection />));
    expect(indicator()).toBe('daily log');

    // Open the shared Select and choose matop.
    const trigger = host.querySelector('[aria-label="Default project"]') as HTMLElement;
    await act(async () => trigger.click());
    const option = Array.from(document.querySelectorAll('[role="option"]')).find(
      (el) => el.textContent === 'matop',
    ) as HTMLElement;
    expect(option).toBeTruthy();
    await act(async () => option.click());

    expect(setSpy).toHaveBeenCalledWith('p-b');
    expect(indicator()).toBe('matop');
  });
});
