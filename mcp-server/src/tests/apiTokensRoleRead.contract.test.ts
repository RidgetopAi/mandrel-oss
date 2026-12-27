/** Migration 134 widens api_tokens_role_check to admit `read`; any other role is still refused. */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { db } from '../config/database.js';
import { hashApiToken } from '../services/apiTokenAuth.js';

const OWNER = '7e3c5a10-0000-4000-8000-0000000000b2';
const insert = (role: string) =>
  db.query(`INSERT INTO api_tokens (user_id, name, token_hash, display_prefix, role) VALUES ($1, $2, $3, 'mdl_sc', $4)`,
    [OWNER, `schema-${role}-${Date.now()}`, hashApiToken(`mdl_schema-${role}-${Date.now()}-${Math.random()}`), role]);

beforeAll(async () => {
  await db.query(`INSERT INTO principals (id, username, email, password_hash, role, is_active)
    VALUES ($1, 'ro-schema-owner', 'ro-schema@example.test', 'x', 'admin', true) ON CONFLICT (id) DO NOTHING`, [OWNER]);
});
afterAll(async () => {
  await db.query('DELETE FROM api_tokens WHERE user_id = $1', [OWNER]);
  await db.query('DELETE FROM principals WHERE id = $1', [OWNER]);
});

describe('api_tokens_role_check', () => {
  test.each(['full', 'worker', 'critic', 'read'])('admits %s', async (role) => {
    await expect(insert(role)).resolves.toBeDefined();
  });
  test('refuses a role outside the set, naming the constraint', async () => {
    const err: any = await insert('superuser').then(() => null, (e) => e);
    expect(err, 'the INSERT was accepted').toBeTruthy();
    expect(err.code).toBe('23514');
    expect(err.constraint).toBe('api_tokens_role_check');
  });
});
