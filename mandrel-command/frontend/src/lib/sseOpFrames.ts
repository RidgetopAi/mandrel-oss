/**
 * Client side of the `op` frames on the Command event stream.
 *
 * - An `op` frame names what changed by `targetType`; the contracts table maps that to an
 *   entity, and the frame is fed to the SAME coalescer a trigger frame of that entity uses,
 *   so it invalidates exactly the roots SSE_ENTITY_QUERY_ROOTS lists for it.
 * - A `link` frame has no entity of its own: it invalidates the roots of SSE_LINK_FRAME_ENTITIES.
 *   A project frame whose opId is in SSE_CASCADE_OP_IDS also invalidates SSE_CASCADE_ENTITIES.
 * - A context, task or decision frame also invalidates the projects roots, as does a no-target
 *   frame whose opId is in SSE_PROJECT_DERIVED_OP_IDS. Any other no-target frame and a frame
 *   that fails the schema invalidate nothing; both are recorded in the diagnostics ring.
 * - The highest `seq` seen is the replay cursor; every reconnect URL carries it as `lastEventId`.
 * - At a reconnect open, the roots of SSE_REPLAY_COVERED_ENTITIES wait for the replay frame and
 *   are invalidated only if it says `complete: false` (or none arrives within the timeout); the
 *   links-panel sub-keys of SSE_RECONNECT_SUBKEYS are invalidated at once.
 */
import type { QueryClient } from '@tanstack/react-query';
import {
  OP_EVENT_TARGET_ENTITY,
  sseOpFrameSchema,
  sseReplayFrameSchema,
  type SseEntity,
  type SseOpFrame,
} from '@mandrel/contracts';
import { sseConfig } from '../config/sseConfig';
import {
  SSE_CASCADE_ENTITIES,
  SSE_CASCADE_OP_IDS,
  SSE_LINK_FRAME_ENTITIES,
  SSE_PROJECT_DERIVED_ENTITIES,
  SSE_PROJECT_DERIVED_OP_IDS,
  SSE_RECONNECT_SUBKEYS,
  SSE_REPLAY_COVERED_ENTITIES,
} from '../config/sseReplayCovered';
import type { AidisDbEvent } from '../types/events';
import { sseDiagnostics as diag } from './sseDiagnostics';
import {
  SSE_ENTITY_QUERY_ROOTS,
  SSE_ERROR_QUERY_ROOTS,
  allSseQueryRoots,
  type QueryKeyRoot,
} from './sseQueryKeyRoots';

/** `a` is a higher decimal-string seq than `b` (seqs carry no leading zeros). */
const seqGreater = (a: string, b: string) =>
  a.length !== b.length ? a.length > b.length : a > b;

/** Roots only covered entities refetch: not shared with an uncovered entity or the error roots. */
function withheldRoots(covered: readonly SseEntity[]): QueryKeyRoot[] {
  const keep = new Set<string>(SSE_ERROR_QUERY_ROOTS.map((r) => r[0]));
  const isCovered = (e: string) => (covered as readonly string[]).includes(e);
  for (const [entity, roots] of Object.entries(SSE_ENTITY_QUERY_ROOTS)) {
    if (!isCovered(entity)) roots.forEach((r) => keep.add(r[0]));
  }
  return allSseQueryRoots().filter((r) => !keep.has(r[0]));
}

/** The entities an op frame invalidates the roots of, de-duplicated; empty when it names none. */
function entitiesOf(targetType: SseOpFrame['targetType'], opId: string): SseEntity[] {
  if (targetType === null) {
    return (SSE_PROJECT_DERIVED_OP_IDS as readonly string[]).includes(opId) ? ['projects'] : [];
  }
  if (targetType === 'link') return [...SSE_LINK_FRAME_ENTITIES];
  const own = OP_EVENT_TARGET_ENTITY[targetType];
  const cascades = targetType === 'project' && (SSE_CASCADE_OP_IDS as readonly string[]).includes(opId);
  const derived = own && (SSE_PROJECT_DERIVED_ENTITIES as readonly SseEntity[]).includes(own);
  return [
    ...new Set<SseEntity>([
      ...(own ? [own] : []),
      ...(cascades ? SSE_CASCADE_ENTITIES : []),
      ...(derived ? (['projects'] as const) : []),
    ]),
  ];
}

export type OpFrameConsumer = {
  /** An `op` frame's raw data. */
  onOp: (data: string) => void;
  /** A `system` frame's raw data (only the replay frame matters). */
  onSystem: (data: string) => void;
  /** The `lastEventId` for the next connect URL, or null before any op frame. */
  cursor: () => string | null;
  /** A stream opened: invalidate what a reconnect must (nothing on the first open). */
  onOpen: (isReconnect: boolean) => void;
  dispose: () => void;
};

export function createOpFrameConsumer(
  queryClient: QueryClient,
  schedule: (evt: AidisDbEvent) => void,
): OpFrameConsumer {
  let cursor: string | null = null;
  let waiting: QueryKeyRoot[] | null = null;
  let waitTimer: ReturnType<typeof setTimeout> | null = null;

  const invalidate = (roots: readonly (readonly string[])[]) =>
    roots.forEach((queryKey) => queryClient.invalidateQueries({ queryKey }));

  const settle = (refetch: boolean) => {
    if (waitTimer) clearTimeout(waitTimer);
    waitTimer = null;
    const roots = waiting;
    waiting = null;
    if (refetch && roots) invalidate(roots);
  };

  const parse = (data: string): unknown => {
    try {
      return JSON.parse(data);
    } catch {
      return undefined;
    }
  };

  return {
    onOp(data) {
      const frame = sseOpFrameSchema.safeParse(parse(data));
      if (!frame.success) {
        diag.record('op-malformed', frame.error.issues[0]?.message);
        return;
      }
      const { seq, targetType, targetId, projectId, at } = frame.data;
      if (cursor === null || seqGreater(seq, cursor)) cursor = seq;
      const entities = entitiesOf(targetType, frame.data.opId);
      if (entities.length === 0) {
        diag.record('op-ignored', `seq ${seq} targetType ${targetType}`);
        return;
      }
      for (const entity of entities) {
        schedule({ entity, action: 'update', id: targetId ?? '', projectId: projectId ?? undefined, at });
      }
    },
    onSystem(data) {
      const frame = sseReplayFrameSchema.safeParse(parse(data));
      if (frame.success) settle(!frame.data.complete);
      else if ((parse(data) as { type?: unknown } | null)?.type === 'replay') {
        diag.record('replay-malformed');
      }
    },
    cursor: () => cursor,
    onOpen(isReconnect) {
      settle(false);
      if (!isReconnect) return;
      const held = withheldRoots(SSE_REPLAY_COVERED_ENTITIES);
      invalidate(allSseQueryRoots().filter((r) => !held.includes(r)));
      invalidate(SSE_RECONNECT_SUBKEYS);
      if (held.length === 0) return;
      waiting = held;
      waitTimer = setTimeout(() => settle(true), sseConfig.replayWaitTimeoutMs);
    },
    dispose: () => settle(false),
  };
}
