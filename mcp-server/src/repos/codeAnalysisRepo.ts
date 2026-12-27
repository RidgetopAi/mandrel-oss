/**
 * codeAnalysisRepo — the ONLY SQL home of the two live code-analysis reads (project stats and
 * one analysis session's analytics). Every function takes a REQUIRED Queryable first (no
 * default) and reads no env. Moved verbatim out of handlers/codeAnalysis.ts: same SQL text,
 * same parameters, same order.
 */
import type { QueryResult } from 'pg';
import type { Queryable } from '../infra/db/unitOfWork.js';

/** The four project-stats result sets, in statement order. */
export interface ProjectAnalysisStatsRows {
    components: QueryResult;
    dependencies: QueryResult;
    files: QueryResult;
    complexity: QueryResult;
}

/** The two session-link result sets, in statement order. */
export interface AnalysisSessionLinkRows {
    components: QueryResult;
    links: QueryResult;
}

export async function readProjectAnalysisStatsRows(q: Queryable, projectId: string): Promise<ProjectAnalysisStatsRows> {
    const [components, dependencies, files, complexity] = await Promise.all([
        q.query('SELECT component_type, COUNT(*) as count FROM code_components WHERE project_id = $1 GROUP BY component_type', [projectId]),
        q.query('SELECT COUNT(*) as total, COUNT(*) FILTER (WHERE is_external = true) as external FROM code_dependencies WHERE project_id = $1', [projectId]),
        q.query('SELECT COUNT(DISTINCT file_path) as file_count FROM code_components WHERE project_id = $1', [projectId]),
        q.query('SELECT AVG(complexity_score) as avg_complexity, MAX(complexity_score) as max_complexity, SUM(lines_of_code) as total_loc FROM code_components WHERE project_id = $1', [projectId])
    ]);
    return { components, dependencies, files, complexity };
}

/** One analysis session joined to its development session; undefined when there is no such row. */
export async function readAnalysisSessionRow(q: Queryable, sessionId: string): Promise<any | undefined> {
    const result = await q.query(`
                SELECT 
                    cas.*,
                    s.agent_type as dev_session_type,
                    s.started_at as dev_session_started
                FROM code_analysis_sessions cas
                LEFT JOIN sessions s ON cas.development_session_id = s.id
                WHERE cas.id = $1
            `, [sessionId]);
    return result.rows[0];
}

export async function readAnalysisSessionLinkRows(q: Queryable, sessionId: string): Promise<AnalysisSessionLinkRows> {
    const [components, links] = await Promise.all([
        q.query('SELECT COUNT(*) as count FROM code_components WHERE last_analysis_session_id = $1', [sessionId]),
        q.query('SELECT COUNT(*) as count, link_type FROM analysis_session_links WHERE analysis_session_id = $1 GROUP BY link_type', [sessionId])
    ]);
    return { components, links };
}
