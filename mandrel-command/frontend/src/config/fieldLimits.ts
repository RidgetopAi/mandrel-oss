/**
 * fieldLimits (Command frontend) — the client-side field-size caps. They are declared once,
 * in `@mandrel/contracts`, and re-exported here so the browser accepts exactly what the
 * Command backend, the MCP surface and Postgres accept.
 */

export { TASKS_ASSIGNED_TO, TASKS_TITLE, COLUMN_BACKED_LIMITS } from '@mandrel/contracts';
export type { VarcharColumnShape } from '@mandrel/contracts';
