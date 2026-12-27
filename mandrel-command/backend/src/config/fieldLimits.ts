/**
 * fieldLimits (Command backend) — field-size caps DERIVED FROM THE COLUMN, not typed by
 * hand into a zod schema (Phase 1 item 2).
 *
 * ── THE DEFECT THIS CLOSES ────────────────────────────────────────────────────────────
 * `tasks.assigned_to` is `character varying(200)`
 * (`mcp-server/database/migrations/000_baseline_schema.sql:5109`). The MCP surface caps it
 * at the column (`mcp-server/src/config/fieldLimits.ts` `'tasks.assigned_to'`). This
 * backend's zod schemas capped it at a bare literal `100` in two places
 * (`validation/schemas.ts` CreateTaskSchema / UpdateTaskSchema). So a 101..200-char
 * assignee that MCP accepts and Postgres stores was rejected by the Command UI — two
 * surfaces over one column disagreeing, with the tighter one inventing a limit the DB does
 * not have.
 *
 * ── WHERE THE CAPS LIVE ───────────────────────────────────────────────────────────────
 * The column-backed caps (`tasks.assigned_to`, `tasks.title`) are declared once in
 * `@mandrel/contracts` and re-exported here; the declared column shape is asserted against
 * the LIVE `information_schema` by `__tests__/assignedToFieldLimit.db.test.ts`.
 *
 * SCOPE: this module re-exports only the caps this backend actually enforces, plus the
 * transient (no-column) tag limits below.
 */

import { TAG_LIMITS } from '@mandrel/contracts';

// The column-backed caps are declared once, in `@mandrel/contracts`.
export { TASKS_ASSIGNED_TO, TASKS_TITLE, COLUMN_BACKED_LIMITS } from '@mandrel/contracts';
export type { VarcharColumnShape } from '@mandrel/contracts';

// ═════════════════════════════════════════════════════════════════════════════════════
// TRANSIENT LIMITS — caps on inputs with NO column beneath them
// ═════════════════════════════════════════════════════════════════════════════════════
/**
 * `contexts/tasks/decisions.tags` is an unbounded `TEXT[]`, so the tag caps are deliberate
 * product policy with no column forcing them. Their one declaration is `TAG_LIMITS` in
 * `@mandrel/contracts`, shared with the MCP server; this module only re-exposes it in the
 * shape the schemas consume.
 */
export interface TransientLimitShape {
  /** The key of this entry in the shared `TAG_LIMITS`. */
  readonly key: string;
  /** The cap, taken from the shared declaration. */
  readonly max: number;
  /** Why the cap exists at all. */
  readonly why: string;
}

/** A single tag element. */
export const TAG_LENGTH: TransientLimitShape = {
  key: 'tagLength',
  max: TAG_LIMITS.tagLength.max,
  why: TAG_LIMITS.tagLength.why,
};

/** Max tags on one record. */
export const TAG_COUNT: TransientLimitShape = {
  key: 'tagCount',
  max: TAG_LIMITS.tagCount.max,
  why: TAG_LIMITS.tagCount.why,
};

/** Every transient limit this package enforces. */
export const TRANSIENT_LIMITS: ReadonlyArray<TransientLimitShape> = [TAG_LENGTH, TAG_COUNT];
