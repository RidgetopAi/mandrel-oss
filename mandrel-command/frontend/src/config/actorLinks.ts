/**
 * Actor links — the single, named home for "an actor is a link" on the Sessions page
 *.
 *
 * The deployment configures a list of RULES; each maps an actor pattern to a URL template:
 *
 *   ACTOR_LINK_RULES='[{"match":"^T-[0-9a-f-]+$","url":"https://threads.example.com/{actor}"}]'
 *
 * RUNTIME config: the env var lives on the BACKEND instance and is served on the
 * authenticated `GET /ui-config`; the fleet's ONE frontend build fetches it (`useActorLinkRules`).
 * There is no build-time (VITE_) path.
 *
 *   match — a JavaScript regular expression (string form), tested against the actor AS DECLARED
 *           by the client (original case), falling back to the identity key when none recorded.
 *   url   — an absolute http(s) URL template; every `{actor}` is replaced with the
 *           URL-ENCODED actor.
 *
 * Default is EMPTY: with no rules no actor ever renders as a link. No vendor name or URL lives in
 * code — the rule for a given tool belongs to that tenant's deployment config only. The first
 * matching rule wins. Malformed entries (bad JSON, bad regex, template without `{actor}`, a
 * non-http(s) URL) are dropped individually and reported once via console.warn, so one typo
 * never disables the others or breaks the page.
 */
import { useEffect, useState } from 'react';
import apiClient from '../services/api';

export interface ActorLinkRule {
  /** Compiled `match` pattern. */
  readonly match: RegExp;
  /** URL template containing at least one `{actor}` placeholder. */
  readonly url: string;
}

/** The placeholder a rule's URL template substitutes with the encoded actor. */
export const ACTOR_PLACEHOLDER = '{actor}';

/** Only these schemes may be produced — a `javascript:` template is refused, never rendered. */
const ALLOWED_URL_PROTOCOLS = /^https?:\/\//i;

/** Compile already-parsed rule entries (the `/ui-config` payload). Never throws. */
export function compileActorLinkRules(parsed: unknown): ActorLinkRule[] {
  if (!Array.isArray(parsed)) return [];
  const rules: ActorLinkRule[] = [];
  parsed.forEach((entry, i) => {
    const e = entry as { match?: unknown; url?: unknown } | null;
    if (!e || typeof e.match !== 'string' || typeof e.url !== 'string') {
      console.warn(`[actorLinks] rule #${i} needs string "match" and "url" — dropped`);
      return;
    }
    if (!e.url.includes(ACTOR_PLACEHOLDER) || !ALLOWED_URL_PROTOCOLS.test(e.url)) {
      console.warn(`[actorLinks] rule #${i} url must be http(s) and contain ${ACTOR_PLACEHOLDER} — dropped`);
      return;
    }
    try {
      rules.push({ match: new RegExp(e.match), url: e.url });
    } catch {
      console.warn(`[actorLinks] rule #${i} has an invalid "match" regex — dropped`);
    }
  });
  return rules;
}

/** Parse a raw JSON config string into usable rules. Never throws; empty/absent → []. */
export function parseActorLinkRules(raw: string | undefined | null): ActorLinkRule[] {
  if (raw == null || raw.trim() === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.warn('[actorLinks] ACTOR_LINK_RULES is not valid JSON — no actor links will render');
    return [];
  }
  if (!Array.isArray(parsed)) {
    console.warn('[actorLinks] ACTOR_LINK_RULES must be a JSON array — no actor links will render');
    return [];
  }
  return compileActorLinkRules(parsed);
}

/**
 * The link for `actor` under `rules`, or null (no rules / no match / blank actor). The actor is
 * URL-encoded into the template, so a value with reserved characters cannot alter the URL's shape.
 */
export function resolveActorLink(rules: readonly ActorLinkRule[], actor: string | null | undefined): string | null {
  if (!actor || actor.trim() === '') return null;
  for (const rule of rules) {
    if (rule.match.test(actor)) {
      return rule.url.split(ACTOR_PLACEHOLDER).join(encodeURIComponent(actor));
    }
  }
  return null;
}

/** The runtime config endpoint (backend `GET /ui-config`). */
export const UI_CONFIG_PATH = '/ui-config';

const NO_RULES: readonly ActorLinkRule[] = [];

/** One fetch per page load, shared by every card. A failure is cached as "no rules". */
let rulesPromise: Promise<readonly ActorLinkRule[]> | null = null;

/** Fetch this deployment's rules from the backend. Never rejects — any failure → no rules. */
export function fetchActorLinkRules(): Promise<readonly ActorLinkRule[]> {
  if (!rulesPromise) {
    rulesPromise = apiClient
      .get<{ data?: { actorLinkRules?: unknown } }>(UI_CONFIG_PATH)
      .then((res) => compileActorLinkRules(res?.data?.actorLinkRules))
      .catch(() => NO_RULES);
  }
  return rulesPromise;
}

/** Test seam: forget the cached fetch. */
export function resetActorLinkRulesFetch(): void {
  rulesPromise = null;
}

/** The deployment's rules (default empty until the runtime fetch lands). */
export function useActorLinkRules(): readonly ActorLinkRule[] {
  const [rules, setRules] = useState<readonly ActorLinkRule[]>(NO_RULES);
  useEffect(() => {
    let live = true;
    void fetchActorLinkRules().then((r) => {
      if (live) setRules(r);
    });
    return () => {
      live = false;
    };
  }, []);
  return rules;
}
