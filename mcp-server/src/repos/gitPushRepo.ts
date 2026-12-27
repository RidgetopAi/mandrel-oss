/**
 * gitPushRepo — the SQL home of the writes `session_git_push` makes: git_commits, git_file_changes,
 * session_files, commit_session_links and the sessions aggregate columns. Statement text and parameter
 * order are those of the Command backend's push-stats controller, which this op replaced.
 *
 * `q` is REQUIRED (no default); this module reads no env.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';
import {
  GIT_PUSH_FILE_SOURCE,
  GIT_PUSH_LINK_CONFIDENCE,
  GIT_PUSH_LINK_TYPE,
  GIT_PUSH_SOURCE,
} from '../config/sessionGitPushConfig.js';

/** The stored commit of this project with this (lower-cased) sha: its id, or undefined. */
export async function findCommitId(q: Queryable, projectId: string, sha: string): Promise<string | undefined> {
  const found = await q.query(
    'SELECT id FROM git_commits WHERE project_id = $1 AND commit_sha = $2',
    [projectId, sha]
  );
  return found.rows[0]?.id;
}

export interface InsertGitCommitValues {
  projectId: string;
  sha: string;
  message: string;
  authorName: string;
  authorEmail: string;
  authorDate: string;
  branch: string | null;
  filesChanged: number;
  insertions: number;
  deletions: number;
}

/** Insert one commit (author and committer are recorded alike); resolves the new id. */
export async function insertGitCommit(q: Queryable, v: InsertGitCommitValues): Promise<string> {
  const inserted = await q.query(
    `INSERT INTO git_commits (
        project_id, commit_sha, message,
        author_name, author_email, author_date,
        committer_name, committer_email, committer_date,
        branch_name, files_changed, insertions, deletions,
        discovered_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
      RETURNING id`,
    [
      v.projectId, v.sha, v.message,
      v.authorName, v.authorEmail, v.authorDate,
      v.authorName, v.authorEmail, v.authorDate,
      v.branch, v.filesChanged, v.insertions, v.deletions,
      GIT_PUSH_SOURCE,
    ]
  );
  return inserted.rows[0].id;
}

export interface InsertGitFileChangeValues {
  projectId: string;
  commitId: string;
  filePath: string;
  oldFilePath: string | null;
  changeType: string;
  linesAdded: number;
  linesRemoved: number;
}

export async function insertGitFileChange(q: Queryable, v: InsertGitFileChangeValues): Promise<void> {
  await q.query(
    `INSERT INTO git_file_changes (
        project_id, commit_id, file_path, old_file_path,
        change_type, lines_added, lines_removed
      ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [v.projectId, v.commitId, v.filePath, v.oldFilePath, v.changeType, v.linesAdded, v.linesRemoved]
  );
}

/** Add the file's line counts to the session's row for it, creating the row when absent. */
export async function upsertSessionFile(
  q: Queryable,
  sessionId: string,
  filePath: string,
  linesAdded: number,
  linesRemoved: number
): Promise<void> {
  await q.query(
    `INSERT INTO session_files (session_id, file_path, lines_added, lines_deleted, source)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (session_id, file_path)
     DO UPDATE SET
       lines_added = session_files.lines_added + EXCLUDED.lines_added,
       lines_deleted = session_files.lines_deleted + EXCLUDED.lines_deleted,
       last_modified = NOW()`,
    [sessionId, filePath, linesAdded, linesRemoved, GIT_PUSH_FILE_SOURCE]
  );
}

/** Whether the commit is already linked to the session. */
export async function commitLinkExists(q: Queryable, commitId: string, sessionId: string): Promise<boolean> {
  const found = await q.query(
    'SELECT id FROM commit_session_links WHERE commit_id = $1 AND session_id = $2',
    [commitId, sessionId]
  );
  return found.rows.length > 0;
}

export async function insertCommitSessionLink(
  q: Queryable,
  projectId: string,
  commitId: string,
  sessionId: string
): Promise<void> {
  await q.query(
    `INSERT INTO commit_session_links (
        project_id, commit_id, session_id,
        link_type, confidence_score, created_by
      ) VALUES ($1, $2, $3, $4, $5, $6)`,
    [projectId, commitId, sessionId, GIT_PUSH_LINK_TYPE, GIT_PUSH_LINK_CONFIDENCE, GIT_PUSH_SOURCE]
  );
}

/** Recompute the session's file and line totals from its session_files rows. */
export async function updateSessionAggregates(q: Queryable, sessionId: string): Promise<void> {
  await q.query(
    `UPDATE sessions SET
      files_modified_count = (SELECT COUNT(DISTINCT file_path) FROM session_files WHERE session_id = $1),
      lines_added = (SELECT COALESCE(SUM(lines_added), 0) FROM session_files WHERE session_id = $1),
      lines_deleted = (SELECT COALESCE(SUM(lines_deleted), 0) FROM session_files WHERE session_id = $1),
      lines_net = (SELECT COALESCE(SUM(lines_added - lines_deleted), 0) FROM session_files WHERE session_id = $1)
    WHERE id = $1`,
    [sessionId]
  );
}
