/**
 * Decision statuses — the one declaration of each list every surface derives from (MCP
 * server tool validation and help text, Command backend OpenAPI schemas, Command
 * frontend types and pickers). The only other copies are the database CHECK constraints
 * on `technical_decisions.status` and `technical_decisions.outcome_status`, which cannot
 * import this file; the migration that changes a value is where they are kept in step.
 *
 * Two separate columns, two lists:
 *  - DECISION_STATUSES: the lifecycle of the decision record. The order is the order the
 *    MCP server has always advertised.
 *  - OUTCOME_STATUSES: the learning-loop result, "how did it turn out?". The order reads
 *    as the decision's outcome is learned.
 */
export const DECISION_STATUSES = ['active', 'deprecated', 'superseded', 'under_review'] as const;

export type DecisionStatus = (typeof DECISION_STATUSES)[number];

export const OUTCOME_STATUSES = ['unknown', 'successful', 'failed', 'mixed', 'too_early'] as const;

export type OutcomeStatus = (typeof OUTCOME_STATUSES)[number];
