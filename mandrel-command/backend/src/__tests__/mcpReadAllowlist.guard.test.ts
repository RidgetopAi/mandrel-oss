/**
 * mcpReadAllowlist.guard.test.ts — the DRIFT GUARD for the /api/mcp passthrough's
 * read-only allow-list and its project-scope classification
 *.
 *
 * config/mcpReadAllowlist.ts is a hand-kept list, and hand-kept lists drift.
 * The EFFECT half pins it to the product's single source for op effects — OP_EFFECTS in
 * @mandrel/contracts, the table the mcp-server registry itself reads. The assertion: EVERY
 * tool on the allow-list is classified 'read'. An op absent from the table counts as
 * 'write' (opEffectOf's fail-closed default), so a deleted/renamed tool also turns RED here
 * rather than silently riding the passthrough.
 *
 * The reverse direction (a read tool NOT on the list) is intentionally NOT asserted:
 * the list is deny-by-default on purpose — new read tools must be added by a human.
 *
 * THE SCOPE CLASSIFICATION is guarded in both checkable directions:
 *   (a) machine-derived: an allow-listed tool whose declared params (OP_PARAMS in
 *       @mandrel/contracts, the table the mcp-server registry is checked against at import)
 *       include a project-reference param (projectId/project) must be classified
 *       'project-scoped' — the product's own statement that the tool resolves a project;
 *   (b) value-pinned: the 'global' set is restated here literally (the
 *       opEffectClassification pattern — a test that only re-read the config could not
 *       detect a change to it, a past incident #7), so WIDENING the unbound population is a
 *       deliberate two-file diff with this comment staring at the author.
 * Direction (a) cannot catch an ambient reader that declares NO param (project_current
 * is the canonical one) — that half is a written per-entry judgment in the config, and
 * (b) is what keeps it from silently eroding.
 */
import {
  MCP_READ_TOOL_ALLOWLIST,
  MCP_READ_TOOL_SCOPES,
  isAllowedReadTool,
  isProjectScopedReadTool,
} from '../config/mcpReadAllowlist';
import { OP_EFFECTS, OP_PARAMS, opEffectOf } from '@mandrel/contracts';

/** Does this op declare a project-reference parameter? */
function declaresProjectParam(opId: string): boolean {
  const names = (OP_PARAMS as Record<string, readonly string[] | undefined>)[opId] ?? [];
  return names.includes('projectId') || names.includes('project');
}

describe('mcpReadAllowlist stays a strict subset of the READ ops', () => {
  const ops = Object.entries(OP_EFFECTS) as Array<[string, string]>;

  it('derives a NON-EMPTY op-effect population from OP_EFFECTS (self-check)', () => {
    // Assert non-emptiness separately so a failure below names the real cause.
    expect(ops.length).toBeGreaterThan(20);
  });

  it('every allow-listed tool is registered with effect "read" (absent ⇒ write ⇒ RED)', () => {
    const offenders: string[] = [];
    for (const tool of MCP_READ_TOOL_ALLOWLIST) {
      const effect = opEffectOf(tool);
      if (effect !== 'read') offenders.push(`${tool} → ${effect}`);
    }
    expect(offenders).toEqual([]);
  });

  it('deny-by-default: a write tool, a scope-switch tool, an unknown tool, and the empty string are all refused', () => {
    // The values that slip through (C3): representative write + scope-switch drawn from
    // the effect table itself (so this stays true even if specific tool names change), plus
    // the absent and empty populations.
    const writes = ops.filter(([, e]) => e === 'write').map(([op]) => op);
    const switches = ops.filter(([, e]) => e === 'scope-switch').map(([op]) => op);
    expect(writes.length).toBeGreaterThan(0);
    expect(switches.length).toBeGreaterThan(0);
    expect(isAllowedReadTool(writes[0])).toBe(false);
    expect(isAllowedReadTool(switches[0])).toBe(false);
    expect(isAllowedReadTool('no_such_tool_ever')).toBe(false);
    expect(isAllowedReadTool('')).toBe(false);
  });
});

describe('the project-scope classification', () => {
  it('every allow-listed tool carries a classification (totality — the absent population)', () => {
    for (const tool of MCP_READ_TOOL_ALLOWLIST) {
      expect(['project-scoped', 'global']).toContain(MCP_READ_TOOL_SCOPES[tool]);
    }
    // And the two views are the SAME object population — no second list to drift.
    expect(new Set(Object.keys(MCP_READ_TOOL_SCOPES))).toEqual(new Set(MCP_READ_TOOL_ALLOWLIST));
  });

  it('(a) a tool that declares a project param MUST be project-scoped', () => {
    const offenders: string[] = [];
    for (const tool of MCP_READ_TOOL_ALLOWLIST) {
      if (!(tool in OP_PARAMS)) continue; // absence is the read-effect guard's finding, not this one's
      if (declaresProjectParam(tool) && !isProjectScopedReadTool(tool)) {
        offenders.push(tool);
      }
    }
    expect(offenders).toEqual([]);
    // Self-check: the derivation is not blind — the table DOES declare the param on
    // the two tools we know carry it, so an all-pass above cannot be vacuous.
    expect(declaresProjectParam('context_search')).toBe(true);
    expect(declaresProjectParam('context_get_recent')).toBe(true);
  });

  it('(b) the GLOBAL (unbound-forwardable) set is EXACTLY mandrel_ping + mandrel_status — widening it is a deliberate two-file diff', () => {
    const globals = Object.entries(MCP_READ_TOOL_SCOPES)
      .filter(([, scope]) => scope === 'global')
      .map(([tool]) => tool)
      .sort();
    // Read the handlers before touching this pin: a 'global' tool forwards with NO
    // project binding, so it must resolve no project on ANY handler path
    // (system.routes.ts handlePing/handleStatus are the two that qualify today).
    expect(globals).toEqual(['mandrel_ping', 'mandrel_status']);
  });

  it('fail-closed: an unclassified/unknown tool is treated as project-scoped, never global', () => {
    expect(isProjectScopedReadTool('no_such_tool_ever')).toBe(true);
    expect(isProjectScopedReadTool('')).toBe(true);
  });
});
