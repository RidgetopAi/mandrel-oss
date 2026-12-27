/**
 * UUID validation (mcp-server) — re-exports the contracts rule.
 *
 * Declared once in `@mandrel/contracts` (`packages/contracts/src/recordIds.ts`);
 * the backend and frontend uuid modules bind to the same declaration. See the
 * backend file for the full rationale; in short:
 *
 *   The validator accepts EXACTLY what PostgreSQL's `uuid` type accepts — any
 *   case-insensitive `8-4-4-4-12` hex string. We deliberately do NOT enforce the
 *   RFC 4122 version (`[1-5]`) or variant (`[89ab]`) nibbles, because a stricter
 *   regex would reject real ids the DB stored and accepts (over-rejection), and
 *   we do NOT rely on a library `.uuid()` whose strictness is version-dependent.
 *
 * `isValidUuid` is used at the v2 REST boundary so a malformed id returns a clean
 * 400/404 instead of reaching a uuid query column and making Postgres throw
 * `invalid input syntax for type uuid` (an unhandled 500).
 */

export { UUID_REGEX, isValidUuid } from '@mandrel/contracts';
