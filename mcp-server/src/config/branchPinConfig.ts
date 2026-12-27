/**
 * Named values of `branch_pin`, the op that pins or unpins a top-level branch (drawer) for the
 * calling user within one project.
 */
import { envInt } from './sessionConfig.js';

/**
 * Most branches one user may have pinned per project. A pin past it is refused and nothing is
 * written. Env-tunable (MANDREL_TW_PINS_MAX); default 20.
 */
export const BRANCH_PIN_MAX: number = envInt('MANDREL_TW_PINS_MAX', 20);

/** The answers `branch_pin` gives, in `structuredContent.outcome`. */
export const BRANCH_PIN_OUTCOMES = ['pinned', 'unpinned', 'absent', 'not_found', 'limit'] as const;
export type BranchPinOutcome = (typeof BRANCH_PIN_OUTCOMES)[number];
