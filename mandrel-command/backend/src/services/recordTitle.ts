/**
 * Record title derivation for mandrel-command — shared by the TreeWalker thread service,
 * the tier resolvers and LinkService.
 *
 * The record-headline rule — the algorithm and every tunable except the budget override —
 * is declared ONCE in `@mandrel/contracts` (`packages/contracts/src/recordHeadline.ts`).
 * READ THAT FILE for the rule and `mcp-server/src/config/recordHeadlineConfig.ts` for the
 * measurements behind the 180-character default. This file carries no independent opinion
 * and no mirror: it builds a config over the contracts defaults and calls the contracts
 * function. (It replaced a mirror pinned by a source-comparing drift test.)
 *
 * DECLARED RESIDUE: the one env knob, `MANDREL_RECORD_HEADLINE_MAX_CHARS`, is read here as
 * well as in the mcp-server config — two services, two processes, one env name, one floor.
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

const maxChars = envInt('MANDREL_RECORD_HEADLINE_MAX_CHARS', RECORD_HEADLINE_DEFAULTS.maxChars);

if (maxChars < RECORD_HEADLINE_DEFAULTS.minChars) {
  throw new Error(
    `MANDREL_RECORD_HEADLINE_MAX_CHARS=${maxChars} is below the floor ${RECORD_HEADLINE_DEFAULTS.minChars}. ` +
      'See mcp-server/src/config/recordHeadlineConfig.ts for the measurements behind the default.',
  );
}

const HEADLINE_CONFIG: RecordHeadlineConfig = Object.freeze({
  ...RECORD_HEADLINE_DEFAULTS,
  maxChars,
});

/**
 * The placeholder every mandrel-command surface has always shown for a context whose body
 * has no non-empty line. Kept as a mandrel-command-only concern: `deriveRecordHeadline`
 * returns `null` for that case on purpose (absence is its own value), and only the UI layer
 * has an opinion about what to draw instead.
 */
export const EMPTY_CONTEXT_TITLE = '(context)';

/**
 * BACK-COMPAT ALIAS. Callers (`treewalker.ts`, `treewalkerTiers.ts`) still ask for "the
 * clip length"; there is now one, and it is the shared budget. Exported so nothing has to
 * re-declare a number to answer that question.
 */
export const CONTEXT_TITLE_PREVIEW_CHARS = HEADLINE_CONFIG.maxChars;

/** A context's display title: the shared headline, or the neutral placeholder. */
export function contextTitle(content: string | null | undefined): string {
  return contractsDeriveRecordHeadline(content, {}, HEADLINE_CONFIG) ?? EMPTY_CONTEXT_TITLE;
}
