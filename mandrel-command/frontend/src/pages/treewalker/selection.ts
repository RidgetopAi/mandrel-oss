/**
 * Branch selection — one PRIMARY (the URL `anchor`, drives Why and walk back/forward) plus
 * EXTRAS (the URL `with`). Pure: the picker and the URL both go through these.
 */
export interface BranchSelection {
  anchor: string | null;
  extras: string[];
}

export const parseWith = (raw: string | null | undefined): string[] =>
  (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);

export const checkedIds = (s: BranchSelection): string[] => (s.anchor ? [s.anchor, ...s.extras] : [...s.extras]);

/** Tick or untick a row. A tick with no primary makes it the primary; at `max` a tick is refused. */
export function toggleChecked(s: BranchSelection, id: string, max: number): BranchSelection {
  if (s.anchor === id) return { anchor: s.extras[0] ?? null, extras: s.extras.slice(1) };
  if (s.extras.includes(id)) return { anchor: s.anchor, extras: s.extras.filter((x) => x !== id) };
  if (checkedIds(s).length >= max) return s;
  if (!s.anchor) return { anchor: id, extras: s.extras };
  return { anchor: s.anchor, extras: [...s.extras, id] };
}

/** Click a row's name: it becomes the primary; everything already checked stays checked. */
export function makePrimary(s: BranchSelection, id: string, max: number): BranchSelection {
  if (s.anchor === id) return s;
  const rest = checkedIds(s).filter((x) => x !== id);
  return { anchor: id, extras: rest.slice(0, Math.max(0, max - 1)) };
}
