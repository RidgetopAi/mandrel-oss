/**
 * CONTEXT TYPE DOMAIN — the list itself is declared once, in @mandrel/contracts
 * (packages/contracts/src/contextTypes.ts), and re-exported here under the same names so
 * every importer and the tool descriptions derive from it. The DB CHECK constraint
 * (contexts_context_type_check — see the migration that added the newest type) is the only
 * other copy and names that file.
 *
 * `note` (the auditor rec): the GENERIC capture type. In the Phase-3 eval
 * 5/7 stores guessed `type: "fact"` — an invalid value — because nothing generic existed.
 * The auditor's constraints, which this file encodes: NO server-side alias (a `fact` is REJECTED,
 * with a message that names `note`), and NO server-side default (a silent mislabel corrupts
 * durable memory). A model that reaches for a generic type gets a real one.
 */

import { z } from 'zod';
import { CONTEXT_TYPES, type ContextType } from '@mandrel/contracts';

export { CONTEXT_TYPES };
export type { ContextType };

/** The generic capture type — what a caller wants when nothing more specific fits. */
export const GENERIC_CONTEXT_TYPE: ContextType = 'note';

/**
 * Values callers have been MEASURED reaching for that are NOT types and never will be
 * (aliasing them would let a mislabel through silently). Rejected with a hint naming the
 * generic type instead. Listed so the hint is grounded in what actually happened, not a
 * guess at synonyms.
 */
export const REJECTED_GENERIC_SYNONYMS: readonly string[] = ['fact'];

/** The comma-joined list for tool descriptions (opRegistry) — never hand-typed. */
export const CONTEXT_TYPES_LIST = CONTEXT_TYPES.join(', ');

/**
 * The hint appended when a caller sends an unknown type. Always names the generic type so a
 * model that guessed a synonym learns the honest answer in the same round trip.
 */
export function contextTypeRejectionHint(received: unknown): string {
  const wanted = typeof received === 'string' && REJECTED_GENERIC_SYNONYMS.includes(received)
    ? `There is no "${received}" type and it is deliberately NOT aliased. `
    : '';
  return `${wanted}For a generic capture that fits no specific type, use "${GENERIC_CONTEXT_TYPE}".`;
}

/**
 * The zod enum every context-type field uses. The error function replaces zod's default enum
 * message with one that carries the hint; utils/actionableError.ts detects a non-default
 * message and surfaces it after the allowed-values line.
 */
export function contextTypeEnum() {
  return z.enum(CONTEXT_TYPES, {
    // zod 4: an `error` function returning undefined falls through to the default message.
    error: (issue) =>
      issue.code === 'invalid_value' ? contextTypeRejectionHint(issue.input) : undefined,
  });
}
