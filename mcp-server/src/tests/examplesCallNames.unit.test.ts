/**
 * Curated examples and the help / explain / examples next-step lines name a tool in the form the
 * CALLER can call: the gateway form for an MCP caller on a gateway-surface instance (in the text and
 * in structuredContent alike), the curated snippets and flat lines unchanged for a call on the flat
 * entry and on a legacy instance. The corpus is never edited; the rewrite is at render time.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';

// Config modules read the database name at import; no connection is ever opened by this suite.
const ownDbName = vi.hoisted(() => {
  if (process.env.DATABASE_NAME !== undefined) return false;
  process.env.DATABASE_NAME = 'examples_call_names_unit';
  return true;
});
afterAll(() => { if (ownDbName) delete process.env.DATABASE_NAME; });

import { OP_BY_ID } from '../config/opRegistry.js';
import { rewriteSnippetOn } from '../config/opCallForm.js';
import { navigationHandler } from '../handlers/navigation.js';
import { runWithProjectScope } from '../services/effectiveProjectScope.js';
import { testCallContext } from './helpers/testCallContext.js';

const folded = [...OP_BY_ID.values()].filter((e) => e.kind === 'gateway' && e.action);
const GATEWAY_FORM = /\b(?:[a-z]+)\(\{ action: '/;

let saved: string | undefined;
beforeEach(() => { saved = process.env.MANDREL_TOOL_SURFACE; });
afterEach(() => {
  if (saved === undefined) delete process.env.MANDREL_TOOL_SURFACE;
  else process.env.MANDREL_TOOL_SURFACE = saved;
});

const inEntry = <T>(entry: 'flat' | 'mcp', fn: () => Promise<T>) =>
  runWithProjectScope({ connectionId: 'c1', actor: 'a', call: testCallContext({ entry }) }, fn);
const bodyOf = (res: any): string =>
  res.content.map((c: any) => c.text).join('\n') + '\n' + JSON.stringify(res.structuredContent ?? {});
const examplesOf = (id: string) => navigationHandler.getExamples({ toolName: id });

describe('curated examples follow the caller call form', () => {
  it('gateway surface, mcp entry: every folded op is shown in its gateway form, text and structuredContent', async () => {
    process.env.MANDREL_TOOL_SURFACE = 'gateway';
    let rendered = 0;
    await inEntry('mcp', async () => {
      for (const id of OP_BY_ID.keys()) {
        const res = await examplesOf(id);
        const sc = res.structuredContent?.examples ?? [];
        if (sc.length > 0) rendered++;
        const all = bodyOf(res);
        for (const op of folded) expect(all, `${op.opId}( in examples of ${id}`).not.toContain(`${op.opId}(`);
        const snippets = (res.content[0].text as string) + sc.map((e: any) => e.example).join('\n');
        for (const op of folded) expect(snippets).not.toMatch(new RegExp(`(?<![\\w.])${op.opId}\\(`));
      }
      expect(rendered).toBeGreaterThanOrEqual(40);

      const claim = await examplesOf('task_claim');
      for (const out of [claim.content[0].text, JSON.stringify(claim.structuredContent.examples)]) {
        expect(out).toContain("task({ action: 'claim',");
        expect(out).toContain('59823126');
      }
      expect(claim.structuredContent.examples[0].example).toContain('task({ action: \'claim\',\n  taskId: "59823126"\n})');
      const cur = await examplesOf('project_current');
      expect(cur.content[0].text).toContain("project({ action: 'current' })");
      expect(cur.structuredContent.examples[0].example).toBe("project({ action: 'current' })");
    });
  });

  it('gateway surface, mcp entry: help, explain, unknown-tool and footer lines name discover actions', async () => {
    process.env.MANDREL_TOOL_SURFACE = 'gateway';
    await inEntry('mcp', async () => {
      const help = bodyOf(await navigationHandler.getHelp());
      expect(help).toContain("discover({action:'explain', tool:'<toolname>'})");
      expect(help).toContain("discover({action:'examples', tool:'<toolname>'})");
      expect(help).toContain("project({action:'current'})");
      expect(help).not.toContain('• `mandrel_explain <toolname>`');
      const explain = bodyOf(await navigationHandler.explainTool({ toolName: 'task_claim' }));
      expect(explain).toContain("discover({action:'examples', tool:'task_claim'})");
      const unknown = bodyOf(await examplesOf('no_such_tool'));
      expect(unknown).toContain("discover({action:'catalog'})");
      expect(unknown).not.toContain('`mandrel_help`');
      const ex = bodyOf(await examplesOf('task_claim'));
      expect(ex).toContain("discover({action:'explain', tool:'task_claim'})");
      expect(ex).toContain("discover({action:'catalog'})");
    });
  });

  for (const [label, surface, entry] of [
    ['gateway surface, flat entry', 'gateway', 'flat'],
    ['legacy surface, mcp entry', 'legacy', 'mcp'],
  ] as const) {
    it(`${label}: curated snippets and next-step lines unchanged`, async () => {
      process.env.MANDREL_TOOL_SURFACE = surface;
      await inEntry(entry, async () => {
        for (const id of OP_BY_ID.keys()) {
          const res = await examplesOf(id);
          expect(bodyOf(res), id).not.toMatch(GATEWAY_FORM);
          expect(bodyOf(res), id).not.toContain('discover({action');
        }
        const claim = await examplesOf('task_claim');
        expect(claim.content[0].text).toContain('task_claim({\n  taskId: "59823126"\n})');
        expect(claim.structuredContent.examples[0].example).toContain('task_claim({\n  taskId: "59823126"\n})');
        expect(claim.content[0].text).toContain('• `mandrel_explain task_claim` - Get detailed parameter documentation');
        expect(claim.content[0].text).toContain('• `mandrel_help` - See all available tools by category');
        const help = bodyOf(await navigationHandler.getHelp());
        expect(help).toContain('• `mandrel_explain <toolname>` - Get detailed help for any tool');
        expect(help).toContain('• `mandrel_examples <toolname>` - See usage examples');
        expect(help).toContain('• `project_current` - Check current project');
        expect(help).toContain('• `mandrel_ping` - Test connectivity');
        expect(bodyOf(await navigationHandler.explainTool({ toolName: 'task_claim' }))).toContain(
          'Use `mandrel_examples task_claim` to see usage examples.'
        );
        expect(bodyOf(await examplesOf('no_such_tool'))).toContain('Use `mandrel_help` to see all tools organized by category.');
      });
    });
  }

  it('rewriter: empty call, empty object, non-folded names, identifier tails and non-gateway surfaces pass through', () => {
    expect(rewriteSnippetOn('gateway', 'project_current()')).toBe("project({ action: 'current' })");
    expect(rewriteSnippetOn('gateway', 'project_current({})')).toBe("project({ action: 'current' })");
    expect(rewriteSnippetOn('gateway', 'my_task_claim({ a: 1 })')).toBe('my_task_claim({ a: 1 })');
    expect(rewriteSnippetOn('gateway', 'not_an_op({ a: 1 })')).toBe('not_an_op({ a: 1 })');
    expect(rewriteSnippetOn('legacy', 'task_claim({ a: 1 })')).toBe('task_claim({ a: 1 })');
  });
});
