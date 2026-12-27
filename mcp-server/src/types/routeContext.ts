import type { CallerTokenRole } from '../services/callGates.js';
import type { CallContext } from '../identity/callContext.js';

/**
 * Execution context passed through route handlers
 */
export interface RouteContext {
  connectionId?: string;
  /**
   * TRANSPORT IDENTITY MARKER. Did the caller PRESENT a connection
   * identity, or did the transport fill one in for it?
   *
   * `false` means the flat transport saw no `X-Connection-ID`: its `connectionId` stays
   * undefined end to end and the call is keyed by its own principal. The streamable
   * transport's Mcp-Session-Id is also a substitute, so the marker, not `connectionId`,
   * says whether the client chose an identity.
   *
   * `undefined` means "not a transport that reads request identity" (an in-process caller, a
   * test, a background job); a TRANSPORT must set it (required on TransportRouteContext).
   * Consumed by services/callerIdentityGuard.ts; `connectionId` is NOT rewritten.
   */
  identified?: boolean;
  /**
   * THE CONNECTION ID THE CLIENT DECLARED: the trimmed X-Connection-ID header,
   * undefined when the client sent none. Distinct from `connectionId`, which every transport
   * FILLS IN for a header-less client (the Mcp-Session-Id, 'stdio'; the flat transport leaves it
   * undefined) and which keeps feeding project isolation unchanged. Session keying in resolver mode 'connection'
   * reads ONLY this (via the ambient scope routeExecutor establishes), so a header-less caller
   * is keyed by actor, exactly as in mode 'actor'. Required on TransportRouteContext.
   */
  declaredConnectionId?: string;
  /** W3.2 punch 8: the CallContext a transport built for this call. Required on TransportRouteContext. */
  call?: CallContext;
  /**
   * Sessions Foundation Phase 1: the principal that owns this call, derived at the edge
   * (HTTP bridge X-Actor-ID header / stdio MANDREL_ACTOR env / remote declared header /
   * REST auth `sub`). Threaded ONLY into lazy session creation for attribution — never
   * into resolution in Phase 1.
   */
  actor?: string;
  /**
   * PROJECT BINDING: the raw `X-Mandrel-Project` header this connection
   * declared — an autonomous client stating, as configuration, which project it is scoped
   * to. Undefined for every client that does not configure one (the default, and every
   * human), in which case the process-wide `MANDREL_PROJECT_ID` env is consulted and, if
   * that is unset too, there is NO binding and resolution is untouched.
   * See services/projectBinding.ts for the precedence ladder.
   */
  projectBinding?: string;
  /**
   * THE AGENT LOOP THIS CALL BELONGS TO — the identity a branch POSITION is
   * keyed on, when the caller declares one (`X-Loop-ID`).
   *
   * WHY IT IS NOT `connectionId`: measured 2026-08-27, one `claude` process hosts a
   * coordinator and eight subagents and multiplexes all nine over THREE shared stdio bridge
   * processes, every one of which declares the SAME `X-Connection-ID`. A connection is a
   * TRANSPORT; a loop is an AGENT. Keying position on the transport made one
   * `branch_positions` row the position of nine agents at once.
   *
   * Undefined for every caller that declares none — and then position keying falls back to
   * the connection identity SCOPED BY ACTOR, exactly as `resolvePositionKeys` documents.
   */
  loopId?: string;
  /** The scoped role of the API token behind this call (migration 114, D6); undefined for
   *  full tokens / OAuth / static / in-process. Becomes the ambient `tokenRole`. */
  tokenRole?: CallerTokenRole;
  /** The scoped token's own identity (owner principal), set exactly when `tokenRole` is.
   *  Becomes the ambient `tokenPrincipal`. */
  tokenPrincipal?: string;
}
