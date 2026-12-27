/**
 * The ONE place a zod schema becomes a published JSON Schema.
 *
 * zod 4 ships native JSON Schema output (`z.toJSONSchema`). The published MCP tool
 * contract (tool-surface golden, declaredLimbs golden, retrievalSchemaContract) was
 * defined by the historical zod 3 converter package's draft-07 output (inlined refs)
 * and must not move. The native output differs in shape (not meaning) in the ways listed in
 * NORMALISATION below, so it is normalised
 * here to match the published contract byte-for-byte. Both buildInputSchema
 * (toolDefinitions.ts) and buildOutputSchema (outputSchemas.ts) call this — never
 * call z.toJSONSchema directly elsewhere.
 *
 * NORMALISATION (each rule exists because zod 4's native output differs):
 *  1. `$schema` dropped (the published contract never carried it).
 *  2. `required` pruned like zod 3 did: keys whose schema is the empty schema `{}`
 *     (z.any()/z.unknown()) are optional, and a now-empty nested list is dropped.
 *  3. Open objects: passthrough/catchall `additionalProperties: {}` -> `true`; a
 *     string-keyed record keeps `{}` (zod 3 did) and loses its `propertyNames:
 *     {type:'string'}` (zod 3 never emitted it).
 *  4. Closed objects: an object node with no `additionalProperties` gets `false`
 *     (zod 3 stripped-unknown objects were published closed; zod 4 omits it on input).
 *  5. Built-in format patterns dropped: zod 4 adds the validator's regex next to
 *     `format` (uuid / date-time / ...); zod 3 published `format` alone. `guid` (the
 *     loose 8-4-4-4-12 id zod 3's `.uuid()` accepted) is published as `uuid`.
 *  6. Safe-integer bounds dropped: `.int()` in zod 4 adds ±MAX_SAFE_INTEGER bounds.
 *  7. A union containing a transform: zod 3 published `anyOf` of its arms; zod 4's input
 *     mode collapses the arms to `type: [a, b]` and drops the `default`. The output-mode
 *     conversion of the same schema still has an `anyOf` there (the transform arm is the
 *     unrepresentable `{}`), so such a node is rebuilt as `anyOf: [{type:a},{type:b}]`
 *     and its `default` restored from the output-mode node.
 *  8. Key order is canonicalised (zod 3 order: type, constraints, structure,
 *     default, description) — byte identity of the published JSON depends on it.
 */
import { z } from 'zod';

/** JSON Schema dialect the published contract has always declared (draft-07). */
export const PUBLISHED_JSON_SCHEMA_TARGET = 'draft-7' as const;

/** `format` values whose zod 4 regex must not be published beside the `format`. */
const FORMATS_WITH_BUILTIN_PATTERN: ReadonlySet<string> = new Set([
  'uuid',
  'guid',
  'date-time',
  'date',
  'time',
  'email',
  'duration',
  'ipv4',
  'ipv6',
]);

/** Leading key, then the constraint/structure order zod 3 emitted, then the tail. */
const KEY_ORDER_HEAD: readonly string[] = ['type'];
const KEY_ORDER_BODY: readonly string[] = [
  'format',
  'enum',
  'const',
  'minLength',
  'maxLength',
  'pattern',
  'minimum',
  'exclusiveMinimum',
  'maximum',
  'exclusiveMaximum',
  'multipleOf',
  'items',
  'minItems',
  'maxItems',
  'uniqueItems',
  'properties',
  'required',
  'additionalProperties',
  'anyOf',
  'allOf',
];
const KEY_ORDER_TAIL: readonly string[] = ['default', 'description'];

type Json = Record<string, any>;

/** Convert a zod schema to the normalised published JSON Schema (plain object). */
export function zodToPublishedJsonSchema(schema: z.ZodType): Json {
  const opts = {
    target: PUBLISHED_JSON_SCHEMA_TARGET,
    reused: 'inline',
    cycles: 'throw',
    unrepresentable: 'any',
  } as const;
  const input = z.toJSONSchema(schema, { ...opts, io: 'input' }) as Json;
  const output = z.toJSONSchema(schema, { ...opts, io: 'output' }) as Json;
  return normalise(restoreDefaults(input, output), true) as Json;
}

/** Rule 7: reconcile input-mode nodes with the output-mode tree (see NORMALISATION). */
function restoreDefaults(input: unknown, output: unknown): unknown {
  if (Array.isArray(input)) {
    const outArr = Array.isArray(output) ? output : [];
    return input.map((v, i) => restoreDefaults(v, outArr[i]));
  }
  if (input === null || typeof input !== 'object') return input;
  const inObj = input as Json;
  const outObj = output !== null && typeof output === 'object' ? (output as Json) : {};
  const merged: Json = {};
  for (const [k, v] of Object.entries(inObj)) {
    merged[k] = k === 'default' ? v : restoreDefaults(v, outObj[k]);
  }
  if (!('default' in inObj) && 'default' in outObj && typeof outObj.default !== 'undefined') {
    merged.default = outObj.default;
  }
  if (Array.isArray(inObj.type) && Array.isArray(outObj.anyOf) && !('type' in outObj)) {
    delete merged.type;
    merged.anyOf = (inObj.type as string[]).map((t) => ({ type: t }));
  }
  return merged;
}

function normalise(node: unknown, isRoot = false): unknown {
  if (Array.isArray(node)) return node.map((n) => normalise(n));
  if (node === null || typeof node !== 'object') return node;

  const src = node as Json;
  const out: Json = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === '$schema') continue; // rule 1
    if (k === 'propertyNames') continue; // rule 3 (re-judged below)
    if (k === 'properties' && v && typeof v === 'object') {
      // property NAMES are data, never keywords: normalise only the property values.
      out[k] = Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, normalise(pv)]));
      continue;
    }
    out[k] = normalise(v);
  }

  // rule 2
  if (Array.isArray(out.required) && out.properties && typeof out.properties === 'object') {
    out.required = out.required.filter((k: string) => {
      const p = out.properties[k];
      return !(p && typeof p === 'object' && Object.keys(p).length === 0);
    });
  }
  if (Array.isArray(out.required) && out.required.length === 0 && !isRoot) delete out.required;

  // rule 3
  const isRecord = !!src.propertyNames;
  if (
    !isRecord &&
    out.additionalProperties !== null &&
    typeof out.additionalProperties === 'object' &&
    !Array.isArray(out.additionalProperties) &&
    Object.keys(out.additionalProperties).length === 0
  ) {
    out.additionalProperties = true;
  }
  const pn = src.propertyNames;
  if (pn && !(pn.type === 'string' && Object.keys(pn).length === 1)) {
    out.propertyNames = normalise(pn); // a constrained key space is real contract; keep it
  }

  // rule 4
  if (out.type === 'object' && !('additionalProperties' in out)) out.additionalProperties = false;

  // rule 5
  if (out.format === 'guid') out.format = 'uuid';
  if (typeof out.format === 'string' && FORMATS_WITH_BUILTIN_PATTERN.has(out.format)) delete out.pattern;

  // rule 6
  if (out.type === 'integer') {
    if (out.maximum === Number.MAX_SAFE_INTEGER) delete out.maximum;
    if (out.minimum === Number.MIN_SAFE_INTEGER) delete out.minimum;
  }

  return canonicalOrder(out);
}

/** Rule 8. Unknown keys keep their relative order, between the body and the tail. */
function canonicalOrder(obj: Json): Json {
  const known = new Set([...KEY_ORDER_HEAD, ...KEY_ORDER_BODY, ...KEY_ORDER_TAIL]);
  const keys = Object.keys(obj);
  const ordered = [
    ...KEY_ORDER_HEAD.filter((k) => k in obj),
    ...KEY_ORDER_BODY.filter((k) => k in obj),
    ...keys.filter((k) => !known.has(k)),
    ...KEY_ORDER_TAIL.filter((k) => k in obj),
  ];
  return Object.fromEntries(ordered.map((k) => [k, obj[k]]));
}
