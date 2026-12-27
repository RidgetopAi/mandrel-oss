/**
 * graphBackfillRepo — DB-backed pin of the orphan definition's soft-delete honesty.
 *
 * An archived context is a record the user deleted: it must never count as an orphan, never be
 * enumerated for rescue, and never be inflated into the per-project rate's population. The
 * archived row here is CONSTRUCTED (an active and an archived orphan side by side in a fresh
 * project) rather than searched for, so the assertions cannot pass for lack of a fixture.
 * Each repo function is handed the process pool as its required first argument.
 */
import { describe, test, expect, afterAll } from 'vitest';
import { db } from '../config/database.js';
import {
  countOrphans,
  findOrphans,
  findOrphanIds,
  countActiveContexts,
  ORPHAN_COUNT_SQL,
} from '../repos/graphBackfillRepo.js';

const STAMP = Date.now();
const projectIds: string[] = [];

async function freshProject(): Promise<string> {
  const id = (
    await db.query(
      `INSERT INTO projects (name, description) VALUES ($1, 'graph-backfill repo fixture') RETURNING id::text AS id`,
      [`gbrepo-${STAMP}-${Math.random().toString(36).slice(2, 8)}`]
    )
  ).rows[0].id as string;
  projectIds.push(id);
  return id;
}

async function insertContext(projectId: string, content: string, archived: boolean): Promise<string> {
  return (
    await db.query(
      `INSERT INTO contexts (project_id, context_type, content, archived_at)
       VALUES ($1, 'discussion', $2, ${archived ? 'now()' : 'NULL'}) RETURNING id::text AS id`,
      [projectId, content]
    )
  ).rows[0].id as string;
}

afterAll(async () => {
  for (const id of projectIds) {
    await db.query(`DELETE FROM contexts WHERE project_id = $1`, [id]);
    await db.query(`DELETE FROM projects WHERE id = $1`, [id]);
  }
});

describe('graphBackfillRepo: the orphan definition honours soft-delete', () => {
  test('an archived orphan is not counted, enumerated, or in the per-project denominator', async () => {
    const before = await countOrphans(db);
    const projectId = await freshProject();
    const live = await insertContext(projectId, 'live orphan', false);
    const archived = await insertContext(projectId, 'archived orphan', true);

    // The global count rises by exactly the ONE live orphan.
    expect(await countOrphans(db)).toBe(before + 1);
    expect((await db.query(ORPHAN_COUNT_SQL)).rows[0].orphans).toBe(before + 1);

    // The all-project enumeration carries the live orphan and never the archived one.
    const all = (await findOrphans(db, 0)).map((o) => o.id);
    expect(all).toContain(live);
    expect(all).not.toContain(archived);

    // The per-project orphan set and its denominator agree on the same live population.
    expect(await findOrphanIds(db, projectId)).toEqual([live]);
    expect(await countActiveContexts(db, projectId)).toBe(1);
  });
});
