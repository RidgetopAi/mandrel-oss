/**
 * Helpers shared by TasksHandler's create path, its search path and the task_update modules
 * (updateGates / updateSetClause / updateWrite). Moved verbatim out of handlers/tasks.ts so the
 * update modules can use them without importing the handler (which would be a cycle).
 */
import { activeEmbeddingColumn } from '../../config/embeddingConfig.js';
import { ACTOR_ANONYMOUS } from '../../config/actorRegistry.js';
import { ambientTokenRole, ambientTokenPrincipal } from '../../services/effectiveProjectScope.js';
import { embeddingService } from '../../services/embedding.js';
import { onEmbedFailure } from '../../services/embedResilience.js';

/**
 * WHO a punch build/verdict write is stamped as — `[actor, anonymousMarker, credential]`
 * for `stampAuthenticatedActor`.
 *  - Role-scoped API token (worker/critic): the actor is the TOKEN'S OWN identity (its owner
 *    principal) and the credential is its scoped role. The X-Actor-ID header is IGNORED for
 *    stamping rather than refused: it is a legitimate attribution handle on every other record
 *    (sessions, claims), so refusing a disagreeing header would break working clients, while
 *    ignoring it costs nothing — the rule reads the stamp, not the header.
 *  - Full token / OAuth / static bearer / in-process: today's behaviour — the call's derived
 *    actor (which already prefers the verified principal over the header) and NO credential, since
 *    those credentials carry no scoped role to compare.
 */
export function punchStampIdentity(actor: string | undefined | null): [string | undefined | null, string, string | undefined] {
    const role = ambientTokenRole();
    if (!role) return [actor, ACTOR_ANONYMOUS, undefined];
    return [ambientTokenPrincipal() ?? actor, ACTOR_ANONYMOUS, role];
}

/**
 * THE ACTIVE EMBEDDING COLUMN for `tasks` (migration 088 adds both `embedding` (1536-d,
 * MiniLM — the legacy column, still selectable for rollback) and `embedding_gemma` (768-d —
 * the code default since 2026-08-19 and what every instance runs since the 08-13 fleet
 * cutover); config decides which one this process reads and writes).
 *
 * A trusted identifier from config, never user input, so it is safe to interpolate into SQL —
 * the same contract services/reembedBackfill.ts relies on. Resolved once at module load,
 * matching that engine: MANDREL_EMBEDDER does not change within a process.
 */
export const TASK_EMBED_COL = activeEmbeddingColumn();

/**
 * A pgvector literal from a raw embedding. ONE definition because both the WRITE path
 * (embedTaskInline) and the SEARCH path (searchTasks) must produce the same literal form — the
 * write side and the read side disagreeing on formatting is a class of bug that presents as
 * "similarity is subtly wrong", not as an error.
 */
export function toVectorLiteral(embedding: number[]): string {
    return `[${embedding.join(',')}]`;
}

/**
 * Embed a task's text INLINE, degrading rather than failing (the DEGRADE + PERSIST + ALERT
 * pattern established at handlers/context.ts storeContext and handlers/decisions.ts
 * recordDecision).
 *
 * Returns a pgvector literal, or NULL when there is nothing to embed OR the embedder failed.
 * NULL IS THE NEEDS-EMBEDDING MARKER the self-heal worker and the backfill both select on
 * (services/reembedBackfill.ts needsReembedSql), so a degraded write is automatically
 * recovered on the next 15-minute sweep. It NEVER throws: the caller is about to persist the
 * task, and an embedder outage must never cost a user their task.
 *
 * EMPTY TEXT short-circuits without calling the embedder. A task with no title, no
 * description, no tags, no type and no priority has no meaning to embed, and an embedding of
 * '' would be a NOT-NULL vector — which would look "embedded" to the NULL predicate above and
 * never be revisited even after the row gained real content.
 */
export async function embedTaskInline(
    text: string,
    op: 'create' | 'update',
    recordId?: string,
): Promise<string | null> {
    if (!text.trim()) return null;
    try {
        const result = await embeddingService.generateEmbedding({ text, role: 'document' });
        return toVectorLiteral(result.embedding);
    } catch (embedError) {
        onEmbedFailure({ table: 'tasks', op, recordId, error: embedError });
        return null;
    }
}
