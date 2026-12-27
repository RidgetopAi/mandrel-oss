/**
 * decisionRowRepo — DB-free pin of the statement, its parameters and the found/missing results.
 */
import { findDecisionRow } from '../repos/decisionRowRepo';

function recorder(rows: unknown[] = []) {
  const calls: { text: string; values: unknown[] | undefined }[] = [];
  const handle = {
    query: async (text: string, values?: unknown[]) => {
      calls.push({ text, values });
      return { rows };
    },
  };
  return { calls, handle };
}

const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();

describe('decisionRowRepo', () => {
  it('findDecisionRow: statement and params, returns the row when found', async () => {
    const row = { title: 'T', project_id: 'p1' };
    const { calls, handle } = recorder([row]);
    const out = await findDecisionRow(handle, 'dec-1');
    expect(out).toEqual(row);
    expect(calls).toHaveLength(1);
    expect(collapse(calls[0].text)).toBe('SELECT title, project_id FROM technical_decisions WHERE id = $1');
    expect(calls[0].values).toEqual(['dec-1']);
  });

  it('findDecisionRow: null (not undefined) for a missing row', async () => {
    const { handle } = recorder([]);
    const out = await findDecisionRow(handle, 'nope');
    expect(out).toBeNull();
    expect(out).not.toBeUndefined();
  });
});
