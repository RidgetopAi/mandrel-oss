/**
 * Archive contexts through mcp-server's `context_bulk_delete`, one call per project and at most
 * CONTEXT_BULK_DELETE_MAX_IDS ids per call. Used by `ContextService.bulkDeleteContexts`, which decides
 * WHICH rows (those inside the caller's scope); this file only sends them and sums the answers.
 */
import { CONTEXT_BULK_DELETE_MAX_IDS } from '@mandrel/contracts';
import { logger } from '../config/logger';
import { McpService } from './mcp';

/**
 * @param rows the live contexts to archive, each with the project it lives in
 * @param actor the logged-in username, forwarded as X-Actor-ID
 * @param userId the logged-in principals id, forwarded as the delegated-by header
 * @returns how many rows the op archived, summed over every call
 * @throws when a call fails or answers without a count; projects archived by earlier calls stay archived
 */
export async function archiveContextsViaMcp(
  rows: ReadonlyArray<{ id: string; project_id: string }>,
  actor?: string,
  userId?: string
): Promise<number> {
  const byProject = new Map<string, string[]>();
  for (const row of rows) {
    const list = byProject.get(row.project_id) ?? [];
    list.push(row.id);
    byProject.set(row.project_id, list);
  }

  let archivedTotal = 0;
  for (const [projectId, ids] of byProject) {
    for (let i = 0; i < ids.length; i += CONTEXT_BULK_DELETE_MAX_IDS) {
      // mcp-write-scope: self-scoped — `projectId` is the project these rows were just read from,
      // inside the caller's scope; the op archives only that project's live rows.
      const result = await McpService.callTool(
        'context_bulk_delete',
        { contextIds: ids.slice(i, i + CONTEXT_BULK_DELETE_MAX_IDS), projectId },
        actor,
        userId
      );
      const archived = result.success ? result.data?.archived : undefined;
      if (typeof archived !== 'number') {
        logger.error('Bulk delete contexts delegation failed', { projectId, error: result.error, data: result.data });
        throw new Error('Failed to bulk delete contexts');
      }
      archivedTotal += archived;
    }
  }
  return archivedTotal;
}
