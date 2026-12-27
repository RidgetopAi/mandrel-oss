/**
 * The no-membership-read rule for the all-project roles, asked of the enforced authorizeCall.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const readMembership = vi.fn(async () => null);
vi.mock('../repos/projectAccessRepo.js', () => ({ readProjectMembership: (...a: unknown[]) => (readMembership as (...x: unknown[]) => unknown)(...a) }));
vi.mock('../config/database.js', () => ({ db: {} }));

const BINDING = { bound: false, source: 'explicit', projectId: '11111111-1111-4111-8111-111111111111' } as never;

afterEach(() => {
  readMembership.mockClear();
});

describe('an all-project role causes no membership read', () => {
  it.each(['admin', 'service'])('%s', async (role) => {
    const { testCallContext } = await import('./helpers/testCallContext.js');
    const { authorizeCall } = await import('../services/authorizeEnforce.js');
    const summary = await import('../identity/callSummary.js');
    summary.flushCallSummary();
    const call = testCallContext({}, { status: 'resolved', id: 'p-1', kind: 'human', handle: 'h', role });
    await authorizeCall({ toolName: 'context_store', binding: BINDING, call });
    expect(readMembership).not.toHaveBeenCalled();
    expect(summary.flushCallSummary().authorize).toEqual({ evaluated: 1, wouldDeny: 0, couldNotCheck: 0 });
  });

  it('a user does read membership, and with none is refused (control)', async () => {
    const { testCallContext } = await import('./helpers/testCallContext.js');
    const { authorizeCall, ProjectAccessDeniedError } = await import('../services/authorizeEnforce.js');
    const call = testCallContext({}, { status: 'resolved', id: 'p-2', kind: 'human', handle: 'h', role: 'user' });
    await expect(authorizeCall({ toolName: 'context_store', binding: BINDING, call })).rejects.toBeInstanceOf(ProjectAccessDeniedError);
    expect(readMembership).toHaveBeenCalledTimes(1);
  });

  it('no CallContext is refused 503 unchecked, never run', async () => {
    const { authorizeCall, AuthorizeUncheckedError } = await import('../services/authorizeEnforce.js');
    await expect(authorizeCall({ toolName: 'context_store', binding: BINDING, call: undefined })).rejects.toBeInstanceOf(AuthorizeUncheckedError);
  });
});
