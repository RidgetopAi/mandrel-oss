/**
 * THE NAMED ERROR CODE OF AN ARGUMENT-VALIDATION REFUSAL.
 *
 * Task-gateway refusals carry a machine code (e.g. `[PUNCH_INCOMPLETE]` in the prose and
 * `structuredContent.code`). Argument validation — the seam EVERY op crosses (flat and
 * gateway, context/task/decision/…) — threw a bare Error, so a missing or wrong-typed param
 * came back as `isError` prose with NO code a client could branch on. One class + one code,
 * single-sourced here; validateToolArguments throws it and formatMcpError renders it.
 */
export const VALIDATION_FAILED_CODE = 'VALIDATION_FAILED' as const;

export class ToolValidationError extends Error {
  readonly code = VALIDATION_FAILED_CODE;
  constructor(message: string) {
    super(message);
    this.name = 'ToolValidationError';
  }
}
