/**
 * THE CODE DEFAULT MUST BE THE FLEET DEFAULT — for MANDREL_EMBEDDER (an earlier task
 * and an earlier change).
 *
 * THE CLASS THIS GUARDS: a setting is rolled across the EXISTING fleet by
 * hand while the code/compose default is left on the old value. The existing fleet masks
 * it completely — everything looks healthy — until a NEW tenant is provisioned, or one
 * hand-typed env line is lost, and that instance is silently born on the wrong value.
 * For MANDREL_EMBEDDER that failure mode is total and silent: the process reads+writes a
 * vector column nothing else uses, so search returns EMPTY with no error and no alert.
 *
 * THE POPULATION THIS FILE ENUMERATES, and why it is the whole one: there are exactly
 * THREE places the MANDREL_EMBEDDER default is written down in this repo, and this file
 * reads all three —
 *   1. the mcp-server code default        (mcp-server/src/config/embeddingConfig.ts)
 *   2. the Command backend code default   (mandrel-command/backend/src/config/embeddingColumn.ts;
 *                                          both readers take EMBEDDER_DEFAULTS.key from @mandrel/contracts)
 *   3. the compose default(s)             (docker-compose.yml, declared per service)
 * (1) is read from the RUNNING module, not from its text — the strongest available rung
 * (CLASSES.md C1: observed value beats a regex over source). (2)(3) live outside this
 * package's tsconfig/workspace and cannot be imported, so they are parsed, exactly as the
 * sibling shell guards parse them.
 *
 * NOT IN THE POPULATION, ON PURPOSE: the root .env.example. In this repository it ships
 * MANDREL_EMBEDDER=minilm (in-process, needs no service) while the code default is gemma (needs
 * Ollama, which the public compose file does not run), so a fresh install works out of the box.
 * That line is pinned by scripts/test/compose-fresh-clone.test.sh, not here.
 *
 * NOTHING HERE HARDCODES THE VALUE. The test does not know or care whether the answer is
 * `gemma` or `minilm`; it asserts only that all three agree. Pinning the literal would make
 * this file a second place the rule is written down — the very defect it exists to catch.
 *
 * A ZERO-MATCH EXTRACTION IS A FAILURE, NEVER A PASS (C1's third state). If a default
 * moves to a shape these patterns do not match, this file must say "I could not measure",
 * not quietly assert nothing.
 */

import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EMBEDDER_DEFAULTS } from '@mandrel/contracts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** <repo>/mcp-server/src/tests -> <repo> */
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');

const VAR = 'MANDREL_EMBEDDER';

function readRepoFile(rel: string): string {
  const abs = path.join(REPO_ROOT, rel);
  expect(fs.existsSync(abs), `source of truth is missing: ${rel}`).toBe(true);
  return fs.readFileSync(abs, 'utf8');
}

/** All capture-group-1 matches, deduped. Empty result is the caller's failure to report. */
function allMatches(text: string, re: RegExp): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(re)) out.add(m[1]);
  return [...out];
}

describe(`${VAR}: the code default is the fleet default`, () => {
  const PRIOR = process.env[VAR];

  beforeEach(() => {
    delete process.env[VAR];
  });
  afterEach(() => {
    if (PRIOR === undefined) delete process.env[VAR];
    else process.env[VAR] = PRIOR;
  });

  /** (1) OBSERVED, not parsed: what the shipped module actually returns with the env absent. */
  async function mcpServerCodeDefault(): Promise<string> {
    const mod = await import('@/config/embeddingConfig');
    return mod.activeEmbedderKey();
  }

  /**
   * (2) The Command backend's mirror of the same rule. Its default is the shared
   * `EMBEDDER_DEFAULTS.key`; what this guard must prove is that the backend source still READS
   * that declaration, exactly once, rather than a literal of its own.
   */
  function backendCodeDefault(): string {
    const src = readRepoFile('mandrel-command/backend/src/config/embeddingColumn.ts');
    const reads = [...src.matchAll(new RegExp(`process\\.env\\.${VAR}\\s*\\|\\|\\s*EMBEDDER_DEFAULTS\\.key\\b`, 'g'))];
    expect(
      reads.length,
      `COULD NOT MEASURE the Command backend code default: expected \`process.env.${VAR} || ` +
        `EMBEDDER_DEFAULTS.key\` exactly once in embeddingColumn.ts, found ${reads.length}. ` +
        `Zero means the default moved (a literal there would let the backend and the mcp-server ` +
        `drift apart); more than one means it is written down twice.`,
    ).toBe(1);
    expect(
      /import\s*\{[^}]*\bEMBEDDER_DEFAULTS\b[^}]*\}\s*from\s*'@mandrel\/contracts'/.test(src),
      'embeddingColumn.ts does not import EMBEDDER_DEFAULTS from @mandrel/contracts — the name it ' +
        'reads is not the shared declaration this guard measures',
    ).toBe(true);
    return EMBEDDER_DEFAULTS.key;
  }

  /** (3) The compose default(s) — declared once per service, and they must be identical. */
  function composeDefaults(): string[] {
    const src = readRepoFile('docker-compose.yml');
    return allMatches(src, new RegExp(`${VAR}:\\s*"\\$\\{${VAR}:-([^}]*)\\}"`, 'g'));
  }

  function composeDeclarationCount(): number {
    const src = readRepoFile('docker-compose.yml');
    return [...src.matchAll(new RegExp(`^\\s*${VAR}:\\s*"\\$\\{${VAR}:-`, 'gm'))].length;
  }

  it('measures a default from every one of the three places it is written down', async () => {
    // The guard's own liveness check: if any extraction goes blind, every equality
    // assertion below becomes vacuous, so prove all three produced a value FIRST.
    const mcp = await mcpServerCodeDefault();
    expect(mcp, 'mcp-server code default resolved to an empty value').not.toBe('');

    expect(backendCodeDefault(), 'backend code default resolved to an empty value').not.toBe('');

    const compose = composeDefaults();
    expect(
      compose.length,
      `COULD NOT MEASURE the compose default(s): matched ${JSON.stringify(compose)}`,
    ).toBeGreaterThanOrEqual(1);
  });

  it('declares the same compose default on BOTH readers (split-brain guard)', () => {
    // The two processes pick the vector column INDEPENDENTLY from this one name. One
    // declaration is worse than none: the writer moves and the reader does not.
    expect(composeDeclarationCount()).toBeGreaterThanOrEqual(2);
    expect(
      composeDefaults(),
      'the per-service compose defaults disagree — the Command backend would query a ' +
        'different vector column than the mcp-server writes',
    ).toHaveLength(1);
  });

  it('the mcp-server code default equals the Command backend code default', async () => {
    expect(await mcpServerCodeDefault()).toBe(backendCodeDefault());
  });

  it('the compose default equals the code default', async () => {
    expect(composeDefaults()[0]).toBe(await mcpServerCodeDefault());
  });

  it('an absent env var is NOT an error — it yields the default (the empty-population probe)', async () => {
    expect(process.env[VAR]).toBeUndefined();
    await expect(mcpServerCodeDefault()).resolves.toBeTruthy();
  });

  it('an EMPTY env var is treated as absent, not as an unknown embedder', async () => {
    process.env[VAR] = '';
    const mod = await import('@/config/embeddingConfig');
    expect(mod.activeEmbedderKey()).toBe(await (async () => {
      delete process.env[VAR];
      return mcpServerCodeDefault();
    })());
  });
});
