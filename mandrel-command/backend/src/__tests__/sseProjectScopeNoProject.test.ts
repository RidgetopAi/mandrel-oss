/**
 * sseProjectScopeNoProject.test.ts — drives extractSseProjectContext (middleware/sseAuth.ts)
 * with NO project named, and reads the authorized-project set it attaches to the request.
 *
 * A caller that names no project receives the stream for its authorized projects only:
 * a role that reaches every project gets `null` (unrestricted); every other role gets
 * exactly its grant set. The grant lookup is the only collaborator, mocked at its seam.
 */
import type { Response, NextFunction } from 'express';

const listAccessibleProjectIds = jest.fn();
jest.mock('../services/projectAccess', () => ({
  ProjectAccessService: { listAccessibleProjectIds: (...a: unknown[]) => listAccessibleProjectIds(...a) },
}));

import { extractSseProjectContext, type SseScopedRequest } from '../middleware/sseAuth';

const GRANTED = '11111111-1111-4111-8111-111111111111';

function run(role: string) {
  const req = {
    path: '/events',
    user: { id: `user-${role}`, role },
    projectScope: { projectId: null },
  } as unknown as Parameters<typeof extractSseProjectContext>[0];
  const res = { status: jest.fn().mockReturnThis(), send: jest.fn() } as unknown as Response;
  const next = jest.fn() as unknown as NextFunction;
  return extractSseProjectContext(req, res, next).then(() => ({ req, res, next }));
}

describe('SSE project middleware, no project named', () => {
  beforeEach(() => {
    listAccessibleProjectIds.mockReset();
    listAccessibleProjectIds.mockResolvedValue([GRANTED]);
  });

  it('a role user with one grant is limited to exactly that grant', async () => {
    const { req, next } = await run('user');
    const set = (req as unknown as SseScopedRequest).sseAuthorizedProjectIds;
    expect(set).toBeInstanceOf(Set);
    expect([...(set as Set<string>)]).toEqual([GRANTED]);
    expect(listAccessibleProjectIds).toHaveBeenCalledWith('user-user');
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('an admin is unrestricted and the grant lookup is never consulted', async () => {
    const { req, next } = await run('admin');
    expect((req as unknown as SseScopedRequest).sseAuthorizedProjectIds).toBeNull();
    expect(listAccessibleProjectIds).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('a failed grant lookup is a 500, never an unrestricted set', async () => {
    listAccessibleProjectIds.mockRejectedValue(new Error('db down'));
    const { req, res, next } = await run('user');
    expect((req as unknown as SseScopedRequest).sseAuthorizedProjectIds).toBeUndefined();
    expect((res.status as jest.Mock)).toHaveBeenCalledWith(500);
    expect(next).not.toHaveBeenCalled();
  });
});
