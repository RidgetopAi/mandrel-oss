/**
 * Declaration contract for MANDREL_SESSION_RESOLVER_MODE (an earlier task — the lesson:
 * an undeclared knob is a silent no-op). A tenant env file can only switch the resolver mode
 * if the compose file's mcp-server service passes it through. Reads the repo-root compose YAML
 * as TEXT (no container tooling) and pins:
 *   - the mcp-server service environment forwards MANDREL_SESSION_RESOLVER_MODE from the env
 *     file (`${MANDREL_SESSION_RESOLVER_MODE:-<default>}`), and the default is UNCHANGED (legacy);
 *   - the code accepts the value a tenant would set ('connection');
 *   - the root .env.example declares the knob.
 */
import { describe, test, expect } from 'vitest';
import { serviceEnv, readRepoFile } from './helpers/composeEnv.js';
import { RESOLVER_MODES } from '../config/sessionConfig.js';

const KEY = 'MANDREL_SESSION_RESOLVER_MODE';

describe('compose passthrough of MANDREL_SESSION_RESOLVER_MODE', () => {
  test('mcp-server service forwards the knob from the env file, default unchanged (legacy)', () => {
    const env = serviceEnv('docker-compose.yml', 'mcp-server');
    expect(env[KEY]).toBe('${MANDREL_SESSION_RESOLVER_MODE:-legacy}');
  });

  test("'connection' is an accepted mode (a tenant env file setting it is not a silent fallback)", () => {
    expect(RESOLVER_MODES).toContain('connection');
    expect(RESOLVER_MODES).toContain('actor');
    expect(RESOLVER_MODES).toContain('legacy');
  });

  test('root .env.example declares the knob', () => {
    expect(readRepoFile('.env.example')).toMatch(new RegExp(`^${KEY}=`, 'm'));
  });
});
