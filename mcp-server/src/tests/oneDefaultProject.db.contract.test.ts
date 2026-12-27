/**
 * The UI default (`principals.default_project_id`, written by PATCH /api/users/preferences
 * -> UserPreferencesService.update) is a per-user preference. The write touches principals
 * ONLY: it no longer reads or writes any `projects` row (the retired instance-wide
 * metadata.is_primary flag). Raw SQL is used for every read-back so the code under test is
 * not the instrument reporting on itself. A BOUND session still resolves to its binding.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'crypto';
import { db } from '../config/database.js';
import { SessionTracker } from '../services/session/SessionTracker.js';
import { runWithProjectScope } from '../services/effectiveProjectScope.js';
// The exact service the Command backend's PATCH /api/users/preferences route calls.
import { UserPreferencesService } from '../../../mandrel-command/backend/src/services/userPreferences';

const STAMP = Date.now();
let userId: string;
let projA: string;
let projB: string;
let nameA: string;
const sessionIds: string[] = [];

const setDefaultViaUi = (projectId: string | null) =>
  UserPreferencesService.update(userId, { defaultProjectId: projectId });

/** Every projects row's metadata + updated_at, as text, in id order (the UI write must not move it). */
const projectsSnapshot = async (): Promise<string> =>
  JSON.stringify((await db.query(`SELECT id::text AS id, metadata, updated_at::text AS u FROM projects ORDER BY id`)).rows);

const storedDefault = async (): Promise<string | null> =>
  (await db.query('SELECT default_project_id::text AS d FROM principals WHERE id=$1', [userId])).rows[0].d;

const sessionProject = async (sessionId: string): Promise<string> =>
  (await db.query('SELECT project_id::text AS p FROM sessions WHERE id = $1', [sessionId])).rows[0].p;

beforeAll(async () => {
  nameA = `c695-A-${STAMP}`;
  projA = (await db.query(`INSERT INTO projects (name, description) VALUES ($1,'c695a339') RETURNING id`, [nameA])).rows[0].id;
  projB = (await db.query(`INSERT INTO projects (name, description) VALUES ($1,'c695a339') RETURNING id`, [`c695-B-${STAMP}`])).rows[0].id;
  userId = (await db.query(
    `INSERT INTO principals (username, email, password_hash, role, is_active)
     VALUES ($1,$2,'x','admin',true) RETURNING id`,
    [`c695-${STAMP}`, `c695-${STAMP}@test.invalid`]
  )).rows[0].id;
});

beforeEach(async () => {
  // Project A is the user's default at the start of every case, seeded with RAW SQL so the
  // starting state does not depend on the setter under test.
  await db.query('UPDATE principals SET default_project_id = $1 WHERE id = $2', [projA, userId]);
});

afterAll(async () => {
  if (sessionIds.length) {
    await db.query('DELETE FROM analytics_events WHERE session_id = ANY($1::uuid[])', [sessionIds]);
    await db.query('DELETE FROM sessions WHERE id = ANY($1::uuid[])', [sessionIds]);
  }
  await db.query('UPDATE principals SET default_project_id = NULL WHERE id = $1', [userId]);
  await db.query('DELETE FROM sessions WHERE project_id = ANY($1::uuid[])', [[projA, projB]]);
  await db.query('DELETE FROM projects WHERE id = ANY($1::uuid[])', [[projA, projB]]);
  await db.query('DELETE FROM principals WHERE id = $1', [userId]);
});

describe('the UI default project preference', () => {
  it('writes principals only: B, then null, then A leave every projects row unchanged', async () => {
    const before = await projectsSnapshot();
    await setDefaultViaUi(projB);
    expect(await storedDefault()).toBe(projB);
    expect(await projectsSnapshot()).toBe(before);
    await setDefaultViaUi(null);
    expect(await storedDefault()).toBeNull();
    expect(await projectsSnapshot()).toBe(before);
    await setDefaultViaUi(projA);
    expect(await storedDefault()).toBe(projA);
    expect(await projectsSnapshot()).toBe(before);
  });

  it('a BOUND session (X-Mandrel-Project=A) still resolves to A after the default moves to B', async () => {
    await setDefaultViaUi(projB);
    const id = await runWithProjectScope(
      { connectionId: `conn-${randomUUID()}`, projectBinding: nameA, actor: `actor-${STAMP}` },
      () => SessionTracker.startSession(
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, `conn-${randomUUID()}`, `actor-${STAMP}`
      )
    );
    sessionIds.push(id);
    expect(await sessionProject(id)).toBe(projA);
  });
});
