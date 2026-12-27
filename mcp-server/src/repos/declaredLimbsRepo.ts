/**
 * declaredLimbsRepo — the ONLY SQL home of the declared-limbs core-table statements (W3.3):
 * the id8 universe read, the materialised-limb read-back, the single-row and batch persist
 * UPDATEs, and the backfill's resolver-universe load, project lookup, keyset page read and
 * page UPDATE. Every function takes a REQUIRED Queryable first (no default, so a caller
 * cannot reach for the process pool by accident) and reads no env. SQL text, interpolated
 * identifiers and parameter order are moved VERBATIM from services/declaredLimbsStore.ts and
 * services/backfillDeclaredLimbs.ts; the derivation rule, batching and logging stay in the
 * services. Writes run on whatever Queryable the caller passes.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';
import type { LimbResolvableType } from '../services/declaredLimbs.js';

/**
 * Record type → its table. A const map, never a caller-supplied string: the table name is
 * interpolated into SQL, so it must be impossible for it to originate outside this file.
 */
export const LIMB_TABLES: Readonly<Record<LimbResolvableType, string>> = {
  context: 'contexts',
  task: 'tasks',
  decision: 'technical_decisions',
};

/** Per-kind SELECT list + the columns `composeLimbBody` reads. One home, no drift. */
const SOURCE_QUERIES: Record<LimbResolvableType, { table: string; columns: string; createdAt: string }> = {
  context: {
    table: 'contexts',
    columns: 'id::text AS id, content, tags',
    createdAt: 'created_at',
  },
  task: {
    table: 'tasks',
    columns: 'id::text AS id, title, description, tags',
    createdAt: 'created_at',
  },
  decision: {
    table: 'technical_decisions',
    columns:
      'id::text AS id, title, description, rationale, problem_statement, outcome_notes, tags',
    // technical_decisions has NO created_at column; its birth timestamp is decision_date.
    createdAt: 'decision_date',
  },
};

/** The record kinds the backfill walks, in order. */
export const BACKFILL_SOURCE_TYPES = Object.keys(SOURCE_QUERIES) as LimbResolvableType[];

/** One (id, type) row of the id8 resolution universe. */
export interface Id8UniverseRow {
  id: string;
  type: LimbResolvableType;
}

/** Rows (across every project) whose id starts with one of `id8s`. */
export async function readId8Rows(q: Queryable, id8s: readonly string[]): Promise<Id8UniverseRow[]> {
  const sql = `
    SELECT id::text AS id, 'task'::text AS type     FROM tasks               WHERE left(id::text, 8) = ANY($1::text[])
    UNION ALL
    SELECT id::text,        'decision'::text        FROM technical_decisions WHERE left(id::text, 8) = ANY($1::text[])
    UNION ALL
    SELECT id::text,        'context'::text         FROM contexts            WHERE left(id::text, 8) = ANY($1::text[])
  `;
  const res = await q.query(sql, [Array.from(new Set(id8s))]);
  return res.rows.map(r => ({ id: r.id, type: r.type as LimbResolvableType }));
}

/** Raw (id, declared_limbs) rows of one record kind for `ids`. */
export async function readDeclaredLimbRows(
  q: Queryable,
  type: LimbResolvableType,
  ids: readonly string[],
): Promise<Array<{ id: string; declared_limbs: string[] | null }>> {
  const res = await q.query(
    `SELECT id::text AS id, declared_limbs FROM ${LIMB_TABLES[type]} WHERE id = ANY($1::uuid[])`,
    [Array.from(new Set(ids))]
  );
  return res.rows;
}

/** Store one record's derived limbs and ambiguous-drop count. */
export async function persistDeclaredLimbsRow(
  q: Queryable,
  type: LimbResolvableType,
  id: string,
  limbs: readonly string[],
  ambiguousDrops: number,
): Promise<void> {
  await q.query(
    `UPDATE ${LIMB_TABLES[type]}
          SET declared_limbs = $1::uuid[],
              declared_limbs_ambiguous_drops = $2
        WHERE id = $3`,
    [limbs, ambiguousDrops, id]
  );
}

/** One UPDATE for a batch of one record kind; returns the pg rowCount. */
export async function persistDeclaredLimbsBatch(
  q: Queryable,
  type: LimbResolvableType,
  ids: readonly string[],
  limbTexts: readonly string[],
  drops: readonly number[],
): Promise<number> {
  // A uuid[] per row cannot be unnested as a 2-D array (Postgres arrays are rectangular),
  // so each row's set travels as its literal text form and is cast.
  const res = await q.query(
    `UPDATE ${LIMB_TABLES[type]} t
          SET declared_limbs = v.limbs::uuid[],
              declared_limbs_ambiguous_drops = v.drops
         FROM (SELECT unnest($1::uuid[]) AS id,
                      unnest($2::text[]) AS limbs,
                      unnest($3::int[])  AS drops) v
        WHERE t.id = v.id`,
    [ids, limbTexts, drops]
  );
  return res.rowCount ?? 0;
}

/** Id + type of EVERY record, the backfill's resolution universe. */
export async function readResolverUniverse(q: Queryable): Promise<Id8UniverseRow[]> {
  const res = await q.query(`
    SELECT id::text AS id, 'task'::text     AS type FROM tasks
    UNION ALL
    SELECT id::text,        'decision'::text        FROM technical_decisions
    UNION ALL
    SELECT id::text,        'context'::text         FROM contexts
  `);
  return res.rows.map(r => ({ id: r.id as string, type: r.type as LimbResolvableType }));
}

/** The ids of the projects named `name` (the caller refuses anything but exactly one). */
export async function readProjectIdsByName(q: Queryable, name: string): Promise<string[]> {
  const p = await q.query('SELECT id::text AS id FROM projects WHERE name = $1', [name]);
  return p.rows.map(r => r.id as string);
}

/** Filters of one backfill page read. */
export interface BackfillPageFilter {
  lastId: string;
  projectId: string | null;
  onlyMissing: boolean;
  createdAtFrom?: string;
  batchSize: number;
}

/** One keyset page (ordered by id, `id > lastId`) of a record kind's backfill source rows. */
export async function readBackfillPage(
  q: Queryable,
  type: LimbResolvableType,
  f: BackfillPageFilter,
): Promise<Array<Record<string, any>>> {
  const src = SOURCE_QUERIES[type];
  const where: string[] = ['id > $1'];
  const params: any[] = [f.lastId];
  if (f.projectId) {
    params.push(f.projectId);
    where.push(`project_id = $${params.length}`);
  }
  if (f.onlyMissing) where.push('declared_limbs IS NULL');
  if (f.createdAtFrom) {
    params.push(f.createdAtFrom);
    where.push(`${src.createdAt} >= $${params.length}::timestamptz`);
  }
  params.push(f.batchSize);

  const page = await q.query(
    `SELECT ${src.columns} FROM ${src.table}
          WHERE ${where.join(' AND ')}
          ORDER BY id ASC
          LIMIT $${params.length}`,
    params
  );
  return page.rows;
}

/** One UPDATE per backfill page; returns the pg rowCount. */
export async function writeBackfillPage(
  q: Queryable,
  type: LimbResolvableType,
  ids: readonly string[],
  limbTexts: readonly string[],
  drops: readonly number[],
): Promise<number> {
  const src = SOURCE_QUERIES[type];
  // One statement per page: UPDATE … FROM (unnest) rather than N round-trips.
  const res = await q.query(
    `UPDATE ${src.table} t
              SET declared_limbs = v.limbs::uuid[],
                  declared_limbs_ambiguous_drops = v.drops
             FROM (SELECT unnest($1::uuid[])   AS id,
                          unnest($2::text[])   AS limbs,
                          unnest($3::int[])    AS drops) v
            WHERE t.id = v.id`,
    [ids, limbTexts, drops]
  );
  return res.rowCount ?? 0;
}
