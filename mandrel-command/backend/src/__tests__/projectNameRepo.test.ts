/**
 * projectNameRepo — DB-free pin of the statement, its parameters and the found/missing results.
 */
import { findProjectName } from '../repos/projectNameRepo';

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

describe('projectNameRepo', () => {
  it('findProjectName: statement and params, returns the name string when found', async () => {
    const { calls, handle } = recorder([{ name: 'Alpha', id: 'x' }]);
    const out = await findProjectName(handle, 'proj-1');
    expect(out).toBe('Alpha');
    expect(calls).toHaveLength(1);
    expect(collapse(calls[0].text)).toBe('SELECT name FROM projects WHERE id = $1');
    expect(calls[0].values).toEqual(['proj-1']);
  });

  it('findProjectName: undefined (not null) for a missing row', async () => {
    const { handle } = recorder([]);
    const out = await findProjectName(handle, 'nope');
    expect(out).toBeUndefined();
  });
});
