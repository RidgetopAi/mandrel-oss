/**
 * The bulk context archive op (`context_bulk_delete`) under the `context` gateway, and its input
 * schema. Spread into OP_REGISTRY at the position the tool list shows it (after context_restore) and
 * into `validationSchemas`; kept in their own module so those files do not grow.
 */
import { z } from 'zod';
import { CONTEXT_BULK_DELETE_MAX_IDS } from '@mandrel/contracts';
import { isValidUuid } from '../utils/uuid.js';
import type { OpRegistrySpec } from './attachmentOps.js';

export const CONTEXT_BULK_OPS: readonly OpRegistrySpec[] = [
  {
    opId: 'context_bulk_delete',
    kind: 'gateway', gateway: 'context', action: 'bulk_delete',
    category: 'Context Management',
    description: `Soft-delete (archive) many contexts of ONE project in a single call (1–${CONTEXT_BULK_DELETE_MAX_IDS} ids) — hides them from default search/recent but does NOT permanently delete them (reversible per context via context_restore). Ids in another project, already archived, or unknown are skipped; the answer reports the count archived and which ids.`,
    humanDescriptions: {
      contextIds: `Full context UUIDs to archive (1–${CONTEXT_BULK_DELETE_MAX_IDS}); only live contexts of the project are archived`,
      projectId: 'Project ID or name the contexts must belong to (defaults to current project)',
    },
  },
];

/**
 * Full UUIDs only: a short id resolves one record at a time, and a bulk call names exactly the rows it
 * means. The cap is the contracts constant the Command backend splits its requests by.
 */
export const contextBulkSchemas = {
  context_bulk_delete: z.object({
    contextIds: z.array(z.string().refine((v) => isValidUuid(v), { message: 'must be a full context UUID' }))
      .min(1).max(CONTEXT_BULK_DELETE_MAX_IDS),
    projectId: z.string().optional(),
  }),
};
