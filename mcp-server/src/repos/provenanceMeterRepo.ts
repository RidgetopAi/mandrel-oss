/**
 * provenanceMeterRepo — the ONLY SQL home of the edge provenance meter's reads (W3.3). The four
 * statements read the `link_provenance*` views migration 079 defines over `links`: the weekly
 * class rollup, the weekly source grain, the declared count and the source liveness query. Every
 * function takes a REQUIRED Queryable first (no default, so a caller cannot reach for the process
 * pool by accident) and reads no env or config: the per-query timeout the two alarm reads carry
 * arrives as a parameter.
 *
 * Moved verbatim out of services/provenanceMeter.ts: same SQL text, same parameters in the same
 * order. The service owns the weeks default, the row mapping and the timeout's configured value.
 */
import type { QueryConfig, QueryResultRow } from 'pg';
import type { Queryable } from '../infra/db/unitOfWork.js';

/**
 * Statement-level timeout wrapper for THE ALARM'S two reads (countDeclaredEdgesInWindow,
 * readSourceLivenessRows) — pg's per-query `query_timeout`, so a hung query THROWS
 * ('Query read timeout') instead of blocking forever. WHY: with no bound
 * anywhere in the chain (server statement_timeout is 0), one hung meter query wedged the
 * alarm's single-flight latch permanently — silent blindness, the exact shape the meter's
 * FAIL LOUD rule exists to prevent. Scoped here, NOT pool-wide: migrations/backfills may
 * legitimately run long. `query_timeout` is read per-query at runtime (pg client.js) but
 * @types/pg only declares it on ClientConfig, hence the narrow intersection type.
 */
function withMeterTimeout(
  text: string,
  values: unknown[],
  timeoutMs: number,
): QueryConfig & { query_timeout: number } {
  return { text, values, query_timeout: timeoutMs };
}

/** One row of link_provenance_weekly_class, as the database returns it. */
export interface MeterClassRow extends QueryResultRow {
  week_start: string;
  project_id: string | null;
  declared: number;
  guessed: number;
  unclassified: number;
  total: number;
  declared_rate: string | number | null;
}

/** One row of link_provenance_weekly, as the database returns it. */
export interface MeterSourceRow extends QueryResultRow {
  week_start: string;
  project_id: string | null;
  created_by: string | null;
  provenance_class: 'declared' | 'guessed' | 'unclassified';
  edges: number;
}

/** One row of the source liveness query. */
export interface SourceLivenessRow extends QueryResultRow {
  source: string;
  peak_weekly: number;
  in_window: number;
}

/**
 * The two weekly reads: the last `weeks` weeks (including the current partial week), optionally
 * scoped to one project (null = every project).
 */
export async function readMeterWeeklyRows(
  q: Queryable,
  weeks: number,
  projectId: string | null,
): Promise<{ classRows: MeterClassRow[]; sourceRows: MeterSourceRow[] }> {
  const since = `date_trunc('week', now()) - ($1::int - 1) * interval '1 week'`;
  const projectFilter = projectId === null ? '' : 'AND project_id = $2::uuid';
  const params: unknown[] = projectId === null ? [weeks] : [weeks, projectId];

  const classRes = await q.query<MeterClassRow>(
    `SELECT week_start::text, project_id::text, declared, guessed, unclassified, total,
            declared_rate
       FROM link_provenance_weekly_class
      WHERE week_start >= ${since} ${projectFilter}
      ORDER BY week_start DESC, project_id`,
    params
  );
  const sourceRes = await q.query<MeterSourceRow>(
    `SELECT week_start::text, project_id::text, created_by, provenance_class, edges
       FROM link_provenance_weekly
      WHERE week_start >= ${since} ${projectFilter}
      ORDER BY week_start DESC, edges DESC`,
    params
  );
  return { classRows: classRes.rows, sourceRows: sourceRes.rows };
}

/** Count of DECLARED-class edges minted in the rolling window ending now. */
export async function countDeclaredEdgesInWindow(
  q: Queryable,
  windowDays: number,
  timeoutMs: number,
): Promise<number> {
  const res = await q.query<{ declared: number }>(withMeterTimeout(
    `SELECT count(*)::int AS declared
       FROM link_provenance
      WHERE provenance_class = 'declared'
        AND created_at >= now() - ($1::numeric * interval '1 day')`,
    [windowDays],
    timeoutMs,
  ));
  return res.rows[0].declared;
}

/** Every historically active source with its peak weekly mints and its mints in the window. */
export async function readSourceLivenessRows(
  q: Queryable,
  args: { windowDays: number; lookbackWeeks: number; activePerWeek: number },
  timeoutMs: number,
): Promise<SourceLivenessRow[]> {
  const res = await q.query<SourceLivenessRow>(withMeterTimeout(
    `WITH weekly AS (
       SELECT created_by, date_trunc('week', created_at) AS week, count(*)::int AS edges
         FROM link_provenance
        WHERE created_by IS NOT NULL
          AND created_at >= date_trunc('week', now()) - ($2::int * interval '1 week')
        GROUP BY 1, 2
     ),
     active AS (
       SELECT created_by, max(edges)::int AS peak_weekly
         FROM weekly
        GROUP BY 1
       HAVING max(edges) >= $3::int
     ),
     recent AS (
       SELECT created_by, count(*)::int AS in_window
         FROM link_provenance
        WHERE created_by IS NOT NULL
          AND created_at >= now() - ($1::numeric * interval '1 day')
        GROUP BY 1
     )
     SELECT a.created_by AS source,
            a.peak_weekly,
            COALESCE(r.in_window, 0)::int AS in_window
       FROM active a
       LEFT JOIN recent r ON r.created_by = a.created_by
      ORDER BY a.created_by`,
    [args.windowDays, args.lookbackWeeks, args.activePerWeek],
    timeoutMs,
  ));
  return res.rows;
}
