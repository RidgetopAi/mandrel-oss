/**
 * Record headline — the ONE declaration of "a record rendered as a single line".
 *
 * A context has no title column, so every surface that must show one line per record
 * derives it from the body. This module owns the algorithm and the tunables it reads. It
 * is pure: no environment access, and the config is a REQUIRED argument. The environment
 * knob (`MANDREL_RECORD_HEADLINE_MAX_CHARS`) is read by each consuming service, which
 * builds its config over {@link RECORD_HEADLINE_DEFAULTS}:
 *   - mcp-server  `config/recordHeadlineConfig.ts` (with the module-load floor guard);
 *   - Command backend `services/recordTitle.ts`.
 * The MEASUREMENTS behind the defaults (10,999 live contexts, 2026-08-27) are kept in
 * mcp-server/src/config/recordHeadlineConfig.ts, next to the env read they justify.
 */

export interface RecordHeadlineConfig {
  /** Whole rendered line, type prefix and ellipsis included. */
  readonly maxChars: number;
  /** The floor the budget is clamped to. */
  readonly minChars: number;
  /** ONE ellipsis for every surface. */
  readonly ellipsis: string;
  /** Characters that end a sentence (when followed by whitespace). */
  readonly sentenceTerminators: string;
  /**
   * A sentence-boundary cut is only preferred when it keeps at least this fraction of the
   * budget, so an opening abbreviation ("v1.2 …", "e.g. …") cannot pass as a thought.
   */
  readonly sentenceMinFraction: number;
  /**
   * A word-boundary cut is only preferred when it keeps at least this fraction of the
   * budget; a single unbroken token is hard-cut instead.
   */
  readonly wordMinFraction: number;
  /** Separator between a record's type prefix and its body, e.g. `ERROR: …`. */
  readonly typePrefixSeparator: string;
}

export interface RecordHeadlineOptions {
  /** Rendered before the body and charged against the same budget. Default ''. */
  readonly prefix?: string;
}

/** Every tunable the rule carries, at its measured default. Consumers override `maxChars` only. */
export const RECORD_HEADLINE_DEFAULTS: RecordHeadlineConfig = Object.freeze({
  maxChars: 180,
  minChars: 40,
  ellipsis: '…',
  sentenceTerminators: '.!?',
  sentenceMinFraction: 0.5,
  wordMinFraction: 0.6,
  typePrefixSeparator: ': ',
});

/**
 * How many multiples of the budget of any candidate line are normalised before clipping.
 * `contexts.content` has a ceiling in the millions of characters; collapsing whitespace over
 * all of it, per row, per search, is work thrown away past the budget by construction.
 */
const SCAN_WINDOW_BUDGET_MULTIPLE = 8;

/**
 * THE ONE ALGORITHM. Returns `null` for content with no non-empty line — an ABSENT
 * headline, a different fact from an empty string. The returned string is never longer than
 * `config.maxChars` given a prefix short enough to leave `minChars` of body.
 */
export function deriveRecordHeadline(
  content: string | null | undefined,
  opts: RecordHeadlineOptions,
  config: RecordHeadlineConfig,
): string | null {
  const prefix = opts.prefix ?? '';
  const { maxChars, minChars, ellipsis, sentenceTerminators } = config;
  const scanWindow = maxChars * SCAN_WINDOW_BUDGET_MULTIPLE;

  const firstLine = (content ?? '')
    .split('\n')
    .map((s) => s.slice(0, scanWindow).replace(/\s+/g, ' ').trim())
    .find((s) => s.length > 0);
  if (!firstLine) return null;

  // The prefix is charged against the line budget, clamped so an absurd prefix cannot
  // produce a negative or sub-headline body budget.
  const bodyBudget = Math.max(minChars, maxChars - prefix.length);
  if (firstLine.length <= bodyBudget) return prefix + firstLine;

  // We ARE truncating, so the ellipsis has to fit inside the budget too.
  const cutBudget = Math.max(1, bodyBudget - ellipsis.length);

  // Prefer a complete sentence: the LAST terminator in the widest window we may keep.
  const window = firstLine.slice(0, cutBudget + 1);
  let cut = -1;
  for (let i = 0; i < window.length - 1; i++) {
    if (sentenceTerminators.includes(window[i]) && /\s/.test(window[i + 1])) cut = i + 1;
  }
  if (cut >= Math.floor(cutBudget * config.sentenceMinFraction)) {
    return prefix + window.slice(0, cut).trimEnd() + ellipsis;
  }

  // Otherwise the last word boundary inside the budget.
  const space = window.lastIndexOf(' ');
  if (space >= Math.floor(cutBudget * config.wordMinFraction)) {
    return prefix + window.slice(0, space).trimEnd() + ellipsis;
  }

  // One unbroken token wider than the budget. A hard cut is the honest answer.
  return prefix + firstLine.slice(0, cutBudget) + ellipsis;
}
