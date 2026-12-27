/**
 * Decision row read for the Command backend (archive / restore handlers).
 *
 * Every function takes a REQUIRED query-capable handle first (no default) and reads no env.
 * The handle type is declared locally so this file imports neither `pg` nor the backend's
 * database connection module.
 */

/** Minimal query-capable handle (a pool or a client satisfies it). */
export interface DecisionRowQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

/** The inputs the archive/restore delegation needs. */
export interface DecisionRow {
  title: string;
  project_id: string;
}

/** A decision's title + owning project, or null if the row does not exist. */
export async function findDecisionRow(db: DecisionRowQueryable, id: string): Promise<DecisionRow | null> {
  const res = await db.query('SELECT title, project_id FROM technical_decisions WHERE id = $1', [id]);
  return (res.rows[0] as DecisionRow | undefined) ?? null;
}
