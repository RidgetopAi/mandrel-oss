/**
 * In-memory BlobStore fake for the shared contract suite. Not transactional: it ignores the
 * handle it is given (there is nothing to roll back), which is why the rollback case is
 * declared `transactional` in the harness and skipped for this adapter.
 */
import type { BlobRef, BlobStore, BlobTx } from '../../infra/blob/BlobStore.js';

export function createInMemoryBlobStore(): BlobStore & { register(ref: BlobRef): void } {
  const known = new Set<string>();
  const bytesById = new Map<string, Buffer>();
  return {
    /** Mirrors the in-row precondition: the attachment row must exist before put. */
    register(ref: BlobRef): void {
      known.add(ref.attachmentId);
    },
    async put(_tx: BlobTx, ref: BlobRef, bytes: Buffer): Promise<void> {
      if (!known.has(ref.attachmentId)) {
        throw new Error(`BlobStore.put: no attachment ${ref.attachmentId}`);
      }
      bytesById.set(ref.attachmentId, Buffer.from(bytes));
    },
    async get(ref: BlobRef): Promise<Buffer | null> {
      const hit = bytesById.get(ref.attachmentId);
      return hit ? Buffer.from(hit) : null;
    },
    async delete(_tx: BlobTx, ref: BlobRef): Promise<void> {
      bytesById.delete(ref.attachmentId);
    },
  };
}
