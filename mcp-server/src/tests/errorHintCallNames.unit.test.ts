/**
 * The id-error, error-context, claim and thread_* deprecation hints name a tool the caller can
 * call: the gateway form for an MCP caller on a gateway-surface instance, the flat op id on the
 * flat and REST entries and on a legacy instance. No hint names the spaced `task claim` form,
 * which is callable on no surface.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  claimed: { claimed: true, taskId: 'tid-1', claimId: 'cid-1', actor: 'a', status: 'in_progress', version: 2,
    leaseSeconds: 60, expiresAt: '2030-01-01T00:00:00.000Z', reentered: false } as any,
}));

vi.mock('../config/database.js', () => ({ db: {}, pool: {} }));
vi.mock('../handlers/project.js', () => ({
  projectHandler: { getCurrentProjectId: vi.fn(async () => '11111111-1111-1111-1111-111111111111') },
}));
vi.mock('../handlers/tasks.js', () => ({
  tasksHandler: {
    archiveTask: vi.fn(async () => ({ id: 'tid-1', claimHeld: true, claimActor: 'worker-a', claimExpiresAt: new Date(0) })),
  },
}));
vi.mock('../utils/idResolver.js', async (orig) => ({
  ...(await orig<object>()),
  resolveEntityId: vi.fn(async (_t: string, id: string) => id),
}));
vi.mock('../services/taskClaim.js', async (orig) => ({
  ...(await orig<object>()),
  taskClaimService: { claim: vi.fn(async () => mocks.claimed) },
}));
vi.mock('../repos/tasksRepo.js', async (orig) => ({
  ...(await orig<object>()),
  readTaskPunchProbe: vi.fn(async () => null),
  readTaskStageAndPunchProbe: vi.fn(async () => null),
}));
vi.mock('../config/taskStageConfig.js', async (orig) => ({
  ...(await orig<any>()),
  punchLoopOff: () => false,
}));
vi.mock('../services/positionalMint.js', async (orig) => ({
  ...(await orig<object>()),
  setPositionByproduct: vi.fn(async () => ({ outcome: 'none' })),
  byproductPositionLines: () => '',
}));
vi.mock('../routes/branch.routes.js', () => ({
  branchRoutes: {
    handleOpen: vi.fn(async () => ({ content: [{ type: 'text', text: 'opened' }] })),
    handleCurrent: vi.fn(async () => ({ content: [{ type: 'text', text: 'current' }] })),
    handleClose: vi.fn(async () => ({ content: [{ type: 'text', text: 'closed' }] })),
  },
}));

import { ambiguousIdMessage, idErrorResponse, AmbiguousIdError, IdNotFoundError } from '../utils/idResolver.js';
import { formatMcpError } from '../utils/mcpFormatter.js';
import { tasksRoutes } from '../routes/tasks.routes.js';
import { threadRoutes } from '../routes/thread.routes.js';
import { TaskClaimFencedError } from '../services/taskClaimErrors.js';
import { runWithProjectScope } from '../services/effectiveProjectScope.js';
import { testCallContext } from './helpers/testCallContext.js';

const FLAT_IDS = [
  'task_list', 'task_details', 'task_restore', 'task_update', 'task_delete', 'task_claim',
  'task_renew', 'task_release', 'decision_search', 'context_get_recent',
  'branch_open', 'branch_current', 'branch_close',
];
const T = 'a1b2c3d4-0000-4000-8000-000000000001';
const R: any = tasksRoutes;

let saved: string | undefined;
beforeEach(() => { saved = process.env.MANDREL_TOOL_SURFACE; });
afterEach(() => {
  if (saved === undefined) delete process.env.MANDREL_TOOL_SURFACE;
  else process.env.MANDREL_TOOL_SURFACE = saved;
});

const text = (res: any): string => res.content.map((c: any) => c.text).join('\n');
const inEntry = <R2>(entry: 'mcp' | 'flat' | 'rest', fn: () => Promise<R2> | R2): Promise<R2> =>
  runWithProjectScope({ connectionId: 'c1', actor: 'a', call: testCallContext({ entry }) }, async () => fn());

/** Every site under test, rendered in the current caller's form; each entry is its full output. */
async function renderAll(): Promise<{ texts: string[]; replacements: string[] }> {
  const texts: string[] = [];
  const replacements: string[] = [];
  const amb = new AmbiguousIdError('a1b2c3d4', [{ id: T, label: 'one' }, { id: T.replace('a1', 'a2'), label: 'two' }] as any);
  texts.push(ambiguousIdMessage(amb, 'task_update'));
  texts.push(text(idErrorResponse(amb, 'task_update', 'task', 'a1b2c3d4', 'task_list')));
  texts.push(text(idErrorResponse(new IdNotFoundError('zz'), 'task_update', 'task', 'zz', 'task_list')));
  texts.push(text(idErrorResponse(new IdNotFoundError('zz', 'too short'), 'task_update', 'task', 'zz', 'task_list')));
  texts.push(text(formatMcpError(new Error('boom'), 'branch_open')));
  for (const reason of ['archived', 'version-stale', 'not-found', 'claim-lost', 'no-such-reason']) {
    texts.push(text(R.claimConflictResponse({ reason, taskId: T, message: 'refused' })));
  }
  for (const reason of ['held', 'claim-mismatch', 'claim-expired', 'claim-lost']) {
    // the HINT only (after the fence error's own message, which is a different site)
    texts.push(text(R.claimFencedResponse(new TaskClaimFencedError(T, reason as any, 'x', new Date(0)), 'task_update')).split('\n\n').slice(1).join('\n\n'));
  }
  texts.push(text(await R.handleClaim({ taskId: T, projectId: T }, {})));
  texts.push(text(await R.handleDelete({ taskId: T, projectId: T }, {})));
  for (const [name, args] of [['handleSet', { task: T }], ['handleSet', { task: T, decision: T }], ['handleSet', {}],
    ['handleCurrent', {}], ['handleClear', {}]] as const) {
    const res: any = await (threadRoutes as any)[name](args, {});
    texts.push(text(res));
    if (res.structuredContent?.replacement) replacements.push(res.structuredContent.replacement);
  }
  return { texts, replacements };
}

const word = (id: string) => new RegExp(`\\b${id}\\b`);
/** Text with every gateway-form head `gw({action:'x'` blanked, so a quoted action name is not a stray flat id. */
const withoutGatewayHeads = (t: string) => t.replace(/\w+\(\{action:'\w+'/g, '');

describe('error hints name a tool the caller can call', () => {
  it('gateway surface, mcp entry: gateway forms, no flat op id, no spaced claim form', async () => {
    process.env.MANDREL_TOOL_SURFACE = 'gateway';
    const { texts, replacements } = await inEntry('mcp', renderAll);
    for (const t of texts) {
      const bare = withoutGatewayHeads(t);
      for (const id of FLAT_IDS) expect(bare, `${id} in:\n${t}`).not.toMatch(word(id));
      expect(t).not.toMatch(/task (claim|renew|release)/);
    }
    const joined = texts.join('\n');
    for (const s of [
      "task({action:'list'})",
      'Context: graph({action:\'branch_open\'})',
      "task({action:'restore', taskId:'" + T + "'})",
      "task({action:'claim', taskId:'" + T + "'})",
      "task({action:'claim', taskId:'" + T + "', allowedStatuses:['todo', 'in_progress']})",
      "task({action:'renew'})",
      "task({action:'release'})",
      "graph({action:'branch_open', id:'id'})",
    ]) expect(joined, s).toContain(s);
    expect(replacements.some((r) => r.startsWith("graph({action:'branch_current'"))).toBe(true);
    expect(replacements.some((r) => r.startsWith("graph({action:'branch_close'"))).toBe(true);
    expect(replacements.some((r) => r.startsWith("graph({action:'branch_open'"))).toBe(true);
    // the rejected thread_set (no task/decision) replacement is the bare gateway call
    expect(replacements).toContain("graph({action:'branch_open'})");
    // the thread_set note suffix survives on every surface
    expect(replacements.some((r) => r.includes('both task and decision'))).toBe(true);
  });

  for (const [label, surface, entry] of [
    ['gateway surface, flat entry', 'gateway', 'flat'],
    ['gateway surface, rest entry', 'gateway', 'rest'],
    ['legacy surface, mcp entry', 'legacy', 'mcp'],
  ] as const) {
    it(`${label}: flat op ids with the legacy text, no gateway form`, async () => {
      process.env.MANDREL_TOOL_SURFACE = surface;
      const { texts, replacements } = await inEntry(entry, renderAll);
      const joined = texts.join('\n');
      expect(joined).not.toContain('({action:');
      expect(joined).not.toMatch(/task (claim|renew|release)/);
      for (const s of [
        `Re-acquire it: task_claim(taskId="${T}").`,
        `Re-claim it: task_claim(taskId="${T}", allowedStatuses=["todo","in_progress"]) — then retry task_update`,
        'Use branch_open(id) instead',
        'Context: branch_open',
        'Use task_list to find the task',
        `Restore it first: task_restore(taskId="${T}").`,
        'Extend with task_renew, hand it back with task_release.',
      ]) expect(joined, s).toContain(s);
      expect(replacements).toContain('branch_current');
      expect(replacements).toContain('branch_close');
      expect(replacements).toContain('branch_open');
      expect(replacements.some((r) => r.startsWith('branch_open('))).toBe(true);
    });
  }
});
