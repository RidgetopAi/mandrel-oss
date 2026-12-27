/**
 * feedbackUow — runs `mandrel_feedback`: the one `feedback` row and its op_events row in ONE strict
 * transaction. The row is owned by the call's principal (`feedback.user_id`); nothing the caller
 * passes can name another owner. The event carries the feedback id and the closed type/severity
 * vocabulary, never the message.
 */
import type { Pool } from 'pg';
import { FEEDBACK_PAGE_MAX } from '@mandrel/contracts';
import { run as runUnitOfWork } from '../infra/db/unitOfWork.js';
import { whoFromCall } from './callWho.js';
import { insertFeedback, type FeedbackRecord } from '../repos/feedbackRepo.js';
import type { CallContext } from '../identity/callContext.js';

const FEEDBACK_OP_ID = 'mandrel_feedback';

export interface FeedbackInput {
  message: string;
  type: string;
  severity: string;
  page?: string;
  username?: string;
}

/** The call's principal id; a call with no resolved principal has no owner to write the row for. */
export function principalIdOf(call: CallContext | undefined): string {
  if (!call || call.principal.status !== 'resolved') {
    throw new Error('A resolved user is required: the call has no principal to own this record');
  }
  return call.principal.id;
}

export async function runFeedback(pool: Pool, input: FeedbackInput, call: CallContext | undefined): Promise<FeedbackRecord> {
  const userId = principalIdOf(call);
  const page = typeof input.page === 'string' && input.page.trim().length > 0 ? input.page.slice(0, FEEDBACK_PAGE_MAX) : null;
  return runUnitOfWork(
    { opId: FEEDBACK_OP_ID, effect: 'write', mode: 'strict', who: whoFromCall(call as CallContext, null) },
    async (handle) => {
      const record = await insertFeedback(handle, {
        userId,
        username: input.username ?? null,
        type: input.type,
        severity: input.severity,
        message: input.message.trim(),
        page,
      });
      return {
        result: record,
        event: {
          targetType: null,
          targetId: null,
          projectId: null,
          data: { feedbackId: record.id, type: record.type, severity: record.severity },
        },
      };
    },
    { pool },
  );
}
