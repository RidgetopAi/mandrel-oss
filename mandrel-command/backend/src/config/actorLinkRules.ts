/**
 * Actor link rules — the deployment's "an actor is a link" config, served at RUNTIME
 * (supersedes the build-time VITE_ACTOR_LINK_RULES of an earlier change).
 *
 * The fleet ships ONE frontend image, so a per-tenant rule cannot be inlined at build time. The
 * rules live in THIS backend instance's own env and are served on the authenticated
 * `GET /ui-config` endpoint, which the Sessions page fetches:
 *
 *   ACTOR_LINK_RULES='[{"match":"^T-[0-9a-f-]+$","url":"https://threads.example.com/{actor}"}]'
 *
 *   match — a JavaScript regular expression (string form) tested against the actor as declared.
 *   url   — an absolute http(s) URL template containing `{actor}` (replaced URL-encoded).
 *
 * Default EMPTY (unset/blank) = no actor is ever a link. No vendor name or URL lives in code.
 * Malformed input never throws: bad JSON / non-array → NO rules; a bad entry (shape, scheme,
 * missing `{actor}`, invalid regex) is dropped individually. Each distinct bad value is reported
 * ONCE (name + reason + at most the rule's own `match` text — never the url or the raw env).
 */
import { logger } from './logger';

/** The env var holding the rules (the single named home of the name). */
export const ACTOR_LINK_RULES_ENV = 'ACTOR_LINK_RULES';

/** The placeholder a rule's URL template substitutes with the encoded actor. */
export const ACTOR_PLACEHOLDER = '{actor}';

/** Only these schemes may be produced — a `javascript:` template is refused. */
const ALLOWED_URL_PROTOCOLS = /^https?:\/\//i;

export interface ActorLinkRuleConfig {
  readonly match: string;
  readonly url: string;
}

type Report = (message: string) => void;

const defaultReport: Report = (message) => logger.warn(message, { env: ACTOR_LINK_RULES_ENV });

/** Parse + validate the raw env value. Never throws; empty/absent → []. */
export function parseActorLinkRulesEnv(raw: string | undefined | null, report: Report = defaultReport): ActorLinkRuleConfig[] {
  if (raw == null || raw.trim() === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    report(`${ACTOR_LINK_RULES_ENV} is not valid JSON — treated as no rules`);
    return [];
  }
  if (!Array.isArray(parsed)) {
    report(`${ACTOR_LINK_RULES_ENV} must be a JSON array — treated as no rules`);
    return [];
  }
  const rules: ActorLinkRuleConfig[] = [];
  parsed.forEach((entry, i) => {
    const e = entry as { match?: unknown; url?: unknown } | null;
    if (!e || typeof e.match !== 'string' || typeof e.url !== 'string') {
      report(`${ACTOR_LINK_RULES_ENV} rule #${i} needs string "match" and "url" — dropped`);
      return;
    }
    if (!e.url.includes(ACTOR_PLACEHOLDER) || !ALLOWED_URL_PROTOCOLS.test(e.url)) {
      report(`${ACTOR_LINK_RULES_ENV} rule #${i} url must be http(s) and contain ${ACTOR_PLACEHOLDER} — dropped`);
      return;
    }
    try {
      new RegExp(e.match);
    } catch {
      report(`${ACTOR_LINK_RULES_ENV} rule #${i} has an invalid "match" regex (${JSON.stringify(e.match)}) — dropped`);
      return;
    }
    rules.push({ match: e.match, url: e.url });
  });
  return rules;
}

let cache: { raw: string | undefined; rules: ActorLinkRuleConfig[] } | null = null;

/**
 * This instance's rules, read from the env at request time. Parsed (and any problem reported)
 * once per distinct value, so a bad config logs once rather than on every page load.
 */
export function getActorLinkRules(raw: string | undefined = process.env.ACTOR_LINK_RULES): ActorLinkRuleConfig[] {
  if (cache && cache.raw === raw) return cache.rules;
  const rules = parseActorLinkRulesEnv(raw);
  cache = { raw, rules };
  return rules;
}

/** Test seam: forget the memoised parse. */
export function resetActorLinkRulesCache(): void {
  cache = null;
}
