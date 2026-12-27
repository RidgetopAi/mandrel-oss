/**
 * CORRELATION ID — wire contract for the per-request correlation id.
 *
 * An inbound X-Correlation-ID is adopted only when it is 1..MAX_LENGTH chars of
 * [A-Za-z0-9._-]; anything else (newline, too long, other characters, empty) is replaced by a
 * generated UUID and the rejected value is never logged.
 */
export const CORRELATION_ID_HEADER = 'X-Correlation-ID';
export const CORRELATION_ID_MAX_LENGTH = 64;
export const CORRELATION_ID_PATTERN = new RegExp(`^[A-Za-z0-9._-]{1,${CORRELATION_ID_MAX_LENGTH}}$`);

export function isAcceptableCorrelationId(value: unknown): value is string {
  return typeof value === 'string' && CORRELATION_ID_PATTERN.test(value);
}
