/**
 * resolveScope — the D3 scope ladder, one test per rung, over INJECTED readers (no database).
 * W3.2 punch 11. Writes no process.env.
 */
import { describe, expect, it } from 'vitest';
import {
  resolveScope,
  scopeKeysFor,
  type ScopeInput,
  type ScopeReaders,
} from '../identity/resolveScope.js';

const P = { id: 'principal-1', role: 'admin' };
const KEYS = { connectionScopeKey: 'h1|c1', handleScopeKey: 'h1' };

interface Fixture {
  state?: Record<string, string>; // scopeKey -> project id
  def?: string | null;
  projects?: string[]; // existing project ids (also: all of them, for admin/service)
  grants?: string[];
}

function readers(f: Fixture = {}): ScopeReaders & { calls: string[] } {
  const calls: string[] = [];
  const projects = f.projects ?? ['pA', 'pB', 'pC'];
  return {
    calls,
    readState: async (_p, key) => (calls.push(`state:${key}`), f.state?.[key] ?? null),
    projectExists: async (id) => projects.includes(id),
    readDefaultProject: async () => (calls.push('default'), f.def ?? null),
    listAllProjectIds: async (limit) => projects.slice(0, limit),
    listGrantedProjectIds: async (_p, limit) => (f.grants ?? []).slice(0, limit),
  };
}

const input = (over: Partial<ScopeInput> = {}): ScopeInput => ({ principal: P, ...KEYS, ...over });

describe('resolveScope — one test per rung', () => {
  it('explicit beats a binding', async () => {
    const r = await resolveScope(input({ explicit: 'pA', binding: 'pB' }), readers());
    expect(r).toEqual({ projectId: 'pA', source: 'explicit' });
  });

  it('binding beats state', async () => {
    const rd = readers({ state: { 'h1|c1': 'pC' } });
    const r = await resolveScope(input({ binding: 'pB' }), rd);
    expect(r).toEqual({ projectId: 'pB', source: 'binding' });
    expect(rd.calls).toEqual([]); // a higher rung hit never reads a lower one
  });

  it('the connection row beats the handle row', async () => {
    const r = await resolveScope(input(), readers({ state: { 'h1|c1': 'pA', h1: 'pB' } }));
    expect(r).toEqual({ projectId: 'pA', source: 'connection' });
  });

  it('the handle row beats the principal default', async () => {
    const r = await resolveScope(input(), readers({ state: { h1: 'pB' }, def: 'pC' }));
    expect(r).toEqual({ projectId: 'pB', source: 'handle' });
  });

  it('the principal default beats only-project', async () => {
    const r = await resolveScope(input(), readers({ def: 'pC', projects: ['pA', 'pC'] }));
    expect(r).toEqual({ projectId: 'pC', source: 'principal-default' });
  });

  it('a service principal with exactly one project gets only-project', async () => {
    const r = await resolveScope(input({ principal: { id: 'svc', role: 'service' } }), readers({ projects: ['pOnly'] }));
    expect(r).toEqual({ projectId: 'pOnly', source: 'only-project' });
  });

  it('a service principal with two projects gets none', async () => {
    const r = await resolveScope(input({ principal: { id: 'svc', role: 'service' } }), readers({ projects: ['pA', 'pB'] }));
    expect(r).toEqual({ projectId: null, source: 'none' });
  });

  it("a role 'user' principal with one grant among three projects gets the granted one", async () => {
    const r = await resolveScope(
      input({ principal: { id: 'u1', role: 'user' } }),
      readers({ projects: ['pA', 'pB', 'pC'], grants: ['pB'] })
    );
    expect(r).toEqual({ projectId: 'pB', source: 'only-project' });
  });

  it("a role 'user' principal with no grants, or two, gets none", async () => {
    const u = { id: 'u1', role: 'user' };
    expect(await resolveScope(input({ principal: u }), readers({ grants: [] }))).toEqual({ projectId: null, source: 'none' });
    expect(await resolveScope(input({ principal: u }), readers({ grants: ['pA', 'pB'] }))).toEqual({ projectId: null, source: 'none' });
  });
});

describe('resolveScope — fall-through and inputs', () => {
  it('a principal default naming a project that no longer exists falls through to the next rung', async () => {
    const r = await resolveScope(input({ principal: { id: 'svc', role: 'service' } }), readers({ def: 'gone', projects: ['pOnly'] }));
    expect(r).toEqual({ projectId: 'pOnly', source: 'only-project' });
  });

  it('a state row naming a deleted project falls through to the handle row', async () => {
    const r = await resolveScope(input(), readers({ state: { 'h1|c1': 'gone', h1: 'pB' } }));
    expect(r).toEqual({ projectId: 'pB', source: 'handle' });
  });

  it('a caller with no connection key and no handle skips both state rungs', async () => {
    const rd = readers({ def: 'pA' });
    const r = await resolveScope(input({ connectionScopeKey: null, handleScopeKey: null }), rd);
    expect(r).toEqual({ projectId: 'pA', source: 'principal-default' });
    expect(rd.calls).toEqual(['default']);
  });

  it('the ladder has no input for is_primary, aidis-bootstrap or the RAM slot', () => {
    const keys = ['explicit', 'binding', 'principal', 'connectionScopeKey', 'handleScopeKey'];
    const sample: ScopeInput = { principal: P, connectionScopeKey: null, handleScopeKey: null };
    expect(Object.keys(sample).every((k) => keys.includes(k))).toBe(true);
    // @ts-expect-error — ScopeInput has no `isPrimary` field
    const bad: ScopeInput = { ...sample, isPrimary: 'p1' };
    expect(bad).toBeDefined();
  });

  it('scopeKeysFor: connection key is <handle>|<connection part>; anonymous uses the principal handle', () => {
    const base = { principalId: 'pid', principalHandle: 'inst', connectionKey: 'pid|c9' };
    expect(scopeKeysFor({ ...base, handle: 'h1' })).toEqual({ connectionScopeKey: 'h1|c9', handleScopeKey: 'h1' });
    expect(scopeKeysFor({ ...base, handle: null })).toEqual({ connectionScopeKey: 'inst|c9', handleScopeKey: null });
    expect(scopeKeysFor({ ...base, handle: 'h1', connectionKey: null })).toEqual({ connectionScopeKey: null, handleScopeKey: 'h1' });
  });
});
