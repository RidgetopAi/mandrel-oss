/**
 * actorRegistry (Command backend) — the first-party principal taxonomy, read from
 * `@mandrel/contracts`, so `GET /api/tasks/actor-options` can label the built-in half
 * of its suggestion list.
 *
 * ── TRUST MODEL ───────────────────────────────────────────────────────────────────────
 * This is ATTRIBUTION, never authorization. Nothing here restricts what a caller may
 * write into `tasks.assigned_to`: that column is free-form varchar and stays free-form.
 * These values are SUGGESTIONS and LABELS only.
 */

import {
  ACTOR_PREFIX_RULES,
  BUILTIN_ACTOR_KINDS,
  type ActorKind,
} from '@mandrel/contracts';

/**
 * The shared roster covers the CODE-DECLARED half only. The mcp-server's effective registry
 * also overlays `MANDREL_ACTOR_REGISTRY_EXTRA`, which is read in that container's
 * environment, not this one. The only observable consequence is a missing suggestion: an
 * env-extended actor does not appear in the `builtin` half of `GET /api/tasks/actor-options`
 * until it has held a session or a task, when the `sessions` / `tasks` halves surface it.
 * Nothing rejects it — `tasks.assigned_to` is free-form.
 */
export { ACTOR_PREFIX_RULES, BUILTIN_ACTOR_KINDS };
export type { ActorKind };

/**
 * The dedup key for two spellings of the same assignee: trim + lowercase, and NOTHING
 * else. This is the rule the operator approved ("matched case-insensitively"), and the narrowness
 * is deliberate:
 *   - `builder` / `Builder` and `coordinator` / `Coordinator` collapse — the measured drift;
 *   - `Operator + Coordinator` and `Coordinator + Operator` do NOT collapse, and `builder (P3 Insight)`
 *     does not collapse into `builder`. They are different strings and we have no
 *     evidence they mean the same principal; inventing that equivalence would silently
 *     rewrite a human's label.
 * Deliberately NOT `sessionActor.normalizeActor` (which slugifies whitespace and hyphens):
 * that is the WRITE-time stamping rule for session actors, and applying it to a free-form
 * assignee would render `Operator + Coordinator` as `operator-+-coordinator` in the UI.
 */
export function actorMatchKey(raw: string): string {
  return raw.trim().toLowerCase();
}

/**
 * The kind of an actor when it is KNOWN, else `null`.
 *
 * Returns null rather than the mcp-server's default kind on purpose. `classifyActor()`
 * over there must always answer something because it stamps a metrics label; here an
 * honest "we do not know what this is" is the useful answer, and it keeps this mirror from
 * needing a second copy of `MANDREL_ACTOR_DEFAULT_KIND`. Empty/blank input is `null` too —
 * the empty population, not a fabricated 'agent'.
 */
export function knownActorKind(raw: string): ActorKind | null {
  const key = actorMatchKey(raw);
  if (key === '') return null;
  // OWN KEY ONLY. A bare index read walks Object.prototype, and `actorMatchKey` is just
  // trim+lowercase, so every all-lowercase prototype key reaches this line as a candidate
  // actor. Measured before this guard existed (Reviewer):
  //   knownActorKind('constructor') -> typeof 'function'  (the Object constructor)
  //   knownActorKind('__proto__')   -> typeof 'object'
  // Both are outside the declared `ActorKind | null` return type, and neither survives
  // JSON.stringify — a function serializes to nothing, so `actor_kind` VANISHED from the
  // API response, and `{}` for __proto__. The input is user-controlled: task.ts:209 reaches
  // here from a FREE-TEXT task assignee, so a task assigned to `constructor` was enough.
  //
  // The mcp-server original carried the same defect through `in` and was fixed in the same
  // change; this is the third door of the same family (own-vs-inherited access). Note the
  // drift guard next door CANNOT catch this: it pins the two literal BLOCKS, not how they
  // are READ, so the population it compares is identical either way.
  // `Object.prototype.hasOwnProperty.call`, NOT `Object.hasOwn`: this package compiles at
  // `"lib": ["ES2020"]` (tsconfig.json) and `Object.hasOwn` is ES2022, so it is a TS2550
  // here while being perfectly fine in mcp-server, which targets ES2022. Measured — the
  // ES2022 spelling typechecks in one package and not the other, and vitest transpiles
  // WITHOUT typechecking, so the tests go green either way. Called off Object.prototype
  // rather than off the object, so a registry entry named `hasOwnProperty` could not
  // shadow the check.
  const exact = Object.prototype.hasOwnProperty.call(BUILTIN_ACTOR_KINDS, key)
    ? BUILTIN_ACTOR_KINDS[key]
    : undefined;
  if (exact !== undefined) return exact;
  for (const rule of ACTOR_PREFIX_RULES) {
    if (key.startsWith(rule.prefix)) return rule.kind;
  }
  return null;
}

/** The built-in actors as rows, in declaration order. */
export function listBuiltinActors(): ReadonlyArray<{ actor: string; kind: ActorKind }> {
  return Object.entries(BUILTIN_ACTOR_KINDS).map(([actor, kind]) => ({ actor, kind }));
}
