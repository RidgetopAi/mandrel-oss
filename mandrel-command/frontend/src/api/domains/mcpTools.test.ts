/**
 * mcpTools domain — the one funnel for the browser's MCP calls, on the shared `http`.
 * `http` is spied, so no network is touched.
 */
import { mcpToolsApi } from './mcpTools';
import { api } from '..';
import { http } from '../request';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('mcpToolsApi', () => {
  test('is registered as api.mcpTools', () => {
    expect(api.mcpTools).toBe(mcpToolsApi);
  });

  test("ping('x') POSTs { arguments: { message } } to /mcp/tools/mandrel_ping", async () => {
    const result = { content: [{ type: 'text', text: 'pong' }] };
    const spy = vi.spyOn(http, 'post').mockResolvedValue({ success: true, result } as never);
    const out = await api.mcpTools.ping('x');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toBe('/mcp/tools/mandrel_ping');
    expect(spy.mock.calls[0][1]).toEqual({ arguments: { message: 'x' } });
    expect(out).toEqual(result);
  });

  test('callTool falls back to `data` when `result` is absent', async () => {
    vi.spyOn(http, 'post').mockResolvedValue({ success: true, data: { ok: 1 } } as never);
    await expect(mcpToolsApi.callTool('project_current')).resolves.toEqual({ ok: 1 });
  });

  test('callTool throws when the response has neither result nor data', async () => {
    vi.spyOn(http, 'post').mockResolvedValue({ success: true } as never);
    await expect(mcpToolsApi.callTool('project_current')).rejects.toThrow();
  });

  test('callTool surfaces the server error text when there is no payload', async () => {
    vi.spyOn(http, 'post').mockResolvedValue({ success: false, error: 'boom' } as never);
    await expect(mcpToolsApi.callTool('project_current')).rejects.toThrow('boom');
  });
});
