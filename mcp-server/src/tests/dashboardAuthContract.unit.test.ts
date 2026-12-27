import { describe, it, expect } from 'vitest';
import { DASHBOARD_USERNAME_RULES } from '@mandrel/contracts';
import { DASHBOARD_AUTH_CONFIG } from '../config/dashboardAuthConfig.js';
import { DASHBOARD_USERNAME_RULE, usernameBaseFor } from '../services/dashboardOwner.js';

describe('dashboard auth wire contract (mcp-server side)', () => {
  it('serves the internal sign-in at the literal path the Command backend calls', () => {
    expect(DASHBOARD_AUTH_CONFIG.signInPath).toBe('/internal/dashboard-auth/sign-in');
  });

  it('names the instance principal role literally', () => {
    expect(DASHBOARD_AUTH_CONFIG.serviceRole).toBe('service');
  });

  describe('dashboard username rule', () => {
    it('declares the literal bounds and alphabet in @mandrel/contracts', () => {
      expect(DASHBOARD_USERNAME_RULES.minLength).toBe(3);
      expect(DASHBOARD_USERNAME_RULES.maxLength).toBe(32);
      expect(DASHBOARD_USERNAME_RULES.pattern.source).toBe('^[A-Za-z0-9._-]+$');
    });

    it('builds the provisioning rule from the contracts rule', () => {
      expect(DASHBOARD_USERNAME_RULE.minLength).toBe(DASHBOARD_USERNAME_RULES.minLength);
      expect(DASHBOARD_USERNAME_RULE.maxLength).toBe(DASHBOARD_USERNAME_RULES.maxLength);
      expect(DASHBOARD_USERNAME_RULE.disallowed.source).toBe(`[^${DASHBOARD_USERNAME_RULES.charClass}]+`);
      expect(DASHBOARD_USERNAME_RULE.disallowed.flags).toBe('g');
    });

    it.each([
      ['jane.doe+tag@example.test', 'jane.doe-tag'],
      ['a@example.test', 'a-user'],
      ['..@example.test', 'owner-user'],
      ['Zoë Ünïcode@example.test', 'Zo-n-code'],
      [`${'x'.repeat(40)}@example.test`, 'x'.repeat(32)],
    ])('usernameBaseFor(%s) -> %s, inside the contracts rule', (email, expected) => {
      const handle = usernameBaseFor(email);
      expect(handle).toBe(expected);
      expect(handle.length).toBeGreaterThanOrEqual(DASHBOARD_USERNAME_RULES.minLength);
      expect(handle.length).toBeLessThanOrEqual(DASHBOARD_USERNAME_RULES.maxLength);
      expect(DASHBOARD_USERNAME_RULES.pattern.test(handle)).toBe(true);
    });
  });
});
