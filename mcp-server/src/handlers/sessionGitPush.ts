/**
 * The route-level handler of `session_git_push`. Writes an agent's git commits against a session in one
 * unit of work (services/gitPushUow.ts) and answers the five counts. A malformed sha is a skipped commit,
 * never an error; a session or project that does not exist fails the write and nothing is kept.
 */
import { db } from '../config/database.js';
import { formatMcpError, type McpResponse } from '../utils/mcpFormatter.js';
import { runGitPush, type GitPushCommit } from '../services/gitPushUow.js';
import type { CallContext } from '../identity/callContext.js';

export async function handleSessionGitPush(
  args: { sessionId: string; projectId: string; commits: GitPushCommit[] },
  context: { call?: CallContext } | undefined,
): Promise<McpResponse> {
  try {
    const counts = await runGitPush(db, args.sessionId, args.projectId, args.commits, context?.call);
    return {
      content: [{ type: 'text',
        text: `Git push recorded: ${counts.commitsCreated} commits created, ${counts.commitsSkipped} skipped, ` +
              `${counts.filesCreated} files, ${counts.linksCreated} session links (of ${counts.totalCommitsProcessed} received)` }],
      structuredContent: { action: 'git_push', ...counts },
    };
  } catch (error) {
    return formatMcpError(error as Error, 'session_git_push');
  }
}
