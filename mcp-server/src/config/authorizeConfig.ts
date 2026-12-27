/**
 * AUTHORIZE — every tool call is asked of the contracts authorize function ("may this principal run
 * this op against this project?"), always. A denied call is not run and answers 403, a call whose
 * access could not be checked answers 503, and project_list shows only the projects the caller holds
 * a grant for. No environment variable changes that.
 */

/** The stable machine codes, in the prose prefix of an enforced refusal. */
export const PROJECT_ACCESS_DENIED_CODE = 'PROJECT_ACCESS_DENIED';
export const PROJECT_ACCESS_UNCHECKED_CODE = 'PROJECT_ACCESS_UNCHECKED';

/** The log message of an enforced denial (one throttled line per principal, op, project, reason). */
export const AUTHORIZE_DENIED_LOG_MESSAGE = 'authorize-denied';

/** The log message of a could-not-check line (an evaluation that threw). */
export const AUTHORIZE_COULD_NOT_CHECK_LOG_MESSAGE = 'authorize-could-not-check';

/** The op project_list is asked as. */
export const AUTHORIZE_PROJECT_LIST_OP = 'project_list';

/** A denied or could-not-check line is written at most once per key in this window. */
export const AUTHORIZE_LOG_DEDUPE_WINDOW_MS = 60_000;

/** Most distinct keys the dedupe remembers; past it the expired keys go, then the oldest. */
export const AUTHORIZE_LOG_DEDUPE_MAX_KEYS = 5_000;
