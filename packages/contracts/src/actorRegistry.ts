/**
 * Actor roster — the one declaration of the first-party session actors, the kind each
 * classifies to, and the parametric actor families. Every service that names a principal
 * (the MCP server's classifier, the Command backend's assignee labels, the Command UI's
 * "unattributed" collapse) reads it from here.
 *
 * The roster and the actor-key normalization rule live here. Anything that reads env or
 * process state (the MANDREL_ACTOR_REGISTRY_EXTRA overlay, the default kind, composite
 * actors) stays in the MCP server.
 *
 * TRUST MODEL: the actor is attribution, never an authorization boundary.
 */

/** The three principal kinds an actor can classify to. */
export type ActorKind = 'human' | 'agent' | 'automation';

/**
 * The flagged fallback actor stamped when NO actor is derivable.
 *
 * It classifies as 'agent', not 'automation': a header-less MCP client is somebody's agent
 * doing interactive work, and 'automation' would split its session at the UTC day boundary.
 * Interactive is the default; automation is the enumerated opt-in (see the block below).
 */
export const ACTOR_ANONYMOUS = 'anonymous';

/**
 * The built-in actor → kind map. Keys are already normalized (lowercase slugs).
 * First-party principals only; unknown actors fall to the prefix rules, then to the
 * consumer's default.
 */
export const BUILTIN_ACTOR_KINDS: Readonly<Record<string, ActorKind>> = {
  // Humans — arrive via the authenticated Command UI / interactive clients.
  operator: 'human',
  carol: 'human',
  // Agents — the specialist roster (builder-<id8> is handled by the prefix rules below).
  coordinator: 'agent',
  reviewer: 'agent',
  researcher: 'agent',
  'ops-bot': 'agent',
  auditor: 'agent',
  builder: 'agent',
  // The header-less fallback: deliberately NOT in the automation block below, so it does
  // not get the same-UTC-day rollover.
  [ACTOR_ANONYMOUS]: 'agent',
  // Automation — non-interactive machinery, enumerated. These keep the same-UTC-day
  // rollover: they run hourly and never idle long enough for the idle closer to fire.
  tick: 'automation',
  'deploy-smoke': 'automation',
  cron: 'automation',
  // The alert sink that drains the coordinator's notification queue.
  'coordinator-alert-sink': 'automation',
};

/**
 * Prefix rules for parametric actor families (checked after an exact registry hit).
 * e.g. `builder-<id8>` → agent. Ordered; first match wins.
 */
export const ACTOR_PREFIX_RULES: ReadonlyArray<{ prefix: string; kind: ActorKind }> = [
  { prefix: 'builder-', kind: 'agent' },
  { prefix: 'reviewer-', kind: 'agent' },
];

/**
 * Normalize a raw actor string so equivalent values collapse to one stable key:
 * trim → lowercase → whitespace runs to a single hyphen → collapse repeated hyphens →
 * strip edge hyphens. Empty/blank/undefined/null → null (no actor derivable). Idempotent.
 */
export function normalizeActor(input?: unknown): string | null {
  if (input === undefined || input === null) return null;
  const normalized = String(input)
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return normalized === '' ? null : normalized;
}
