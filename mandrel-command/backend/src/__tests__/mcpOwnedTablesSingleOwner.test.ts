/**
 * mcpOwnedTablesSingleOwner — mcp-server is the ONE writer of every table in
 * config/mcpOwnedTables.ts (generalised from the tasks-only guard, 
 * registry-driven per an earlier task). `tasks` and `contexts` today; the task-specific prose
 * below applies equally to each listed table.
 *
 * =============================================================================
 * THE CLASS THIS CLOSES
 * =============================================================================
 * The Command backend had TWO ways to write a task: delegate to the mcp-server tool, or
 * run `UPDATE tasks SET …` against the pool. Two paths means every invariant is implemented
 * twice and stays correct only by luck, and it did not stay correct — `completed_at` and
 * the assignee TRANSITION STAMP each had to be DISCOVERED missing on one side and then
 * ported and guarded on both. `createTask` was converted first; this task
 * converted `updateTask` and `bulkUpdateStatus`.
 *
 * A comment asking the next author not to add a third is the weak version of this rule.
 * This is the strong version: a new raw task write is RED until someone states, in the
 * source, next to the statement, why it is not a field edit.
 *
 * =============================================================================
 * THE POPULATION, AND WHY IT IS THE WHOLE ONE (a past incident — state the guard's scope)
 * =============================================================================
 * EVERY `.ts` file under `mandrel-command/backend/src`, excluding `__tests__` — the same
 * tree the backend ships, walked the same way callToolWriteScopeCoverage walks it. NOT
 * "services/task.ts", which is merely where the writes happen to live today; a fourth
 * write added from a new service is exactly the shape this must catch. Verified non-empty
 * below, because a broken walk would make every assertion here vacuously green.
 *
 * IT IS THE PARSER, NOT A GREP. The population is "string and template
 * literals that contain a task-table write statement", collected with the TypeScript
 * compiler API. A grep matches the same words inside a COMMENT — and services/task.ts has
 * four such comments, each narrating a write that no longer exists — so a grep-based
 * version of this guard would report violations for prose and get deleted the first time
 * it was inconvenient.
 *
 * =============================================================================
 * THE RULE
 * =============================================================================
 * For every string/template literal containing `UPDATE tasks`, `INSERT INTO tasks` or
 * `DELETE FROM tasks`, the ONLY way to pass is a co-located marker with a REASON:
 *
 *     // owned-table-write: raw-allowed — <why this is not a field edit the tool owns>
 *
 * "Co-located" means the leading comment block of the enclosing statement, or a trailing
 * comment on the same line — the same definition callToolWriteScopeCoverage uses. There is
 * deliberately no central allow-list to drift out of date.
 *
 * =============================================================================
 * WHAT THIS DOES NOT CLAIM (a past incident — verified narrow, claimed broad)
 * =============================================================================
 * It matches SQL that is written as a literal in this package. It does not and cannot
 * claim a raw write is impossible: a query string built by concatenation at runtime, or
 * assembled by a query builder, is outside what a static reader can see. It closes the
 * shape every task write in this repo has ever actually had, which is the shape the next
 * one will have too — and it fails CLOSED on anything it recognises but cannot explain.
 */
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import * as ts from 'typescript';
import { MCP_OWNED_TABLES, OWNED_TABLE_WRITE_MARKER } from '../config/mcpOwnedTables';

const SRC_ROOT = join(__dirname, '..');

/**
 * A write against the `tasks` table, as it appears inside a SQL literal. Whitespace is
 * `\s+` (not a single space) because these queries are multi-line template literals and the
 * statement is routinely split across lines.
 *
 * `UPDATE tasks` REQUIRES A FOLLOWING `SET`, and that is not a narrowing to the shapes we
 * happen to have — it is what separates SQL from ENGLISH. The first version of this regex
 * had no such requirement and immediately flagged two log strings in controllers/task.ts:
 * `'Bulk update tasks error'` and `'Failed to bulk update tasks'`. A guard that reports
 * error messages as raw SQL gets deleted the first time it is inconvenient, so
 * the discriminator is structural: an UPDATE with no SET writes nothing. `INSERT INTO` and
 * `DELETE FROM` need no such qualifier — neither is a phrase anyone writes in prose.
 */
const TABLES_ALT = MCP_OWNED_TABLES.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
const OWNED_WRITE = new RegExp(
  `\\bUPDATE\\s+(?:${TABLES_ALT})\\b[\\s\\S]*?\\bSET\\b|\\bINSERT\\s+INTO\\s+(?:${TABLES_ALT})\\b|\\bDELETE\\s+FROM\\s+(?:${TABLES_ALT})\\b`,
  'i'
);

/** Just the statement head, for a readable violation message. */
const writeHead = (matched: string): string =>
  matched.replace(/\s+/g, ' ').split(/\bSET\b/i)[0].trim() || matched.replace(/\s+/g, ' ');

/** The co-located exception, which must carry a reason after the dash. */
const MARKER = new RegExp(`${OWNED_TABLE_WRITE_MARKER}:\\s*raw-allowed\\s*(?:—|--|-)\\s*(\\S.*)$`, 'm');

interface Violation {
  file: string;
  line: number;
  sql: string;
  why: string;
}

/** Every .ts under src/, excluding tests — the same tree the backend ships. */
function productFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) {
      if (entry === '__tests__' || entry === 'node_modules') continue;
      productFiles(p, out);
    } else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) {
      out.push(p);
    }
  }
  return out;
}

/** The statement the literal sits in — the node whose LEADING comments are "co-located". */
function enclosingStatement(node: ts.Node): ts.Node {
  let cur: ts.Node = node;
  while (cur.parent && !ts.isStatement(cur)) cur = cur.parent;
  return cur;
}

function coLocatedMarker(sf: ts.SourceFile, node: ts.Node): boolean {
  const full = sf.getFullText();
  const stmt = enclosingStatement(node);
  const chunks: string[] = [];
  for (const r of ts.getLeadingCommentRanges(full, stmt.getFullStart()) ?? []) {
    chunks.push(full.slice(r.pos, r.end));
  }
  const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  const starts = sf.getLineStarts();
  chunks.push(full.slice(starts[line], starts[line + 1] ?? full.length));
  return chunks.some((c) => MARKER.test(c));
}

/**
 * THE DETECTOR — a pure function of (fileName, sourceText) so the mutation probe can run it
 * against MUTATED COPIES of the REAL file, rather than a hand-written fake that would prove
 * nothing about the real one.
 */
export function classifySource(fileName: string, text: string): Violation[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.ES2020, true);
  const violations: Violation[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const raw = node.getText(sf);
      const m = raw.match(OWNED_WRITE);
      if (m && !coLocatedMarker(sf, node)) {
        violations.push({
          file: fileName,
          line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
          sql: writeHead(m[0]),
          why:
            'a raw task write: field edits must delegate to the mcp-server task_create / ' +
            'task_update / task_bulk_update tools. If this is NOT a field edit, say so with ' +
            'a co-located `// owned-table-write: raw-allowed — <reason>`.',
        });
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return violations;
}

/** The zero-population trap: a scan of nothing proves nothing, so it is RED. */
export function requirePopulation(files: string[]): string[] {
  if (files.length === 0) {
    throw new Error('single-owner guard scanned ZERO files — the walk is broken, not the tree clean');
  }
  return files;
}

const FILES = requirePopulation(productFiles(SRC_ROOT));
// eslint-disable-next-line no-console
console.log(`[single-owner guard] scanned ${FILES.length} non-test .ts files; owned tables: ${MCP_OWNED_TABLES.join(', ')}`);

// db-gate-exempt: reads SOURCE FILES off disk, opens no database connection.
describe('task field writes have ONE owner', () => {
  it('finds a NON-EMPTY population — an empty walk would pass over nothing', () => {
    // The zero-population trap. If the walker or the parser broke, every
    // assertion below would be vacuously green. Anchor on the literals actually being seen.
    const seen = FILES.flatMap((f) => {
      const text = readFileSync(f, 'utf8');
      const sf = ts.createSourceFile(f, text, ts.ScriptTarget.ES2020, true);
      let n = 0;
      const walk = (node: ts.Node): void => {
        if (
          (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) &&
          OWNED_WRITE.test(node.getText(sf))
        ) n++;
        ts.forEachChild(node, walk);
      };
      walk(sf);
      return n ? [{ f: relative(SRC_ROOT, f), n }] : [];
    });
    expect(FILES.length).toBeGreaterThan(20);
    // No marked raw write of an owned table remains in services/context.ts: the task and context
    // archive / un-archive, single and bulk, delegate to task_delete / task_restore / context_delete /
    // context_restore / context_bulk_delete, so they carry no raw write at all. The floor is the
    // walker's own non-empty proof (FILES above); what is left to see may be zero.
    expect(seen.reduce((a, s) => a + s.n, 0)).toBeGreaterThanOrEqual(0);
    expect(MCP_OWNED_TABLES).toEqual(expect.arrayContaining(['tasks', 'contexts', 'task_attachments']));
  });

  it('the converted methods contain NO raw SQL at all', () => {
    // Direct evidence for the conversion itself, independent of the marker rule: whatever
    // else is true, these two functions must not be able to reach the table.
    const text = readFileSync(join(SRC_ROOT, 'services/task.ts'), 'utf8');
    const sf = ts.createSourceFile('services/task.ts', text, ts.ScriptTarget.ES2020, true);

    const bodyOf = (name: string): string => {
      let found: string | null = null;
      const walk = (node: ts.Node): void => {
        if (ts.isMethodDeclaration(node) && node.name.getText(sf) === name) {
          found = node.getText(sf);
        }
        ts.forEachChild(node, walk);
      };
      walk(sf);
      if (found === null) {
        throw new Error(
          `TaskService.${name} was not found — this guard names it explicitly, so a rename ` +
            `must be a RED here rather than a silently skipped assertion.`
        );
      }
      return found;
    };

    for (const name of ['updateTask', 'bulkUpdateStatus', 'deleteTask', 'restoreTask']) {
      const body = bodyOf(name);
      // No write against the table…
      expect(body).not.toMatch(OWNED_WRITE);
      // …and it delegates. (A method that wrote nothing at all would satisfy the line above.)
      expect(body).toContain('McpService.callTool');
    }
    expect(bodyOf('updateTask')).toContain("'task_update'");
    expect(bodyOf('bulkUpdateStatus')).toContain("'task_bulk_update'");
    expect(bodyOf('deleteTask')).toContain("'task_delete'");
    expect(bodyOf('restoreTask')).toContain("'task_restore'");
    // Neither archive call may carry a `force`: a UI delete of a claimed task must be refused.
    expect(bodyOf('deleteTask')).not.toMatch(/\bforce\b\s*:/);
  });

  it('the converted context archive methods contain NO raw SQL and delegate', () => {
    const text = readFileSync(join(SRC_ROOT, 'services/context.ts'), 'utf8');
    const sf = ts.createSourceFile('services/context.ts', text, ts.ScriptTarget.ES2020, true);
    const bodyOf = (name: string): string => {
      let found: string | null = null;
      const walk = (node: ts.Node): void => {
        if (ts.isMethodDeclaration(node) && node.name.getText(sf) === name) found = node.getText(sf);
        ts.forEachChild(node, walk);
      };
      walk(sf);
      if (found === null) throw new Error(`ContextService.${name} was not found`);
      return found;
    };
    for (const [name, tool] of [['deleteContext', 'context_delete'], ['restoreContext', 'context_restore']]) {
      const body = bodyOf(name);
      expect(body).not.toMatch(OWNED_WRITE);
      expect(body).not.toContain(OWNED_TABLE_WRITE_MARKER);
      expect(body).toContain('McpService.callTool');
      expect(body).toContain(`'${tool}'`);
    }

    // The bulk archive reads which ids sit inside the caller's scope and hands them to
    // services/contextBulkArchive.ts, which is where the delegation to context_bulk_delete happens.
    const bulk = bodyOf('bulkDeleteContexts');
    expect(bulk).not.toMatch(OWNED_WRITE);
    expect(bulk).not.toContain(OWNED_TABLE_WRITE_MARKER);
    expect(bulk).toContain('archiveContextsViaMcp');
    const sender = readFileSync(join(SRC_ROOT, 'services/contextBulkArchive.ts'), 'utf8');
    expect(sender).not.toMatch(OWNED_WRITE);
    expect(sender).toContain('McpService.callTool');
    expect(sender).toContain("'context_bulk_delete'");
  });

  it('has ZERO unmarked raw task writes in the tree as it stands', () => {
    const violations = FILES.flatMap((f) =>
      classifySource(relative(SRC_ROOT, f), readFileSync(f, 'utf8'))
    );
    expect(violations.map((v) => `${v.file}:${v.line} [${v.sql}] ${v.why}`)).toEqual([]);
  });
});

/**
 * MUTATION PROBE — the detector must go RED on each way the rule can be broken, and the
 * unmutated text must be GREEN (the positive control, without which a RED proves nothing).
 * Every probe asserts the mutation LANDED first: a no-op mutation reports a perfect result.
 */
// db-gate-exempt: operates on in-memory strings, opens no database connection.
describe('MUTATION PROBE — the guard has teeth', () => {
  const REL = 'services/task.ts';
  const original = readFileSync(join(SRC_ROOT, REL), 'utf8');

  const assertLanded = (before: string, after: string, label: string): void => {
    if (after === before) {
      throw new Error(
        `mutation '${label}' did not change the source — the probe was a NO-OP, and a no-op ` +
          `probe reports a perfect result. Fix the mutation, not the assertion.`
      );
    }
  };

  /**
   * IN-TEST FIXTURE: a source with three marked raw writes, the shape services/task.ts had
   * before its archive / un-archive were delegated. The marker probes below run against THIS,
   * not the real file, because the real file no longer carries any marker to strip.
   */
  const MARKED = '// owned-table-write: raw-allowed — ';
  const FIXTURE_REL = 'services/markedFixture.ts';
  const fixture = [
    "import { pool } from '../database';",
    'export class Fixture {',
    '  static async archive(id: string) {',
    `    ${MARKED}ARCHIVE, not a field edit; named so the statement is a stated exception.`,
    "    const a = await pool.query('UPDATE tasks SET archived_at = now() WHERE id = $1', [id]);",
    '    return a;',
    '  }',
    '  static async unarchive(id: string) {',
    `    ${MARKED}UN-ARCHIVE, the mirror of archive.`,
    "    const b = await pool.query('UPDATE tasks SET archived_at = NULL WHERE id = $1', [id]);",
    '    return b;',
    '  }',
    '  static async third(id: string) {',
    `    ${MARKED}a third stated exception.`,
    "    const c = await pool.query('UPDATE tasks SET archived_at = NULL WHERE id = $1', [id]);",
    '    return c;',
    '  }',
    '}',
    '',
  ].join('\n');

  it('positive control: the unmutated file is CLEAN', () => {
    expect(classifySource(REL, original)).toEqual([]);
    // …and so is the marked fixture the marker probes run on.
    expect(classifySource(FIXTURE_REL, fixture)).toEqual([]);
  });

  it('RED when a THIRD raw write is added — the whole point of the guard', () => {
    const mutated = original.replace(
      '  static async deleteTask(',
      "  static async sneakyBulkArchive(ids: string[]): Promise<void> {\n" +
        "    await pool.query('UPDATE tasks SET status = $1 WHERE id = ANY($2::uuid[])', ['cancelled', ids]);\n" +
        "  }\n\n  static async deleteTask("
    );
    assertLanded(original, mutated, 'add an unmarked raw write');
    const v = classifySource(REL, mutated);
    expect(v.length).toBe(1);
    expect(v[0].sql.toUpperCase()).toBe('UPDATE TASKS');
  });

  it('RED when the delegation is torn out and the raw UPDATE put back', () => {
    // BREAK THE DELEGATION — the mutation the task asks for by name.
    const mutated = original.replace(
      "    const result = await McpService.callTool('task_update', toolArgs, actor, delegatedUser);",
      "    const result = await pool.query('UPDATE tasks SET status = $1 WHERE id = $2', [updates.status, id]);"
    );
    assertLanded(original, mutated, 'un-delegate updateTask');
    const v = classifySource(REL, mutated);
    expect(v.length).toBe(1);
    expect(v[0].sql.toUpperCase()).toBe('UPDATE TASKS');
  });

  it('RED when a marker is STRIPPED from one of the three allowed raw writes (fixture source)', () => {
    const mutated = fixture.replace(/^\s*\/\/ owned-table-write: raw-allowed.*$/m, '');
    assertLanded(fixture, mutated, 'strip one raw-allowed marker');
    expect(classifySource(FIXTURE_REL, mutated).length).toBe(1);
  });

  it('RED when a marker is present but carries NO reason', () => {
    // A bare marker is the laundering move: it looks like a stated exception and states
    // nothing. The rule requires text after the dash, so this must NOT pass.
    const mutated = fixture.replace(
      /\/\/ owned-table-write: raw-allowed — ARCHIVE[^\n]*/,
      '// owned-table-write: raw-allowed —'
    );
    assertLanded(fixture, mutated, 'blank the marker reason');
    expect(mutated).toContain('// owned-table-write: raw-allowed —\n');
    expect(classifySource(FIXTURE_REL, mutated).length).toBe(1);
  });

  it('a marker three functions away does NOT count (co-location is enforced)', () => {
    const stripped = fixture.replace(/^\s*\/\/ owned-table-write: raw-allowed.*$/gm, '');
    const mutated =
      '// owned-table-write: raw-allowed — a blanket blessing at the top of the file\n' + stripped;
    assertLanded(fixture, mutated, 'move every marker to the file header');
    // 3 raw writes, none of them co-located with the header comment.
    expect(classifySource(FIXTURE_REL, mutated).length).toBe(3);
  });

  it('RED when a NEW non-test file does a raw UPDATE of contexts', () => {
    const src = "import { pool } from '../database';\nexport const f = () => pool.query('UPDATE contexts SET content = $1 WHERE id = $2', ['x', 'y']);\n";
    const v = classifySource('services/newThing.ts', src);
    expect(v.length).toBe(1);
    expect(v[0].sql.toUpperCase()).toBe('UPDATE CONTEXTS');
  });

  it('RED when a NEW non-test file writes task_attachments (the attachment ops own it)', () => {
    for (const sql of [
      'INSERT INTO task_attachments (task_id) VALUES ($1)',
      'UPDATE task_attachments SET data = $1 WHERE id = $2',
      'DELETE FROM task_attachments WHERE id = $1',
    ]) {
      const src = `import { pool } from '../database';\nexport const f = () => pool.query('${sql}', ['x']);\n`;
      expect(classifySource('services/newThing.ts', src).length).toBe(1);
    }
  });

  it('RED when a NEW non-test file does a raw INSERT INTO tasks', () => {
    const src = "import { pool } from '../database';\nexport const f = () => pool.query('INSERT INTO tasks (title) VALUES ($1)', ['x']);\n";
    const v = classifySource('services/newThing.ts', src);
    expect(v.length).toBe(1);
    expect(v[0].sql.toUpperCase()).toBe('INSERT INTO TASKS');
  });

  it('RED when the file walk is broken and scans ZERO files', () => {
    const empty = mkdtempSync(join(tmpdir(), 'owned-guard-empty-'));
    expect(productFiles(empty)).toEqual([]);
    expect(() => requirePopulation(productFiles(empty))).toThrow(/ZERO files/);
  });

  it('GREEN on an ENGLISH string containing "update tasks" (the measured false positive)', () => {
    // controllers/task.ts really does log 'Bulk update tasks error'. Pinned here so a future
    // sharpening of the regex cannot quietly reintroduce the cry-wolf.
    const mutated =
      "const msg = 'Failed to bulk update tasks';\nconst msg2 = 'Bulk update tasks error';\n" +
      original;
    assertLanded(original, mutated, 'add English strings mentioning update tasks');
    expect(classifySource(REL, mutated)).toEqual([]);
  });

  it('GREEN on a comment that merely MENTIONS a raw write (why this is a parser)', () => {
    // services/task.ts narrates deleted writes in prose. A grep-based guard would flag
    // those and be deleted for crying wolf; the parser never sees them.
    const mutated =
      '// A history note: this file used to run DELETE FROM tasks and UPDATE tasks directly.\n' +
      original;
    assertLanded(original, mutated, 'add prose mentioning a raw write');
    expect(classifySource(REL, mutated)).toEqual([]);
  });
});
