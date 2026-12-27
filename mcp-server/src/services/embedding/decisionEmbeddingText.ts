/**
 * THE DECISION EMBED TEXT: the single definition of what a `technical_decisions` row means to
 * the embedder. Counterpart of taskEmbeddingText.ts and contextEmbeddingText.ts.
 * handlers/decisions.ts re-exports it; record, update and the backfill all build from here.
 */
import { boundEmbeddingText } from '../../config/embeddingConfig.js';

/**
 * Build the hybrid embedding text for a decision, mirroring how context_store
 * combines title + tags + type + content. A decision's "content" is the union of
 * its human-authored prose fields — title, description, rationale, and (when set)
 * the problem statement and success criteria — so a semantically-equivalent query
 * ('critical security decision', 'authentication') lands near the right row.
 *
 * Pure + side-effect-free so it can be reused by record, update, and the backfill.
 */
export function buildDecisionEmbeddingText(parts: {
  decisionType?: string | null;
  title?: string | null;
  description?: string | null;
  rationale?: string | null;
  problemStatement?: string | null;
  successCriteria?: string | null;
  tags?: string[] | null;
}): string {
  const text = [
    parts.decisionType ? `Type: ${parts.decisionType}` : '',
    parts.tags && parts.tags.length ? `Tags: ${parts.tags.join(', ')}` : '',
    parts.title || '',
    parts.description || '',
    parts.rationale || '',
    parts.problemStatement || '',
    parts.successCriteria || '',
  ].map(s => (s || '').trim()).filter(Boolean).join('\n');

  // EMBED-BOUNDED: the decision-side counterpart of the invariant
  // handlers/context.ts has always had (it embeds only content.substring(0, 1000)).
  //
  // THE BUG THIS CLOSES: this text concatenates description + rationale + problemStatement
  // + successCriteria UNBOUNDED and hands the whole thing to the embedder, which THROWS
  // above EMBEDDING_MAX_TEXT_LENGTH (8000). Both call sites catch that throw and store the
  // decision WITHOUT an embedding — so a long decision silently drops out of semantic
  // search. This was already reachable BEFORE the field-cap fix (the old caps summed to
  // ~11,255 chars > 8000); raising the prose fields to their TEXT columns' ceiling would
  // have made it routine. Bounding HERE (in the one shared builder, not at the two call
  // sites) means record AND re-embed are both covered and a third call site inherits it.
  //
  // Truncating the EMBED INPUT never truncates the STORED decision — the full prose is
  // persisted either way. Leading text still retrieves; no embedding retrieves nothing.
  return boundEmbeddingText(text);
}

