/**
 * Tag caps — the one declaration every surface reads (MCP server, Command backend,
 * Command frontend). The tag columns are unbounded `text[]`, so these numbers are product
 * policy rather than column truth, and each entry says why it exists.
 *
 * Entries are written as a literal `key: {` followed by `max: N,` on the next line: the
 * notify subject-tag shell suite reads `tagLength.max` straight from this file.
 */
export const TAG_LIMITS = {
  /** A single tag element. */
  tagLength: {
    max: 50,
    why: 'Tags are handles, not prose. The text[] column is unbounded, so this is a pure ' +
      'anti-abuse/legibility guard that keeps the tag grammar scannable.',
  },
  /** Max tags on one record. */
  tagCount: {
    max: 20,
    why: 'Anti-abuse fan-out guard, well above the ~5-8 tags a real record carries.',
  },
} as const;
