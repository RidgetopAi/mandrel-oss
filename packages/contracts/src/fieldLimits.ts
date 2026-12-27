/**
 * Column-backed field caps — the one declaration shared by the Command backend and the
 * Command frontend.
 *
 * `tasks.assigned_to` is `character varying(200)` and `tasks.title` is
 * `character varying(500)`
 * (`mcp-server/database/migrations/000_baseline_schema.sql`). A cap on such a field IS the
 * column length: `varcharColumn()` sets `max === length`, so there is no free number to get
 * wrong. Anything smaller invents a limit the DB does not have; anything larger hands
 * Postgres a value it rejects with a raw 22001.
 *
 * The declared shape is asserted against the live `information_schema` by the Command
 * backend's `assignedToFieldLimit.db.test.ts`.
 */

/** The shape a column really has, as asserted against information_schema. */
export interface VarcharColumnShape {
  /** Postgres table name (information_schema.columns.table_name). */
  readonly table: string;
  /** Postgres column name (information_schema.columns.column_name). */
  readonly column: string;
  /** The column's DECLARED length — asserted against the live schema by the DB test. */
  readonly length: number;
  /** The cap the validator enforces. DERIVED from `length` — never typed separately. */
  readonly max: number;
  /** Why this field is capped at all / what the cap protects. */
  readonly why: string;
}

/** A varchar(N) column: the cap IS the column length. */
function varcharColumn(
  table: string,
  column: string,
  length: number,
  why: string,
): VarcharColumnShape {
  return { table, column, length, max: length, why };
}

/** `tasks.assigned_to` — free-form assignee string (NOT a uuid FK; no registry, no enum). */
export const TASKS_ASSIGNED_TO: VarcharColumnShape = varcharColumn(
  'tasks',
  'assigned_to',
  200,
  'Free-form assignee. Capped at the column so every surface accepts exactly what ' +
    'Postgres accepts — no tighter (a silent rejection of a legal value) and no looser ' +
    '(a raw Postgres 22001 surfaced as a 500).',
);

/** `tasks.title` — the task's headline. varchar(500): the cap IS the column. */
export const TASKS_TITLE: VarcharColumnShape = varcharColumn(
  'tasks',
  'title',
  500,
  'A task title is a short identifier, but the column affords 500 and no layer has any ' +
    'business inventing a tighter limit than the schema has.',
);

/** Every column-backed limit declared here. The DB test iterates THIS. */
export const COLUMN_BACKED_LIMITS: ReadonlyArray<VarcharColumnShape> = [
  TASKS_ASSIGNED_TO,
  TASKS_TITLE,
];
