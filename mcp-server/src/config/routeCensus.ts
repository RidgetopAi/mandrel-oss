/**
 * routeCensus.ts — THE CENSUS of every HTTP route mcp-server mounts
 * (mandrel-refactor Wave 3 step M0; stage3/identity-design.md §6, Track B finding B-6).
 *
 * ## What this is
 *
 * One entry per mounted route (method + path AS MOUNTED), classified by how a request reaches
 * (or fails to reach) the tool pipeline — `routeExecutor` / `routeExecutorInner`:
 *
 *   - `pipeline`  — the handler funnels into routeExecutor (the one place identity, scope and
 *                   attribution are decided). `/mcp`, `/mcp/tools/:toolName`.
 *   - `direct-read` — a GET served outside the pipeline (session analytics, graph provenance, the
 *                   static tool list/schemas), allowed BY NAME and ratcheted on its own ceiling.
 *                   Every direct-read entry is a GET; a write is never direct-read.
 *   - `no-data`   — a write-shaped route that carries no project data (the two dashboard sign-ins),
 *                   exempt BY NAME. Never a GET; every reason starts `NO-DATA:`.
 *   - `side-door` — the handler serves or mutates data WITHOUT that pipeline: raw SQL, or a
 *                   route handler called directly. Every later identity step (M2 shadow
 *                   pipeline, M4 close the side doors, M6 authorize) is measured against this
 *                   set. Authenticated routes that never reach the pipeline are side doors
 *                   even when they touch no project data — those reasons start `NO-DATA:` so
 *                   M4 can see which doors actually carry data. The CLASS is mechanical (not
 *                   pipeline, and carries an auth guard); the prefix is the honest nuance.
 *   - `public`    — no credential by design: health, OAuth discovery, static metadata.
 *
 * NO BEHAVIOUR CHANGE. This file describes the routes; it changes none. A route is added to or
 * removed from mcp-server => this census must change in the SAME commit, because
 * `tests/routeCensus.contract.test.ts` enumerates the REAL Express router stacks (HealthServer
 * built the way the server builds it, never listening) and fails RED on any mounted route that
 * is missing here AND on any entry here that is not mounted.
 *
 * ## Surfaces
 *
 * `health-server` — everything HealthServer.setupRoutes mounts (built with a remote-MCP
 * transport, so `/mcp` is present). `oauth` — what `mountOAuthRoutes` adds when
 * MANDREL_OAUTH_ENABLED=true; absent in the default deployment, so it is censused as its own
 * surface (a route that only exists behind a flag is still a route).
 *
 * ## Reading a side-door reason
 *
 * Every side-door reason names the handler `file:line` (so M4 can go straight to it). The
 * three families named by Track B finding B-6 are marked `B-6`.
 */

export const ROUTE_CLASSES = ['pipeline', 'direct-read', 'no-data', 'side-door', 'public'] as const;
export type RouteClass = (typeof ROUTE_CLASSES)[number];

export const ROUTE_SURFACES = ['health-server', 'oauth'] as const;
export type RouteSurface = (typeof ROUTE_SURFACES)[number];

/**
 * `USE` is a prefix mount (`app.use('/x', handler)`) that answers on its own rather than a
 * method route; `ALL` is `app.all(...)`.
 */
export type CensusMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'ALL' | 'USE';

export interface RouteCensusEntry {
  readonly surface: RouteSurface;
  readonly method: CensusMethod;
  /** The path as mounted (router prefix + route path), e.g. `/api/v2/sessions/:sessionId`. */
  readonly path: string;
  readonly class: RouteClass;
  /** One line: WHY this class. Side doors name the handler file:line. */
  readonly reason: string;
}

/** A side-door, direct-read or no-data reason must name a handler `file.ts:line` (done-when clause 2). */
export const SIDE_DOOR_REASON_LOCATOR = /[A-Za-z][A-Za-z0-9_.-]*\.ts:\d+/;

/** The side doors Track B finding B-6 named; every one is closed, so none remain to carry as `side-door`. */
export const B6_SIDE_DOORS: ReadonlyArray<{ readonly method: CensusMethod; readonly path: string }> = [];
/** …and the whole session analytics family (7 read routes). */
export const B6_SIDE_DOOR_PATH_PREFIX = '/api/v2/sessions';

const H = 'health-server' as const;
const O = 'oauth' as const;

const SESSIONS =
  'B-6: sessionAnalyticsController (api/controllers/sessionAnalyticsController.ts) called directly from the sessions router (api/v2/sessions/sessionRoutes.ts) — db/SessionTracker/SessionAnalyticsHandler, never routeExecutor; ';
const HEALTH = 'unauthenticated liveness/readiness probe (healthServer.ts), reads process/DB/embedding health only';

/**
 * Ratchet ceilings for the non-pipeline classes (direct-read, no-data, side-door, public). A ceiling may ONLY be LOWERED: when a door is
 * closed (route sent through the pipeline) the matching census test goes RED until the ceiling is
 * lowered to the new count in the same commit, so the ceiling always equals the census. Never raise
 * one — send the new route through the pipeline instead. `pipeline` has no ceiling.
 */
export const DIRECT_READ_CEILING = 10;
export const NO_DATA_CEILING = 2;
export const SIDE_DOOR_CEILING = 0;
export const PUBLIC_CEILING = 22;

export const MCP_SERVER_ROUTE_CENSUS: readonly RouteCensusEntry[] = [
  // ── /api/v2/sessions/* — B-6 family 4: sessionAnalyticsController, 7 read routes ───────────────────
  { surface: H, method: 'GET', path: '/api/v2/sessions/active', class: 'direct-read', reason: SESSIONS + 'getActiveSession sessionAnalyticsController.ts:421 (route sessionRoutes.ts:52)' },
  { surface: H, method: 'GET', path: '/api/v2/sessions/stats', class: 'direct-read', reason: SESSIONS + 'getStats sessionAnalyticsController.ts:303 (route sessionRoutes.ts:60)' },
  { surface: H, method: 'GET', path: '/api/v2/sessions/compare', class: 'direct-read', reason: SESSIONS + 'compareSessions sessionAnalyticsController.ts:349 via SessionSummaryRepo (route sessionRoutes.ts:66)' },
  { surface: H, method: 'GET', path: '/api/v2/sessions', class: 'direct-read', reason: SESSIONS + 'listSessions sessionAnalyticsController.ts:177 via SessionSummaryRepo (route sessionRoutes.ts:72)' },
  { surface: H, method: 'GET', path: '/api/v2/sessions/:sessionId/activities', class: 'direct-read', reason: SESSIONS + 'getActivities sessionAnalyticsController.ts:75 (route sessionRoutes.ts:78)' },
  { surface: H, method: 'GET', path: '/api/v2/sessions/:sessionId/files', class: 'direct-read', reason: SESSIONS + 'getFiles sessionAnalyticsController.ts:128 (route sessionRoutes.ts:84)' },
  { surface: H, method: 'GET', path: '/api/v2/sessions/:sessionId', class: 'direct-read', reason: SESSIONS + 'getSessionDetail sessionAnalyticsController.ts:260 via SessionSummaryRepo (route sessionRoutes.ts:91)' },

  // ── /api/decisions/* — decision inbox REST half (decisionsRestRoutes.ts) ───────────────────────
  { surface: H, method: 'GET', path: '/api/decisions', class: 'pipeline', reason: 'execute(\'decision_search\') with a rest CallContext at api/decisionsRestRoutes.ts:157; identity guards apply, no shared-slot fallback' },
  { surface: H, method: 'POST', path: '/api/decisions/:id/answer', class: 'pipeline', reason: 'execute(\'decision_answer\') with a rest CallContext at api/decisionsRestRoutes.ts:184; identity guards apply, no shared-slot fallback' },
  { surface: H, method: 'POST', path: '/api/decisions/:id/discuss', class: 'pipeline', reason: 'execute(\'decision_discuss\') with a rest CallContext at api/decisionsRestRoutes.ts:202; identity guards apply, no shared-slot fallback' },

  // ── authenticated reads outside the pipeline ───────────────────────────────────────────────────
  { surface: H, method: 'GET', path: '/api/v2/graph/provenance', class: 'direct-read', reason: 'healthServer.ts:492 handleProvenanceMeterExpress → readProvenanceMeter (services/provenanceMeter.ts) raw SQL over cross-project edge data, bearerAuth only; read-only' },
  { surface: H, method: 'GET', path: '/mcp/tools/schemas', class: 'direct-read', reason: 'NO-DATA: healthServer.ts:511 handleToolSchemasExpress serves static AIDIS_TOOL_DEFINITIONS (bridgeAuth); reaches no pipeline and no data' },
  { surface: H, method: 'GET', path: '/mcp/tools', class: 'direct-read', reason: 'NO-DATA: healthServer.ts:521 handleToolListExpress serves the static tool list (bridgeAuth); reaches no pipeline and no data' },

  // ── the pipeline ───────────────────────────────────────────────────────────────────────────────
  { surface: H, method: 'POST', path: '/mcp/tools/:toolName', class: 'pipeline', reason: 'healthServer.ts:604 mcpToolExecutor → MandrelMcpServer.executeMcpTool → execute (server/MandrelMcpServer.ts:307); bridgeAuth' },
  { surface: H, method: 'POST', path: '/mcp', class: 'pipeline', reason: 'remote Streamable-HTTP transport (server/remoteMcpTransport.ts:444 handlePost) → registerMcpHandlers → executeMcpTool → execute; bearer/OAuth auth' },
  { surface: H, method: 'GET', path: '/mcp', class: 'pipeline', reason: 'remote MCP session stream (server/remoteMcpTransport.ts:512 handleSessionRequest) — the same transport whose tool calls reach routeExecutor; bearer/OAuth auth' },
  { surface: H, method: 'DELETE', path: '/mcp', class: 'pipeline', reason: 'remote MCP session teardown (server/remoteMcpTransport.ts:512 handleSessionRequest) — the same transport whose tool calls reach routeExecutor; bearer/OAuth auth' },

  // ── public: no credential by design ────────────────────────────────────────────────────────────
  { surface: H, method: 'GET', path: '/api/v2/meta/ai-models', class: 'public', reason: 'static AI_MODELS config list (healthServer.ts:173), no project data' },
  { surface: H, method: 'GET', path: '/api/v2/meta/guidance', class: 'public', reason: 'registry-generated orientation + capture-policy guidance (healthServer.ts:180); unauthenticated by the coordinator ruling 2026-11-07, holds only op names already public on the tool list' },
  { surface: H, method: 'USE', path: '/v2/mcp', class: 'public', reason: 'static V2 API version/health/tool-name stub (healthServer.ts:681 handleV2McpExpress); every other path answers 404; no data' },
  { surface: H, method: 'GET', path: '/healthz', class: 'public', reason: HEALTH },
  { surface: H, method: 'GET', path: '/health', class: 'public', reason: HEALTH },
  { surface: H, method: 'GET', path: '/readyz', class: 'public', reason: HEALTH },
  { surface: H, method: 'GET', path: '/livez', class: 'public', reason: HEALTH },
  { surface: H, method: 'GET', path: '/health/mcp', class: 'public', reason: HEALTH },
  { surface: H, method: 'GET', path: '/health/database', class: 'public', reason: HEALTH },
  { surface: H, method: 'GET', path: '/health/embeddings', class: 'public', reason: HEALTH },
  { surface: H, method: 'GET', path: '/health/reaper', class: 'public', reason: HEALTH + ' (idle-reaper liveness)' },

  { surface: H, method: 'POST', path: '/internal/dashboard-auth/sign-in', class: 'no-data', reason: 'NO-DATA: OAuth-disabled twin of the dashboard sign-in (server/dashboardAuthRoutes.ts:170 mountDashboardAuthDisabled) — static service token, answers a constant `not-enabled`; touches no data and never reaches the pipeline' },

  // ── oauth surface (only when MANDREL_OAUTH_ENABLED=true) ───────────────────────────────────────
  { surface: O, method: 'USE', path: '/.well-known', class: 'public', reason: 'CORS middleware for the discovery documents (server/oauthRoutes.ts:114); answers nothing itself' },
  { surface: O, method: 'USE', path: '/api/oauth', class: 'public', reason: 'CORS middleware for the better-auth base path (server/oauthRoutes.ts:115); answers nothing itself' },
  { surface: O, method: 'GET', path: '/.well-known/oauth-authorization-server', class: 'public', reason: 'OAuth authorization-server discovery document (server/oauthRoutes.ts:124)' },
  { surface: O, method: 'GET', path: '/.well-known/openid-configuration', class: 'public', reason: 'OpenID configuration discovery document (server/oauthRoutes.ts:125)' },
  { surface: O, method: 'GET', path: '/.well-known/oauth-protected-resource', class: 'public', reason: 'RFC 9728 protected-resource metadata (server/oauthRoutes.ts:126)' },
  { surface: O, method: 'GET', path: '/sign-in', class: 'public', reason: 'server-rendered OAuth sign-in page (server/oauthRoutes.ts:132); a login page cannot require a login' },
  { surface: O, method: 'GET', path: '/consent', class: 'public', reason: 'server-rendered OAuth consent page (server/oauthRoutes.ts:136); better-auth checks the session itself' },
  { surface: O, method: 'GET', path: '/sign-in/set-password', class: 'public', reason: 'one-time set-password page, link-token gated by the page itself (server/setPasswordPage.ts:151)' },
  { surface: O, method: 'POST', path: '/sign-in/set-password/status', class: 'public', reason: 'read-only set-password token validity check, per-client rate limited (server/setPasswordPage.ts:158)' },
  { surface: O, method: 'POST', path: '/internal/dashboard-auth/sign-in', class: 'no-data', reason: 'NO-DATA: Command-backend dashboard login check (server/dashboardAuthRoutes.ts:133) — static service token only, asks better-auth whether email+password match; touches no project data and never reaches the pipeline' },
  { surface: O, method: 'POST', path: '/api/oauth/oauth2/register', class: 'public', reason: 'dynamic-client-registration cap middleware (server/oauthRoutes.ts:153) in front of the better-auth handler; OAuth DCR is unauthenticated by spec' },
  { surface: O, method: 'ALL', path: '/api/oauth/*splat', class: 'public', reason: 'the better-auth OAuth 2.1 authorization server (server/oauthRoutes.ts:157); each endpoint enforces its own OAuth semantics' },
];
