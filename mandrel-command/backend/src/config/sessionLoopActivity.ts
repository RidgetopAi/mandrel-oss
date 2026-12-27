/**
 * Loop-written session activity — read-model config (an earlier decision
 * items 1/5/6; renders what Sessions live 3a, stores).
 *
 * The mcp-server writes `session_activities` rows with `activity_data.source` set to this
 * marker (mcp-server config/sessionActivityConfig.ts SESSION_ACTIVITY_SOURCE). The Command
 * backend reads Postgres directly, so the marker is spelled here ONCE; the contract test pins
 * it against what the writer stamps.
 */

/** activity_data.source stamped on every loop-written (non-tracker) activity row. */
export const LOOP_ACTIVITY_SOURCE = 'session_activity';

/** Max loop activities returned on one session's detail read (newest first). */
export const LOOP_ACTIVITY_DETAIL_LIMIT = 100;

/**
 * Activity kinds whose declared toSessionId points BACK at the session that gave the work
 * ("← assigned by picker"). Every other kind points FORWARD ("→ handed to walkthrough").
 * Mirrored by the frontend's LOOP_ACTIVITY_CONFIG.linkWording keys; the contract test pins both.
 */
export const LOOP_INBOUND_KINDS = ['assigned', 'received'] as const;
