/**
 * Validation for the Punch List attachment surface (Lane B).
 * NEW FILE — deliberately not added to `validation/schemas.ts`'s SchemaRegistry
 * (lane A's file); this surface is multipart, not JSON body, so the generic
 * `validateBody` middleware doesn't apply here anyway.
 */

import { z } from 'zod';
import {
  ATTACHMENT_KINDS,
  AttachmentKind,
  DEFAULT_ATTACHMENT_KIND,
  MAX_BULK_ATTACHMENT_IDS,
} from '../config/taskAttachments';
import { isValidUuid } from '../utils/uuid';

const KindSchema = z.enum(ATTACHMENT_KINDS);

/** Parse the optional multipart `kind` field. Invalid values are REJECTED (400), not
 *  silently coerced to the default — an explicit-but-wrong `kind` is a caller bug worth
 *  surfacing, unlike an absent one. */
export function parseAttachmentKind(raw: unknown): { ok: true; kind: AttachmentKind } | { ok: false; message: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, kind: DEFAULT_ATTACHMENT_KIND };
  }
  const result = KindSchema.safeParse(raw);
  if (!result.success) {
    return { ok: false, message: `kind must be one of: ${ATTACHMENT_KINDS.join(', ')}` };
  }
  return { ok: true, kind: result.data };
}

/**
 * Parse the bulk-read `taskIds` query param: a comma-separated list of task UUIDs.
 *  - absent/empty -> ok, empty array (the caller asked for nothing; the route
 *    returns an empty `attachments: []` rather than 400ing a degenerate call)
 *  - any malformed UUID -> 400 (mirrors the single-id 400 shape used everywhere else
 *    on this surface — a shape error, not a lookup failure)
 *  - more than MAX_BULK_ATTACHMENT_IDS -> 400, never silently truncated (a silent
 *    truncation would make the board's later ids invisible without a signal why)
 */
export function parseBulkAttachmentIds(
  raw: unknown
): { ok: true; ids: string[] } | { ok: false; message: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, ids: [] };
  }
  if (typeof raw !== 'string') {
    return { ok: false, message: 'taskIds must be a comma-separated string of UUIDs' };
  }
  const parts = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  if (parts.length > MAX_BULK_ATTACHMENT_IDS) {
    return { ok: false, message: `taskIds must name at most ${MAX_BULK_ATTACHMENT_IDS} ids (got ${parts.length})` };
  }
  const invalid = parts.filter((id) => !isValidUuid(id));
  if (invalid.length > 0) {
    return { ok: false, message: `invalid UUID(s) in taskIds: ${invalid.slice(0, 5).join(', ')}` };
  }
  // De-duplicated, lowercased — matches how every other id lookup on this surface
  // normalizes before querying (see middleware/taskAttachmentAuthz.ts).
  return { ok: true, ids: [...new Set(parts.map((id) => id.toLowerCase()))] };
}
