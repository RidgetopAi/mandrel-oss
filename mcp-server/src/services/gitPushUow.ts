/**
 * gitPushUow — runs `session_git_push`: the commits, file changes, session file upserts, commit-session
 * links and the session aggregate update, and the op_events row, in ONE strict transaction. The writes
 * happen in the order, and under the skip rules, the Command backend's push-stats controller used.
 *
 * The event names the project and the counts (ids and numbers only — never a message, author or path).
 * An append failure rolls every row back. With no CallContext the unit still runs, recording nobody.
 */
import type { Pool } from 'pg';
import { run as runUnitOfWork, type Queryable } from '../infra/db/unitOfWork.js';
import { NO_CALL_WHO, whoFromCall } from './callWho.js';
import { logger } from '../utils/logger.js';
import {
  commitLinkExists, findCommitId, insertCommitSessionLink, insertGitCommit, insertGitFileChange,
  updateSessionAggregates, upsertSessionFile,
} from '../repos/gitPushRepo.js';
import { GIT_PUSH_DEFAULTS, GIT_PUSH_SHA_PATTERN } from '../config/sessionGitPushConfig.js';
import type { CallContext } from '../identity/callContext.js';

const GIT_PUSH_OP_ID = 'session_git_push';

export interface GitPushFile {
  path: string;
  oldPath?: string;
  changeType?: string;
  linesAdded?: number;
  linesRemoved?: number;
}

export interface GitPushCommit {
  sha?: string;
  message?: string;
  authorName?: string;
  authorEmail?: string;
  authorDate?: string;
  branch?: string;
  files?: GitPushFile[];
}

export interface GitPushCounts {
  commitsCreated: number;
  commitsSkipped: number;
  filesCreated: number;
  linksCreated: number;
  totalCommitsProcessed: number;
}

/** The writes, on one handle. Pure of identity and events: the unit around it supplies both. */
export async function writeGitPush(
  q: Queryable,
  sessionId: string,
  projectId: string,
  commits: GitPushCommit[],
): Promise<GitPushCounts> {
  const counts: GitPushCounts = {
    commitsCreated: 0, commitsSkipped: 0, filesCreated: 0, linksCreated: 0, totalCommitsProcessed: commits.length,
  };

  for (const commit of commits) {
    if (!commit.sha || !GIT_PUSH_SHA_PATTERN.test(commit.sha)) {
      logger.warn(`Skipping invalid commit sha: ${String(commit.sha)}`);
      counts.commitsSkipped++;
      continue;
    }
    const sha = commit.sha.toLowerCase();

    let commitId = await findCommitId(q, projectId, sha);
    if (commitId !== undefined) {
      counts.commitsSkipped++;
    } else {
      const files = commit.files ?? [];
      const authorName = commit.authorName || GIT_PUSH_DEFAULTS.authorName;
      const authorEmail = commit.authorEmail || GIT_PUSH_DEFAULTS.authorEmail;
      const authorDate = commit.authorDate || new Date().toISOString();
      commitId = await insertGitCommit(q, {
        projectId,
        sha,
        message: commit.message || GIT_PUSH_DEFAULTS.message,
        authorName,
        authorEmail,
        authorDate,
        branch: commit.branch || null,
        filesChanged: files.length,
        insertions: files.reduce((sum, f) => sum + (f.linesAdded || 0), 0),
        deletions: files.reduce((sum, f) => sum + (f.linesRemoved || 0), 0),
      });
      counts.commitsCreated++;

      for (const file of files) {
        await insertGitFileChange(q, {
          projectId,
          commitId,
          filePath: file.path,
          oldFilePath: file.oldPath || null,
          changeType: file.changeType || GIT_PUSH_DEFAULTS.changeType,
          linesAdded: file.linesAdded || 0,
          linesRemoved: file.linesRemoved || 0,
        });
        counts.filesCreated++;
        await upsertSessionFile(q, sessionId, file.path, file.linesAdded || 0, file.linesRemoved || 0);
      }
    }

    if (!(await commitLinkExists(q, commitId, sessionId))) {
      await insertCommitSessionLink(q, projectId, commitId, sessionId);
      counts.linksCreated++;
    }
  }

  await updateSessionAggregates(q, sessionId);
  return counts;
}

/** Run the git push and its ONE op_events row in one strict transaction. */
export async function runGitPush(
  pool: Pool,
  sessionId: string,
  projectId: string,
  commits: GitPushCommit[],
  call: CallContext | undefined,
): Promise<GitPushCounts> {
  const who = call ? whoFromCall(call, sessionId) : { ...NO_CALL_WHO, sessionId };
  return runUnitOfWork(
    { opId: GIT_PUSH_OP_ID, effect: 'write', mode: 'strict', who },
    async (handle) => {
      const counts = await writeGitPush(handle, sessionId, projectId, commits);
      return {
        result: counts,
        event: {
          targetType: null,
          targetId: null,
          projectId,
          data: { ...counts },
        },
      };
    },
    { pool },
  );
}
