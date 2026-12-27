/**
 * TaskAttachmentService — Punch List task attachments (Lane B).
 *
 * The operator files a bug from his phone with a "before" screenshot; later the Walkthrough
 * critic stores an "evidence" image against the same task. Both are small, task-scoped
 * binary blobs stored in-row (migration 102 — see that file for the sizing rationale).
 *
 * WRITES, BYTE READS AND DELETES go through the mcp-server `attachment_put` / `attachment_get` /
 * `attachment_delete` ops (the BlobStore port, one unit of work) — this file holds no write SQL on
 * `task_attachments`. The metadata LIST reads stay here.
 *
 * NEW FILE, does not touch lane A's services/controllers/task.ts, validation/schemas.ts,
 * or middleware/validation.ts — everything this surface needs is local to this file plus
 * its own controller/route/validation siblings.
 */

import { db as pool } from '../database/connection';
import { ProjectListScope, scopePredicate } from './projectListScope';
import {
  findAttachmentProjectId,
  findTaskProjectId,
  listAttachmentRowsByTask,
  listAttachmentRowsByTaskIds,
} from '../repos/taskAttachmentReadsRepo';
import { ATTACHMENT_ERROR_CODES } from '@mandrel/contracts';
import { logger } from '../config/logger';
import { McpResult, McpService } from './mcp';
import { ALLOWED_ATTACHMENT_MIMES, AttachmentKind, MAX_ATTACHMENT_BYTES } from '../config/taskAttachments';

export interface AttachmentMetadata {
  id: string;
  taskId: string;
  kind: AttachmentKind;
  filename: string;
  mime: string;
  byteSize: number;
  createdBy: string | null;
  createdAt: Date;
}

export interface AttachmentWithData extends AttachmentMetadata {
  data: Buffer;
}

export class AttachmentTooLargeError extends Error {
  constructor(public readonly maxBytes: number) {
    super(`Attachment exceeds ${maxBytes} bytes`);
    this.name = 'AttachmentTooLargeError';
  }
}

export class AttachmentTypeRejectedError extends Error {
  constructor(public readonly allowed: readonly string[]) {
    super('Attachment mime type not allowed');
    this.name = 'AttachmentTypeRejectedError';
  }
}

export class AttachmentTaskNotFoundError extends Error {
  constructor() {
    super('Task not found');
    this.name = 'AttachmentTaskNotFoundError';
  }
}

export class AttachmentNotFoundError extends Error {
  constructor() {
    super('Attachment not found');
    this.name = 'AttachmentNotFoundError';
  }
}

/**
 * The mcp-server refused an attachment op with an in-band tool error that carries no named
 * attachment code (e.g. the actor-required refusal). Carries the status the server answered with
 * and its own message, so the controller can report both instead of a generic 500.
 */
export class AttachmentOpRefusedError extends Error {
  constructor(public readonly tool: string, public readonly status: number, message: string) {
    super(message);
    this.name = 'AttachmentOpRefusedError';
  }
}

/** The attachment record as the mcp-server ops return it (camelCase, `createdAt` an ISO string). */
interface OpAttachment {
  id: string;
  taskId: string;
  projectId: string;
  kind: AttachmentKind;
  filename: string;
  mime: string;
  byteSize: number;
  createdBy: string | null;
  createdAt: string;
}

interface OpAnswer {
  ok: boolean;
  code?: string;
  attachment: OpAttachment;
  bytes?: string;
}

/**
 * Read the answer of one of the three attachment ops (the caller made the `McpService.callTool`
 * call, so each site names its tool as a literal). A typed refusal
 * (`ok:false` + `code`) becomes the matching error here; a transport failure or an answer with
 * no recognisable shape throws a plain Error (the controller's 500). Each caller forwards `actor`
 * as X-Actor-ID so the op attributes the write to the logged-in human.
 */
function readAttachmentAnswer(tool: string, res: McpResult): OpAnswer {
  if (!res.success) throw new Error(res.error || `${tool} failed`);
  const answer = res.data as Partial<OpAnswer> | undefined;
  if (answer && answer.ok === false) {
    switch (answer.code) {
      case ATTACHMENT_ERROR_CODES.tooLarge: throw new AttachmentTooLargeError(MAX_ATTACHMENT_BYTES);
      case ATTACHMENT_ERROR_CODES.typeRejected: throw new AttachmentTypeRejectedError(ALLOWED_ATTACHMENT_MIMES);
      case ATTACHMENT_ERROR_CODES.taskNotFound: throw new AttachmentTaskNotFoundError();
      case ATTACHMENT_ERROR_CODES.notFound: throw new AttachmentNotFoundError();
      default:
        if (res.refusal) throw new AttachmentOpRefusedError(tool, res.refusal.status, res.refusal.message);
        throw new Error(`${tool} refused: ${answer.code ?? 'unknown'}`);
    }
  }
  if (!answer || answer.ok !== true || !answer.attachment) {
    throw new Error(`${tool} returned an unrecognised answer`);
  }
  return answer as OpAnswer;
}

function opMetadataToRow(a: OpAttachment): AttachmentRow {
  return {
    id: a.id,
    task_id: a.taskId,
    kind: a.kind,
    filename: a.filename,
    mime: a.mime,
    byte_size: a.byteSize,
    created_by: a.createdBy,
    created_at: new Date(a.createdAt),
  };
}

interface AttachmentRow {
  id: string;
  task_id: string;
  kind: AttachmentKind;
  filename: string;
  mime: string;
  byte_size: number;
  created_by: string | null;
  created_at: Date;
}

function rowToMetadata(row: AttachmentRow): AttachmentMetadata {
  return {
    id: row.id,
    taskId: row.task_id,
    kind: row.kind,
    filename: row.filename,
    mime: row.mime,
    byteSize: row.byte_size,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

export class TaskAttachmentService {
  /**
   * Store an upload against a task, through the mcp-server `attachment_put` op — the one writer of
   * `task_attachments`: the metadata row, the bytes and the audit event commit in one
   * transaction there, and the mime sniff, filename boundary and size cap live with that write.
   * `taskId`/`projectId` are the CALLER-RESOLVED, already-authorized values (the route's
   * `router.param` authorizes the task id and hands us its owning project).
   *
   * Throws AttachmentTooLargeError / AttachmentTypeRejectedError (the controller maps them to
   * 413/415) and AttachmentTaskNotFoundError (404).
   */
  static async create(params: {
    taskId: string;
    projectId: string;
    kind: AttachmentKind;
    filename: string;
    clientMime: string;
    data: Buffer;
    actor?: string;
    delegatedUser?: string;
  }): Promise<AttachmentMetadata> {
    const { taskId, projectId, kind, filename, clientMime, data, actor, delegatedUser } = params;
    // mcp-write-scope: self-scoped — `projectId` is the task's own project_id, resolved from the row
    // by the controller after the route authorized the task; the op refuses a task not in it.
    const res = await McpService.callTool(
      'attachment_put',
      { taskId, projectId, kind, filename, mime: clientMime, bytes: data.toString('base64') },
      actor,
      delegatedUser
    );
    const data64 = readAttachmentAnswer('attachment_put', res);
    logger.info('Task attachment stored', { taskId, kind, byteSize: data.length });
    return rowToMetadata(opMetadataToRow(data64.attachment));
  }

  /** List attachments for a task, newest-created-last (matches the index order). */
  static async listByTask(taskId: string): Promise<AttachmentMetadata[]> {
    const rows = await listAttachmentRowsByTask(pool, taskId);
    return rows.map(rowToMetadata);
  }

  /**
   * Bulk-by-task-ids read for the board (`GET /attachments?taskIds=`, replacing a per-card
   * `GET /tasks/:id/attachments` fan-out). Scoped by the CALLER's project grants
   * (`ProjectListScope`, same construction every other multi-row read on this backend
   * uses — services/projectListScope.ts) rather than by any single task's project: an
   * id whose owning task sits outside the caller's scope is SILENTLY OMITTED from the
   * result, never 403'd, so one foreign id in a board's batch cannot fail the whole
   * fetch. Ordered task_id then created_at, matching `listByTask`'s per-task order.
   */
  static async listByTaskIds(taskIds: string[], scope: ProjectListScope): Promise<AttachmentMetadata[]> {
    if (taskIds.length === 0) return [];

    const params: unknown[] = [taskIds];
    const scopeClause = scopePredicate(scope, 'project_id', params);
    // scopePredicate returns '' for ALL_PROJECTS (admin) and an `AND project_id = ANY($n)`
    // clause otherwise; an EMPTY scope.projectIds still produces a real (never-matching)
    // `= ANY('{}')` clause rather than falling through to "no filter" — same invariant
    // projectListScope.ts's module doc calls out for every other caller of this function.
    const rows = await listAttachmentRowsByTaskIds(pool, params, scopeClause);
    return rows.map(rowToMetadata);
  }

  /**
   * Fetch one attachment WITH its bytes, through the mcp-server `attachment_get` op (the bytes
   * are read via the BlobStore port). Returns null when the id does not exist — callers map
   * that to 404.
   */
  static async getWithData(id: string, actor?: string, delegatedUser?: string): Promise<(AttachmentWithData & { projectId: string }) | null> {
    // The op is project-scoped: name the project that owns the row (a vanished row is a 404).
    const projectId = await TaskAttachmentService.getOwningProjectId(id);
    if (!projectId) return null;
    try {
      // mcp-write-scope: read — attachment_get persists nothing; it returns one attachment's metadata and bytes.
      const res = await McpService.callTool('attachment_get', { attachmentId: id, projectId }, actor, delegatedUser);
      const out = readAttachmentAnswer('attachment_get', res);
      const meta = rowToMetadata(opMetadataToRow(out.attachment));
      return { ...meta, data: Buffer.from(out.bytes as string, 'base64'), projectId: out.attachment.projectId };
    } catch (error) {
      if (error instanceof AttachmentNotFoundError) return null;
      throw error;
    }
  }

  /** Owning project of an attachment id, or null if it does not exist. Used for the
   *  authorization choke point on DELETE without pulling the (large) bytes column. */
  static async getOwningProjectId(id: string): Promise<string | null> {
    return findAttachmentProjectId(pool, id);
  }

  /** True if a row existed and was deleted (through the mcp-server `attachment_delete` op). */
  static async remove(id: string, actor?: string, delegatedUser?: string): Promise<boolean> {
    // The op is project-scoped: name the project that owns the row (a vanished row is a 404).
    const projectId = await TaskAttachmentService.getOwningProjectId(id);
    if (!projectId) return false;
    try {
      // mcp-write-scope: self-scoped — `projectId` is the attachment row's own project_id, read from the
      // row above after the route authorized the attachment id; the op refuses an attachment not in it.
      const res = await McpService.callTool('attachment_delete', { attachmentId: id, projectId }, actor, delegatedUser);
      readAttachmentAnswer('attachment_delete', res);
      return true;
    } catch (error) {
      if (error instanceof AttachmentNotFoundError) return false;
      throw error;
    }
  }

  /** The owning project of a TASK id (used to stamp `project_id` on create, and to
   *  authorize the task id's own path param — same lookup shape as
   *  `entityProjectScope.findOwningProjectId`, kept local to avoid touching that
   *  shared file's closed PROJECT_OWNED_ENTITIES enum). */
  static async getTaskProjectId(taskId: string): Promise<string | null> {
    return findTaskProjectId(pool, taskId);
  }
}
