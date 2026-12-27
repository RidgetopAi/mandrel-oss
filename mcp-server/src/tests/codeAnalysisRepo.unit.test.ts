import { describe, it, expect } from 'vitest';
import type { Pool } from 'pg';
import type { Queryable } from '../infra/db/unitOfWork.js';
import {
    readProjectAnalysisStatsRows,
    readAnalysisSessionRow,
    readAnalysisSessionLinkRows
} from '../repos/codeAnalysisRepo.js';
import { CodeAnalysisHandler } from '../handlers/codeAnalysis.js';

const collapse = (s: string): string => s.replace(/\s+/g, ' ').trim();

type Responder = (sql: string) => any[];

function recorder(responder: Responder) {
    const calls: { sql: string; values: any[] | undefined }[] = [];
    return {
        calls,
        async query(sql: string, values?: any[]) {
            const text = collapse(sql);
            calls.push({ sql: text, values });
            return { rows: responder(text) };
        }
    } as unknown as Queryable & { calls: typeof calls };
}

function fakePool(responder: Responder) {
    const client = recorder(responder);
    let released = 0;
    const pool = {
        connect: async () => ({ query: client.query.bind(client), release: () => { released++; } })
    } as unknown as Pool;
    return { pool, calls: client.calls, released: () => released };
}

const STATS_SQL = [
    'SELECT component_type, COUNT(*) as count FROM code_components WHERE project_id = $1 GROUP BY component_type',
    'SELECT COUNT(*) as total, COUNT(*) FILTER (WHERE is_external = true) as external FROM code_dependencies WHERE project_id = $1',
    'SELECT COUNT(DISTINCT file_path) as file_count FROM code_components WHERE project_id = $1',
    'SELECT AVG(complexity_score) as avg_complexity, MAX(complexity_score) as max_complexity, SUM(lines_of_code) as total_loc FROM code_components WHERE project_id = $1'
];
const SESSION_SQL = collapse(`
    SELECT cas.*, s.agent_type as dev_session_type, s.started_at as dev_session_started
    FROM code_analysis_sessions cas
    LEFT JOIN sessions s ON cas.development_session_id = s.id
    WHERE cas.id = $1`);
const LINK_SQL = [
    'SELECT COUNT(*) as count FROM code_components WHERE last_analysis_session_id = $1',
    'SELECT COUNT(*) as count, link_type FROM analysis_session_links WHERE analysis_session_id = $1 GROUP BY link_type'
];

describe('codeAnalysisRepo readers', () => {
    it('readProjectAnalysisStatsRows runs the four stats statements in order, each bound to [projectId]', async () => {
        const q = recorder(() => []);
        const out = await readProjectAnalysisStatsRows(q, 'p1');
        expect(q.calls.map(c => c.sql)).toEqual(STATS_SQL);
        expect(q.calls.map(c => c.values)).toEqual([['p1'], ['p1'], ['p1'], ['p1']]);
        expect(Object.keys(out)).toEqual(['components', 'dependencies', 'files', 'complexity']);
    });

    it('readAnalysisSessionRow runs the session join and returns undefined for no row', async () => {
        const q = recorder(() => []);
        expect(await readAnalysisSessionRow(q, 's1')).toBeUndefined();
        expect(q.calls).toEqual([{ sql: SESSION_SQL, values: ['s1'] }]);
        const q2 = recorder(() => [{ id: 's1' }]);
        expect(await readAnalysisSessionRow(q2, 's1')).toEqual({ id: 's1' });
    });

    it('readAnalysisSessionLinkRows runs the two counts bound to [sessionId]', async () => {
        const q = recorder(() => []);
        await readAnalysisSessionLinkRows(q, 's1');
        expect(q.calls.map(c => c.sql)).toEqual(LINK_SQL);
        expect(q.calls.map(c => c.values)).toEqual([['s1'], ['s1']]);
    });
});

describe('CodeAnalysisHandler over the repo', () => {
    it('getProjectAnalysisStats over NULL aggregates returns zeros, sums componentsByType, releases once', async () => {
        const f = fakePool(sql => {
            if (sql.includes('GROUP BY component_type')) return [
                { component_type: 'function', count: '3' },
                { component_type: 'class', count: '2' }
            ];
            if (sql.includes('code_dependencies')) return [{ total: null, external: null }];
            if (sql.includes('file_count')) return [{ file_count: null }];
            return [{ avg_complexity: null, max_complexity: null, total_loc: null }];
        });
        const out = await new CodeAnalysisHandler(f.pool).getProjectAnalysisStats('p1');
        expect(out).toEqual({
            totalComponents: 5,
            componentsByType: { function: 3, class: 2 },
            totalDependencies: 0,
            externalDependencies: 0,
            filesAnalyzed: 0,
            averageComplexity: 0,
            maxComplexity: 0,
            totalLinesOfCode: 0
        });
        expect(f.released()).toBe(1);
    });

    it('getSessionAnalytics for an unknown session throws after one statement and releases', async () => {
        const f = fakePool(() => []);
        await expect(new CodeAnalysisHandler(f.pool).getSessionAnalytics('nope'))
            .rejects.toThrow('Analysis session not found: nope');
        expect(f.calls).toHaveLength(1);
        expect(f.released()).toBe(1);
    });

    it('getSessionAnalytics for a known session returns the row, parsed linkedComponents and link rows', async () => {
        const links = [{ count: '2', link_type: 'created' }];
        const f = fakePool(sql => {
            if (sql === SESSION_SQL) return [{ id: 's1', dev_session_type: 'x' }];
            if (sql === LINK_SQL[0]) return [{ count: '4' }];
            return links;
        });
        const out = await new CodeAnalysisHandler(f.pool).getSessionAnalytics('s1');
        expect(out).toEqual({
            id: 's1',
            dev_session_type: 'x',
            linkedComponents: 4,
            metricsGenerated: 0,
            averageMetricValue: 0,
            sessionLinks: links
        });
        expect(f.calls).toHaveLength(3);
        expect(f.released()).toBe(1);
    });
});
