/**
 * carriedSpineLabelRepo — the ONLY SQL home of the carried-spine label read (W3.3). Every
 * function takes a REQUIRED Queryable first (no default) and reads no env.
 * Moved verbatim out of services/handoffCarriedFields.ts (resolveCarriedSpine): same SQL text,
 * same parameters, same kind -> table choice.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';
import type { ResolvableEntity } from '../utils/idResolver.js';

/**
 * The kind vocabulary the service passes (its SPINE_KINDS is typed ResolvableEntity). The
 * kind -> table choice is preserved exactly: 'context' -> contexts, 'task' -> tasks, anything
 * else -> technical_decisions.
 */
export type CarriedSpineKind = ResolvableEntity;

/** One label row: `body` is the content for a context and NULL for a task / decision. */
export interface CarriedSpineLabelRow {
  kind_label: unknown;
  body: unknown;
}

/**
 * The live (non-archived) label row for a resolved id, or undefined when no row comes back.
 * The table name is chosen from the fixed kind vocabulary and is never user input; $1 is BOUND.
 */
export async function readCarriedSpineLabel(
  q: Queryable,
  kind: CarriedSpineKind,
  id: string,
): Promise<CarriedSpineLabelRow | undefined> {
  return kind === 'context'
    ? (await q.query(
        'SELECT context_type AS kind_label, content AS body FROM contexts' +
          ' WHERE id = $1 AND archived_at IS NULL',
        [id],
      )).rows[0]
    : (await q.query(
        `SELECT title AS kind_label, NULL AS body FROM ${kind === 'task' ? 'tasks' : 'technical_decisions'}` +
          ' WHERE id = $1 AND archived_at IS NULL',
        [id],
      )).rows[0];
}
