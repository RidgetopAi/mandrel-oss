/**
 * The edge mints that ride inside context_store's unit of work (see contextStoreUow.ts): the
 * threading tags and the explicit `links` param, each edge in its own savepoint on the unit's
 * connection, so a bad tag or link is reported and the context still commits.
 */
import { autoMintFromTags, mintExplicitLinks, type LinkSpec } from './links.js';
import type { AfterInsert } from './contextStoreUow.js';
import type { StoreEdgeMints } from '../types/context.js';

/** What a caller asks storeContext to mint from the new context. */
export interface StoreEdgeRequest {
  links?: LinkSpec[];
  tagCreatedBy: string;
  linksCreatedBy: string;
}

/**
 * The mint step for `request`, or undefined when the caller asked for none. `tags` are the
 * NORMALIZED stored tags, so a case-fixed tag still mints its edge.
 */
export function edgeMintsFor(
  request: StoreEdgeRequest | undefined,
  tags: string[],
  projectId: string
): AfterInsert<StoreEdgeMints> | undefined {
  if (!request) return undefined;
  return async (q, contextId): Promise<StoreEdgeMints> => ({
    tags: await autoMintFromTags({ fromId: contextId, fromType: 'context', tags, projectId, createdBy: request.tagCreatedBy }, q),
    links: await mintExplicitLinks({ fromId: contextId, fromType: 'context', links: request.links, projectId, createdBy: request.linksCreatedBy }, q),
  });
}
