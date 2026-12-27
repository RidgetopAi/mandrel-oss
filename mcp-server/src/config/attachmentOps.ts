/**
 * The task-attachment ops (`attachment_put` / `attachment_get` / `attachment_delete`) under the
 * `task` gateway. Spread into OP_REGISTRY at the position the tool list shows them; kept in their
 * own module so the registry file does not grow.
 */
import type { OpId } from '@mandrel/contracts';
import type { OpRegistryEntry } from './opRegistry.js';

/** An entry without its effect: the effect is declared once, in @mandrel/contracts OP_EFFECTS. */
export type OpRegistrySpec = Omit<OpRegistryEntry, 'effect' | 'opId'> & { opId: OpId };

export const ATTACHMENT_OPS: readonly OpRegistrySpec[] = [
  {
    opId: 'attachment_put',
    kind: 'gateway', gateway: 'task', action: 'attachment_put',
    category: 'Task Management',
    description: 'Attach a file to a task: the metadata row and the bytes are written together in one transaction, with one audit event. The declared mime is checked against the bytes (images are sniffed and the detected type is stored). Max 5 MiB decoded; allowed types: png, jpeg, webp, gif, text/plain, application/json.',
    humanDescriptions: {
      taskId: 'Task UUID the file is attached to',
      projectId: 'Project ID or name the task belongs to (defaults to current project); the task must be in it',
      kind: 'What the file is — one of: before, evidence (default: before)',
      filename: 'File name to store (control characters are stripped; long names are truncated keeping the extension)',
      mime: 'Declared mime type of the file',
      bytes: 'The file bytes as standard padded base64 (decoded size at most 5 MiB)',
    },
  },
  {
    opId: 'attachment_get',
    kind: 'gateway', gateway: 'task', action: 'attachment_get',
    category: 'Task Management',
    description: 'Read one task attachment: its metadata and its bytes (base64, in structuredContent.bytes).',
    humanDescriptions: {
      attachmentId: 'Attachment UUID',
      projectId: 'Optional. Project ID or name the attachment must belong to; when given, an attachment in another project is treated as absent',
    },
  },
  {
    opId: 'attachment_delete',
    kind: 'gateway', gateway: 'task', action: 'attachment_delete',
    category: 'Task Management',
    description: 'Delete one task attachment — the metadata row and its bytes together, in one transaction, with one audit event. The task itself is untouched.',
    humanDescriptions: {
      attachmentId: 'Attachment UUID',
      projectId: 'Project ID or name the attachment belongs to (required); an attachment in another project is treated as absent',
    },
  },
];
