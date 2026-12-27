/**
 * Record-id rule — the one declaration every consumer reads.
 *
 * Which record types the `/r/:id` resolver can resolve, the shortest short id it accepts,
 * and the two primitives that classify an id string: "is this a complete canonical UUID"
 * and "normalise a short-id prefix for matching".
 *
 * Pure and dependency-free: nothing here trims input. A caller that wants whitespace
 * tolerance (the Command search box) trims before calling.
 */

/**
 * The record types a short id can resolve to. Order is the order candidates are surfaced
 * in an ambiguity list. Everything downstream derives from this array.
 */
export const RESOLVABLE_RECORD_TYPES = ['context', 'task', 'decision', 'session', 'project'] as const;

export type ResolvableRecordType = (typeof RESOLVABLE_RECORD_TYPES)[number];

/** True if `value` is a record type the resolver can resolve. A non-string is false. */
export function isResolvableRecordType(value: unknown): value is ResolvableRecordType {
  return typeof value === 'string' && (RESOLVABLE_RECORD_TYPES as readonly string[]).includes(value);
}

/**
 * The shortest short id (hex characters, dashes excluded) the id resolvers accept: 8 hex
 * characters are 32 bits of prefix entropy, the form every tool reference uses.
 */
export const SHORT_ID_MIN_LENGTH = 8;

/**
 * The one reader for a short-id floor set through an environment variable. A positive
 * integer (`Number(raw)`, integer, above zero) is used as given; unset, empty, zero,
 * negative, fractional or not a number gives `SHORT_ID_MIN_LENGTH`. Takes the env VALUE, never
 * the name, so a caller keeps its own (static) env read.
 */
export function shortIdFloorFromEnv(raw: string | undefined): number {
  if (raw === undefined || raw === '') return SHORT_ID_MIN_LENGTH;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : SHORT_ID_MIN_LENGTH;
}

/**
 * Full canonical UUID (8-4-4-4-12 hex), anchored at both ends, case-insensitive. This is
 * exactly what Postgres's `uuid` type accepts: no RFC version or variant nibble check.
 */
export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True when the value is a syntactically complete canonical UUID. Does not trim. */
export function isFullUuid(value: string): boolean {
  return UUID_REGEX.test(value);
}

/**
 * True for any string Postgres's `uuid` type would accept; false for every non-string.
 * Narrows `unknown` to `string`. Does not trim.
 */
export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

/** Normalise a short id for a prefix match: strip hyphens, lower-case. Does not trim. */
export function normalizeShortId(value: string): string {
  return value.replace(/-/g, '').toLowerCase();
}

/**
 * Why a value is not id-shaped, in the order the rule checks. `empty`: the empty string, or
 * only dashes (nothing to look up); `not-hex`: a character outside hex and dash;
 * `too-short`: fewer hex characters than the caller's floor.
 */
export const SHORT_ID_SHAPE_REJECTIONS = ['empty', 'not-hex', 'too-short'] as const;

export type ShortIdShapeRejection = (typeof SHORT_ID_SHAPE_REJECTIONS)[number];

/**
 * The id shape rule, declared once: a value is id-shaped when it is a full UUID, or hex with
 * optional dashes whose dash-stripped length is at least `minLength`. Returns null when
 * id-shaped, else the reason it is not. The caller supplies its own floor; this does not
 * trim and does not clamp `minLength`.
 */
export function shortIdShapeRejection(value: string, minLength: number): ShortIdShapeRejection | null {
  if (value === '') return 'empty';
  if (isFullUuid(value)) return null;
  if (!/^[0-9a-f-]+$/i.test(value)) return 'not-hex';
  const hexLength = normalizeShortId(value).length;
  if (hexLength === 0) return 'empty';
  return hexLength < minLength ? 'too-short' : null;
}
