/**
 * callContextConfig — the named constants for the CallContext and the principal resolver
 * (W3.2 punch 7, identity-design 4.3). Nothing here is an env setting: these are code facts
 * a reader changes in review, not an operator knob.
 */
import { API_TOKEN_CONFIG } from './apiTokenConfig.js';

/** The surface a call arrived on. `system` is only ever produced by `system(jobName)`. */
export const CALL_ENTRIES = ['mcp', 'flat', 'stdio', 'rest', 'bff', 'system'] as const;
export type CallEntry = (typeof CALL_ENTRIES)[number];

/**
 * What the caller presented. `none` is the flat surface with MCP_BRIDGE_AUTH_ENABLED off (no
 * credential at all). `browser` is a Command-signed JWT, which carries no row id.
 */
export const CREDENTIAL_KINDS = ['static', 'api_token', 'oauth', 'browser', 'stdio', 'system', 'none'] as const;
export type CredentialKind = (typeof CREDENTIAL_KINDS)[number];

/** The principal kinds principals.kind holds (migration 131). */
export const PRINCIPAL_KINDS = ['human', 'agent', 'service'] as const;
export type PrincipalKind = (typeof PRINCIPAL_KINDS)[number];

/** The kind of the instance principal (the one kind='service' principals row). */
export const PRINCIPAL_KIND_SERVICE: PrincipalKind = 'service';

/** Where a connectionKey's connection part came from. */
export const CONNECTION_KINDS = ['declared', 'transport'] as const;
export type ConnectionKind = (typeof CONNECTION_KINDS)[number];

/** The API-token role scopes, single-sourced from apiTokenConfig. */
export type CallTokenRole = (typeof API_TOKEN_CONFIG.roles)[number];

/** `<principal id><delimiter><connection part>`. */
export const CONNECTION_KEY_DELIMITER = '|';

/** The actor string a system context carries: `<prefix><jobName>`. */
export const SYSTEM_ACTOR_PREFIX = 'system:';

/** How long a resolved credential -> principal answer is reused before the loader is asked again. */
export const PRINCIPAL_CACHE_TTL_MS = 30_000;

/** Upper bound on cached credentials; the oldest entry is evicted first. */
export const PRINCIPAL_CACHE_MAX_ENTRIES = 1_000;

/** Reasons carried on an `unknown` / `unchecked` principal (never a blank). */
export const PRINCIPAL_REASONS = {
  noInstancePrincipal: 'no-instance-principal',
  apiTokenNoUserId: 'api-token-no-user-id',
  apiTokenOwnerNotFound: 'api-token-owner-not-found',
  oauthNoSub: 'oauth-no-sub',
  oauthSubNotLinked: 'oauth-sub-not-linked',
  browserNoRowId: 'browser-no-row-id',
  browserRowIdNotUuid: 'browser-row-id-not-uuid',
  browserRowNotFound: 'browser-row-not-found',
  unrecognisedKind: 'unrecognised-principal-kind',
  lookupFailed: 'lookup-failed',
} as const;

/**
 * How often the call summary is flushed as ONE structured log line (W3.2 punch 8, slice plan
 * 3.6). A code fact, not an env setting.
 */
export const CALL_SUMMARY_INTERVAL_MS = 60 * 60 * 1000;

/** The log message of the hourly call-summary line (one line per interval). */
export const CALL_SUMMARY_LOG_MESSAGE = 'call-summary';

/**
 * The principal axis of a summary cell: a built context's principal status, or `none-built`
 * when no context could be built for the call (the fail-safe path, or a transport that does
 * not build one yet).
 */
export const CALL_SUMMARY_PRINCIPALS = ['resolved', 'unknown', 'unchecked', 'none-built'] as const;
export type CallSummaryPrincipal = (typeof CALL_SUMMARY_PRINCIPALS)[number];

/** The handle a stdio call declares when MANDREL_ACTOR is unset (none: the field is omitted). */
export const STDIO_ACTOR_ENV = 'MANDREL_ACTOR';

/** The header a transport reads the DECLARED actor handle from. */
export const DECLARED_ACTOR_HEADER = 'x-actor-id';

/** The `AuthInfo.clientId` the gateway stamps on the per-request auth carrier (W3.2 punch 9). */
export const GATEWAY_AUTH_CLIENT_ID = 'mandrel';

/** The key inside `AuthInfo.extra` under which the gateway carries the request's CallContext. */
export const GATEWAY_AUTH_CALL_KEY = 'call';

/**
 * The header a trusted first-party backend (the Command backend, holding the static
 * credential) uses to name the principals row a project_create should grant to. Read in
 * identity/transportFacts.ts with the other declared headers; honoured ONLY when the call's
 * credential kind is `static`.
 */
export const DELEGATED_BY_HEADER = 'x-mandrel-delegated-by';

/** The machine code a refused delegation carries (message prefix `[CODE]`). */
export const PROJECT_CREATE_DELEGATION_REFUSED_CODE = 'PROJECT_CREATE_DELEGATION_REFUSED';

/**
 * The machine code every op OTHER than project_create answers with when a delegation header
 * cannot be honoured (message prefix `[CODE]`). project_create keeps its own code above.
 */
export const DELEGATION_REFUSED_CODE = 'DELEGATION_REFUSED';

/** Why a delegation header was refused, and the HTTP status each reason carries. */
export const DELEGATION_REFUSALS = {
  credentialKind: { status: 403, reason: 'is honoured only for the static service credential' },
  notUuid: { status: 403, reason: 'does not name a user: the value is not a uuid' },
  notLive: { status: 403, reason: 'does not name a live user (unknown id, inactive user, or not a user row)' },
  isInstance: { status: 403, reason: 'names the instance principal itself, which cannot delegate to itself' },
  lookupFailed: { status: 503, reason: 'could not be checked: the principal lookup failed, so nothing was run' },
  noInstance: { status: 503, reason: 'could not be honoured: the instance principal is not resolved, so nothing was run' },
} as const satisfies Record<string, { status: 403 | 503; reason: string }>;
export type DelegationRefusalKey = keyof typeof DELEGATION_REFUSALS;

/**
 * The machine code a transport answers with when no CallContext could be built for a call
 * (message prefix `[CODE]`), and the status it carries: 503, because nothing could be checked
 * and nothing ran. The caller changes nothing; the same call may succeed once the principal
 * lookup recovers.
 */
export const CALL_CONTEXT_UNAVAILABLE_CODE = 'CALL_CONTEXT_UNAVAILABLE';
export const CALL_CONTEXT_UNAVAILABLE_STATUS = 503 as const;

/** The only credential kind whose delegation header is honoured. */
export const DELEGATION_CREDENTIAL_KIND = 'static' satisfies (typeof CREDENTIAL_KINDS)[number];
