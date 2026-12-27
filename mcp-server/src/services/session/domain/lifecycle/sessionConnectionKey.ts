/**
 * THE SESSION CONNECTION KEY — the one place that decides whether the current
 * call's open session is keyed by (actor, connection) or by actor alone.
 *
 * Mode 'connection' keys by the connection id the client DECLARED (X-Connection-ID), and by
 * actor alone for every other caller — exactly as mode 'actor' does. It reads the declared id
 * from the call's ambient scope (established by routeExecutor and by the streamable
 * transport's connect-presence open), NEVER the transport's `connectionId`: that one is
 * filled in for a header-less client (the per-MCP-session
 * Mcp-Session-Id on streamable /mcp, 'stdio'), so keying on it would either collide every
 * header-less caller onto one key or mint a fresh session on every reconnect.
 *
 * No scope (in-process callers, REST, background jobs) → no declared id → actor keying.
 */
import { SESSION_CONFIG } from '../../../../config/sessionConfig.js';
import { ambientDeclaredConnectionId } from '../../../effectiveProjectScope.js';

/** The connection id to key the current call's session by, or undefined for actor keying. */
export function sessionConnectionKey(): string | undefined {
  if (SESSION_CONFIG.resolverMode !== 'connection') return undefined;
  return ambientDeclaredConnectionId();
}
