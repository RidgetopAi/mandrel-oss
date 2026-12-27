import type { OpId, SseEntity } from '@mandrel/contracts';
import { queryKeys } from '../lib/queryKeys';

/**
 * What the Command UI trusts a reconnect replay for.
 *
 * An entity on SSE_REPLAY_COVERED_ENTITIES has every writer of its table emit an op event, so
 * after a reconnect its query roots are NOT refetched when the replay frame says `complete`:
 * the replayed op frames already invalidated whatever changed while the stream was away.
 * Sessions are off the list (no session replay) and keep refetching at every reconnect.
 *
 * Projects are on the list, but the project pages show more than project rows, so four kinds
 * of write reach covered pages without an op frame of their own entity, and each is closed
 * here on the client:
 *   - the project list and detail rows and the insights cards show counts and activity derived
 *     from contexts, tasks and decisions: SSE_PROJECT_DERIVED_ENTITIES name the entities whose
 *     frame also invalidates the projects roots;
 *   - a git push writes an event with no target: SSE_PROJECT_DERIVED_OP_IDS name the no-target
 *     op ids whose frame invalidates the projects roots (any other no-target frame stays ignored);
 *   - the project sessions card reads sessions, which have no replay, and the project list's
 *     membership follows access grants written with no op event: both prefixes are in
 *     SSE_RECONNECT_SUBKEYS and refetch at every reconnect open;
 *   - a link/unlink frame names no entity: SSE_LINK_FRAME_ENTITIES are invalidated for it;
 *   - a project delete cascades into contexts, tasks and decisions: SSE_CASCADE_OP_IDS name the
 *     op ids whose frame also invalidates SSE_CASCADE_ENTITIES;
 *   - an edge minted as a by-product of a record op changes the links panel of the OTHER
 *     endpoint, whose entity gets no frame: SSE_RECONNECT_SUBKEYS are invalidated at every
 *     reconnect open, even while their roots wait for the replay.
 *
 * Silent by design, because no page reads them: embedding vectors, content and embedded
 * hashes, the declared limbs written after the event, and the background re-embed sweep.
 */
export const SSE_REPLAY_COVERED_ENTITIES: readonly SseEntity[] = [
  'contexts',
  'tasks',
  'decisions',
  'projects',
];

/** The entities whose pages show links; a link/unlink op frame invalidates their roots. */
export const SSE_LINK_FRAME_ENTITIES: readonly SseEntity[] = ['contexts', 'tasks', 'decisions'];

/** Op ids whose frame (target type project) also changes the entities in SSE_CASCADE_ENTITIES. */
export const SSE_CASCADE_OP_IDS: readonly OpId[] = ['project_delete'];

/** The entities a cascading op id deletes or changes along with its project. */
export const SSE_CASCADE_ENTITIES: readonly SseEntity[] = ['contexts', 'tasks', 'decisions'];

/** The entities whose op frame (live or replayed) also invalidates the projects roots. */
export const SSE_PROJECT_DERIVED_ENTITIES: readonly SseEntity[] = ['contexts', 'tasks', 'decisions'];

/** The no-target op ids whose frame invalidates the projects roots. */
export const SSE_PROJECT_DERIVED_OP_IDS: readonly OpId[] = ['session_git_push'];

/**
 * Query-key prefixes invalidated at every reconnect open: the links panels, the project list
 * (membership follows grants written without an event) and the project sessions card.
 */
export const SSE_RECONNECT_SUBKEYS: readonly (readonly string[])[] = [
  [...queryKeys.contexts.all, 'links'],
  [...queryKeys.tasks.all, 'links'],
  [...queryKeys.decisions.all, 'links'],
  queryKeys.projects.lists(),
  [...queryKeys.projects.all, 'sessions'],
];
