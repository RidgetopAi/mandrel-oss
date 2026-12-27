/**
 * The ONE place that reads a zod 4 schema's internals.
 *
 * zod 3 code walked `_def.typeName` ('ZodEffects', 'ZodOptional', …). zod 4 exposes
 * `schema._zod.def.type` ('pipe', 'optional', …) and has no ZodEffects wrapper at all:
 * `.refine()` is a check on the SAME schema, `.transform()` is `pipe(in, transform)` and
 * `z.preprocess()` is `pipe(transform, out)`. Every schema walker in the server
 * (strict-key derivation, schema-driven param coercion, the contract tests' schema sweeps)
 * goes through here so a future zod bump has ONE file to re-verify.
 */

/** zod 4 `def.type` values (the subset the walkers distinguish). */
export type ZodKind =
  | 'string' | 'number' | 'boolean' | 'bigint' | 'enum' | 'literal' | 'array' | 'tuple'
  | 'object' | 'record' | 'union' | 'optional' | 'nullable' | 'default' | 'prefault'
  | 'nonoptional' | 'catch' | 'readonly' | 'pipe' | 'transform' | 'lazy' | 'any' | 'unknown'
  | string;

/** The schema's def (zod 4), or undefined for anything that is not a zod 4 schema. */
export function defOf(schema: unknown): any {
  const s = schema as any;
  return s?._zod?.def ?? s?.def;
}

/** The schema's zod 4 kind (`def.type`), or undefined. */
export function kindOf(schema: unknown): ZodKind | undefined {
  return defOf(schema)?.type;
}

/** Wrappers that do not change the underlying VALUE type (bounded: no cycle can hang us). */
const TRANSPARENT_WRAPPERS: ReadonlySet<string> = new Set([
  'optional', 'nullable', 'default', 'prefault', 'nonoptional', 'catch', 'readonly',
]);
const MAX_UNWRAP_DEPTH = 20;

/** The side of a `pipe` that carries the value type: the non-`transform` one. */
function pipeValueSide(def: any): any {
  return kindOf(def.in) === 'transform' ? def.out : def.in;
}

/**
 * Peel optional/nullable/default/… and pipes (transform / preprocess) down to the schema
 * that declares the VALUE type. `.refine()` needs no peeling in zod 4 (it is a check).
 */
export function unwrapZodType(schema: unknown): any {
  let s: any = schema;
  for (let depth = 0; depth < MAX_UNWRAP_DEPTH; depth++) {
    const def = defOf(s);
    const kind = def?.type;
    if (!kind) break;
    let next: any;
    if (kind === 'pipe') next = pipeValueSide(def);
    else if (TRANSPARENT_WRAPPERS.has(kind)) next = def.innerType;
    else break;
    if (!next) break;
    s = next;
  }
  return s;
}

/**
 * Unwrap ONLY pipes (the zod 3 "ZodEffects" layer: transform / preprocess) down to the
 * underlying object schema — NOT optional/nullable/default. Returns null if the result is
 * not an object schema.
 */
export function unwrapToObject(schema: unknown): any | null {
  let s: any = schema;
  for (let depth = 0; depth < MAX_UNWRAP_DEPTH; depth++) {
    const def = defOf(s);
    if (def?.type === 'pipe') {
      s = pipeValueSide(def);
      continue;
    }
    return def?.type === 'object' && s.shape ? s : null;
  }
  return null;
}

/** The union's option schemas ([] for a non-union). */
export function unionOptions(schema: unknown): any[] {
  const def = defOf(schema);
  return def?.type === 'union' && Array.isArray(def.options) ? def.options : [];
}

/** zod-3-style received-type name for a value (used in actionable error text). */
export function receivedTypeName(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number' && Number.isNaN(value)) return 'nan';
  if (value instanceof Date) return 'date';
  return typeof value;
}
