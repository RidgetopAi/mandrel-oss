/**
 * Hand-written row type for the `links` table (migration 049, widened by 085). Columns come from
 * the migrations; `provenance_class` is a STORED GENERATED column over `mint_via`, so it is
 * readable and never written. `repos/linksRepo.ts` binds it with `kq.withTables<...>()`, which
 * keeps the shared compiler table map (queryCompiler.ts) untouched.
 */
import type { Generated, ColumnType } from 'kysely';

export interface LinksTable {
  id: Generated<string>;
  from_id: string;
  from_type: string;
  to_id: string;
  to_type: string;
  edge_type: string;
  project_id: string | null;
  created_at: Generated<Date>;
  created_by: string | null;
  /** jsonb: written through a `::jsonb` cast expression, read back as a parsed object. */
  metadata: ColumnType<Record<string, unknown>, unknown, unknown>;
  mint_via: string;
  /** Generated declared | guessed | unclassified; never written. */
  provenance_class: ColumnType<string | null, never, never>;
}

/** The slice of `contexts` the cross-lane repair joins on. */
export interface ContextsLaneTable {
  id: string;
  tags: string[] | null;
}
