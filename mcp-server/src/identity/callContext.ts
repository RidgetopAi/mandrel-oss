/**
 * CallContext — what the server knows about ONE call, built once at the edge and never
 * mutated (W3.2 punch 7, identity-design 4.3). Built dark: no transport builds it yet
 * (punch 8) and nothing reads it for behaviour.
 *
 * BRANDED: the type carries a unique symbol that only this module can attach, so a plain
 * object literal with the same fields is NOT assignable where a CallContext is required;
 * the only ways to get one are `fromTransport` and `system`. DEEP-FROZEN: every level
 * (the context, principal, credential, declared) is frozen, so an assignment throws in
 * strict mode.
 *
 * `actor` is the transport's derived actor string, passed in and never recomputed.
 * `connectionKey` is `<principal id><delimiter><connection part>`: the DECLARED
 * X-Connection-ID, else the transport-minted connection id; `connectionKind` says which.
 * It is null when the principal is not resolved or there is no connection id. The loop id
 * lives in `declared.loopId` and is NOT part of the key. `scope` is filled once, later, by the
 * shadow scope ladder (punch 11) through `setCallScope`.
 */
import { randomUUID } from 'node:crypto';
import {
  CONNECTION_KEY_DELIMITER,
  SYSTEM_ACTOR_PREFIX,
  type CallEntry,
  type CallTokenRole,
  type ConnectionKind,
  type CredentialKind,
} from '../config/callContextConfig.js';
import type { Principal, PrincipalResolver } from './resolvePrincipal.js';
import type { DelegationRefusalKey } from '../config/callContextConfig.js';
import type { ScopeResult } from './resolveScope.js';

declare const CALL_CONTEXT_BRAND: unique symbol;

export interface CallCredential {
  readonly kind: CredentialKind;
  readonly id?: string;
  readonly tokenRole: CallTokenRole | null;
}

export interface CallDeclared {
  readonly handle?: string;
  readonly connectionId?: string;
  readonly loopId?: string;
  readonly projectBinding?: string;
  /** The raw X-Mandrel-Delegated-By value the caller presented; honoured only for a static credential. */
  readonly delegatedBy?: string;
}

/** The instance principal a delegated call acts on behalf of (identity-design 3.5). */
export interface CallDelegatedBy {
  readonly id: string;
}

/** A delegation header that could not be honoured; the call is refused before any op runs. */
export interface DelegationRefusal {
  readonly key: DelegationRefusalKey;
  readonly status: 403 | 503;
  readonly reason: string;
}

/**
 * What the edge decided about the delegation header, once per call (resolveDelegation):
 * honoured (the call acts as `principal`, delegated by `by`, the instance principal) or refused.
 */
export type DelegationOutcome =
  | { readonly kind: 'honoured'; readonly principal: Principal & { readonly status: 'resolved' }; readonly by: { readonly id: string } }
  | { readonly kind: 'refused'; readonly refusal: DelegationRefusal };

/**
 * The scope ladder's answer for this call (identity-design 4.3). A frozen holder whose
 * `current` is null until the ladder has run, then the result: WRITE-ONCE, and only through
 * `setCallScope`.
 */
export interface CallScope {
  readonly current: ScopeResult | null;
}

export interface CallContext {
  readonly [CALL_CONTEXT_BRAND]: true;
  readonly requestId: string;
  readonly entry: CallEntry;
  readonly principal: Principal;
  /** Set only when the static credential's X-Mandrel-Delegated-By was honoured: the instance principal. */
  readonly delegatedBy: CallDelegatedBy | undefined;
  /** Set when a delegation header was presented and could not be honoured; the router refuses the call. */
  readonly delegationRefusal: DelegationRefusal | null;
  readonly credential: CallCredential;
  readonly actor: string;
  readonly connectionKey: string | null;
  readonly connectionKind: ConnectionKind | null;
  readonly declared: CallDeclared;
  readonly scope: CallScope;
}

const scopeSetters = new WeakMap<object, (r: ScopeResult) => void>();

/** Fill `ctx.scope` from the ladder's result. First call wins; later calls are ignored. */
export function setCallScope(ctx: CallContext, result: ScopeResult): void {
  scopeSetters.get(ctx)?.(result);
}

/** Plain data a transport extracts from a request (punch 8). */
export interface TransportFacts {
  readonly requestId: string;
  readonly entry: Exclude<CallEntry, 'system'>;
  readonly credential: { readonly kind: CredentialKind; readonly id?: string; readonly tokenRole?: CallTokenRole | null };
  /** The transport's already-derived actor string. */
  readonly actor: string;
  readonly declared?: CallDeclared;
  /** The connection id the transport minted itself (the gateway's Mcp-Session-Id). */
  readonly transportConnectionId?: string;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const v of Object.values(value as object)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

function nonBlank(v: string | undefined): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

function copyDeclared(d: CallDeclared | undefined): CallDeclared {
  const out: { -readonly [K in keyof CallDeclared]: CallDeclared[K] } = {};
  for (const k of ['handle', 'connectionId', 'loopId', 'projectBinding', 'delegatedBy'] as const) {
    const v = nonBlank(d?.[k]);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function build(
  parts: {
    requestId: string;
    entry: CallEntry;
    actor: string;
    credential: CallCredential;
    declared: CallDeclared;
    transportConnectionId?: string;
  },
  instancePrincipal: Principal,
  delegation?: DelegationOutcome
): CallContext {
  // An honoured delegation makes the DELEGATE the call's principal; a refused one leaves the
  // credential's own principal in place (the router refuses the call before any op reads it).
  const principal: Principal = delegation?.kind === 'honoured' ? delegation.principal : instancePrincipal;
  const declaredConn = parts.declared.connectionId;
  const transportConn = nonBlank(parts.transportConnectionId);
  const connectionKind: ConnectionKind | null = declaredConn ? 'declared' : transportConn ? 'transport' : null;
  const connectionPart = declaredConn ?? transportConn;
  const connectionKey =
    principal.status === 'resolved' && connectionPart
      ? `${principal.id}${CONNECTION_KEY_DELIMITER}${connectionPart}`
      : null;
  let filled: ScopeResult | null = null;
  const holder: CallScope = Object.freeze({
    get current() {
      return filled;
    },
  });
  // Fields are copied, never aliased: the caller's objects stay unfrozen and unshared.
  const ctx = {
    requestId: parts.requestId,
    entry: parts.entry,
    principal: { ...principal },
    delegatedBy: delegation?.kind === 'honoured' ? { id: delegation.by.id } : undefined,
    delegationRefusal: delegation?.kind === 'refused' ? { ...delegation.refusal } : null,
    credential: { ...parts.credential },
    actor: parts.actor,
    connectionKey,
    connectionKind,
    declared: parts.declared,
    scope: holder,
  };
  const frozen = deepFreeze(ctx) as unknown as CallContext;
  scopeSetters.set(frozen, (r) => {
    if (filled === null) filled = Object.freeze({ projectId: r.projectId, source: r.source });
  });
  return frozen;
}

/**
 * Pure: build a context from transport facts, the credential's already-resolved principal and
 * (when a delegation header was presented) the edge's delegation decision.
 */
export function fromTransport(facts: TransportFacts, principal: Principal, delegation?: DelegationOutcome): CallContext {
  const credential: { kind: CredentialKind; id?: string; tokenRole: CallTokenRole | null } = {
    kind: facts.credential.kind,
    tokenRole: facts.credential.tokenRole ?? null,
  };
  const id = nonBlank(facts.credential.id);
  if (id !== undefined) credential.id = id;
  return build(
    {
      requestId: facts.requestId,
      entry: facts.entry,
      actor: facts.actor,
      credential,
      declared: copyDeclared(facts.declared),
      transportConnectionId: facts.transportConnectionId,
    },
    principal,
    delegation
  );
}

/**
 * A context for server-initiated work (a worker, a sweep): entry 'system', credential
 * 'system', the instance principal (resolved through `resolver`; if the instance row is
 * missing the principal is `unknown`, never invented).
 */
export async function system(jobName: string, resolver: PrincipalResolver): Promise<CallContext> {
  const job = nonBlank(jobName);
  if (!job) throw new Error('system(): jobName is required');
  const principal = await resolver.resolve({ kind: 'system' });
  return build(
    {
      requestId: randomUUID(),
      entry: 'system',
      actor: `${SYSTEM_ACTOR_PREFIX}${job}`,
      credential: { kind: 'system', tokenRole: null },
      declared: {},
    },
    principal
  );
}
