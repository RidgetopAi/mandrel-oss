/**
 * resolvePrincipal — maps what a caller PRESENTED to a principal, through an INJECTED loader
 * (W3.2 punch 7, identity-design 4.3). Built dark: no transport calls it yet.
 *
 * THREE OUTCOMES (never a silent default)
 *   resolved  — a live principals row backs the credential.
 *   unknown   — the lookup ran and found nothing (or the credential carries no row id).
 *   unchecked — the lookup itself FAILED. A loader that throws or rejects is never turned
 *               into the instance principal, for any credential kind.
 *
 * MAPPING
 *   static, stdio, system, none -> the instance principal (the one kind='service' row);
 *   api_token -> the owner's row BY ID: `claims.user_id` (bearerAuth attachApiTokenPrincipal).
 *     The token's `sub` is COALESCE(auth_user_id, username), not a row id, so it is never used;
 *   oauth     -> the row whose auth_user_id equals the verified `sub`; none -> unknown;
 *   browser   -> the Command login's row BY ID: `claims.user_id` (the verified JWT `userId`,
 *     attached by bearerAuth attachBrowserPrincipal); missing / non-UUID / no such row -> unknown.
 *
 * The loader is `PrincipalLoader`; `repoPrincipalLoader(q)` binds it to principalsRepo.
 * Answers are cached per credential for PRINCIPAL_CACHE_TTL_MS; `unchecked` is never cached.
 * This module reads no env and imports nothing from the request layers.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';
import {
  findInstancePrincipal,
  findPrincipalByAuthUserId,
  findPrincipalById,
  type PrincipalRow,
} from '../repos/principalsRepo.js';
import {
  PRINCIPAL_CACHE_MAX_ENTRIES,
  PRINCIPAL_CACHE_TTL_MS,
  PRINCIPAL_KINDS,
  PRINCIPAL_REASONS,
  type CredentialKind,
  type PrincipalKind,
} from '../config/callContextConfig.js';

export type ResolvedPrincipal = {
  readonly status: 'resolved';
  readonly id: string;
  readonly kind: PrincipalKind;
  readonly handle: string;
  readonly role: string;
};
export type UnknownPrincipal = { readonly status: 'unknown'; readonly reason: string };
export type UncheckedPrincipal = { readonly status: 'unchecked'; readonly reason: string };
export type Principal = ResolvedPrincipal | UnknownPrincipal | UncheckedPrincipal;

/** The lookups the resolver needs; each returns an ACTIVE row or null. */
export interface PrincipalLoader {
  instance(): Promise<PrincipalRow | null>;
  byId(id: string): Promise<PrincipalRow | null>;
  byAuthUserId(authUserId: string): Promise<PrincipalRow | null>;
}

/** The facts about a credential the resolver reads (plain data a transport extracts). */
export interface CredentialFacts {
  readonly kind: CredentialKind;
  /** A verified OAuth/API-token `sub`. */
  readonly sub?: string;
  /** The verified claims; for an api_token: `user_id` (owner row id), `api_token_id`. */
  readonly claims?: Readonly<Record<string, unknown>>;
}

export interface PrincipalResolver {
  resolve(facts: CredentialFacts): Promise<Principal>;
}

export interface PrincipalResolverOptions {
  readonly ttlMs?: number;
  readonly maxEntries?: number;
  /** Clock, injectable for tests; defaults to Date.now. */
  readonly now?: () => number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Bind a PrincipalLoader to principalsRepo over `q` (a Queryable — required, no default). */
export function repoPrincipalLoader(q: Queryable): PrincipalLoader {
  return {
    instance: () => findInstancePrincipal(q),
    byId: (id) => findPrincipalById(q, id),
    byAuthUserId: (sub) => findPrincipalByAuthUserId(q, sub),
  };
}

function nonBlank(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

export function toPrincipal(row: PrincipalRow | null, missingReason: string): Principal {
  if (!row) return { status: 'unknown', reason: missingReason };
  if (!(PRINCIPAL_KINDS as readonly string[]).includes(row.kind)) {
    return { status: 'unknown', reason: `${PRINCIPAL_REASONS.unrecognisedKind}:${row.kind}` };
  }
  return { status: 'resolved', id: row.id, kind: row.kind as PrincipalKind, handle: row.username, role: row.role };
}

export function createPrincipalResolver(loader: PrincipalLoader, options: PrincipalResolverOptions = {}): PrincipalResolver {
  const ttlMs = options.ttlMs ?? PRINCIPAL_CACHE_TTL_MS;
  const maxEntries = options.maxEntries ?? PRINCIPAL_CACHE_MAX_ENTRIES;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { at: number; principal: Principal }>();

  /** The cache key for a credential, or null when the credential needs no lookup. */
  async function lookup(facts: CredentialFacts): Promise<{ key: string | null; run: () => Promise<Principal> }> {
    switch (facts.kind) {
      case 'static':
      case 'stdio':
      case 'system':
      case 'none':
        return {
          key: 'instance',
          run: async () => toPrincipal(await loader.instance(), PRINCIPAL_REASONS.noInstancePrincipal),
        };
      case 'api_token': {
        const userId = nonBlank(facts.claims?.user_id);
        if (!userId || !UUID_RE.test(userId)) {
          return { key: null, run: async () => ({ status: 'unknown', reason: PRINCIPAL_REASONS.apiTokenNoUserId }) };
        }
        return {
          key: `api_token:${userId}`,
          run: async () => toPrincipal(await loader.byId(userId), PRINCIPAL_REASONS.apiTokenOwnerNotFound),
        };
      }
      case 'oauth': {
        const sub = nonBlank(facts.sub);
        if (!sub) return { key: null, run: async () => ({ status: 'unknown', reason: PRINCIPAL_REASONS.oauthNoSub }) };
        return {
          key: `oauth:${sub}`,
          run: async () => toPrincipal(await loader.byAuthUserId(sub), PRINCIPAL_REASONS.oauthSubNotLinked),
        };
      }
      case 'browser': {
        const userId = nonBlank(facts.claims?.user_id);
        if (!userId) {
          return { key: null, run: async () => ({ status: 'unknown', reason: PRINCIPAL_REASONS.browserNoRowId }) };
        }
        if (!UUID_RE.test(userId)) {
          return { key: null, run: async () => ({ status: 'unknown', reason: PRINCIPAL_REASONS.browserRowIdNotUuid }) };
        }
        return {
          key: `browser:${userId}`,
          run: async () => toPrincipal(await loader.byId(userId), PRINCIPAL_REASONS.browserRowNotFound),
        };
      }
      default:
        return { key: null, run: async () => ({ status: 'unknown', reason: PRINCIPAL_REASONS.browserNoRowId }) };
    }
  }

  return {
    async resolve(facts) {
      const { key, run } = await lookup(facts);
      if (key !== null) {
        const hit = cache.get(key);
        if (hit && now() - hit.at < ttlMs) return hit.principal;
        if (hit) cache.delete(key);
      }
      let principal: Principal;
      try {
        principal = await run();
      } catch (err) {
        // The lookup FAILED: say so. Never the instance principal, never cached.
        return { status: 'unchecked', reason: `${PRINCIPAL_REASONS.lookupFailed}:${err instanceof Error ? err.name : 'error'}` };
      }
      if (key !== null) {
        if (cache.size >= maxEntries) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        cache.set(key, { at: now(), principal });
      }
      return principal;
    },
  };
}
