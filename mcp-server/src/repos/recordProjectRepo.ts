/**
 * recordProjectRepo — reads the project_id of the rows that full UUIDs name, and of a project named by
 * id or name. Read-only; takes a REQUIRED Queryable and reads no env.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';

/** The tables a record id can name. Fixed identifiers: no caller text reaches the SQL. */
export const RECORD_TABLES = ['contexts', 'technical_decisions', 'tasks', 'task_attachments', 'sessions'] as const;
export type RecordTable = (typeof RECORD_TABLES)[number];

/** `<table>:<lowercase uuid>` — the key of one row in the map readRecordProjects returns. */
export const recordKey = (table: RecordTable, id: string): string => `${table}:${id.toLowerCase()}`;

/** project_id of every named row that exists, in ONE query: `<table>:<id>` -> project id. */
export async function readRecordProjects(
  q: Queryable,
  idsByTable: ReadonlyMap<RecordTable, readonly string[]>
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const parts: string[] = [];
  const params: string[][] = [];
  for (const table of RECORD_TABLES) {
    const ids = idsByTable.get(table);
    if (!ids || ids.length === 0) continue;
    params.push([...ids]);
    parts.push(`SELECT '${table}' AS tbl, id::text AS id, project_id::text AS project_id FROM ${table} WHERE id = ANY($${params.length}::uuid[])`);
  }
  if (parts.length === 0) return found;
  const r = await q.query(parts.join(' UNION ALL '), params);
  for (const row of r.rows) found.set(recordKey(row.tbl as RecordTable, row.id as string), row.project_id as string);
  return found;
}

/** The id of the project named by a UUID or a name, or null. */
export async function readProjectIdByRef(q: Queryable, isUuid: boolean, ref: string): Promise<string | null> {
  const r = await q.query(isUuid ? 'SELECT id FROM projects WHERE id = $1' : 'SELECT id FROM projects WHERE name = $1', [ref]);
  return r.rows.length > 0 ? (r.rows[0].id as string) : null;
}
