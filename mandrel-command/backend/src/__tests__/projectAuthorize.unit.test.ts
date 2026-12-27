/**
 * authorize — the one project-access rule in @mandrel/contracts, called directly with a table.
 * Needs no DB.
 */
import { authorize } from '@mandrel/contracts';
import type { AuthorizeInput } from '@mandrel/contracts';

const P = 'project-1';
const EDITOR = { role: 'editor' } as const;
const principal = (role: string | null | undefined, active = true) => ({ role, active });
const allow = (i: AuthorizeInput) => authorize(i).allow;

describe('authorize — roles that reach every project', () => {
  it.each(['admin', 'service'])('%s is allowed into a project with no membership', (role) => {
    expect(allow({ principal: principal(role), op: 'context_store', projectId: P, membership: null })).toBe(true);
  });
});

describe('authorize — every other role needs a membership (exact match)', () => {
  const roles: Array<[string, string | null | undefined]> = [
    ['user', 'user'],
    ['empty', ''],
    ['absent', undefined],
    ['null', null],
    ['superadmin', 'superadmin'],
    ['Admin', 'Admin'],
  ];
  it.each(roles)('role %s is denied with no membership', (_n, role) => {
    const d = authorize({ principal: principal(role), op: 'context_store', projectId: P, membership: null });
    expect(d).toEqual({ allow: false, reason: 'no-membership' });
  });
  it.each(roles)('role %s is allowed with an editor membership', (_n, role) => {
    expect(allow({ principal: principal(role), op: 'context_store', projectId: P, membership: EDITOR })).toBe(true);
  });
  it('a membership with no stated role is an editor membership', () => {
    expect(allow({ principal: principal('user'), op: 'context_store', projectId: P, membership: {} })).toBe(true);
  });
  it('a membership with an unknown role is denied', () => {
    expect(allow({ principal: principal('user'), op: 'context_store', projectId: P, membership: { role: 'owner' } })).toBe(false);
  });
});

describe('authorize — principal state', () => {
  it('an inactive admin is denied', () => {
    expect(authorize({ principal: principal('admin', false), op: 'context_search', projectId: P, membership: null })).toEqual({
      allow: false,
      reason: 'inactive',
    });
  });
  it('a null principal is denied', () => {
    expect(authorize({ principal: null, op: 'context_search', projectId: P, membership: EDITOR })).toEqual({
      allow: false,
      reason: 'no-principal',
    });
  });
});

describe('authorize — viewer and op effect', () => {
  const viewer = { role: 'viewer' };
  it('a viewer is denied a write op', () => {
    expect(allow({ principal: principal('user'), op: 'context_store', projectId: P, membership: viewer })).toBe(false);
  });
  it('a viewer is allowed a read op', () => {
    expect(allow({ principal: principal('user'), op: 'context_search', projectId: P, membership: viewer })).toBe(true);
  });
  it('a viewer with a null op is denied (a null op is a write)', () => {
    expect(allow({ principal: principal('user'), op: null, projectId: P, membership: viewer })).toBe(false);
  });
  it('a viewer with an unknown op is denied', () => {
    expect(allow({ principal: principal('user'), op: 'not_an_op', projectId: P, membership: viewer })).toBe(false);
  });
  it('a manager is allowed a write op', () => {
    expect(allow({ principal: principal('user'), op: 'context_store', projectId: P, membership: { role: 'manager' } })).toBe(true);
  });
});

describe('authorize — instance-admin ops', () => {
  it('project_delete is denied to a non-admin editor', () => {
    expect(authorize({ principal: principal('user'), op: 'project_delete', projectId: P, membership: EDITOR })).toEqual({
      allow: false,
      reason: 'instance-admin-op',
    });
  });
  it('project_delete is allowed to admin', () => {
    expect(allow({ principal: principal('admin'), op: 'project_delete', projectId: P, membership: null })).toBe(true);
  });
});

describe('authorize — no project', () => {
  it('a non-admin with no membership is allowed a read op when the project is null', () => {
    expect(authorize({ principal: principal('user'), op: 'project_list', projectId: null, membership: null })).toEqual({
      allow: true,
      reason: 'no-project',
    });
  });
});
