/**
 * UNIDENTIFIED-CALLER GUARDS.
 *
 * =============================================================================
 * THE DEFECT
 * =============================================================================
 * A caller that presents NO connection identity must not move scope for the callers that do.
 * Measured on prod (2026-07-27/28): ~13 header-less manual switches cycled one shared project
 * slot riverbend→personal→acme and two real captures landed in a project their author had not
 * chosen. Each header-less call is now keyed by its own principal.
 *
 * =============================================================================
 * WHAT THESE GUARDS DO — AND WHAT THEY DELIBERATELY DO NOT
 * =============================================================================
 *   G1  an unidentified caller may not PERSIST scope. `project_switch` (effect
 *       'scope-switch') is REJECTED: it is the operation that moves the shared slot for
 *       everyone else. There is no version of that call that is safe to serve.
 *   G2  an unidentified caller's AMBIENT write must carry an explicit project. A write
 *       (effect 'write') is REJECTED unless the project-precedence ladder already produced
 *       a project for it — i.e. unless rung 1 (an explicit project argument) or rung 2
 *       (an `X-Mandrel-Project` / `MANDREL_PROJECT_ID` binding) answered. Without one of
 *       those the call would land wherever the shared slot happens to point.
 *   G3  READS ARE NOT TOUCHED, on purpose: re-keying reads hands the 5 of 7 tenants with no
 *       primary project a non-deterministic `projects[0]` auto-select. Five read-classified ops
 *       do write a best-effort telemetry or session row; the enumeration is in
 *       config/opRegistry.ts (E1/E2), pinned by tests/opEffectClassification.contract.test.ts.
 *
 * =============================================================================
 * WHO G2 ACTUALLY REJECTS
 * =============================================================================
 * An unidentified caller complies per call by passing a scoped `projectId`/`project`
 * (or an exempt target for project_update / project_delete), or by sending a header
 * (`X-Connection-ID` or `X-Mandrel-Project`). Four ops declare no project param
 * (`session_end`, `session_pin`, `project_create`, `thread_clear`); `project_create` is
 * EXEMPT (G2_EXEMPT_OPS below) because it consults no ambient scope — its creator grant's
 * grantee is derived from the call (services/projectCreateGrant.ts). The executed form of
 * the population is projectBindingRouteGate.contract.test.ts, derived from `projectScopeParam`.
 *
 * WHY A MARKER, NOT A STRING COMPARISON: a string cannot tell "the caller sent no identity"
 * from "the caller chose that name", and another transport can substitute another string. The
 * transport carries an explicit `identified` marker on RouteContext and both guards key off it.
 *
 * =============================================================================
 * POSTURE
 * =============================================================================
 * config/callerIdentityConfig.ts owns the mode (off | shadow | enforce) and the polarity:
 * ABSENT MEANS ENFORCE. Read that file before changing anything here.
 */

import { logger } from '../utils/logger.js';
import { monitoring } from '../utils/monitoring.js';
import { opEffect } from '../config/opRegistry.js';
import {
  CALLER_IDENTITY_CONFIG,
  PROJECT_SCOPE_GUARD_ENV,
  type ProjectScopeGuardMode,
} from '../config/callerIdentityConfig.js';
import { MandrelClassifiedError } from '../utils/mcpErrorStatus.js';

/** Stable machine codes, mirroring PROJECT_BINDING_ERROR_CODES' contract. */
export const CALLER_IDENTITY_ERROR_CODES = Object.freeze({
  /** G1 — a header-less caller tried to persist the shared interactive project slot. */
  SCOPE_SWITCH_UNIDENTIFIED: 'PROJECT_SCOPE_SWITCH_UNIDENTIFIED',
  /** G2 — a header-less caller tried an ambient write with no explicit project. */
  AMBIENT_WRITE_UNIDENTIFIED: 'PROJECT_AMBIENT_WRITE_UNIDENTIFIED',
} as const);

/** Which guard produced a rejection — the label on the shadow counter. */
export type CallerIdentityGuard = 'G1-scope-switch' | 'G2-ambient-write';

/**
 * The typed error. Same shape as `ProjectBindingError` (services/projectBinding.ts): the
 * message is PREFIXED with the machine code and carries its own 💡 remedy, because
 * `formatMcpError` → `actionableErrorText` appends a generic "re-check your parameters"
 * hint to any message that does NOT already carry one — which would be the wrong advice
 * here. The remedy is a HEADER, not a parameter.
 */
export class CallerIdentityError extends MandrelClassifiedError {
  /**
   * 403 FORBIDDEN, fixed for both subclasses, and the choice is load-bearing
   * in two directions:
   *
   *   NOT 200, which is what these returned before this change — measured at the real HTTP
   *   surface. A guard that refuses a write and then reports OK to the transport is invisible
   *   to every status-code consumer in the path; our 4xx rate showed zero identity rejections
   *   while the guard was enforcing on all 8 instances.
   *
   *   NOT 401, which is the tempting one and would be wrong. 401 means "authenticate, then
   *   retry", and it makes a client re-present or refresh credentials. This caller IS
   *   authenticated — it passed the bearer gate to get here. What it failed to do is IDENTIFY
   *   WHICH CONNECTION it is, which no credential can supply. 401 would send an agent SDK
   *   into a token-refresh loop that cannot terminate. 403 is the accurate one: understood,
   *   authenticated, and refused on policy. The remedy is a header, and it is in the message.
   */
  constructor(
    message: string,
    readonly code: string,
    readonly guard: CallerIdentityGuard
  ) {
    super(`[${code}] ${message}`, 403);
    this.name = 'CallerIdentityError';
  }
}

/** The two remedies, written once — both errors offer the same escape routes. */
const REMEDY =
  `\n\n💡 Either identify this connection — send an \`X-Connection-ID: <a stable id you ` +
  `choose>\` header, which gives you your OWN project slot — or state the project on the ` +
  `call itself: pass \`projectId\` per call, or send \`X-Mandrel-Project: <project>\` to ` +
  `bind this client to one project.`;

export class ScopeSwitchUnidentifiedError extends CallerIdentityError {
  constructor(readonly toolName: string) {
    super(
      `'${toolName}' from a caller that presented no connection identity would move the ` +
        `SHARED project slot that every other header-less caller reads — including other ` +
        `agents and other users. Refusing: an unidentified caller may not persist project ` +
        `scope.` +
        REMEDY,
      CALLER_IDENTITY_ERROR_CODES.SCOPE_SWITCH_UNIDENTIFIED,
      'G1-scope-switch'
    );
    this.name = 'ScopeSwitchUnidentifiedError';
  }
}

export class AmbientWriteUnidentifiedError extends CallerIdentityError {
  constructor(readonly toolName: string) {
    super(
      `'${toolName}' writes, and this caller presented no connection identity AND named no ` +
        `project — so the write would land in whatever project the SHARED slot happens to ` +
        `point at right now, which any other header-less caller can move at any time. ` +
        `Refusing to write to an ambient scope no one owns.` +
        REMEDY,
      CALLER_IDENTITY_ERROR_CODES.AMBIENT_WRITE_UNIDENTIFIED,
      'G2-ambient-write'
    );
    this.name = 'AmbientWriteUnidentifiedError';
  }
}

/**
 * Write ops G2 does not cover: they consult no ambient project scope (`project_create` derives its
 * grantee from the call; `mandrel_feedback` writes a row owned by the call's principal and names no
 * project at all). G1 and every other
 * guard still apply to them.
 */
export const G2_EXEMPT_OPS: ReadonlySet<string> = new Set(['project_create', 'mandrel_feedback']);

/** What the guards need to know about the call. Deliberately tiny and DB-free. */
export interface CallerIdentityGuardInput {
  toolName: string;
  /**
   * The transport's explicit marker. `false` = the transport saw NO connection identity
   * and substituted a shared literal. Anything else (true, or absent for an in-process
   * caller that is not a multi-tenant transport) is not the population these guards defend.
   */
  identified?: boolean;
  /**
   * Did the project-precedence ladder already produce a project for this call — i.e. did
   * rung 1 (explicit argument) or rung 2 (binding) answer? Passed in rather than recomputed
   * so there is exactly ONE resolution per call and the guard cannot disagree with the
   * resolution the route then uses.
   */
  hasExplicitProject: boolean;
}

/**
 * THE PURE DECISION. Returns the Error to throw, or null to proceed. No DB, no logging, no
 * config read — so it is unit-testable against every combination, and so the mode handling
 * below is the only thing that decides whether a rejection is ACTED on.
 *
 * Exported because a guard whose decision can only be observed through its own enforcement
 * path cannot be tested for the shadow case, which is precisely the case that has to be
 * right before a flip.
 */
export function callerIdentityRejection(input: CallerIdentityGuardInput): CallerIdentityError | null {
  // ONLY an EXPLICIT `false` is the unidentified population. `undefined` means the caller
  // is not a transport that reads request identity at all (an in-process call, a test, a
  // background job) — those never shared the slot with a customer, and treating them as
  // unidentified would reject the tick's own writes. Transports do not get this latitude:
  // `identified` is REQUIRED on the transport-facing context type, so a new transport that
  // fails to decide does not compile (see routes/index.ts TransportRouteContext).
  if (input.identified !== false) return null;

  const effect = opEffect(input.toolName);

  // G1 — scope persistence. Rejected regardless of any explicit project argument: the harm
  // is not where THIS call lands, it is that the call moves the slot everyone else reads.
  if (effect === 'scope-switch') return new ScopeSwitchUnidentifiedError(input.toolName);

  // G2 — ambient writes. An explicit project (rung 1) or a binding (rung 2) makes the call
  // self-describing, so the shared slot is never consulted and there is nothing to defend.
  if (effect === 'write' && !input.hasExplicitProject && !G2_EXEMPT_OPS.has(input.toolName)) {
    return new AmbientWriteUnidentifiedError(input.toolName);
  }

  return null;
}

/**
 * THE ENFORCEMENT SEAM — called from the routeExecutor choke point, which every tool call
 * on BOTH surfaces (flat `/mcp/tools/*` and the gateway dispatcher) passes through.
 *
 * THROWS in 'enforce'. In 'shadow' it computes the same rejection, LOGS it and bumps
 * `project_scope_guard_shadow{guard,tool}` — so the population a flip would break is
 * measurable BEFORE the flip — and then returns, acting exactly as today. In 'off' the
 * decision is not even computed.
 */
export function enforceCallerIdentity(input: CallerIdentityGuardInput): void {
  const mode: ProjectScopeGuardMode = CALLER_IDENTITY_CONFIG.unidentifiedGuardMode;
  if (mode === 'off') return;

  const rejection = callerIdentityRejection(input);
  if (!rejection) return;

  if (mode === 'shadow') {
    monitoring.incrementCounter('project_scope_guard_shadow', {
      guard: rejection.guard,
      tool: input.toolName,
    });
    logger.warn(
      `👁️  [project-scope-guard SHADOW] would reject '${input.toolName}' (${rejection.guard}) — ` +
        `caller presented no connection identity. Acting as today. Set ` +
        `${PROJECT_SCOPE_GUARD_ENV}=enforce (or REMOVE it — absent means enforce) to make ` +
        `this a rejection.`
    );
    return;
  }

  monitoring.incrementCounter('project_scope_guard_rejected', {
    guard: rejection.guard,
    tool: input.toolName,
  });
  logger.warn(
    `🚫 [project-scope-guard] rejected '${input.toolName}' (${rejection.guard}) — caller ` +
      `presented no connection identity`
  );
  throw rejection;
}
