/**
 * opCallForm — name a tool in the form the CALLER can call.
 *
 * The advertised surface is per PROCESS (`getToolSurface()`); the call's entry is per CALL
 * (`CallContext.entry`). A caller on a gateway-surface instance reaches `project_switch` only as
 * `project({action:'switch', …})`, so prose that tells it to "use project_switch" names a tool it
 * cannot call. RULE: a call that arrived on the flat HTTP entry names flat op ids; every other
 * caller (and connect-time instructions, which are sent before any call) sees the advertised
 * surface. This file is the pure renderer; the per-call surface choice is services/callerOpCall.ts. Built from OP_BY_ID — the gateway and action live there.
 */
import { OP_BY_ID } from './opRegistry.js';
import type { ToolSurface } from './toolSurfaceConfig.js';

/** A gateway argument: a scalar, or a list of strings rendered as `['a', 'b']`. */
export type OpCallArgs = Readonly<Record<string, string | number | boolean | readonly string[]>>;

function gatewayArg(v: string | number | boolean | readonly string[]): string {
  if (typeof v === 'string') return `'${v}'`;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return `[${v.map((x) => `'${x}'`).join(', ')}]`;
}

function gatewayArgs(args: OpCallArgs): string {
  return Object.entries(args)
    .map(([k, v]) => `, ${k}:${gatewayArg(v)}`)
    .join('');
}

/**
 * Render a call to `opId` for `surface`.
 *  - gateway surface + folded op → `project({action:'switch', project:'x'})`
 *  - otherwise → the flat op id followed by `legacyTail` verbatim (e.g. ` limit:20 offset:20`,
 *    `(offset=5)`), so the legacy rendering stays byte-identical to the literal it replaced.
 * `args` is the gateway form's argument list only.
 */
export function opCallOn(
  surface: ToolSurface,
  opId: string,
  args: OpCallArgs = {},
  legacyTail = ''
): string {
  const e = OP_BY_ID.get(opId);
  if (surface === 'gateway' && e && e.kind === 'gateway' && e.action) {
    return `${e.gateway}({action:'${e.action}'${gatewayArgs(args)}})`;
  }
  return `${opId}${legacyTail}`;
}

/** Folded ops (gateway + action) as an alternation, longest id first so no id shadows another. */
const FOLDED_CALL_HEAD = (() => {
  const ids = [...OP_BY_ID.values()]
    .filter((e) => e.kind === 'gateway' && e.action)
    .map((e) => e.opId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .sort((a, b) => b.length - a.length);
  // `<op>(` not preceded by an identifier char or `.`, then an empty call, an empty object, or the
  // `{` that opens the argument object.
  return new RegExp(`(?<![\\w.])(${ids.join('|')})\\((\\s*\\)|\\s*\\{\\s*\\}\\s*\\)|\\s*\\{)?`, 'g');
})();

/**
 * Rewrite the flat call heads in a curated example snippet to the form `surface` can call. On the
 * gateway surface `task_claim({ taskId: "x" })` becomes `task({ action: 'claim', taskId: "x" })` and
 * `project_current()` becomes `project({ action: 'current' })`; a name that is not a folded op, a
 * call whose argument is not an object literal, and every other surface pass through unchanged.
 * The corpus itself is never edited: this runs at render time.
 */
export function rewriteSnippetOn(surface: ToolSurface, snippet: string): string {
  if (surface !== 'gateway') return snippet;
  return snippet.replace(FOLDED_CALL_HEAD, (whole, opId: string, rest: string | undefined) => {
    const e = OP_BY_ID.get(opId);
    if (!e || !rest) return whole;
    const head = `${e.gateway}({ action: '${e.action}'`;
    return rest.trimStart().startsWith('{') && !rest.includes('}') ? `${head},` : `${head} })`;
  });
}
