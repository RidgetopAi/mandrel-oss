/**
 * Recall and search hints name a tool the CALLER can call.
 *
 * An MCP caller on a gateway-surface instance reaches `project_list` only as
 * `project({action:'list'})`, so a refusal that says "use project_list" names a tool it cannot
 * reach. RULE: the gateway form for an MCP caller on a gateway instance; the flat op id, with the
 * legacy text unchanged, for a call that arrived on the flat entry and on a legacy instance.
 *
 * Driven through validate → routeExecutor (the shipped entry, real database, embeddings mocked).
 * A site no tool call reaches deterministically (the strict-keying refusal, the handler-level
 * active-project delete refusal) is driven through the function that renders it, run inside the
 * call's project scope. Both the text channel and structuredContent are read.
 */
import { describe, test, expect, afterAll, beforeAll, vi } from 'vitest';
import { zeroEmbedding } from './helpers/embedGeometry.js';

vi.mock('../services/embedding.js', () => ({
  embeddingService: {
    generateEmbedding: vi.fn(async () => ({ embedding: zeroEmbedding(), model: 'stub' })),
  },
}));

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { db } from '../config/database.js';
import { routeExecutor } from '../routes/index.js';
import { validateToolArguments } from '../middleware/validation.js';
import { runWithProjectScope } from '../services/effectiveProjectScope.js';
import { projectHandler, AnchorSessionKeyError } from '../handlers/project.js';
import { ARTIFACT_REF_CONFIG, PROVIDER_RULES, effectiveProviders, effectiveArtifactTypes } from '../config/artifactRefConfig.js';
import { validateArtifactRef } from '../config/artifactRef.js';
import { projectCurrentState, selectArtifactHead, type CurrentStateInputNode } from '../services/currentStateCore.js';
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

/** A valid artifact reference carrying a writer observation, derived from the product's own config. */
function artifactRef(): Record<string, unknown> {
  for (const artifactType of effectiveArtifactTypes()) {
    for (const provider of effectiveProviders()) {
      const rule = PROVIDER_RULES[provider];
      const candidate: Record<string, unknown> = {
        artifactType,
        repository: 'example-repo',
        head: 'a'.repeat(40),
        base: 'b'.repeat(40),
        sha256: 'c'.repeat(64),
        producerThread: 'T-recall-hint-contract',
        observed: { sha256: 'c'.repeat(64), head: 'a'.repeat(40) },
        retrieval: {
          provider,
          [rule.locatorField]: rule.locatorField === 'uri' ? 'https://example.invalid/artifacts/thing.bundle' : '/srv/artifacts/thing.bundle',
        },
      };
      if (validateArtifactRef(candidate).ok) return candidate;
    }
  }
  throw new Error('no valid (artifactType × provider) combination — fixture cannot be built');
}
const artifactMetadata = () => ({ [ARTIFACT_REF_CONFIG.metadataKey]: [artifactRef()] });

/** Every site, keyed by name: the text channel + structuredContent each rendered. */
async function collect(mode: Mode): Promise<Record<string, string>> {
  process.env.MANDREL_TOOL_SURFACE = mode.surface;
  const tag = `${mode.surface}-${mode.entry}-${STAMP}`;
  const out: Record<string, string> = {};
  const mk = async (suffix: string): Promise<string> => {
    const id = (await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'recall hint fixture') RETURNING id`, [`rshint-${suffix}-${tag}`])).rows[0].id as string;
    projectIds.push(id);
    return id;
  };
  const closedProject = await mk('closed');
  const openProject = await mk('open');
  const conn = `rshint-${tag}-a`;
  const a = ctxOn(conn, mode.entry);
  const call = (tool: string, args: any, ctx: PrincipalCtx = a): Promise<any> =>
    routeExecutor(tool, validateToolArguments(tool, args), ctx);
  const via = async (name: string, tool: string, args: any): Promise<any> => {
    const r = await call(tool, args);
    out[name] = bothChannels(r);
    return r;
  };
  const inScope = <T>(ctx: PrincipalCtx, fn: () => T): T =>
    runWithProjectScope({ connectionId: ctx.connectionId, actor: ctx.actor, call: ctx.call } as any, fn);
  const task = async (title: string, status?: string, metadata?: any): Promise<string> => {
    const r = await call('task_create', { title, ...(metadata ? { metadata } : {}) });
    const id = r.structuredContent.task.id as string;
    if (status) await call('task_update', { taskId: id, status });
    return id;
  };

  // ── project-reference refusals ────────────────────────────────────────────────────────────
  await call('project_switch', { project: closedProject });
  await via('smart_search unknown project', 'smart_search', { query: 'anything', projectId: `no-such-project-${tag}` });
  await via('smart_search blank project', 'smart_search', { query: 'anything', projectId: '   ' });

  // ── recall_thread anchor misses ───────────────────────────────────────────────────────────
  await via('recall_thread ref miss', 'recall_thread', { anchor: `ref:no-such-slug-${tag}` });
  await via('recall_thread id miss', 'recall_thread', { anchor: 'deadbeef' });

  // ── a closed project: released, unreleased, and an open decision on a released task ────
  const released = await task('released task', 'completed', artifactMetadata());
  const unreleased = await task('unreleased task', 'completed');
  const decided = await task('released task with a decision', 'completed', artifactMetadata());
  const dec = await call('decision_record', { decisionType: 'architecture', title: `rs decision ${tag}`, description: 'd', rationale: 'r', impactLevel: 'low' });
  const decId = /ID: ([0-9a-f-]{36})/.exec(textOf(dec))![1];
  await call('link', { from: decId, fromType: 'decision', to: decided, toType: 'task', edgeType: 'informs' });
  await via('current: released task, observed artifact', 'recall_thread', { anchor: released, altitude: 'current' });
  await via('current: completed task, no artifact', 'recall_thread', { anchor: unreleased, altitude: 'current' });
  await via('current: open decision on released task', 'recall_thread', { anchor: decided, altitude: 'current' });
  await via('project_insights: every task closed', 'project_insights', {});

  // ── an open project: one unlinked in-progress task ────────────────────────────────────
  await call('project_switch', { project: openProject });
  const live = await task('unlinked in-progress task', 'in_progress');
  await via('project_insights: unlinked in-progress task', 'project_insights', {});

  // ── a dependency that does not exist ──────────────────────────────────────────────────
  await via('task_update blocked on a missing dependency', 'task_update', { taskId: live, status: 'blocked', dependencies: [randomUUID()] });

  // ── refusals rendered inside the call's scope ─────────────────────────────────────────
  inScope(a, () => { out['strict-keying refusal'] = new AnchorSessionKeyError('branch_open', undefined).message; });
  const del = await inScope(a, () => projectHandler.deleteProject(openProject, true));
  out['active-project delete refusal'] = JSON.stringify(del);
  return out;
}

// What each site must say. `gateway` is the gateway form for an MCP caller on a gateway instance;
// `legacy` is origin/main's sentence exactly, written out as a literal. `forbid` lists the folded
// op ids the site's legacy hint names: none may appear as a word anywhere in the gateway response.
interface Expect { gateway: string[]; legacy: string[]; forbid: string[] }
const EXPECT: Record<string, Expect> = {
  'smart_search unknown project': {
    gateway: ["💡 Use project({action:'list'}) to see available projects, then pass an existing project id"],
    legacy: ['💡 Use project_list to see available projects, then pass an existing project id'],
    forbid: ['project_list'],
  },
  'smart_search blank project': {
    gateway: ["project({action:'list'}) shows both."],
    legacy: ['project_list shows both.'],
    forbid: ['project_list'],
  },
  'recall_thread ref miss': {
    gateway: ["Check the slug, or use context({action:'search'}) to find the record and pass its id."],
    legacy: ['Check the slug, or use context_search to find the record and pass its id.'],
    forbid: ['context_search'],
  },
  'recall_thread id miss': {
    gateway: ["Use context({action:'search'}) / decision({action:'search'}) / task({action:'list'}) to find it and copy its 🆔 ID."],
    legacy: ['Use context_search / decision_search / task_list to find it and copy its 🆔 ID.'],
    forbid: ['context_search', 'decision_search', 'task_list'],
  },
  'current: released task, observed artifact': {
    gateway: [
      "NOT a verification; verify with context({action:'artifact'})\n",
      "verify with context({action:'artifact'}) (fail-closed).\"",
    ],
    legacy: ['NOT a verification; verify with context_artifact\n', 'verify with context_artifact (fail-closed).\"'],
    forbid: ['context_artifact'],
  },
  'current: completed task, no artifact': {
    gateway: ["(context({action:'store'})/task({action:'update'}) metadata.artifacts)"],
    legacy: ['(context_store/task_update metadata.artifacts)'],
    forbid: ['context_store', 'task_update'],
  },
  'current: open decision on released task': {
    gateway: ["(decision({action:'update'}) outcomeStatus)", "verify with context({action:'artifact'})"],
    legacy: ['(decision_update outcomeStatus)', 'verify with context_artifact'],
    forbid: ['decision_update', 'context_artifact'],
  },
  'project_insights: every task closed': {
    gateway: [
      "(decision({action:'update'}) outcomeStatus)",
      "(decision({action:'update'}) outcomeStatus / a linked outcome record)",
    ],
    legacy: ['(decision_update outcomeStatus)', '(decision_update outcomeStatus / a linked outcome record)'],
    forbid: ['decision_update'],
  },
  'project_insights: unlinked in-progress task': {
    gateway: ["Link them with `graph({action:'link'})` (decided_by"],
    legacy: ['Link them with `link` (decided_by'],
    forbid: ['`link`'],
  },
  'task_update blocked on a missing dependency': {
    gateway: ["Check the id with task({action:'list'}), or name a party instead."],
    legacy: ['Check the id with task_list, or name a party instead.'],
    forbid: ['task_list'],
  },
  'strict-keying refusal': {
    gateway: ["session-creating operation (e.g. context({action:'store'})) so a session is bound to it"],
    legacy: ['session-creating operation (e.g. context_store) so a session is bound to it'],
    forbid: ['context_store'],
  },
  'active-project delete refusal': {
    gateway: ["Switch to another project first (project({action:'switch'})), then delete."],
    legacy: ['Switch to another project first (project_switch), then delete.'],
    forbid: ['project_switch'],
  },
};

const word = (id: string): RegExp => new RegExp(`(?<![\\w.])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w])`);
const results = new Map<Mode, Record<string, string>>();
const siteNames = Object.keys(EXPECT);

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

describe('every site is reached in every mode', () => {
  test.each(siteNames)('%s renders in all three modes', (name) => {
    for (const m of [GATEWAY_MCP, GATEWAY_FLAT, LEGACY_MCP]) {
      expect(results.get(m)![name], `${name} / ${m.label}`).toBeTruthy();
    }
  });
});

describe('gateway surface, call on the mcp entry: the gateway form, no folded op id', () => {
  test.each(siteNames)('%s', (name) => {
    const text = results.get(GATEWAY_MCP)![name];
    for (const need of EXPECT[name].gateway) expect(text.includes(need), `missing ${need} in:\n${text}`).toBe(true);
    for (const bad of EXPECT[name].legacy) expect(text.includes(bad), `legacy wording ${bad} in:\n${text}`).toBe(false);
    for (const id of EXPECT[name].forbid) expect(word(id).test(text), `folded op id ${id} in:\n${text}`).toBe(false);
  });
});

describe.each([[GATEWAY_FLAT], [LEGACY_MCP]])('$label: flat op ids, the origin/main text exactly', (mode) => {
  test.each(siteNames)('%s', (name) => {
    const text = results.get(mode)![name];
    expect(text, `${mode.label} / ${name}`).not.toContain('({action:');
    for (const need of EXPECT[name].legacy) expect(text.includes(need), `missing ${need} in:\n${text}`).toBe(true);
  });
});

describe('the pure cores render the advertised surface when called without one', () => {
  const nodes = (): CurrentStateInputNode[] => [{
    id: 'task-1', type: 'task', title: 't', content: '', createdAt: new Date(0), updatedAt: new Date(0),
    status: 'completed', outcomeStatus: null, implementationStatus: null, contextType: null, metadata: {},
    trust: { band: 'unproven', score: 1, superseded: false } as any,
  } as CurrentStateInputNode];
  test.each([['gateway', "(context({action:'store'})/task({action:'update'}) metadata.artifacts)"], ['legacy', '(context_store/task_update metadata.artifacts)']] as const)(
    'projectCurrentState with MANDREL_TOOL_SURFACE=%s',
    (surface, expected) => {
      process.env.MANDREL_TOOL_SURFACE = surface;
      expect(projectCurrentState(nodes(), 'task-1').nextAction.action).toContain(expected);
      expect(projectCurrentState(nodes(), 'task-1', undefined, undefined, undefined, [], 'legacy').nextAction.action).toContain('(context_store/task_update metadata.artifacts)');
    }
  );
  test('selectArtifactHead note follows the advertised surface by default', () => {
    const withRef = [{ ...nodes()[0], metadata: artifactMetadata() }];
    process.env.MANDREL_TOOL_SURFACE = 'gateway';
    expect(selectArtifactHead(withRef).head?.note).toContain("verify with context({action:'artifact'}) (fail-closed).");
    process.env.MANDREL_TOOL_SURFACE = 'legacy';
    expect(selectArtifactHead(withRef).head?.note).toContain('verify with context_artifact (fail-closed).');
  });
});

describe('the two cores stay DB-free', () => {
  // origin/main's imports of a module under services/ (a './' specifier), written as literals.
  const SERVICES_IMPORTS: Record<string, string[]> = {
    'currentStateCore.ts': ['./trustModel.js', './recallThreadCore.js'],
    'projectCoverageCore.ts': ['./trustModel.js', './recallThreadCore.js', './currentStateCore.js'],
  };
  test.each(Object.entries(SERVICES_IMPORTS))('%s imports no new services module', (file, allowed) => {
    const src = readFileSync(new URL(`../services/${file}`, import.meta.url), 'utf8');
    const specs = [...src.matchAll(/from '(\.\/[^']+)'/g)].map((m) => m[1]);
    expect([...new Set(specs)].sort()).toEqual([...allowed].sort());
  });
});
