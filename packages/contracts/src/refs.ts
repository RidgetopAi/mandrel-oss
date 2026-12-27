/**
 * Named-ref (`ref:<slug>`) grammar — the one declaration every consumer reads.
 *
 * A `ref:<slug>` tag is a memorable pointer to a context (or a thread of contexts).
 * The slug is lowercase alphanumerics joined by single hyphens.
 */

/** The prefix every named-ref tag carries. */
export const REF_PREFIX = 'ref:';

/** The canonical ref slug grammar: lowercase alphanumerics and single hyphens. */
export const REF_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
