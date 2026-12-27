/**
 * NOT-ON-BRANCH WARNING (named-branch build, locked an earlier decision, rule 6: writing while
 * unpositioned WARNS, never blocks).
 *
 * A context_store / task_create / decision_record made with no branch position for the caller
 * reports membership 'no-position', which says WHAT happened but never tells the caller they
 * are off-branch. This module owns the code and the sentence for that warning so the text is
 * a named value, not a literal inside the mint.
 *
 * The write is never blocked. Handoffs are trunk material by design (see TRUNK_CONTEXT_TYPE),
 * so they never reach the 'no-position' arm and therefore never carry this warning.
 */

import { opCallOn } from './opCallForm.js';
import type { ToolSurface } from './toolSurfaceConfig.js';

/** Stable machine code for the warning — callers branch on this, not on the prose. */
export const NOT_ON_BRANCH_WARNING_CODE = 'not-on-branch';

/**
 * The sentence shown to the caller (structuredContent warnings + text response lines), naming
 * `branch_open` in the form the caller can call on `surface`. Config may not import services,
 * so the mint passes `callerSurface()`.
 */
export function notOnBranchWarningText(surface: ToolSurface): string {
  return (
    `not on a branch — ${opCallOn(surface, 'branch_open', { name: '<name>' }, ' <name>')} ` +
    `(or ${opCallOn(surface, 'branch_open', { id: '<id>' }, ' <id>')}) to put this work on one`
  );
}

/** The legacy (flat op id) rendering of the warning — origin/main's exact text. */
export const NOT_ON_BRANCH_WARNING_TEXT = notOnBranchWarningText('legacy');
