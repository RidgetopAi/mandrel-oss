/**
 * Migration checksum manifest (PLAN-v2 W0.3).
 *
 * database/migrations/CHECKSUMS.txt lists one `<sha256>  <filename>` line per migration file
 * (the `sha256sum` format). It is the committed record of what each RELEASED migration said:
 * the manifest unit test fails CI when a listed file's bytes change or a file has no line, and
 * the runner stamps the same hash into _aidis_migrations.checksum and warns at boot on drift.
 *
 * The manifest is NOT a migration: the runner discovers only `*.sql`, and CHECKSUMS.txt is not.
 * Pure module (no DB): shared by the runner, the append script and the unit test.
 */
import { createHash } from 'node:crypto';
import { appendFile, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

/** Manifest filename inside the migrations directory (non-.sql so discovery never runs it). */
export const MIGRATION_MANIFEST_FILE = 'CHECKSUMS.txt';
/** Suffix of a migration file; the runner's discovery uses exactly this. */
export const MIGRATION_FILE_SUFFIX = '.sql';
/** Length of a hex-encoded sha256. */
export const SHA256_HEX_LENGTH = 64;

const MANIFEST_LINE = /^([0-9a-f]{64}) {2}(\S.*)$/;

export function sha256Hex(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Top-level migration filenames in `dir` (non-recursive), sorted by name. */
export async function listMigrationFilenames(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && e.name.endsWith(MIGRATION_FILE_SUFFIX))
    .map((e) => e.name)
    .sort();
}

export async function hashMigrationFile(dir: string, filename: string): Promise<string> {
  return sha256Hex(await readFile(path.join(dir, filename)));
}

export interface ParsedManifest {
  /** filename -> sha256, in file order. */
  entries: Map<string, string>;
  /** Lines that are neither blank nor a valid `<64-hex>  <filename>` entry (1-based numbers). */
  malformed: Array<{ line: number; text: string }>;
  /** Filenames that appear on more than one line. */
  duplicates: string[];
}

export function parseManifest(text: string): ParsedManifest {
  const entries = new Map<string, string>();
  const malformed: ParsedManifest['malformed'] = [];
  const duplicates: string[] = [];
  text.split('\n').forEach((raw, i) => {
    const line = raw.replace(/\r$/, '');
    if (line.trim() === '') return;
    const m = MANIFEST_LINE.exec(line);
    if (!m) {
      malformed.push({ line: i + 1, text: line });
      return;
    }
    if (entries.has(m[2])) duplicates.push(m[2]);
    else entries.set(m[2], m[1]);
  });
  return { entries, malformed, duplicates };
}

export async function readManifest(dir: string): Promise<ParsedManifest> {
  return parseManifest(await readFile(path.join(dir, MIGRATION_MANIFEST_FILE), 'utf-8'));
}

export interface ManifestProblem {
  kind: 'hash-mismatch' | 'missing-from-manifest' | 'listed-file-absent' | 'malformed-line' | 'duplicate-line';
  /** The migration filename the problem is about (or the offending manifest line text). */
  file: string;
  message: string;
}

/** Compare the manifest against the directory. Empty array = consistent. */
export async function verifyManifest(dir: string): Promise<ManifestProblem[]> {
  const problems: ManifestProblem[] = [];
  const manifest = await readManifest(dir);
  for (const m of manifest.malformed) {
    problems.push({ kind: 'malformed-line', file: m.text, message: `${MIGRATION_MANIFEST_FILE}:${m.line} is not "<sha256>  <filename>": ${m.text}` });
  }
  for (const d of manifest.duplicates) {
    problems.push({ kind: 'duplicate-line', file: d, message: `${d} is listed more than once in ${MIGRATION_MANIFEST_FILE}` });
  }
  const files = await listMigrationFilenames(dir);
  const present = new Set(files);
  for (const file of files) {
    const listed = manifest.entries.get(file);
    if (listed === undefined) {
      problems.push({
        kind: 'missing-from-manifest',
        file,
        message: `${file} has no line in ${MIGRATION_MANIFEST_FILE} — run: npx tsx scripts/append-migration-checksums.ts`,
      });
      continue;
    }
    const actual = await hashMigrationFile(dir, file);
    if (actual !== listed) {
      problems.push({
        kind: 'hash-mismatch',
        file,
        message: `${file} was edited after release: manifest sha256 ${listed}, file sha256 ${actual}`,
      });
    }
  }
  for (const listed of manifest.entries.keys()) {
    if (!present.has(listed)) {
      problems.push({ kind: 'listed-file-absent', file: listed, message: `${listed} is listed in ${MIGRATION_MANIFEST_FILE} but is not in the directory` });
    }
  }
  return problems;
}

/**
 * Append a line for every migration file not yet listed. Existing bytes are never touched:
 * the new lines are added after the current content (a missing trailing newline is supplied).
 * Returns the filenames appended (empty = nothing to do).
 */
export async function appendMissingChecksums(dir: string): Promise<string[]> {
  const manifestPath = path.join(dir, MIGRATION_MANIFEST_FILE);
  let existing = '';
  try {
    existing = await readFile(manifestPath, 'utf-8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  const listed = parseManifest(existing).entries;
  const added: string[] = [];
  let addition = '';
  for (const file of await listMigrationFilenames(dir)) {
    if (listed.has(file)) continue;
    addition += `${await hashMigrationFile(dir, file)}  ${file}\n`;
    added.push(file);
  }
  if (added.length > 0) {
    const sep = existing !== '' && !existing.endsWith('\n') ? '\n' : '';
    await appendFile(manifestPath, sep + addition, 'utf-8');
  }
  return added;
}
