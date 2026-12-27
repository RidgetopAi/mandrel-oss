/**
 * handoffReadsRepo — the ONLY SQL home of the handoff head resolver's reads (the supersedes-edge
 * walk, the candidate read, the two-seed read) and of handoff supersession's reads (the live-
 * handoff filter, the new record's own tags + lane, the timeline predecessor).
 * Every function takes a REQUIRED Queryable first (no default) and reads no env.
 * Moved verbatim out of services/handoffHead.ts and services/handoffSupersession.ts: same SQL
 * text, same interpolated identifiers, same parameter order. Shaping, refusals and every
 * decision stay in the services. Callers pass the same pool the statement ran on before the
 * move, so a test that injects a recording pool still observes every statement.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

/**
 * Walk direction → the two link columns it joins on / steps to. Whitelisted pairs, never
 * interpolated from a caller — this is SQL text.
 */
const WALK_DIRECTION = {
  successors: { match: 'l.to_id', step: 'l.from_id' },
  predecessors: { match: 'l.from_id', step: 'l.to_id' },
} as const;
export type HandoffWalkDirection = keyof typeof WALK_DIRECTION;

/** Raw rows of the project-scoped recursive walk over declared supersedes edges. */
export async function readHandoffWalk(
  db: Queryable,
  direction: HandoffWalkDirection,
  params: [
    seedId: string,
    projectId: string,
    trunkContextType: string,
    edgeType: string,
    provenanceClass: string,
    maxHops: number,
  ]
): Promise<any[]> {
  const { match, step } = WALK_DIRECTION[direction];
  return (
    await db.query(
      `WITH RECURSIVE walk AS (
         SELECT c.id AS node_id, 0 AS depth, ARRAY[c.id] AS path, false AS cycle
           FROM contexts c
          WHERE c.id = $1
            AND c.project_id = $2
            AND c.context_type = $3
            AND c.archived_at IS NULL
         UNION ALL
         SELECT nxt.id, w.depth + 1, w.path || nxt.id, nxt.id = ANY(w.path)
           FROM walk w
           JOIN links l
             ON ${match} = w.node_id
            AND l.edge_type = $4
            AND l.provenance_class = $5
            AND l.project_id = $2
           JOIN contexts nxt
             ON nxt.id = ${step}
            AND nxt.project_id = $2
            AND nxt.context_type = $3
            AND nxt.archived_at IS NULL
          WHERE NOT w.cycle
            AND w.depth < $6
       )
       SELECT w.node_id, w.depth, w.cycle,
              (SELECT count(*)
                 FROM links l2
                 JOIN contexts s2 ON s2.id = l2.from_id
                WHERE l2.to_id = w.node_id
                  AND l2.edge_type = $4
                  AND l2.provenance_class = $5
                  AND l2.project_id = $2
                  AND s2.project_id = $2
                  AND s2.context_type = $3
                  AND s2.archived_at IS NULL)::int AS successor_count
         FROM walk w`,
      params
    )
  ).rows;
}

/** Candidate rows (id, content, created_at) newest first, project-scoped, live only. */
export async function readHandoffCandidates(
  db: Queryable,
  ids: string[],
  projectId: string
): Promise<any[]> {
  return (
    await db.query(
      `SELECT id, content, created_at
         FROM contexts
        WHERE id = ANY($1::uuid[]) AND project_id = $2 AND archived_at IS NULL
        ORDER BY created_at DESC, id DESC`,
      [ids, projectId]
    )
  ).rows;
}

/** The two head seeds (newest live handoff; newest live handoff carrying the resume tag). */
export async function readHandoffSeeds(
  db: Queryable,
  projectId: string,
  trunkContextType: string,
  resumePointerTag: string
): Promise<any | undefined> {
  return (
    await db.query(
      `SELECT
         (SELECT c.id FROM contexts c
           WHERE c.project_id = $1 AND c.context_type = $2 AND c.archived_at IS NULL
           ORDER BY c.created_at DESC, c.id DESC LIMIT 1) AS recency_id,
         (SELECT c.id FROM contexts c
           WHERE c.project_id = $1 AND c.context_type = $2 AND c.archived_at IS NULL
             AND $3 = ANY(c.tags)
           ORDER BY c.created_at DESC, c.id DESC LIMIT 1) AS tag_id`,
      [projectId, trunkContextType, resumePointerTag]
    )
  ).rows[0];
}

/** Which of the named ids are live handoffs of this project (optionally same-lane only). */
export async function readLiveHandoffIds(
  db: Queryable,
  params: [
    ids: string[],
    projectId: string,
    trunkContextType: string,
    selfId: string,
    sameLaneOnly: boolean,
    lanePrefix: string,
    lane: string | null,
  ]
): Promise<any[]> {
  return (
    await db.query(
      `SELECT id::text AS id FROM contexts
        WHERE id = ANY($1::uuid[]) AND project_id = $2 AND context_type = $3
          AND archived_at IS NULL AND id <> $4
          AND (NOT $5::boolean
               OR mandrel_handoff_lane(tags, $6::text, NULL::text) IS NOT DISTINCT FROM $7::text)`,
      params
    )
  ).rows;
}

/** The new handoff's own tags and EXACT lane (NULL default: no lane tag = NULL). */
export async function readHandoffSelfRow(
  db: Queryable,
  recordId: string,
  lanePrefix: string
): Promise<any[]> {
  return (
    await db.query(
      `SELECT tags, mandrel_handoff_lane(tags, $2::text, NULL::text) AS lane
         FROM contexts WHERE id = $1`,
      [recordId, lanePrefix]
    )
  ).rows;
}

/** The newest earlier live handoff on the EXACT same lane, (created_at, id) strictly before. */
export async function readTimelinePredecessor(
  db: Queryable,
  recordId: string,
  trunkContextType: string,
  lanePrefix: string,
  lane: string | null
): Promise<any[]> {
  return (
    await db.query(
      `SELECT c.id
           FROM contexts c, contexts self
          WHERE self.id = $1
            AND c.project_id = self.project_id
            AND c.context_type = $2
            AND c.archived_at IS NULL
            AND c.id <> self.id
            AND mandrel_handoff_lane(c.tags, $3::text, NULL::text) IS NOT DISTINCT FROM $4::text
            AND (c.created_at, c.id) < (self.created_at, self.id)
          ORDER BY c.created_at DESC, c.id DESC
          LIMIT 1`,
      [recordId, trunkContextType, lanePrefix, lane]
    )
  ).rows;
}
