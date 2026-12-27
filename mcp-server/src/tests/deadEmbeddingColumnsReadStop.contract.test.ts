/**
 * Release N of the dead-embedding-column retirement — STOP EVERY READ
 * (PLAN-v2 W2.4, R12 = A). contexts.embedding_384_backup / contexts.embedding_migrated are dead
 * (8 / 439 of 17,047 prod rows). Release N removes every reader; the drop is release N+1.
 * `contexts.embedding` is the MiniLM column and is NOT dead.
 *
 *   (1) DB: v_working_memory_classification exists, returns a seeded context, and exposes NEITHER dead
 *       column; (the table-level drop is release N+1, migration 125: see migration125DropDeadEmbeddingColumns.contract.test.ts).
 *   (2) REPO SCAN over `git ls-files`: no tracked file outside the migrations dir, the generated schema
 *       reference and this test names either column.
 *   (3) CRITIC: the same checks, fed the regressions they exist to catch (the dead column re-added to
 *       the view; migrate-embeddings.ts restored), go RED. Unmutated control is GREEN (tests 1 and 2).
 *
 * Needs a DB migrated to head (DATABASE_* env), like the other *.contract tests.
 */
import { describe, test, expect, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { db } from '../config/database.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../../..');
const THIS_FILE = 'mcp-server/src/tests/deadEmbeddingColumnsReadStop.contract.test.ts';
/** The release N+1 test necessarily names the columns it asserts are gone. */
const DROP_TEST_FILE = 'mcp-server/src/tests/migration125DropDeadEmbeddingColumns.contract.test.ts';
const DEAD_COLUMNS = ['embedding_384_backup', 'embedding_migrated'] as const;
const VIEW = 'v_working_memory_classification';
const DEAD_COLUMN_RE = new RegExp(DEAD_COLUMNS.join('|'));

/** Paths allowed to name a dead column: applied migrations, the generated reference, this test and the release N+1 drop test. */
function isExempt(path: string): boolean {
  return (
    path.startsWith('mcp-server/database/migrations/') ||
    path === 'scripts/schema-reference.sql.txt' ||
    path === THIS_FILE ||
    path === DROP_TEST_FILE
  );
}

/** Tracked files that name a dead column. `files` is injectable so the critic can feed a mutation. */
function scanViolations(files: Array<{ path: string; content: string }>): string[] {
  return files.filter((f) => !isExempt(f.path) && DEAD_COLUMN_RE.test(f.content)).map((f) => f.path);
}

function trackedFiles(): Array<{ path: string; content: string }> {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: REPO_ROOT, maxBuffer: 64 * 1024 * 1024 }).toString('utf8');
  const files: Array<{ path: string; content: string }> = [];
  for (const path of out.split('\0').filter(Boolean)) {
    if (isExempt(path)) continue;
    let buf: Buffer;
    try {
      buf = readFileSync(resolve(REPO_ROOT, path)); // a path deleted in the worktree but still indexed is skipped
    } catch {
      continue;
    }
    if (buf.includes(0)) continue; // binary
    files.push({ path, content: buf.toString('utf8') });
  }
  return files;
}

async function viewColumns(q: { query: typeof db.query }): Promise<string[]> {
  const r = await q.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1`, [VIEW]);
  return r.rows.map((x: { column_name: string }) => x.column_name);
}

/** The pre-124 body: the view as 115b/baseline defined it, with the dead column — the mutation. */
const MUTANT_VIEW_SQL = `
  CREATE VIEW public.${VIEW} AS
   SELECT c.id, c.project_id, c.session_id, c.context_type, c.content, c.created_at,
          c.embedding_384_backup, c.embedding, s.display_id AS session_display
     FROM public.contexts c JOIN public.sessions s ON c.session_id = s.id
    WHERE s.status::text = 'active'`;

describe('release N: no reader of the dead embedding columns', () => {
  afterAll(async () => {
    await db.end();
  });

  test('(1) view exists, returns a seeded context, has neither dead column', async () => {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const p = await client.query(`INSERT INTO projects (name) VALUES ('deadcol-probe') RETURNING id`);
      const s = await client.query(
        `INSERT INTO sessions (project_id, agent_type, status) VALUES ($1, 'claude-code', 'active') RETURNING id`,
        [p.rows[0].id]);
      const c = await client.query(
        `INSERT INTO contexts (project_id, session_id, context_type, content) VALUES ($1, $2, 'note', 'deadcol probe') RETURNING id`,
        [p.rows[0].id, s.rows[0].id]);

      expect(await client.query(`SELECT to_regclass('public.${VIEW}') AS r`).then((r) => r.rows[0].r)).toBe(VIEW);
      const seeded = await client.query(`SELECT id, memory_tier FROM public.${VIEW} WHERE id = $1`, [c.rows[0].id]);
      expect(seeded.rows).toHaveLength(1);
      expect(seeded.rows[0].memory_tier).toBe('working');

      const cols = await viewColumns(client);
      expect(cols).toContain('embedding'); // the MiniLM column stays
      for (const dead of DEAD_COLUMNS) expect(cols).not.toContain(dead);

      // the drop itself (release N+1, migration 125) is asserted in migration125DropDeadEmbeddingColumns.contract.test.ts
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  test('(2) no tracked file outside migrations / schema reference / this test names a dead column', () => {
    expect(scanViolations(trackedFiles())).toEqual([]);
  });

  test('(3a) CRITIC: re-adding the dead column to the recreated view turns check (1) RED', async () => {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await client.query(`DROP VIEW public.${VIEW}`);
      // the column is gone at head (migration 125), so the mutant re-adds it inside this rolled-back tx
      await client.query('ALTER TABLE public.contexts ADD COLUMN embedding_384_backup public.vector(384)');
      await client.query(MUTANT_VIEW_SQL);
      const cols = await viewColumns(client);
      const violations = DEAD_COLUMNS.filter((d) => cols.includes(d));
      expect(violations).toEqual(['embedding_384_backup']); // the assertion in (1) would fail on exactly this
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  test('(3b) CRITIC: restoring migrate-embeddings.ts turns check (2) RED', () => {
    const restored = [{
      path: 'mcp-server/migrate-embeddings.ts',
      content: 'await db.query("SELECT id FROM contexts WHERE embedding_migrated = false")',
    }];
    expect(scanViolations([...trackedFiles(), ...restored])).toEqual(['mcp-server/migrate-embeddings.ts']);
  });
});
