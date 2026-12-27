/**
 * scopeResolutionConfig — the named constants of principal-keyed current-project state
 * (slice plan 3.6). Scope resolution is principal-only: an unbound call's project is the D3
 * ladder's answer for the call, and an unresolved write or scoped read is refused with
 * [PROJECT_SCOPE_UNRESOLVED]. There is no mode setting and no environment switch.
 */

/** The key_kind of a row keyed by the bare handle (the per-principal default, not a connection). */
export const HANDLE_KEY_KIND = 'handle';

/** The name of the project the legacy fallback prefers when no project is marked primary. */
export const BOOTSTRAP_PROJECT_NAME = 'aidis-bootstrap';

/**
 * The "only project the principal can reach" rung needs to know whether there is exactly one.
 * Readers are asked for at most this many ids: 2 is enough to tell one from several.
 */
export const ONLY_PROJECT_PROBE_LIMIT = 2;

/**
 * The transport-row sweep (W3.2 punch 15). A 'transport' principal_project_state row is keyed by
 * a connection id the gateway mints anew on every reconnect, so a dead connection's row is never
 * read again; the sweep deletes those older than this. Code facts, not env settings: 'declared'
 * and 'handle' rows are never swept, and a live connection's switch also wrote its handle row.
 */
export const TRANSPORT_STATE_SWEEP_AGE_SEC = 7 * 24 * 60 * 60;

/** How often the sweep runs. */
export const TRANSPORT_STATE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** The key_kind the sweep deletes. */
export const TRANSPORT_KEY_KIND = 'transport';
