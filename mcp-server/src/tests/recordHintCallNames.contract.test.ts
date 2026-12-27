/**
 * Task, context, decision and search next-step hints name a tool the CALLER can call, and every
 * "no current project" refusal is one sentence naming project_switch in the caller's form.
 *
 * An MCP caller on a gateway-surface instance reaches `task_restore` only as
 * `task({action:'restore', taskId:'…'})`, so a hint that says `task_restore(taskId="…")` names a
 * tool it cannot reach. RULE: the gateway form for an MCP caller on a gateway instance; the flat op
 * id, with the legacy text unchanged, for a call that arrived on the flat entry and on a legacy
 * instance. The one deliberate legacy-text change: the six copies of the no-current-project
 * refusal, in three wordings, now share the one sentence.
 *
 * Driven through validate → routeExecutor (the shipped entry, real database, embeddings mocked).
 * A site that entry cannot reach (it answers an unknown project, or has a project, before the
 * route runs) is driven through the route/handler with the current-project lookup stubbed to
 * none, inside the call's project scope. Both the text channel and structuredContent are read.
 */
import { describe, test, expect, afterAll, beforeAll, vi } from 'vitest';
import { zeroEmbedding } from './helpers/embedGeometry.js';

vi.mock('../services/embedding.js', () => ({
  embeddingService: {
    generateEmbedding: vi.fn(async () => ({ embedding: zeroEmbedding(), model: 'stub' })),
  },
}));

import { randomUUID } from 'node:crypto';
import { db } from '../config/database.js';
import { routeExecutor } from '../routes/index.js';
import { validateToolArguments } from '../middleware/validation.js';
import { runWithProjectScope } from '../services/effectiveProjectScope.js';
import { projectHandler } from '../handlers/project.js';
import { contextHandler } from '../handlers/context.js';
import { decisionsHandler } from '../handlers/decisions.js';
import { contextRoutes } from '../routes/context.routes.js';
import { decisionsRoutes } from '../routes/decisions.routes.js';
import { tasksRoutes } from '../routes/tasks.routes.js';
import { searchRoutes } from '../routes/search.routes.js';
import { taskAttachmentRoutes } from '../routes/taskAttachments.routes.js';
import { principalCtx, type PrincipalCtx } from './helpers/principalCtx.js';
import { testCallContext } from './helpers/testCallContext.js';

type Mode = { label: string; surface: 'gateway' | 'legacy'; entry: 'mcp' | 'flat' };
const GATEWAY_MCP: Mode = { label: 'gateway surface, mcp entry', surface: 'gateway', entry: 'mcp' };
const GATEWAY_FLAT: Mode = { label: 'gateway surface, flat entry', surface: 'gateway', entry: 'flat' };
const LEGACY_MCP: Mode = { label: 'legacy surface, mcp entry', surface: 'legacy', entry: 'mcp' };

const STAMP = Date.now();
const projectIds: string[] = [];
const textOf = (r: any): string => r?.content?.map((c: any) => c.text).join('\n') ?? '';
/** Both channels: the text lines, then structuredContent as JSON. */
const bothChannels = (r: any): string => `${textOf(r)}\n${JSON.stringify(r?.structuredContent ?? r?.data ?? null)}`;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
const idIn = (r: any): string => { const m = UUID_RE.exec(textOf(r)); if (!m) throw new Error(`no id in: ${bothChannels(r)}`); return m[0]; };
const NO_MATCH_SHORT = 'fffffff0';

/** The same principal ctx, but the call arrived on `entry`. */
function ctxOn(conn: string, entry: 'mcp' | 'flat'): PrincipalCtx {
  const base = principalCtx(conn);
  if (entry === 'mcp') return base;
  return {
    connectionId: base.connectionId,
    actor: base.actor,
    get call() {
      return testCallContext(
        { requestId: `req-${randomUUID()}`, actor: base.actor, entry: 'flat', declared: { connectionId: conn } },
        { status: 'resolved', id: base.call.principal.status === 'resolved' ? base.call.principal.id : '', kind: 'service', handle: 'instance', role: 'service' } as any
      );
    },
  } as PrincipalCtx;
}

const decisionArgs = (title: string) => ({
  decisionType: 'architecture', title, description: 'd', rationale: 'r', impactLevel: 'low',
});

/** Every site, keyed by name: the text channel + structuredContent each rendered. */
async function collect(mode: Mode): Promise<Record<string, string>> {
  process.env.MANDREL_TOOL_SURFACE = mode.surface;
  const tag = `${mode.surface}-${mode.entry}-${STAMP}`;
  const out: Record<string, string> = {};
  const mk = async (name: string): Promise<string> => {
    const id = (await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'record hint fixture') RETURNING id`, [name])).rows[0].id as string;
    projectIds.push(id);
    return id;
  };
  const emptyProject = await mk(`rechint-empty-${tag}`);
  const projectId = await mk(`rechint-${tag}`);
  // A second project, so a connection with none switched is not handed "the only project".
  await mk(`rechint-other-${tag}`);

  const via = async (name: string, tool: string, args: any, ctx: PrincipalCtx): Promise<any> => {
    const r = await routeExecutor(tool, validateToolArguments(tool, args), ctx);
    out[name] = bothChannels(r);
    return r;
  };
  const quiet = async (tool: string, args: any, ctx: PrincipalCtx): Promise<any> =>
    routeExecutor(tool, validateToolArguments(tool, args), ctx);
  const inScope = <T>(ctx: PrincipalCtx, fn: () => T): T => runWithProjectScope({ connectionId: ctx.connectionId, actor: ctx.actor, call: ctx.call } as any, fn);

  // ── a connection on an empty project ────────────────────────────────────────────────────
  const a = ctxOn(`rechint-${tag}-a`, mode.entry);
  await quiet('project_switch', { project: emptyProject }, a);
  await via('task_list empty project', 'task_list', {}, a);

  // ── the same connection on a project with records ───────────────────────────────────────
  await quiet('project_switch', { project: projectId }, a);
  const ctxId = idIn(await quiet('context_store', { content: `single ${tag}`, type: 'discussion' }, a));
  const ctxBulk = idIn(await quiet('context_store', { content: `bulk ${tag}`, type: 'discussion' }, a));
  await via('context_search unknown id', 'context_search', { id: randomUUID() }, a);
  await via('context_delete unknown', 'context_delete', { contextId: randomUUID() }, a);
  await via('context_delete archived', 'context_delete', { contextId: ctxId }, a);
  await via('context_restore unknown', 'context_restore', { contextId: randomUUID() }, a);
  await via('context_update unknown', 'context_update', { contextId: randomUUID(), content: 'x' }, a);
  await via('context_bulk_delete archived', 'context_bulk_delete', { contextIds: [ctxBulk] }, a);

  const decId = idIn(await quiet('decision_record', decisionArgs(`d1 ${tag}`), a));
  await via('decision_get short id unmatched', 'decision_get', { decisionId: NO_MATCH_SHORT }, a);
  await via('decision_get unknown uuid', 'decision_get', { decisionId: randomUUID() }, a);
  await via('decision_update short id unmatched', 'decision_update', { decisionId: NO_MATCH_SHORT, status: 'deprecated' }, a);
  await via('decision_update superseder unmatched', 'decision_update', { decisionId: decId, status: 'superseded', supersededBy: NO_MATCH_SHORT }, a);
  await via('decision_delete unknown', 'decision_delete', { decisionId: randomUUID() }, a);
  await via('decision_delete archived', 'decision_delete', { decisionId: decId }, a);
  await via('decision_restore unknown', 'decision_restore', { decisionId: randomUUID() }, a);

  const taskId = idIn(await quiet('task_create', { title: `t1 ${tag}` }, a));
  await via('task_update short id unmatched', 'task_update', { taskId: NO_MATCH_SHORT, status: 'in_progress' }, a);
  await via('task_bulk_update short id unmatched', 'task_bulk_update', { task_ids: [NO_MATCH_SHORT], status: 'in_progress' }, a);
  await via('task_details short id unmatched', 'task_details', { taskId: NO_MATCH_SHORT }, a);
  await via('task_details unknown uuid', 'task_details', { taskId: randomUUID() }, a);
  await via('task_delete unknown', 'task_delete', { taskId: randomUUID() }, a);
  await via('task_delete archived', 'task_delete', { taskId }, a);
  await via('task_restore unknown', 'task_restore', { taskId: randomUUID() }, a);

  // ── no current project: the lookup stubbed to none, the route/handler driven directly ────
  const c = ctxOn(`rechint-${tag}-c`, mode.entry);
  const none = [
    vi.spyOn(projectHandler, 'getCurrentProjectId').mockResolvedValue(null as any),
    vi.spyOn(projectHandler, 'getCurrentProjectResolved').mockResolvedValue(null as any),
  ];
  const direct = async (name: string, fn: () => Promise<any>): Promise<void> => {
    try {
      out[name] = bothChannels(await inScope(c, fn));
    } catch (e) {
      out[name] = `THROWN: ${(e as Error).message}`;
    }
  };
  try {
    await direct('context_delete no project', () => contextRoutes.handleDelete({ contextId: ctxId }, c as any));
    await direct('context_bulk_delete no project', () => contextRoutes.handleBulkDelete({ contextIds: [ctxId] }, c as any));
    await direct('context handler no project', () => contextHandler.storeContext({ content: 'x', type: 'discussion' } as any));
    await direct('decision_delete no project', () => decisionsRoutes.handleDelete({ decisionId: decId }, c as any));
    await direct('decision handler no project', () => decisionsHandler.recordDecision({ ...decisionArgs('np') } as any));
    await direct('task_list no project', () => tasksRoutes.handleList({}, c as any));
    await direct('attachment_put no project', () => taskAttachmentRoutes.handlePut({ taskId, kind: 'file', filename: 'a.txt', mime: 'text/plain', bytes: 'eA==' }, c as any));
    await direct('smart_search no project', () => searchRoutes.handleSmartSearch({ query: 'anything' }, c as any));
    await direct('get_recommendations no project', () => searchRoutes.handleRecommendations({ context: 'anything' }, c as any));
    await direct('project_insights no project', () => searchRoutes.handleProjectInsights({}, c as any));
  } finally {
    for (const s of none) s.mockRestore();
  }
  // an unknown project id the route (not the entry) answers
  await direct('smart_search unknown project', () => searchRoutes.handleSmartSearch({ query: 'anything', projectId: 'no-such-project-xyz' }, c as any));
  await direct('get_recommendations unknown project', () => searchRoutes.handleRecommendations({ context: 'anything', projectId: 'no-such-project-xyz' }, c as any));
  await direct('project_insights unknown project', () => searchRoutes.handleProjectInsights({ projectId: 'no-such-project-xyz' }, c as any));
  return out;
}

// What each site must say. `gateway` is the gateway form for an MCP caller on a gateway instance;
// `legacy` is origin/main's text exactly. `forbid` is the legacy wording that must be gone from the
// gateway rendering.
interface Expect { gateway: Array<string | RegExp>; legacy: Array<string | RegExp>; forbid: Array<string | RegExp> }
const NP_GATEWAY = "No current project set. Use project({action:'switch'}) to set an active project (or pass projectId).";
const NP_LEGACY = 'No current project set. Use project_switch to set an active project (or pass projectId).';
const noProject = (): Expect => ({ gateway: [NP_GATEWAY], legacy: [NP_LEGACY], forbid: [/project_switch/] });
const UUID36 = '[0-9a-f-]{36}';
const EXPECT: Record<string, Expect> = {
  'task_list empty project': {
    gateway: ["Create tasks with: task({action:'create'})"],
    legacy: ['Create tasks with: task_create'],
    forbid: [/task_create/],
  },
  'context_search unknown id': {
    gateway: ["Use context({action:'recent'}) to see recent context IDs"],
    legacy: ['Use context_get_recent to see recent context IDs'],
    forbid: [/context_get_recent/],
  },
  'context_delete unknown': {
    gateway: ["Use context({action:'recent'}) to see this project's contexts and copy an ID."],
    legacy: ["Use context_get_recent to see this project's contexts and copy an ID."],
    forbid: [/context_get_recent/],
  },
  'context_delete archived': {
    gateway: [new RegExp(`Restore with: context\\(\\{action:'restore', contextId:'${UUID36}'\\}\\)`)],
    legacy: [new RegExp(`Restore with: context_restore\\(contextId="${UUID36}"\\)`)],
    forbid: [/context_restore/],
  },
  'context_restore unknown': {
    gateway: ["Use context({action:'search', includeArchived:true}) to see archived contexts and copy an ID."],
    legacy: ['Use context_search(includeArchived:true) to see archived contexts and copy an ID.'],
    forbid: [/context_search\(/],
  },
  'context_update unknown': {
    gateway: ["Use context({action:'recent'}) to see this project's contexts and copy an ID."],
    legacy: ["Use context_get_recent to see this project's contexts and copy an ID."],
    forbid: [/context_get_recent/],
  },
  'context_bulk_delete archived': {
    gateway: ["Restore one with: context({action:'restore', contextId:'<id>'})"],
    legacy: ['Restore one with: context_restore(contextId="<id>")'],
    forbid: [/context_restore/],
  },
  'decision_get short id unmatched': {
    gateway: ["Use decision({action:'search'}) to find the decision and copy its ID."],
    legacy: ['Use decision_search to find the decision and copy its ID.'],
    forbid: [/decision_search/],
  },
  'decision_get unknown uuid': {
    gateway: ["Use decision({action:'search'}) to find the decision and copy its ID."],
    legacy: ['Use decision_search to find the decision and copy its ID.'],
    forbid: [/decision_search/],
  },
  'decision_update short id unmatched': {
    gateway: ["The id may be wrong. Use decision({action:'search'}) to find the decision and copy its ID."],
    legacy: ['The id may be wrong. Use decision_search to find the decision and copy its ID.'],
    forbid: [/decision_search/],
  },
  'decision_update superseder unmatched': {
    gateway: ["Use decision({action:'search'}) to find the superseding decision and copy its ID. Nothing was updated."],
    legacy: ['Use decision_search to find the superseding decision and copy its ID. Nothing was updated.'],
    forbid: [/decision_search/],
  },
  'decision_delete unknown': {
    gateway: ["Use decision({action:'search'}) to find the decision and copy its ID."],
    legacy: ['Use decision_search to find the decision and copy its ID.'],
    forbid: [/decision_search/],
  },
  'decision_delete archived': {
    gateway: ["Hidden from decision({action:'search'}) but NOT deleted.", new RegExp(`Restore with: decision\\(\\{action:'restore', decisionId:'${UUID36}'\\}\\)`)],
    legacy: ['Hidden from decision_search but NOT deleted.', new RegExp(`Restore with: decision_restore\\(decisionId="${UUID36}"\\)`)],
    forbid: [/decision_search/, /decision_restore/],
  },
  'decision_restore unknown': {
    gateway: ["Use decision({action:'search', includeArchived:true}) to see archived decisions and copy an ID."],
    legacy: ['Use decision_search(includeArchived:true) to see archived decisions and copy an ID.'],
    forbid: [/decision_search\(/],
  },
  'task_update short id unmatched': {
    gateway: ["The id may be wrong. Use task({action:'list'}) to see this project's tasks and copy an ID."],
    legacy: ["The id may be wrong. Use task_list to see this project's tasks and copy an ID."],
    forbid: [/task_list/],
  },
  'task_bulk_update short id unmatched': {
    gateway: ["The id may be wrong. Use task({action:'list'}) to see this project's tasks; nothing was changed."],
    legacy: ["The id may be wrong. Use task_list to see this project's tasks; nothing was changed."],
    forbid: [/task_list/],
  },
  'task_details short id unmatched': {
    gateway: ["The id may be wrong. Use task({action:'list'}) to see this project's tasks and copy an ID."],
    legacy: ["The id may be wrong. Use task_list to see this project's tasks and copy an ID."],
    forbid: [/task_list/],
  },
  'task_details unknown uuid': {
    gateway: ["Use task({action:'list'}) to see available tasks"],
    legacy: ['Use task_list to see available tasks'],
    forbid: [/task_list/],
  },
  'task_delete unknown': {
    gateway: ["Use task({action:'list'}) to see this project's tasks and copy an ID."],
    legacy: ["Use task_list to see this project's tasks and copy an ID."],
    forbid: [/task_list/],
  },
  'task_delete archived': {
    gateway: ["It is hidden from task({action:'list'}) but NOT deleted.", new RegExp(`Restore with: task\\(\\{action:'restore', taskId:'${UUID36}'\\}\\)`)],
    legacy: ['It is hidden from task_list but NOT deleted.', new RegExp(`Restore with: task_restore\\(taskId="${UUID36}"\\)`)],
    forbid: [/task_list/, /task_restore/],
  },
  'task_restore unknown': {
    gateway: ["Use task({action:'list', includeArchived:true}) to see archived tasks and copy an ID."],
    legacy: ['Use task_list(includeArchived:true) to see archived tasks and copy an ID.'],
    forbid: [/task_list\(/],
  },
  'context_delete no project': noProject(),
  'context_bulk_delete no project': noProject(),
  'context handler no project': noProject(),
  'decision_delete no project': noProject(),
  'decision handler no project': noProject(),
  'task_list no project': noProject(),
  'attachment_put no project': noProject(),
  'smart_search no project': noProject(),
  'get_recommendations no project': noProject(),
  'project_insights no project': noProject(),
  'smart_search unknown project': {
    gateway: ["Use project({action:'list'}) to see available projects"],
    legacy: ['Use project_list to see available projects'],
    forbid: [/project_list/],
  },
  'get_recommendations unknown project': {
    gateway: ["Use project({action:'list'}) to see available projects"],
    legacy: ['Use project_list to see available projects'],
    forbid: [/project_list/],
  },
  'project_insights unknown project': {
    gateway: ["Use project({action:'list'}) to see available projects"],
    legacy: ['Use project_list to see available projects'],
    forbid: [/project_list/],
  },
};

const has = (text: string, needle: string | RegExp) => (typeof needle === 'string' ? text.includes(needle) : needle.test(text));
const results = new Map<Mode, Record<string, string>>();

beforeAll(async () => {
  for (const m of [GATEWAY_MCP, GATEWAY_FLAT, LEGACY_MCP]) results.set(m, await collect(m));
}, 180_000);

afterAll(async () => {
  delete process.env.MANDREL_TOOL_SURFACE;
  for (const pid of projectIds) {
    try {
      await db.query('DELETE FROM links WHERE project_id = $1', [pid]);
      await db.query('DELETE FROM contexts WHERE project_id = $1', [pid]);
      await db.query('DELETE FROM technical_decisions WHERE project_id = $1', [pid]);
      await db.query('DELETE FROM tasks WHERE project_id = $1', [pid]);
      await db.query('DELETE FROM sessions WHERE project_id = $1', [pid]);
      await db.query('DELETE FROM projects WHERE id = $1', [pid]);
    } catch { /* teardown noise */ }
  }
  await db.end();
});

const siteNames = Object.keys(EXPECT);

describe('every site is reached in every mode', () => {
  test.each(siteNames)('%s renders in all three modes', (name) => {
    for (const m of [GATEWAY_MCP, GATEWAY_FLAT, LEGACY_MCP]) {
      expect(results.get(m)![name], `${name} / ${m.label}`).toBeTruthy();
    }
  });
});

describe('gateway surface, call on the mcp entry: the gateway form, no legacy wording', () => {
  test.each(siteNames)('%s', (name) => {
    const text = results.get(GATEWAY_MCP)![name];
    for (const need of EXPECT[name].gateway) expect(has(text, need), `missing ${String(need)} in:\n${text}`).toBe(true);
    for (const bad of EXPECT[name].forbid) expect(has(text, bad), `legacy ${String(bad)} in:\n${text}`).toBe(false);
  });
});

describe.each([[GATEWAY_FLAT], [LEGACY_MCP]])('%o: flat op ids, the origin/main text exactly', (mode) => {
  test.each(siteNames)('%s', (name) => {
    const text = results.get(mode)![name];
    expect(text, `${mode.label} / ${name}`).not.toContain('({action:');
    for (const need of EXPECT[name].legacy) expect(has(text, need), `missing ${String(need)} in:\n${text}`).toBe(true);
  });
});
