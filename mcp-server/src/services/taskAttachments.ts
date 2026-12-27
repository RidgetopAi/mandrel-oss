/**
 * taskAttachments — the write / read / delete ops for task attachments, through the BlobStore
 * port. mcp-server is the ONE writer of `task_attachments` (the Command backend delegates here;
 * its single-owner test lists the table).
 *
 *   put    — inside ONE unitOfWork.run: INSERT the metadata row (data starts as an empty bytea,
 *            the column is NOT NULL) and then `BlobStore.put` on the unit's own handle. `run`
 *            appends exactly one op_events row as the last statement; a failure anywhere —
 *            including the blob put — rolls the row and the event back together.
 *   get    — metadata plus bytes read through `BlobStore.get`.
 *   delete — DELETE the row and `BlobStore.delete` in one unit of work.
 *
 * The mime sniff, the filename boundary and the decoded-size cap live HERE, with the write: a
 * caller of the op cannot bypass them by being a different transport.
 *
 * The bytes never leave the unit's connection: nothing slow or remote runs while the
 * transaction is open — the base64 decode, sniff and size checks all happen BEFORE `run`.
 */
import { run as runUnitOfWork, type UnitOfWorkHandle, type UnitOfWorkWho } from '../infra/db/unitOfWork.js';
import { createInRowBlobStore } from '../infra/db/inRowBlobStore.js';
import type { BlobStore } from '../infra/blob/index.js';
import { db } from '../config/database.js';
import {
  deleteAttachmentRow,
  findAttachmentRow,
  insertAttachmentRow,
  taskExistsInProject,
  type AttachmentRow as Row,
} from '../repos/taskAttachmentsRepo.js';
import {
  ATTACHMENT_ALLOWED_MIMES,
  ATTACHMENT_BASE64_MAX_CHARS,
  ATTACHMENT_DEFAULT_FILENAME,
  ATTACHMENT_DELETE_OP_ID,
  ATTACHMENT_ERROR_CODES,
  ATTACHMENT_FILENAME_EXT_MAX_CHARS,
  ATTACHMENT_FILENAME_MAX_CHARS,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_PUT_OP_ID,
  ATTACHMENT_SNIFFED_MIMES,
  ATTACHMENT_UOW_MODE,
  type AttachmentKind,
  type AttachmentMime,
} from '../config/taskAttachmentConfig.js';

/** A typed refusal the route layer renders as an in-band error carrying `code`. */
export class AttachmentError extends Error {
  constructor(
    readonly code: (typeof ATTACHMENT_ERROR_CODES)[keyof typeof ATTACHMENT_ERROR_CODES],
    message: string,
    readonly detail: Record<string, unknown> = {}
  ) {
    super(message);
    this.name = 'AttachmentError';
  }
}

export interface AttachmentMetadata {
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

let defaultStore: BlobStore | undefined;
/** The in-row adapter over the process pool (reads only use the pool; writes use the unit's handle). */
function blobStore(): BlobStore {
  defaultStore ??= createInRowBlobStore(db);
  return defaultStore;
}

/** Magic-byte signatures of the sniffable image kinds; the first match wins. */
export function sniffImageMime(data: Buffer): AttachmentMime | null {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'image/png';
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length >= 6) {
    const head = data.subarray(0, 6).toString('ascii');
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  }
  if (data.length >= 12 && data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

/**
 * The mime to STORE. A declared image mime is verified by sniff and the DETECTED type is stored (a
 * PNG declared `image/jpeg` is stored `image/png`); an image mime whose bytes sniff as no known
 * image is refused. `text/plain` and `application/json` have no reliable signature, so the
 * declared type is trusted. Anything else is refused.
 */
export function resolveStoredMime(declaredMime: string, data: Buffer): AttachmentMime {
  const normalized = declaredMime.toLowerCase().split(';')[0].trim();
  if ((ATTACHMENT_SNIFFED_MIMES as readonly string[]).includes(normalized)) {
    const sniffed = sniffImageMime(data);
    if (sniffed) return sniffed;
  } else if (normalized === 'text/plain' || normalized === 'application/json') {
    return normalized;
  }
  throw new AttachmentError(ATTACHMENT_ERROR_CODES.typeRejected, 'Attachment mime type not allowed', {
    allowed: [...ATTACHMENT_ALLOWED_MIMES],
  });
}

/**
 * The filename boundary: control characters are stripped, the name is bounded to the column's
 * character length (keeping a short extension), and a name that sanitizes to nothing becomes the
 * default. Non-ASCII is preserved.
 */
export function sanitizeAttachmentFilename(raw: string | null | undefined): string {
  // eslint-disable-next-line no-control-regex
  const stripped = (raw ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (stripped.length === 0) return ATTACHMENT_DEFAULT_FILENAME;
  const chars = Array.from(stripped); // code points: never split a surrogate pair
  if (chars.length <= ATTACHMENT_FILENAME_MAX_CHARS) return stripped;
  const dot = chars.lastIndexOf('.');
  const extChars = dot > 0 ? chars.slice(dot) : [];
  const ext = extChars.length > 1 && extChars.length <= ATTACHMENT_FILENAME_EXT_MAX_CHARS ? extChars : [];
  return chars.slice(0, ATTACHMENT_FILENAME_MAX_CHARS - ext.length).join('') + ext.join('');
}

const BASE64_BODY = /^[A-Za-z0-9+/]*={0,2}$/;

/** Decode the `bytes` parameter. Refuses an over-long string BEFORE decoding and a non-base64 one. */
export function decodeAttachmentBytes(bytes: string): Buffer {
  if (bytes.length > ATTACHMENT_BASE64_MAX_CHARS) {
    throw new AttachmentError(ATTACHMENT_ERROR_CODES.tooLarge, `Attachment exceeds ${ATTACHMENT_MAX_BYTES} bytes`, {
      maxBytes: ATTACHMENT_MAX_BYTES,
    });
  }
  if (bytes.length % 4 !== 0 || !BASE64_BODY.test(bytes)) {
    throw new AttachmentError(ATTACHMENT_ERROR_CODES.badBytes, 'bytes must be standard padded base64');
  }
  const data = Buffer.from(bytes, 'base64');
  if (data.length > ATTACHMENT_MAX_BYTES) {
    throw new AttachmentError(ATTACHMENT_ERROR_CODES.tooLarge, `Attachment exceeds ${ATTACHMENT_MAX_BYTES} bytes`, {
      maxBytes: ATTACHMENT_MAX_BYTES,
    });
  }
  if (data.length === 0) {
    // An empty file is not an attachment (the byte_size CHECK is > 0): same refusal as before the move.
    throw new AttachmentError(ATTACHMENT_ERROR_CODES.typeRejected, 'Attachment mime type not allowed', {
      allowed: [...ATTACHMENT_ALLOWED_MIMES],
    });
  }
  return data;
}

const toMetadata = (r: Row): AttachmentMetadata => ({
  id: r.id,
  taskId: r.task_id,
  projectId: r.project_id,
  kind: r.kind as AttachmentKind,
  filename: r.filename,
  mime: r.mime,
  byteSize: r.byte_size,
  createdBy: r.created_by,
  createdAt: new Date(r.created_at).toISOString(),
});

export interface PutAttachmentParams {
  taskId: string;
  /** The project the caller was authorized against; the task must belong to it. */
  projectId: string;
  kind: AttachmentKind;
  filename: string;
  mime: string;
  /** Standard padded base64 of the file bytes. */
  bytes: string;
  createdBy: string | null;
}

/** Insert the metadata row and the bytes in one unit of work; one op_events row. */
export async function putAttachment(
  params: PutAttachmentParams,
  who: UnitOfWorkWho,
  store: BlobStore = blobStore()
): Promise<AttachmentMetadata> {
  const data = decodeAttachmentBytes(params.bytes);
  const storedMime = resolveStoredMime(params.mime, data);
  const filename = sanitizeAttachmentFilename(params.filename);

  return runUnitOfWork(
    { opId: ATTACHMENT_PUT_OP_ID, effect: 'write', mode: ATTACHMENT_UOW_MODE, who },
    async (handle: UnitOfWorkHandle) => {
      if (!(await taskExistsInProject(handle, params.taskId, params.projectId))) {
        throw new AttachmentError(ATTACHMENT_ERROR_CODES.taskNotFound, `Task not found: ${params.taskId}`);
      }
      // data starts empty (NOT NULL); the BlobStore writes the real bytes next, on the same handle.
      const inserted = await insertAttachmentRow(handle, {
        taskId: params.taskId,
        projectId: params.projectId,
        kind: params.kind,
        filename,
        mime: storedMime,
        byteSize: data.length,
        createdBy: params.createdBy,
      });
      const meta = toMetadata(inserted);
      await store.put(handle, { attachmentId: meta.id }, data);
      return {
        result: meta,
        event: {
          targetType: 'task',
          targetId: meta.taskId,
          projectId: meta.projectId,
          // Ids and short labels only — never the bytes or the filename.
          data: { attachment_id: meta.id, kind: meta.kind, mime: meta.mime, byte_size: meta.byteSize },
        },
      };
    }
  );
}

/** One attachment's metadata plus bytes, or null when the id does not exist (or is in another project than the one named). */
export async function getAttachment(
  attachmentId: string,
  projectId: string | undefined,
  store: BlobStore = blobStore()
): Promise<(AttachmentMetadata & { data: Buffer }) | null> {
  const row = await findAttachmentRow(db, attachmentId, projectId ?? null);
  if (!row) return null;
  const meta = toMetadata(row);
  const data = await store.get({ attachmentId });
  if (data === null) return null;
  return { ...meta, data };
}

/** Delete the row and its bytes in one unit of work. Refuses (ATTACHMENT_NOT_FOUND, nothing written, no event) for an unknown id. */
export async function deleteAttachment(
  attachmentId: string,
  projectId: string,
  who: UnitOfWorkWho,
  store: BlobStore = blobStore()
): Promise<AttachmentMetadata> {
  return runUnitOfWork(
    { opId: ATTACHMENT_DELETE_OP_ID, effect: 'write', mode: ATTACHMENT_UOW_MODE, who },
    async (handle: UnitOfWorkHandle) => {
      const removed = await deleteAttachmentRow(handle, attachmentId, projectId);
      if (!removed) {
        throw new AttachmentError(ATTACHMENT_ERROR_CODES.notFound, `Attachment not found: ${attachmentId}`);
      }
      const meta = toMetadata(removed);
      await store.delete(handle, { attachmentId });
      return {
        result: meta,
        event: {
          targetType: 'task' as const,
          targetId: meta.taskId,
          projectId: meta.projectId,
          data: { attachment_id: meta.id, kind: meta.kind, byte_size: meta.byteSize },
        },
      };
    }
  );
}
