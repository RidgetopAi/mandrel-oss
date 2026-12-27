/**
 * Named-ref (`ref:<slug>`) helpers for the Command UI.
 *
 * The reader uses this to surface a context's named ref (the human-friendly, reusable
 * handle, e.g. "ref:resume"). The grammar itself comes from @mandrel/contracts.
 */
import { REF_PREFIX, REF_SLUG_PATTERN } from '@mandrel/contracts';

/** Anchored matcher for a well-formed ref tag: the prefix followed by a valid slug. */
export const REF_TAG_REGEX = new RegExp(
  `^${REF_PREFIX}${REF_SLUG_PATTERN.source.replace(/^\^|\$$/g, '')}$`
);

/** The first well-formed `ref:<slug>` tag on a context, or undefined. */
export function findRefTag(tags: string[] | undefined): string | undefined {
  return tags?.find((tag) => REF_TAG_REGEX.test(tag));
}
