/**
 * decisionsRepo (part 2) — DB-free SQL pin for the update, the nine stats aggregates and the
 * duplicate check. Each runs on a recording Queryable; the SQL text (whitespace runs collapsed
 * to one space) and the parameter array are asserted against committed literals equal to the
 * statements as they stood in handlers/decisions.ts.
 */
import { describe, expect, it } from 'vitest';
import type { Queryable } from '../infra/db/unitOfWork.js';
import {
  countDecisionOutcomes,
  countDecisionsByImpact,
  countDecisionsByImplementationStatus,
  countDecisionsByProject,
  countDecisionsByStatus,
  countDecisionsByType,
  countDecisionsInProject,
  countProjectsWithDecisions,
  countRecentDecisions,
  findSimilarDecision,
  updateDecisionReturning,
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

const NOT_ARCHIVED = ' AND archived_at IS NULL';
const NOT_ARCHIVED_TD = ' AND td.archived_at IS NULL';

describe('decisionsRepo reads — compiled SQL', () => {
  it('updateDecisionReturning with two set clauses', async () => {
    const { q, calls } = recorder();
    await updateDecisionReturning(q, {
      setClauses: ['title = $1', 'updated_at = CURRENT_TIMESTAMP'],
      values: ['New', 'D'],
      idParamIndex: 2,
    });
    expect(calls).toEqual([{
      text: 'UPDATE technical_decisions SET title = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING *',
      values: ['New', 'D'],
    }]);
  });

  for (const includeArchived of [false, true]) {
    const f = includeArchived ? '' : NOT_ARCHIVED;
    const ftd = includeArchived ? '' : NOT_ARCHIVED_TD;
    describe(`stats, includeArchived=${includeArchived}`, () => {
      it('countDecisionsInProject', async () => {
        const { q, calls } = recorder();
        await countDecisionsInProject(q, 'P', includeArchived);
        expect(calls).toEqual([{
          text: `SELECT COUNT(*) as count FROM technical_decisions WHERE project_id = $1${f}`,
          values: ['P'],
        }]);
      });

      it('countDecisionsByType', async () => {
        const { q, calls } = recorder();
        await countDecisionsByType(q, 'P', includeArchived);
        expect(calls).toEqual([{
          text: `SELECT decision_type, COUNT(*) as count FROM technical_decisions WHERE project_id = $1${f} GROUP BY decision_type ORDER BY count DESC`,
          values: ['P'],
        }]);
      });

      it('countDecisionsByStatus', async () => {
        const { q, calls } = recorder();
        await countDecisionsByStatus(q, 'P', includeArchived);
        expect(calls).toEqual([{
          text: `SELECT status, COUNT(*) as count FROM technical_decisions WHERE project_id = $1${f} GROUP BY status`,
          values: ['P'],
        }]);
      });

      it('countDecisionsByImpact', async () => {
        const { q, calls } = recorder();
        await countDecisionsByImpact(q, 'P', includeArchived);
        expect(calls).toEqual([{
          text:
            `SELECT impact_level, COUNT(*) as count FROM technical_decisions WHERE project_id = $1${f} GROUP BY impact_level ` +
            "ORDER BY CASE impact_level WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'medium' THEN 3 WHEN 'low' THEN 4 END",
          values: ['P'],
        }]);
      });

      it('countDecisionsByImplementationStatus', async () => {
        const { q, calls } = recorder();
        await countDecisionsByImplementationStatus(q, 'P', includeArchived, ['planned', 'implemented']);
        expect(calls).toEqual([{
          text:
            `SELECT implementation_status, COUNT(*) as count FROM technical_decisions WHERE project_id = $1${f} ` +
            'GROUP BY implementation_status ORDER BY array_position($2::text[], implementation_status) NULLS LAST',
          values: ['P', ['planned', 'implemented']],
        }]);
      });

      it('countDecisionOutcomes', async () => {
        const { q, calls } = recorder();
        await countDecisionOutcomes(q, 'P', includeArchived);
        expect(calls).toEqual([{
          text:
            `SELECT outcome_status, COUNT(*) as count FROM technical_decisions WHERE project_id = $1 AND outcome_status != 'unknown'${f} ` +
            'GROUP BY outcome_status',
          values: ['P'],
        }]);
      });

      it('countRecentDecisions', async () => {
        const { q, calls } = recorder();
        await countRecentDecisions(q, 'P', includeArchived);
        expect(calls).toEqual([{
          text:
            "SELECT COUNT(*) as count FROM technical_decisions WHERE project_id = $1 AND decision_date > NOW() - INTERVAL '30 days'" + f,
          values: ['P'],
        }]);
      });

      it('countDecisionsByProject', async () => {
        const { q, calls } = recorder();
        await countDecisionsByProject(q, includeArchived);
        expect(calls).toEqual([{
          text:
            'SELECT p.name as project_name, COUNT(td.id) as count FROM technical_decisions td JOIN projects p ON td.project_id = p.id ' +
            `WHERE true${ftd} GROUP BY p.id, p.name ORDER BY count DESC`,
          values: undefined,
        }]);
      });

      it('countProjectsWithDecisions', async () => {
        const { q, calls } = recorder();
        await countProjectsWithDecisions(q, includeArchived);
        expect(calls).toEqual([{
          text: `SELECT COUNT(DISTINCT project_id) as count FROM technical_decisions WHERE true${f}`,
          values: undefined,
        }]);
      });
    });
  }

  it('findSimilarDecision', async () => {
    const { q, calls } = recorder();
    await findSimilarDecision(q, 'P', 'architecture', 'T');
    expect(calls).toEqual([{
      text:
        'SELECT * FROM technical_decisions WHERE project_id = $1 AND decision_type = $2 AND similarity(title, $3) > 0.7 ' +
        "-- 'id DESC' makes the pick reproducible. With several equally-similar " +
        '-- titles above the floor, "which duplicate did it find" was decided by physical row ' +
        '-- order, so the same create could report a different existing decision run to run. ' +
        'ORDER BY similarity(title, $3) DESC, id DESC LIMIT 1',
      values: ['P', 'architecture', 'T'],
    }]);
  });
});
