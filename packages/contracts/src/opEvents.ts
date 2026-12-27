import { z } from 'zod';

/**
 * Op-event vocabulary — the one declaration of every list and the row shape the `op_events`
 * table and its writers derive from. The table's CHECK constraints
 * cannot import this file; the migration that changes a value is where they are kept in step.
 *
 * Event rows hold ids, who and when — never content. That is enforced HERE, for
 * every later writer: the row schema is strict at the top level (an unknown key such as
 * `content` is rejected) and `data` is a flat bag of scalars whose strings are capped.
 */

/** What an event is about. W3.2 uses only `context`; the rest are the W3.3 ops, in plan order. */
export const OP_EVENT_TARGET_TYPES = ['context', 'decision', 'task', 'link', 'project'] as const;
export type OpEventTargetType = (typeof OP_EVENT_TARGET_TYPES)[number];

/** The kind of effect the operation had. */
export const OP_EVENT_EFFECTS = ['write', 'scope-switch', 'security'] as const;
export type OpEventEffect = (typeof OP_EVENT_EFFECTS)[number];

/** How the operation ended. */
export const OP_EVENT_OUTCOMES = ['ok', 'denied'] as const;
export type OpEventOutcome = (typeof OP_EVENT_OUTCOMES)[number];

/** The row-shape revision a writer stamps and a reader checks. */
export const OP_EVENT_SCHEMA_VERSION = 1 as const;

/** Cap on the length of any string value inside `data` — ids and short labels, never content. */
export const OP_EVENT_DATA_MAX_STRING = 200;

const uuidOrNull = z.uuid().nullable();
const stringOrNull = z.string().nullable();

/** `data`: a FLAT object of scalars; each string at most OP_EVENT_DATA_MAX_STRING characters. */
const opEventDataSchema = z.record(
  z.string(),
  z.union([z.string().max(OP_EVENT_DATA_MAX_STRING), z.number(), z.boolean(), z.null()]),
);

/** One `op_events` row, snake_case exactly as the table names its columns. Unknown keys are rejected. */
export const opEventRowSchema = z.strictObject({
  // int8 arrives from node-postgres as text: a positive integer carried as a decimal string.
  seq: z.string().regex(/^[1-9][0-9]*$/),
  event_id: z.uuid(),
  occurred_at: z.union([z.date(), z.iso.datetime({ offset: true })]),
  op_id: z.string().min(1),
  effect: z.enum(OP_EVENT_EFFECTS),
  outcome: z.enum(OP_EVENT_OUTCOMES),
  project_id: uuidOrNull,
  target_type: z.enum(OP_EVENT_TARGET_TYPES).nullable(),
  target_id: uuidOrNull,
  principal_id: uuidOrNull,
  delegated_by: uuidOrNull,
  credential_kind: stringOrNull,
  credential_id: stringOrNull,
  actor: stringOrNull,
  connection_key: stringOrNull,
  session_id: stringOrNull,
  request_id: stringOrNull,
  entry: stringOrNull,
  data: opEventDataSchema,
  schema_version: z.literal(OP_EVENT_SCHEMA_VERSION),
});

export type OpEventRow = z.infer<typeof opEventRowSchema>;
