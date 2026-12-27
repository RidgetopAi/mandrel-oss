/**
 * The route-level handlers of `mandrel_feedback` and `branch_pin`. Both write for the call's
 * principal in one unit of work (services/feedbackUow.ts, services/branchPinUow.ts); a call with no
 * resolved principal is refused and nothing is written.
 */
import { db } from '../config/database.js';
import { formatMcpError, type McpResponse } from '../utils/mcpFormatter.js';
import { runFeedback } from '../services/feedbackUow.js';
import { runBranchPin } from '../services/branchPinUow.js';
import { BRANCH_PIN_MAX } from '../config/branchPinConfig.js';
import { FEEDBACK_SEVERITIES, FEEDBACK_TYPES } from '@mandrel/contracts';
import type { CallContext } from '../identity/callContext.js';

type Ctx = { call?: CallContext } | undefined;

export async function handleFeedback(
  args: { message: string; type?: string; severity?: string; page?: string; username?: string },
  context: Ctx,
): Promise<McpResponse> {
  try {
    const record = await runFeedback(
      db,
      { ...args, type: args.type ?? FEEDBACK_TYPES[0], severity: args.severity ?? FEEDBACK_SEVERITIES[1] },
      context?.call,
    );
    return {
      content: [{ type: 'text', text: `Feedback recorded (${record.type}, ${record.severity}): ${record.id}` }],
      structuredContent: { action: 'feedback', feedback: record },
    };
  } catch (error) {
    return formatMcpError(error as Error, 'mandrel_feedback');
  }
}

export async function handleBranchPin(
  args: { spineId: string; projectId: string; pinned?: boolean; max?: number },
  context: Ctx,
): Promise<McpResponse> {
  try {
    const pinned = args.pinned ?? true;
    const cap = Math.min(args.max ?? BRANCH_PIN_MAX, BRANCH_PIN_MAX);
    const outcome = await runBranchPin(db, args.spineId, args.projectId, pinned, cap, context?.call);
    return {
      content: [{ type: 'text', text: `branch_pin ${outcome}: ${args.spineId}` }],
      structuredContent: { action: 'branch_pin', outcome, spineId: args.spineId, pinned, max: cap },
    };
  } catch (error) {
    return formatMcpError(error as Error, 'branch_pin');
  }
}
