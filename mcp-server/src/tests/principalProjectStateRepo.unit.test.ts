/**
 * principalProjectStateRepo — DB-free SQL pin. Each repo function runs on a recording Queryable;
 * the SQL text and parameter order of every statement is asserted against committed literals.
 */
import { describe, expect, it } from 'vitest';
import type { Queryable } from '../infra/db/unitOfWork.js';
import {
  deleteStaleTransportState,
  readPrincipalProjectState,
  upsertPrincipalProjectState,
} from '../repos/principalProjectStateRepo.js';

interface Recorded { text: string; values: unknown[] | undefined }

function recorder(results: Array<{ rows: unknown[]; rowCount: number | null }>): { q: Queryable; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const q = {
    query: async (text: string, values?: unknown[]) => {
      calls.push({ text: String(text), values });
      return results[calls.length - 1] ?? { rows: [], rowCount: 0 };
    },
  } as unknown as Queryable;
  return { q, calls };
}

describe('principalProjectStateRepo — compiled SQL', () => {
  it('deleteStaleTransportState sends one DELETE of key_kind transport older than the age', async () => {
    const { q, calls } = recorder([{ rows: [], rowCount: 3 }]);
    expect(await deleteStaleTransportState(q, 'transport', 600)).toBe(3);
    expect(calls).toEqual([
      {
        text:
          'delete from "principal_project_state" where "key_kind" = $1 ' +
          'and updated_at < now() - make_interval(secs => $2)',
        values: ['transport', 600],
      },
    ]);
  });

  it('upsertPrincipalProjectState sends one INSERT ... ON CONFLICT DO UPDATE', async () => {
    const { q, calls } = recorder([]);
    await upsertPrincipalProjectState(q, { principalId: 'P', scopeKey: 'S', keyKind: 'transport', projectId: 'J' });
    expect(calls).toEqual([
      {
        text:
          'insert into "principal_project_state" ("principal_id", "scope_key", "key_kind", "project_id", "updated_at") ' +
          'values ($1, $2, $3, $4, now()) ' +
          'on conflict ("principal_id", "scope_key") do update set ' +
          '"key_kind" = "excluded"."key_kind", "project_id" = "excluded"."project_id", "updated_at" = now()',
        values: ['P', 'S', 'transport', 'J'],
      },
    ]);
  });

  it('readPrincipalProjectState sends one SELECT and returns the first row or null', async () => {
    const row = { principal_id: 'P', scope_key: 'S', project_id: 'J', key_kind: 'handle', updated_at: new Date(0) };
    const hit = recorder([{ rows: [row], rowCount: 1 }]);
    expect(await readPrincipalProjectState(hit.q, 'P', 'S')).toBe(row);
    expect(hit.calls).toEqual([
      {
        text:
          'select "principal_id", "scope_key", "project_id", "key_kind", "updated_at" ' +
          'from "principal_project_state" where "principal_id" = $1 and "scope_key" = $2',
        values: ['P', 'S'],
      },
    ]);
    expect(await readPrincipalProjectState(recorder([]).q, 'P', 'S')).toBeNull();
  });
});
