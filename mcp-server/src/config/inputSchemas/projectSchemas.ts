import { z } from 'zod';
import { TAG_CENSUS_MAX_LIMIT } from '../archiveDisclosureConfig.js';
import { REPROJECT_RECORD_TYPES } from '../reprojectConfig.js';
import { cap, transientCap } from '../fieldLimits.js';
import { artifactFreeText, baseDescription, baseMetadata, baseName, coercedBoolean, coercedInt, uuidOrShortId } from './primitives.js';

// Allowed project status values — must match the DB CHECK constraint on projects.status
export const projectStatusEnum = z.enum(['active', 'archived', 'completed', 'paused']);

// Project Management Schemas
export const projectSchemas = {
  create: z.object({
    name: baseName,
    description: baseDescription,
    status: projectStatusEnum.optional(),
    gitRepoUrl: z.string().optional(),
    rootDirectory: z.string().optional(),
    metadata: baseMetadata
  }),

  update: z.object({
    project: z.string().min(1).max(cap('projects.name')), // project id or name to update
    name: baseName.optional(),
    description: artifactFreeText(z.string().max(cap('projects.description'))).nullable().optional(),
    status: projectStatusEnum.optional(),
    gitRepoUrl: z.string().optional(),
    rootDirectory: z.string().optional(),
    metadata: baseMetadata
  }).refine(
    data => data.name !== undefined || data.description !== undefined ||
            data.status !== undefined || data.gitRepoUrl !== undefined ||
            data.rootDirectory !== undefined || data.metadata !== undefined,
    { message: 'At least one field to update must be provided (name, description, status, gitRepoUrl, rootDirectory, metadata)' }
  ),

  delete: z.object({
    project: z.string().min(1).max(cap('projects.name')), // project id or name to delete
    confirm: z.boolean().optional().default(false)
  }),

  switch: z.object({
    project: z.union([
      z.guid(), // Project ID (loose 8-4-4-4-12, as zod 3's .uuid() was)
      z.string().min(1).max(cap('projects.name')) // Project name
    ])
  }),
  
  info: z.object({
    project: z.string().min(1).max(cap('projects.name')),
    // `contextCount` counts LIVE contexts by default; includeArchived:true
    // widens it. Same spelling + default as every other includeArchived.
    includeArchived: coercedBoolean().optional()
  }),

  // WS2 living summary: project optional → the caller's current project.
  // FIX A: `spine` optional → scope the briefing to THIS branch instead of the connection's
  // open position, through the SAME uuidOrShortId contract branch_open and branch_history
  // use (resolved project-scoped across context/decision/task, never first-match — one
  // resolver, services/spineResolver.ts). Present-but-refused when the branch-scope flag is
  // off; the refusal is reported in structuredContent, never silently ignored.
  briefing: z.object({
    project: z.string().min(1).max(cap('projects.name')).optional(),
    spine: uuidOrShortId().optional()
  }),

  // REPROJECT: MOVE a record between projects, preserving its
  // id, timestamps, session provenance and typed edges. All three params are REQUIRED —
  // there is no ambient fallback for either end of a move, deliberately: a destination that
  // defaulted to "the caller's current project" is the project-slot bleed that MISFILES
  // records in the first place, wired into the tool meant to repair them.
  moveRecord: z.object({
    recordType: z.enum(REPROJECT_RECORD_TYPES as unknown as [string, ...string[]]),
    recordId: uuidOrShortId(),
    toProject: z.string().min(1).max(cap('projects.name'))
  }),

  list: z.object({
    includeStats: z.union([z.boolean(), z.string().transform(val => val === 'true')]).optional().default(false),
    // PAGINATION: project_list used to return EVERY project unbounded
    // (output bloat as the project count grows). Add a bounded page window mirroring
    // task_list's limit/offset, but with a project-appropriate DEFAULT of 20 (projects
    // are far fewer than tasks; 20 fits a typical workspace without truncating). Both
    // arrive as STRINGS over the bridge → coercedInt() (numeric sibling of
    // coercedBoolean) so "20"/"40" validate. Truncation is reported honestly in-route
    // (total vs returned + a "showing N of M" note) — never a silent cut.
    limit: coercedInt(z.number().int().min(1).max(100).default(20)),
    offset: coercedInt(z.number().int().min(0).optional()),
    // with includeStats, `contextCount` counts LIVE contexts by default;
    // includeArchived:true widens every row's count. Same spelling + default as elsewhere.
    includeArchived: coercedBoolean().optional()
  }),
  
  current: z.object({}),

  insights: z.object({
    projectId: z.string().optional(),
    // SOFT-DELETE: archived rows are EXCLUDED from all three entity
    // breakdowns by default so they reconcile with context_search / decision_search /
    // task_list. SAME param name and meaning as those three — one concept, one spelling
    //.
    includeArchived: coercedBoolean().optional()
  }),

  // TAG CENSUS. `includeArchived` is spelled and defaulted EXACTLY as on
  // the search/list tools — one concept, one spelling — because a
  // census whose population disagreed with the ops it is used to plan against would be a
  // new instrument that lies quietly.
  tags: z.object({
    projectId: z.string().optional(),
    // Cap DERIVED from the tag-length limit, never hand-typed: a tag PREFIX cannot
    // usefully be longer than a tag.
    prefix: z.string().min(1).max(transientCap('tagLength')).optional(),
    entities: z.array(z.enum(['context', 'decision', 'task'])).min(1).optional(),
    includeArchived: coercedBoolean().optional(),
    limit: coercedInt(z.number().int().min(1).max(TAG_CENSUS_MAX_LIMIT).optional()),
  })
};
