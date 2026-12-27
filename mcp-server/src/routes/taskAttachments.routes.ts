/**
 * Route handlers for the three task-attachment ops under the `task` gateway:
 * `attachment_put`, `attachment_get`, `attachment_delete`. The bytes ride the machine channel
 * (`structuredContent`, base64) and never the prose; the prose names what happened.
 *
 * A refusal is an in-band error (`isError`) whose structuredContent carries a typed `code`
 * (ATTACHMENT_TOO_LARGE / _TYPE_REJECTED / _NOT_FOUND / _TASK_NOT_FOUND / _BYTES_INVALID) so a
 * caller can branch on it instead of parsing prose.
 */
import type { McpResponse } from '../utils/mcpFormatter.js';
import { formatMcpError } from '../utils/mcpFormatter.js';
import type { RouteContext } from './index.js';
import { projectHandler } from '../handlers/project.js';
import { noCurrentProjectMessage } from '../services/callerOpCall.js';
import { ACTOR_ANONYMOUS, normalizeActor } from '../config/actorRegistry.js';
import { whoFromCall } from '../services/callWho.js';
import type { UnitOfWorkWho } from '../infra/db/unitOfWork.js';
import {
  AttachmentError,
  deleteAttachment,
  getAttachment,
  putAttachment,
  type AttachmentMetadata,
} from '../services/taskAttachments.js';
import { ATTACHMENT_ERROR_CODES, type AttachmentKind } from '../config/taskAttachmentConfig.js';

/** Who did it: from the transport's CallContext when there is one, else from the derived actor alone. */
function whoFor(context?: RouteContext): UnitOfWorkWho {
  if (context?.call) return whoFromCall(context.call, null);
  return {
    principalId: null,
    delegatedBy: null,
    credentialKind: null,
    credentialId: null,
    actor: context?.actor ?? null,
    connectionKey: null,
    sessionId: null,
    requestId: null,
    entry: null,
  };
}

/** The uploader recorded on the row: the derived actor, or null when the caller is unidentified. */
function createdByOf(context?: RouteContext): string | null {
  const actor = normalizeActor(context?.actor);
  return actor === ACTOR_ANONYMOUS ? null : actor;
}

const metadataShape = (m: AttachmentMetadata) => ({ ...m, url: `/api/attachments/${m.id}` });

function refusal(op: string, err: AttachmentError): McpResponse {
  return {
    content: [{ type: 'text', text: `❌ ${op}: ${err.message}` }],
    isError: true,
    structuredContent: { ok: false, code: err.code, message: err.message, ...err.detail },
  };
}

class TaskAttachmentRoutes {
  private async projectOf(argsProjectId: string | undefined): Promise<string> {
    if (argsProjectId) return argsProjectId;
    // PROJECT-SCOPE: effective — same resolution every other task write op uses.
    const projectId = await projectHandler.getCurrentProjectId();
    if (!projectId) throw new Error(noCurrentProjectMessage());
    return projectId;
  }

  /** Dispatch one of the three attachment ops by its opId. */
  async handle(toolName: string, args: any, context?: RouteContext): Promise<McpResponse> {
    if (toolName === 'attachment_put') return this.handlePut(args, context);
    if (toolName === 'attachment_get') return this.handleGet(args);
    return this.handleDelete(args, context);
  }

  async handlePut(args: any, context?: RouteContext): Promise<McpResponse> {
    try {
      const projectId = await this.projectOf(args.projectId);
      const meta = await putAttachment(
        {
          taskId: args.taskId,
          projectId,
          kind: args.kind as AttachmentKind,
          filename: args.filename,
          mime: args.mime,
          bytes: args.bytes,
          createdBy: createdByOf(context),
        },
        whoFor(context)
      );
      return {
        content: [{ type: 'text', text: `Attachment stored — ${meta.id} (${meta.mime}, ${meta.byteSize} bytes) on task ${meta.taskId}` }],
        structuredContent: { ok: true, action: 'stored', attachment: metadataShape(meta) },
      };
    } catch (error) {
      if (error instanceof AttachmentError) return refusal('attachment_put', error);
      return formatMcpError(error as Error, 'attachment_put');
    }
  }

  async handleGet(args: any): Promise<McpResponse> {
    try {
      const found = await getAttachment(args.attachmentId, args.projectId);
      if (!found) {
        return refusal('attachment_get', new AttachmentError(ATTACHMENT_ERROR_CODES.notFound, `Attachment not found: ${args.attachmentId}`));
      }
      const { data, ...meta } = found;
      return {
        content: [{ type: 'text', text: `Attachment ${meta.id} (${meta.mime}, ${meta.byteSize} bytes) — bytes are in structuredContent.bytes (base64)` }],
        structuredContent: { ok: true, attachment: metadataShape(meta), bytes: data.toString('base64') },
      };
    } catch (error) {
      return formatMcpError(error as Error, 'attachment_get');
    }
  }

  async handleDelete(args: any, context?: RouteContext): Promise<McpResponse> {
    try {
      const meta = await deleteAttachment(args.attachmentId, args.projectId, whoFor(context));
      return {
        content: [{ type: 'text', text: `Attachment deleted — ${meta.id}` }],
        structuredContent: { ok: true, action: 'deleted', attachment: metadataShape(meta) },
      };
    } catch (error) {
      if (error instanceof AttachmentError) return refusal('attachment_delete', error);
      return formatMcpError(error as Error, 'attachment_delete');
    }
  }
}

export const taskAttachmentRoutes = new TaskAttachmentRoutes();
