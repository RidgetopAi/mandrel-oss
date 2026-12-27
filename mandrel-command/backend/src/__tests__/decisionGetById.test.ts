/**
 * GET /api/decisions/:id looks the decision up with the by-id tool
 * (`decision_get`), NOT `decision_search` with an `id:<uuid>` query (search has no key:value
 * parser, so that ran a semantic search for the literal text and 404'd real decisions).
 * McpService.callTool is the single proxy seam; no DB / MCP needed.
 */
import { DecisionController } from '../controllers/decision';
import { McpService } from '../services/mcp';
import { attachResolvedScope, TEST_PROJECT_A } from './helpers/projectScope';

const ID = '1365aade-4fb3-4964-b177-28aa84a3e3e9';

function mockRes() {
  const res: any = {};
  res.statusCode = 200;
  res.body = undefined;
  res.status = jest.fn((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json = jest.fn((payload: unknown) => {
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
  }) as any;

describe('GET /api/decisions/:id — by-id lookup', () => {
  afterEach(() => jest.restoreAllMocks());

  it('calls decision_get (never decision_search / id: query) with the resolved projectId', async () => {
    const spy = jest.spyOn(McpService, 'callTool').mockResolvedValue({
      success: true,
      data: {
        found: true,
        decision: { id: ID, title: 'T', alternatives: [{ name: 'A', reasonRejected: 'r' }] },
      },
    });
    const res = mockRes();

    await DecisionController.getDecision(makeReq(), res);

    expect(spy.mock.calls.some(([tool]) => tool === 'decision_search')).toBe(false);
    const call = spy.mock.calls.find(([tool]) => tool === 'decision_get');
    expect(call).toBeDefined();
    expect(call![1]).toEqual({ decisionId: ID, projectId: TEST_PROJECT_A });
    expect(JSON.stringify(call![1])).not.toContain('id:');

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.id).toBe(ID);
    // Same `data` shape search carried: `alternatives` is a list of NAMES.
    expect(res.body.data.alternatives).toEqual(['A']);
  });

  it('returns 404 when the tool reports not found', async () => {
    jest.spyOn(McpService, 'callTool').mockResolvedValue({
      success: true,
      data: { found: false, decisionId: ID },
    });
    const res = mockRes();

    await DecisionController.getDecision(makeReq(), res);

    expect(res.statusCode).toBe(404);
    expect(res.body.success).toBe(false);
  });

  it('returns 500 (not 404) when the tool call itself fails', async () => {
    jest.spyOn(McpService, 'callTool').mockResolvedValue({ success: false, error: 'boom' });
    const res = mockRes();

    await DecisionController.getDecision(makeReq(), res);

    expect(res.statusCode).toBe(500);
  });
});
