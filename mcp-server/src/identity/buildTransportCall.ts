/**
 * buildTransportCall — builds the CallContext a transport carries, FAIL-SAFE (W3.2 punch 8,
 * shadow: carried, never read).
 *
 * A builder or resolver exception leaves `call` undefined, is counted (summary cell
 * `none-built`) and logged without any request value, and changes NOTHING else: the tool
 * response is byte-identical to a build that was never attempted. Every call, built or not,
 * is counted once in the call summary.
 */
import type { CallEntry, CallSummaryPrincipal, CredentialKind } from '../config/callContextConfig.js';
import { isGatewayName, resolveGatewayAction } from '../config/gatewayResolver.js';
import { opEffect } from '../config/opRegistry.js';
import { projectRefParams } from '../services/projectBinding.js';
import { logger } from '../utils/logger.js';
import { fromTransport, type CallContext } from './callContext.js';
import { recordCall } from './callSummary.js';
import { getDelegationLoader, getPrincipalResolver } from './principalResolver.js';
import { resolveDelegation } from './resolveDelegation.js';
import { stdioTransportFacts, type TransportCallFacts } from './transportFacts.js';

/** What the summary needs to know about the call itself (never stored, only classified). */
export interface CallObservation {
  readonly toolName: string;
  readonly args: unknown;
  readonly identified: boolean;
}

function namesProject(toolName: string, args: unknown): boolean {
  const a = (args ?? {}) as Record<string, unknown>;
  return projectRefParams(toolName).some((p) => typeof a[p] === 'string' && (a[p] as string).trim() !== '');
}

/**
 * The name a call is CLASSIFIED under. A gateway call (`context`, `task`, ...) carries the gateway's
 * name, which no op registry entry knows; when its `action` resolves, the resolved op id is the name
 * to classify under. Unknown / missing / non-string action, or a non-gateway name, keeps `toolName`
 * (an unknown name stays fail-closed 'write' in opEffect).
 */
function classifiedName(toolName: string, args: unknown): string {
  if (!isGatewayName(toolName)) return toolName;
  const action = (args as { action?: unknown } | null | undefined)?.action;
  if (typeof action !== 'string') return toolName;
  return resolveGatewayAction(toolName, action)?.opId ?? toolName;
}

/** Count one call. `built` undefined = no context could be built for it. */
export function countCall(
  entry: CallEntry,
  credential: CredentialKind,
  built: CallContext | undefined,
  obs: CallObservation
): void {
  let principal: CallSummaryPrincipal = 'none-built';
  let explicitProject = false;
  let effect = 'write' as ReturnType<typeof opEffect>;
  try {
    principal = built ? built.principal.status : 'none-built';
    const name = classifiedName(obs.toolName, obs.args);
    explicitProject = namesProject(name, obs.args);
    effect = opEffect(name);
  } catch {
    /* classification is best-effort; the call is still counted */
  }
  recordCall({ entry, credential, principal, identified: obs.identified, explicitProject, effect });
}

/** Resolve the principal and build the context for `t`; undefined (and counted) on any failure. */
export async function buildTransportCall(
  entry: Exclude<CallEntry, 'system'>,
  t: () => TransportCallFacts,
  credential: CredentialKind,
  obs: CallObservation
): Promise<CallContext | undefined> {
  const call = await tryBuild(entry, t);
  countCall(entry, credential, call, obs);
  return call;
}

/** The build alone (no counting): undefined on any failure, which is logged by NAME only. */
export async function tryBuild(entry: CallEntry, t: () => TransportCallFacts): Promise<CallContext | undefined> {
  try {
    const { facts, credential } = t();
    const principal = await getPrincipalResolver().resolve(credential);
    // The loader is built only when a header was presented: an ordinary call pays nothing for delegation.
    const presented = facts.declared?.delegatedBy;
    const delegation = presented ? await resolveDelegation(presented, facts.credential.kind, principal, getDelegationLoader()) : undefined;
    return fromTransport(facts, principal, delegation);
  } catch (err) {
    logger.warn(`call-context: build failed on entry '${entry}' (${err instanceof Error ? err.name : 'error'}); call carried none`);
    return undefined;
  }
}

/**
 * The stdio source: the context is built ONCE per process (instance principal, handle from
 * MANDREL_ACTOR, read at the first call) and the same object is reused; every call is still
 * counted. A failed build is not remembered, so the next call retries.
 */
export function createStdioCallSource(): (obs: CallObservation) => Promise<CallContext | undefined> {
  let pending: Promise<CallContext | undefined> | undefined;
  return async (obs) => {
    pending ??= tryBuild('stdio', () => stdioTransportFacts());
    const call = await pending;
    if (call === undefined) pending = undefined;
    countCall('stdio', 'stdio', call, obs);
    return call;
  };
}
