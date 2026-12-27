/**
 * TR004-6: Backend Validation Schemas
 * Shared Zod schemas for backend API contract enforcement
 * Synchronized with frontend schemas for consistency
 */

import { z } from 'zod';
import { TASKS_ASSIGNED_TO, TAG_LENGTH, TAG_COUNT } from '../config/fieldLimits';
import { CONTEXT_TYPES, TASK_STAGES, TASK_TYPES } from '@mandrel/contracts';

// ================================
// CORE VALIDATION UTILITIES
// ================================

// Common field validations
const requiredString = (fieldName: string, minLength = 1, maxLength = 255) =>
  z.string()
    .min(minLength, `${fieldName} is required`)
    .max(maxLength, `${fieldName} must be less than ${maxLength} characters`)
    .trim();

const optionalString = (maxLength = 255) =>
  z.string()
    .max(maxLength, `Field must be less than ${maxLength} characters`)
    .trim()
    .optional()
    .nullable()
    .transform(val => val === null ? undefined : val);

const url = z.union([
  z.string().url('Please enter a valid URL'),
  z.literal(''),
  z.null()
]).optional()
  .transform(val => val === null ? undefined : val);

// DERIVED, never typed. Both numbers come from `TAG_LIMITS` in @mandrel/contracts, shared
// with the MCP server, via config/fieldLimits.ts.
const tags = z.array(z.string().min(1).max(TAG_LENGTH.max))
  .max(TAG_COUNT.max, `Maximum ${TAG_COUNT.max} tags allowed`)
  .optional();

// ================================
// PROJECT VALIDATION SCHEMAS
// ================================

export const CreateProjectSchema = z.object({
  name: requiredString('Project name', 2, 100),
  description: optionalString(500),
  git_repo_url: url,
  root_directory: optionalString(255),
  metadata: z.record(z.string(), z.any()).optional(),
});

export const UpdateProjectSchema = z.object({
  name: optionalString(100),
  description: optionalString(500),
  status: z.enum(['active', 'inactive', 'archived']).optional(),
  git_repo_url: url,
  root_directory: optionalString(255),
  metadata: z.record(z.string(), z.any()).optional(),
});


// ================================
// TASK VALIDATION SCHEMAS
// ================================

// Declared once in @mandrel/contracts and shared with the MCP server's task tools; the DB
// CHECK constraint tasks_type_check is the only other copy.
export const TaskTypeSchema = z.enum(TASK_TYPES);

export const TaskPrioritySchema = z.enum(['low', 'medium', 'high', 'urgent']);

export const TaskStatusSchema = z.enum([
  'todo', 'in_progress', 'completed', 'blocked', 'cancelled'
]);

// THE PUNCH LIST LANE (migration 101). Derived from the stage list in
// @mandrel/contracts, shared with the MCP server, so the two cannot disagree.
export const TaskStageSchema = z.enum(TASK_STAGES);

export const TaskPunchSchema = z.object({
  doneWhen: z.string().min(1).max(2000).nullable().optional(),
  proofKind: z.enum(['test', 'browser', 'look']).nullable().optional(),
  source: z.enum(['form', 'chat', 'machine']).nullable().optional(),
}).optional();

export const CreateTaskSchema = z.object({
  title: requiredString('Task title', 2, 500),
  description: optionalString(2000),
  type: TaskTypeSchema.default('general'),
  priority: TaskPrioritySchema,
  // Cap DERIVED from the column, never a literal — see config/fieldLimits.ts.
  assigned_to: optionalString(TASKS_ASSIGNED_TO.max),
  project_id: z.guid('Invalid project ID'),
  tags: tags,
  stage: TaskStageSchema.optional(),
  punch: TaskPunchSchema,
});

export const UpdateTaskSchema = z.object({
  title: optionalString(500),
  description: optionalString(2000),
  type: TaskTypeSchema.optional(),
  status: TaskStatusSchema.optional(),
  priority: TaskPrioritySchema.optional(),
  // Cap DERIVED from the column, never a literal — see config/fieldLimits.ts.
  assigned_to: optionalString(TASKS_ASSIGNED_TO.max),
  tags: tags,
  stage: TaskStageSchema.optional(),
  punch: TaskPunchSchema,
});

export const TaskBulkMoveSchema = z.object({
  ids: z.array(z.guid('Invalid task ID format')).min(1, 'At least one task ID is required'),
  project_id: z.guid('Invalid project ID'),
});


// ================================
// CONTEXT VALIDATION SCHEMAS
// ================================

// Mandrel's CANONICAL context types, declared once in @mandrel/contracts
// (packages/contracts/src/contextTypes.ts) and shared with the MCP server's `context_store`.
// The DB CHECK constraint contexts_context_type_check is the only other copy.
// This one schema gates both ContextSearchQuerySchema and CreateContextSchema.
// `note` is the generic capture type; `fact` is deliberately NOT a type (no alias — a
// silent mislabel corrupts durable memory).
export const ContextTypeSchema = z.enum(CONTEXT_TYPES);

export const CreateContextSchema = z.object({
  content: requiredString('Content', 10, 10000),
  type: ContextTypeSchema,
  tags: tags,
  metadata: z.record(z.string(), z.any()).optional(),
});


export const UpdateContextSchema = z.object({
  content: requiredString('Content', 10, 10000).optional(),
  tags: tags,
  metadata: z.record(z.string(), z.any()).optional(),
  relevance_score: z.number().min(0).max(10).optional(),
  project_id: z.guid('Invalid project ID').optional(),
});

export type UpdateContextData = z.infer<typeof UpdateContextSchema>;

export const ContextSearchQuerySchema = z.object({
  query: optionalString(2000),
  project_id: z.guid().optional(),
  session_id: z.guid().optional(),
  type: ContextTypeSchema.optional(),
  tags: optionalString(500),
  min_similarity: z
    .preprocess((val) => (typeof val === 'string' ? parseFloat(val) : val), z.number().min(0).max(1))
    .optional(),
  date_from: optionalString(50),
  date_to: optionalString(50),
  limit: z
    .preprocess((val) => (typeof val === 'string' ? parseInt(val, 10) : val), z.number().int().min(1).max(100))
    .optional(),
  offset: z
    .preprocess((val) => (typeof val === 'string' ? parseInt(val, 10) : val), z.number().int().min(0))
    .optional(),
  sort_by: z.enum(['created_at', 'relevance', 'updated_at']).optional(),
  sort_order: z.enum(['asc', 'desc']).optional(),
  /** Exact match on metadata.source (e.g. a report's producer). */
  source: optionalString(64),
  /** `true` lists only rows with no metadata.readAt. */
  unread: z.enum(['true', 'false']).optional(),
  /**
   * ARCHIVE SCOPE. `only` is the Archived view, `include` is the
   * both-worlds escape hatch. This schema is STRICT, so any other value — including a
   * typo like `inclde` — is a 400 at the edge and never reaches the query builder.
   *
   * ContextController.archiveScopeFromQuery ALSO fails closed on anything it does not
   * recognise. That is not redundant: this schema only guards the ONE route that mounts
   * `validateQuery`, and the controller is what a future route, or a direct service
   * caller, inherits. Two layers, two different populations.
   */
  archived: z.enum(['only', 'include']).optional(),
});

export const ContextBulkDeleteSchema = z.object({
  ids: z.array(z.guid('Invalid context ID format')).min(1, 'At least one context ID is required'),
});

export const ContextBulkUpdateSchema = z.object({
  ids: z.array(z.guid('Invalid context ID format')).min(1, 'At least one context ID is required'),
  updates: z.object({
    project_id: z.guid('Invalid project ID').optional(),
    tags: tags,
    relevance_score: z.number().min(0).max(10).optional(),
  }).refine(data => Object.keys(data).length > 0, {
    message: 'At least one field must be provided in updates',
  }),
});

// ================================
// NAMING VALIDATION SCHEMAS
// ================================

export const NamingTypeSchema = z.enum([
  'variable', 'function', 'class', 'component', 'file', 'directory', 'database', 'api'
]);

export const RegisterNamingSchema = z.object({
  name: requiredString('Name', 2, 100),
  type: NamingTypeSchema,
  description: optionalString(500),
  project_id: z.guid('Invalid project ID').optional(),
});


// ================================
// VALIDATION ERROR FORMATTING
// ================================

export interface ValidationError {
  field: string;
  message: string;
  code?: string;
}

const formatZodError = (error: z.ZodError): ValidationError[] => {
  return error.issues.map(issue => ({
    field: issue.path.join('.'),
    message: issue.message,
    code: issue.code,
  }));
};

// ================================
// SCHEMA REGISTRY
// ================================

export const SchemaRegistry = {
  // Projects
  CreateProject: CreateProjectSchema,
  UpdateProject: UpdateProjectSchema,

  // Tasks
  CreateTask: CreateTaskSchema,
  UpdateTask: UpdateTaskSchema,
  TaskBulkMove: TaskBulkMoveSchema,

  // Contexts
  CreateContext: CreateContextSchema,
  UpdateContext: UpdateContextSchema,

  // Naming
  RegisterNaming: RegisterNamingSchema,

  // Context bulk operations
  ContextBulkDelete: ContextBulkDeleteSchema,
  ContextBulkUpdate: ContextBulkUpdateSchema,
} as const;

export type SchemaName = keyof typeof SchemaRegistry;

// ================================
// VALIDATION UTILITIES
// ================================

export const validateData = <T>(schema: z.ZodSchema<T>, data: any): {
  success: boolean;
  data?: T;
  errors?: ValidationError[];
} => {
  try {
    const result = schema.parse(data);
    return { success: true, data: result };
  } catch (error) {
    if (error instanceof z.ZodError) {
      return { success: false, errors: formatZodError(error) };
    }
    return {
      success: false,
      errors: [{ field: 'general', message: 'Validation failed' }]
    };
  }
};

export default SchemaRegistry;
