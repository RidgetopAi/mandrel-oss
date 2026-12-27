import { DASHBOARD_USERNAME_RULES } from '@mandrel/contracts';
import { DASHBOARD_AUTH_CONFIG } from '../config/dashboardAuth';
import { USERNAME_RULES } from '../services/user';

describe('dashboard auth wire contract (Command backend side)', () => {
  it('calls the mcp-server internal sign-in at the literal path it serves', () => {
    expect(DASHBOARD_AUTH_CONFIG.signInPath).toBe('/internal/dashboard-auth/sign-in');
  });

  it('names the instance principal role literally', () => {
    expect(DASHBOARD_AUTH_CONFIG.serviceRole).toBe('service');
  });

  it('validates usernames with the contracts rule itself, not a copy', () => {
    expect(USERNAME_RULES).toBe(DASHBOARD_USERNAME_RULES);
    expect(USERNAME_RULES.minLength).toBe(3);
    expect(USERNAME_RULES.maxLength).toBe(32);
    expect(USERNAME_RULES.pattern.source).toBe('^[A-Za-z0-9._-]+$');
  });
});
