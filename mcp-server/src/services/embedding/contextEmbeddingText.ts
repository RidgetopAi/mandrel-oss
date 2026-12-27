/**
 * THE CONTEXT EMBED TEXT: the single definition of what a `contexts` row means to the
 * embedder. Counterpart of taskEmbeddingText.ts and decisionEmbeddingText.ts.
 * handlers/context.ts re-exports these names; the store path, the edit re-embed path and the
 * backfill all build the SAME text from here (one source, no drift).
 */

/**
 * Extract a title from context content (markdown header / bold / short first line /
 * first 50 chars). Module-level so the store path, the edit re-embed path, AND the
 * gemma backfill all build the SAME embedding text — one source, no drift.
 */
export function extractContextTitle(content: string): string {
  const trimmed = content.trim();
  const markdownTitleMatch = trimmed.match(/^#{1,6}\s*(.+)|^\*\*(.+?)\*\*/);
  if (markdownTitleMatch) {
    return markdownTitleMatch[1] || markdownTitleMatch[2];
  }
  const firstLine = trimmed.split('\n')[0];
  if (firstLine && firstLine.length <= 100 && firstLine.length >= 10) {
    if (!/[.!?]$/.test(firstLine) || /[:-]$/.test(firstLine)) {
      return firstLine;
    }
  }
  return trimmed.substring(0, 50).replace(/\s+$/, '');
}

/**
 * Build the hybrid embedding text for a context, EXACTLY as context_store does
 * (Type + Tags + title + first 1000 chars). Shared by store, edit-re-embed, and backfill.
 */
export function buildContextEmbeddingText(contextType: string, tags: string[], content: string): string {
  return [
    `Type: ${contextType}`,
    tags.length ? `Tags: ${tags.join(', ')}` : '',
    extractContextTitle(content),
    content.substring(0, 1000),
  ].filter(Boolean).join('\n');
}
