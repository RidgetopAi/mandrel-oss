/**
 * an earlier task — the actor AS DECLARED (original case) is preserved with the session beside
 * the normalized identity key. Identity/keying/dedup keep using the key (lowercase); only the
 * display column carries the original case, so a Command link can contain `T-01AbC`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const createForActorLocked = vi.fn();
const create = vi.fn();
const resolveSessionMock = vi.fn();

vi.mock('../../infra/db/index.js', () => ({
  SessionRepo: {
    createForActorLocked: (p: unknown) => createForActorLocked(p),
    create: (p: unknown) => create(p),
    reactivate: vi.fn(),
  },
  AnalyticsEventsRepo: { insertSessionEvent: vi.fn() },
}));
vi.mock('../../../../config/database.js', () => ({ db: { query: vi.fn() }, default: { query: vi.fn() } }));
vi.mock('../../infra/git/index.js', () => ({
  GitFileSync: { captureHeadInfo: vi.fn(async () => ({ branch: null, commitSha: null })) },
}));
vi.mock('./projectResolution.js', () => ({ resolveProjectForSession: vi.fn(async () => null) }));
vi.mock('./resolveSession.js', () => ({ resolveSession: (...a: unknown[]) => resolveSessionMock(...a) }));
vi.mock('../../state/index.js', () => ({
  ActiveSessionStore: { set: vi.fn(), get: vi.fn() },
  isEmptyDelta: vi.fn(),
}));

import { SessionLifecycleService } from './SessionLifecycleService.js';
import { declaredActorForDisplay, normalizeActor } from '../../../../config/actorRegistry.js';

beforeEach(() => {
  createForActorLocked.mockReset().mockImplementation(async (p: { sessionId: string }) => ({
    sessionId: p.sessionId,
    created: true,
  }));
  resolveSessionMock.mockReset().mockResolvedValue({ sessionId: null, source: 'lazy-create' });
});

describe('declaredActorForDisplay', () => {
  it('keeps the original case when it normalizes to the key', () => {
    expect(declaredActorForDisplay('T-01AbC', normalizeActor('T-01AbC'))).toBe('T-01AbC');
  });
  it('trims, and returns null when there is nothing to preserve', () => {
    expect(declaredActorForDisplay('  T-01AbC ', 't-01abc')).toBe('T-01AbC');
    expect(declaredActorForDisplay('coordinator', 'coordinator')).toBeNull();
    expect(declaredActorForDisplay(undefined, 'coordinator')).toBeNull();
    expect(declaredActorForDisplay('   ', null)).toBeNull();
  });
  it('never disagrees with the identity key it decorates', () => {
    expect(declaredActorForDisplay('Other', 'coordinator')).toBeNull();
  });
});

describe('actor-mode create stamps the declared actor beside the lowercase key', () => {
  it("declares 'T-01AbC' → key stays lowercase, declared keeps case (a link built from it contains T-01AbC)", async () => {
    await SessionLifecycleService.ensureSessionForActor({ actor: 'T-01AbC', creationReason: 'explicit' });
    expect(createForActorLocked).toHaveBeenCalledTimes(1);
    const params = createForActorLocked.mock.calls[0][0] as { actor: string; actorDeclared: string | null };
    expect(params.actor).toBe('t-01abc'); // identity key unchanged
    expect(params.actorDeclared).toBe('T-01AbC');
    const link = `https://example.invalid/threads/${encodeURIComponent(params.actorDeclared as string)}`;
    expect(link).toContain('T-01AbC');
    // the resolver was consulted with the NORMALIZED key (identity/dedup unchanged)
    expect(resolveSessionMock.mock.calls[0][0]).toBe('t-01abc');
  });

  it('an already-lowercase actor records no declared variant', async () => {
    await SessionLifecycleService.ensureSessionForActor({ actor: 'coordinator', creationReason: 'explicit' });
    const params = createForActorLocked.mock.calls[0][0] as { actor: string; actorDeclared: string | null };
    expect(params.actor).toBe('coordinator');
    expect(params.actorDeclared).toBeNull();
  });
});
