/**
 * GUARD — the "default project unreadable" notice is rendered by the shell switch ONLY
 * (an earlier decision D2). `ProjectSelect` is also a form field, so a
 * notice there would repeat on every form; a page-level notice would repeat per page.
 *
 * POPULATION: every non-test .tsx under src/ (same walk as noPageProjectSelect.guard).
 * Recognizer: the test id or the notice copy appearing in the file text. The set is
 * asserted with equality, and the witness requires the switch to be found so an empty
 * walk cannot pass vacuously.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, resolve } from 'path';

const SRC = resolve(__dirname, '..');
const NEEDLES = ['project-switch-default-unreadable', "Couldn't load your default project"];

function productTsxFiles(dir = SRC, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === 'node_modules' || entry === 'generated') {
        continue;
      }
      productTsxFiles(full, out);
    } else if (entry.endsWith('.tsx') && !/\.test\.tsx$/.test(entry)) {
      out.push(relative(SRC, full).split('\\').join('/'));
    }
  }
  return out;
}

describe('GUARD — the default-project-unreadable notice lives in ProjectSwitch only', () => {
  const files = productTsxFiles();
  const carriers = files
    .filter((f) => {
      const text = readFileSync(join(SRC, f), 'utf8');
      return NEEDLES.some((n) => text.includes(n));
    })
    .sort();

  it('walks a real population', () => {
    expect(files.length).toBeGreaterThan(50);
    expect(files).toContain('components/shell/ProjectSwitch.tsx');
  });

  it('exactly components/shell/ProjectSwitch.tsx carries the notice', () => {
    expect(carriers).toEqual(['components/shell/ProjectSwitch.tsx']);
  });
});
