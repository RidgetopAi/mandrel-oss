import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { API_TOKEN_CONFIG, API_TOKEN_GOLDEN_VECTOR } from '../config/apiTokenConfig.js';

describe('API token contract (mcp-server verifier side)', () => {
  it('carries the literal prefix, role list and default role the minter uses', () => {
    expect(API_TOKEN_CONFIG.prefix).toBe('mdl_');
    expect([...API_TOKEN_CONFIG.roles]).toEqual(['full', 'worker', 'critic', 'read']);
    expect(API_TOKEN_CONFIG.defaultRole).toBe('full');
  });

  it('pins the digest rule: sha256 hex of the whole plaintext equals the golden vector', () => {
    const digest = createHash('sha256').update(API_TOKEN_GOLDEN_VECTOR.plaintext).digest('hex');
    expect(digest).toBe(API_TOKEN_GOLDEN_VECTOR.sha256Hex);
  });
});
