/**
 * gitSessionReadsRepo — DB-backed pin of the sessions / projects / git_commits reads the git
 * tracker and the git correlation service make. Seeds ONE project, TWO sessions (one ended) and
 * TWO commits (one before the `since` date) and asserts each repo function's returned rows, so a
 * changed projection, ordering, filter or join key is caught. Every function is handed the
 * process pool as its required first argument.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { db } from '../config/database.js';
import {
  readSessionProjectRows,
  readSessionProjectAndStartRows,
  readSessionProjectRootRows,
  readSessionWindowRows,
  readProjectCommitRows,
  readProjectSessionRows,
} from '../repos/gitSessionReadsRepo.js';

const STAMP = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const PROJECT_NAME = `gsrepo-${STAMP}`;
const ROOT_DIR = `${tmpdir()}/gsrepo-${STAMP}`;
const GIT_PATH = `${ROOT_DIR}/.git-repo`;

const OLDER_START = new Date('2031-01-01T10:00:00.000Z');
const OLDER_END = new Date('2031-01-01T11:00:00.000Z');
const NEWER_START = new Date('2031-01-02T10:00:00.000Z');
const OLD_COMMIT_DATE = new Date('2030-12-01T09:00:00.000Z');
const NEW_COMMIT_DATE = new Date('2031-01-01T10:30:00.000Z');
const SINCE = new Date('2031-01-01T00:00:00.000Z');

let projectId = '';
let endedSessionId = '';
let openSessionId = '';
let oldCommitId = '';
let newCommitId = '';

async function insertSession(startedAt: Date, endedAt: Date | null): Promise<string> {
  return (
    await db.query(
      `INSERT INTO sessions (project_id, agent_type, started_at, ended_at)
       VALUES ($1, 'claude-code', $2, $3) RETURNING id::text AS id`,
      [projectId, startedAt, endedAt]
    )
  ).rows[0].id as string;
}

async function insertCommit(sha: string, date: Date): Promise<string> {
  return (
    await db.query(
      `INSERT INTO git_commits
         (project_id, commit_sha, message, author_name, author_email, author_date,
          committer_name, committer_email, committer_date)
       VALUES ($1, $2, 'fixture commit', 'A', 'a@example.test', $3, 'A', 'a@example.test', $3)
       RETURNING id::text AS id`,
      [projectId, sha, date]
    )
  ).rows[0].id as string;
}

beforeAll(async () => {
  projectId = (
    await db.query(
      `INSERT INTO projects (name, description, root_directory, metadata)
       VALUES ($1, 'git session reads repo fixture', $2, $3::jsonb) RETURNING id::text AS id`,
      [PROJECT_NAME, ROOT_DIR, JSON.stringify({ git_repo_path: GIT_PATH })]
    )
  ).rows[0].id as string;
  endedSessionId = await insertSession(OLDER_START, OLDER_END);
  openSessionId = await insertSession(NEWER_START, null);
  oldCommitId = await insertCommit(randomBytes(20).toString('hex'), OLD_COMMIT_DATE);
  newCommitId = await insertCommit(randomBytes(20).toString('hex'), NEW_COMMIT_DATE);
});

afterAll(async () => {
  if (!projectId) return;
  await db.query(`DELETE FROM git_commits WHERE project_id = $1`, [projectId]);
  await db.query(`DELETE FROM sessions WHERE project_id = $1`, [projectId]);
  await db.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
});

describe('gitSessionReadsRepo: the git tracker and correlation reads', () => {
  test('readSessionProjectRows returns the session project id; empty for an unknown session', async () => {
    expect(await readSessionProjectRows(db, endedSessionId)).toEqual([{ project_id: projectId }]);
    expect(await readSessionProjectRows(db, randomUUID())).toEqual([]);
  });

  test('readSessionProjectAndStartRows returns project id plus started_at', async () => {
    const rows = await readSessionProjectAndStartRows(db, openSessionId);
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]).sort()).toEqual(['project_id', 'started_at']);
    expect(rows[0].project_id).toBe(projectId);
    expect(new Date(rows[0].started_at).toISOString()).toBe(NEWER_START.toISOString());
  });

  test('readSessionProjectRootRows returns the project root directory and git path', async () => {
    expect(await readSessionProjectRootRows(db, openSessionId)).toEqual([
      { root_directory: ROOT_DIR, git_path: GIT_PATH },
    ]);
    expect(await readSessionProjectRootRows(db, randomUUID())).toEqual([]);
  });

  test('readSessionWindowRows returns project id, started_at and ended_at (ended and open)', async () => {
    const ended = await readSessionWindowRows(db, endedSessionId);
    expect(ended).toHaveLength(1);
    expect(Object.keys(ended[0]).sort()).toEqual(['ended_at', 'project_id', 'started_at']);
    expect(ended[0].project_id).toBe(projectId);
    expect(new Date(ended[0].started_at).toISOString()).toBe(OLDER_START.toISOString());
    expect(new Date(ended[0].ended_at).toISOString()).toBe(OLDER_END.toISOString());

    const open = await readSessionWindowRows(db, openSessionId);
    expect(new Date(open[0].started_at).toISOString()).toBe(NEWER_START.toISOString());
    expect(open[0].ended_at).toBeNull();
  });

  test('readProjectCommitRows returns commits with the project name, newest first', async () => {
    const rows = await readProjectCommitRows(db, projectId);
    expect(rows.map((r) => r.id)).toEqual([newCommitId, oldCommitId]);
    expect(rows.every((r) => r.project_name === PROJECT_NAME)).toBe(true);
  });

  test('readProjectCommitRows with since drops the commit before it', async () => {
    const rows = await readProjectCommitRows(db, projectId, SINCE);
    expect(rows.map((r) => r.id)).toEqual([newCommitId]);
    expect(rows[0].project_name).toBe(PROJECT_NAME);
  });

  test('readProjectSessionRows returns the project sessions newest first', async () => {
    const rows = await readProjectSessionRows(db, projectId);
    expect(rows.map((r) => r.id)).toEqual([openSessionId, endedSessionId]);
    expect(Object.keys(rows[0]).sort()).toEqual(['agent_type', 'ended_at', 'id', 'started_at']);
    expect(rows[0].agent_type).toBe('claude-code');
    expect(rows[0].ended_at).toBeNull();
    expect(rows[1].ended_at).not.toBeNull();
  });
});
