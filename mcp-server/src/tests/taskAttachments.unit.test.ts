/** Task attachments — the pure rules: sniff, mime resolution, filename boundary, the bytes cap, and the schema. */
import { describe, test, expect } from 'vitest';
import {
  AttachmentError, decodeAttachmentBytes, resolveStoredMime, sanitizeAttachmentFilename, sniffImageMime,
} from '../services/taskAttachments.js';
import { ATTACHMENT_BASE64_MAX_CHARS, ATTACHMENT_MAX_BYTES } from '../config/taskAttachmentConfig.js';
import { validationSchemas } from '../middleware/validation.js';
import { TEXT_ANTI_ABUSE_CEILING } from '../config/fieldLimits.js';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const TASK = '11111111-1111-4111-8111-111111111111';

describe('the bytes parameter has its own cap', () => {
  test('the cap is the 5 MiB the column allows, and is ABOVE the generic text ceiling in base64', () => {
    expect(ATTACHMENT_MAX_BYTES).toBe(5242880);
    expect(ATTACHMENT_BASE64_MAX_CHARS).toBe(6990508);
    expect(ATTACHMENT_BASE64_MAX_CHARS).toBeGreaterThan(TEXT_ANTI_ABUSE_CEILING);
  });
  test('the schema accepts a max-size base64 string and rejects one char more', () => {
    const schema = (validationSchemas as Record<string, any>).attachment_put;
    const base = { taskId: TASK, filename: 'a.txt', mime: 'text/plain' };
    expect(schema.safeParse({ ...base, bytes: 'A'.repeat(ATTACHMENT_BASE64_MAX_CHARS) }).success).toBe(true);
    expect(schema.safeParse({ ...base, bytes: 'A'.repeat(ATTACHMENT_BASE64_MAX_CHARS + 1) }).success).toBe(false);
  });
  test('the schema lets an empty bytes string through so the service answers its typed 415 refusal, not a validation error', () => {
    const schema = (validationSchemas as Record<string, any>).attachment_put;
    expect(schema.safeParse({ taskId: TASK, filename: 'a.txt', mime: 'text/plain', bytes: '' }).success).toBe(true);
    expect(() => decodeAttachmentBytes('')).toThrowError(expect.objectContaining({ code: 'ATTACHMENT_TYPE_REJECTED' }));
  });
  test('decode: exactly 5 MiB passes, 5 MiB + 1 byte is TOO_LARGE, junk is BYTES_INVALID', () => {
    expect(decodeAttachmentBytes(Buffer.alloc(ATTACHMENT_MAX_BYTES, 1).toString('base64')).length).toBe(ATTACHMENT_MAX_BYTES);
    expect(() => decodeAttachmentBytes(Buffer.alloc(ATTACHMENT_MAX_BYTES + 1, 1).toString('base64'))).toThrowError(
      expect.objectContaining({ code: 'ATTACHMENT_TOO_LARGE' }));
    expect(() => decodeAttachmentBytes('not*base64!')).toThrowError(expect.objectContaining({ code: 'ATTACHMENT_BYTES_INVALID' }));
    expect(() => decodeAttachmentBytes('')).toThrow(AttachmentError);
  });
});

describe('mime and filename', () => {
  test('sniff and resolve', () => {
    expect(sniffImageMime(PNG)).toBe('image/png');
    expect(resolveStoredMime('image/jpeg', PNG)).toBe('image/png');
    expect(resolveStoredMime('Text/Plain; charset=utf-8', Buffer.from('x'))).toBe('text/plain');
    expect(() => resolveStoredMime('image/png', Buffer.from('nope'))).toThrow(AttachmentError);
    expect(() => resolveStoredMime('application/zip', PNG)).toThrow(AttachmentError);
  });
  test('filename: control chars stripped, empty defaults, long names keep the extension', () => {
    expect(sanitizeAttachmentFilename('a\r\nb.txt')).toBe('ab.txt');
    expect(sanitizeAttachmentFilename('\u0000 ')).toBe('attachment');
    const long = sanitizeAttachmentFilename(`${'x'.repeat(400)}.png`);
    expect(Array.from(long).length).toBe(255);
    expect(long.endsWith('.png')).toBe(true);
  });
});
