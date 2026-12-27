/**
 * Named values of `session_git_push`, the op that records an agent's git commits against a session.
 * Every default the write falls back to when a commit omits a field lives here, so the SQL module
 * and its tests read one declaration.
 */

/** A commit sha the op accepts: 40 hex characters. Anything else is counted as skipped, never an error. */
export const GIT_PUSH_SHA_PATTERN = /^[a-f0-9]{40}$/i;

/** What a commit row stores when the push omits the field. */
export const GIT_PUSH_DEFAULTS = Object.freeze({
  message: 'No message',
  authorName: 'Unknown',
  authorEmail: 'unknown@unknown.com',
  changeType: 'modified',
});

/** `git_commits.discovered_by` and `commit_session_links.created_by` for rows this op writes. */
export const GIT_PUSH_SOURCE = 'agent-push';

/** The `commit_session_links` row an agent push creates: how the commit relates to the session, and how sure we are. */
export const GIT_PUSH_LINK_TYPE = 'contributed';
export const GIT_PUSH_LINK_CONFIDENCE = 0.95;

/** `session_files.source` for the rows this op upserts. */
export const GIT_PUSH_FILE_SOURCE = 'git';
