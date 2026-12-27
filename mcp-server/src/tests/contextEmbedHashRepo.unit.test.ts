/**
 * contextEmbedHashRepo — DB-free SQL pin. The repo function runs on a recording Queryable; the SQL
 * text (whitespace runs collapsed) and the parameter array are asserted against committed literals.
 */
import { describe, expect, it } from 'vitest';
import type { Queryable } from '../infra/db/unitOfWork.js';
import {
  CONTEXT_STALE_OR_UNKNOWN_SQL_PREDICATE,
  CONTEXT_STALE_SQL_PREDICATE,
  readContextEmbeddingStale,
} from '../repos/contextEmbedHashRepo.js';
import * as service from '../services/contextEmbedHash.js';

interface Recorded { text: string; values: unknown[] | undefined }

function recorder(rows: unknown[]): { q: Queryable; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const q = {
    query: async (text: string, values?: unknown[]) => {
      calls.push({ text: String(text).replace(/\s+/g, ' ').trim(), values });
      return { rows, rowCount: rows.length };
    },
  } as unknown as Queryable;
  return { q, calls };
}

describe('contextEmbedHashRepo — readContextEmbeddingStale', () => {
  it('sends the one id-keyed SELECT with the stale predicate', async () => {
    const { q, calls } = recorder([{ stale: true }]);
    await readContextEmbeddingStale(q, 'CTX-ID');
    expect(calls).toEqual([
      {
        text: 'SELECT (content_hash IS DISTINCT FROM embedded_hash) AS stale FROM contexts WHERE id = $1',
        values: ['CTX-ID'],
      },
    ]);
  });

  it('maps zero rows to null and a row to true/false', async () => {
    expect(await readContextEmbeddingStale(recorder([]).q, 'GONE')).toBeNull();
    expect(await readContextEmbeddingStale(recorder([{ stale: true }]).q, 'A')).toBe(true);
    expect(await readContextEmbeddingStale(recorder([{ stale: false }]).q, 'B')).toBe(false);
  });
});

describe('contextEmbedHashRepo — predicates', () => {
  it('pins the predicate text and the service re-export', () => {
    expect(CONTEXT_STALE_SQL_PREDICATE).toBe('content_hash IS DISTINCT FROM embedded_hash');
    expect(CONTEXT_STALE_OR_UNKNOWN_SQL_PREDICATE).toBe(
      '(content_hash IS DISTINCT FROM embedded_hash OR embedded_hash IS NULL)',
    );
    expect(service.CONTEXT_STALE_SQL_PREDICATE).toBe(CONTEXT_STALE_SQL_PREDICATE);
    expect(service.CONTEXT_STALE_OR_UNKNOWN_SQL_PREDICATE).toBe(CONTEXT_STALE_OR_UNKNOWN_SQL_PREDICATE);
  });
});
