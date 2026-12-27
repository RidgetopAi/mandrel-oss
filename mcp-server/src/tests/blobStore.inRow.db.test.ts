/**
 * BlobStore contract against the in-row adapter on the run DB (real task_attachments table,
 * real transactions; nothing mocked). Seeds one project + task, removes them on teardown
 * (the attachments go with the task via ON DELETE CASCADE).
 */
import { runBlobStoreContract } from './blobStoreContract.js';
import { db } from '../config/database.js';
import { createInRowBlobStore } from '../infra/db/inRowBlobStore.js';
import { randomUUID } from 'node:crypto';

runBlobStoreContract('in-row adapter (run DB)', true, async () => {
  const stamp = `blobport_${Date.now()}_${randomUUID().slice(0, 8)}`;
  const project = await db.query('INSERT INTO projects (name) VALUES ($1) RETURNING id', [stamp]);
  const projectId = project.rows[0].id as string;
  const task = await db.query(
    'INSERT INTO tasks (project_id, title) VALUES ($1, $2) RETURNING id',
    [projectId, stamp],
  );
  const taskId = task.rows[0].id as string;

  async function withClient<T>(fn: (tx: import('pg').PoolClient) => Promise<T>, commit: boolean): Promise<T> {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query(commit ? 'COMMIT' : 'ROLLBACK');
      return out;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }

  return {
    store: createInRowBlobStore(db),
    async newRef() {
      const r = await db.query(
        `INSERT INTO task_attachments (task_id, project_id, filename, mime, byte_size, data)
         VALUES ($1, $2, 'f.bin', 'application/octet-stream', 1, '\\x00') RETURNING id`,
        [taskId, projectId],
      );
      return { attachmentId: r.rows[0].id as string };
    },
    inTx: (fn) => withClient(fn, true),
    inRolledBackTx: (fn) => withClient(fn, false),
    async dispose() {
      await db.query('DELETE FROM tasks WHERE id = $1', [taskId]);
      await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
    },
  };
});
