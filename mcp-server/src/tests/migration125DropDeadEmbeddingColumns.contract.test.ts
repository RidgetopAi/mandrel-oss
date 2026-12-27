/**
 * DEAD EMBEDDING COLUMNS stay dropped. Claims, all made against the DB the repo's migrate script built:
 *
 *   (1) END STATE: contexts has neither embedding_384_backup nor embedding_migrated; idx_contexts_embedding_cosine
 *       is gone; `embedding` and embedding_gemma still exist, each with its index; v_working_memory_classification
 *       still returns a seeded context.
 *   (2) CRITIC: the same end-state assertion, fed the two regressions it exists to catch (`embedding` dropped;
 *       the dead index back in place), goes RED. The unmutated control is (1).
 *
 * ISOLATION: everything that mutates runs in a transaction that always ROLLBACKs.
 */
import { describe, test, expect, afterAll } from 'vitest';
import type { PoolClient } from 'pg';
import { db } from '../config/database.js';

const VIEW = 'v_working_memory_classification';
const DEAD_COLUMNS = ['embedding_384_backup', 'embedding_migrated'];
const DEAD_INDEX = 'idx_contexts_embedding_cosine';
const LIVE_COLUMNS = ['embedding', 'embedding_gemma'];
/** One index per live vector column, matched by the column the index is built on. */
const LIVE_INDEXED_COLUMNS = ['embedding', 'embedding_gemma'];

type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };
type State = { cols: string[]; idx: Array<{ indexname: string; indexdef: string }> };

async function endState(q: Q): Promise<State> {
  const cols = (await q.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='contexts'`,
  )).rows.map((r) => r.column_name as string);
  const idx = (await q.query(
    `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname='public' AND tablename='contexts'`,
  )).rows;
  return { cols, idx };
}

/** Claim (1) minus the seeded-row check. Throws (via expect) on a violation. */
function assertEndState({ cols, idx }: State) {
  for (const dead of DEAD_COLUMNS) expect(cols).not.toContain(dead);
  expect(idx.map((i) => i.indexname)).not.toContain(DEAD_INDEX);
  for (const live of LIVE_COLUMNS) expect(cols).toContain(live);
  for (const col of LIVE_INDEXED_COLUMNS) {
    expect(idx.some((i) => i.indexdef.includes(`USING ivfflat (${col} `))).toBe(true);
  }
}

async function seedAndReadView(client: Q) {
  const p = await client.query(`INSERT INTO projects (name) VALUES ('m125-probe') RETURNING id`);
  const s = await client.query(
    `INSERT INTO sessions (project_id, agent_type, status) VALUES ($1, 'claude-code', 'active') RETURNING id`, [p.rows[0].id]);
  const c = await client.query(
    `INSERT INTO contexts (project_id, session_id, context_type, content) VALUES ($1, $2, 'note', 'm125 probe') RETURNING id`,
    [p.rows[0].id, s.rows[0].id]);
  return (await client.query(`SELECT id FROM public.${VIEW} WHERE id = $1`, [c.rows[0].id])).rows;
}

async function addDeadObjects(client: Q) {
  await client.query(`ALTER TABLE public.contexts ADD COLUMN embedding_384_backup public.vector(384)`);
  await client.query(`ALTER TABLE public.contexts ADD COLUMN embedding_migrated boolean DEFAULT false`);
  await client.query(
    `CREATE INDEX ${DEAD_INDEX} ON public.contexts USING ivfflat (embedding_384_backup vector_cosine_ops) WITH (lists='100')`);
}

async function inRolledBackTx(fn: (c: PoolClient) => Promise<void>) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await fn(client);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

describe('migration 125 drops the dead embedding columns', () => {
  afterAll(async () => {
    await db.end();
  });

  test('(1) at head: dead columns + index gone; embedding/embedding_gemma and their indexes remain; view works', () =>
    inRolledBackTx(async (c) => {
      assertEndState(await endState(c));
      expect(await seedAndReadView(c)).toHaveLength(1);
    }));

  test('(2a) CRITIC: dropping `embedding` turns the end-state check RED', () =>
    inRolledBackTx(async (c) => {
      await c.query(`DROP VIEW public.${VIEW}`); // the view reads contexts.embedding
      await c.query(`ALTER TABLE public.contexts DROP COLUMN embedding`);
      const mutated = await endState(c);
      expect(mutated.cols).not.toContain('embedding');
      expect(() => assertEndState(mutated)).toThrow();
    }));

  test('(2b) CRITIC: the dead index back in place turns the end-state check RED', () =>
    inRolledBackTx(async (c) => {
      await addDeadObjects(c);
      const mutated = await endState(c);
      expect(mutated.idx.map((i) => i.indexname)).toContain(DEAD_INDEX);
      expect(() => assertEndState(mutated)).toThrow();
    }));
});
