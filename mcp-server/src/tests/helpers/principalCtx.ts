/**
 * principalCtx — a tool-call context whose caller is a resolved principal, for tests that drive
 * routeExecutor (or a route method) as a client would. A call with no CallContext has no
 * project scope, so a test that needs "the project this connection switched to" has to carry a
 * principal: project_switch persists under it and every later call resolves through it.
 *
 * `call` is a getter: each read builds a fresh CallContext (a CallContext memoises its scope
 * answer, and a request builds one per tool call). The actor is derived from the connection id,
 * so two tests never share a handle row.
 */
import { randomUUID } from 'node:crypto';
import { db } from '../../config/database.js';
import { runWithProjectScope } from '../../services/effectiveProjectScope.js';
import type { CallContext } from '../../identity/callContext.js';
import { testCallContext } from './testCallContext.js';

let principalId: string | undefined;
// Primed at import so a test file needs no setup call; a database that is not reachable yet is
// primed by ensureTestPrincipal() instead.
try {
  principalId = ((await db.query(`SELECT id FROM principals WHERE kind = 'service' ORDER BY created_at LIMIT 1`)).rows[0] as { id: string } | undefined)?.id;
} catch {
  principalId = undefined;
}

/** Resolve (once) the seeded service principal the migrated database carries. */
export async function ensureTestPrincipal(): Promise<string> {
  if (!principalId) {
    const row = (await db.query(`SELECT id FROM principals WHERE kind = 'service' ORDER BY created_at LIMIT 1`)).rows[0];
    if (!row) throw new Error('principalCtx: the migrated database has no service principal');
    principalId = row.id as string;
  }
  return principalId;
}

export interface PrincipalCtx {
  readonly connectionId: string;
  readonly actor: string;
  readonly call: CallContext;
}

export function principalCtx(connectionId: string, actor: string = `tp-${connectionId}`): PrincipalCtx {
  return {
    connectionId,
    actor,
    get call(): CallContext {
      if (!principalId) throw new Error('principalCtx: await ensureTestPrincipal() (bindConnectionToProject does) before the first call');
      return testCallContext(
        { requestId: `req-${randomUUID()}`, actor, declared: { connectionId } },
        { status: 'resolved', id: principalId, kind: 'service', handle: 'instance', role: 'service' }
      );
    },
  };
}

/** Run `fn` inside the ambient scope a request for `ctx` would have (for tests that call a route method directly). */
export function inCtxScope<T>(ctx: PrincipalCtx, fn: () => T): T {
  return runWithProjectScope({ connectionId: ctx.connectionId, actor: ctx.actor, call: ctx.call }, fn);
}
