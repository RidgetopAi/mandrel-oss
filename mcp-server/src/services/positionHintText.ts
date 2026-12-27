/**
 * positionHintText — the next-step sentences of the branch / position / session surface, each
 * defined ONCE and rendered in the form the CURRENT caller can call (services/callerOpCall).
 *
 * A caller on a gateway-surface instance reaches `branch_open` only as
 * `graph({action:'branch_open', id:'…'})`; a caller on the flat entry or on a legacy instance
 * reaches the flat op id. Every function passes a `legacyTail` so the legacy rendering is
 * byte-identical to the literal it replaced (`branch_open <id>`, `branch_close`, …).
 * Self-labels (`❌ branch_open:`, `session_pin set:`) name the op that answered and are not here.
 */
import { opCall, callerSurface } from './callerOpCall.js';
import { opCallOn } from '../config/opCallForm.js';
import { notOnBranchWarningText } from '../config/notOnBranchConfig.js';
import type { ToolSurface } from '../config/toolSurfaceConfig.js';

/** Placeholder the legacy text prints where the caller supplies a record id. */
const ID_PLACEHOLDER = '<id>';

/** `branch_open <id>` — stand on the record with this id (placeholder `<id>` when none is given). */
export function openByIdCall(id: string = ID_PLACEHOLDER): string {
  return openByIdOn(callerSurface(), id);
}

/** {@link openByIdCall} for an explicit surface (config-layer text, which cannot see the call). */
export function openByIdOn(surface: ToolSurface, id: string = ID_PLACEHOLDER): string {
  return opCallOn(surface, 'branch_open', { id }, ` ${id}`);
}

/** `branch_open <name>` — open the branch with this name. */
export function openByNameCall(name: string): string {
  return openByNameOn(callerSurface(), name);
}

/** {@link openByNameCall} for an explicit surface. */
export function openByNameOn(surface: ToolSurface, name: string): string {
  return opCallOn(surface, 'branch_open', { name }, ` ${name}`);
}

/** `branch_open <id> name:<name>` — name the record's branch and open it. */
export function openByIdNamedCall(id: string, name: string): string {
  return opCall('branch_open', { id, name }, ` ${id} name:${name}`);
}

/** `branch_open name:<name> purpose:"…"` — start a NEW named branch. */
export function startBranchCall(name: string, purpose: string): string {
  return opCall('branch_open', { name, purpose }, ` name:${name} purpose:"${purpose}"`);
}

/** `branch_close` — step off the branch. */
export function stepOffCall(): string {
  return opCall('branch_close');
}

/** The not-on-branch warning sentence for the current caller. */
export function notOnBranchWarning(): string {
  return notOnBranchWarningText(callerSurface());
}

/** The no-active-project hint, shared by every branch op that needs a project. */
export function projectSwitchFirstHint(): string {
  return `💡 ${opCall('project_switch')} first (or pass projectId).`;
}

/** The at-trunk sentence shared by the write mint and the capture path. */
export function atTrunkLine(): string {
  return `At trunk — no membership edge minted. ${openByIdCall()} to stand on a branch.`;
}

/** The "which op finds the id" hint shared by every unresolved-spine refusal. */
export function checkIdHint(): string {
  return `Check the id (${opCall('task_list')} / ${opCall('decision_search')} / ${opCall('context_search')})`;
}

/** `branch_history <id>` — read what was written on this spine (`({id: spine})` placeholder form on legacy). */
export function historyOfCall(id?: string): string {
  return id === undefined
    ? opCall('branch_history', { id: '<spine>' }, '({id: spine})')
    : opCall('branch_history', { id }, ` ${id}`);
}

/** `branch_assign({id, spine})` — declare which branch a record belongs to. */
export function assignCall(): string {
  return opCall('branch_assign', { id: '<id>', spine: '<spine>' }, '({id, spine})');
}

/** `context_store` — the session-creating write named as the way to get a session identity. */
export function contextStoreCall(): string {
  return opCall('context_store');
}
