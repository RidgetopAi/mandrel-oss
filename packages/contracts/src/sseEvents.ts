import { z } from 'zod';
import { OP_EVENT_TARGET_TYPES } from './opEvents.js';
import type { OpEventTargetType } from './opEvents.js';

/**
 * SSE vocabulary — the one declaration of what the Command event stream says.
 *
 * Two families of frames share one stream:
 *   - trigger frames: one per changed row of an entity table, named by the entity;
 *   - `op` frames: one per committed `op_events` row, whose SSE `id:` is the row's `seq`.
 *
 * The migration that adds the `op_events` notify trigger cannot import this file; it spells
 * OP_EVENTS_NOTIFY_CHANNEL as a literal, and a backend test keeps the two in step.
 */

/** The entities a trigger frame can be about. */
export const SSE_ENTITIES = ['contexts', 'tasks', 'decisions', 'projects', 'sessions'] as const;
export type SseEntity = (typeof SSE_ENTITIES)[number];

/** The SSE event name of a frame built from an `op_events` row. */
export const SSE_OP_EVENT_NAME = 'op' as const;

/** The Postgres NOTIFY channel on which every committed `op_events` row announces its `seq`. */
export const OP_EVENTS_NOTIFY_CHANNEL = 'mandrel_op_events' as const;

/**
 * Which entity an op event's target belongs to, for a client's entity filter.
 * Total over OP_EVENT_TARGET_TYPES: a new target type fails type-check here until it is placed.
 * `null` = the target has no entity of its own (a link), so only an unfiltered client sees it.
 */
export const OP_EVENT_TARGET_ENTITY = {
  context: 'contexts',
  task: 'tasks',
  decision: 'decisions',
  project: 'projects',
  link: null,
} as const satisfies Record<OpEventTargetType, SseEntity | null>;

/** The data of one `op` frame. Ids and when only — never content. */
export const sseOpFrameSchema = z.strictObject({
  /** The row's `seq` as a decimal string (int8 does not fit a JS number); also the frame's `id:`. */
  seq: z.string().regex(/^[1-9][0-9]*$/),
  opId: z.string().min(1),
  targetType: z.enum(OP_EVENT_TARGET_TYPES).nullable(),
  targetId: z.uuid().nullable(),
  projectId: z.uuid().nullable(),
  /** When the row was written (ISO 8601, UTC). */
  at: z.iso.datetime({ offset: true }),
});
export type SseOpFrame = z.infer<typeof sseOpFrameSchema>;

/**
 * The `system` frame that ends a replay. A client that reconnects with a `lastEventId` cursor
 * receives, after `connected`, the `op` frames it missed and then this frame.
 *   - complete true: every deliverable row after the cursor was written; `through` is the
 *     highest `seq` written (the cursor itself when there was none).
 *   - complete false: nothing was replayed (more rows than the cap, a cursor above the table's
 *     head, or the read failed); the client must refetch. `through` is the cursor it sent.
 */
export const SSE_REPLAY_FRAME_TYPE = 'replay' as const;
export const sseReplayFrameSchema = z.strictObject({
  type: z.literal(SSE_REPLAY_FRAME_TYPE),
  complete: z.boolean(),
  through: z.string().regex(/^(0|[1-9][0-9]*)$/),
});
export type SseReplayFrame = z.infer<typeof sseReplayFrameSchema>;
