/**
 * taskBlockersRepo — the ONLY SQL home of the blocker-required gate's two `tasks` statements:
 * the existence count over a set of ids and the unnamed-blocker count. Every function takes a
 * REQUIRED Queryable first (no default, so a caller cannot reach for the process pool by
 * accident) and reads no env. The SQL below is moved VERBATIM from services/taskBlockerRequired.ts;
 * the gate's decisions, errors and messages stay in the service.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

/**
 * How many of `ids` name a real task row.
 *
 * SOFT-DELETE-EXEMPT: an ARCHIVED task still exists and can still be un-archived, so it is
 * a real answer to "which task are you waiting on". Excluding archived rows would refuse a
 * legitimate blocker; the question here is existence, not visibility.
 */
export async function countExistingTasks(db: Queryable, ids: readonly string[]): Promise<number> {
  const { rows } = await db.query(
    `SELECT count(*)::int AS n FROM tasks WHERE id = ANY($1)`,
    [ids as string[]],
  );
  return rows[0].n;
}

/** The parameters of the unnamed-blocker count, in statement order ($1..$6). */
export interface UnnamedBlockerCountParams {
  /** $1 — the ids this write targets. */
  taskIds: readonly string[];
  /** $2 — the status this call supplies, or null when it supplies none (the row's own wins). */
  requestedStatus: string | null;
  /** $3 — the status whose meaning is "something else has to happen first". */
  blockedStatus: string;
  /** $4 — this call clears `blocked_on` (explicit null). */
  clearsBlockedOn: boolean;
  /** $5 — this call SETS dependencies. */
  setsDeps: boolean;
  /** $6 — what this call sets (the empty array included), or null when it sets none. */
  deps: readonly string[] | null;
}

/**
 * UPDATE / BULK UPDATE. ONE statement rather than a per-id loop, so a 500-id bulk sweep
 * costs the same as a single update; the COUNT is what the error reports, so a caller
 * learns how many rows are the problem instead of just that some are.
 *
 *   resulting status       = the supplied status, or the row's own when none was supplied
 *   resulting blocked_on    = NULL if this call clears it, else the row's own
 *   resulting dependencies  = the supplied array if this call sets one, else the row's own
 * A blocker already on the row through EITHER channel satisfies the rule — re-saving an
 * already-justified blocked task must not demand the justification again. The row is
 * counted as a problem only when BOTH channels come out empty, which is the two-channel
 * rule expressed as one predicate rather than as two passes that could disagree.
 *
 * SOFT-DELETE-EXEMPT: this counts ARCHIVED rows on purpose. It is not a report — it is a
 * per-id integrity check over the exact ids this write targets, and an archived task is
 * still an updatable row. Adding `archived_at IS NULL` would open a real evasion: archive
 * a task, move it to blocked with no blocker (now unguarded), restore it, and the forbidden
 * state is back on the board through a three-call detour. The archived-row exclusion that
 * matters for reporting (the decision_stats/decision_search split this sweep exists to
 * prevent) does not apply to a gate whose population is "the ids in this request".
 *
 * `$5::boolean` says "this call SETS dependencies", and `$6` carries what it sets. When it
 * is false the row's own `dependencies` is consulted; when true the supplied array wins —
 * including the empty array, which is how a caller strands a row by erasing the only
 * channel that was justifying it.
 */
export async function countUnnamedBlockers(db: Queryable, p: UnnamedBlockerCountParams): Promise<number> {
  // SOFT-DELETE-EXEMPT: per-id integrity check over the ids this write targets; archived rows must count (see above).
  const { rows } = await db.query(
    `SELECT count(*)::int AS n FROM tasks
      WHERE id = ANY($1)
        AND COALESCE($2, status) = $3
        AND ($4::boolean OR blocked_on IS NULL OR btrim(blocked_on) = '')
        AND NOT EXISTS (
              SELECT 1 FROM tasks dep
               WHERE dep.id = ANY(
                 CASE WHEN $5::boolean THEN $6::uuid[] ELSE tasks.dependencies END))`,
    [
      p.taskIds as string[],
      p.requestedStatus,
      p.blockedStatus,
      p.clearsBlockedOn,
      p.setsDeps,
      p.deps as string[] | null,
    ],
  );
  return rows[0].n;
}
