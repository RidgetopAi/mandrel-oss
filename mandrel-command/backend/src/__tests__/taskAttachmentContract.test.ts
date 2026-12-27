import * as contracts from '@mandrel/contracts';
import {
  MAX_ATTACHMENT_BYTES,
  ATTACHMENT_KINDS,
  DEFAULT_ATTACHMENT_KIND,
  ALLOWED_ATTACHMENT_MIMES,
  MAX_ATTACHMENT_FILENAME_CHARS,
} from '../config/taskAttachments';

describe('task-attachment wire contract (bound from @mandrel/contracts)', () => {
  it('backend names are the contracts values', () => {
    expect(MAX_ATTACHMENT_BYTES).toBe(contracts.ATTACHMENT_MAX_BYTES);
    expect(ATTACHMENT_KINDS).toBe(contracts.ATTACHMENT_KINDS);
    expect(DEFAULT_ATTACHMENT_KIND).toBe(contracts.ATTACHMENT_DEFAULT_KIND);
    expect(ALLOWED_ATTACHMENT_MIMES).toBe(contracts.ATTACHMENT_ALLOWED_MIMES);
    expect(MAX_ATTACHMENT_FILENAME_CHARS).toBe(contracts.ATTACHMENT_FILENAME_MAX_CHARS);
  });

  it('literal cap, kinds, default kind, filename cap and refusal codes', () => {
    expect(MAX_ATTACHMENT_BYTES).toBe(5242880);
    expect([...ATTACHMENT_KINDS]).toEqual(['before', 'evidence']);
    expect(DEFAULT_ATTACHMENT_KIND).toBe('before');
    expect(MAX_ATTACHMENT_FILENAME_CHARS).toBe(255);
    expect(contracts.ATTACHMENT_ERROR_CODES.tooLarge).toBe('ATTACHMENT_TOO_LARGE');
    expect(contracts.ATTACHMENT_ERROR_CODES.typeRejected).toBe('ATTACHMENT_TYPE_REJECTED');
    expect(contracts.ATTACHMENT_ERROR_CODES.taskNotFound).toBe('ATTACHMENT_TASK_NOT_FOUND');
    expect(contracts.ATTACHMENT_ERROR_CODES.notFound).toBe('ATTACHMENT_NOT_FOUND');
  });
});
