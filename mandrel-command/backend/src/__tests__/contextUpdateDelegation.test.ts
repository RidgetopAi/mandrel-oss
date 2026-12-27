/**
 * Context edit / bulk edit DELEGATE to mcp-server.
 *
 * THE DEFECT: `ContextService.updateContext` and `bulkUpdateContexts` ran raw
 * `UPDATE contexts SET …`, so a UI content edit was never re-embedded (search kept finding
 * the OLD text), tags were not normalised, metadata was REPLACED, and a project change
 * skipped reproject (edges/branch history did not follow). They now call the mcp-server
 * ops `context_update` and `project_move_record` through McpService.callTool.
 *
 * THE STRICT FAKE. The mcp-server validates in strict mode: a key outside a tool's declared
 * params fails the whole call. The fake here refuses the same way, and takes its declared
 * names from OP_PARAMS in @mandrel/contracts (the table the mcp-server registry is checked
 * against at import — what `discover explain` prints), NOT from a sibling tool and not from a
 * list copied here.
 * Names that don't resolve make the suite RED rather than vacuous.
 */
import { OP_PARAMS } from '@mandrel/contracts';

const mockPoolQuery = jest.fn();
jest.mock('../database/connection', () => ({
  db: { query: (...args: any[]) => mockPoolQuery(...args) },
}));

import { ContextService } from '../services/context';
import { McpService } from '../services/mcp';
import { allProjects } from '../services/projectListScope';

/** The declared param names of one op, from the shared OP_PARAMS table. */
function declaredParams(opId: string): string[] {
  const names = (OP_PARAMS as Record<string, readonly string[] | undefined>)[opId];
  if (!names || names.length === 0) throw new Error(`no declared params for op ${opId}`);
  return [...names];
}

const CTX = 'aaaaaaaa-0000-4000-8000-000000000001';
const P1 = 'bbbbbbbb-0000-4000-8000-000000000001';
const P2 = 'bbbbbbbb-0000-4000-8000-000000000002';

const ROW = {
  id: CTX, project_id: P1, project_name: 'one', type: 'note', content: 'old text',
  metadata: { k: 1 }, tags: ['a'], relevance_score: 5, session_id: null,
  created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-01T00:00:00.000Z', archived_at: null,
};

describe('ContextService delegates context writes to mcp-server', () => {
  const calls: Array<{ tool: string; args: any; actor?: string }> = [];
  const refusals: string[] = [];
  let rowNow: any;

  beforeEach(() => {
    calls.length = 0;
    refusals.length = 0;
    rowNow = { ...ROW };
    mockPoolQuery.mockReset();
    mockPoolQuery.mockImplementation(async (sql: string) => {
      if (/^\s*SELECT\s+id,\s*project_id\s+FROM\s+contexts/i.test(sql)) {
        return { rows: [{ id: CTX, project_id: P1 }], rowCount: 1 };
      }
      if (/WHERE\s+c\.id\s*=\s*\$1/i.test(sql)) return { rows: [rowNow], rowCount: 1 };
      throw new Error(`unexpected SQL: ${sql}`);
    });
    jest.spyOn(McpService, 'callTool').mockImplementation(async (tool: string, args: any, actor?: string) => {
      const allowed = declaredParams(tool);
      for (const key of Object.keys(args)) {
        if (!allowed.includes(key)) refusals.push(`${tool}: undeclared key "${key}"`);
      }
      calls.push({ tool, args, actor });
      if (refusals.length > 0) return { success: false, error: refusals.join('; ') };
      if (tool === 'context_update') {
        if (args.content !== undefined) rowNow = { ...rowNow, content: args.content };
        if (args.tags !== undefined) rowNow = { ...rowNow, tags: args.tags };
        return { success: true, data: { action: 'updated', context: { id: args.contextId } } };
      }
      if (tool === 'project_move_record') {
        rowNow = { ...rowNow, project_id: args.toProject };
        return { success: true, data: { ok: true, action: 'moved' } };
      }
      return { success: false, error: `unknown tool ${tool}` };
    });
  });
  afterEach(() => jest.restoreAllMocks());

  const writesContexts = () =>
    mockPoolQuery.mock.calls.map((c) => String(c[0])).filter((q) => /\b(UPDATE|INSERT\s+INTO|DELETE\s+FROM)\s+contexts\b/i.test(q));

  it('the registry parse yields the real declared names (non-vacuous strictness)', () => {
    expect(declaredParams('context_update')).toEqual(
      expect.arrayContaining(['contextId', 'content', 'tags', 'metadata', 'relevanceScore', 'projectId']));
    expect(declaredParams('project_move_record').sort()).toEqual(['recordId', 'recordType', 'toProject']);
  });

  it('a content edit goes to context_update (row\'s project, actor forwarded), no SQL write, REST row re-read', async () => {
    const out = await ContextService.updateContext(
      CTX, { content: 'new text', tags: ['b'], metadata: { m: 2 }, relevance_score: 7 }, 'operator');
    expect(refusals).toEqual([]);
    expect(calls).toEqual([{
      tool: 'context_update',
      args: { contextId: CTX, projectId: P1, content: 'new text', tags: ['b'], metadata: { m: 2 }, relevanceScore: 7 },
      actor: 'operator',
    }]);
    expect(writesContexts()).toEqual([]);
    // response shape unchanged: the full REST row, including fields the op does not return
    expect(out).toMatchObject({ id: CTX, content: 'new text', tags: ['b'], project_name: 'one', type: 'note', updated_at: ROW.updated_at });
  });

  it('a projectId change goes to project_move_record ONLY (never context_update)', async () => {
    const out = await ContextService.updateContext(CTX, { project_id: P2 }, 'operator');
    expect(refusals).toEqual([]);
    expect(calls.map((c) => c.tool)).toEqual(['project_move_record']);
    expect(calls[0].args).toEqual({ recordType: 'context', recordId: CTX, toProject: P2 });
    expect(writesContexts()).toEqual([]);
    expect(out?.project_id).toBe(P2);
  });

  it('edit + move together: edit in the current project, then move', async () => {
    await ContextService.updateContext(CTX, { content: 'x', project_id: P2 });
    expect(calls.map((c) => c.tool)).toEqual(['context_update', 'project_move_record']);
    expect(calls[0].args.projectId).toBe(P1);
    expect(writesContexts()).toEqual([]);
  });

  it('absent context → null without delegating; empty update → throws', async () => {
    mockPoolQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });
    expect(await ContextService.updateContext(CTX, { content: 'x' })).toBeNull();
    expect(calls).toEqual([]);
    await expect(ContextService.updateContext(CTX, {})).rejects.toThrow('No updates provided');
  });

  it('a refused/in-band-failed tool call is an error, never a phantom success', async () => {
    (McpService.callTool as jest.Mock).mockResolvedValueOnce({ success: true, data: { ok: false, found: false } });
    await expect(ContextService.updateContext(CTX, { content: 'x' })).rejects.toThrow('Failed to update context');
  });

  it('bulk: tags/relevance → context_update, project → project_move_record, no SQL write', async () => {
    const r1 = await ContextService.bulkUpdateContexts([CTX], { tags: ['t'], relevance_score: 3 }, allProjects, 'operator');
    expect(r1).toEqual({ updated: 1, skipped: [] });
    expect(calls[0]).toEqual({
      tool: 'context_update',
      args: { contextId: CTX, projectId: P1, tags: ['t'], relevanceScore: 3 },
      actor: 'operator',
    });
    calls.length = 0;
    const r2 = await ContextService.bulkUpdateContexts([CTX], { project_id: P2 }, allProjects);
    expect(r2).toEqual({ updated: 1, skipped: [] });
    expect(calls.map((c) => c.tool)).toEqual(['project_move_record']);
    expect(refusals).toEqual([]);
    expect(writesContexts()).toEqual([]);
  });

  it('bulk: out-of-scope / failed ids land in skipped; empty updates touch nothing', async () => {
    const other = 'aaaaaaaa-0000-4000-8000-000000000002';
    const r = await ContextService.bulkUpdateContexts([CTX, other], { tags: ['t'] }, allProjects);
    expect(r).toEqual({ updated: 1, skipped: [other] });
    (McpService.callTool as jest.Mock).mockResolvedValueOnce({ success: false, error: 'boom' });
    expect(await ContextService.bulkUpdateContexts([CTX], { tags: ['t'] }, allProjects))
      .toEqual({ updated: 0, skipped: [CTX] });
    calls.length = 0;
    expect(await ContextService.bulkUpdateContexts([CTX], {}, allProjects)).toEqual({ updated: 0, skipped: [CTX] });
    expect(calls).toEqual([]);
  });
});
