/**
 * The uuid rule is declared once, in @mandrel/contracts. The mcp-server's utils/uuid binds
 * to that declaration (never a second literal) and the rule itself is pinned here.
 */
import { describe, it, expect } from 'vitest';
import * as contracts from '@mandrel/contracts';
import { UUID_REGEX, isValidUuid } from '../utils/uuid.js';

describe('utils/uuid binds to the contracts uuid rule', () => {
  it('re-exports the very contracts objects', () => {
    expect(UUID_REGEX).toBe(contracts.UUID_REGEX);
    expect(isValidUuid).toBe(contracts.isValidUuid);
  });

  it('pins the literal pattern: loose 8-4-4-4-12 hex, case-insensitive, no version/variant check', () => {
    expect(UUID_REGEX.source).toBe(
      '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
    );
    expect(UUID_REGEX.flags).toBe('i');
  });

  it('accepts what Postgres accepts, in either case', () => {
    const v4 = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    expect(isValidUuid(v4)).toBe(true);
    expect(isValidUuid(v4.toUpperCase())).toBe(true);
    expect(isValidUuid('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')).toBe(true);
    expect(isValidUuid('12345678-1234-1234-1234-123456789012')).toBe(true);
    expect(isValidUuid('00000000-0000-0000-0000-000000000000')).toBe(true);
  });

  it('rejects everything else', () => {
    const v4 = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    expect(isValidUuid('')).toBe(false);
    expect(isValidUuid('not-a-uuid')).toBe(false);
    expect(isValidUuid(`${v4}x`)).toBe(false);
    expect(isValidUuid(` ${v4}`)).toBe(false);
    expect(isValidUuid(42)).toBe(false);
    expect(isValidUuid(null)).toBe(false);
    expect(isValidUuid(undefined)).toBe(false);
    expect(isValidUuid({})).toBe(false);
  });
});
