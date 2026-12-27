/**
 * principalProjectStateRepo — the ONLY SQL home of principal_project_state (W3.2 punch 10).
 * Every function takes a REQUIRED Queryable first (no default, so a unit of work cannot reach
 * for the process pool by accident) and reads no env. Shadow phase: nothing reads these rows
 * for resolution.
 *
 *   upsertPrincipalProjectState        — project_switch's write; last switch wins per key.
 *   readPrincipalProjectState          — one row by (principal_id, scope_key).
 *   deleteStaleTransportState          — the transport-row sweep's DELETE (W3.2 punch 15).
 */
import { sql } from 'kysely';
import type { Queryable } from '../infra/db/unitOfWork.js';
import { kq, runCompiled } from '../infra/db/queryCompiler.js';

export type PrincipalStateKeyKind = 'declared' | 'transport' | 'handle';

export interface PrincipalProjectStateRow {
  principal_id: string;
  scope_key: string;
  project_id: string;
  key_kind: PrincipalStateKeyKind;
  updated_at: Date;
}

export async function upsertPrincipalProjectState(
  q: Queryable,
  row: { principalId: string; scopeKey: string; keyKind: PrincipalStateKeyKind; projectId: string }
): Promise<void> {
  await runCompiled(
    q,
    kq
      .insertInto('principal_project_state')
      .values((eb) => ({
        principal_id: row.principalId,
        scope_key: row.scopeKey,
        key_kind: row.keyKind,
        project_id: row.projectId,
        updated_at: eb.fn<Date>('now', []),
      }))
      .onConflict((oc) =>
        oc.columns(['principal_id', 'scope_key']).doUpdateSet((eb) => ({
          key_kind: eb.ref('excluded.key_kind'),
          project_id: eb.ref('excluded.project_id'),
          updated_at: eb.fn<Date>('now', []),
        }))
      )
  );
}

export async function readPrincipalProjectState(
  q: Queryable,
  principalId: string,
  scopeKey: string
): Promise<PrincipalProjectStateRow | null> {
  const r = await runCompiled<PrincipalProjectStateRow>(
    q,
    kq
      .selectFrom('principal_project_state')
      .select(['principal_id', 'scope_key', 'project_id', 'key_kind', 'updated_at'])
      .where('principal_id', '=', principalId)
      .where('scope_key', '=', scopeKey)
  );
  return r.rows[0] ?? null;
}

/**
 * Delete 'transport' rows whose updated_at is older than `ageSec` seconds. 'declared' and
 * 'handle' rows are never matched. Returns the number of rows deleted.
 */
export async function deleteStaleTransportState(q: Queryable, transportKeyKind: PrincipalStateKeyKind, ageSec: number): Promise<number> {
  const r = await runCompiled(
    q,
    kq
      .deleteFrom('principal_project_state')
      .where('key_kind', '=', transportKeyKind)
      .where(sql<boolean>`updated_at < now() - make_interval(secs => ${ageSec})`)
  );
  return Number(r.rowCount ?? 0);
}
