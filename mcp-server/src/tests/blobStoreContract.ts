/**
 * The ONE BlobStore contract suite. `runBlobStoreContract(name, makeHarness)` registers the
 * cases below against whatever adapter the factory builds; blobStore.inMemory.test.ts and
 * blobStore.inRow.db.test.ts each call it once.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import type { BlobRef, BlobStore, BlobTx } from '../infra/blob/BlobStore.js';

/** 5 MiB — the task_attachments byte_size CHECK ceiling. */
export const FIVE_MIB = 5 * 1024 * 1024;

export interface BlobHarness {
  store: BlobStore;
  /** Create the attachment metadata row (or fake registration) and return its ref. */
  newRef(): Promise<BlobRef>;
  /** Run `fn` with a transaction handle; commit when it resolves. */
  inTx<T>(fn: (tx: BlobTx) => Promise<T>): Promise<T>;
  /** Run `fn` in a transaction that is then rolled back. Required when the suite is `transactional`. */
  inRolledBackTx?(fn: (tx: BlobTx) => Promise<void>): Promise<void>;
  dispose(): Promise<void>;
}

/** `transactional`: put participates in the caller's transaction (in-row), so the rollback case runs. */
export function runBlobStoreContract(
  name: string,
  transactional: boolean,
  makeHarness: () => Promise<BlobHarness>,
): void {
  describe(`BlobStore contract: ${name}`, () => {
    let h: BlobHarness;
    beforeAll(async () => {
      h = await makeHarness();
    });
    afterAll(async () => {
      await h?.dispose();
    });

    for (const [label, size] of [['1-byte', 1], ['5 MiB', FIVE_MIB]] as const) {
      test(`put then get returns identical bytes (${label})`, async () => {
        const ref = await h.newRef();
        const bytes = randomBytes(size);
        await h.inTx((tx) => h.store.put(tx, ref, bytes));
        const got = await h.store.get(ref);
        expect(got).not.toBeNull();
        expect(got!.length).toBe(size);
        expect(Buffer.compare(got!, bytes)).toBe(0);
      });
    }

    test('get of an unknown attachment id returns null', async () => {
      expect(await h.store.get({ attachmentId: randomUUID() })).toBeNull();
    });

    test('put replaces an earlier value', async () => {
      const ref = await h.newRef();
      await h.inTx((tx) => h.store.put(tx, ref, Buffer.from([1, 2, 3])));
      await h.inTx((tx) => h.store.put(tx, ref, Buffer.from([9])));
      expect(Buffer.compare((await h.store.get(ref))!, Buffer.from([9]))).toBe(0);
    });

    test('put for an unknown attachment id throws', async () => {
      await expect(
        h.inTx((tx) => h.store.put(tx, { attachmentId: randomUUID() }, Buffer.from([1]))),
      ).rejects.toThrow();
    });

    test('delete is idempotent and does not throw', async () => {
      const ref = await h.newRef();
      await h.inTx((tx) => h.store.delete(tx, ref));
      await h.inTx((tx) => h.store.delete(tx, ref));
    });

    test.runIf(transactional)(
      'a put inside a transaction that rolls back leaves get returning the earlier value',
      async () => {
        const ref = await h.newRef();
        const earlier = randomBytes(64);
        await h.inTx((tx) => h.store.put(tx, ref, earlier));
        await h.inRolledBackTx!((tx) => h.store.put(tx, ref, randomBytes(64)));
        expect(Buffer.compare((await h.store.get(ref))!, earlier)).toBe(0);
      },
    );
  });
}
