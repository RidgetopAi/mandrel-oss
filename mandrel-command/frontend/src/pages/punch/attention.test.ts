/**
 * Attention mapping — every parked / stuck state the
 * board used to hide maps to a named "needs attention" state with a label and a reason;
 * dependency-blocked is a normal wait (not an alarm); a healthy punch maps to nothing.
 */
import { describe, it, expect } from 'vitest';
import { attentionOf, needsAttention } from './attention';
import type { Task } from '../../types/task';

const t = (over: Partial<Task> = {}): Task =>
  ({ id: 'x', title: 'g', status: 'in_progress', stage: 'verifying', tags: [], metadata: { punch: {} }, ...over }) as unknown as Task;

describe('attentionOf', () => {
  it('mergeConflict → needs attention, with the park note as the reason', () => {
    const a = attentionOf(
      t({ metadata: { punch: { mergeConflict: true, waitNote: 'WAITING ON OPERATOR: the branch conflicts with main' } } }),
    );
    expect(a?.kind).toBe('needs-attention');
    expect(a?.label).toBeTruthy();
    expect(a?.reason).toContain('WAITING ON OPERATOR');
  });

  it('waitReason (merge-conflict or any value) → needs attention', () => {
    expect(attentionOf(t({ metadata: { punch: { waitReason: 'merge-conflict' } } }))?.kind).toBe('needs-attention');
    const a = attentionOf(t({ metadata: { punch: { waitReason: 'needs a decision' } } }));
    expect(a?.kind).toBe('needs-attention');
    expect(a?.reason).toBe('needs a decision');
  });

  it.each([
    'picker:contract-defect',
    'picker:evidence-unreachable',
    'picker:not-started-repeated',
    'picker:exhausted',
    'picker:retry-rebase-conflict',
  ])('%s → needs attention with label + reason', (tag) => {
    const a = attentionOf(t({ tags: [tag] }));
    expect(a?.kind).toBe('needs-attention');
    expect(a?.code).toBe(tag);
    expect(a?.label.length).toBeGreaterThan(0);
    expect(a?.reason.length).toBeGreaterThan(0);
    expect(a?.action.length).toBeGreaterThan(0);
  });

  it('picker:dependency-blocked → blocked on dependency, NOT an alarm', () => {
    const a = attentionOf(t({ tags: ['picker:dependency-blocked'] }));
    expect(a?.kind).toBe('blocked-dependency');
    expect(a?.severity).toBe('waiting');
    expect(needsAttention(t({ tags: ['picker:dependency-blocked'] }))).toBe(false);
  });

  it('gatedUnderRedMain is informational only', () => {
    const task = t({ metadata: { punch: { gatedUnderRedMain: true } } });
    expect(attentionOf(task)?.kind).toBe('info');
    expect(needsAttention(task)).toBe(false);
  });

  it('a healthy punch → none', () => {
    expect(attentionOf(t())).toBeNull();
    expect(attentionOf(t({ tags: ['repo:x'], metadata: null }))).toBeNull();
    expect(attentionOf(t({ metadata: { punch: { mergeConflict: false } } }))).toBeNull();
  });
});

describe('park note from metadata.noteLog (where the merge actor / picker write it)', () => {
  const log = (...notes: Array<[string, string]>) =>
    notes.map(([at, note]) => ({ at, actor: 'runtime', note }));

  it('uses the NEWEST matching entry and ignores unrelated notes', () => {
    const a = attentionOf(
      t({
        metadata: {
          punch: { mergeConflict: true },
          noteLog: log(
            ['2026-11-25T08:00:00Z', 'MERGE CONFLICT: first'],
            ['2026-11-25T10:00:00Z', 'WAITING ON OPERATOR: the branch conflicts with main — rebase it'],
            ['2026-11-25T10:05:00Z', 'just a comment'],
          ),
        },
      }),
    );
    expect(a?.reason).toBe('WAITING ON OPERATOR: the branch conflicts with main — rebase it');
    expect(a?.notedAt).toBe('2026-11-25T10:00:00Z');
  });

  it.each([
    ['picker:not-started-repeated', 'NOT STARTED repeated 3x'],
    ['picker:evidence-unreachable', 'INTAKE EVIDENCE-UNREACHABLE: no url'],
    ['picker:contract-defect', 'WALKTHROUGH CONTRACT-DEFECT: bad done-when'],
  ])('%s reads its note off the log', (tag, note) => {
    const a = attentionOf(t({ tags: [tag], metadata: { punch: {}, noteLog: log(['2026-11-25T10:00:00Z', note]) } }));
    expect(a?.reason).toBe(note);
  });

  it('keeps the generic fallback when no matching note exists', () => {
    const a = attentionOf(
      t({ metadata: { punch: { mergeConflict: true }, noteLog: log(['2026-11-25T10:00:00Z', 'unrelated']) } }),
    );
    expect(a?.reason).toBe('The branch conflicts with main.');
  });
});
