/**
 * taskAttachments — named config for the Punch List attachment surface
 * (Lane B). configs-not-hardcoded: the size cap and the mime
 * allowlist are read from here everywhere they're needed (multer's own limit,
 * the mime-sniff check, the 413/415 error bodies, and migration 102's CHECK
 * constraint comment) rather than re-typed at each call site.
 * The wire values (cap, kinds, default kind, mime allowlist, filename cap) are declared once
 * in @mandrel/contracts; the names below bind to them.
 */
import {
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_KINDS as CONTRACTS_ATTACHMENT_KINDS,
  ATTACHMENT_DEFAULT_KIND,
  ATTACHMENT_ALLOWED_MIMES,
  ATTACHMENT_FILENAME_MAX_CHARS,
  type AttachmentKind as ContractsAttachmentKind,
  type AttachmentMime,
} from '@mandrel/contracts';

/** Max bytes a single attachment may hold. Matches migration 102's `byte_size` CHECK. */
export const MAX_ATTACHMENT_BYTES = ATTACHMENT_MAX_BYTES; // 5 MiB = 5242880

/** The two producers named in a phone-filed bug report, and a
 *  later reviewer/critic's evidence. */
export const ATTACHMENT_KINDS = CONTRACTS_ATTACHMENT_KINDS;
export type AttachmentKind = ContractsAttachmentKind;
export const DEFAULT_ATTACHMENT_KIND: AttachmentKind = ATTACHMENT_DEFAULT_KIND;

/**
 * MIME allowlist. Images are verified by magic-byte sniff (see
 * the mcp-server attachment ops, which own the sniff); `text/plain` and `application/json`
 * have no reliable magic-byte signature so they are accepted on the client-declared
 * type alone — same trust level the rest of this API already gives request bodies.
 */
export const ALLOWED_ATTACHMENT_MIMES = ATTACHMENT_ALLOWED_MIMES;
export type AllowedAttachmentMime = AttachmentMime;

/**
 * Max task ids the bulk read (`GET /attachments?taskIds=...`) accepts in one call —
 * the board's fan-out fix caps its own per-page card count at 40 (per the coordinator's
 * follow-up), so 100 leaves headroom without inviting an unbounded IN-list query.
 */
export const MAX_BULK_ATTACHMENT_IDS = 100;

/**
 * Max characters a stored filename may hold — migration 102's `filename varchar(255)`.
 * Postgres counts varchar(n) in CHARACTERS (code points), so the sanitizer bounds by
 * code point too; a longer name is truncated with its extension preserved rather than
 * surfacing pg's "value too long" as a 500.
 */
export const MAX_ATTACHMENT_FILENAME_CHARS = ATTACHMENT_FILENAME_MAX_CHARS;
