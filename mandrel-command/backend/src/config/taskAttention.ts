/**
 * NEEDS-ATTENTION FILTER — the server half of the Punch List's "Needs
 * attention" board filter. A parked / stuck punch keeps its park state in `metadata.punch`
 * (merge-conflict park, `waitReason`) and in `picker:*` tags; the board has to fetch those
 * rows across the WHOLE column, not just the loaded page, so the predicate lives here.
 *
 * Mirrors `needsAttention` in `frontend/src/pages/punch/attention.ts` (park states only —
 * `picker:dependency-blocked` is a normal wait and is NOT included). The tag list and the
 * metadata keys are named config, not literals in the query.
 */

/** The `picker:*` tags that mean "parked, needs a human". */
export const ATTENTION_PICKER_TAGS: readonly string[] = Object.freeze([
  'picker:contract-defect',
  'picker:evidence-unreachable',
  'picker:not-started-repeated',
  'picker:exhausted',
  'picker:retry-rebase-conflict',
]);

/** `metadata.punch` keys that carry park state. */
export const ATTENTION_PUNCH_KEYS = Object.freeze({
  mergeConflict: 'mergeConflict',
  waitReason: 'waitReason',
});

/** Query values read as "on" for `?needs_attention=`. */
const TRUTHY = new Set(['1', 'true', 'yes']);

export function parseNeedsAttention(raw: unknown): boolean {
  return typeof raw === 'string' && TRUTHY.has(raw.trim().toLowerCase());
}

/**
 * SQL predicate (no leading AND) selecting parked / stuck rows. `tagsParam` is the
 * 1-based index of a text[] parameter holding ATTENTION_PICKER_TAGS; keys are inlined
 * from the frozen constant above, never from request input.
 */
export function needsAttentionPredicate(tagsParam: number): string {
  const punch = `t.metadata->'punch'`;
  const mc = `${punch}->>'${ATTENTION_PUNCH_KEYS.mergeConflict}'`;
  const wr = `${punch}->>'${ATTENTION_PUNCH_KEYS.waitReason}'`;
  return (
    `(t.tags && $${tagsParam}::text[]` +
    ` OR (${mc} IS NOT NULL AND ${mc} NOT IN ('', 'false'))` +
    ` OR COALESCE(btrim(${wr}), '') <> '')`
  );
}
