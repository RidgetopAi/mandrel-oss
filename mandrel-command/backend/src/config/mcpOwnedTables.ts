/**
 * mcpOwnedTables — the ONE registry of core tables whose WRITES belong to mcp-server
 * (mandrel-refactor W1.1b).
 *
 * The Command backend must not INSERT INTO / UPDATE / DELETE FROM any table listed here; it
 * delegates to the mcp-server tool that owns the invariants (embedding, edges, completed_at,
 * actor stamps …). `__tests__/mcpOwnedTablesSingleOwner.test.ts` enforces it over every
 * non-test `.ts` under `src/`.
 *
 * Add a table here when Wave 3 moves its writes to mcp-server. `sessions` and `projects`
 * are deliberately NOT listed: the backend still writes them legitimately until then.
 */
export const MCP_OWNED_TABLES: readonly string[] = ['tasks', 'contexts', 'task_attachments', 'technical_decisions', 'feedback', 'user_branch_pins'];

/**
 * Co-located exception marker. Must sit in the leading comment block of the enclosing
 * statement (or trailing on the same line) and carry a REASON after the dash:
 *
 *     // owned-table-write: raw-allowed — <why this is not a write the mcp-server tool owns>
 */
export const OWNED_TABLE_WRITE_MARKER = 'owned-table-write';
