/**
 * Boots the REAL mcp-server (mcp-server/src/main.ts) for the backend suites whose routes
 * delegate to a mcp-server op through `McpService.callTool` — the attachment routes, which
 * must carry up to 5 MiB through the flat bridge. Without one listening, every such route
 * answers 500, so the suite cannot run in a stage that provisions only Postgres (the
 * CI gate and the GitHub workflow database stage).
 *
 * It is the shipped server against the same migrated database the suite already uses, not a
 * stand-in: the op, its unit of work and its BlobStore are what the assertions measure.
 * NOT a test file (no ".test.ts" suffix); loaded from test-setup.ts for the suites named in
 * LIVE_MCP_SUITES only.
 */
import { spawn, ChildProcess } from 'child_process';
import { createServer } from 'net';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

/** Suites that need a live mcp-server (matched against the test file's basename). */
export const LIVE_MCP_SUITES: readonly string[] = [
  'taskAttachments.db.test.ts',
  'taskAttachmentsAgentAuth.db.test.ts',
  'contextDecisionSoftDelete.db.test.ts',
  'decisionArchiveRoutes.db.test.ts',
  'taskSoftDelete.db.test.ts',
  'taskArchiveDelegation.db.test.ts',
  'contextArchiveDelegation.db.test.ts',
  'contextBulkDeleteDelegation.db.test.ts',
  'contextCreateDelegation.db.test.ts',
  'taskAttachmentDelegation.db.test.ts',
  'projectUpdateDelegation.db.test.ts',
  'projectCreationGrantsCreator.db.test.ts',
  'reportBrowseFilters.db.test.ts',
  'treewalkerPins.db.test.ts',
  'feedbackOwnerScope.db.test.ts',
  'sideDoorOpsDelegation.db.test.ts',
];

/** How long the server gets to answer its first authenticated call (ms). */
export const LIVE_MCP_READY_TIMEOUT_MS = 90_000;
const READY_POLL_MS = 500;

const MCP_SERVER_DIR = path.resolve(__dirname, '../../../../../mcp-server');

export function needsLiveMcp(testPath: string | undefined): boolean {
  return !!testPath && LIVE_MCP_SUITES.includes(path.basename(testPath));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function ping(port: number, token: string): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/mcp/tools/mandrel_ping`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: '{}',
    });
    return res.ok;
  } catch {
    return false;
  }
}

export interface LiveMcp {
  stop(): Promise<void>;
}

/** Start the server on a free port and point `McpService` at it; resolves once it answers. */
export async function startLiveMcp(token: string): Promise<LiveMcp> {
  const port = await freePort();
  const scratch = mkdtempSync(path.join(tmpdir(), 'live-mcp-'));
  const child: ChildProcess = spawn('npx', ['--no-install', 'tsx', 'src/main.ts'], {
    cwd: MCP_SERVER_DIR,
    env: {
      ...process.env, // env-read: object-passthrough(child mcp-server inherits the caller env; port/token/lock pinned below)
      MANDREL_MCP_PORT: String(port),
      MCP_AUTH_TOKEN: token,
      // Prod's setting: task claims ENABLED, so task_delete is claim-fenced and task_restore
      // clears the lease. The CODE default is false, which would make the fence untestable.
      MANDREL_TASK_CLAIM_ENABLED: 'true',
      AIDIS_LOCK_FILE: path.join(scratch, 'mcp.pid'),
    },
    stdio: ['pipe', 'ignore', 'ignore'],
    detached: true,
  });
  let exited = false;
  child.once('exit', () => { exited = true; });

  const stop = async (): Promise<void> => {
    if (!exited && child.pid) {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone */ }
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
          resolve();
        }, 5_000);
        child.once('exit', () => { clearTimeout(t); resolve(); });
      });
    }
    rmSync(scratch, { recursive: true, force: true });
  };

  const deadline = Date.now() + LIVE_MCP_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (exited) break;
    if (await ping(port, token)) {
      process.env.MANDREL_MCP_URL = `http://127.0.0.1:${port}`;
      return { stop };
    }
    await new Promise((r) => setTimeout(r, READY_POLL_MS));
  }
  await stop();
  throw new Error(`live mcp-server did not become ready on port ${port} within ${LIVE_MCP_READY_TIMEOUT_MS} ms`);
}
