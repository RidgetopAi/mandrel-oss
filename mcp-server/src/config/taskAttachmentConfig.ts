/**
 * taskAttachmentConfig — named config for the task-attachment ops (`attachment_put`,
 * `attachment_get`, `attachment_delete`). The size cap, kind and mime vocabularies, filename
 * bounds and op ids are read from here by the service, the validation schema and the registry.
 * The wire-visible values (size cap, kinds, default kind, mime allowlist, stored filename cap,
 * refusal codes) are declared ONCE in @mandrel/contracts and re-exported below; the Command
 * backend binds to the same objects (mandrel-command/backend/src/config/taskAttachments.ts).
 */
import {
  ATTACHMENT_MAX_BYTES,
  type AttachmentMime,
} from '@mandrel/contracts';

export {
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_KINDS,
  ATTACHMENT_DEFAULT_KIND,
  ATTACHMENT_ALLOWED_MIMES,
  ATTACHMENT_FILENAME_MAX_CHARS,
  ATTACHMENT_ERROR_CODES,
} from '@mandrel/contracts';
export type { AttachmentKind, AttachmentMime } from '@mandrel/contracts';

/**
 * The longest base64 string that can decode to ATTACHMENT_MAX_BYTES bytes (padded base64:
 * 4 characters per 3 bytes, rounded up). This is the bytes parameter's OWN ceiling: the generic
 * text ceiling (5,000,000 characters) is BELOW the base64 form of 5 MiB (6,990,508), so it
 * cannot be the bound here, and a parameter with no bound would let an arbitrary body through
 * to the decoder.
 */
export const ATTACHMENT_BASE64_MAX_CHARS = Math.ceil(ATTACHMENT_MAX_BYTES / 3) * 4;

/** Mimes whose bytes are verified by magic-byte sniff rather than trusted from the declared type. */
export const ATTACHMENT_SNIFFED_MIMES: readonly AttachmentMime[] = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
];

/** Longest suffix (dot included) that truncation treats as an extension worth keeping. */
export const ATTACHMENT_FILENAME_EXT_MAX_CHARS = 16;
/** What a name that sanitizes to nothing is stored as. */
export const ATTACHMENT_DEFAULT_FILENAME = 'attachment';
/**
 * Longest raw filename the op accepts (it is sanitized to ATTACHMENT_FILENAME_MAX_CHARS after).
 * Bounded so a pathological name cannot ride the 10 MiB request body into the sanitizer.
 */
export const ATTACHMENT_FILENAME_INPUT_MAX_CHARS = 4096;
/** `task_attachments.created_by` is varchar(200). */
export const ATTACHMENT_CREATED_BY_MAX_CHARS = 200;
/** `task_attachments.mime` is varchar(100). */
export const ATTACHMENT_MIME_MAX_CHARS = 100;

/** op_events `op_id`s (also the registry opIds). */
export const ATTACHMENT_PUT_OP_ID = 'attachment_put';
export const ATTACHMENT_GET_OP_ID = 'attachment_get';
export const ATTACHMENT_DELETE_OP_ID = 'attachment_delete';

/**
 * How the write ops commit their op_events row. `strict`: the event is part of the write, so a
 * failed append rolls the attachment back — the contract is "exactly one attachment row and
 * exactly one event row, in one transaction".
 */
export const ATTACHMENT_UOW_MODE = 'strict' as const;
