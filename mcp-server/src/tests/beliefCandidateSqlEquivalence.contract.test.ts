/**
 * BELIEF NEIGHBOUR QUERY — "DISTANCE FIRST, TEXT LAST".
 *
 * The statement was the 921 ms mean on prod because its MATERIALIZED CTE carried `content` and
 * `created_at` for EVERY row of the project. The rewrite carries only (id, distance) and fetches
 * text for the final candidates. This file proves the rewrite is a PURE optimisation:
 *
 *   (1) EQUIVALENCE — on a seeded DB (in-band, out-of-band, auto-record kinds, legacy-prefixed
 *       content, a null-project row, another project's row, a NULL-embedding row, distance ties
 *       and the source itself) the shipped SQL returns the SAME ids, in the SAME order (and same
 *       content / cosine) as the frozen OLD statement, across several parameter sets.
 *   (2) SHAPE — the candidate stage no longer references content / created_at; they are read only
 *       in the final SELECT, by id.
 *   (3) CRITIC — two mutants of the shipped SQL (LIMIT before the content-prefix exclusion;
 *       the not-self rule dropped) each make the equivalence comparison RED, while the unmutated
 *       control is GREEN. Without the critic, "same ids" could pass vacuously on a fixture that
 *       cannot tell the difference.
 *
 * DB target: the disposable migrated ci_* DB (DATABASE_*), never production.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { db } from '../config/database.js';
import { activeEmbeddingColumn, embedDim } from './helpers/embedGeometry.js';
import { beliefCandidateSql } from '../repos/beliefPairingRepo.js';

const SPEC = { table: 'contexts', type: 'context', contentCol: 'content', createdCol: 'created_at' } as const;
const COL = activeEmbeddingColumn();
const PREFIX_PATTERNS = ['Picked by priority;%', 'Auto-dispatch proof:%'];
const KINDS = ['tick-proposal', 'dispatch-proof'];

/** FROZEN copy of the earlier statement: the reference the rewrite must match. */
function oldSql(column: string): string {
  return `WITH candidates AS MATERIALIZED (
            SELECT id,
                   ${SPEC.contentCol} AS content,
                   ${SPEC.createdCol} AS created_at,
                   (${column} <=> $1::vector) AS distance
              FROM ${SPEC.table}
             WHERE ${column} IS NOT NULL
               AND ($2::uuid IS NULL AND project_id IS NULL OR project_id = $2::uuid)
               AND NOT (id = $3::uuid AND $4 = '${SPEC.type}')
               AND coalesce(metadata->>'kind', '') <> ALL($7::text[])
               AND NOT (coalesce(${SPEC.contentCol}, '') ILIKE ANY($8::text[]))
          )
          SELECT id::text AS id, content, created_at, 1 - distance AS cosine
            FROM candidates
           WHERE 1 - distance >= $5
             AND 1 - distance <= $6
           ORDER BY distance ASC, id ASC
           LIMIT $9`;
}

/** Unit vector whose cosine to e0 is exactly `c` (tiny float error aside). */
function vecAt(c: number): string {
  const v = new Array(embedDim()).fill(0);
  v[0] = c;
  v[1] = Math.sqrt(Math.max(0, 1 - c * c));
  return `[${v.join(',')}]`;
}

const STAMP = `${Date.now()}_${process.pid}`;
let projectP: string;
let projectQ: string;
let sourceId: string;
let nullSourceId: string;
const created: string[] = [];

async function insertContext(opts: {
  project: string | null;
  content: string;
  cos: number | null;
  kind?: string;
  id?: string;
}): Promise<string> {
  const id = opts.id ?? randomUUID();
  await db.query(
    `INSERT INTO contexts (id, project_id, context_type, content, metadata, ${COL})
     VALUES ($1, $2, 'note', $3, $4::jsonb, $5::vector)`,
    [id, opts.project, opts.content, JSON.stringify(opts.kind ? { kind: opts.kind } : {}), opts.cos === null ? null : vecAt(opts.cos)]
  );
  created.push(id);
  return id;
}

async function run(sql: string, p: { project: string | null; src: string; min: number; max: number; topK: number }) {
  const r = await db.query(sql, [
    vecAt(1), p.project, p.src, SPEC.type, p.min, p.max, KINDS, PREFIX_PATTERNS, p.topK,
  ]);
  return r.rows.map((x: { id: string; content: string; cosine: number }) => ({
    id: x.id, content: x.content, cosine: Number(x.cosine),
  }));
}

const paramSets = () => [
  { name: 'default band, topK 8', project: projectP, src: sourceId, min: 0.6, max: 0.95, topK: 8 },
  { name: 'default band, topK 3 (prefix/kind rows dominate the head)', project: projectP, src: sourceId, min: 0.6, max: 0.95, topK: 3 },
  { name: 'wide band incl. source cosine 1.0, topK 100', project: projectP, src: sourceId, min: 0.0, max: 1.0, topK: 100 },
  { name: 'null-project source', project: null, src: nullSourceId, min: 0.0, max: 1.0, topK: 100 },
];

describe('belief neighbour SQL: distance first, text last', () => {
  beforeAll(async () => {
    projectP = (await db.query(`INSERT INTO projects (name, description) VALUES ($1,'p') RETURNING id`, [`bcs-p-${STAMP}`])).rows[0].id;
    projectQ = (await db.query(`INSERT INTO projects (name, description) VALUES ($1,'q') RETURNING id`, [`bcs-q-${STAMP}`])).rows[0].id;

    sourceId = await insertContext({ project: projectP, content: 'the source', cos: 1 });
    // 30 plain rows spread inside AND outside the [0.60, 0.95] band.
    for (let i = 0; i < 30; i++) {
      await insertContext({ project: projectP, content: `plain ${i} ${'x'.repeat(200)}`, cos: 0.3 + i * 0.0225 });
    }
    // Auto-record kinds: nearest in-band neighbours, must be excluded.
    for (let i = 0; i < 4; i++) await insertContext({ project: projectP, content: `kind ${i}`, cos: 0.945 - i * 0.001, kind: KINDS[i % 2] });
    // Legacy prefixed content: also nearest in-band, must be excluded BEFORE the LIMIT.
    for (let i = 0; i < 4; i++) await insertContext({ project: projectP, content: `Picked by priority; legacy ${i}`, cos: 0.944 - i * 0.001 });
    await insertContext({ project: projectP, content: 'Auto-dispatch proof: legacy', cos: 0.9395 });
    // Distance TIE: two rows at the same cosine; `id ASC` decides.
    await insertContext({ project: projectP, content: 'tie a', cos: 0.8 });
    await insertContext({ project: projectP, content: 'tie b', cos: 0.8 });
    // NULL embedding, another project, null project.
    await insertContext({ project: projectP, content: 'no embedding', cos: null });
    await insertContext({ project: projectQ, content: 'other project', cos: 0.9 });
    await insertContext({ project: null, content: 'null project neighbour', cos: 0.9 });
    nullSourceId = await insertContext({ project: null, content: 'null project source', cos: 1 });
  });

  afterAll(async () => {
    if (created.length) await db.query(`DELETE FROM contexts WHERE id = ANY($1::uuid[])`, [created]);
    await db.query(`DELETE FROM projects WHERE id = ANY($1::uuid[])`, [[projectP, projectQ]]);
    await db.end();
  });

  const NEW = () => beliefCandidateSql(SPEC, COL);

  test('fixture is discriminating: the filters and the band each remove rows (control)', async () => {
    const wide = await run(oldSql(COL), { ...paramSets()[2] });
    const def = await run(oldSql(COL), { ...paramSets()[0], topK: 100 });
    expect(wide.length).toBeGreaterThan(def.length); // band removes rows
    const all = (await db.query(`SELECT count(*)::int AS n FROM contexts WHERE project_id = $1`, [projectP])).rows[0].n;
    expect(wide.length).toBeLessThan(all); // kinds/prefixes/null-embedding/self removed something
    expect(wide.map((r) => r.content).some((c) => c.startsWith('Picked by priority;'))).toBe(false);
  });

  test.each([0, 1, 2, 3])('(1) SAME ids, SAME order, SAME content/cosine as the old SQL — param set %i', async (i) => {
    const p = paramSets()[i];
    const before = await run(oldSql(COL), p);
    const after = await run(NEW(), p);
    expect(before.length).toBeGreaterThan(0);
    expect(after.map((r) => r.id)).toEqual(before.map((r) => r.id));
    expect(after).toEqual(before);
  });

  test('(2) the candidate stage no longer carries content/created_at; they are read only for the final ids', () => {
    const sql = NEW();
    const stageEnd = sql.indexOf('ranked AS');
    const candidateStages = sql.slice(0, stageEnd);
    const finalSelect = sql.slice(sql.indexOf('SELECT r.id::text'));
    // `scored` carries (id, distance) only.
    const scored = sql.slice(sql.indexOf('scored AS'), sql.indexOf('eligible AS'));
    expect(scored).not.toMatch(/content|created_at|decision_date|rationale/);
    // content is only REFERENCED (for the prefix test) in `eligible`, never selected there.
    const eligible = sql.slice(sql.indexOf('eligible AS'), stageEnd);
    expect(eligible).toMatch(/SELECT s\.id, s\.distance/);
    expect(candidateStages).not.toMatch(/AS content|AS created_at/);
    // the final SELECT reads them, joined by id to the ranked (LIMITed) set.
    expect(finalSelect).toMatch(/AS content/);
    expect(finalSelect).toMatch(/AS created_at/);
    expect(finalSelect).toMatch(/JOIN contexts t ON t\.id = r\.id/);
    // CONTROL: the old statement DID carry them in its CTE.
    expect(oldSql(COL).slice(0, oldSql(COL).indexOf('FROM contexts'))).toMatch(/content/);
    // LIMIT is applied after the prefix exclusion.
    expect(sql.indexOf('ILIKE ANY')).toBeLessThan(sql.indexOf('LIMIT $9'));
  });

  describe('(3) critic: mutants go RED, unmutated control stays GREEN', () => {
    async function differs(sql: string): Promise<boolean> {
      for (const p of paramSets()) {
        const before = await run(oldSql(COL), p);
        const after = await run(sql, p);
        if (JSON.stringify(before.map((r) => r.id)) !== JSON.stringify(after.map((r) => r.id))) return true;
      }
      return false;
    }

    test('control: the unmutated shipped SQL never differs', async () => {
      expect(await differs(NEW())).toBe(false);
    });

    test('mutant (a): LIMIT applied BEFORE the content-prefix exclusion → ids differ (RED)', async () => {
      const real = NEW();
      const mutant = real.replace(
        'FROM scored s',
        'FROM (SELECT id, distance FROM scored ORDER BY distance ASC, id ASC LIMIT $9) s'
      );
      expect(mutant).not.toBe(real);
      expect(await differs(mutant)).toBe(true);
    });

    test('mutant (b): not-self rule dropped → ids differ (RED)', async () => {
      const real = NEW();
      const mutant = real.replace(/(AND NOT \(id = \$3::uuid AND \$4 = '[a-z]+')\)/, '$1 AND FALSE)'); // rule neutralised, params still typed
      expect(mutant).not.toBe(real);
      expect(await differs(mutant)).toBe(true);
    });
  });
});
