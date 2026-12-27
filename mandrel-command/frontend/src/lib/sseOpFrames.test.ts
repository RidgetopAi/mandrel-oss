import { QueryClient } from '@tanstack/react-query';
import { OP_EVENT_TARGET_ENTITY, SSE_ENTITIES, type SseEntity } from '@mandrel/contracts';
import { queryKeys } from './queryKeys';
import { startSse } from './sse';
import { sseConfig } from '../config/sseConfig';
import { sseDiagnostics } from './sseDiagnostics';
import { SSE_ENTITY_QUERY_ROOTS, SSE_ERROR_QUERY_ROOTS, allSseQueryRoots } from './sseQueryKeyRoots';

// Only the covered list is replaced by the module mock: each case sets it (empty = the
// uncovered path, `shipped` = what the product ships). Every other export stays the real one.
const hoisted = vi.hoisted(() => ({ covered: [] as string[] }));
vi.mock('../config/sseReplayCovered', async (importActual) => ({
  ...(await importActual<typeof import('../config/sseReplayCovered')>()),
  SSE_REPLAY_COVERED_ENTITIES: hoisted.covered,
}));

class MockEventSource {
  url: string;
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  listeners = new Map<string, ((event: MessageEvent) => void)[]>();
  constructor(url: string) {
    this.url = url;
  }
  addEventListener(type: string, listener: (event: MessageEvent) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close() {
    this.readyState = 2;
  }
  open() {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
  }
  send(type: string, data: unknown) {
    const event = { data: typeof data === 'string' ? data : JSON.stringify(data) } as MessageEvent;
    (this.listeners.get(type) ?? []).forEach((l) => l(event));
  }
  fail() {
    this.onerror?.(new Event('error'));
  }
}

const UUID = 'c875b2af-9020-41b7-9595-d70221603464';
const opFrame = (seq: string, targetType: string | null = 'context', opId = 'context.store') => ({
  seq,
  opId,
  targetType,
  targetId: UUID,
  projectId: UUID,
  at: '2026-01-01T00:00:00.000Z',
});
const replayFrame = (complete: boolean, through = '9') => ({ type: 'replay', complete, through });

const shipped = await vi.importActual<typeof import('../config/sseReplayCovered')>(
  '../config/sseReplayCovered'
);

describe('SSE op frames', () => {
  let queryClient: QueryClient;
  let sources: MockEventSource[];
  let invalidated: unknown[][];
  let originalEventSource: unknown;
  let ticket: number;

  const connect = async () => {
    const handle = startSse({ token: 't', queryClient });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    return handle;
  };
  const current = () => sources[sources.length - 1];
  /** Drop the stream, run the backoff, and re-open the next one (a reconnect). */
  const reconnect = async () => {
    current().fail();
    await vi.advanceTimersByTimeAsync(1_500);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    current().open();
  };
  const rootNames = (roots: readonly (readonly unknown[])[]) => [...new Set(roots.map((r) => r[0]))].sort();
  /** Only the root keys (one element) of what was invalidated, not sub-key prefixes. */
  const onlyRoots = (keys: readonly (readonly unknown[])[]) => keys.filter((k) => k.length === 1);
  const uniqueRoots = (roots: readonly (readonly string[])[]) => [...new Map(roots.map((r) => [r[0], r])).values()];

  beforeEach(() => {
    vi.useFakeTimers();
    hoisted.covered.length = 0;
    sources = [];
    ticket = 0;
    invalidated = [];
    (globalThis as any).fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: { ticket: `ticket-${++ticket}` } }),
    }));
    queryClient = new QueryClient();
    vi.spyOn(queryClient, 'invalidateQueries').mockImplementation(((f: { queryKey: unknown[] }) => {
      invalidated.push(f.queryKey);
      return Promise.resolve();
    }) as never);
    originalEventSource = (window as any).EventSource;
    (window as any).EventSource = vi.fn((url: string) => {
      const s = new MockEventSource(url);
      sources.push(s);
      return s;
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    (window as any).EventSource = originalEventSource;
    delete (globalThis as any).fetch;
    vi.restoreAllMocks();
  });

  describe('invalidation by target type', () => {
    // A context frame invalidates the contexts roots and the projects roots (derived counts).
    const contextPass = [...SSE_ENTITY_QUERY_ROOTS.contexts, ...SSE_ENTITY_QUERY_ROOTS.projects];

    it('an op frame for a context invalidates exactly the roots the table lists for contexts and projects', async () => {
      const handle = await connect();
      current().open();
      current().send('op', opFrame('7'));
      expect(rootNames(invalidated)).toEqual(rootNames(contextPass));
      expect(invalidated).toHaveLength(contextPass.length);
      handle.stop();
    });

    it('two op frames inside the window give one leading and at most one trailing invalidation', async () => {
      const handle = await connect();
      current().open();
      current().send('op', opFrame('7'));
      current().send('op', opFrame('8'));
      const perPass = contextPass.length;
      expect(invalidated).toHaveLength(perPass);
      await vi.advanceTimersByTimeAsync(sseConfig.invalidationDebounceMs + 1);
      expect(invalidated).toHaveLength(perPass * 2);
      await vi.advanceTimersByTimeAsync(sseConfig.invalidationDebounceMs * 3);
      expect(invalidated).toHaveLength(perPass * 2);
      handle.stop();
    });

    it('an op frame and a trigger frame of the same entity share one window', async () => {
      const handle = await connect();
      current().open();
      current().send('contexts', { entity: 'contexts', action: 'insert', id: UUID, at: 'x' });
      current().send('op', opFrame('7'));
      expect(invalidated).toHaveLength(contextPass.length);
      handle.stop();
    });

    it.each([
      ['context', 'context', 'context.store'],
      ['task', 'task', 'task_create'],
      ['decision', 'decision', 'decision_record'],
    ])('a %s frame also invalidates the projects roots, live and replayed', async (_n, target, opId) => {
      const entity = OP_EVENT_TARGET_ENTITY[target as keyof typeof OP_EVENT_TARGET_ENTITY] as SseEntity;
      expect(shipped.SSE_PROJECT_DERIVED_ENTITIES).toContain(entity);
      const expected = rootNames(uniqueRoots([...SSE_ENTITY_QUERY_ROOTS[entity], ...SSE_ENTITY_QUERY_ROOTS.projects]));
      const handle = await connect();
      current().open();
      current().send('op', opFrame('7', target, opId));
      expect(rootNames(invalidated)).toEqual(expected);
      hoisted.covered.push(...shipped.SSE_REPLAY_COVERED_ENTITIES);
      await reconnect();
      invalidated.length = 0;
      current().send('op', opFrame('8', target, opId));
      current().send('system', replayFrame(true));
      expect(rootNames(invalidated)).toEqual(expected);
      handle.stop();
    });

    it('names session_git_push as a no-target op id that invalidates the projects roots', () => {
      expect(shipped.SSE_PROJECT_DERIVED_OP_IDS).toEqual(['session_git_push']);
    });

    it.each(shipped.SSE_PROJECT_DERIVED_OP_IDS)('a no-target %s frame invalidates the projects roots, live and replayed', async (opId) => {
      const expected = rootNames(SSE_ENTITY_QUERY_ROOTS.projects);
      const handle = await connect();
      current().open();
      current().send('op', opFrame('7', null, opId));
      expect(rootNames(invalidated)).toEqual(expected);
      hoisted.covered.push(...shipped.SSE_REPLAY_COVERED_ENTITIES);
      await reconnect();
      invalidated.length = 0;
      current().send('op', opFrame('8', null, opId));
      current().send('system', replayFrame(true));
      expect(rootNames(invalidated)).toEqual(expected);
      expect(sseDiagnostics.events().some((e) => e.type === 'op-ignored' && e.detail?.includes('seq 8'))).toBe(false);
      handle.stop();
    });

    it('a frame with no target and any other op id invalidates nothing and is recorded', async () => {
      const handle = await connect();
      current().open();
      expect(() => current().send('op', opFrame('7', null, 'session_start'))).not.toThrow();
      expect(invalidated).toEqual([]);
      expect(sseDiagnostics.events().some((e) => e.type === 'op-ignored')).toBe(true);
      handle.stop();
    });

    it.each([
      ['link frame', () => shipped.SSE_LINK_FRAME_ENTITIES],
      ['project-delete cascade', () => shipped.SSE_CASCADE_ENTITIES],
    ])('the %s entities include every replay-covered entity', (_name, entities) => {
      // A covered entity's roots are withheld at a complete replay, so a write that reaches
      // its pages without a frame of its own must invalidate it: dropping one leaves it stale.
      // Projects are the exception: a link never changes a project page, and a project frame
      // invalidates the projects roots itself.
      for (const covered of shipped.SSE_REPLAY_COVERED_ENTITIES.filter((e) => e !== 'projects')) {
        expect(entities()).toContain(covered);
      }
    });

    describe.each([['link'], ['unlink']])('a %s frame', (opId) => {
      const expectedRoots = () =>
        shipped.SSE_LINK_FRAME_ENTITIES.flatMap((e) => SSE_ENTITY_QUERY_ROOTS[e]);

      it('live, invalidates every root the table lists for the link entities', async () => {
        const handle = await connect();
        current().open();
        current().send('op', opFrame('7', 'link', opId));
        expect(rootNames(invalidated)).toEqual(rootNames(uniqueRoots(expectedRoots())));
        expect(sseDiagnostics.events().some((e) => e.type === 'op-ignored')).toBe(false);
        handle.stop();
      });

      it('replayed before a complete replay frame, invalidates the same roots', async () => {
        hoisted.covered.push(...shipped.SSE_REPLAY_COVERED_ENTITIES);
        const handle = await connect();
        current().open();
        current().send('op', opFrame('7'));
        await reconnect();
        invalidated.length = 0;
        current().send('op', opFrame('8', 'link', opId));
        current().send('system', replayFrame(true));
        expect(rootNames(invalidated)).toEqual(rootNames(uniqueRoots(expectedRoots())));
        handle.stop();
      });
    });

    describe('a project frame', () => {
      const cascadeRoots = () => uniqueRoots(shipped.SSE_CASCADE_ENTITIES.flatMap((e) => SSE_ENTITY_QUERY_ROOTS[e]));
      it.each(shipped.SSE_CASCADE_OP_IDS)('with opId %s also invalidates the cascaded entities', async (opId) => {
        const handle = await connect();
        current().open();
        current().send('op', opFrame('7', 'project', opId));
        expect(rootNames(invalidated)).toEqual(
          rootNames(uniqueRoots([...SSE_ENTITY_QUERY_ROOTS.projects, ...cascadeRoots()]))
        );
        handle.stop();
      });

      it('with opId project_update invalidates only the projects roots', async () => {
        expect(shipped.SSE_CASCADE_OP_IDS).not.toContain('project_update');
        const handle = await connect();
        current().open();
        current().send('op', opFrame('7', 'project', 'project_update'));
        expect(rootNames(invalidated)).toEqual(rootNames(SSE_ENTITY_QUERY_ROOTS.projects));
        handle.stop();
      });
    });

    it.each([
      ['unparseable json', '{not json'],
      ['unknown key', { ...opFrame('7'), content: 'x' }],
      ['bad seq', { ...opFrame('0') }],
      ['unknown target type', opFrame('7', 'widget')],
    ])('a frame that fails the schema (%s) invalidates nothing and throws nothing', async (_n, bad) => {
      const handle = await connect();
      current().open();
      expect(() => current().send('op', bad)).not.toThrow();
      expect(invalidated).toEqual([]);
      expect(sseDiagnostics.events().some((e) => e.type === 'op-malformed')).toBe(true);
      handle.stop();
    });

    it('listens for every entity the contracts list names', async () => {
      const handle = await connect();
      for (const entity of SSE_ENTITIES) expect(current().listeners.has(entity)).toBe(true);
      handle.stop();
    });
  });

  describe('replay cursor', () => {
    it('rides the reconnect URL as the highest seq seen; first connects carry none', async () => {
      const handle = await connect();
      expect(current().url).not.toContain('lastEventId');
      current().open();
      current().send('op', opFrame('7'));
      current().send('op', opFrame('9', 'task'));
      current().send('op', opFrame('8'));
      await reconnect();
      expect(sources).toHaveLength(2);
      expect(new URL(current().url, 'http://x').searchParams.get('lastEventId')).toBe('9');
      handle.stop();

      const fresh = await connect();
      expect(current().url).not.toContain('lastEventId');
      fresh.stop();
    });

    it('compares seqs numerically, not as text', async () => {
      const handle = await connect();
      current().open();
      current().send('op', opFrame('9'));
      current().send('op', opFrame('10'));
      await reconnect();
      expect(new URL(current().url, 'http://x').searchParams.get('lastEventId')).toBe('10');
      handle.stop();
    });

    it('a malformed frame does not move the cursor', async () => {
      const handle = await connect();
      current().open();
      current().send('op', { ...opFrame('5'), content: 'x' });
      await reconnect();
      expect(current().url).not.toContain('lastEventId');
      handle.stop();
    });
  });

  describe('reconnect open', () => {
    it('with an empty covered list, invalidates exactly allSseQueryRoots()', async () => {
      const handle = await connect();
      current().open();
      expect(invalidated).toEqual([]); // the first open invalidates nothing
      await reconnect();
      const afterOpen = invalidated.slice(SSE_ERROR_QUERY_ROOTS.length); // drop the onerror safety net
      const roots = allSseQueryRoots();
      for (const name of rootNames(roots)) expect(rootNames(afterOpen)).toContain(name);
      handle.stop();
    });

    describe('with the shipped covered list', () => {
      const coveredRoots = () =>
        uniqueRoots(shipped.SSE_REPLAY_COVERED_ENTITIES.flatMap((e) => SSE_ENTITY_QUERY_ROOTS[e]));
      const uncoveredEntities = (SSE_ENTITIES as readonly SseEntity[]).filter(
        (e) => !shipped.SSE_REPLAY_COVERED_ENTITIES.includes(e)
      );
      const afterReconnectOpen = () => invalidated.slice(SSE_ERROR_QUERY_ROOTS.length);
      // roots that only covered entities refetch (the dashboard is shared with an uncovered one)
      const withheld = () => {
        const keep = new Set<string>(SSE_ERROR_QUERY_ROOTS.map((r) => r[0]));
        uncoveredEntities.forEach((e) => SSE_ENTITY_QUERY_ROOTS[e].forEach((r) => keep.add(r[0])));
        return coveredRoots().filter((r) => !keep.has(r[0]));
      };
      const reconnected = async () => {
        hoisted.covered.push(...shipped.SSE_REPLAY_COVERED_ENTITIES);
        const handle = await connect();
        current().open();
        current().send('op', opFrame('7'));
        invalidated.length = 0;
        await reconnect();
        return handle;
      };

      it('holds exactly contexts, tasks, decisions and projects, and not sessions', () => {
        expect([...shipped.SSE_REPLAY_COVERED_ENTITIES].sort()).toEqual(['contexts', 'decisions', 'projects', 'tasks']);
        expect(uncoveredEntities).toEqual(['sessions']);
      });

      it('a complete replay leaves the covered roots uninvalidated and invalidates every other root', async () => {
        const handle = await reconnected();
        current().send('system', replayFrame(true));
        await vi.advanceTimersByTimeAsync(sseConfig.replayWaitTimeoutMs * 2);
        const names = rootNames(onlyRoots(afterReconnectOpen()));
        const held = withheld().map((r) => r[0]);
        expect(held.length).toBeGreaterThan(0);
        for (const h of held) expect(names).not.toContain(h);
        for (const r of allSseQueryRoots().filter((r) => !held.includes(r[0]))) expect(names).toContain(r[0]);
        handle.stop();
      });

      it.each([
        ['complete:false', async () => current().send('system', replayFrame(false))],
        ['no replay frame in time', async () => { await vi.advanceTimersByTimeAsync(sseConfig.replayWaitTimeoutMs + 1); }],
      ])('%s invalidates every root', async (_n, act) => {
        const handle = await reconnected();
        await act();
        for (const r of allSseQueryRoots()) expect(rootNames(onlyRoots(afterReconnectOpen()))).toContain(r[0]);
        handle.stop();
      });

      it('invalidates the links sub-keys as prefixes at open, never the covered roots themselves', async () => {
        const handle = await reconnected();
        current().send('system', replayFrame(true));
        const keys = afterReconnectOpen().map((k) => JSON.stringify(k));
        expect(rootNames(onlyRoots(afterReconnectOpen()))).not.toContain(SSE_ENTITY_QUERY_ROOTS.contexts[0][0]);
        for (const e of shipped.SSE_REPLAY_COVERED_ENTITIES) {
          const root = SSE_ENTITY_QUERY_ROOTS[e][0];
          expect(keys).not.toContain(JSON.stringify([...root]));
          if (e !== 'projects') expect(keys).toContain(JSON.stringify([...root, 'links']));
        }
        handle.stop();
      });

      it('invalidates the project list and sessions prefixes at open, and no other projects key', async () => {
        const handle = await reconnected();
        current().send('system', replayFrame(true));
        const keys = afterReconnectOpen().map((k) => JSON.stringify(k));
        expect(keys).toContain(JSON.stringify(queryKeys.projects.lists()));
        expect(keys).toContain(JSON.stringify([...queryKeys.projects.all, 'sessions']));
        const projectKeys = afterReconnectOpen().filter((k) => k[0] === queryKeys.projects.all[0]);
        expect(projectKeys).toHaveLength(2);
        expect(keys).not.toContain(JSON.stringify(queryKeys.projects.all));
        handle.stop();
      });

      it('stop() cancels a pending wait', async () => {
        const handle = await reconnected();
        handle.stop();
        const before = invalidated.length;
        await vi.advanceTimersByTimeAsync(sseConfig.replayWaitTimeoutMs * 2);
        expect(invalidated).toHaveLength(before);
      });
    });

  });
});
