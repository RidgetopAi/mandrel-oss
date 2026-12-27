/**
 * The agent git push op (`session_git_push`) under the `session` gateway, and its input schema.
 * Spread into OP_REGISTRY right after session_activity and into `validationSchemas`; kept in their own
 * module so those files do not grow.
 */
import { z } from 'zod';
import type { OpRegistrySpec } from './attachmentOps.js';

export const SESSION_GIT_PUSH_OPS: readonly OpRegistrySpec[] = [
  {
    opId: 'session_git_push',
    kind: 'gateway', gateway: 'session', action: 'git_push',
    category: 'Session Management',
    description: 'Record the git commits an agent made during a session (what the mandrel-watcher pushes), in ONE unit of work with one op_events row: the commits, their file changes, the session\'s file list and totals, and the commit-to-session links. A commit with an invalid sha is skipped; a commit already stored for the project is not re-written (only linked to the session if it is not yet). Answers commitsCreated, commitsSkipped, filesCreated, linksCreated and totalCommitsProcessed.',
    humanDescriptions: {
      sessionId: 'Full UUID of the session the commits belong to',
      projectId: 'Project ID or name the commits belong to',
      branch: 'Optional. Branch the push came from',
      commits: 'Commits to record: [{ sha, message?, authorName?, authorEmail?, authorDate?, branch?, files?: [{ path, oldPath?, changeType?, linesAdded?, linesRemoved? }] }]',
    },
  },
];

// A JSON-serializing MCP client sends numbers as strings; coerce a clean decimal string (the same rule as
// validation.ts's coerceFloatValue, restated here because validation.ts imports this module).
const GIT_PUSH_LINE_COUNT_PATTERN = /^-?\d+(\.\d+)?$/;
const gitPushLineCount = z.preprocess(
  (v) => (typeof v === 'string' && GIT_PUSH_LINE_COUNT_PATTERN.test(v.trim()) ? parseFloat(v.trim()) : v),
  z.number().optional(),
);

const gitPushFile = z.object({
  path: z.string(),
  oldPath: z.string().optional(),
  changeType: z.string().optional(),
  linesAdded: gitPushLineCount,
  linesRemoved: gitPushLineCount,
});

const gitPushCommit = z.object({
  // Not format-checked here: an invalid sha is a skipped commit, counted in the answer, not a refusal.
  sha: z.string().optional(),
  message: z.string().optional(),
  authorName: z.string().optional(),
  authorEmail: z.string().optional(),
  authorDate: z.string().optional(),
  branch: z.string().optional(),
  files: z.array(gitPushFile).optional(),
});

export const sessionGitPushSchemas = {
  session_git_push: z.object({
    sessionId: z.string().min(1),
    projectId: z.string().min(1),
    branch: z.string().optional(),
    commits: z.array(gitPushCommit).min(1),
  }),
};
