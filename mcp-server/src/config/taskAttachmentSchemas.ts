/**
 * Input schemas of the three task-attachment ops, spread into `validationSchemas`. `bytes` carries
 * its OWN cap — the decoded 5 MiB the column allows, as base64 — not the generic text ceiling,
 * which sits below the base64 form of 5 MiB.
 */
import { z } from 'zod';
import {
  ATTACHMENT_BASE64_MAX_CHARS,
  ATTACHMENT_DEFAULT_KIND,
  ATTACHMENT_FILENAME_INPUT_MAX_CHARS,
  ATTACHMENT_KINDS,
  ATTACHMENT_MIME_MAX_CHARS,
} from './taskAttachmentConfig.js';

export const attachmentSchemas = {
  attachment_put: z.object({
    taskId: z.string().uuid(),
    projectId: z.string().optional(),
    kind: z.enum(ATTACHMENT_KINDS).default(ATTACHMENT_DEFAULT_KIND),
    filename: z.string().max(ATTACHMENT_FILENAME_INPUT_MAX_CHARS),
    mime: z.string().max(ATTACHMENT_MIME_MAX_CHARS),
    bytes: z.string().max(ATTACHMENT_BASE64_MAX_CHARS),
  }),
  attachment_get: z.object({
    attachmentId: z.string().uuid(),
    projectId: z.string().optional(),
  }),
  // A delete names the project it is authorized against, so it never rides the ambient project.
  attachment_delete: z.object({
    attachmentId: z.string().uuid(),
    projectId: z.string(),
  }),
};
