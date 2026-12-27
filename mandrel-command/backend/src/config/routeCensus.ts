/**
 * routeCensus.ts — THE CENSUS of every HTTP route the Command backend serves
 * (mandrel-refactor Wave 3 step M0; stage3/identity-design.md §6, Track B finding B-6).
 * The mcp-server half lives at mcp-server/src/config/routeCensus.ts; the two are deliberately
 * separate files (separate packages) with the same vocabulary.
 *
 * One entry per route, METHOD + path AS MOUNTED, classified by how a request reaches (or fails
 * to reach) the mcp-server tool pipeline (`routeExecutor` / `routeExecutorInner`):
 *
 *   - `pipeline`  — the route's WRITE path forwards to mcp-server through McpService.callTool /
 *                   McpProxyService, i.e. lands on `/mcp/tools/:toolName` and so on routeExecutor.
 *                   Pre-checks and read-backs on the backend's own DB do not demote a route whose
 *                   mutation is the forwarded call; the reason says when that is the case.
 *   - `direct-read` — a READ served from the backend's own DB, or forwarded outside the tool
 *                   pipeline (e.g. mcp-server's `/api/v2/sessions/*`), allowed BY NAME and ratcheted
 *                   on its own ceiling. Every direct-read entry is a GET; a write is never
 *                   direct-read. `NO-DATA:` reasons keep their meaning here.
 *   - `identity-store` — a WRITE to the dashboard login store (users, sessions, project access, API
 *                   tokens) on the backend's own DB, exempt BY NAME until principals replace the
 *                   login store. Never a GET; every reason says 'until principals replace them'.
 *   - `no-data`   — a WRITE that carries no project data (in-memory UI error sink, SSE ticket
 *                   mint), exempt BY NAME. Never a GET; every reason starts `NO-DATA:`.
 *   - `side-door` — the handler WRITES (or, historically, reads) WITHOUT that pipeline: the backend's own DB
 *                   (raw SQL / its services), or a forward that does not land on routeExecutor
 *                   (`/api/v2/sessions/*`: mcp-server's own side doors). Every
 *                   authenticated route that never reaches the pipeline is a side door even when
 *                   it touches no project data — those reasons start `NO-DATA:` so M4 can see
 *                   which doors actually carry data. The class is mechanical; the prefix is the
 *                   honest nuance.
 *   - `public`    — no credential by design: the routes that declare
 *                   `declareIntentionallyUnauthenticated` (middleware/authz.ts).
 *
 * Every side-door and direct-read reason names its handler/route `file:line` (relative to src/).
 *
 * NO BEHAVIOUR CHANGE: this file describes the routes; it changes none. The contract test
 * `__tests__/routeCensus.test.ts` walks the REAL `app` exported by server.ts (via
 * `__tests__/helpers/routeCensus.ts`, never listening) and goes RED on any mounted route missing
 * here, and on any entry here that is not mounted.
 */

/** An identity-store reason must carry this phrase. */
export const IDENTITY_STORE_REASON_PHRASE = 'until principals replace them';
/** A no-data reason must start with this prefix. */
export const NO_DATA_REASON_PREFIX = 'NO-DATA:';

export const ROUTE_CLASSES = ['pipeline', 'direct-read', 'identity-store', 'no-data', 'side-door', 'public'] as const;
export type RouteClass = (typeof ROUTE_CLASSES)[number];

export interface RouteCensusEntry {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** The path as mounted, e.g. `/api/tasks/:id`. */
  readonly path: string;
  readonly class: RouteClass;
  /** One line: WHY this class. Side doors name the handler file:line. */
  readonly reason: string;
}

/** A side-door, direct-read, identity-store or no-data reason must name a `file.ts:line` locator. */
export const SIDE_DOOR_REASON_LOCATOR = /[A-Za-z][A-Za-z0-9_.-]*\.ts:\d+/;

/**
 * Ratchet ceilings for the non-pipeline classes (direct-read, identity-store, no-data, side-door, public). A ceiling may ONLY be LOWERED: when a door is
 * closed (route sent through the pipeline) the matching census test goes RED until the ceiling is
 * lowered to the new count in the same commit, so the ceiling always equals the census. Never raise
 * one — send the new route through the pipeline instead. `pipeline` has no ceiling.
 */
export const DIRECT_READ_CEILING = 84;
export const IDENTITY_STORE_CEILING = 11;
export const NO_DATA_CEILING = 2;
export const SIDE_DOOR_CEILING = 0;
export const PUBLIC_CEILING = 7;

export const COMMAND_BACKEND_ROUTE_CENSUS: readonly RouteCensusEntry[] = [
  { method: "GET", path: "/api/feature-flags", class: "public", reason: "unauthenticated by declaration (server.ts:51): edge probe + pre-login SPA read; serves flag names + version only" },
  { method: "GET", path: "/api/resolve/:id", class: "direct-read", reason: "record resolver via direct backend-DB queries; read-only, no mcp-server hop [route routes/resolveJson.ts:50]" },
  { method: "GET", path: "/api/db-status", class: "direct-read", reason: "NO-DATA: authenticated build/DB-status probe; no project data [route routes/health.ts:84]" },
  { method: "GET", path: "/api/version", class: "direct-read", reason: "NO-DATA: authenticated build/DB-status probe; no project data [route routes/health.ts:85]" },
  { method: "GET", path: "/api/health", class: "public", reason: "unauthenticated by declaration: container healthcheck + deploy smoke checks; bare verdict only" },
  { method: "GET", path: "/api/healthz", class: "public", reason: "unauthenticated by declaration: readiness prober, per-check up/down only" },
  { method: "GET", path: "/api/livez", class: "public", reason: "unauthenticated by declaration: process-liveness prober, alive/uptime only" },
  { method: "GET", path: "/api/readyz", class: "public", reason: "unauthenticated by declaration: readiness prober, ready/not-ready only" },
  { method: "GET", path: "/api/openapi/openapi.json", class: "direct-read", reason: "NO-DATA: authenticated OpenAPI document/docs UI; no project data [route routes/openapi.ts:88]" },
  { method: "GET", path: "/api/openapi/docs", class: "direct-read", reason: "NO-DATA: authenticated OpenAPI document/docs UI; no project data [route routes/openapi.ts:123]" },
  { method: "GET", path: "/api/openapi", class: "direct-read", reason: "NO-DATA: authenticated OpenAPI document/docs UI; no project data [route routes/openapi.ts:139]" },
  { method: "GET", path: "/api/openapi/postman.json", class: "direct-read", reason: "NO-DATA: authenticated OpenAPI document/docs UI; no project data [route routes/openapi.ts:168]" },
  { method: "POST", path: "/api/auth/login", class: "public", reason: "unauthenticated by declaration: login IS the credential exchange; rate-limited by authLimiter" },
  { method: "POST", path: "/api/auth/logout", class: "identity-store", reason: "login-store exemption until principals replace them: backend-owned users/session tables through AuthService on the backend DB (the dashboard login store); no mcp-server hop [route routes/auth.ts:378]" },
  { method: "GET", path: "/api/auth/profile", class: "direct-read", reason: "backend-owned users/session tables through AuthService on the backend DB (the dashboard login store); no mcp-server hop [route routes/auth.ts:429]" },
  { method: "POST", path: "/api/auth/refresh", class: "identity-store", reason: "login-store exemption until principals replace them: backend-owned users/session tables through AuthService on the backend DB (the dashboard login store); no mcp-server hop [route routes/auth.ts:484]" },
  { method: "POST", path: "/api/auth/register", class: "identity-store", reason: "login-store exemption until principals replace them: backend-owned users/session tables through AuthService on the backend DB (the dashboard login store); no mcp-server hop [route routes/auth.ts:593]" },
  { method: "PUT", path: "/api/users/profile", class: "identity-store", reason: "login-store exemption until principals replace them: backend-owned users/project_members tables through AuthService/UserService/ProjectAccessService directly on the backend DB; the identity store itself, no mcp-server hop [route routes/users.ts:71]" },
  { method: "POST", path: "/api/users/change-password", class: "identity-store", reason: "login-store exemption until principals replace them: backend-owned users/project_members tables through AuthService/UserService/ProjectAccessService directly on the backend DB; the identity store itself, no mcp-server hop [route routes/users.ts:223]" },
  { method: "GET", path: "/api/users/preferences", class: "direct-read", reason: "backend-owned users/project_members tables through AuthService/UserService/ProjectAccessService directly on the backend DB; the identity store itself, no mcp-server hop [route routes/users.ts:307]" },
  { method: "PATCH", path: "/api/users/preferences", class: "identity-store", reason: "login-store exemption until principals replace them: backend-owned users/project_members tables through AuthService/UserService/ProjectAccessService directly on the backend DB; the identity store itself, no mcp-server hop [route routes/users.ts:374]" },
  { method: "POST", path: "/api/users/revoke-sessions", class: "identity-store", reason: "login-store exemption until principals replace them: backend-owned users/project_members tables through AuthService/UserService/ProjectAccessService directly on the backend DB; the identity store itself, no mcp-server hop [route routes/users.ts:483]" },
  { method: "GET", path: "/api/users/:userId/project-access", class: "direct-read", reason: "backend-owned users/project_members tables through AuthService/UserService/ProjectAccessService directly on the backend DB; the identity store itself, no mcp-server hop [route routes/users.ts:561]" },
  { method: "POST", path: "/api/users/:userId/project-access", class: "identity-store", reason: "login-store exemption until principals replace them: backend-owned users/project_members tables through AuthService/UserService/ProjectAccessService directly on the backend DB; the identity store itself, no mcp-server hop [route routes/users.ts:578]" },
  { method: "DELETE", path: "/api/users/:userId/project-access/:projectId", class: "identity-store", reason: "login-store exemption until principals replace them: backend-owned users/project_members tables through AuthService/UserService/ProjectAccessService directly on the backend DB; the identity store itself, no mcp-server hop [route routes/users.ts:608]" },
  { method: "GET", path: "/api/api-tokens", class: "direct-read", reason: "backend-owned api_tokens table through ApiTokenService on the backend DB; the token issuer itself, no mcp-server hop [route routes/apiTokens.ts:104]" },
  { method: "POST", path: "/api/api-tokens", class: "identity-store", reason: "login-store exemption until principals replace them: backend-owned api_tokens table through ApiTokenService on the backend DB; the token issuer itself, no mcp-server hop [route routes/apiTokens.ts:172]" },
  { method: "DELETE", path: "/api/api-tokens/:id", class: "identity-store", reason: "login-store exemption until principals replace them: backend-owned api_tokens table through ApiTokenService on the backend DB; the token issuer itself, no mcp-server hop [route routes/apiTokens.ts:235]" },
  { method: "GET", path: "/api/contexts", class: "direct-read", reason: "searchContexts: a text query goes to McpService.callTool context_search (controllers/context.ts:148) but the unfiltered list path reads ContextService.searchContexts raw SQL (controllers/context.ts:111) \u2014 a direct data path exists, so side door (read-only) [route routes/contexts.ts:100]" },
  { method: "POST", path: "/api/contexts", class: "pipeline", reason: "createContext \u2192 McpService.callTool context_store (controllers/context.ts:680) [route routes/contexts.ts:141]" },
  { method: "GET", path: "/api/contexts/stats", class: "direct-read", reason: "ContextService direct backend-DB queries; read-only, no mcp-server hop [handler controllers/context.ts:529; route routes/contexts.ts:166]" },
  { method: "GET", path: "/api/contexts/weekly-velocity", class: "direct-read", reason: "ContextService direct backend-DB queries; read-only, no mcp-server hop [handler controllers/context.ts:550; route routes/contexts.ts:167]" },
  { method: "GET", path: "/api/contexts/export", class: "direct-read", reason: "ContextService direct backend-DB queries; read-only, no mcp-server hop [handler controllers/context.ts:573; route routes/contexts.ts:168]" },
  { method: "GET", path: "/api/contexts/:id", class: "direct-read", reason: "ContextService direct backend-DB queries; read-only, no mcp-server hop [handler controllers/context.ts:200; route routes/contexts.ts:253]" },
  { method: "PUT", path: "/api/contexts/:id", class: "pipeline", reason: "updateContext \u2192 ContextService.updateContext \u2192 McpService.callTool context_update (services/context.ts:419/:433); controller pre-reads use pool [route routes/contexts.ts:254]" },
  { method: "DELETE", path: "/api/contexts/:id", class: "pipeline", reason: "deleteContext \u2192 ContextService.deleteContext \u2192 McpService.callTool context_delete (services/context.ts) [route routes/contexts.ts:264]" },
  { method: "POST", path: "/api/contexts/:id/restore", class: "pipeline", reason: "restoreContext \u2192 ContextService.restoreContext \u2192 McpService.callTool context_restore (services/context.ts) [route routes/contexts.ts:290]" },
  { method: "DELETE", path: "/api/contexts/bulk/delete", class: "pipeline", reason: "bulkDeleteContexts \u2192 ContextService.bulkDeleteContexts \u2192 McpService.callTool context_bulk_delete (services/contextBulkArchive.ts:34); the scope read stays on the pool [route routes/contexts.ts:321]" },
  { method: "POST", path: "/api/contexts/bulk/update", class: "pipeline", reason: "bulkUpdateContexts \u2192 ContextService.bulkUpdateContexts \u2192 McpService.callTool context_update (services/context.ts:639/:644) [route routes/contexts.ts:344]" },
  { method: "GET", path: "/api/contexts/:id/related", class: "direct-read", reason: "ContextService direct backend-DB queries; read-only, no mcp-server hop [handler controllers/context.ts:608; route routes/contexts.ts:379]" },
  { method: "GET", path: "/api/contexts/:id/links", class: "direct-read", reason: "ContextService direct backend-DB queries; read-only, no mcp-server hop [handler controllers/context.ts:637; route routes/contexts.ts:416]" },
  { method: "GET", path: "/api/projects", class: "direct-read", reason: "ProjectService direct backend-DB queries; read-only, no mcp-server hop [handler controllers/project.ts:49; route routes/projects.ts:191]" },
  { method: "POST", path: "/api/projects", class: "pipeline", reason: "createProject \u2192 ProjectService.createProject \u2192 McpService.callTool project_create with X-Mandrel-Delegated-By (services/project.ts); never a raw INSERT [route routes/projects.ts:192]" },
  { method: "GET", path: "/api/projects/stats", class: "direct-read", reason: "ProjectService direct backend-DB queries; read-only, no mcp-server hop [handler controllers/project.ts:375; route routes/projects.ts:218]" },
  { method: "GET", path: "/api/projects/sessions/all", class: "direct-read", reason: "ProjectService direct backend-DB queries; read-only, no mcp-server hop [handler controllers/project.ts:317; route routes/projects.ts:254]" },
  { method: "GET", path: "/api/projects/sessions/latest", class: "direct-read", reason: "ProjectService direct backend-DB queries; read-only, no mcp-server hop [handler controllers/project.ts:357; route routes/projects.ts:279]" },
  { method: "GET", path: "/api/projects/:id", class: "direct-read", reason: "ProjectService direct backend-DB queries; read-only, no mcp-server hop [handler controllers/project.ts:74; route routes/projects.ts:461]" },
  { method: "PUT", path: "/api/projects/:id", class: "pipeline", reason: "updateProject \u2192 ProjectService.updateProject \u2192 McpService.callTool project_update (services/project.ts) [route routes/projects.ts:462]" },
  { method: "DELETE", path: "/api/projects/:id", class: "pipeline", reason: "deleteProject \u2192 ProjectService.deleteProject \u2192 McpService.callTool project_delete (services/project.ts:484); never a raw DELETE [route routes/projects.ts:483]" },
  { method: "GET", path: "/api/projects/:id/insights", class: "direct-read", reason: "ProjectService direct backend-DB queries; read-only, no mcp-server hop [handler controllers/project.ts:397; route routes/projects.ts:507]" },
  { method: "GET", path: "/api/projects/:id/sessions", class: "direct-read", reason: "ProjectService direct backend-DB queries; read-only, no mcp-server hop [handler controllers/project.ts:293; route routes/projects.ts:531]" },
  { method: "GET", path: "/api/sessions/current", class: "direct-read", reason: "getCurrentSession raw pool.query (controllers/session.ts:289); no mcp-server hop [route routes/sessions.ts:43]" },
  { method: "GET", path: "/api/sessions/stats", class: "direct-read", reason: "sessions/analytics read with raw pool.query (controllers/session.ts); no mcp-server hop [handler controllers/session.ts:546; route routes/sessions.ts:98]" },
  { method: "GET", path: "/api/sessions", class: "direct-read", reason: "sessions/analytics read with raw pool.query (controllers/session.ts); no mcp-server hop [handler controllers/session.ts:497; route routes/sessions.ts:144]" },
  { method: "GET", path: "/api/sessions/analytics", class: "direct-read", reason: "sessions/analytics read with raw pool.query (controllers/session.ts); no mcp-server hop [handler controllers/session.ts:59; route routes/sessions.ts:147]" },
  { method: "GET", path: "/api/sessions/trends", class: "direct-read", reason: "sessions/analytics read with raw pool.query (controllers/session.ts); no mcp-server hop [handler controllers/session.ts:89; route routes/sessions.ts:148]" },
  { method: "GET", path: "/api/sessions/contexts-by-actor", class: "direct-read", reason: "sessions/analytics read with raw pool.query (controllers/session.ts); no mcp-server hop [handler controllers/session.ts:130; route routes/sessions.ts:149]" },
  { method: "GET", path: "/api/sessions/productive", class: "direct-read", reason: "sessions/analytics read with raw pool.query (controllers/session.ts); no mcp-server hop [handler controllers/session.ts:162; route routes/sessions.ts:150]" },
  { method: "GET", path: "/api/sessions/token-patterns", class: "direct-read", reason: "sessions/analytics read with raw pool.query (controllers/session.ts); no mcp-server hop [handler controllers/session.ts:195; route routes/sessions.ts:151]" },
  { method: "GET", path: "/api/sessions/summaries", class: "direct-read", reason: "sessions/analytics read with raw pool.query (controllers/session.ts); no mcp-server hop [handler controllers/session.ts:222; route routes/sessions.ts:152]" },
  { method: "GET", path: "/api/sessions/stats-by-period", class: "direct-read", reason: "sessions/analytics read with raw pool.query (controllers/session.ts); no mcp-server hop [handler controllers/session.ts:250; route routes/sessions.ts:153]" },
  { method: "GET", path: "/api/sessions/:id", class: "direct-read", reason: "sessions/analytics read with raw pool.query (controllers/session.ts); no mcp-server hop [handler controllers/session.ts:30; route routes/sessions.ts:249]" },
  { method: "POST", path: "/api/tasks/:id/attachments", class: "pipeline", reason: "upload \u2192 TaskAttachmentService.create \u2192 McpService.callTool attachment_put (services/taskAttachment.ts:171); the project lookup uses pool [route routes/taskAttachments.ts:181]" },
  { method: "GET", path: "/api/tasks/:id/attachments", class: "direct-read", reason: "task attachment metadata list read in backend tables through TaskAttachmentService; no mcp-server hop [handler controllers/taskAttachment.ts:127; route routes/taskAttachments.ts:220]" },
  { method: "GET", path: "/api/tasks", class: "direct-read", reason: "TaskService direct backend-DB queries; read-only, no mcp-server hop [handler controllers/task.ts:41; route routes/tasks.ts:49]" },
  { method: "GET", path: "/api/tasks/stats", class: "direct-read", reason: "TaskService direct backend-DB queries; read-only, no mcp-server hop [handler controllers/task.ts:371; route routes/tasks.ts:50]" },
  { method: "GET", path: "/api/tasks/lead-time", class: "direct-read", reason: "TaskService direct backend-DB queries; read-only, no mcp-server hop [handler controllers/task.ts:396; route routes/tasks.ts:51]" },
  { method: "GET", path: "/api/tasks/throughput", class: "direct-read", reason: "TaskService direct backend-DB queries; read-only, no mcp-server hop [handler controllers/task.ts:425; route routes/tasks.ts:52]" },
  { method: "GET", path: "/api/tasks/completed-by-actor", class: "direct-read", reason: "TaskService direct backend-DB queries; read-only, no mcp-server hop [handler controllers/task.ts:455; route routes/tasks.ts:53]" },
  { method: "GET", path: "/api/tasks/actor-options", class: "direct-read", reason: "TaskService direct backend-DB queries; read-only, no mcp-server hop [handler controllers/task.ts:488; route routes/tasks.ts:56]" },
  { method: "POST", path: "/api/tasks", class: "pipeline", reason: "createTask \u2192 TaskService.createTask \u2192 McpService.callTool task_create (services/task.ts:740) [route routes/tasks.ts:57]" },
  { method: "POST", path: "/api/tasks/bulk-update", class: "pipeline", reason: "bulkUpdateTasks \u2192 TaskService.bulkUpdateStatus \u2192 McpService.callTool (services/task.ts:1605); pool reads only for pre-checks [route routes/tasks.ts:58]" },
  { method: "POST", path: "/api/tasks/bulk/move", class: "pipeline", reason: "bulkMoveToProject \u2192 TaskService.bulkMoveToProject \u2192 McpService.callTool (services/task.ts:1737); pool reads only for pre-checks [route routes/tasks.ts:59]" },
  { method: "GET", path: "/api/tasks/:id", class: "direct-read", reason: "TaskService direct backend-DB queries; read-only, no mcp-server hop [handler controllers/task.ts:124; route routes/tasks.ts:62]" },
  { method: "PUT", path: "/api/tasks/:id", class: "pipeline", reason: "updateTask \u2192 TaskService.updateTask \u2192 McpService.callTool task_update (services/task.ts:890) [route routes/tasks.ts:63]" },
  { method: "DELETE", path: "/api/tasks/:id", class: "pipeline", reason: "deleteTask \u2192 TaskService.deleteTask \u2192 McpService.callTool task_delete (services/task.ts:970) with the row's own projectId, no force, so a live claim answers 409 [route routes/tasks.ts:67]" },
  { method: "POST", path: "/api/tasks/:id/restore", class: "pipeline", reason: "restoreTask \u2192 TaskService.restoreTask \u2192 McpService.callTool task_restore (services/task.ts:1024) with the row's own projectId [route routes/tasks.ts:68]" },
  { method: "GET", path: "/api/tasks/:id/dependencies", class: "direct-read", reason: "TaskService direct backend-DB queries; read-only, no mcp-server hop [handler controllers/task.ts:507; route routes/tasks.ts:71]" },
  { method: "GET", path: "/api/tasks/:id/links", class: "direct-read", reason: "TaskService direct backend-DB queries; read-only, no mcp-server hop [handler controllers/task.ts:533; route routes/tasks.ts:72]" },
  { method: "POST", path: "/api/tasks/:id/assign", class: "pipeline", reason: "assignTask \u2192 TaskService.updateTask \u2192 McpService.callTool task_update (controllers/task.ts:639 \u2192 services/task.ts:890) [route routes/tasks.ts:73]" },
  { method: "POST", path: "/api/tasks/:id/status", class: "pipeline", reason: "updateTaskStatus \u2192 TaskService.updateTask \u2192 McpService.callTool task_update (controllers/task.ts:714 \u2192 services/task.ts:890) [route routes/tasks.ts:74]" },
  { method: "GET", path: "/api/decisions", class: "pipeline", reason: "searchDecisions \u2192 McpService.callTool decision_search (controllers/decision.ts:136) [route routes/decisions.ts:101]" },
  { method: "POST", path: "/api/decisions", class: "pipeline", reason: "recordDecision \u2192 McpService.callTool decision_record (controllers/decision.ts:41) [route routes/decisions.ts:119]" },
  { method: "GET", path: "/api/decisions/stats", class: "pipeline", reason: "getDecisionStats \u2192 McpService.callTool decision_stats (controllers/decision.ts:199) [route routes/decisions.ts:151]" },
  { method: "GET", path: "/api/decisions/:id", class: "pipeline", reason: "getDecision \u2192 McpService.callTool decision_get (controllers/decision.ts:244) [route routes/decisions.ts:213]" },
  { method: "PUT", path: "/api/decisions/:id", class: "pipeline", reason: "updateDecision \u2192 McpService.callTool decision_update (controllers/decision.ts:318) [route routes/decisions.ts:214]" },
  { method: "DELETE", path: "/api/decisions/:id", class: "pipeline", reason: "deleteDecision \u2192 McpService.callTool decision_delete (controllers/decision.ts:565) with the row's own projectId [route routes/decisions.ts:222]" },
  { method: "POST", path: "/api/decisions/:id/restore", class: "pipeline", reason: "restoreDecision \u2192 McpService.callTool decision_restore (controllers/decision.ts:620) with the row's own projectId [route routes/decisions.ts:248]" },
  { method: "POST", path: "/api/decisions/:id/answer", class: "pipeline", reason: "answerDecision \u2192 McpService.callTool (controllers/decision.ts:400) with the logged-in actor \u2014 reaches mcp-server /mcp/tools/*, i.e. routeExecutor, unlike the mcp-server REST twin [route routes/decisions.ts:286]" },
  { method: "POST", path: "/api/decisions/:id/discuss", class: "pipeline", reason: "discussDecision \u2192 McpService.callTool (controllers/decision.ts:456) \u2014 reaches routeExecutor via /mcp/tools/* [route routes/decisions.ts:320]" },
  { method: "GET", path: "/api/decisions/:id/links", class: "direct-read", reason: "getDecisionLinks \u2192 LinkService.getLinksForRecord raw SQL read (controllers/decision.ts:506) [route routes/decisions.ts:348]" },
  { method: "GET", path: "/api/dashboard/stats", class: "direct-read", reason: "dashboard aggregates via direct backend-DB queries (controllers/dashboard); read-only, no mcp-server hop [handler controllers/dashboard.ts:25; route routes/dashboard.ts:59]" },
  { method: "GET", path: "/api/day-summary", class: "direct-read", reason: "day-summary aggregates via direct backend-DB queries; read-only, no mcp-server hop [handler controllers/daySummary.ts:34; route routes/daySummary.ts:17]" },
  { method: "GET", path: "/api/ui-config", class: "direct-read", reason: "NO-DATA: authenticated static UI config [route routes/uiConfig.ts:15]" },
  { method: "GET", path: "/api/momentum-series", class: "direct-read", reason: "momentum series via direct backend-DB queries; read-only, no mcp-server hop [handler controllers/momentumSeries.ts:87; route routes/momentumSeries.ts:17]" },
  { method: "GET", path: "/api/monitoring/drift-fixture-ping", class: "direct-read", reason: "NO-DATA: authenticated in-memory monitor / service-health reads [route routes/monitoring.ts:30]" },
  { method: "GET", path: "/api/monitoring/health", class: "direct-read", reason: "NO-DATA: authenticated in-memory monitor / service-health reads [handler controllers/monitoring.ts:9; route routes/monitoring.ts:53]" },
  { method: "GET", path: "/api/monitoring/metrics", class: "direct-read", reason: "NO-DATA: authenticated in-memory monitor / service-health reads [handler controllers/monitoring.ts:29; route routes/monitoring.ts:74]" },
  { method: "GET", path: "/api/monitoring/trends", class: "direct-read", reason: "NO-DATA: authenticated in-memory monitor / service-health reads [handler controllers/monitoring.ts:49; route routes/monitoring.ts:102]" },
  { method: "POST", path: "/api/monitoring/errors", class: "no-data", reason: "NO-DATA: recordUiError appends a UI error to the in-memory monitor (routes/monitoring.ts:121) [route routes/monitoring.ts:121]" },
  { method: "GET", path: "/api/monitoring/services", class: "direct-read", reason: "NO-DATA: authenticated in-memory monitor / service-health reads [route routes/monitoring.ts:153]" },
  { method: "GET", path: "/api/monitoring/services/:serviceName", class: "direct-read", reason: "NO-DATA: authenticated in-memory monitor / service-health reads [route routes/monitoring.ts:193]" },
  { method: "GET", path: "/api/monitoring/stats", class: "direct-read", reason: "NO-DATA: authenticated in-memory monitor / service-health reads [route routes/monitoring.ts:226]" },
  { method: "GET", path: "/api/monitoring/alerts", class: "direct-read", reason: "NO-DATA: authenticated in-memory monitor / service-health reads [route routes/monitoring.ts:266]" },
  { method: "GET", path: "/api/embedding/list", class: "direct-read", reason: "embedding/vector reads via direct backend-DB queries; read-only, no mcp-server hop [route routes/embedding.ts:130]" },
  { method: "GET", path: "/api/embedding/similarity", class: "direct-read", reason: "embedding/vector reads via direct backend-DB queries; read-only, no mcp-server hop [route routes/embedding.ts:196]" },
  { method: "GET", path: "/api/embedding/projection", class: "direct-read", reason: "embedding/vector reads via direct backend-DB queries; read-only, no mcp-server hop [route routes/embedding.ts:273]" },
  { method: "GET", path: "/api/embedding/cluster", class: "direct-read", reason: "embedding/vector reads via direct backend-DB queries; read-only, no mcp-server hop [route routes/embedding.ts:345]" },
  { method: "GET", path: "/api/embedding/metrics", class: "direct-read", reason: "embedding/vector reads via direct backend-DB queries; read-only, no mcp-server hop [route routes/embedding.ts:411]" },
  { method: "GET", path: "/api/embedding/relationships", class: "direct-read", reason: "embedding/vector reads via direct backend-DB queries; read-only, no mcp-server hop [route routes/embedding.ts:471]" },
  { method: "GET", path: "/api/embedding/knowledge-gaps", class: "direct-read", reason: "embedding/vector reads via direct backend-DB queries; read-only, no mcp-server hop [route routes/embedding.ts:518]" },
  { method: "GET", path: "/api/embedding/usage", class: "direct-read", reason: "embedding/vector reads via direct backend-DB queries; read-only, no mcp-server hop [route routes/embedding.ts:565]" },
  { method: "POST", path: "/api/events/ticket", class: "no-data", reason: "NO-DATA: mints an SSE ticket for the logged-in user (routes/events.ts:54); no project data [route routes/events.ts:54]" },
  { method: "GET", path: "/api/events", class: "direct-read", reason: "NO-DATA: SSE stream / stats of the backend itself [route routes/events.ts:118]" },
  { method: "GET", path: "/api/events/stats", class: "direct-read", reason: "NO-DATA: SSE stream / stats of the backend itself [route routes/events.ts:141]" },
  { method: "GET", path: "/api/events/clients", class: "direct-read", reason: "NO-DATA: SSE stream / stats of the backend itself [route routes/events.ts:168]" },
  { method: "GET", path: "/api/git/session/:sessionId/stats", class: "direct-read", reason: "git session stats via direct backend-DB queries; no mcp-server hop [handler controllers/git.ts:229; route routes/git.ts:58]" },
  { method: "POST", path: "/api/feedback", class: "pipeline", reason: "submit \u2192 McpService.callTool mandrel_feedback as the logged-in user (routes/feedback.ts:95); never a raw INSERT [route routes/feedback.ts:28]" },
  { method: "GET", path: "/api/feedback", class: "direct-read", reason: "raw pool.query SELECT on feedback (routes/feedback.ts:157, route :141) [route routes/feedback.ts:141]" },
  { method: "GET", path: "/api/treewalker/thread", class: "direct-read", reason: "TreeWalkerService direct backend-DB queries reads; read-only, no mcp-server hop [handler controllers/treewalker.ts:39; route routes/treewalker.ts:51]" },
  { method: "GET", path: "/api/treewalker/trunk", class: "direct-read", reason: "TreeWalkerService direct backend-DB queries reads; read-only, no mcp-server hop [handler controllers/treewalker.ts:56; route routes/treewalker.ts:68]" },
  { method: "GET", path: "/api/treewalker/branches", class: "direct-read", reason: "TreeWalkerService direct backend-DB queries reads; read-only, no mcp-server hop [handler controllers/treewalker.ts:72; route routes/treewalker.ts:110]" },
  { method: "PUT", path: "/api/treewalker/branches/:spineId/pin", class: "pipeline", reason: "pinBranch \u2192 TreeWalkerTiersService.pinBranch \u2192 McpService.callTool branch_pin as the logged-in user (services/treewalkerTiers.ts:618); never a raw INSERT [route routes/treewalker.ts:151]" },
  { method: "DELETE", path: "/api/treewalker/branches/:spineId/pin", class: "pipeline", reason: "unpinBranch \u2192 TreeWalkerTiersService.unpinBranch \u2192 McpService.callTool branch_pin pinned:false as the logged-in user (services/treewalkerTiers.ts:618); never a raw DELETE [route routes/treewalker.ts:154]" },
  { method: "GET", path: "/api/treewalker/:anchorId/thread", class: "direct-read", reason: "TreeWalkerService direct backend-DB queries reads; read-only, no mcp-server hop [handler controllers/treewalker.ts:146; route routes/treewalker.ts:177]" },
  { method: "GET", path: "/api/treewalker/record/:id/why", class: "direct-read", reason: "TreeWalkerService direct backend-DB queries reads; read-only, no mcp-server hop [handler controllers/treewalker.ts:168; route routes/treewalker.ts:205]" },
  { method: "GET", path: "/api/r/:id", class: "direct-read", reason: "record resolver via direct backend-DB queries; read-only, no mcp-server hop [route routes/resolve.ts:50]" },
  { method: "GET", path: "/api/v2/sessions/current", class: "direct-read", reason: "proxies to mcp-server /api/v2/sessions/* with McpService.authHeader (routes/sessionsProxy.ts) \u2014 that target is mcp-server's B-6 session-analytics side door, not routeExecutor [handler controllers/session.ts:279; route routes/sessionsProxy.ts:90]" },
  { method: "GET", path: "/api/v2/sessions/:sessionId/files", class: "direct-read", reason: "proxies to mcp-server /api/v2/sessions/* with McpService.authHeader (routes/sessionsProxy.ts) \u2014 that target is mcp-server's B-6 session-analytics side door, not routeExecutor [route routes/sessionsProxy.ts:95]" },
  { method: "GET", path: "/api/v2/sessions/active", class: "direct-read", reason: "proxies to mcp-server /api/v2/sessions/* with McpService.authHeader (routes/sessionsProxy.ts) \u2014 that target is mcp-server's B-6 session-analytics side door, not routeExecutor [route routes/sessionsProxy.ts:187]" },
  { method: "GET", path: "/api/v2/sessions", class: "direct-read", reason: "proxies to mcp-server /api/v2/sessions/* with McpService.authHeader (routes/sessionsProxy.ts) \u2014 that target is mcp-server's B-6 session-analytics side door, not routeExecutor [route routes/sessionsProxy.ts:241]" },
  { method: "GET", path: "/api/mcp/healthz", class: "pipeline", reason: "forwards to mcp-server /healthz through McpProxyService.forwardHealthz (routes/mcp.ts:197) [route routes/mcp.ts:197]" },
  { method: "GET", path: "/api/mcp/tools", class: "pipeline", reason: "forwards the tool list through McpProxyService.forwardToolList (routes/mcp.ts:209) [route routes/mcp.ts:209]" },
  { method: "POST", path: "/api/mcp/tools/:toolName", class: "pipeline", reason: "forwards the tool call through McpProxyService to mcp-server /mcp/tools/:toolName \u2192 routeExecutor (routes/mcp.ts:224) [route routes/mcp.ts:224]" },
  { method: "GET", path: "/api/attachments", class: "direct-read", reason: "task attachments in backend tables through TaskAttachmentService; no mcp-server hop [handler controllers/taskAttachment.ts:150; route routes/taskAttachments.ts:124]" },
  { method: "GET", path: "/api/attachments/:attachmentId", class: "pipeline", reason: "getBytes \u2192 TaskAttachmentService.getWithData \u2192 McpService.callTool attachment_get (services/taskAttachment.ts:229) [route routes/taskAttachments.ts:246]" },
  { method: "DELETE", path: "/api/attachments/:attachmentId", class: "pipeline", reason: "remove \u2192 TaskAttachmentService.remove \u2192 McpService.callTool attachment_delete (services/taskAttachment.ts:254) [route routes/taskAttachments.ts:267]" },
  { method: "GET", path: "/r/:id", class: "direct-read", reason: "record resolver via direct backend-DB queries; read-only, no mcp-server hop [route routes/resolve.ts:50]" },
  { method: "GET", path: "/", class: "public", reason: "unauthenticated by declaration (server.ts:117): root banner, name + timestamp only" },
];
