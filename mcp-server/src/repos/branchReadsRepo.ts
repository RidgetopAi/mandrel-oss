/**
 * branchReadsRepo — the ONLY SQL home of the branch surfaces' core-table reads: the tag-only
 * band of a spine's membership read (`links` minted by a threading tag, with no membership row),
 * and the context-title reads (a member's content, a context spine's content).
 * Every function takes a REQUIRED Queryable first (no default) and reads no env.
 * Moved verbatim out of services/branchMembership.ts and routes/branch.routes.ts: same SQL text,
 * same parameter order. Shaping and headline rules stay in the callers, which pass the same
 * pool the statement ran on before the move.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

/** BAND 3 of readBranchMembers: count + capped id list of tag-minted `informs` sources with no membership. */
export async function readTagOnlyBand(
  db: Queryable,
  spineId: string,
  projectId: string,
  idLimit: number
): Promise<{ rows: any[] }> {
  return db.query(
    `WITH tag_only AS (
         SELECT DISTINCT l.from_id
           FROM links l
          WHERE l.to_id      = $1
            AND l.project_id = $2
            AND l.mint_via   = 'tag'
            AND l.edge_type  = 'informs'
            AND l.from_id   <> $1
            AND NOT EXISTS (
                  SELECT 1 FROM branch_memberships m WHERE m.record_id = l.from_id
                )
       )
       SELECT (SELECT count(*) FROM tag_only)::int AS n,
              COALESCE(
                (SELECT array_agg(s.from_id::text ORDER BY s.from_id)
                   FROM (SELECT from_id FROM tag_only ORDER BY from_id LIMIT $3) s),
                ARRAY[]::text[]
              ) AS ids`,
    [spineId, projectId, idLimit]
  );
}

/** Context content for a set of member ids (unreadable ids simply return no row). */
export async function readContextContentsByIds(
  db: Queryable,
  ids: string[]
): Promise<{ rows: any[] }> {
  return db.query(`SELECT id::text AS id, content FROM contexts WHERE id = ANY($1::uuid[])`, [ids]);
}

/** One context spine's content, for its title. */
export async function readContextContent(db: Queryable, spineId: string): Promise<{ rows: any[] }> {
  return db.query('SELECT content FROM contexts WHERE id = $1', [spineId]);
}
