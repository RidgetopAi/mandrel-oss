import { EMBEDDER_DEFAULTS, EMBEDDER_GEOMETRY, EMBEDDER_KEYS, isEmbedderKey } from '@mandrel/contracts';
import type { EmbedderKey } from '@mandrel/contracts';

/**
 * ACTIVE EMBEDDING COLUMN — the ONE name every backend vector-SQL site must use.
 *
 * WHY THIS EXISTS (a past incident — fix the CLASS, not the instance):
 *   The Command backend runs read-only vector ANALYTICS (similarity matrices,
 *   projections, clusters, knowledge-gap, dataset listing, row-to-row related
 *   contexts). Every one of those hardcoded the literal `embedding` column. After
 *   the gemma cutover (MANDREL_EMBEDDER=gemma), new rows embed into a DIFFERENT
 *   column (`embedding_gemma`) and the legacy `embedding` column goes NULL for
 *   them — so every hardcoded ref silently points at the stale/empty column. That
 *   is N drifting copies of one decision. This centralizes it into ONE helper.
 *
 * SOURCE: the geometry (keys, each key's default column, each key's dimensions) is declared
 *   ONCE in @mandrel/contracts (EMBEDDER_GEOMETRY) and read by both the Mandrel core
 *   (mcp-server/src/config/embeddingConfig.ts) and this file. Only the env overrides of the
 *   column names (MANDREL_MINILM_COLUMN / MANDREL_GEMMA_COLUMN) and the active key
 *   (MANDREL_EMBEDDER) are read here.
 *
 * SECURITY: the returned value is a TRUSTED identifier sourced from config (never
 * user input) — safe to interpolate into SQL. The analytics SQL already filters
 * `<col> IS NOT NULL`, so it degrades gracefully while a gemma backfill still has
 * NULLs.
 */

/** key → column: the env override (as the core's embedders() reads it), else the contracts default. */
function embedderColumn(key: EmbedderKey): string {
  const override =
    key === 'minilm' ? process.env.MANDREL_MINILM_COLUMN : process.env.MANDREL_GEMMA_COLUMN;
  return override || EMBEDDER_GEOMETRY[key].column;
}

/**
 * The active embedder key — selected by MANDREL_EMBEDDER, defaulting to `gemma`.
 *
 * IDENTICAL semantics to the core's activeEmbedderKey() (embeddingConfig.ts), and that
 * is the whole point of this mirror: if these two disagree, the backend queries a
 * different column than the mcp-server writes, and the UI's search goes empty with no
 * error. `gemma` is the default (embeddinggemma via Ollama, what the
 * fleet runs); `minilm` (in-process, offline) stays selectable as an explicit opt-in.
 *
 * An UNRECOGNIZED value THROWS rather than falling back — a typo'd env used to land on
 * the legacy column silently, which is the exact split-brain this file exists to prevent.
 * ABSENT is not an error; absent means gemma.
 */
export function activeEmbedderKey(): EmbedderKey {
  const k = process.env.MANDREL_EMBEDDER || EMBEDDER_DEFAULTS.key;
  if (!isEmbedderKey(k)) {
    throw new Error(
      `MANDREL_EMBEDDER=${JSON.stringify(k)} is not a known embedder. ` +
        `Valid values: ${EMBEDDER_KEYS.join(', ')}. ` +
        `Unset it to get the default (gemma). Refusing to guess a vector column: ` +
        `guessing wrong makes every analytics/search query silently return nothing.`,
    );
  }
  return k;
}

/**
 * The postgres vector column the ACTIVE embedder reads+writes on `contexts`.
 * Import THIS in every backend vector-SQL site instead of hardcoding `embedding`.
 */
export function activeEmbeddingColumn(): string {
  return embedderColumn(activeEmbedderKey());
}

/**
 * The native dimensionality of the ACTIVE embedder's vector column (minilm 1536,
 * gemma 768). Use THIS anywhere a vector length is needed — the dataset payload the UI
 * renders, and any fixture that builds a stub vector — instead of writing the number.
 *
 * Reads the env at point of use, like everything else here: a snapshot taken at module
 * load is the memoization bug the core removed in an earlier task, and a jest suite that
 * flips MANDREL_EMBEDDER between files would silently keep the first value.
 */
export function activeEmbeddingDimensions(): number {
  return EMBEDDER_GEOMETRY[activeEmbedderKey()].dimensions;
}

/** The registry's key population (sorted) — conformance checks walk THIS, never a hand-typed list. */
export function knownEmbedderKeys(): readonly EmbedderKey[] {
  return EMBEDDER_KEYS;
}

export default activeEmbeddingColumn;
