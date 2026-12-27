/**
 * testCallContext — a CallContext for tests. Lives under tests/ so production cannot import
 * it (layering rule mcp-source-not-from-tests). It goes through the real `fromTransport`
 * builder; there is no cast, so the brand stays unforgeable.
 */
import { fromTransport, type CallContext, type TransportFacts } from '../../identity/callContext.js';
import type { Principal } from '../../identity/resolvePrincipal.js';

export const TEST_PRINCIPAL_ID = '00000000-0000-4000-8000-000000000001';

export const TEST_RESOLVED_PRINCIPAL: Principal = {
  status: 'resolved',
  id: TEST_PRINCIPAL_ID,
  kind: 'human',
  handle: 'test-principal',
  role: 'admin',
};

export function testCallContext(
  overrides: Partial<TransportFacts> = {},
  principal: Principal = TEST_RESOLVED_PRINCIPAL
): CallContext {
  return fromTransport(
    {
      requestId: 'req-test',
      entry: 'mcp',
      credential: { kind: 'static' },
      actor: 'test-actor',
      ...overrides,
    },
    principal
  );
}
