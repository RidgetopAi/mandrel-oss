/**
 * Host-header allowlist for the streamable /mcp transport (DNS-rebinding protection).
 *
 * The SDK's own `allowedHosts` check is an exact string match INCLUDING the port, so a
 * self-hoster who moved MANDREL_MCP_HOST_PORT got "403 Invalid Host header" on loopback
 *. We therefore do the check in our own code (this module) and turn the
 * SDK's check off:
 *   - loopback hostnames (`localhost`, `127.0.0.1`, `[::1]`) are accepted on ANY port —
 *     exact hostname equality + an optional numeric port, never a prefix match;
 *   - every other host must match an entry of MCP_ALLOWED_HOSTS exactly (unchanged).
 */

/** Hostnames treated as loopback. Compared for exact equality (case-insensitive). */
export const MCP_LOOPBACK_HOSTNAMES: readonly string[] = ['localhost', '127.0.0.1', '[::1]'];

/** Valid TCP port range for the `:port` suffix of a Host header. */
export const MCP_HOST_PORT_MAX = 65535;

/**
 * Split a Host header into hostname and optional port. Returns null for anything that
 * is not `hostname` or `hostname:digits` (bracketed IPv6 supported).
 */
export function splitHostHeader(host: string): { hostname: string; port?: number } | null {
  const m = /^(\[[^\]]+\]|[^:[\]]+)(?::(\d{1,5}))?$/.exec(host.trim());
  if (!m) return null;
  const port = m[2] === undefined ? undefined : Number(m[2]);
  if (port !== undefined && (port < 1 || port > MCP_HOST_PORT_MAX)) return null;
  return { hostname: m[1].toLowerCase(), port };
}

/** True when the Host header is loopback on any port (exact hostname, never a prefix). */
export function isLoopbackHost(host: string | undefined | null): boolean {
  if (!host) return false;
  const parts = splitHostHeader(host);
  return parts !== null && MCP_LOOPBACK_HOSTNAMES.includes(parts.hostname);
}

/**
 * Parse MCP_ALLOWED_HOSTS (comma-separated) into the NON-loopback exact-match list.
 * Loopback needs no entry; configured loopback entries are harmless and kept.
 */
export function parseConfiguredHosts(raw: string | undefined): string[] {
  if (!raw || raw.trim() === '') return [];
  return Array.from(new Set(raw.split(',').map(h => h.trim()).filter(Boolean)));
}

/** The full decision: loopback on any port, or an exact match against the configured list. */
export function isHostAllowed(host: string | undefined | null, configured: readonly string[]): boolean {
  if (!host) return false;
  if (isLoopbackHost(host)) return true;
  return configured.includes(host);
}
