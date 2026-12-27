/**
 * execute — the ONE way a transport reaches a tool.
 *
 * `execute(opId, args, ctx)` takes a context whose `call` is a REQUIRED, BRANDED CallContext:
 * a context with no `call`, with `call: undefined`, or with an object literal shaped like a
 * CallContext does not type-check (the brand is unforgeable outside identity/callContext.ts).
 * A transport that could not build a call therefore has nothing to hand in; it answers
 * `refuseUnbuiltCall` (503, `[CALL_CONTEXT_UNAVAILABLE]`) and no handler runs.
 *
 * This is the only non-test module that calls `routeExecutor`; callToolExecuteChokePoint
 * .contract.test.ts holds that line with the TypeScript compiler API.
 */
import {
  CALL_CONTEXT_UNAVAILABLE_CODE,
  CALL_CONTEXT_UNAVAILABLE_STATUS,
} from '../config/callContextConfig.js';
import type { CallContext } from '../identity/callContext.js';
import type { McpResponse } from '../utils/mcpFormatter.js';
import { routeExecutor, type RouteContext } from './index.js';

export type { TransportRouteContext } from './index.js';

/** A RouteContext whose `call` is present and branded. */
export interface ExecuteContext extends RouteContext {
  readonly call: CallContext;
}

/** Run one op for a transport that holds a CallContext. */
export function execute(opId: string, args: unknown, ctx: ExecuteContext): Promise<McpResponse> {
  return routeExecutor(opId, args, ctx);
}

/** Narrow a transport's context to one `execute` accepts; undefined when no call was built. */
export function withBuiltCall<T extends { readonly call?: CallContext | undefined }>(
  ctx: T
): (T & { readonly call: CallContext }) | undefined {
  return ctx.call === undefined ? undefined : (ctx as T & { readonly call: CallContext });
}

/**
 * The refusal a transport returns, instead of running the tool, when no CallContext could be
 * built (the attempt is already counted `none-built` where the build failed): 503, nothing ran.
 */
export function refuseUnbuiltCall(toolName: string): McpResponse {
  const message = `[${CALL_CONTEXT_UNAVAILABLE_CODE}] The caller's identity could not be established, so nothing was checked and nothing ran. Tool '${toolName}' did not run; retry the call.`;
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
    structuredContent: { ok: false, code: CALL_CONTEXT_UNAVAILABLE_CODE },
    transportStatus: CALL_CONTEXT_UNAVAILABLE_STATUS,
  };
}
