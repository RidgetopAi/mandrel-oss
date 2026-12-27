import { describe, it, expect, vi, afterEach } from 'vitest';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { Logger } from '../utils/logger.js';

/**
 * W0.1-C. With MANDREL_LOG_FORMAT=json the console line carries `request.args`,
 * so sanitizeArgs must redact sensitive keys at ANY depth (objects and arrays) and must not
 * mutate the caller's object.
 */
describe('logRequest redaction (json console format)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function capture(args: unknown): string[] {
    vi.stubEnv('MANDREL_LOG_FORMAT', 'json');
    const lines: string[] = [];
    const sink = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
    vi.spyOn(console, 'log').mockImplementation(sink);
    vi.spyOn(console, 'info').mockImplementation(sink);
    vi.spyOn(console, 'warn').mockImplementation(sink);
    vi.spyOn(console, 'error').mockImplementation(sink);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logsan-'));
    const log = new Logger({ logDir: dir, enableFile: false, enableConsole: true, enableRequestLogging: true, level: 'info' });
    log.logRequest('some_tool', args);
    fs.rmSync(dir, { recursive: true, force: true });
    return lines;
  }

  it('redacts nested and array-held secrets, keeps other values, leaves the caller object untouched', () => {
    const args = { a: { apiToken: 'S1' }, list: [{ password: 'S2' }], keep: 'k' };
    const before = JSON.stringify(args);
    const lines = capture(args);
    expect(lines.length).toBeGreaterThan(0);
    const line = lines.join('\n');
    expect(line).not.toContain('S1');
    expect(line).not.toContain('S2');
    const parsed = JSON.parse(lines[lines.length - 1]);
    expect(parsed.request.args.keep).toBe('k');
    expect(parsed.request.args.a.apiToken).toBe('[REDACTED]');
    expect(parsed.request.args.list[0].password).toBe('[REDACTED]');
    expect(JSON.stringify(args)).toBe(before);
    expect(args.a.apiToken).toBe('S1');
    expect(args.list[0].password).toBe('S2');
  });

  it('survives a circular structure without throwing and still redacts', () => {
    const args: any = { outer: { secretValue: 'S3' } };
    args.self = args;
    const lines = capture(args);
    expect(lines.join('\n')).not.toContain('S3');
    expect(() => JSON.parse(lines[lines.length - 1])).not.toThrow();
  });
});
