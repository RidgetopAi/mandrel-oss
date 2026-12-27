/**
 * The most context ids ONE `context_bulk_delete` call accepts.
 *
 * Declared once, here, because two packages must agree on it: mcp-server validates the op's
 * `contextIds` against it, and the Command backend splits a larger request into calls of at
 * most this many ids, so every request size that was accepted before still is. A fixed value,
 * not an env override: an override on one side only would make the backend send calls the
 * server then refuses.
 */
export const CONTEXT_BULK_DELETE_MAX_IDS = 500;
