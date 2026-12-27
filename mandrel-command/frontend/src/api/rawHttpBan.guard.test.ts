/**
 * GUARD — ONE HTTP CLIENT. Raw HTTP is banned in the Command UI's source.
 *
 * `api/request.ts` (`http`, over the shared axios instance in services/api.ts) is the one
 * transport: bearer token, X-Project-ID, the discriminating 401 force-logout, correlation id
 * and Sentry breadcrumbs all live there. A second path to the network silently loses every
 * one of those. This guard fails on any of:
 *   - a `fetch(` call (bare, `window.fetch(` or `globalThis.fetch(`)
 *   - `new XMLHttpRequest`
 *   - `navigator.sendBeacon(`
 *   - a non-type import of 'axios' (`import type` is fine) in any file other than services/api.ts
 *
 * POPULATION: every `.ts`/`.tsx` file under `mandrel-command/frontend/src`, recursively,
 * EXCLUDING `src/api/generated/` (generated code), `*.test.ts(x)` and `setupTests.ts` (test
 * files never enter the browser bundle and must be free to mock `fetch`). Comments are
 * stripped before scanning, so prose that mentions `fetch(` is not a hit.
 *
 * ESCAPE HATCH: a hit is allowed only when the line directly above it carries
 *   // one-http-client-exception: <reason>
 * A bare marker with no reason text does not count. The reason lives next to the call, not in
 * a central allow-list.
 *
 * NOT COVERED: `EventSource` (the SSE transport), and values reached through an alias
 * (`const f = fetch; f(url)`) — a literal scan cannot see those.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

const FRONTEND_SRC = resolve(__dirname, '..');
const AXIOS_OWNER = join('services', 'api.ts');
const MARKER_RE = /one-http-client-exception:\s*\S+/;

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === 'node_modules' || full === join(FRONTEND_SRC, 'api', 'generated')) continue;
      collectSourceFiles(full, out);
      continue;
    }
    if (!/\.tsx?$/.test(entry)) continue;
    if (/\.test\.tsx?$/.test(entry) || entry === 'setupTests.ts') continue;
    out.push(full);
  }
  return out;
}

/** Blank out comments (keeping newlines, so line numbers hold); string contents are left alone. */
export function stripComments(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '/' && n === '/') {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (c === '/' && n === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        out += src[i] === '\n' ? '\n' : ' ';
        i++;
      }
      i += 2;
    } else if (c === '"' || c === "'" || c === '`') {
      out += c;
      i++;
      while (i < src.length && src[i] !== c) {
        if (src[i] === '\\') {
          out += src[i++];
        }
        out += src[i++] ?? '';
      }
      out += c;
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const FETCH_RE = /(?:\b(?:window|globalThis)\s*\.\s*fetch|(?<![\w$.])fetch)\s*\(/g;
const XHR_RE = /\bnew\s+XMLHttpRequest\b/g;
const BEACON_RE = /\bnavigator\s*\.\s*sendBeacon\s*\(/g;
const AXIOS_VALUE_RE =
  /\bimport\s+(?!type\b)[^;'"]*?from\s*['"]axios['"]|\bimport\s*['"]axios['"]|\brequire\s*\(\s*['"]axios['"]\s*\)|\bimport\s*\(\s*['"]axios['"]\s*\)/g;

export interface RawHttpHit {
  kind: string;
  line: number;
}

export function findRawHttp(source: string, isAxiosOwner = false): RawHttpHit[] {
  const code = stripComments(source);
  const rawLines = source.split('\n');
  const hits: RawHttpHit[] = [];
  const scan = (re: RegExp, kind: string) => {
    for (const m of code.matchAll(re)) {
      const line = code.slice(0, m.index).split('\n').length;
      if (MARKER_RE.test(rawLines[line - 2] ?? '')) continue;
      hits.push({ kind, line });
    }
  };
  scan(FETCH_RE, 'fetch(');
  scan(XHR_RE, 'new XMLHttpRequest');
  scan(BEACON_RE, 'navigator.sendBeacon(');
  if (!isAxiosOwner) scan(AXIOS_VALUE_RE, "non-type import of 'axios'");
  return hits;
}

const FILES = collectSourceFiles(FRONTEND_SRC);

describe('one HTTP client: raw HTTP is banned outside marked exceptions', () => {
  it('enumerates a non-empty population that reaches the known exception files', () => {
    expect(FILES.length).toBeGreaterThan(50);
    const rel = FILES.map((f) => relative(FRONTEND_SRC, f));
    expect(rel).toContain(join('services', 'errorReporter.ts'));
    expect(rel).toContain(join('lib', 'sse.ts'));
    expect(rel.some((f) => f.startsWith(`api${sep}generated`))).toBe(false);
  });

  it('the scanner sees each banned form and honours only a marker WITH a reason', () => {
    expect(findRawHttp('await fetch("/x")')).toHaveLength(1);
    expect(findRawHttp('await window.fetch("/x")')).toHaveLength(1);
    expect(findRawHttp('await globalThis.fetch("/x")')).toHaveLength(1);
    expect(findRawHttp('const r = new XMLHttpRequest();')).toHaveLength(1);
    expect(findRawHttp('navigator.sendBeacon(u, b)')).toHaveLength(1);
    expect(findRawHttp("import axios from 'axios';")).toHaveLength(1);
    expect(findRawHttp("import axios, { AxiosError } from 'axios';")).toHaveLength(1);
    expect(findRawHttp("import type { AxiosRequestConfig } from 'axios';")).toHaveLength(0);
    expect(findRawHttp("import axios from 'axios';", true)).toHaveLength(0);
    // comments and look-alikes are not hits
    expect(findRawHttp('// fetch(x)\n/* fetch(y) */\nqueryClient.fetchQuery(q); obj.fetch(z);')).toHaveLength(0);
    // marker: reason required, and it must be the line directly above
    expect(findRawHttp('// one-http-client-exception: third party sink\nawait fetch(u)')).toHaveLength(0);
    expect(findRawHttp('// one-http-client-exception:\nawait fetch(u)')).toHaveLength(1);
    expect(findRawHttp('// one-http-client-exception: why\n\nawait fetch(u)')).toHaveLength(1);
  });

  it('no non-test source file makes a raw HTTP call without a marked exception', () => {
    const violations: string[] = [];
    for (const file of FILES) {
      const rel = relative(FRONTEND_SRC, file);
      for (const hit of findRawHttp(readFileSync(file, 'utf8'), rel === AXIOS_OWNER)) {
        violations.push(`${rel}:${hit.line} ${hit.kind}`);
      }
    }
    expect(
      violations,
      `Use api.<domain>.<method>() (src/api/request.ts \`http\`) instead of raw HTTP. A genuine ` +
        `exception needs \`// one-http-client-exception: <reason>\` on the line above.`
    ).toEqual([]);
  });
});
