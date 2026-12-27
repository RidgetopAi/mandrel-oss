import { z } from 'zod';
import { SESSION_IDENTITY_CONFIG } from '../sessionIdentityConfig.js';
import { cap, transientCap } from '../fieldLimits.js';
import { SESSION_ACTIVITY_KINDS, SESSION_ACTIVITY_DETAIL_MAX } from '../sessionActivityConfig.js';
import { artifactFreeText, coercedFloat, coercedInt, uuidOrShortId } from './primitives.js';

// System Health Schemas
export const mandrelSystemSchemas = {
  ping: z.object({
    message: z.string().max(transientCap('pingMessage')).optional()
  }),
  
  status: z.object({}),
  
  help: z.object({}),
  
  explain: z.object({
    toolName: z.string().min(1).max(transientCap('toolName'))
  }),
  
  examples: z.object({
    toolName: z.string().min(1).max(transientCap('toolName'))
  }),

  // THE AGENT CAPTURE CONTRACT (P4 L1). NO PARAMS BY DESIGN: it renders the
  // whole contract, which is short, and a filter param would be one more thing to guess
  // before you can ask what the shape is. Strict-empty, like status/help.
  contract: z.object({})
};

// Legacy alias for backward compatibility
export const aidisSystemSchemas = mandrelSystemSchemas;

// Session Lifecycle Schemas (session-rework SR-2)
// Explicit user-controlled lifecycle. session_start accepts optional title/goal/project
// stamped onto the session row (session_goal → Session View). session_end/session_status
// take no params — they operate on THIS connection's current session (resolved from the
// same X-Connection-ID the route layer threads everywhere). Bounds mirror the existing
// session metadata limits (SessionManagementHandler.validateSessionParams: goal ≤ 1000).
export const sessionLifecycleSchemas = {
  start: z.object({
    // BOUNDARY HYGIENE (finishing the sweep): both are PERSISTED prose —
    // routes/session.routes.ts stamps them onto the session row, and the Session View renders
    // them back. Same wrapper, same code-span exemption, as every other stored free-text field.
    title: artifactFreeText(z.string().min(1).max(cap('sessions.title'))).optional(),
    // DRIFT-FIX: was .max(1000), a bound copied from an older handler-side
    // check (SessionManagementHandler.validateSessionParams) rather than from the schema —
    // `sessions.session_goal` is TEXT. Derives from the column now.
    goal: artifactFreeText(z.string().max(cap('sessions.session_goal'))).optional(),
    // `project` is a NAME-or-ID lookup argument (routes/session.routes.ts resolveProject:
    // exact id → exact name → substring name). It inherits projects.name's bound, which is
    // >= a UUID's 36 chars so a canonical id always fits.
    project: z.string().min(1).max(cap('projects.name')).optional()
  }),

  end: z.object({}),

  status: z.object({}),

  // CADENCE-AWARE LOST: the heartbeat may declare when the next beat is due. The
  // schema is deliberately a plain number: range/integer is enforced by the handler so a bad value
  // is refused with the NAMED code `expect_next_out_of_range` (bound = SESSION_CONFIG.expectNextMaxSec).
  heartbeat: z.object({
    expectNextWithinSec: coercedFloat(z.number().optional()).describe(
      'Optional integer seconds: when the NEXT explicit heartbeat is due. LOST then fires only after this + the cadence grace. Positive, capped by MANDREL_SESSION_EXPECT_NEXT_MAX_SEC; omit to clear.'
    )
  }),

  // an earlier Task (Sessions live 3a): a handoff/event written onto the
  // caller's OPEN session. kind is the closed enum from sessionActivityConfig (one place);
  // detail's bound is the named config, not a literal. Ids are shape-validated here and
  // RESOLVED (short id -> full, existence, same-project) in the handler.
  activity: z.object({
    kind: z.enum(SESSION_ACTIVITY_KINDS),
    detail: artifactFreeText(z.string().min(1).max(SESSION_ACTIVITY_DETAIL_MAX)),
    toSessionId: uuidOrShortId().optional(),
    taskId: uuidOrShortId().optional(),
    onBehalfOf: z.string().min(1).max(cap('sessions.actor')).optional()
  })
};

// SESSION IDENTITY read schemas (Amp-orb eval W3). Both are READ-ONLY.
// session_list is project-scoped (name-or-id lookup → inherits projects.name's bound); its
// limit/offset bounds come from the identity config so the schema and the runtime clamp cannot
// disagree. session_get takes a full UUID or an 8+-hex short id — validated by the SAME
// shared uuidOrShortId() helper every other id-taking tool uses (one definition, no copy).
export const sessionIdentitySchemas = {
  list: z.object({
    project: z.string().min(1).max(cap('projects.name')).optional(),
    allProjects: z.boolean().optional(),
    actor: z.string().min(1).max(cap('sessions.actor')).optional(),
    openOnly: z.boolean().optional(),
    limit: coercedInt(z.number().int().positive().max(SESSION_IDENTITY_CONFIG.listMaxLimit).optional()),
    offset: coercedInt(z.number().int().min(0).optional())
  }),

  get: z.object({
    // REUSES the shared uuidOrShortId() helper — the SAME predicate every other id-taking tool
    // validates with. A second copy of "what a valid id looks like" is the drift this codebase
    // keeps paying for.
    sessionId: uuidOrShortId()
  })
};

// Session PIN Schema (Sessions Foundation Phase 2a).
// The DB-persisted PIN is the user's "this is my session" targeting primitive, keyed by the
// caller's ACTOR (derived at the edge from X-Actor-ID / auth `sub`, never a tool arg). action
// selects get|set|clear; sessionId is the target for `set` (optional — defaults to the
// connection's current active session). INERT w.r.t. resolution in 2a: setting a pin does not
// change how sessions resolve until resolverMode leaves 'legacy' — it only persists intent.
export const sessionPinSchema = z.object({
  action: z.enum(['get', 'set', 'clear']),
  // z.guid(): zod 3's `.uuid()` accepted any 8-4-4-4-12 hex id; zod 4's `.uuid()` enforces the RFC
  // version/variant nibbles. guid is the loose shape (published as format 'uuid' — see jsonSchemaConvert).
  sessionId: z.guid().optional()
});
