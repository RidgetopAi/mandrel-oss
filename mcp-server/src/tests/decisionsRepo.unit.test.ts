/**
 * decisionsRepo — DB-free SQL pin. Each repo function runs on a recording Queryable; the SQL text
 * (whitespace runs collapsed to one space, the embedding column a literal name) and the parameter
 * array are asserted against committed literals equal to the statements as they stood in the handler.
 */
import { describe, expect, it } from 'vitest';
import type { Queryable } from '../infra/db/unitOfWork.js';
import {
  answerDecisionRow,
  archiveDecisionRow,
  discussDecisionRow,
  getDecisionRowById,
  insertDecision,
  probeDecisionArchived,
  probeDecisionExists,
  readDecisionForAnswer,
  readDecisionForDiscuss,
  readDecisionOpenShape,
  restoreDecisionRow,
  setDecisionEmbedding,
} from '../repos/decisionsRepo.js';

interface Recorded { text: string; values: unknown[] | undefined }

function recorder(): { q: Queryable; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const q = {
    query: async (text: string, values?: unknown[]) => {
      calls.push({ text: String(text).replace(/\s+/g, ' ').trim(), values });
      return { rows: [], rowCount: 0 };
    },
  } as unknown as Queryable;
  return { q, calls };
}

describe('decisionsRepo — compiled SQL', () => {
  it('insertDecision', async () => {
    const { q, calls } = recorder();
    await insertDecision(q, 'embedding_col', {
      projectId: 'P', sessionId: 'S', decisionType: 'architecture', title: 'T', description: 'D', rationale: 'R',
      problemStatement: 'PS', successCriteria: 'SC', alternativesConsideredJson: '[]', decidedBy: 'DB',
      stakeholders: ['a'], impactLevel: 'high', affectedComponents: ['c'], tags: ['t'], category: 'cat',
      implementationStatus: 'planned', outcomeStatus: 'unknown', outcomeNotes: 'ON', lessonsLearned: 'LL',
      embeddingLiteral: '[1,2]', metadataJson: '{}', answerStatus: 'open', question: 'Q', optionsJson: '[]',
      deadline: '2026-01-01',
    });
    expect(calls).toEqual([{
      text:
        'INSERT INTO technical_decisions ( project_id, session_id, decision_type, title, description, rationale, ' +
        'problem_statement, success_criteria, alternatives_considered, decided_by, stakeholders, impact_level, ' +
        'affected_components, tags, category, implementation_status, outcome_status, outcome_notes, lessons_learned, ' +
        'embedding_col, metadata, answer_status, question, options, deadline ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ' +
        "$9, $10, $11, $12, $13, $14, $15, COALESCE($16, 'planned'), COALESCE($17, 'unknown'), $18, $19, $20::vector, " +
        "COALESCE($21, '{}'::jsonb), COALESCE($22, 'decided'), $23, COALESCE($24, '[]'::jsonb), $25) RETURNING *",
      values: [
        'P', 'S', 'architecture', 'T', 'D', 'R', 'PS', 'SC', '[]', 'DB', ['a'], 'high', ['c'], ['t'], 'cat',
        'planned', 'unknown', 'ON', 'LL', '[1,2]', '{}', 'open', 'Q', '[]', '2026-01-01',
      ],
    }]);
  });

  it('readDecisionOpenShape', async () => {
    const { q, calls } = recorder();
    await readDecisionOpenShape(q, 'D');
    expect(calls).toEqual([{ text: 'SELECT question, options FROM technical_decisions WHERE id = $1', values: ['D'] }]);
  });

  it('setDecisionEmbedding', async () => {
    const { q, calls } = recorder();
    await setDecisionEmbedding(q, 'embedding_col', '[1,2]', 'D');
    expect(calls).toEqual([{
      text: 'UPDATE technical_decisions SET embedding_col = $1::vector WHERE id = $2',
      values: ['[1,2]', 'D'],
    }]);
  });

  it('readDecisionForAnswer', async () => {
    const { q, calls } = recorder();
    await readDecisionForAnswer(q, 'D');
    expect(calls).toEqual([{
      text: 'SELECT answer_status, options, alternatives_considered FROM technical_decisions WHERE id = $1',
      values: ['D'],
    }]);
  });

  it('answerDecisionRow', async () => {
    const { q, calls } = recorder();
    await answerDecisionRow(q, { decisionId: 'D', option: 'opt', answeredBy: 'who', note: 'N', alternativesConsideredJson: '[1]' });
    expect(calls).toEqual([{
      text:
        "UPDATE technical_decisions SET chosen = $1, answered_at = CURRENT_TIMESTAMP, answered_by = $2, " +
        "answer_status = 'decided', answer_note = $3, alternatives_considered = $4::jsonb, " +
        "updated_at = CURRENT_TIMESTAMP WHERE id = $5 AND answer_status <> 'decided' RETURNING *",
      values: ['opt', 'who', 'N', '[1]', 'D'],
    }]);
  });

  it('readDecisionForDiscuss', async () => {
    const { q, calls } = recorder();
    await readDecisionForDiscuss(q, 'D');
    expect(calls).toEqual([{
      text: 'SELECT answer_status, answer_note FROM technical_decisions WHERE id = $1',
      values: ['D'],
    }]);
  });

  it('discussDecisionRow', async () => {
    const { q, calls } = recorder();
    await discussDecisionRow(q, 'D', 'note');
    expect(calls).toEqual([{
      text:
        "UPDATE technical_decisions SET answer_status = 'discussing', answer_note = $1, " +
        "updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND answer_status <> 'decided' RETURNING *",
      values: ['note', 'D'],
    }]);
  });

  it('getDecisionRowById — without and with the project filter', async () => {
    const { q, calls } = recorder();
    await getDecisionRowById(q, 'D');
    await getDecisionRowById(q, 'D', 'P');
    expect(calls).toEqual([
      { text: 'SELECT * FROM technical_decisions WHERE id = $1', values: ['D'] },
      { text: 'SELECT * FROM technical_decisions WHERE id = $1 AND project_id = $2', values: ['D', 'P'] },
    ]);
  });

  it('archiveDecisionRow', async () => {
    const { q, calls } = recorder();
    await archiveDecisionRow(q, 'D', 'P');
    expect(calls).toEqual([{
      text:
        'UPDATE technical_decisions SET archived_at = now() WHERE id = $1 AND project_id = $2 ' +
        'AND archived_at IS NULL RETURNING id::text AS id, archived_at',
      values: ['D', 'P'],
    }]);
  });

  it('probeDecisionArchived', async () => {
    const { q, calls } = recorder();
    await probeDecisionArchived(q, 'D', 'P');
    expect(calls).toEqual([{
      text: 'SELECT id::text AS id, archived_at FROM technical_decisions WHERE id = $1 AND project_id = $2',
      values: ['D', 'P'],
    }]);
  });

  it('restoreDecisionRow', async () => {
    const { q, calls } = recorder();
    await restoreDecisionRow(q, 'D', 'P');
    expect(calls).toEqual([{
      text:
        'UPDATE technical_decisions SET archived_at = NULL WHERE id = $1 AND project_id = $2 ' +
        'AND archived_at IS NOT NULL RETURNING id::text AS id',
      values: ['D', 'P'],
    }]);
  });

  it('probeDecisionExists', async () => {
    const { q, calls } = recorder();
    await probeDecisionExists(q, 'D', 'P');
    expect(calls).toEqual([{
      text: 'SELECT id::text AS id FROM technical_decisions WHERE id = $1 AND project_id = $2',
      values: ['D', 'P'],
    }]);
  });
});
