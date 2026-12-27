/**
 * linksRepo — the ONLY SQL home of the single-table statements on `links`: the mint insert and
 * its conflict read, the guarded delete, the one-direction edge read, the metadata merge, the
 * repoint, the cross-lane supersedes delete and the capped changes-append. Each statement is
 * built with the Kysely compiler (`kq`) and run with `runCompiled` on the caller's Queryable.
 * Every function takes a REQUIRED Queryable first (no default, so a unit of work cannot reach
 * for the process pool by accident) and reads no env.
 *
 * The services own every validation, chronology check, refusal and log line; this module only
 * issues statements.
 */
import { sql } from 'kysely';
import type { Queryable } from '../infra/db/unitOfWork.js';
import { kq as baseKq, runCompiled } from '../infra/db/queryCompiler.js';
import type { LinksTable, ContextsLaneTable } from '../infra/db/tables/links.js';

const kq = baseKq.withTables<{ links: LinksTable; contexts: ContextsLaneTable }>();

export interface LinkInsert {
  fromId: string;
  fromType: string;
  toId: string;
  toType: string;
  edgeType: string;
  projectId: string | null;
  createdBy: string | null;
  mintVia: string;
  metadata: Record<string, unknown>;
}

/** The identity + provenance columns the mint reads back from a row. */
export interface LinkProvenanceRow {
  id: string;
  mint_via: string | null;
  provenance_class: string | null;
}

export interface DeletedLinkRow extends LinkProvenanceRow {
  to_type: string;
}

export interface EdgeReadRow extends LinkProvenanceRow {
  edge_type: string;
  conn_id: string;
  conn_type: string;
  metadata: Record<string, unknown> | null;
  /** The edge's mint time (links.created_at). */
  created_at: Date | string;
}

const jsonb = (v: unknown) => sql`${JSON.stringify(v)}::jsonb`;
const mergedMetadata = (patch: unknown) => sql`COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb`;

/**
 * INSERT ... ON CONFLICT (from_id, to_id, edge_type) DO NOTHING RETURNING id, mint_via,
 * provenance_class. Returns the stored row, or null when the edge already existed.
 */
export async function insertLinkIfAbsent(q: Queryable, row: LinkInsert): Promise<LinkProvenanceRow | null> {
  const r = await runCompiled<LinkProvenanceRow>(
    q,
    kq
      .insertInto('links')
      .values({
        from_id: row.fromId,
        from_type: row.fromType,
        to_id: row.toId,
        to_type: row.toType,
        edge_type: row.edgeType,
        project_id: row.projectId,
        created_by: row.createdBy,
        mint_via: row.mintVia,
        metadata: jsonb(row.metadata),
      })
      .onConflict((oc) => oc.columns(['from_id', 'to_id', 'edge_type']).doNothing())
      .returning(['id', 'mint_via', 'provenance_class'])
  );
  return r.rows[0] ?? null;
}

/** The existing edge for a (from, to, type) triple, or null. */
export async function readLinkByTriple(
  q: Queryable,
  triple: { fromId: string; toId: string; edgeType: string }
): Promise<LinkProvenanceRow | null> {
  const r = await runCompiled<LinkProvenanceRow>(
    q,
    kq
      .selectFrom('links')
      .select(['id', 'mint_via', 'provenance_class'])
      .where('from_id', '=', triple.fromId)
      .where('to_id', '=', triple.toId)
      .where('edge_type', '=', triple.edgeType)
  );
  return r.rows[0] ?? null;
}

/**
 * DELETE one typed edge RETURNING id, to_type, mint_via, provenance_class. When `createdBy`
 * is supplied the delete only matches an edge stamped with that created_by; omitted (null)
 * it is unconditional. Returns the removed row, or null when nothing matched.
 */
export async function deleteLinkByTriple(
  q: Queryable,
  triple: { fromId: string; toId: string; edgeType: string; createdBy?: string | null }
): Promise<DeletedLinkRow | null> {
  let stmt = kq
    .deleteFrom('links')
    .where('from_id', '=', triple.fromId)
    .where('to_id', '=', triple.toId)
    .where('edge_type', '=', triple.edgeType);
  if (triple.createdBy != null) stmt = stmt.where('created_by', '=', triple.createdBy);
  const r = await runCompiled<DeletedLinkRow>(q, stmt.returning(['id', 'to_type', 'mint_via', 'provenance_class']));
  return r.rows[0] ?? null;
}

/**
 * One direction of a record's edges, oldest first. 'out' = this record is the source (the
 * connected node is the target); 'in' = the reverse. An empty or absent edge-type list means
 * no filter.
 */
export async function readEdgesOf(
  q: Queryable,
  id: string,
  direction: 'out' | 'in',
  edgeTypes?: readonly string[]
): Promise<EdgeReadRow[]> {
  const selfCol = direction === 'out' ? 'from_id' : 'to_id';
  const connIdCol = direction === 'out' ? 'to_id' : 'from_id';
  const connTypeCol = direction === 'out' ? 'to_type' : 'from_type';
  let stmt = kq
    .selectFrom('links')
    .select([
      'id',
      'edge_type',
      sql<string>`${sql.ref(connIdCol)}`.as('conn_id'),
      sql<string>`${sql.ref(connTypeCol)}`.as('conn_type'),
      'mint_via',
      'provenance_class',
      'metadata',
      'created_at',
    ])
    .where(selfCol, '=', id);
  if (edgeTypes && edgeTypes.length > 0) {
    stmt = stmt.where(sql<boolean>`edge_type = ANY(${[...edgeTypes]})`);
  }
  const r = await runCompiled<EdgeReadRow>(q, stmt.orderBy('created_at', 'asc'));
  return r.rows;
}

/** UPDATE links SET metadata = metadata || patch WHERE id — existing keys the patch lacks are kept. */
export async function mergeLinkMetadata(q: Queryable, id: string, patch: Record<string, unknown>): Promise<void> {
  await runCompiled(q, kq.updateTable('links').set({ metadata: mergedMetadata(patch) }).where('id', '=', id));
}

/** True when an edge from `fromId` to `toId` of `edgeType` already exists. */
export async function linkExists(
  q: Queryable,
  triple: { fromId: string; toId: string; edgeType: string }
): Promise<boolean> {
  const r = await runCompiled(
    q,
    kq
      .selectFrom('links')
      .select(sql<number>`1`.as('one'))
      .where('from_id', '=', triple.fromId)
      .where('to_id', '=', triple.toId)
      .where('edge_type', '=', triple.edgeType)
  );
  return r.rows.length > 0;
}

/** DELETE one edge by id. Returns the affected row count. */
export async function deleteLinkById(q: Queryable, id: string): Promise<number> {
  const r = await runCompiled(q, kq.deleteFrom('links').where('id', '=', id));
  return r.rowCount ?? 0;
}

/** Move an edge's target and merge `patch` into its metadata, in one UPDATE. */
export async function repointLink(
  q: Queryable,
  id: string,
  toId: string,
  patch: Record<string, unknown>
): Promise<void> {
  await runCompiled(
    q,
    kq.updateTable('links').set({ to_id: toId, metadata: mergedMetadata(patch) }).where('id', '=', id)
  );
}

export interface CrossLaneDelete {
  createdBy: string;
  lanePrefix: string;
  defaultLane: string;
  /** predecessor_source values that mark a deliberate cross-lane override (kept). */
  keepPredecessorSources: readonly string[];
}

/**
 * DELETE the auto-minted context→context supersedes edges (stamped `createdBy`) whose two
 * endpoints sit in DIFFERENT handoff lanes, except an edge whose metadata.predecessor_source
 * is in `keepPredecessorSources`. Lane = SQL function mandrel_handoff_lane. Returns the count.
 */
export async function deleteCrossLaneSupersedes(q: Queryable, p: CrossLaneDelete): Promise<number> {
  const lane = (alias: string) => sql`mandrel_handoff_lane(${sql.ref(`${alias}.tags`)}, ${p.lanePrefix}, ${p.defaultLane})`;
  const r = await runCompiled(
    q,
    kq
      .deleteFrom('links as l')
      .using(['contexts as f', 'contexts as t'])
      .where('l.created_by', '=', p.createdBy)
      .where('l.edge_type', '=', 'supersedes')
      .where('l.from_type', '=', 'context')
      .where('l.to_type', '=', 'context')
      .whereRef('f.id', '=', 'l.from_id')
      .whereRef('t.id', '=', 'l.to_id')
      .where(sql<boolean>`${lane('f')} <> ${lane('t')}`)
      .where(
        sql<boolean>`COALESCE(l.metadata->>'predecessor_source', '') <> ALL(${[...p.keepPredecessorSources]}::text[])`
      )
  );
  return r.rowCount ?? 0;
}

/**
 * Append `entries` to the edge's metadata `changes` array and keep only the NEWEST `cap`
 * entries, in order.
 */
export async function appendLinkChanges(
  q: Queryable,
  id: string,
  entries: readonly unknown[],
  cap: number
): Promise<void> {
  await runCompiled(
    q,
    kq
      .updateTable('links')
      .set({
        metadata: sql`jsonb_set(
          metadata, '{changes}',
          COALESCE((
            SELECT jsonb_agg(x.e ORDER BY x.ord)
              FROM (
                SELECT t.e, t.ord
                  FROM jsonb_array_elements(
                         COALESCE(metadata->'changes', '[]'::jsonb) || ${JSON.stringify(entries)}::jsonb
                       ) WITH ORDINALITY AS t(e, ord)
                 ORDER BY t.ord DESC
                 LIMIT ${cap}
              ) x
          ), '[]'::jsonb))`,
      })
      .where('id', '=', id)
  );
}
