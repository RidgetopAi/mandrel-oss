/**
 * The branch pin op (`branch_pin`) under the `graph` gateway, and its input schema. Spread into
 * OP_REGISTRY right after branch_unassign and into `validationSchemas`; kept in their own module so
 * those files do not grow.
 */
import { z } from 'zod';
import type { OpRegistrySpec } from './attachmentOps.js';

export const BRANCH_PIN_OPS: readonly OpRegistrySpec[] = [
  {
    opId: 'branch_pin',
    kind: 'gateway', gateway: 'graph', action: 'branch_pin',
    category: 'Linking & Graph',
    description:
      'Pin or unpin a branch for the CALLING USER in one project, in ONE unit of work with one op_events row. `spineId` must be a live (not archived) top-level branch of the project — a section of another branch, an archived record or a record of another project answers outcome `not_found` and writes nothing. pinned:true (default) adds the pin: idempotent, and a NEW pin past the per-user per-project cap (MANDREL_TW_PINS_MAX, or a lower `max` the caller passes) answers outcome `limit` (with `max`) and writes nothing. pinned:false removes it: idempotent (outcome `absent` when there was none). One op serves both directions. Answers outcome (`pinned` | `unpinned` | `absent` | `not_found` | `limit`), spineId and pinned.',
    humanDescriptions: {
      spineId: 'Full UUID of the branch (the spine record) to pin or unpin',
      pinned: 'Optional. true (default) pins, false unpins',
      projectId: 'Project ID or name the branch belongs to',
      max: 'Optional. A LOWER pin cap for this call; it can never raise the server\'s cap (MANDREL_TW_PINS_MAX)',
    },
  },
];

export const branchPinSchemas = {
  branch_pin: z.object({
    spineId: z.string().min(1),
    pinned: z.preprocess(
      (v) => (v === 'true' ? true : v === 'false' ? false : v),
      z.boolean().optional(),
    ),
    projectId: z.string().min(1),
    max: z.preprocess(
      (v) => (typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : v),
      z.number().int().positive().optional(),
    ),
  }),
};
