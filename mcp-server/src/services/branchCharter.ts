/**
 * BRANCH CHARTER PLANNING (D1b) — PURE, no DB.
 *
 * `branch_open {name, purpose}` on an UNKNOWN name starts a branch as a CONTEXT spine (a
 * charter) instead of a task that sits in todo forever. This module decides WHAT to do;
 * the route performs it (checkBranchName already ran inside, so nothing is written for an
 * invalid name; the charter is written with contextHandler.storeContext DIRECTLY, never
 * through mintPositional, so it is a member of no branch).
 */
import { checkBranchName } from './branchNames.js';
import { openByIdNamedCall, openByNameCall } from './positionHintText.js';
import {
  BRANCH_CHARTER_TYPE,
  BRANCH_CHARTER_TAG,
  BRANCH_CHARTER_CONTENT_PREFIX,
} from '../config/branchCharterConfig.js';

export interface CharterContext {
  type: typeof BRANCH_CHARTER_TYPE;
  tags: string[];
  content: string;
}

export type BranchStartPlan =
  | { action: 'create-charter'; name: string; context: CharterContext }
  | { action: 'refuse'; reason: string; offer: string | null };

/** The context to write for a new branch charter. */
export function charterContextFor(name: string, purpose: string): CharterContext {
  return {
    type: BRANCH_CHARTER_TYPE,
    tags: [BRANCH_CHARTER_TAG],
    content: `${BRANCH_CHARTER_CONTENT_PREFIX} ${name}\n\n${purpose.trim()}`,
  };
}

/**
 * Decide a `branch_open` that carries a `purpose`. `holder` is whoever already holds the
 * name (null = unknown). Refusals carry NO context: nothing is written for them.
 */
export function planBranchStart(input: {
  name: string;
  purpose: string;
  id?: string;
  holder: unknown | null;
  /** The project the branch is being named in (its own name is a valid prefix). */
  projectName?: string | null;
}): BranchStartPlan {
  const check = checkBranchName(input.name, input.projectName);
  if (!check.ok) return { action: 'refuse', reason: check.message, offer: null };
  if (typeof input.purpose !== 'string' || input.purpose.trim().length === 0) {
    return { action: 'refuse', reason: 'purpose is empty', offer: null };
  }
  if (input.id !== undefined && input.id !== null && input.id !== '') {
    return {
      action: 'refuse',
      reason:
        '`purpose` starts a NEW branch from a name; `id` already names the record to stand on, so no charter is written.',
      offer: openByIdNamedCall(input.id, input.name),
    };
  }
  if (input.holder !== null && input.holder !== undefined) {
    return {
      action: 'refuse',
      reason: `the name '${input.name}' is already held by a branch, so no charter is written.`,
      offer: openByNameCall(input.name),
    };
  }
  return { action: 'create-charter', name: check.name, context: charterContextFor(check.name, input.purpose) };
}
