/**
 * Rotated-log retention for the mcp-server file logger (W0.1-B).
 *
 * Rotation compresses the full active file into `<base>.<UTC stamp>[-n]<ext>.gz`, then prunes
 * by AGE (mtime older than `retentionDays`) and then by a BYTE CEILING (oldest first). Only
 * files whose name matches the logger's own rotated-name pattern are ever deleted: the active
 * file and any foreign file in the same directory are never candidates.
 *
 * The clock is injected (`now`) so the policy is testable without waiting days.
 */
import * as fs from 'fs';
import * as path from 'path';
import { gzipSync } from 'zlib';

const DAY_MS = 24 * 60 * 60 * 1000;
const MB = 1024 * 1024;

export interface RetentionPolicy {
  retentionDays: number;
  maxBytes: number;
  /** Epoch ms "now"; defaults to Date.now(). */
  now?: number;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The exact name pattern of a rotated file this logger produced (gzip form, plus the legacy `<base>.<n><ext>`). */
export function rotatedNamePattern(baseName: string, ext: string): RegExp {
  return new RegExp(
    `^${escapeRe(baseName)}\\.(?:\\d{8}T\\d{9}Z(?:-\\d+)?${escapeRe(ext)}\\.gz|\\d+${escapeRe(ext)})$`
  );
}

export function megabytesToBytes(mb: number): number {
  return mb * MB;
}

/**
 * Delete rotated files older than the window, then the oldest until the total is within the ceiling.
 * Returns the deleted file names. A missing/empty directory is a no-op.
 */
export function pruneRotatedLogs(
  dir: string,
  baseName: string,
  ext: string,
  policy: RetentionPolicy
): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const re = rotatedNamePattern(baseName, ext);
  const now = policy.now ?? Date.now();
  const cutoff = now - policy.retentionDays * DAY_MS;
  const deleted: string[] = [];

  let files: { name: string; full: string; mtime: number; size: number }[] = [];
  for (const name of names) {
    if (!re.test(name)) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      files.push({ name, full, mtime: st.mtimeMs, size: st.size });
    } catch {
      // vanished between readdir and stat
    }
  }

  const remove = (f: { name: string; full: string }): boolean => {
    try {
      fs.unlinkSync(f.full);
      deleted.push(f.name);
      return true;
    } catch {
      return false;
    }
  };

  files = files.filter((f) => !(f.mtime < cutoff && remove(f)));

  files.sort((a, b) => a.mtime - b.mtime || (a.name < b.name ? -1 : 1));
  let total = files.reduce((n, f) => n + f.size, 0);
  for (const f of files) {
    if (total <= policy.maxBytes) break;
    if (remove(f)) total -= f.size;
  }
  return deleted;
}

function stamp(now: number): string {
  // 20260101T123456789Z
  return new Date(now).toISOString().replace(/[-:]/g, '').replace('.', '');
}

/**
 * Rotate the active file: gzip it to a timestamped name, remove the original, then prune.
 * No-op when the active file is absent.
 */
export function rotateAndPrune(activePath: string, policy: RetentionPolicy): void {
  if (!fs.existsSync(activePath)) return;
  const dir = path.dirname(activePath);
  const ext = path.extname(activePath);
  const baseName = path.basename(activePath, ext);
  const now = policy.now ?? Date.now();

  const gz = gzipSync(fs.readFileSync(activePath));
  let target = path.join(dir, `${baseName}.${stamp(now)}${ext}.gz`);
  for (let n = 1; fs.existsSync(target); n++) {
    target = path.join(dir, `${baseName}.${stamp(now)}-${n}${ext}.gz`);
  }
  fs.writeFileSync(target, gz);
  fs.utimesSync(target, new Date(now), new Date(now));
  fs.unlinkSync(activePath);

  pruneRotatedLogs(dir, baseName, ext, policy);
}
