/**
 * The per-call half of opCallForm: pick the surface the CURRENT caller can call, then render.
 * A call that arrived on the flat HTTP entry names flat op ids; any other caller sees the
 * advertised surface (`getToolSurface()`).
 */
import { opCallOn, rewriteSnippetOn, type OpCallArgs } from '../config/opCallForm.js';
import { getToolSurface, type ToolSurface } from '../config/toolSurfaceConfig.js';
import { currentProjectScope } from './effectiveProjectScope.js';

/**
 * Entries on which a caller is always shown flat op ids, whatever the instance advertises: the
 * flat HTTP entry and the REST entry (which runs the same flat pipeline).
 */
export const FLAT_NAMED_ENTRY: ReadonlySet<string> = new Set(['flat', 'rest']);

/** The surface whose names the CURRENT caller can call. */
export function callerSurface(): ToolSurface {
  if (FLAT_NAMED_ENTRY.has(currentProjectScope()?.call?.entry ?? '')) return 'legacy';
  return getToolSurface();
}

/** {@link opCallOn} for the surface the current caller can call. */
export function opCall(
  opId: string,
  args: OpCallArgs = {},
  legacyTail = ''
): string {
  return opCallOn(callerSurface(), opId, args, legacyTail);
}

/** {@link rewriteSnippetOn} for the surface the current caller can call. */
export function rewriteSnippet(snippet: string): string {
  return rewriteSnippetOn(callerSurface(), snippet);
}

/** The one no-current-project refusal, naming `project_switch` in the form the caller can call. */
export function noCurrentProjectMessage(): string {
  return `No current project set. Use ${opCall('project_switch')} to set an active project (or pass projectId).`;
}
