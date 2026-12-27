/**
 * Log retention (W0.1-B): rotated logger files are gzip-compressed and kept by AGE, then by a
 * byte ceiling — never by a file count. Temp dir + injected clock; nothing waits for real days.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { gunzipSync } from 'zlib';
import { rotateAndPrune, pruneRotatedLogs } from '../utils/logRetention.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);
const BASE = 'aidis-mcp';
const EXT = '.log';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logret-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Create a rotated-name file `ageMs` old relative to NOW. */
function rotated(tag: number, ageMs: number, bytes = 10): string {
  const name = `${BASE}.20260101T0000000${String(tag).padStart(2, '0')}Z${EXT}.gz`;
  const p = path.join(dir, name);
  fs.writeFileSync(p, Buffer.alloc(bytes, 1));
  const t = new Date(NOW - ageMs);
  fs.utimesSync(p, t, t);
  return name;
}
const ls = () => fs.readdirSync(dir).sort();
const policy = (over = {}) => ({ retentionDays: 7, maxBytes: 1024 * 1024, now: NOW, ...over });

describe('rotation', () => {
  it('writes a .gz that gunzips to the original bytes and removes the active file', () => {
    const active = path.join(dir, `${BASE}${EXT}`);
    const original = Buffer.from('{"level":"info","message":"héllo"}\n'.repeat(500));
    fs.writeFileSync(active, original);
    rotateAndPrune(active, policy());
    expect(fs.existsSync(active)).toBe(false);
    const files = ls();
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^aidis-mcp\.\d{8}T\d{9}Z\.log\.gz$/);
    expect(gunzipSync(fs.readFileSync(path.join(dir, files[0]))).equals(original)).toBe(true);
  });

  it('two rotations in the same millisecond do not collide', () => {
    const active = path.join(dir, `${BASE}${EXT}`);
    fs.writeFileSync(active, 'a\n');
    rotateAndPrune(active, policy());
    fs.writeFileSync(active, 'b\n');
    rotateAndPrune(active, policy());
    expect(ls()).toHaveLength(2);
  });

  it('does nothing when the active file is absent', () => {
    expect(() => rotateAndPrune(path.join(dir, `${BASE}${EXT}`), policy())).not.toThrow();
    expect(ls()).toEqual([]);
  });
});

describe('age retention', () => {
  it('removes a rotated file older than the retention days and keeps a younger one', () => {
    const old = rotated(1, 8 * DAY);
    const young = rotated(2, 6 * DAY);
    pruneRotatedLogs(dir, BASE, EXT, policy());
    expect(ls()).toEqual([young]);
    expect(ls()).not.toContain(old);
  });

  it('keeps all of more than 10 rotations inside the window', () => {
    const names = Array.from({ length: 25 }, (_, i) => rotated(i, (i % 6) * DAY + 1000));
    pruneRotatedLogs(dir, BASE, EXT, policy());
    expect(ls()).toEqual([...names].sort());
  });

  it('honours the configured number of days', () => {
    rotated(1, 2 * DAY);
    pruneRotatedLogs(dir, BASE, EXT, policy({ retentionDays: 1 }));
    expect(ls()).toEqual([]);
  });
});

describe('byte ceiling', () => {
  it('deletes the oldest rotated files first when over the ceiling', () => {
    const oldest = rotated(1, 3 * DAY, 100);
    const middle = rotated(2, 2 * DAY, 100);
    const newest = rotated(3, 1 * DAY, 100);
    pruneRotatedLogs(dir, BASE, EXT, policy({ maxBytes: 250 }));
    expect(ls()).toEqual([middle, newest].sort());
    expect(ls()).not.toContain(oldest);
    pruneRotatedLogs(dir, BASE, EXT, policy({ maxBytes: 100 }));
    expect(ls()).toEqual([newest]);
  });
});

describe('what survives', () => {
  it('never deletes the active file or a foreign file, however old or large', () => {
    const active = path.join(dir, `${BASE}${EXT}`);
    const other = path.join(dir, 'other.txt');
    fs.writeFileSync(active, Buffer.alloc(500));
    fs.writeFileSync(other, Buffer.alloc(500));
    const ancient = new Date(NOW - 400 * DAY);
    fs.utimesSync(active, ancient, ancient);
    fs.utimesSync(other, ancient, ancient);
    const old = rotated(1, 30 * DAY, 100);
    pruneRotatedLogs(dir, BASE, EXT, policy({ maxBytes: 0 }));
    expect(ls()).toEqual([`${BASE}${EXT}`, 'other.txt']);
    expect(ls()).not.toContain(old);
  });

  it('does not match look-alike names', () => {
    const odd = ['aidis-mcp.log.gz', 'aidis-mcp.x.log', 'xaidis-mcp.1.log', 'aidis-mcp.1.log.bak'];
    for (const n of odd) {
      const p = path.join(dir, n);
      fs.writeFileSync(p, 'x');
      const t = new Date(NOW - 99 * DAY);
      fs.utimesSync(p, t, t);
    }
    pruneRotatedLogs(dir, BASE, EXT, policy());
    expect(ls()).toEqual([...odd].sort());
  });
});

describe('degenerate directories', () => {
  it('an empty directory does not throw', () => {
    expect(() => pruneRotatedLogs(dir, BASE, EXT, policy())).not.toThrow();
  });
  it('an absent directory does not throw', () => {
    expect(() => pruneRotatedLogs(path.join(dir, 'nope'), BASE, EXT, policy())).not.toThrow();
    expect(() => rotateAndPrune(path.join(dir, 'nope', `${BASE}${EXT}`), policy())).not.toThrow();
  });
});

describe('rotation prunes in the same step', () => {
  it('a rotation removes an expired rotated file and keeps the fresh gz', () => {
    const old = rotated(1, 9 * DAY);
    const active = path.join(dir, `${BASE}${EXT}`);
    fs.writeFileSync(active, 'line\n');
    rotateAndPrune(active, policy());
    expect(ls()).not.toContain(old);
    expect(ls()).toHaveLength(1);
  });
});
