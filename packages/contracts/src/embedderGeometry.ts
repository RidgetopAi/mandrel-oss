/**
 * Embedder geometry — the one declaration shared by the Mandrel core and the Command
 * backend: which embedder keys exist, each key's DEFAULT vector column on `contexts`, and
 * the dimensionality of that column.
 *
 * The dimension is a physical property of the model AND of the postgres column (a
 * `vector_dims(...)` CHECK sits on the gemma column), so it is never env-overridable. The
 * column NAME is overridable per deployment; only its default lives here.
 *
 * The DEFAULT KEY (the embedder both services select when `MANDREL_EMBEDDER` is unset) also
 * lives here, as {@link EMBEDDER_DEFAULTS}, so the two readers cannot disagree.
 *
 * Out of scope on purpose: model ids, prefixes, index tuning, similarity thresholds — those
 * stay with each service's config.
 */

/** One embedder's storage geometry. */
export interface EmbedderGeometry {
  /** Default postgres vector column on `contexts`. */
  readonly column: string;
  /** Dimensionality of that column. */
  readonly dimensions: number;
}

/** The registry, keyed by embedder key. Frozen (shallow and per entry). */
export const EMBEDDER_GEOMETRY = Object.freeze({
  minilm: Object.freeze({ column: 'embedding', dimensions: 1536 }),
  gemma: Object.freeze({ column: 'embedding_gemma', dimensions: 768 }),
} as const satisfies Record<string, EmbedderGeometry>);

/** A key of {@link EMBEDDER_GEOMETRY}. */
export type EmbedderKey = keyof typeof EMBEDDER_GEOMETRY;

/**
 * The embedder selected when `MANDREL_EMBEDDER` is unset. Frozen. Both the mcp-server and the
 * Command backend read it from here; the drift guards read this declaration's shape, so keep
 * it written as `Object.freeze({ key: '...' }`.
 */
export const EMBEDDER_DEFAULTS = Object.freeze({ key: 'gemma' } as const satisfies { key: EmbedderKey });

/** Every embedder key, sorted. */
export const EMBEDDER_KEYS: readonly EmbedderKey[] = Object.freeze(
  (Object.keys(EMBEDDER_GEOMETRY) as EmbedderKey[]).sort(),
);

/** True only for OWN keys of the registry: `'toString'` and `''` are not embedder keys. */
export function isEmbedderKey(key: string): key is EmbedderKey {
  return Object.prototype.hasOwnProperty.call(EMBEDDER_GEOMETRY, key);
}
