import type { Pool } from 'pg';
import { db } from '../config/database.js';
import { logger } from '../utils/logger.js';
import {
    readProjectAnalysisStatsRows,
    readAnalysisSessionRow,
    readAnalysisSessionLinkRows
} from '../repos/codeAnalysisRepo.js';

export class CodeAnalysisHandler {
    constructor(private pool: Pool = db) {}

    async getProjectAnalysisStats(projectId: string): Promise<any> {
        logger.info(`📊 Getting code analysis stats for project ${projectId}`);

        const client = await this.pool.connect();
        try {
            const rows = await readProjectAnalysisStatsRows(client, projectId);

            const componentsByType = rows.components.rows.reduce((acc, row) => {
                acc[row.component_type] = parseInt(row.count);
                return acc;
            }, {});

            const deps = rows.dependencies.rows[0];
            const files = rows.files.rows[0];
            const complexity = rows.complexity.rows[0];

            return {
                totalComponents: Object.values(componentsByType).reduce((a: any, b: any) => a + b, 0),
                componentsByType,
                totalDependencies: parseInt(deps.total) || 0,
                externalDependencies: parseInt(deps.external) || 0,
                filesAnalyzed: parseInt(files.file_count) || 0,
                averageComplexity: parseFloat(complexity.avg_complexity) || 0,
                maxComplexity: parseInt(complexity.max_complexity) || 0,
                totalLinesOfCode: parseInt(complexity.total_loc) || 0
            };
        } finally {
            client.release();
        }
    }

    async getSessionAnalytics(sessionId: string): Promise<any> {
        logger.info(`📊 Getting analytics for analysis session ${sessionId}`);

        const client = await this.pool.connect();
        try {
            const session = await readAnalysisSessionRow(client, sessionId);

            if (session === undefined) {
                throw new Error(`Analysis session not found: ${sessionId}`);
            }

            // Get linked components and metrics
            const linkRows = await readAnalysisSessionLinkRows(client, sessionId);

            return {
                ...session,
                linkedComponents: parseInt(linkRows.components.rows[0].count) || 0,
                // No code_metrics table in the schema: constant 0 keeps the response shape.
                metricsGenerated: 0,
                averageMetricValue: 0,
                sessionLinks: linkRows.links.rows
            };
        } finally {
            client.release();
        }
    }
}

// Export singleton instance
export const codeAnalysisHandler = new CodeAnalysisHandler();
