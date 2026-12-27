/**
 * codeAnalysisHandler.getSessionAnalytics no longer reads `code_metrics`.
 * The table is not part of the schema and nothing writes it, so the old
 * Promise.all rejected the whole call on every instance without a leftover table. Now:
 * metricsGenerated 0 / averageMetricValue 0 (shape kept), linkedComponents and sessionLinks
 * still computed from their own tables. DB-backed, against the disposable DB migrated to head.
 *
 * Mutation critic: restore the `FROM code_metrics` query in the handler -> the call rejects -> RED.
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { db } from '../config/database.js';
import { codeAnalysisHandler } from '../handlers/codeAnalysis.js';
import { requireScratchDb } from './helpers/scratchTestDb.js';

requireScratchDb('CAM');

const PROJECT_ID = 'ed195900-0000-4000-8000-0000000000a1';
const SESSION_ID = 'ed195900-0000-4000-8000-0000000000a2';
const ANALYSIS_ID = 'ed195900-0000-4000-8000-0000000000a3';
const COMPONENT_ID = 'ed195900-0000-4000-8000-0000000000a4';

describe('getSessionAnalytics without a code_metrics table', () => {
  beforeAll(async () => {
    await db.query(`INSERT INTO projects (id, name) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING`, [PROJECT_ID, 'dead-read-handler-fixture']);
    await db.query(`INSERT INTO sessions (id, project_id, agent_type, display_id) VALUES ($1,$2,'claude-code','dead-read-h') ON CONFLICT (id) DO NOTHING`, [SESSION_ID, PROJECT_ID]);
    await db.query(
      `INSERT INTO code_analysis_sessions (id, project_id, development_session_id, session_type) VALUES ($1,$2,$3,'full') ON CONFLICT (id) DO NOTHING`,
      [ANALYSIS_ID, PROJECT_ID, SESSION_ID],
    );
    await db.query(
      `INSERT INTO code_components (id, project_id, file_path, component_type, name, last_analysis_session_id) VALUES ($1,$2,'src/a.ts','function','a',$3) ON CONFLICT (id) DO NOTHING`,
      [COMPONENT_ID, PROJECT_ID, ANALYSIS_ID],
    );
    await db.query(
      `INSERT INTO analysis_session_links (project_id, analysis_session_id, link_type) VALUES ($1,$2,'analysis')`,
      [PROJECT_ID, ANALYSIS_ID],
    );
  });

  afterAll(async () => {
    await db.query('DELETE FROM analysis_session_links WHERE analysis_session_id = $1', [ANALYSIS_ID]);
    await db.query('DELETE FROM code_components WHERE id = $1', [COMPONENT_ID]);
    await db.query('DELETE FROM code_analysis_sessions WHERE id = $1', [ANALYSIS_ID]);
    await db.query('DELETE FROM sessions WHERE id = $1', [SESSION_ID]);
    await db.query('DELETE FROM projects WHERE id = $1', [PROJECT_ID]);
  });

  test('precondition: the migrated DB has no code_metrics table', async () => {
    const r = await db.query(`SELECT to_regclass('public.code_metrics') AS t`);
    expect(r.rows[0].t).toBeNull();
  });

  test('resolves with metricsGenerated 0 / averageMetricValue 0; linkedComponents and sessionLinks still computed', async () => {
    const out = await codeAnalysisHandler.getSessionAnalytics(ANALYSIS_ID);
    expect(out.id).toBe(ANALYSIS_ID);
    expect(out.metricsGenerated).toBe(0);
    expect(out.averageMetricValue).toBe(0);
    expect(out.linkedComponents).toBe(1);
    expect(out.sessionLinks).toEqual([{ count: '1', link_type: 'analysis' }]);
  });
});
