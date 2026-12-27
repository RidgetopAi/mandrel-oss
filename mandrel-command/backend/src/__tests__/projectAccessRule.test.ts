/**
 * ProjectAccessService.userHasProjectAccess answers only through the contracts authorize function,
 * whatever PROJECT_ACCESS_RULE holds (the variable is retired and read by nothing). Needs no DB: the
 * pool is a stub.
 */
const query = jest.fn();
jest.mock('../database/connection', () => ({ db: { query: (...a: unknown[]) => query(...a) } }));
jest.mock('../config/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

const authorizeMock = jest.fn();
jest.mock('@mandrel/contracts', () => {
  const actual = jest.requireActual('@mandrel/contracts');
  return { ...actual, authorize: (...a: unknown[]) => authorizeMock(...a) };
});

import { ProjectAccessService } from '../services/projectAccess';
const PROJECT_ACCESS_RULE_ENV = 'PROJECT_ACCESS_RULE';

const actual = jest.requireActual('@mandrel/contracts');
const grantedUser = { id: 'u1', role: 'user' };
const ungrantedUser = { id: 'u2', role: 'user' };
const admin = { id: 'a1', role: 'admin' };

beforeEach(() => {
  query.mockReset();
  authorizeMock.mockReset();
  authorizeMock.mockImplementation((i: unknown) => actual.authorize(i));
  delete process.env[PROJECT_ACCESS_RULE_ENV];
  query.mockImplementation(async (_sql: string, params: string[]) => ({
    rowCount: params[0] === 'u1' ? 1 : 0,
    rows: params[0] === 'u1' ? [{ role: 'editor' }] : [],
  }));
});
afterAll(() => {
  delete process.env[PROJECT_ACCESS_RULE_ENV];
});

describe.each([
  ['unset', undefined],
  ['empty', ''],
  ['unrecognised', 'bogus'],
  ['shared', 'shared'],
  ['legacy', 'legacy'],
])('PROJECT_ACCESS_RULE %s has no effect', (_name, value) => {
  beforeEach(() => {
    if (value !== undefined) process.env[PROJECT_ACCESS_RULE_ENV] = value;
  });
  it('answers through the contracts function', async () => {
    expect(await ProjectAccessService.userHasProjectAccess(grantedUser, 'p')).toBe(true);
    expect(await ProjectAccessService.userHasProjectAccess(ungrantedUser, 'p')).toBe(false);
    expect(await ProjectAccessService.userHasProjectAccess(admin, 'p')).toBe(true);
    expect(authorizeMock).toHaveBeenCalledTimes(3);
  });
  it('a granted non-admin is refused when the contracts function always denies', async () => {
    authorizeMock.mockReturnValue({ allow: false, reason: 'no-membership' });
    expect(await ProjectAccessService.userHasProjectAccess(grantedUser, 'p')).toBe(false);
    expect(await ProjectAccessService.userHasProjectAccess(admin, 'p')).toBe(false);
  });
  it('reads no grant for a role that reaches every project, and reads it for the rest', async () => {
    await ProjectAccessService.userHasProjectAccess(admin, 'p');
    await ProjectAccessService.userHasProjectAccess({ id: 's', role: 'service' }, 'p');
    expect(query).not.toHaveBeenCalled();
    await ProjectAccessService.userHasProjectAccess(grantedUser, 'p');
    expect(query).toHaveBeenCalledTimes(1);
  });
});
