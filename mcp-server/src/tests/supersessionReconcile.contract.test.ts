/**
 * Supersession reconcile — contract on the real migrated database, in its own project.
 * The report is global, so every assertion is narrowed to this file's own fixture ids.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { db } from '../config/database.js';
import { runSupersessionReconcile } from '../services/supersessionReconcile.js';

const STAMP = Date.now();
let projectId = '';
const ids: Record<string, string> = {};

async function seedDecision(key: string, ageMinutes: number, status = 'active'): Promise<void> {
  ids[key] = (
    await db.query(
      `INSERT INTO technical_decisions
         (project_id, decision_type, title, description, rationale, impact_level, status, decision_date)
       VALUES ($1, 'architecture', $2, 'reconcile fixture', 'reconcile fixture', 'low', $3,
               now() - ($4 || ' minutes')::interval)
       RETURNING id`,
      [projectId, `reconcile-${key}-${STAMP}`, status, String(ageMinutes)]
    )
  ).rows[0].id;
}

const point = (from: string, to: string) =>
  db.query(`UPDATE technical_decisions SET superseded_by = $2, status = 'superseded' WHERE id = $1`, [
    ids[from],
    ids[to],
  ]);

const addEdge = (from: string, to: string, via: string) =>
  db.query(
    `INSERT INTO links (from_id, from_type, to_id, to_type, edge_type, project_id, created_by, mint_via)
     VALUES ($1, 'decision', $2, 'decision', 'supersedes', $3, 'fixture', $4)`,
    [ids[from], ids[to], projectId, via]
  );

const snapshot = async () => ({
  links: (await db.query(`SELECT to_jsonb(l) AS r FROM links l WHERE project_id = $1 ORDER BY id`, [projectId])).rows,
  decisions: (
    await db.query(`SELECT to_jsonb(d) - 'search_tsv' - 'search_idents' AS r FROM technical_decisions d WHERE project_id = $1 ORDER BY id`, [projectId])
  ).rows,
});

const mine = new Set<string>();
const own = (id: string) => mine.has(id);

beforeAll(async () => {
  projectId = (
    await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'reconcile fixture') RETURNING id`, [
      `supersession-reconcile-${STAMP}`,
    ])
  ).rows[0].id;
  for (const [k, age] of [['D1', 100], ['X1', 10], ['D2', 10], ['X2', 100], ['D3', 10], ['X3', 100], ['D4', 100], ['X4', 10], ['A', 50], ['B', 40], ['C1', 30], ['C2', 20]] as const) {
    await seedDecision(k, age);
  }
  await seedDecision('S', 60, 'superseded');
  await point('D1', 'X1');
  await point('D2', 'X2');
  await point('D3', 'X3');
  await addEdge('D3', 'X3', 'decision-superseded-by');
  await point('D4', 'X4');
  await addEdge('X4', 'D4', 'decision-superseded-by');
  await addEdge('A', 'B', 'link-tool');
  await point('C1', 'C2');
  await point('C2', 'C1');
  Object.values(ids).forEach((v) => mine.add(v));
});

afterAll(async () => {
  await db.query('DELETE FROM links WHERE project_id = $1', [projectId]);
  await db.query('UPDATE technical_decisions SET superseded_by = NULL WHERE project_id = $1', [projectId]);
  await db.query('DELETE FROM technical_decisions WHERE project_id = $1', [projectId]);
  await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
});

describe('supersession reconcile', () => {
  test('dry run sorts every disagreement into its class and writes nothing', async () => {
    const before = await snapshot();
    const r = await runSupersessionReconcile({ apply: false, pool: db });
    expect(r.apply).toBe(false);
    expect(r.mintable.filter((m) => own(m.decisionId)).map((m) => m.decisionId)).toEqual([ids.D1]);
    expect(
      r.chronologyInverted.filter((m) => own(m.decisionId)).map((m) => m.decisionId).sort()
    ).toEqual([ids.D2, ids.D3].sort());
    expect(r.chronologyUnmeasured.filter((m) => own(m.decisionId))).toEqual([]);
    expect(r.contradictingEdge.filter((e) => own(e.fromId)).map((e) => e.fromId)).toEqual([ids.D3]);
    expect(r.edgeOnly.filter((e) => own(e.fromId)).map((e) => e.fromId)).toEqual([ids.A]);
    expect(r.statusOnly.filter(own)).toEqual([ids.S]);
    const cycles = r.cycles.filter((c) => c.some(own));
    expect(cycles).toHaveLength(1);
    expect([...cycles[0]].sort()).toEqual([ids.C1, ids.C2].sort());
    expect(r.minted).toBeUndefined();
    expect(await snapshot()).toEqual(before);
  });

  test('apply mints exactly X1 -> D1 as a declared edge and changes no decision row', async () => {
    const before = await snapshot();
    const r = await runSupersessionReconcile({ apply: true, pool: db });
    expect(r.minted?.created).toBeGreaterThanOrEqual(1);
    const after = await snapshot();
    expect(after.decisions).toEqual(before.decisions);
    expect(after.links).toHaveLength(before.links.length + 1);
    const added = (
      await db.query(
        `SELECT from_id::text, to_id::text, edge_type, mint_via, provenance_class, created_by
           FROM links WHERE project_id = $1 AND created_by = 'supersession-reconcile'`,
        [projectId]
      )
    ).rows;
    expect(added).toEqual([
      {
        from_id: ids.X1,
        to_id: ids.D1,
        edge_type: 'supersedes',
        mint_via: 'decision-superseded-by',
        provenance_class: 'declared',
        created_by: 'supersession-reconcile',
      },
    ]);
  });

  test('a second apply adds no row', async () => {
    const before = await snapshot();
    const r = await runSupersessionReconcile({ apply: true, pool: db });
    expect(r.mintable.filter((m) => own(m.decisionId))).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });
});
