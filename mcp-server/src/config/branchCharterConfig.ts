/**
 * BRANCH CHARTER — the one definition of the context `branch_open {name, purpose}` mints
 * when it starts a branch from nothing (D1b).
 */

/** Context type of the charter. A charter is a plan for the branch, so 'planning'. */
export const BRANCH_CHARTER_TYPE = 'planning' as const;

/** The tag that marks a charter context. */
export const BRANCH_CHARTER_TAG = 'branch-charter';

/** Content prefix; the full content is `${prefix} <name>\n\n<purpose>`. */
export const BRANCH_CHARTER_CONTENT_PREFIX = 'Branch charter:';
