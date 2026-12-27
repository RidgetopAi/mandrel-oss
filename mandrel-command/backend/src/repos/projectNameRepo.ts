/**
 * Project display-name read for the Command backend (TreeWalker tier label).
 *
 * Every function takes a REQUIRED query-capable handle first (no default) and reads no env.
 * The handle type is declared locally so this file imports neither `pg` nor the backend's
 * database connection module.
 */

/** Minimal query-capable handle (a pool or a client satisfies it). */
export interface ProjectNameQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
}

/** A project's name, or undefined if the row does not exist. */
export async function findProjectName(db: ProjectNameQueryable, projectId: string): Promise<string | undefined> {
  const r = await db.query('SELECT name FROM projects WHERE id = $1', [projectId]);
  return r.rows.length ? ((r.rows[0] as { name: string }).name) : undefined;
}
