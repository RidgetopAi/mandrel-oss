/** BlobStore contract against the in-memory fake (no DB). */
import { runBlobStoreContract } from './blobStoreContract.js';
import { createInMemoryBlobStore } from './helpers/inMemoryBlobStore.js';
import { randomUUID } from 'node:crypto';

const noopTx = { query: async () => ({ rowCount: 0, rows: [] }) };

runBlobStoreContract('in-memory fake', false, async () => {
  const store = createInMemoryBlobStore();
  return {
    store,
    async newRef() {
      const ref = { attachmentId: randomUUID() };
      store.register(ref);
      return ref;
    },
    inTx: (fn) => fn(noopTx),
    async dispose() {},
  };
});
