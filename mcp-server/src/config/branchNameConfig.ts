/**
 * BRANCH NAME RULE — the one definition.
 *
 * A branch name is lowercase `<product>-<topic>`: hyphen-separated words of [a-z0-9], 2-4
 * words INCLUDING the product prefix, no date-looking word. The prefix is EITHER from a
 * fixed list OR the current project's own name (its "prefix form", see projectPrefixWords),
 * so a project can name its own branches without a code change. Deliberately NO env setting: a name is a durable, shared handle, and a per-deploy
 * rule would make the same name valid on one server and refused on another.
 */

/** The product prefixes a branch name may begin with. */
export const BRANCH_NAME_PREFIXES = [
  'mandrel',
  'backstory',
  'omarchy',
  'omarcade',
  'daisy',
  'cockpit',
  'amp',
  'site',
  'marketing',
  'ops',
  'coordinator',
] as const;

export const BRANCH_NAME_CONFIG = {
  /** Fewest words, prefix included (`<product>-<topic>`). */
  minWords: 2,
  /** Most words, prefix included. */
  maxWords: 4,
  /** One word: lowercase letters and digits only. */
  wordPattern: /^[a-z0-9]+$/,
  /**
   * A word that looks like a date: a 4-digit year (19xx/20xx) or a compact 6-8 digit date
   * (202611, 20261104). `2026-11` is caught by its `2026` word.
   */
  dateWordPatterns: [/^(19|20)\d{2}$/, /^\d{6,8}$/],
} as const;

/**
 * The project's PREFIX FORM as words: the name lowercased, each run of spaces/underscores
 * one hyphen. null when the project has no valid form — a word that is not [a-z0-9]+
 * (a `.`, non-ASCII, ...) or no room left for a topic word (the prefix must leave at
 * least one of the maxWords).
 */
export function projectPrefixWords(projectName: unknown): string[] | null {
  if (typeof projectName !== 'string') return null;
  const form = projectName.trim().toLowerCase().replace(/[ _]+/g, '-');
  if (form.length === 0) return null;
  const words = form.split('-');
  if (words.some((w) => !BRANCH_NAME_CONFIG.wordPattern.test(w))) return null;
  if (words.length > BRANCH_NAME_CONFIG.maxWords - 1) return null;
  return words;
}

const FORMAT_BODY =
  `hyphen-separated words of [a-z0-9], ` +
  `${BRANCH_NAME_CONFIG.minWords}-${BRANCH_NAME_CONFIG.maxWords} words including the prefix, ` +
  `no date-looking word (e.g. 2026, 2026-11).`;

/** The format sentence every refusal carries, generic (tool descriptions, discover/explain). */
export const BRANCH_NAME_FORMAT =
  `lowercase <prefix>-<topic>: ${FORMAT_BODY} ` +
  `The prefix is a product prefix (${BRANCH_NAME_PREFIXES.join(', ')}) OR the current project's own name ` +
  `(e.g. project ridgy -> ridgy-auth).`;

/** The format sentence for a refusal inside a known project: names the fixed list AND this project's form. */
export function branchNameFormatFor(projectName: unknown): string {
  const words = projectPrefixWords(projectName);
  const tail = words
    ? `This project's own prefix: ${words.join('-')} (e.g. ${words.join('-')}-topic).`
    : `This project's name has no valid branch prefix form (it must be only [a-z0-9] words, spaces/underscores ` +
      `becoming hyphens, leaving room for a topic word), so only the product prefixes apply.`;
  return `lowercase <prefix>-<topic>: ${FORMAT_BODY} Product prefixes: ${BRANCH_NAME_PREFIXES.join(', ')}. ${tail}`;
}
