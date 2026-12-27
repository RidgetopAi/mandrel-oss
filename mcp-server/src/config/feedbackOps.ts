/**
 * The feedback op (`mandrel_feedback`) under the `discover` gateway, and its input schema. Spread into
 * OP_REGISTRY right after mandrel_contract and into `validationSchemas`; kept in their own module so
 * those files do not grow. The vocabulary and the length caps are @mandrel/contracts', shared with the
 * Command backend.
 */
import { z } from 'zod';
import {
  FEEDBACK_MESSAGE_MAX,
  FEEDBACK_PAGE_MAX,
  FEEDBACK_SEVERITIES,
  FEEDBACK_TYPES,
} from '@mandrel/contracts';
import type { OpRegistrySpec } from './attachmentOps.js';

export const FEEDBACK_OPS: readonly OpRegistrySpec[] = [
  {
    opId: 'mandrel_feedback',
    kind: 'gateway', gateway: 'discover', action: 'feedback',
    category: 'Navigation',
    description:
      `Submit a feedback item (a bug, idea or question) as the CALLING USER, in ONE unit of work with one op_events row. The row is owned by the call's principal — never by an argument. type: ${FEEDBACK_TYPES.join(' | ')} (default bug); severity: ${FEEDBACK_SEVERITIES.join(' | ')} (default medium); message is required and at most ${FEEDBACK_MESSAGE_MAX} characters; page is truncated to ${FEEDBACK_PAGE_MAX}. Answers the stored feedback record (id, username, type, severity, message, page, created_at).`,
    humanDescriptions: {
      message: `The feedback text (required, non-empty, at most ${FEEDBACK_MESSAGE_MAX} characters)`,
      type: `Optional. ${FEEDBACK_TYPES.join(' | ')} (default bug)`,
      severity: `Optional. ${FEEDBACK_SEVERITIES.join(' | ')} (default medium)`,
      page: `Optional. The page or URL path the feedback is about (truncated to ${FEEDBACK_PAGE_MAX} characters)`,
      username: 'Optional. Display label stored with the row (the caller\'s username); ownership is the call\'s principal, not this',
    },
  },
];

export const feedbackSchemas = {
  mandrel_feedback: z.object({
    message: z.string().max(FEEDBACK_MESSAGE_MAX).refine((m) => m.trim().length > 0, 'message must not be blank'),
    type: z.enum(FEEDBACK_TYPES).optional(),
    severity: z.enum(FEEDBACK_SEVERITIES).optional(),
    page: z.string().optional(),
    username: z.string().optional(),
  }),
};
