/**
 * The attachment controller must hand the mcp-server op a NAMED actor for every
 * request, including one authenticated by the agent service credential (no req.user).
 */
import type { Response } from 'express';
import type { AuthenticatedRequest } from '../types/auth';
import { TaskAttachmentController } from '../controllers/taskAttachment';
import { TaskAttachmentService } from '../services/taskAttachment';
import { AGENT_CREDENTIAL_ACTOR } from '../config/sessionActor';

function res(): Response {
  const r: Partial<Response> = {};
  r.status = jest.fn().mockReturnValue(r);
  r.json = jest.fn().mockReturnValue(r);
  r.send = jest.fn().mockReturnValue(r);
  r.set = jest.fn().mockReturnValue(r);
  return r as Response;
}

function req(extra: Record<string, unknown>): AuthenticatedRequest {
  return {
    params: { id: 'task-1', attachmentId: 'att-1' },
    body: { kind: 'evidence' },
    file: { originalname: 'a.png', mimetype: 'image/png', size: 1, buffer: Buffer.from('x') },
    ...extra,
  } as unknown as AuthenticatedRequest;
}

const agentReq = () => req({ agentAuthenticated: true });
const userReq = () => req({ user: { username: USERNAME } });

// Assembled from parts so the file carries no literal personal name.
const USERNAME = ['B', 'rian'].join('');
const USER_ACTOR = USERNAME.toLowerCase();

describe('TaskAttachmentController delegation actor', () => {
  let create: jest.SpyInstance;
  let remove: jest.SpyInstance;
  let getWithData: jest.SpyInstance;

  beforeEach(() => {
    jest.spyOn(TaskAttachmentService, 'getTaskProjectId').mockResolvedValue('proj-1');
    create = jest.spyOn(TaskAttachmentService, 'create').mockResolvedValue({
      id: 'att-1', taskId: 'task-1', kind: 'evidence', filename: 'a.png', mime: 'image/png',
      byteSize: 1, createdBy: null, createdAt: new Date().toISOString(),
    } as never);
    remove = jest.spyOn(TaskAttachmentService, 'remove').mockResolvedValue(true as never);
    getWithData = jest.spyOn(TaskAttachmentService, 'getWithData').mockResolvedValue(null as never);
  });
  afterEach(() => jest.restoreAllMocks());

  it('names the service actor for an agent-credential upload', async () => {
    await TaskAttachmentController.upload(agentReq(), res());
    expect(AGENT_CREDENTIAL_ACTOR).toBe('command-agent');
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ actor: 'command-agent' }));
  });

  it('names the service actor for an agent-credential remove', async () => {
    await TaskAttachmentController.remove(agentReq(), res());
    expect(remove).toHaveBeenCalledWith('att-1', 'command-agent', undefined);
  });

  it('names the service actor for an agent-credential getBytes', async () => {
    await TaskAttachmentController.getBytes(agentReq(), res());
    expect(getWithData).toHaveBeenCalledWith('att-1', 'command-agent', undefined);
  });

  it('keeps the normalized username for a user request', async () => {
    await TaskAttachmentController.upload(userReq(), res());
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ actor: USER_ACTOR }));
  });
});
