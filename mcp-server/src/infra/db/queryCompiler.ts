/**
 * queryCompiler — Kysely used ONLY as a SQL compiler (W3.3). It builds a Kysely instance over the
 * Postgres adapter, the Postgres query compiler and Kysely's dummy driver, so it can never open a
 * connection. A repo builds a query with {@link kq}, then {@link runCompiled} sends the compiled
 * `{ sql, parameters }` through the CALLER's Queryable. Kysely's own execute / transaction APIs
 * are never used: the unit of work stays the only owner of a transaction.
 *
 * Table types below are written by hand from the migrated columns. The six core tables' types are
 * generated: see tables/coreTables.generated.ts (`npm run db:types`); adopting them here is later W3.3 work.
 */
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type Compilable,
  type Generated,
} from 'kysely';
import type { QueryResult, QueryResultRow } from 'pg';
import type { Queryable } from './unitOfWork.js';

/** principal_project_state (migration 131). */
export interface PrincipalProjectStateTable {
  principal_id: string;
  scope_key: string;
  project_id: string;
  key_kind: string;
  updated_at: Generated<Date>;
}

/** branch_memberships (migration 086, source CHECK widened by 090). */
export interface BranchMembershipsTable {
  record_id: string;
  record_type: string;
  spine_id: string;
  spine_type: string;
  attached_to_id: string;
  attached_to_type: string;
  source: string;
  project_id: string;
  created_at: Generated<Date>;
}

/** branch_membership_moves (migration 090). */
export interface BranchMembershipMovesTable {
  id: Generated<string>;
  record_id: string;
  project_id: string;
  from_spine_id: string | null;
  to_spine_id: string | null;
  actor: string;
  moved_at: Generated<Date>;
  reason: string | null;
}

/** The tables the compiler knows. */
export interface CompilerTables {
  branch_memberships: BranchMembershipsTable;
  branch_membership_moves: BranchMembershipMovesTable;
  principal_project_state: PrincipalProjectStateTable;
}

/** Query builder bound to the dummy driver: it can compile, and cannot connect. */
export const kq: Kysely<CompilerTables> = new Kysely<CompilerTables>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});

/** Compile `query` and run it as `q.query(sql, parameters)` on the caller's Queryable. */
export async function runCompiled<R extends QueryResultRow = any>(
  q: Queryable,
  query: Compilable<unknown>
): Promise<QueryResult<R>> {
  const compiled = query.compile();
  return q.query<R>(compiled.sql, [...compiled.parameters]);
}
