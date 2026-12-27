/**
 * The task-attachment wire contract — the values both the mcp-server's attachment ops and the
 * Command backend's HTTP surface must agree on. Declared once here; each package binds to these
 * objects (re-export or `const X = CONTRACTS_X`) and never re-types a literal.
 */

/**
 * Max decoded bytes one attachment may hold. EQUALS the `task_attachments.byte_size` CHECK
 * (`byte_size > 0 AND byte_size <= 5242880`).
 */
export const ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024;

/** The two producers: a phone-filed bug report ('before'), and a reviewer/critic's 'evidence'. */
export const ATTACHMENT_KINDS = ['before', 'evidence'] as const;
export type AttachmentKind = (typeof ATTACHMENT_KINDS)[number];
/** The kind an attachment takes when the caller names none. */
export const ATTACHMENT_DEFAULT_KIND: AttachmentKind = 'before';

/** MIME allowlist (images are magic-byte sniffed by the ops; text/json are trusted as declared). */
export const ATTACHMENT_ALLOWED_MIMES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'text/plain',
  'application/json',
] as const;
export type AttachmentMime = (typeof ATTACHMENT_ALLOWED_MIMES)[number];

/** `task_attachments.filename` is varchar(255); Postgres counts characters (code points). */
export const ATTACHMENT_FILENAME_MAX_CHARS = 255;

/** Typed refusal codes the ops return (structuredContent.code); the backend maps them to 413/415/404. */
export const ATTACHMENT_ERROR_CODES = {
  tooLarge: 'ATTACHMENT_TOO_LARGE',
  typeRejected: 'ATTACHMENT_TYPE_REJECTED',
  notFound: 'ATTACHMENT_NOT_FOUND',
  taskNotFound: 'ATTACHMENT_TASK_NOT_FOUND',
  badBytes: 'ATTACHMENT_BYTES_INVALID',
} as const;
