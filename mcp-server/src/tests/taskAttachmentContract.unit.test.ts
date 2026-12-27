import { describe, test, expect } from 'vitest';
import * as contracts from '@mandrel/contracts';
import * as config from '../config/taskAttachmentConfig.js';

describe('task-attachment wire contract (declared in @mandrel/contracts)', () => {
  test('literal values', () => {
    expect(contracts.ATTACHMENT_MAX_BYTES).toBe(5 * 1024 * 1024);
    expect([...contracts.ATTACHMENT_KINDS]).toEqual(['before', 'evidence']);
    expect(contracts.ATTACHMENT_DEFAULT_KIND).toBe('before');
    expect([...contracts.ATTACHMENT_ALLOWED_MIMES]).toEqual([
      'image/png',
      'image/jpeg',
      'image/webp',
      'image/gif',
      'text/plain',
      'application/json',
    ]);
    expect(contracts.ATTACHMENT_FILENAME_MAX_CHARS).toBe(255);
    expect(contracts.ATTACHMENT_ERROR_CODES).toEqual({
      tooLarge: 'ATTACHMENT_TOO_LARGE',
      typeRejected: 'ATTACHMENT_TYPE_REJECTED',
      notFound: 'ATTACHMENT_NOT_FOUND',
      taskNotFound: 'ATTACHMENT_TASK_NOT_FOUND',
      badBytes: 'ATTACHMENT_BYTES_INVALID',
    });
  });

  test('taskAttachmentConfig re-exports the very contracts objects', () => {
    expect(config.ATTACHMENT_MAX_BYTES).toBe(contracts.ATTACHMENT_MAX_BYTES);
    expect(config.ATTACHMENT_KINDS).toBe(contracts.ATTACHMENT_KINDS);
    expect(config.ATTACHMENT_DEFAULT_KIND).toBe(contracts.ATTACHMENT_DEFAULT_KIND);
    expect(config.ATTACHMENT_ALLOWED_MIMES).toBe(contracts.ATTACHMENT_ALLOWED_MIMES);
    expect(config.ATTACHMENT_FILENAME_MAX_CHARS).toBe(contracts.ATTACHMENT_FILENAME_MAX_CHARS);
    expect(config.ATTACHMENT_ERROR_CODES).toBe(contracts.ATTACHMENT_ERROR_CODES);
  });
});
