/**
 * TASK CARD VIEW — the slim projection behind `GET /api/tasks?view=card`.
 *
 * The Punch board renders cards, not detail panels, so its column reads do not need the
 * heavy per-task bodies: `metadata.punch.walkthrough` and `metadata.descriptionHistory`
 * are the bulk of a row (the walkthrough alone can be tens of kB). The detail read
 * (`GET /api/tasks/:id`) still returns them whole.
 *
 * The omitted keys live HERE, once, as named config. The projection is plain code over
 * the already-fetched rows — no SQL changes. Anything other than the exact value `card`
 * (absent, `full`, a typo) leaves the response untouched: fail-open to today's shape.
 */

/** The `view` query value that selects the card projection. */
export const TASK_CARD_VIEW_PARAM = 'card';

/** `metadata.<key>` entries omitted from a card row. */
export const CARD_OMIT_METADATA_KEYS: readonly string[] = Object.freeze(['descriptionHistory']);

/** `metadata.punch.<key>` entries omitted from a card row. */
export const CARD_OMIT_PUNCH_KEYS: readonly string[] = Object.freeze(['walkthrough']);

export function isCardView(raw: unknown): boolean {
  return raw === TASK_CARD_VIEW_PARAM;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function omit(src: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(src)) if (!keys.includes(k)) out[k] = src[k];
  return out;
}

/** One row → its card form. Returns a new object; the input is never mutated. */
export function toCardRow<T extends { metadata?: unknown }>(row: T): T {
  if (!isPlainObject(row.metadata)) return row;
  const metadata = omit(row.metadata, CARD_OMIT_METADATA_KEYS);
  if (isPlainObject(metadata.punch)) metadata.punch = omit(metadata.punch, CARD_OMIT_PUNCH_KEYS);
  return { ...row, metadata };
}

export function toCardRows<T extends { metadata?: unknown }>(rows: readonly T[]): T[] {
  return rows.map(toCardRow);
}

/** The controller's one call: `view=card` projects the rows, any other value returns them as-is. */
export function applyTaskView<T extends { metadata?: unknown }>(rows: T[], view: unknown): T[] {
  return isCardView(view) ? toCardRows(rows) : rows;
}
