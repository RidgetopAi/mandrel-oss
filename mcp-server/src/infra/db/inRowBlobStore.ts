/**
 * In-row BlobStore adapter: the bytes live in `task_attachments.data` (migration 102).
 *
 * - `put` UPDATEs the existing row through the caller's transaction handle (never the pool),
 *   so it commits or rolls back with the caller's transaction. A ref with no row throws.
 * - `get` reads through the pool it was built with; null for an unknown id.
 * - `delete` is a no-op: deleting the attachment row (or its task, ON DELETE CASCADE)
 *   takes the bytes with it.
 *
 * The 5 MiB ceiling is enforced by the table's byte_size CHECK on the metadata row, not here.
 */
import type { BlobRef, BlobStore, BlobTx } from '../blob/BlobStore.js';

/** The read side: a pool or client — anything with `query(text, params)`. */
export interface InRowBlobReader {
  query(text: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export const IN_ROW_PUT_SQL = 'UPDATE task_attachments SET data = $2 WHERE id = $1';
export const IN_ROW_GET_SQL = 'SELECT data FROM task_attachments WHERE id = $1';

export function createInRowBlobStore(reader: InRowBlobReader): BlobStore {
  return {
    async put(tx: BlobTx, ref: BlobRef, bytes: Buffer): Promise<void> {
      const res = await tx.query(IN_ROW_PUT_SQL, [ref.attachmentId, bytes]);
      if (res.rowCount !== 1) {
        throw new Error(`BlobStore.put: no task_attachments row for attachment ${ref.attachmentId}`);
      }
    },
    async get(ref: BlobRef): Promise<Buffer | null> {
      const res = await reader.query(IN_ROW_GET_SQL, [ref.attachmentId]);
      const data = res.rows[0]?.data;
      return Buffer.isBuffer(data) ? data : null;
    },
    async delete(): Promise<void> {
      // Intentionally empty: the row delete takes the bytes with it.
    },
  };
}
