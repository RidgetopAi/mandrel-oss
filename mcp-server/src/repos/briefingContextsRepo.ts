/**
 * briefingContextsRepo — the four context reads behind the project briefing: the handoff
 * head's body, the convention rows, the dead-end contexts (a live row with an incoming
 * declared supersedes edge, minus the routine handoff-timeline mints), and the dead-end
 * tagged contexts.
 *
 * Every function takes a REQUIRED Queryable first, so a caller cannot reach this file's SQL
 * on an ambient pool by omission; nothing here reads the environment.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

/**
 * The handoff head's body. `project_id` is re-asserted on purpose: this is the query that
 * puts bytes in front of a customer, redundant with the resolver's own scoping.
 */
export async function selectBriefingHandoffRow(
  q: Queryable,
  headId: string | null,
  projectId: string,
): Promise<any | undefined> {
  const res = await q.query(
    `SELECT id, content, created_at, metadata
             FROM contexts c
            WHERE c.id = $1 AND c.project_id = $2 AND c.archived_at IS NULL`,
    [headId, projectId],
  );
  return res.rows[0];
}

/**
 * Convention/constraint contexts: a tag EQUAL to a configured value or PREFIXED `<value>:`.
 * Non-superseded only, and the trunk type is excluded.
 */
export async function selectBriefingConventionRows(
  q: Queryable,
  projectId: string,
  trunkContextType: string,
  conventionTags: readonly string[],
  likePatterns: readonly string[],
  max: number,
): Promise<any[]> {
  const res = await q.query(
    `SELECT id, content, tags, metadata, created_at
         FROM contexts c
        WHERE c.project_id = $1 AND c.archived_at IS NULL AND c.context_type <> $2
          AND EXISTS (
                SELECT 1 FROM unnest(c.tags) tag
                 WHERE tag = ANY($3) OR tag LIKE ANY($4)
              )
          AND NOT EXISTS (SELECT 1 FROM links l WHERE l.to_id = c.id AND l.edge_type = 'supersedes')
        ORDER BY c.created_at DESC, c.id DESC
        LIMIT $5`,
    [projectId, trunkContextType, conventionTags as string[], likePatterns as string[], max],
  );
  return res.rows;
}

/**
 * Dead-end CONTEXTS: live rows with an incoming declared supersedes edge, EXCLUDING the
 * routine handoff-timeline mints (an old handoff is history, not a rejected approach).
 */
export async function selectBriefingDeadEndContextRows(
  q: Queryable,
  projectId: string,
  handoffSupersessionCreatedBy: string,
  max: number,
): Promise<any[]> {
  const res = await q.query(
    `SELECT d.id, d.content, d.created_at, d.superseded_by_id
         FROM (
           SELECT DISTINCT ON (c.id) c.id, c.content, c.created_at, l.from_id AS superseded_by_id
             FROM contexts c
             JOIN links l ON l.to_id = c.id AND l.edge_type = 'supersedes'
            WHERE c.project_id = $1 AND c.archived_at IS NULL
              AND l.created_by IS DISTINCT FROM $2
            ORDER BY c.id, l.created_at DESC
         ) d
        ORDER BY d.created_at DESC, d.id DESC
        LIMIT $3`,
    [projectId, handoffSupersessionCreatedBy, max],
  );
  return res.rows;
}

/**
 * Dead-end TAGGED contexts: a context the author marked as a rejected approach — tag EQUAL
 * to a configured value or PREFIXED `<value>:`. Superseded rows are excluded (the
 * dead-end-contexts read is the single source for those); the trunk type is excluded.
 */
export async function selectBriefingDeadEndTaggedRows(
  q: Queryable,
  projectId: string,
  trunkContextType: string,
  deadEndTags: readonly string[],
  likePatterns: readonly string[],
  max: number,
): Promise<any[]> {
  const res = await q.query(
    `SELECT id, content, tags, created_at
         FROM contexts c
        WHERE c.project_id = $1 AND c.archived_at IS NULL AND c.context_type <> $2
          AND EXISTS (
                SELECT 1 FROM unnest(c.tags) tag
                 WHERE tag = ANY($3) OR tag LIKE ANY($4)
              )
          AND NOT EXISTS (SELECT 1 FROM links l WHERE l.to_id = c.id AND l.edge_type = 'supersedes')
        ORDER BY c.created_at DESC, c.id DESC
        LIMIT $5`,
    [projectId, trunkContextType, deadEndTags as string[], likePatterns as string[], max],
  );
  return res.rows;
}
