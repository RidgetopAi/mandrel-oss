/**
 * Branch, position and session next-step hints name a tool the CALLER can call.
 *
 * An MCP caller on a gateway-surface instance reaches `branch_open` only as
 * `graph({action:'branch_open', id:'…'})`, so a hint that says `branch_open <id>` names a tool it
 * cannot reach. RULE: the gateway form for an MCP caller on a gateway instance; the flat op id,
 * with the legacy text unchanged, for a call that arrived on the flat entry and on a legacy instance.
 *
 * Driven through validate → routeExecutor (the shipped entry, real database, embeddings mocked).
 * A site no tool call can reach here is driven through the exported function that renders it, run
 * inside the call's project scope. Both the text channel and structuredContent are read.
 */
import { describe, test, expect, afterAll, beforeAll, vi } from 'vitest';
import { zeroEmbedding } from './helpers/embedGeometry.js';

vi.mock('../services/embedding.js', () => ({
  embeddingService: {
    generateEmbedding: vi.fn(async () => ({ embedding: zeroEmbedding(), model: 'stub' })),
  },
}));
// The one site a tool call cannot reach deterministically is the lost-the-name-race arm of
// branch_open; a one-shot override of the name lookup lets the real route reach it.
const nameLookup = vi.hoisted(() => ({ blindOnce: false }));
vi.mock('../services/branchNames.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/branchNames.js')>();
  return {
    ...actual,
    lookupBranchName: vi.fn(async (...a: Parameters<typeof actual.lookupBranchName>) => {
      if (nameLookup.blindOnce) { nameLookup.blindOnce = false; return null; }
      return actual.lookupBranchName(...a);
    }),
  };
});

import { randomUUID } from 'node:crypto';
import { db } from '../config/database.js';
import { routeExecutor } from '../routes/index.js';
import { validateToolArguments } from '../middleware/validation.js';
import { runWithProjectScope } from '../services/effectiveProjectScope.js';
import { positionAgeNotice } from '../services/positionAgeNotice.js';
import { byproductPositionLines, positionalResponseLines, type PositionalReport } from '../services/positionalMint.js';
import { branchRoutes } from '../routes/branch.routes.js';
import { sessionRoutes } from '../routes/session.routes.js';
import { planBranchStart } from '../services/branchCharter.js';
import { NOT_ON_BRANCH_WARNING_TEXT } from '../config/notOnBranchConfig.js';
import type { BranchPosition } from '../services/branchPosition.js';
import { principalCtx, type PrincipalCtx } from './helpers/principalCtx.js';
import { testCallContext } from './helpers/testCallContext.js';

type Mode = { label: string; surface: 'gateway' | 'legacy'; entry: 'mcp' | 'flat' };
const GATEWAY_MCP: Mode = { label: 'gateway surface, mcp entry', surface: 'gateway', entry: 'mcp' };
const GATEWAY_FLAT: Mode = { label: 'gateway surface, flat entry', surface: 'gateway', entry: 'flat' };
const LEGACY_MCP: Mode = { label: 'legacy surface, mcp entry', surface: 'legacy', entry: 'mcp' };

const STAMP = Date.now();
const projectIds: string[] = [];
const id8 = (uuid: string) => uuid.replace(/-/g, '').slice(0, 8);
const textOf = (r: any): string => r?.content?.map((c: any) => c.text).join('\n') ?? '';
/** Both channels: the text lines, then structuredContent as JSON. */
const bothChannels = (r: any): string => `${textOf(r)}\n${JSON.stringify(r?.structuredContent ?? null)}`;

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
  const held = 'mandrel-hint-held';
  const out: Record<string, string> = {};
  const projectId = (
    await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'position hint fixture') RETURNING id`, [`poshint-${tag}`])
  ).rows[0].id as string;
  projectIds.push(projectId);
  // A second project, so a connection with none switched is not handed "the only project" (the
  // fallback for a caller that reaches every project when exactly one exists).
  projectIds.push(
    (await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'position hint bystander') RETURNING id`, [`poshint-other-${tag}`])).rows[0].id as string
  );

  const via = async (name: string, tool: string, args: any, ctx: PrincipalCtx): Promise<any> => {
    const r = await routeExecutor(tool, validateToolArguments(tool, args), ctx);
    out[name] = bothChannels(r);
    return r;
  };
  const quiet = async (tool: string, args: any, ctx: PrincipalCtx): Promise<any> =>
    routeExecutor(tool, validateToolArguments(tool, args), ctx);
  const open = (conn: string) => ctxOn(conn, mode.entry);
  const inScope = <T>(ctx: PrincipalCtx, fn: () => T): T => runWithProjectScope({ connectionId: ctx.connectionId, actor: ctx.actor, call: ctx.call } as any, fn);

  // ── a connection with a project ─────────────────────────────────────────────────────────
  const conn = `poshint-${tag}-a`;
  const a = open(conn);
  await quiet('project_switch', { project: projectId }, a);

  // unpositioned write: not-on-branch warning (+ structured offer)
  await via('unpositioned context_store', 'context_store', { content: 'nothing open', type: 'discussion' }, a);
  // first create auto-opens; a second same-type create reverts to trunk
  const d1 = await via('auto-open decision_record', 'decision_record', decisionArgs(`d1 ${tag}`), a);
  const d1Id = /ID: ([0-9a-f-]{36})/.exec(textOf(d1))![1];
  await via('branch_current (auto)', 'branch_current', {}, a);
  const d2 = await via('trunk-revert decision_record', 'decision_record', decisionArgs(`d2 ${tag}`), a);
  const d2Id = /ID: ([0-9a-f-]{36})/.exec(textOf(d2))![1];
  await via('branch_current (trunk)', 'branch_current', {}, a);
  await via('at-trunk context_store (capture)', 'context_store', { content: 'at trunk capture', type: 'discussion' }, a);
  const d3 = await via('at-trunk decision_record', 'decision_record', decisionArgs(`d3 ${tag}`), a);
  const d3Id = /ID: ([0-9a-f-]{36})/.exec(textOf(d3))![1];

  // explicit open, move, and the names the branch routes offer
  await quiet('branch_open', { id: id8(d1Id), name: held }, a);
  await via('branch_current (declared)', 'branch_current', {}, a);
  await via('branch_open moved', 'branch_open', { id: id8(d2Id) }, a);
  await via('branch_open name held (purpose)', 'branch_open', { name: held, purpose: 'again' }, a);
  await via('branch_open purpose without name', 'branch_open', { id: id8(d1Id), purpose: 'p' }, a);
  await via('branch_open name taken', 'branch_open', { id: id8(d2Id), name: held }, a);
  await via('branch_open name unknown', 'branch_open', { name: 'mandrel-hint-nobody' }, a);
  // lost the name race: the lookup saw nothing, the claim then found the holder
  nameLookup.blindOnce = true;
  await via('branch_open name taken (charter race)', 'branch_open', { name: held, purpose: 'race' }, a);
  nameLookup.blindOnce = false;
  await via('branch_open unresolved id', 'branch_open', { id: randomUUID() }, a);
  await via('branch_assign unresolved id', 'branch_assign', { id: randomUUID(), spine: id8(d1Id) }, a);
  // a tag-threaded record with no recorded position: branch_history's tag-only band, then declare it
  await db.query(
    `INSERT INTO links (from_id, from_type, to_id, to_type, edge_type, project_id, created_by, mint_via)
     VALUES ($1, 'decision', $2, 'decision', 'informs', $3, 'fixture', 'tag')`,
    [d3Id, d1Id, projectId]
  );
  await via('branch_history tag-only band', 'branch_history', { id: id8(d1Id) }, a);
  await via('branch_assign assigned', 'branch_assign', { id: id8(d3Id), spine: id8(d1Id) }, a);
  await via('branch_assign moved', 'branch_assign', { id: id8(d3Id), spine: id8(d2Id) }, a);
  await quiet('branch_close', {}, a);
  await via('branch_current (none)', 'branch_current', {}, a);

  // a position whose spine record was deleted out from under it
  const conn2 = `poshint-${tag}-b`;
  const b = open(conn2);
  await quiet('project_switch', { project: projectId }, b);
  const dGone = await quiet('decision_record', decisionArgs(`gone ${tag}`), b);
  const goneId = /ID: ([0-9a-f-]{36})/.exec(textOf(dGone))![1];
  await db.query('DELETE FROM technical_decisions WHERE id = $1', [goneId]);
  await via('branch_current (spine gone)', 'branch_current', {}, b);
  await via('context_store (spine gone)', 'context_store', { content: 'writes to a gone spine', type: 'discussion' }, b);

  // no active project
  const conn3 = `poshint-${tag}-c`;
  const c = open(conn3);
  const direct = async (name: string, fn: () => Promise<any>): Promise<void> => {
    out[name] = bothChannels(await inScope(c, fn));
  };
  await direct('branch_open no project', () => branchRoutes.handleOpen({ id: id8(d1Id) }, c as any));
  await direct('branch_history no project', () => branchRoutes.handleHistory({ id: id8(d1Id) }, c as any));
  await direct('branch_assign no project', () => branchRoutes.handleAssign({ id: id8(d1Id), spine: id8(d2Id) }, c as any));
  await direct('branch_assign missing args', () => branchRoutes.handleAssign({}, c as any));
  await direct('branch_unassign no project', () => branchRoutes.handleUnassign({ id: id8(d1Id) }, c as any));

  // strict anchor keying with no session identity: branch_current cannot read a position
  process.env.MANDREL_ANCHOR_STRICT_SESSION_KEYING = 'true';
  try {
    await direct('branch_current position unavailable', () => branchRoutes.handleCurrent({}, c as any));
  } finally {
    delete process.env.MANDREL_ANCHOR_STRICT_SESSION_KEYING;
  }

  // session hints
  await via('session_status no session', 'session_status', {}, c);
  await direct('session_heartbeat no session', () => sessionRoutes.handleHeartbeat({}, c as any));
  await direct('session_activity no session', () => sessionRoutes.handleActivity({ kind: 'note', detail: 'x' }, c as any));
  await via('session_get not found', 'session_get', { sessionId: randomUUID() }, c);
  await direct('session_list no project', () => sessionRoutes.handleList({}, c as any));

  // exported renderers, inside the call's scope
  const pos = (spineId: string): BranchPosition => ({
    spineId, spineType: 'decision', origin: 'declared', openedAt: new Date(0), memberWrites: 0,
    projectId, sessionKey: 'k',
  } as unknown as BranchPosition);
  inScope(a, () => {
    out['position age notice'] = positionAgeNotice(pos(d1Id)) ?? '';
    out['byproduct contested'] = byproductPositionLines({ position: null, refusal: null, yieldedTo: null, contested: pos(d2Id) }, d1Id);
    out['byproduct yielded'] = byproductPositionLines({ position: null, refusal: null, yieldedTo: pos(d2Id) }, d1Id);
    out['byproduct opened'] = byproductPositionLines({ position: pos(d1Id), refusal: null, yieldedTo: null }, d1Id);
    const report = (patch: Partial<PositionalReport>): PositionalReport =>
      ({ edges: [], warnings: [], namedTaskIds: [], autoOpened: false, revertedToTrunk: false, atTrunk: false, trunk: false, position: pos(d1Id), membership: { minted: true, reason: 'ok' }, ...patch }) as unknown as PositionalReport;
    out['response lines auto-opened'] = positionalResponseLines(report({ autoOpened: true }), d1Id);
    out['response lines reverted'] = positionalResponseLines(report({ revertedToTrunk: true, atTrunk: true }), d1Id);
    out['response lines at trunk'] = positionalResponseLines(report({ atTrunk: true }), d1Id);
    const refuse = (patch: any) => { const p = planBranchStart({ name: 'mandrel-topic', purpose: 'p', holder: null, projectName: 'x', ...patch }); return JSON.stringify(p); };
    out['charter plan: id given'] = refuse({ id: d1Id });
    out['charter plan: name held'] = refuse({ holder: { spineId: d1Id, spineType: 'decision', isAlias: false } });
  });
  return out;
}

// What each site must say. `gateway` is the gateway form for an MCP caller on a gateway instance;
// `legacy` is origin/main's text exactly. `forbid` is the legacy wording that must be gone from the
// gateway rendering.
const ID_RE = '[0-9a-f]{8}';
interface Expect { gateway: Array<string | RegExp>; legacy: Array<string | RegExp>; forbid: Array<string | RegExp> }
const NO_PROJECT_GATEWAY = "💡 project({action:'switch'}) first (or pass projectId).";
const NO_PROJECT_LEGACY = '💡 project_switch first (or pass projectId).';
const EXPECT: Record<string, Expect> = {
  'unpositioned context_store': {
    gateway: ["not on a branch — graph({action:'branch_open', name:'<name>'}) (or graph({action:'branch_open', id:'<id>'})) to put this work on one", new RegExp(`"offer":"graph\\(\\{action:'branch_open', id:'${ID_RE}'\\}\\)"`)],
    legacy: ['not on a branch — branch_open <name> (or branch_open <id>) to put this work on one', new RegExp(`"offer":"branch_open ${ID_RE}"`)],
    forbid: [/branch_open </, /"offer":"branch_open/],
  },
  'auto-open decision_record': {
    gateway: ["graph({action:'branch_close'}) to step off;", "graph({action:'branch_open', id:'<id>'}) to move."],
    legacy: ['branch_close to step off; branch_open <id> to move.'],
    forbid: [/branch_close to step off/, /branch_open <id> to move/],
  },
  'branch_current (auto)': {
    gateway: ["declared informs edge onto it; graph({action:'branch_close'}) to step off)"],
    legacy: ['declared informs edge onto it; branch_close to step off)'],
    forbid: [/branch_close to step off/],
  },
  'trunk-revert decision_record': {
    gateway: ["graph({action:'branch_open', id:'<id>'}) to stand on one deliberately."],
    legacy: ['no membership edge minted. branch_open <id> to stand on one deliberately.'],
    forbid: [/branch_open <id>/],
  },
  'branch_current (trunk)': {
    gateway: ["💡 graph({action:'branch_open', id:'<id>'}) to stand on a branch deliberately — that is what exits trunk."],
    legacy: ['💡 branch_open <id> to stand on a branch deliberately — that is what exits trunk.'],
    forbid: [/branch_open <id>/],
  },
  'at-trunk context_store (capture)': {
    gateway: ["At trunk — no membership edge minted. graph({action:'branch_open', id:'<id>'}) to stand on a branch."],
    legacy: ['At trunk — no membership edge minted. branch_open <id> to stand on a branch.'],
    forbid: [/branch_open <id>/],
  },
  'at-trunk decision_record': {
    gateway: ["At trunk — no membership edge minted. graph({action:'branch_open', id:'<id>'}) to stand on a branch."],
    legacy: ['At trunk — no membership edge minted. branch_open <id> to stand on a branch.'],
    forbid: [/branch_open <id>/],
  },
  'branch_current (declared)': {
    gateway: ["writes stamp a declared informs edge onto the spine — graph({action:'branch_close'}) to step off)"],
    legacy: ['writes stamp a declared informs edge onto the spine — branch_close to step off)'],
    forbid: [/branch_close to step off/],
  },
  'branch_open moved': {
    gateway: [new RegExp(`pop back with graph\\(\\{action:'branch_open', id:'${ID_RE}'\\}\\)\\)`)],
    legacy: [new RegExp(`pop back with branch_open ${ID_RE}\\)`)],
    forbid: [/pop back with branch_open/],
  },
  'branch_open name held (purpose)': {
    gateway: ["💡 graph({action:'branch_open', name:'mandrel-hint-held", /"offer":"graph\(\{action:'branch_open', name:'mandrel-hint-held/],
    legacy: [/💡 branch_open mandrel-hint-held/, /"offer":"branch_open mandrel-hint-held/],
    forbid: [/branch_open mandrel-hint-held/],
  },
  'branch_open purpose without name': {
    gateway: ["💡 graph({action:'branch_open', name:'<mandrel-your-topic>', purpose:'...'})"],
    legacy: ['💡 branch_open name:<mandrel-your-topic> purpose:"..."'],
    forbid: [/branch_open name:</],
  },
  'branch_open name taken': {
    gateway: ["💡 graph({action:'branch_open', name:'mandrel-hint-held", "— to open that existing branch instead.", /"offer":"graph\(\{action:'branch_open', name:'mandrel-hint-held/],
    legacy: [/💡 branch_open mandrel-hint-held {3}— to open that existing branch instead\./, /"offer":"branch_open mandrel-hint-held/],
    forbid: [/branch_open mandrel-hint-held/],
  },
  'branch_open name taken (charter race)': {
    gateway: ["The charter was archived and your position did not move.\n\n💡 graph({action:'branch_open', name:'mandrel-hint-held"],
    legacy: [/The charter was archived and your position did not move\.\n\n💡 branch_open mandrel-hint-held/],
    forbid: [/branch_open mandrel-hint-held/],
  },
  'branch_open name unknown': {
    gateway: ["💡 graph({action:'branch_open', id:'<spine id>', name:'mandrel-hint-nobody", /"offer":"graph\(\{action:'branch_open', id:'<spine id>', name:'mandrel-hint-nobody/],
    legacy: ['💡 branch_open <spine id> name:mandrel-hint-nobody', /"offer":"branch_open <spine id> name:mandrel-hint-nobody/],
    forbid: [/branch_open <spine id>/],
  },
  'branch_open unresolved id': {
    gateway: ["💡 Check the id (task({action:'list'}) / decision({action:'search'}) / context({action:'search'})), or store the "],
    legacy: ['💡 Check the id (task_list / decision_search / context_search), or store the '],
    forbid: [/task_list/, /decision_search/, /context_search/],
  },
  'branch_assign unresolved id': {
    gateway: ["💡 Check the id (task({action:'list'}) / decision({action:'search'}) / context({action:'search'}))."],
    legacy: ['💡 Check the id (task_list / decision_search / context_search).'],
    forbid: [/task_list/, /decision_search/, /context_search/],
  },
  'branch_current (none)': {
    gateway: ["💡 graph({action:'branch_open', id:'<id>'}) to stand on one (context, decision, or task) — or just "],
    legacy: ["💡 branch_open <id> to stand on one (context, decision, or task) — or just "],
    forbid: [/branch_open <id>/],
  },
  'branch_current (spine gone)': {
    gateway: ["💡 graph({action:'branch_close'}) to step off, or graph({action:'branch_open', id:'<id>'}) to stand somewhere real."],
    legacy: ['💡 branch_close to step off, or branch_open <id> to stand somewhere real.'],
    forbid: [/branch_close to step off/, /branch_open <id>/],
  },
  'context_store (spine gone)': {
    gateway: ["graph({action:'branch_close'}) to step off, or graph({action:'branch_open', id:'<id>'}) to stand somewhere real."],
    legacy: ['branch_close to step off, or branch_open <id> to stand somewhere real.'],
    forbid: [/branch_close to step off/, /branch_open <id>/],
  },
  'branch_history tag-only band': {
    gateway: ["DECLARE it with graph({action:'branch_assign', id:'<id>', spine:'<spine>'}), which makes", "hard-deleted on graph({action:'branch_close'}), so"],
    legacy: ['DECLARE it with branch_assign({id, spine}), which makes', 'hard-deleted on branch_close, so'],
    forbid: [/branch_assign\(\{id, spine\}\)/, /hard-deleted on branch_close/],
  },
  'branch_assign missing args': {
    gateway: ["💡 graph({action:'branch_history', id:'<spine>'}) lists `tagOnlyNoPositionIds`"],
    legacy: ['💡 branch_history({id: spine}) lists `tagOnlyNoPositionIds`'],
    forbid: [/branch_history\(\{id: spine\}\)/],
  },
  'branch_assign moved': {
    gateway: [new RegExp(`— graph\\(\\{action:'branch_history', id:'${ID_RE}'\\}\\) no longer lists it\\)`)],
    legacy: [new RegExp(` — branch_history ${ID_RE} no longer lists it\\)`)],
    forbid: [/— branch_history /],
  },
  'branch_current position unavailable': {
    gateway: ["(e.g. context({action:'store'})), then check again."],
    legacy: ['(e.g. context_store), then check again.'],
    forbid: [/e\.g\. context_store/],
  },
  'branch_open no project': { gateway: [NO_PROJECT_GATEWAY], legacy: [NO_PROJECT_LEGACY], forbid: [/project_switch first/] },
  'branch_history no project': { gateway: [NO_PROJECT_GATEWAY], legacy: [NO_PROJECT_LEGACY], forbid: [/project_switch first/] },
  'branch_assign no project': { gateway: [NO_PROJECT_GATEWAY], legacy: [NO_PROJECT_LEGACY], forbid: [/project_switch first/] },
  'branch_unassign no project': { gateway: [NO_PROJECT_GATEWAY], legacy: [NO_PROJECT_LEGACY], forbid: [/project_switch first/] },
  'session_status no session': {
    gateway: ["or call session({action:'start'}) to open one explicitly."],
    legacy: ['or call session_start to open one explicitly.'],
    forbid: [/session_start/],
  },
  'session_heartbeat no session': {
    gateway: ["Start one (session({action:'start'}), or any content write) first."],
    legacy: ['Start one (session_start, or any content write) first.'],
    forbid: [/session_start/],
  },
  'session_activity no session': {
    gateway: ["Start one (session({action:'start'}), or any content write) first."],
    legacy: ['Start one (session_start, or any content write) first.'],
    forbid: [/session_start/],
  },
  'session_get not found': {
    gateway: ["💡 Use session({action:'list'}) to enumerate the sessions this instance actually has."],
    legacy: ['💡 Use session_list to enumerate the sessions this instance actually has.'],
    forbid: [/Use session_list/],
  },
  'session_list no project': {
    gateway: ["set one with project({action:'switch'}), or pass"],
    legacy: ['set one with project_switch, or pass'],
    forbid: [/set one with project_switch/],
  },
  'position age notice': {
    gateway: ["graph({action:'branch_close'}) if this is stale"],
    legacy: ['branch_close if this is stale'],
    forbid: [/branch_close if/],
  },
  'byproduct contested': {
    gateway: [new RegExp(`To work this one: graph\\(\\{action:'branch_open', id:'${ID_RE}'\\}\\)\\.`)],
    legacy: [new RegExp(`To work this one: branch_open ${ID_RE}\\.`)],
    forbid: [/To work this one: branch_open/],
  },
  'byproduct yielded': {
    gateway: [new RegExp(`To work this one instead: graph\\(\\{action:'branch_open', id:'${ID_RE}'\\}\\)\\.`)],
    legacy: [new RegExp(`To work this one instead: branch_open ${ID_RE}\\.`)],
    forbid: [/To work this one instead: branch_open/],
  },
  'byproduct opened': {
    gateway: ["(graph({action:'branch_close'}) to step off)."],
    legacy: ['(branch_close to step off).'],
    forbid: [/branch_close to step off/],
  },
  'response lines auto-opened': {
    gateway: ["graph({action:'branch_close'}) to step off; graph({action:'branch_open', id:'<id>'}) to move."],
    legacy: ['branch_close to step off; branch_open <id> to move.'],
    forbid: [/branch_close to step off/, /branch_open <id>/],
  },
  'response lines reverted': {
    gateway: ["graph({action:'branch_open', id:'<id>'}) to stand on one deliberately."],
    legacy: ['branch_open <id> to stand on one deliberately.'],
    forbid: [/branch_open <id>/],
  },
  'response lines at trunk': {
    gateway: ["At trunk — no membership edge minted. graph({action:'branch_open', id:'<id>'}) to stand on a branch."],
    legacy: ['At trunk — no membership edge minted. branch_open <id> to stand on a branch.'],
    forbid: [/branch_open <id>/],
  },
  'charter plan: id given': {
    gateway: [/"offer":"graph\(\{action:'branch_open', id:'[0-9a-f-]{36}', name:'mandrel-topic'\}\)"/],
    legacy: [/"offer":"branch_open [0-9a-f-]{36} name:mandrel-topic"/],
    forbid: [/"offer":"branch_open/],
  },
  'charter plan: name held': {
    gateway: ["\"offer\":\"graph({action:'branch_open', name:'mandrel-topic'})\""],
    legacy: ['"offer":"branch_open mandrel-topic"'],
    forbid: [/"offer":"branch_open/],
  },
};

const has = (text: string, needle: string | RegExp) => (typeof needle === 'string' ? text.includes(needle) : needle.test(text));
const results = new Map<Mode, Record<string, string>>();

beforeAll(async () => {
  for (const m of [GATEWAY_MCP, GATEWAY_FLAT, LEGACY_MCP]) results.set(m, await collect(m));
}, 120_000);

afterAll(async () => {
  delete process.env.MANDREL_TOOL_SURFACE;
  for (const pid of projectIds) {
    try {
      await db.query('DELETE FROM links WHERE project_id = $1', [pid]);
      await db.query('DELETE FROM branch_positions WHERE project_id = $1', [pid]);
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
    // the hint sentences are checked on the text; the (`({action:`) ban is checked on the whole rendering
    expect(text, `${mode.label} / ${name}`).not.toContain('({action:');
    for (const need of EXPECT[name].legacy) expect(has(text, need), `missing ${String(need)} in:\n${text}`).toBe(true);
  });
});

describe('the not-on-branch constant is the legacy rendering', () => {
  test('NOT_ON_BRANCH_WARNING_TEXT is origin/main\'s sentence', () => {
    expect(NOT_ON_BRANCH_WARNING_TEXT).toBe('not on a branch — branch_open <name> (or branch_open <id>) to put this work on one');
  });
});
