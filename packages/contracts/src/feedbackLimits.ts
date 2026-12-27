/**
 * Feedback submission vocabulary and length caps — the one declaration shared by the Command
 * backend (which answers a bad value with its fixed 400) and the mcp-server `mandrel_feedback`
 * op (which refuses it again at its own boundary). `type` and `severity` mirror the CHECK
 * constraints on the `feedback` table.
 */
export const FEEDBACK_TYPES = ['bug', 'idea', 'question'] as const;
export const FEEDBACK_SEVERITIES = ['low', 'medium', 'high'] as const;

export type FeedbackType = (typeof FEEDBACK_TYPES)[number];
export type FeedbackSeverity = (typeof FEEDBACK_SEVERITIES)[number];

/** Longest message accepted, in characters (checked before trimming, as the route always did). */
export const FEEDBACK_MESSAGE_MAX = 5000;
/** The page/URL path is truncated to this many characters, never refused. */
export const FEEDBACK_PAGE_MAX = 1000;
