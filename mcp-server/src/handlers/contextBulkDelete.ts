/**
 * The route-level handler of `context_bulk_delete`. Archives the LIVE contexts of ONE project among
 * `contextIds` in a single unit of work (one op_events row). Ids of another project, already archived,
 * or unknown are skipped: never an error, and never touched. Answers the count and the archived ids.
 *
 * Its own module so the context route file does not grow; `ContextRoutes.handleBulkDelete` delegates here.
 */
import { db } from '../config/database.js';
import { formatMcpError, type McpResponse } from '../utils/mcpFormatter.js';
import { opCall } from '../services/callerOpCall.js';
import { runBulkContextArchive, archiveCallOf, type ArchiveRouteContext } from '../services/archiveUow.js';

export async function handleContextBulkDelete(
  args: { contextIds: string[]; projectId?: string },
  context: ArchiveRouteContext | undefined,
  requireProjectId: (projectId: string | undefined) => Promise<string>,
): Promise<McpResponse> {
  try {
    const projectId = await requireProjectId(args.projectId);
    const archived = await runBulkContextArchive(db, args.contextIds, projectId, archiveCallOf(context));
    return {
      content: [{ type: 'text',
        text: `Archived ${archived.length} of ${args.contextIds.length} requested contexts (soft-delete)\n` +
              `Hidden from search/recent but NOT deleted. Restore one with: ${opCall('context_restore', { contextId: '<id>' }, '(contextId="<id>")')}` }],
      structuredContent: { action: 'archived', archived: archived.length, contextIds: archived },
    };
  } catch (error) {
    return formatMcpError(error as Error, 'context_bulk_delete');
  }
}
