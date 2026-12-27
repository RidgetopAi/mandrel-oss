/**
 * MCP REJECT LOG CAPS — bounds for the client-supplied strings echoed into the warn line
 * emitted when a POST /mcp carries no Mcp-Session-Id on a non-initialize request.
 *
 * Constants only: no environment read, so the log line's worst-case size is fixed at build.
 */

/** Most JSON-RPC messages of a batch listed by name; the rest are counted as `+N more`. */
export const MCP_REJECT_LOG_MAX_MESSAGES = 8;

/** Longest JSON-RPC method string echoed, in characters. */
export const MCP_REJECT_LOG_MAX_METHOD_CHARS = 64;

/** Longest User-Agent header echoed, in characters. */
export const MCP_REJECT_LOG_MAX_USER_AGENT_CHARS = 120;

/** Longest clientInfo name, and longest clientInfo version, echoed, in characters. */
export const MCP_REJECT_LOG_MAX_CLIENT_INFO_CHARS = 64;
