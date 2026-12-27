/**
 * taskAttachmentReadsRepo — DB-free pin of the four statements and their parameter order.
 * A recording handle captures what each repo function sends; the expected text is committed
 * literal (whitespace runs collapsed to one space).
 */
import {
  findAttachmentProjectId,
  findTaskProjectId,
  listAttachmentRowsByTask,
  listAttachmentRowsByTaskIds,
} from '../repos/taskAttachmentReadsRepo';

interface Call {
  text: string;
  values: unknown[] | undefined;
}

function recorder(rows: unknown[] = []) {
  const calls: Call[] = [];
  const handle = {
    query: async (text: string, values?: unknown[]) => {
      calls.push({ text, values });
      return { rows };
    },
  };
  return { calls, handle };
}

const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();

const LIST_COLS = 'SELECT id, task_id, kind, filename, mime, byte_size, created_by, created_at';

describe('taskAttachmentReadsRepo', () => {
  it('listAttachmentRowsByTask: statement and params', async () => {
    const { calls, handle } = recorder([{ id: 'r1' }]);
    const rows = await listAttachmentRowsByTask(handle, 'task-uuid-1');
    expect(rows).toEqual([{ id: 'r1' }]);
    expect(calls).toHaveLength(1);
    expect(collapse(calls[0].text)).toBe(
      `${LIST_COLS} FROM task_attachments WHERE task_id = $1 ORDER BY created_at ASC`
    );
    expect(calls[0].values).toEqual(['task-uuid-1']);
  });

  it('listAttachmentRowsByTaskIds: non-empty scope clause', async () => {
    const { calls, handle } = recorder();
    const params = [['task-a', 'task-b'], ['proj-x', 'proj-y']];
    await listAttachmentRowsByTaskIds(handle, params, ' AND project_id = ANY($2::uuid[])');
    expect(collapse(calls[0].text)).toBe(
      `${LIST_COLS} FROM task_attachments WHERE task_id = ANY($1::uuid[]) AND project_id = ANY($2::uuid[]) ORDER BY task_id ASC, created_at ASC`
    );
    expect(calls[0].values).toEqual([['task-a', 'task-b'], ['proj-x', 'proj-y']]);
  });

  it('listAttachmentRowsByTaskIds: empty scope clause', async () => {
    const { calls, handle } = recorder();
    await listAttachmentRowsByTaskIds(handle, [['task-c', 'task-d']], '');
    expect(collapse(calls[0].text)).toBe(
      `${LIST_COLS} FROM task_attachments WHERE task_id = ANY($1::uuid[]) ORDER BY task_id ASC, created_at ASC`
    );
    expect(calls[0].values).toEqual([['task-c', 'task-d']]);
  });

  it('findAttachmentProjectId: statement, params, value', async () => {
    const { calls, handle } = recorder([{ project_id: 'proj-att' }]);
    expect(await findAttachmentProjectId(handle, 'att-uuid-1')).toBe('proj-att');
    expect(collapse(calls[0].text)).toBe('SELECT project_id FROM task_attachments WHERE id = $1');
    expect(calls[0].values).toEqual(['att-uuid-1']);
  });

  it('findTaskProjectId: statement, params, value', async () => {
    const { calls, handle } = recorder([{ project_id: 'proj-task' }]);
    expect(await findTaskProjectId(handle, 'task-uuid-2')).toBe('proj-task');
    expect(collapse(calls[0].text)).toBe('SELECT project_id FROM tasks WHERE id = $1');
    expect(calls[0].values).toEqual(['task-uuid-2']);
  });

  it('both owning-project reads return null (not undefined) for a missing row', async () => {
    const { handle } = recorder([]);
    expect(await findAttachmentProjectId(handle, 'missing')).toBeNull();
    expect(await findTaskProjectId(handle, 'missing')).toBeNull();
  });
});
