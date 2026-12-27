/**
 * routeCensus.test.ts — the Command-backend half of the ROUTE CENSUS
 * (mandrel-refactor Wave 3 M0; stage3/identity-design.md §6, Track B finding B-6).
 *
 * `config/routeCensus.ts` lists every route this backend serves as pipeline | side-door | public
 * with a reason. THIS test keeps that list true: it enumerates the routes from the REAL Express
 * `app` exported by `server.ts` (imported for its SHAPE — nothing listens, no handler runs) with
 * the same walk the authz guards use (`helpers/routeCensus.ts`), and is RED if
 *
 *   - a mounted route has no census entry (mount `app.get('/census-probe', …)` → RED naming it), or
 *   - a census entry is not mounted (delete / rename a route → RED naming it).
 *
 * It sits beside `mutatingRouteAuthzCoverage` / `unauthenticatedRouteCoverage`, which enforce
 * authz RULES over the same population; this one enforces the PIPELINE classification.
 *
 * NO BEHAVIOUR CHANGE rides on this file. DB-free.
 */
import { discoverRoutes } from './helpers/routeCensus';
import {
  COMMAND_BACKEND_ROUTE_CENSUS,
  ROUTE_CLASSES,
  SIDE_DOOR_REASON_LOCATOR,
  DIRECT_READ_CEILING,
  IDENTITY_STORE_CEILING,
  NO_DATA_CEILING,
  IDENTITY_STORE_REASON_PHRASE,
  NO_DATA_REASON_PREFIX,
  SIDE_DOOR_CEILING,
  PUBLIC_CEILING,
  type RouteCensusEntry,
} from '../config/routeCensus';

// The ONLY module-load side effect in server.ts; see mutatingRouteAuthzCoverage.test.ts.
jest.mock('../utils/featureFlags', () => ({
  ensureFeatureFlags: jest.fn(async () => ({
    getMetadata: () => ({ version: 'test', updatedAt: new Date().toISOString() }),
    getAllFlags: () => ({}),
  })),
}));

import app from '../server';

const key = (method: string, path: string): string => `${method} ${path}`;

const mountedKeys = (target: unknown): string[] =>
  discoverRoutes(target).map((r) => key(r.method, r.path));

function diff(census: readonly RouteCensusEntry[], mounted: string[]) {
  const m = new Set(mounted);
  const c = new Set(census.map((e) => key(e.method, e.path)));
  return {
    unlisted: [...m].filter((k) => !c.has(k)).sort(),
    notMounted: [...c].filter((k) => !m.has(k)).sort(),
  };
}

describe('command-backend route census', () => {
  const mounted = mountedKeys(app);

  it('the walk found the app — an empty population would pass everything vacuously', () => {
    expect(mounted.length).toBeGreaterThan(100);
    for (const k of ['GET /api/health', 'POST /api/auth/login', 'POST /api/tasks', 'POST /api/mcp/tools/:toolName', 'GET /api/v2/sessions']) {
      expect(mounted).toContain(k);
    }
  });

  it('every mounted route is in the census, and every census entry is mounted', () => {
    const { unlisted, notMounted } = diff(COMMAND_BACKEND_ROUTE_CENSUS, mounted);
    expect({ unlistedMountedRoutes: unlisted, censusEntriesNotMounted: notMounted }).toEqual({
      unlistedMountedRoutes: [],
      censusEntriesNotMounted: [],
    });
  });

  it('the census has no duplicate entries and every entry is well-formed', () => {
    const seen = new Set<string>();
    for (const e of COMMAND_BACKEND_ROUTE_CENSUS) {
      const k = key(e.method, e.path);
      expect(seen.has(k)).toBe(false);
      seen.add(k);
      expect(ROUTE_CLASSES).toContain(e.class);
      expect(e.reason.trim().length).toBeGreaterThan(10);
      expect(e.path.startsWith('/')).toBe(true);
    }
  });

  it('every non-pipeline, non-public reason names a file:line (done-when 2)', () => {
    const bad = COMMAND_BACKEND_ROUTE_CENSUS.filter(
      (e) => e.class !== 'pipeline' && e.class !== 'public' && !SIDE_DOOR_REASON_LOCATOR.test(e.reason),
    );
    expect(bad.map((e) => key(e.method, e.path))).toEqual([]);
  });

  it('identity-store and no-data are never GET, and their reasons carry the class marker', () => {
    const writes = COMMAND_BACKEND_ROUTE_CENSUS.filter((e) => e.class === 'identity-store' || e.class === 'no-data');
    expect(writes.filter((e) => e.method === 'GET').map((e) => key(e.method, e.path))).toEqual([]);
    expect(
      COMMAND_BACKEND_ROUTE_CENSUS.filter((e) => e.class === 'identity-store' && !e.reason.includes(IDENTITY_STORE_REASON_PHRASE)).map((e) => key(e.method, e.path)),
    ).toEqual([]);
    expect(
      COMMAND_BACKEND_ROUTE_CENSUS.filter((e) => e.class === 'no-data' && !e.reason.startsWith(NO_DATA_REASON_PREFIX)).map((e) => key(e.method, e.path)),
    ).toEqual([]);
  });

  it('every direct-read entry is a GET — a write is never direct-read', () => {
    const bad = COMMAND_BACKEND_ROUTE_CENSUS.filter((e) => e.class === 'direct-read' && e.method !== 'GET');
    expect(bad.map((e) => key(e.method, e.path))).toEqual([]);
  });

  it('`public` is exactly the routes that declare themselves intentionally unauthenticated', () => {
    const declared = discoverRoutes(app)
      .filter((r) => r.classification?.kind === 'unauthenticated')
      .map((r) => key(r.method, r.path))
      .sort();
    const censused = COMMAND_BACKEND_ROUTE_CENSUS.filter((e) => e.class === 'public').map((e) => key(e.method, e.path)).sort();
    expect(censused).toEqual(declared);
  });

  it('no census entry has class side-door', () => {
    expect(SIDE_DOOR_CEILING).toBe(0);
    expect(COMMAND_BACKEND_ROUTE_CENSUS.filter((e) => e.class === 'side-door').map((e) => key(e.method, e.path))).toEqual([]);
  });

  it('the proxy surfaces keep the classes the census claims for them', () => {
    const cls = (m: string, p: string) => COMMAND_BACKEND_ROUTE_CENSUS.find((e) => e.method === m && e.path === p)?.class;
    // forwards to /mcp/tools/* → routeExecutor
    expect(cls('POST', '/api/mcp/tools/:toolName')).toBe('pipeline');
    expect(cls('POST', '/api/tasks')).toBe('pipeline');
    for (const e of COMMAND_BACKEND_ROUTE_CENSUS.filter((x) => x.path === '/api/v2/sessions' || x.path.startsWith('/api/v2/sessions/'))) {
      expect(e.class).toBe('direct-read');
    }
  });

  describe('class ratchet — direct-read, identity-store, no-data, side-door and public counts only go down; ceiling must equal the census', () => {
    const count = (cls: string): number => COMMAND_BACKEND_ROUTE_CENSUS.filter((e) => e.class === cls).length;
    const ratchet: ReadonlyArray<readonly [string, number]> = [
      ['direct-read', DIRECT_READ_CEILING],
      ['identity-store', IDENTITY_STORE_CEILING],
      ['no-data', NO_DATA_CEILING],
      ['side-door', SIDE_DOOR_CEILING],
      ['public', PUBLIC_CEILING],
    ];
    for (const [cls, ceiling] of ratchet) {
      it(`[${cls}] count equals its ceiling`, () => {
        const n = count(cls);
        if (n > ceiling) {
          throw new Error(`census class '${cls}' has ${n} entries, above its ceiling ${ceiling} — send the route through the pipeline instead of raising the ceiling`);
        }
        if (n < ceiling) {
          throw new Error(`census class '${cls}' has ${n} entries, below its ceiling ${ceiling} — lower the ceiling to ${n} in the same commit`);
        }
        expect(n).toBe(ceiling);
      });
    }
  });

  describe('RED probes — the census fails closed (the Critic mutations, in-process)', () => {
    it('a newly mounted route with no census entry is reported as unlisted', () => {
      // Mount a probe on the REAL app, walk it, then take it back off so no other test sees it.
      const stack = (app as unknown as { _router: { stack: unknown[] } })._router.stack;
      const before = stack.length;
      app.get('/census-probe', (_req, res) => res.end());
      try {
        const { unlisted } = diff(COMMAND_BACKEND_ROUTE_CENSUS, mountedKeys(app));
        expect(unlisted).toEqual(['GET /census-probe']);
      } finally {
        stack.length = before;
      }
      expect(mountedKeys(app)).not.toContain('GET /census-probe');
    });

    it('a deleted census entry is reported as an unlisted mounted route', () => {
      const without = COMMAND_BACKEND_ROUTE_CENSUS.filter((e) => !(e.method === 'POST' && e.path === '/api/decisions/:id/answer'));
      expect(diff(without, mounted).unlisted).toEqual(['POST /api/decisions/:id/answer']);
    });

    it('a census entry for a route that is not mounted is reported', () => {
      const ghost: RouteCensusEntry = { method: 'GET', path: '/ghost', class: 'public', reason: 'not mounted anywhere' };
      expect(diff([...COMMAND_BACKEND_ROUTE_CENSUS, ghost], mounted).notMounted).toEqual(['GET /ghost']);
    });
  });
});
