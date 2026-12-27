/**
 * BlobStore — the port through which task-attachment bytes are written and read.
 *
 * Why a port: `task_attachments.data` (migration 102) is the schema's one bytea column.
 * Keeping the bytes behind this interface lets a later adapter hold them elsewhere
 * (object storage, a file tree) without touching the callers. Callers depend on THIS file
 * only; adapters live beside their infrastructure (the in-row adapter is under infra/db/).
 *
 * This module holds no SQL and imports no driver: the transaction handle is a STRUCTURAL
 * type (anything with a `query(text, params)` method — a `pg` PoolClient satisfies it),
 * so the port stays free of `pg`, config/database, services/, handlers/ and routes/.
 *
 * CONTRACT (held by tests/blobStoreContract.ts against every adapter)
 *   - `put(tx, ref, bytes)`: store `bytes` for the attachment `ref.attachmentId` through the
 *     caller's transaction handle, so the write commits or rolls back with the caller's
 *     transaction. It does NOT create the attachment: the metadata row must already exist.
 *     An existing value is replaced. A `ref` that names no attachment is an error (thrown),
 *     never a silent no-op.
 *   - `get(ref)`: the stored bytes, byte-identical to what was put; `null` when `ref` names
 *     no attachment or none has bytes.
 *   - `delete(tx, ref)`: drop the bytes for `ref` through the caller's transaction. Idempotent.
 */

/** Identifies one attachment's bytes. Keyed by the attachment id (`task_attachments.id`). */
export interface BlobRef {
  readonly attachmentId: string;
}

/** The result shape `BlobTx.query` resolves to — the part of a driver result the port reads. */
export interface BlobQueryResult {
  readonly rowCount: number | null;
  readonly rows: ReadonlyArray<Record<string, unknown>>;
}

/**
 * Structural transaction handle: an object with a `query(text, params)` method. The caller
 * owns BEGIN/COMMIT/ROLLBACK; the port only runs statements on the handle it is given.
 */
export interface BlobTx {
  query(text: string, params?: unknown[]): Promise<BlobQueryResult>;
}

export interface BlobStore {
  put(tx: BlobTx, ref: BlobRef, bytes: Buffer): Promise<void>;
  get(ref: BlobRef): Promise<Buffer | null>;
  delete(tx: BlobTx, ref: BlobRef): Promise<void>;
}
