import { describe, it, expect } from 'vitest';
import { summarizeRejectedMcpPost } from '../server/mcpRejectSummary.js';
import {
  MCP_REJECT_LOG_MAX_MESSAGES,
  MCP_REJECT_LOG_MAX_METHOD_CHARS,
  MCP_REJECT_LOG_MAX_USER_AGENT_CHARS,
} from '../config/mcpRejectLogConfig.js';

describe('summarizeRejectedMcpPost', () => {
  it('single request with clientInfo', () => {
    const body = { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { clientInfo: { name: 'antigravity', version: '1.0' } } };
    expect(summarizeRejectedMcpPost(body, 'Go-http-client/1.1')).toBe(
      'messages=1 [tools/call request] ua="Go-http-client/1.1" client="antigravity/1.0"'
    );
  });

  it('batch: no id is a notification, id null is a request; no clientInfo is none', () => {
    const body = [
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: null, method: 'tools/list' },
    ];
    expect(summarizeRejectedMcpPost(body, 'ua')).toBe(
      'messages=2 [notifications/initialized notification, tools/list request] ua="ua" client="none"'
    );
  });

  it('cuts a method at its cap', () => {
    const body = { id: 1, method: 'm'.repeat(MCP_REJECT_LOG_MAX_METHOD_CHARS + 10) };
    expect(summarizeRejectedMcpPost(body, 'ua')).toBe(
      `messages=1 [${'m'.repeat(MCP_REJECT_LOG_MAX_METHOD_CHARS)} request] ua="ua" client="none"`
    );
  });

  it('cuts the User-Agent at its cap', () => {
    const out = summarizeRejectedMcpPost({ id: 1, method: 'x' }, 'u'.repeat(MCP_REJECT_LOG_MAX_USER_AGENT_CHARS + 5));
    expect(out).toBe(`messages=1 [x request] ua="${'u'.repeat(MCP_REJECT_LOG_MAX_USER_AGENT_CHARS)}" client="none"`);
  });

  it('counts a batch longer than the message cap', () => {
    const body = Array.from({ length: MCP_REJECT_LOG_MAX_MESSAGES + 3 }, () => ({ method: 'n' }));
    const listed = Array.from({ length: MCP_REJECT_LOG_MAX_MESSAGES }, () => 'n notification');
    expect(summarizeRejectedMcpPost(body, 'ua')).toBe(
      `messages=${MCP_REJECT_LOG_MAX_MESSAGES + 3} [${listed.join(', ')}, +3 more] ua="ua" client="none"`
    );
  });

  it('a non-object body reads as invalid; a missing UA is empty', () => {
    expect(summarizeRejectedMcpPost('garbage', undefined)).toBe('messages=1 [? invalid] ua="" client="none"');
    expect(summarizeRejectedMcpPost(null, 'ua')).toBe('messages=1 [? invalid] ua="ua" client="none"');
  });

  it('replaces a newline in the User-Agent and in client strings', () => {
    const body = { id: 1, method: 'a\nb', params: { clientInfo: { name: 'n\r\nx', version: 'v\u0007' } } };
    expect(summarizeRejectedMcpPost(body, 'evil\nFAKE LOG LINE')).toBe(
      'messages=1 [a?b request] ua="evil?FAKE LOG LINE" client="n??x/v?"'
    );
  });

  it('never echoes params values, ids or other fields', () => {
    const body = { id: 'ID-CANARY', method: 'tools/call', params: { name: 'PARAMS-CANARY', arguments: { k: 'PARAMS-CANARY' } } };
    const out = summarizeRejectedMcpPost(body, 'ua');
    expect(out).not.toContain('CANARY');
  });
});
