/**
 * Pure summary of a rejected MCP POST for the warn line: which JSON-RPC methods were sent,
 * notification vs request, the (capped) User-Agent and the clientInfo. It never reads or
 * echoes params values (other than clientInfo name/version), ids, or any other header.
 *
 * Everything is placed IN the returned string because the text log format prints only the
 * message, dropping metadata.
 */
import {
  MCP_REJECT_LOG_MAX_CLIENT_INFO_CHARS,
  MCP_REJECT_LOG_MAX_MESSAGES,
  MCP_REJECT_LOG_MAX_METHOD_CHARS,
  MCP_REJECT_LOG_MAX_USER_AGENT_CHARS,
} from '../config/mcpRejectLogConfig.js';

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Replace non-printable characters (controls, DEL, line/paragraph separators) with `?`, then cut at `cap`. */
function clean(value: unknown, cap: number): string {
  const s = typeof value === 'string' ? value : '';
  return s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '?').slice(0, cap);
}

function describeMessage(msg: unknown): string {
  if (!isObject(msg)) return '? invalid';
  const kind = 'id' in msg ? 'request' : 'notification';
  const method = typeof msg.method === 'string' ? clean(msg.method, MCP_REJECT_LOG_MAX_METHOD_CHARS) : '?';
  return `${method} ${kind}`;
}

function clientInfoOf(messages: unknown[]): string {
  for (const msg of messages) {
    if (!isObject(msg) || !isObject(msg.params) || !isObject(msg.params.clientInfo)) continue;
    const info = msg.params.clientInfo;
    const name = clean(info.name, MCP_REJECT_LOG_MAX_CLIENT_INFO_CHARS);
    const version = clean(info.version, MCP_REJECT_LOG_MAX_CLIENT_INFO_CHARS);
    return `${name || '?'}/${version || '?'}`;
  }
  return 'none';
}

export function summarizeRejectedMcpPost(body: unknown, userAgent: unknown): string {
  const messages = Array.isArray(body) ? body : [body];
  const listed = messages.slice(0, MCP_REJECT_LOG_MAX_MESSAGES).map(describeMessage);
  const more = messages.length - listed.length;
  if (more > 0) listed.push(`+${more} more`);
  const ua = clean(userAgent, MCP_REJECT_LOG_MAX_USER_AGENT_CHARS);
  return `messages=${messages.length} [${listed.join(', ')}] ua="${ua}" client="${clientInfoOf(messages)}"`;
}
