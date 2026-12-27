/**
 * mcpTools domain — the Command backend's relay to mcp-server tools
 * (`POST /api/mcp/tools/<tool>`), on the ONE shared client.
 *
 * `callTool` is the single funnel for every MCP call the browser makes, which is
 * what api/mandrelApiClient.identity.test.ts anchors on: the browser makes only MCP
 * READS, so no wrapper here may name a write or scope-switch op.
 */
import { http } from '../request';

export interface McpToolResult {
  content: Array<{ type: string; text: string }>;
}

interface McpToolEnvelope<T> {
  success?: boolean;
  result?: T;
  // Older/V2 responses carried the payload under `data`.
  data?: T;
  error?: string;
}

export const mcpToolsApi = {
  /** POST /api/mcp/tools/<toolName> with `{ arguments }`; returns `result ?? data`. */
  async callTool<T = McpToolResult>(
    toolName: string,
    args: Record<string, unknown> = {}
  ): Promise<T> {
    const body = await http.post<McpToolEnvelope<T>>(`/mcp/tools/${toolName}`, {
      arguments: args,
    });
    const payload = body?.result ?? body?.data;
    if (payload === undefined || payload === null) {
      throw new Error(body?.error || `MCP tool ${toolName} returned no result`);
    }
    return payload;
  },

  /** mandrel_ping — the availability check. */
  async ping(message?: string): Promise<McpToolResult> {
    return mcpToolsApi.callTool('mandrel_ping', message ? { message } : {});
  },
};

export type McpToolsApi = typeof mcpToolsApi;
