/**
 * Project hints, paging hints, connect instructions and the defaulted write echo name a tool in
 * the form the CALLER can call: the gateway form for an MCP caller on a gateway-surface instance,
 * the flat op id on a legacy instance or for a call that arrived on the flat HTTP entry.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const projectRows = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`,
    name: `proj-${i}`,
    description: `desc ${i}`,
    status: 'active',
    isActive: false,
    contextCount: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  }));

const mocks = vi.hoisted(() => ({ rows: 26 }));

vi.mock('../handlers/project.js', () => ({
  projectHandler: {
    listProjects: vi.fn(async () => projectRows(mocks.rows)),
    getCurrentProjectId: vi.fn(async () => '11111111-1111-1111-1111-111111111111'),
  },
}));

vi.mock('../handlers/tasks.js', () => ({
  tasksHandler: {
    listTasks: vi.fn(async () =>
      Array.from({ length: 5 }, (_, i) => ({
        id: `22222222-2222-2222-2222-${String(i).padStart(12, '0')}`,
        title: `task ${i}`,
        type: 'feature',
        status: 'todo',
        priority: 'medium',
        tags: [],
        description: '',
        assignedTo: null,
        createdAt: new Date(0),
        dueAt: null,
        blockedOn: null,
      }))),
    countTasks: vi.fn(async () => 12),
  },
}));
vi.mock('../services/taskBlockedOnCapability.js', async (orig) => ({
  ...(await orig<object>()),
  assertDueAtQueryable: vi.fn(async () => undefined),
}));
vi.mock('../services/taskClosedAtCapability.js', async (orig) => ({
  ...(await orig<object>()),
  assertClosedAtQueryable: vi.fn(async () => undefined),
}));

vi.mock('../services/projectLookup.js', () => ({
  resolveProject: async () => ({ name: 'Acme' }),
  effectiveProjectRecord: async () => undefined,
}));
vi.mock('../services/principalScopeLadder.js', () => ({
  principalLadderForCall: async () => ({ source: 'default' }),
}));

import { projectRoutes } from '../routes/project.routes.js';
import { tasksRoutes } from '../routes/tasks.routes.js';
import { buildWriteEcho } from '../utils/projectEcho.js';
import { formatInstructions, formatWriteEcho } from '../config/projectEchoConfig.js';
import { runWithProjectScope } from '../services/effectiveProjectScope.js';
import { testCallContext } from './helpers/testCallContext.js';

const FLAT_IDS = ['project_list', 'project_switch', 'project_current', 'project_create', 'task_list'];
const word = (id: string) => new RegExp(`\\b${id}\\b`);

let saved: string | undefined;
beforeEach(() => { saved = process.env.MANDREL_TOOL_SURFACE; mocks.rows = 26; });
afterEach(() => {
  if (saved === undefined) delete process.env.MANDREL_TOOL_SURFACE;
  else process.env.MANDREL_TOOL_SURFACE = saved;
});

const text = (res: any): string => res.content.map((c: any) => c.text).join('\n');
const listProjects = async (offset = 0, limit = 20) =>
  text(await projectRoutes.handleList({ offset, limit }, { sessionId: 'surface-names', call: testCallContext() } as any));
const listTasks = async () =>
  text(await (tasksRoutes as any).handleList({ offset: 0, limit: 5, projectId: '11111111-1111-1111-1111-111111111111' }, {}));

function renderAll(): Promise<string[]> {
  return (async () => {
    mocks.rows = 26;
    const withProjects = await listProjects(0, 20);
    const tasks = await listTasks();
    mocks.rows = 0;
    const none = await listProjects(0, 20);
    return [
      formatInstructions('Acme'),
      formatInstructions('Acme', 'x-mandrel-project header'),
      formatInstructions(undefined),
      formatWriteEcho('Acme', '8c62f00d', true),
      withProjects,
      none,
      tasks,
    ];
  })();
}

describe('call names follow the caller surface', () => {
  it('gateway surface: gateway forms, no flat op id as a word', async () => {
    process.env.MANDREL_TOOL_SURFACE = 'gateway';
    const all = await renderAll();
    for (const t of all) for (const id of FLAT_IDS) expect(t, `${id} in:\n${t}`).not.toMatch(word(id));
    const joined = all.join('\n');
    for (const s of [
      "project({action:'switch'",
      "project({action:'current'",
      "project({action:'create'",
      "project({action:'list'",
      "offset:20",
      "task({action:'list'",
      "offset:5",
    ]) expect(joined).toContain(s);
  });

  it('legacy surface: flat op ids, never a gateway form', async () => {
    process.env.MANDREL_TOOL_SURFACE = 'legacy';
    const all = await renderAll();
    const joined = all.join('\n');
    for (const id of FLAT_IDS) expect(joined).toMatch(word(id));
    expect(joined).not.toContain('({action:');
  });

  it('gateway surface, call on the flat entry: project list names flat ids; mcp entry names gateway forms', async () => {
    process.env.MANDREL_TOOL_SURFACE = 'gateway';
    const flat = await runWithProjectScope(
      { connectionId: 'c1', actor: 'a', call: testCallContext({ entry: 'flat' }) },
      () => listProjects(0, 20)
    );
    expect(flat).toMatch(word('project_list'));
    expect(flat).toMatch(word('project_switch'));
    expect(flat).not.toContain('({action:');
    const mcp = await runWithProjectScope(
      { connectionId: 'c1', actor: 'a', call: testCallContext({ entry: 'mcp' }) },
      () => listProjects(0, 20)
    );
    expect(mcp).toContain("project({action:'switch'");
    expect(mcp).not.toMatch(word('project_switch'));
  });

  it('live write echo (buildWriteEcho, defaulted target) follows the caller surface and entry', async () => {
    const id = '8c62f00d-1111-2222-3333-444455556666';
    const inEntry = (entry: 'flat' | 'mcp') =>
      runWithProjectScope(
        { connectionId: 'c1', actor: 'a', call: testCallContext({ entry }) },
        () => buildWriteEcho(id)
      );
    process.env.MANDREL_TOOL_SURFACE = 'gateway';
    const mcp = await inEntry('mcp');
    expect(mcp).toContain("project({action:'switch'");
    expect(mcp).not.toMatch(word('project_switch'));
    const flat = await inEntry('flat');
    expect(flat).toMatch(word('project_switch'));
    expect(flat).not.toContain('({action:');
    process.env.MANDREL_TOOL_SURFACE = 'legacy';
    const legacy = await inEntry('mcp');
    expect(legacy).toMatch(word('project_switch'));
    expect(legacy).not.toContain('({action:');
  });
});
