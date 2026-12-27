/**
 * RECALL ORACLE HELPERS, PART 2 (PLAN-v2 W3.3) — seed the task + decision corpus and snapshot what
 * a task/decision search function returns for it. Corpus and golden: tests/fixtures/
 * recallOracle.taskDecision.*. The diff (compareRecall / describeDiff) and the env refusal
 * (assertRankingEnvPristine, which also covers SEARCH_TASK_*) are the context oracle's, reused.
 *
 * THE A/B SHAPE. `searchTasks` / `searchDecisions` are ANY functions with the handlers' signatures.
 * A later punch seeds one corpus, runs the frozen handler SQL and the new repo against it, and
 * compareRecall(old, new) must report equal. Nothing here imports a handler's value.
 *
 * NO CLOCK MARGIN CHECK, ON PURPOSE. Neither ranking reads NOW() (cosine + boost, then the stored
 * timestamp), so a moving clock cannot reorder anything; only the stored ages matter and those are
 * fixed at seed time.
 */
import type { SearchTasksRequest } from '../../handlers/tasks.js';
import type { SearchDecisionsRequest } from '../../handlers/decisions.js';
import type { Task } from '../../types/task.js';
import type { TechnicalDecision } from '../../handlers/decisions.js';
import { activeEmbeddingColumn, conceptEmbedding, embedDim } from './embedGeometry.js';
import type { OracleDb } from './recallOracle.js';
import type { RecallSnapshot } from './recallOracle.js';
import {
  TD_PROJECT_NAME, deriveId, idHex, tdProjectId,
  type TdCorpus, type TdQuery,
} from '../fixtures/recallOracle.taskDecision.corpus.js';

export type TaskSearch = (request: SearchTasksRequest) => Promise<Task[]>;
export type DecisionSearch = (request: SearchDecisionsRequest) => Promise<TechnicalDecision[]>;

export interface TdSeeded {
  projectId: string;
  cleanup: () => Promise<void>;
}

async function wipe(q: OracleDb, corpus: TdCorpus): Promise<void> {
  const pid = tdProjectId();
  await q.query('DELETE FROM tasks WHERE id = ANY($1::uuid[]) OR project_id = $2::uuid',
    [corpus.tasks.map((r) => deriveId(r.key)), pid]);
  await q.query('DELETE FROM technical_decisions WHERE id = ANY($1::uuid[]) OR project_id = $2::uuid',
    [corpus.decisions.map((r) => deriveId(r.key)), pid]);
  await q.query('DELETE FROM projects WHERE id = $1::uuid OR name = $2', [pid, TD_PROJECT_NAME]);
}

const vectorLiteral = (concept: string | null): string | null => {
  if (concept === null) return null;
  const v = conceptEmbedding(concept);
  if (v.length !== embedDim()) throw new Error('recallOracleTaskDecision: vector geometry does not match the active embedder');
  return `[${v.join(',')}]`;
};

/**
 * Seed the corpus: one project, then EVERY task in ONE INSERT and EVERY decision in ONE INSERT, so
 * rows of equal age share one timestamp. Vectors go to the ACTIVE embedder's column at its geometry;
 * an un-embedded row writes NULL there. Leftovers from an earlier run are wiped first (ids derived).
 */
export async function seedTaskDecisionCorpus(q: OracleDb, corpus: TdCorpus): Promise<TdSeeded> {
  await wipe(q, corpus);
  const pid = tdProjectId();
  await q.query(
    `INSERT INTO projects (id, name, description, metadata) VALUES ($1, $2, 'recall oracle task/decision corpus', '{}'::jsonb)`,
    [pid, TD_PROJECT_NAME],
  );
  const col = activeEmbeddingColumn();

  const taskRows = corpus.tasks.map((r) => ({
    id: deriveId(r.key), title: r.title, description: r.description, tags: r.tags,
    vec: vectorLiteral(r.concept), age_days: r.ageDays, archived: r.archived === true,
  }));
  await q.query(
    `INSERT INTO tasks (id, project_id, title, description, tags, ${col}, created_at, archived_at)
     SELECT x.id, $2::uuid, x.title, x.description, x.tags, x.vec::vector,
            NOW() - (x.age_days * INTERVAL '1 day'),
            CASE WHEN x.archived THEN NOW() ELSE NULL END
       FROM jsonb_to_recordset($1::jsonb)
         AS x(id uuid, title text, description text, tags text[], vec text, age_days int, archived boolean)`,
    [JSON.stringify(taskRows), pid],
  );

  const decisionRows = corpus.decisions.map((r) => ({
    id: deriveId(r.key), decision_type: r.decisionType, title: r.title, description: r.description,
    rationale: r.rationale, tags: r.tags, vec: vectorLiteral(r.concept), age_days: r.ageDays,
    archived: r.archived === true,
  }));
  await q.query(
    `INSERT INTO technical_decisions (id, project_id, decision_type, title, description, rationale, tags, ${col}, decision_date, archived_at)
     SELECT x.id, $2::uuid, x.decision_type, x.title, x.description, x.rationale, x.tags, x.vec::vector,
            NOW() - (x.age_days * INTERVAL '1 day'),
            CASE WHEN x.archived THEN NOW() ELSE NULL END
       FROM jsonb_to_recordset($1::jsonb)
         AS x(id uuid, decision_type text, title text, description text, rationale text,
              tags text[], vec text, age_days int, archived boolean)`,
    [JSON.stringify(decisionRows), pid],
  );

  return { projectId: pid, cleanup: () => wipe(q, corpus) };
}

const queryText = (q: TdQuery): string =>
  typeof q.query === 'string' ? q.query : idHex(q.query.idPrefixOf).slice(0, q.query.length);

/** The real SearchTasksRequest for a task query. Asks for exactly the page (no probe row: no margin check). */
export function buildTaskRequest(q: TdQuery): SearchTasksRequest {
  const req: SearchTasksRequest = { projectId: tdProjectId(), query: queryText(q), limit: q.limit };
  if (q.includeArchived) req.includeArchived = true;
  return req;
}

/** The real SearchDecisionsRequest for a decision query. */
export function buildDecisionRequest(q: TdQuery): SearchDecisionsRequest {
  const req: SearchDecisionsRequest = { projectId: tdProjectId(), query: queryText(q), limit: q.limit };
  if (q.offset) req.offset = q.offset;
  if (q.includeArchived) req.includeArchived = true;
  if (q.sortDirection) req.sortDirection = q.sortDirection;
  if (q.decisionType) req.decisionType = q.decisionType as SearchDecisionsRequest['decisionType'];
  return req;
}

/**
 * Run every corpus query through its search function and record the ordered fixture keys. A returned
 * id that is not a corpus row is an error: queries are project-scoped, so a stranger means the seed
 * was polluted and the snapshot would be meaningless.
 */
export async function taskDecisionSnapshot(
  fns: { searchTasks: TaskSearch; searchDecisions: DecisionSearch },
  corpus: TdCorpus,
): Promise<RecallSnapshot> {
  const keyOf = new Map<string, string>(
    [...corpus.tasks, ...corpus.decisions].map((r) => [deriveId(r.key), r.key] as const),
  );
  const queries: RecallSnapshot['queries'] = {};
  for (const q of corpus.queries) {
    const rows: Array<{ id: string }> = q.table === 'task'
      ? await fns.searchTasks(buildTaskRequest(q))
      : await fns.searchDecisions(buildDecisionRequest(q));
    const keys = rows.slice(0, q.limit).map((r) => {
      const k = keyOf.get(r.id);
      if (!k) throw new Error(`taskDecisionSnapshot: query ${q.key} returned a row that is not in the corpus (${r.id})`);
      return k;
    });
    queries[q.key] = { keys, scores: [], nextScore: null };
  }
  return { queries };
}
