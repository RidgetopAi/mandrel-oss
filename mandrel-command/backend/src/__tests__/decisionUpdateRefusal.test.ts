/**
 * PUT /api/decisions/:id must answer a decision_update REFUSAL as a 400 carrying the
 * server's reason — not 200 "Decision updated successfully". The refusal arrives in band
 * (HTTP 200, isError result), so this drives the real controller through the REAL McpService
 * against a stub HTTP server; nothing about the envelope is mocked at the service seam.
 */
import http from 'http';
import type { Request, Response } from 'express';
import type { AddressInfo } from 'net';
import { DecisionController } from '../controllers/decision';
import { attachResolvedScope, TEST_PROJECT_A } from './helpers/projectScope';

const ID = '1365aade-4fb3-4964-b177-28aa84a3e3e9';
const REASON = '[DECISION_SUPERSEDED_NEEDS_REPLACEMENT] name the replacement decision';
const ENV_KEYS = [
  'MANDREL_MCP_URL',
  'AIDIS_MCP_URL',
  'MANDREL_MCP_PORT',
  'AIDIS_MCP_PORT',
  'AIDIS_MCP_HOST_PORT',
] as const;

type Stub = { status: number; body: string };

type MockRes = {
  statusCode: number;
  body: { success?: boolean; message?: string } | undefined;
  status: jest.Mock;
  json: jest.Mock;
};

function mockRes(): MockRes {
  const res = { statusCode: 200, body: undefined } as MockRes;
  res.status = jest.fn((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json = jest.fn((payload: MockRes["body"]) => {
    res.body = payload;
    return res;
  });
  return res;
}

const makeReq = () =>
  attachResolvedScope({
    headers: { 'x-project-id': TEST_PROJECT_A },
    query: {},
    params: { id: ID },
    body: { status: 'superseded' },
  }) as unknown as Request;

describe('PUT /api/decisions/:id — decision_update refusal', () => {
  const saved: Record<string, string | undefined> = {};
  let server: http.Server;
  let stub: Stub;

  beforeAll(async () => {
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.statusCode = stub.status;
        res.setHeader('Content-Type', 'application/json');
        res.end(stub.body);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    process.env.MANDREL_MCP_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('answers an in-band refusal as 400 with the server reason (no error prefix)', async () => {
    stub = {
      status: 200,
      body: JSON.stringify({
        success: false,
        result: {
          content: [{ type: 'text', text: `❌ Error: ${REASON}` }],
          isError: true,
          structuredContent: { ok: false },
        },
      }),
    };
    const res = mockRes();
    await DecisionController.updateDecision(makeReq(), res as unknown as Response);
    expect(res.statusCode).toBe(400);
    expect(res.body?.success).toBe(false);
    expect(res.body?.message).toBe(REASON);
  });

  it('keeps 500 for a transport failure (502, non-JSON body)', async () => {
    stub = { status: 502, body: '<html>Bad Gateway</html>' };
    const res = mockRes();
    await DecisionController.updateDecision(makeReq(), res as unknown as Response);
    expect(res.statusCode).toBe(500);
    expect(res.body?.success).toBe(false);
  });

  it('answers a success envelope as 200 success', async () => {
    stub = {
      status: 200,
      body: JSON.stringify({
        success: true,
        result: {
          content: [{ type: 'text', text: 'ok' }],
          data: { ok: true, decisionId: ID },
        },
      }),
    };
    const res = mockRes();
    await DecisionController.updateDecision(makeReq(), res as unknown as Response);
    expect(res.statusCode).toBe(200);
    expect(res.body?.success).toBe(true);
  });
});
