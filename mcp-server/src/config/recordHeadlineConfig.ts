/**
 * RECORD HEADLINE — the ONE definition of "a record rendered as a single line"
 *.
 *
 * THE DEFECT THIS FILE EXISTS TO CLOSE. A context has no title column, so every surface
 * that must show one line per record derives it from the body. Before this file there were
 * FIVE independent spellings of that derivation — `left(x.content, 60)` inside the lexical
 * SQL, `content.substring(0, 60)` in smart_search, an 80-char slice in recall_thread, a
 * 60-char slice in the branch-membership headline, and a 140-char `CONTEXT_TITLE_PREVIEW_CHARS`
 * duplicated across two mandrel-command services. Five numbers, none of them derived from
 * anything, and one of them living in SQL where nothing could compare it to the others.
 *
 * It mattered because our records LEAD WITH THEIR TYPE AND THEIR IDENTIFIERS and put the
 * substance after. A 60-char cut lands exactly where the substance starts, so the reader
 * gets the half that says WHICH record and loses the half that says WHAT HAPPENED:
 *
 *   ERROR: DEFECT CLASS: "authenticated" is not "authorized to change ident...
 *
 * ─────────────────────────────────────────────────────────────────────────────────────────
 * HOW `maxChars` WAS CHOSEN — MEASURED, not picked.
 * ─────────────────────────────────────────────────────────────────────────────────────────
 * Instrument: prod `mandrel` DB, 2026-08-27, 10,999 live contexts (`archived_at IS NULL`).
 * For each record we took the HEADLINE UNIT — the rendered `TYPE: ` prefix plus the leading
 * text of the first content line up to its first sentence terminator — and asked what
 * fraction of records keep that whole unit under a given budget:
 *
 *     budget   60     80     120    140    160    180    200    240
 *     kept    36.1%  68.9%  89.9%  92.5%  94.2%  95.3%  96.1%  97.7%
 *
 * The two 60s were losing the first sentence of TWO RECORDS IN THREE. The curve's knee is
 * at ~160-180: each further 20 characters past 180 buys under one point. 180 also clears
 * the sibling measurement on an earlier task (real dead-end headlines run ~141 chars median)
 * with ~39 characters of margin, so a MEDIAN headline of the class this was reported
 * against now survives whole rather than being cut at its midpoint.
 *
 * Per context_type at 180 (same query, grouped): completion 96.7% · handoff 99.3% ·
 * error 98.2% · milestone 99.1% · reflections 97.5% · lessons 99.2% · code 100% ·
 * planning 89.6% · discussion 85.2%. The two laggards are long unpunctuated prose dumps,
 * which no flat budget fixes and which the word-boundary rule below at least keeps readable.
 *
 * ─────────────────────────────────────────────────────────────────────────────────────────
 * WHY THE CLIP IS CONTENT-AWARE AND NOT A FLAT `slice`.
 * ─────────────────────────────────────────────────────────────────────────────────────────
 * A flat slice cuts mid-word ~85% of the time and mid-sentence always. Two cheap rules
 * recover most of the loss: prefer to end on a SENTENCE terminator if one falls inside the
 * budget (the reader gets a complete thought), otherwise end on a WORD boundary. Both are
 * strictly inside the same budget, so this costs nothing in tokens.
 *
 * ─────────────────────────────────────────────────────────────────────────────────────────
 * WHY THERE IS NO SQL COPY ANY MORE.
 * ─────────────────────────────────────────────────────────────────────────────────────────
 * The old lexical-search title was built in SQL, which made it the copy most likely to
 * drift silently — nothing in the TypeScript world could even read it. Rather than render
 * this algorithm into a second dialect and then guard the two against each other, the SQL
 * arm now emits NO title for contexts and `services/lexicalSearch.ts` derives it here, from
 * the `summary` column it was already selecting (`x.content`). Deleting a copy beats
 * reconciling one; there is no cross-dialect regex to keep honest and no extra bytes on the
 * wire.
 *
 * ─────────────────────────────────────────────────────────────────────────────────────────
 * WHERE THE ALGORITHM LIVES.
 * ─────────────────────────────────────────────────────────────────────────────────────────
 * The algorithm and its tunables are declared once in `@mandrel/contracts`
 * (`packages/contracts/src/recordHeadline.ts`: `RECORD_HEADLINE_DEFAULTS`,
 * `deriveRecordHeadline`). This file keeps the environment read and the module-load floor
 * guard, builds `RECORD_HEADLINE_CONFIG` over the contracts defaults, and re-exports a
 * `deriveRecordHeadline` bound to it so its importers do not change. The Command backend
 * (`services/recordTitle.ts`) builds its own config over the same defaults and calls the
 * same function; there is no mirror and no drift test any more.
 */

import {
  RECORD_HEADLINE_DEFAULTS,
  deriveRecordHeadline as contractsDeriveRecordHeadline,
} from '@mandrel/contracts';
import type { RecordHeadlineConfig } from '@mandrel/contracts';

/** Read a positive-integer env var, falling back to `fallback` on missing/garbage. */
function envInt(name: string, fallback: number): number {
  const raw = process.env[name]; // env-read: via-callers
  if (raw === undefined || raw === '') return fallback;
  const v = Number(raw);
  return Number.isInteger(v) && v > 0 ? v : fallback;
}

/**
 * THE BUDGET, in characters, for a rendered one-line headline INCLUDING any type prefix
 * and including the ellipsis. See the measurement block above for how 180 was chosen.
 * env: MANDREL_RECORD_HEADLINE_MAX_CHARS
 */
const HEADLINE_MAX_CHARS_DEFAULT = RECORD_HEADLINE_DEFAULTS.maxChars;

/**
 * The floor below which a headline stops being a headline. Two jobs. (1) A caller passing a
 * prefix longer than the budget must not get a negative slice length — the budget clamps
 * here instead. (2) It bounds the env knob: a misconfigured `…MAX_CHARS=5` would silently
 * turn every search result into a stub, which reads as a data problem, not a config one.
 */
const HEADLINE_MIN_CHARS = RECORD_HEADLINE_DEFAULTS.minChars;

const maxChars = envInt('MANDREL_RECORD_HEADLINE_MAX_CHARS', HEADLINE_MAX_CHARS_DEFAULT);

// GUARD THE GUARD (C3 / a past incident — a config knob is an attack surface on its own feature).
// Fail CLOSED at module load rather than at some future unreadable search result.
if (maxChars < HEADLINE_MIN_CHARS) {
  throw new Error(
    `MANDREL_RECORD_HEADLINE_MAX_CHARS=${maxChars} is below the floor ${HEADLINE_MIN_CHARS}. ` +
      'Below it a headline can no longer carry the "what happened" half it exists to carry. ' +
      'See config/recordHeadlineConfig.ts for the measurements behind the default.',
  );
}

export const RECORD_HEADLINE_CONFIG: RecordHeadlineConfig = Object.freeze({
  ...RECORD_HEADLINE_DEFAULTS,
  /** See HEADLINE_MAX_CHARS_DEFAULT. Whole rendered line, prefix and ellipsis included. */
  maxChars,
});

/**
 * THE ONE ALGORITHM (declared in `@mandrel/contracts`), bound to this package's config.
 * `prefix` is charged against the same budget. Returns `null` for content with no non-empty
 * line — an ABSENT headline. See `packages/contracts/src/recordHeadline.ts`.
 */
export function deriveRecordHeadline(
  content: string | null | undefined,
  prefix = '',
): string | null {
  return contractsDeriveRecordHeadline(content, { prefix }, RECORD_HEADLINE_CONFIG);
}

/**
 * The type-prefixed form the search surfaces render (`ERROR: …`, `COMPLETION: …`).
 * Kept here rather than at each call site so the prefix, the separator and the budget
 * accounting are all one decision.
 */
export function deriveTypedRecordHeadline(
  contextType: string | null | undefined,
  content: string | null | undefined,
): string | null {
  const t = (contextType ?? '').trim();
  const prefix = t ? t.toUpperCase() + RECORD_HEADLINE_CONFIG.typePrefixSeparator : '';
  return deriveRecordHeadline(content, prefix);
}
