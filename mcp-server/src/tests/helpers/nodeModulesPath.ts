/**
 * Where a dependency lives, under npm workspaces.
 *
 * mcp-server is a workspace member: npm HOISTS its dependencies to the repo-root
 * `node_modules`, leaving only version-conflicting ones in `mcp-server/node_modules`. A test
 * that hardcodes `mcp-server/node_modules/<x>` therefore breaks on a hoisted tool. These
 * helpers walk up from mcp-server exactly as node does and return the first match.
 */
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MCP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** The first `<dir>/node_modules/<rel>` that exists, walking up from mcp-server; null if none. */
export function findInNodeModules(rel: string, from: string = MCP_DIR): string | null {
  for (let d = from; ; d = dirname(d)) {
    const candidate = join(d, 'node_modules', rel);
    if (existsSync(candidate)) return candidate;
    if (dirname(d) === d) return null;
  }
}

/** Absolute path of an executable in `node_modules/.bin` (throws, naming the tool, when absent). */
export function nodeModulesBin(name: string): string {
  const p = findInNodeModules(join('.bin', name));
  if (!p) throw new Error(`node_modules/.bin/${name} not found from ${MCP_DIR} upward — run npm ci at the repo root`);
  return p;
}
