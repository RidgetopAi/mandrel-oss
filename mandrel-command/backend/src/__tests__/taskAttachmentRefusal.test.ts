/**
 * An mcp-server attachment-op refusal reaches the operator with its real status and message.
 *
 * Drives TaskAttachmentController.upload against a stub HTTP mcp-server (the same harness shape as
 * mcpService.contract.test.ts). Only the task-project lookup (a Postgres read) is faked; the whole
 * McpService → readAttachmentAnswer → controller path is real.
 */
const mockPoolQuery = jest.fn();
jest.mock('../database/connection', () => ({
  db: { query: (...args: any[]) => mockPoolQuery(...args) },
}));

import http from 'http';
import { TaskAttachmentController } from '../controllers/taskAttachment';

const TARGET_VARS = ['MANDREL_MCP_URL', 'AIDIS_MCP_URL', 'MANDREL_MCP_PORT', 'AIDIS_MCP_PORT', 'AIDIS_MCP_HOST_PORT'] as const;
const REFUSAL_TEXT = "Action 'attachment_put' rejected: no actor could be derived";

describe('TaskAttachmentController — mcp-server attachment refusals', () => { // db-gate-exempt: stub HTTP mcp-server; the only pool call is mocked, no Postgres connection
  let server: http.Server;
  let answer: { status: number; body: unknown };
  const original: Partial<Record<(typeof TARGET_VARS)[number], string | undefined>> = {};

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(answer.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(answer.body));
      });
    });
    await new Promise<void>((r) => server.listen(0, () => r()));
    const addr = server.address();
    if (!addr || typeof addr !== 'object') throw new Error('no stub port');
    for (const v of TARGET_VARS) {
      original[v] = process.env[v];
      delete process.env[v];
    }
    process.env.MANDREL_MCP_URL = `http://localhost:${addr.port}`;
  });

  afterAll(async () => {
    for (const v of TARGET_VARS) {
      if (original[v] === undefined) delete process.env[v];
      else process.env[v] = original[v];
    }
    await new Promise<void>((r) => server.close(() => r()));
  });

  beforeEach(() => {
    mockPoolQuery.mockReset();
    mockPoolQuery.mockResolvedValue({ rows: [{ project_id: 'p-1' }] });
  });

  const refusalEnvelope = {
    success: false,
    result: {
      content: [{ type: 'text', text: `❌ Error: ${REFUSAL_TEXT}` }],
      isError: true,
      structuredContent: { ok: false },
    },
  };
  const codeEnvelope = (code: string) => ({
    success: true,
    result: { content: [{ type: 'text', text: code }], structuredContent: { ok: false, code } },
  });

  async function upload(): Promise<{ status: number; body: any }> {
    const out: { status: number; body: any } = { status: 0, body: undefined };
    const res: any = {
      status(code: number) { out.status = code; return res; },
      json(b: unknown) { out.body = b; return res; },
      set() { return res; },
      send() { return res; },
    };
    const req: any = {
      params: { id: 'task-1' },
      body: { kind: 'before' },
      user: { username: 'operator' },
      file: { originalname: 'a.png', mimetype: 'image/png', size: 3, buffer: Buffer.from([1, 2, 3]) },
    };
    await TaskAttachmentController.upload(req, res);
    return out;
  }

  it('answers 403 with the server message when the refusal came at HTTP 403', async () => {
    answer = { status: 403, body: refusalEnvelope };
    const out = await upload();
    expect(out.status).toBe(403);
    expect(out.body.error).toContain('no actor could be derived');
    expect(out.body.error).toBe(REFUSAL_TEXT);
  });

  it('answers 502 with the server message when the same refusal came at HTTP 200', async () => {
    answer = { status: 200, body: refusalEnvelope };
    const out = await upload();
    expect(out.status).toBe(502);
    expect(out.body.error).toBe(REFUSAL_TEXT);
  });

  it.each([
    ['ATTACHMENT_TOO_LARGE', 413],
    ['ATTACHMENT_TYPE_REJECTED', 415],
    ['ATTACHMENT_TASK_NOT_FOUND', 404],
  ])('keeps %s at %i', async (code, status) => {
    answer = { status: 200, body: codeEnvelope(code) };
    const out = await upload();
    expect(out.status).toBe(status);
  });
});
