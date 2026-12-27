/**
 * Attention mapping — the ONE place a punch's parked / stuck state is interpreted. Every
 * such state is stored where the board does not otherwise render it (metadata.punch
 * park fields and `picker:*` task tags); this pure function turns them into a named
 * state (kind → label, severity, one-line reason, what to do) that the card badge, the
 * detail banner and the "Needs attention" filter all read — nothing recomputes it.
 *
 * Precedence (an alarm always beats a normal wait): merge-conflict park → picker park
 * tags → generic human wait (`waitReason`) → dependency-blocked (normal waiting, NOT an
 * alarm) → gated under a RED main (informational). Healthy → null.
 */
import type { Task, PunchMeta, TaskNoteEntry } from '../../types/task';
import { ATTENTION_CONFIG, PICKER_PARK_COPY } from './config';
import { punchOf } from './stage';

export type AttentionKind = 'needs-attention' | 'blocked-dependency' | 'info';
export type AttentionSeverity = 'alarm' | 'waiting' | 'info';

export interface Attention {
  kind: AttentionKind;
  severity: AttentionSeverity;
  /** Machine code: 'merge-conflict' | 'wait:<reason>' | the picker tag | 'gated-under-red-main'. */
  code: string;
  label: string;
  /** One line: why — the latest park note when the actor wrote one. */
  reason: string;
  /** What to do about it. */
  action: string;
  /** ISO time the park note was written, when recorded. */
  notedAt?: string;
}

const nonEmpty = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;

interface ParkNote {
  text: string;
  at?: string;
}

/** The newest `noteLog` entry whose text starts with a park prefix (merge actor / picker). */
function noteLogParkNote(task: Pick<Task, 'metadata'>): ParkNote | undefined {
  const log = task.metadata?.noteLog;
  if (!Array.isArray(log)) return undefined;
  const prefixes = ATTENTION_CONFIG.parkNotePrefixes.map((p) => p.toLowerCase());
  let best: ParkNote | undefined;
  log.forEach((entry: TaskNoteEntry | null) => {
    const text = nonEmpty(entry?.note);
    if (!text || !prefixes.some((p) => text.toLowerCase().startsWith(p))) return;
    const at = nonEmpty(entry?.at);
    // Appended in order, so the later entry wins unless it is explicitly dated earlier.
    if (best?.at && at && at < best.at) return;
    best = { text, at };
  });
  return best;
}

/**
 * The latest park note: the newest matching `noteLog` entry (where the merge actor and
 * picker really write it), else an explicit `waitNote`, else a note carried by
 * `mergeConflict`.
 */
function parkNote(task: Pick<Task, 'metadata'>, punch: PunchMeta): ParkNote | undefined {
  const logged = noteLogParkNote(task);
  if (logged) return logged;
  const direct = nonEmpty(punch.waitNote);
  if (direct) return { text: direct, at: nonEmpty(punch.waitNotedAt) };
  const mc = punch.mergeConflict;
  const text =
    typeof mc === 'string'
      ? nonEmpty(mc)
      : mc && typeof mc === 'object'
        ? nonEmpty(mc.note) ?? nonEmpty(mc.reason) ?? nonEmpty(mc.message)
        : undefined;
  return text ? { text, at: nonEmpty(punch.waitNotedAt) } : undefined;
}

const isSet = (v: unknown): boolean => v != null && v !== false && v !== '';

export function attentionOf(task: Pick<Task, 'tags' | 'metadata'>): Attention | null {
  const punch = punchOf(task);
  const tags = task.tags ?? [];
  const parked = parkNote(task, punch);
  const note = parked?.text;
  const notedAt = parked?.at ?? nonEmpty(punch.waitNotedAt);
  const waitReason = nonEmpty(punch.waitReason);

  if (isSet(punch.mergeConflict) || waitReason === ATTENTION_CONFIG.mergeConflictWaitReason) {
    return {
      kind: 'needs-attention',
      severity: 'alarm',
      code: 'merge-conflict',
      label: 'Merge conflict',
      reason: note ?? 'The branch conflicts with main.',
      action: 'Rebase the branch onto main, then re-ready it.',
      notedAt,
    };
  }

  const pickerTag = tags.find((t) => Object.prototype.hasOwnProperty.call(PICKER_PARK_COPY, t));
  if (pickerTag) {
    const copy = PICKER_PARK_COPY[pickerTag];
    return {
      kind: 'needs-attention',
      severity: 'alarm',
      code: pickerTag,
      label: copy.label,
      reason: note ?? copy.reason,
      action: copy.action,
      notedAt,
    };
  }

  if (waitReason) {
    return {
      kind: 'needs-attention',
      severity: 'alarm',
      code: `wait:${waitReason}`,
      label: 'Waiting on a human',
      reason: note ?? waitReason,
      action: 'Answer what the actor is waiting on.',
      notedAt,
    };
  }

  if (tags.includes(ATTENTION_CONFIG.dependencyBlockedTag)) {
    return {
      kind: 'blocked-dependency',
      severity: 'waiting',
      code: ATTENTION_CONFIG.dependencyBlockedTag,
      label: ATTENTION_CONFIG.badgeBlockedOnDependency,
      reason: 'Waiting for a dependency to land — normal, no action needed.',
      action: 'None; it proceeds when its dependencies are done.',
    };
  }

  if (isSet(punch.gatedUnderRedMain)) {
    return {
      kind: 'info',
      severity: 'info',
      code: 'gated-under-red-main',
      label: ATTENTION_CONFIG.badgeGated,
      reason: nonEmpty(punch.gatedUnderRedMain) ?? 'Held while main is RED.',
      action: 'None; it proceeds once main is green.',
    };
  }

  return null;
}

/** The "Needs attention" filter predicate: parked/stuck only — a normal wait is not one. */
export function needsAttention(task: Pick<Task, 'tags' | 'metadata'>): boolean {
  return attentionOf(task)?.kind === 'needs-attention';
}
