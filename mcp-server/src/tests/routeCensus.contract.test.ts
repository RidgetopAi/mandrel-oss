/**
 * routeCensus.contract.test.ts — the mcp-server half of the ROUTE CENSUS
 * (mandrel-refactor Wave 3 M0; stage3/identity-design.md §6, Track B finding B-6).
 *
 * `config/routeCensus.ts` lists every route this package mounts as pipeline | direct-read | no-data | side-door |
 * public with a reason. THIS test is what keeps that list true:
 *
 *   - It builds the REAL HealthServer (the way MandrelMcpServer builds it, with a remote-MCP
 *     transport so `/mcp` mounts) and the OAuth surface (`mountOAuthRoutes`, what a
 *     MANDREL_OAUTH_ENABLED=true deployment adds), WITHOUT listening, and enumerates the routes
 *     from the Express router stacks themselves — not from source text.
 *   - RED if a mounted route has no census entry (mount `app.get('/census-probe', …)` and this
 *     fails naming it) and RED if a census entry is not mounted (delete any entry and it fails).
 *
 * NO BEHAVIOUR CHANGE rides on this file: it reads the routes, it changes none.
 *
 * DB-free by design (same env as mcpRequestLimits.integration.test.ts): AIDIS_SKIP_DATABASE=true.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import {
  installMountPathRecorder,
  enumerateExpressRoutes,
  type EnumeratedRoute,
} from './helpers/expressRouteEnumerator';
import {
  MCP_SERVER_ROUTE_CENSUS,
  ROUTE_CLASSES,
  ROUTE_SURFACES,
  SIDE_DOOR_REASON_LOCATOR,
  B6_SIDE_DOORS,
  B6_SIDE_DOOR_PATH_PREFIX,
  DIRECT_READ_CEILING,
  NO_DATA_CEILING,
  SIDE_DOOR_CEILING,
  PUBLIC_CEILING,
  type RouteCensusEntry,
  type RouteSurface,
} from '@/config/routeCensus';

// vitest.setup mocks crypto with ONLY randomUUID; the bearer guards need the real module.
vi.unmock('crypto');
vi.unmock('node:crypto');

const TEST_ENV: Record<string, string> = {
  DATABASE_NAME: process.env.DATABASE_NAME || 'aidis_routecensus_test',
  DATABASE_USER: process.env.DATABASE_USER || 'test_user',
  DATABASE_PASSWORD: process.env.DATABASE_PASSWORD || 'test_pass',
  DATABASE_HOST: process.env.DATABASE_HOST || 'localhost',
  AIDIS_SKIP_DATABASE: process.env.AIDIS_SKIP_DATABASE || 'true',
  AIDIS_SKIP_BACKGROUND: process.env.AIDIS_SKIP_BACKGROUND || 'true',
  AIDIS_SKIP_STDIO: process.env.AIDIS_SKIP_STDIO || 'true',
};

const key = (method: string, path: string): string => `${method} ${path}`;

/** Mounted routes per surface, enumerated from the real Express stacks. */
const mounted: Record<RouteSurface, EnumeratedRoute[]> = { 'health-server': [], oauth: [] };

/** Builds the app the way production does and returns its enumeration. Exported shape for the probes below. */
async function buildMounted(extraOnHealthApp?: (app: express.Application) => void): Promise<Record<RouteSurface, EnumeratedRoute[]>> {
  const { HealthServer } = await import('@/server/healthServer');
  const remoteMcp = {
    handlePost: (_q: unknown, r: { end: () => void }) => r.end(),
    handleSessionRequest: (_q: unknown, r: { end: () => void }) => r.end(),
  } as unknown as ConstructorParameters<typeof HealthServer>[1];
  const health = new HealthServer(async () => ({ content: [{ type: 'text', text: 'ok' }] }), remoteMcp);
  const healthApp = (health as unknown as { app: express.Application }).app;
  extraOnHealthApp?.(healthApp);

  // The OAuth surface: mountOAuthRoutes is a no-op unless MANDREL_OAUTH_ENABLED=true, so mount it
  // on its own app with a stub auth (every handler touches `auth` only when a request arrives).
  const { mountOAuthRoutes } = await import('@/server/oauthRoutes');
  const oauthApp = express();
  const stubAuth = { handler: () => undefined, api: {}, $context: Promise.resolve({}) };
  mountOAuthRoutes(oauthApp, stubAuth as unknown as Parameters<typeof mountOAuthRoutes>[1]);

  return {
    'health-server': enumerateExpressRoutes(healthApp),
    oauth: enumerateExpressRoutes(oauthApp),
  };
}

function diff(surface: RouteSurface, census: readonly RouteCensusEntry[], routes: EnumeratedRoute[]) {
  const mountedKeys = new Set(routes.map((r) => key(r.method, r.path)));
  const censusKeys = new Set(census.filter((e) => e.surface === surface).map((e) => key(e.method, e.path)));
  return {
    unlisted: [...mountedKeys].filter((k) => !censusKeys.has(k)).sort(),
    notMounted: [...censusKeys].filter((k) => !mountedKeys.has(k)).sort(),
  };
}

describe('mcp-server route census', () => {
  beforeAll(async () => {
    for (const [k, v] of Object.entries(TEST_ENV)) vi.stubEnv(k, v);
    installMountPathRecorder(); // BEFORE any app is built
    Object.assign(mounted, await buildMounted());
  });
  afterAll(() => vi.unstubAllEnvs());

  it('the enumeration found the app — an empty walk would pass everything vacuously', () => {
    expect(mounted['health-server'].length).toBeGreaterThan(24);
    expect(mounted.oauth.length).toBeGreaterThan(8);
    // anchors one from each family so a walk that lost a whole router fails here, not silently
    const keys = new Set(mounted['health-server'].map((r) => key(r.method, r.path)));
    for (const k of ['POST /mcp/tools/:toolName', 'POST /mcp', 'GET /healthz', 'POST /api/decisions/:id/answer', 'GET /api/v2/sessions/:sessionId']) {
      expect(keys.has(k), k).toBe(true);
    }
  });

  for (const surface of ROUTE_SURFACES) {
    it(`[${surface}] every mounted route is in the census, and every census entry is mounted`, () => {
      const { unlisted, notMounted } = diff(surface, MCP_SERVER_ROUTE_CENSUS, mounted[surface]);
      expect({ unlistedMountedRoutes: unlisted, censusEntriesNotMounted: notMounted }).toEqual({
        unlistedMountedRoutes: [],
        censusEntriesNotMounted: [],
      });
    });
  }

  it('the census has no duplicate entries and every entry is well-formed', () => {
    const seen = new Set<string>();
    for (const e of MCP_SERVER_ROUTE_CENSUS) {
      const k = `${e.surface} ${key(e.method, e.path)}`;
      expect(seen.has(k), `duplicate census entry ${k}`).toBe(false);
      seen.add(k);
      expect(ROUTE_CLASSES).toContain(e.class);
      expect(e.reason.trim().length, `${k} needs a reason`).toBeGreaterThan(10);
      expect(e.path.startsWith('/'), `${k} path must be absolute`).toBe(true);
    }
  });

  it('every non-pipeline, non-public reason names its handler file:line (done-when 2)', () => {
    const bad = MCP_SERVER_ROUTE_CENSUS.filter((e) => e.class !== 'pipeline' && e.class !== 'public' && !SIDE_DOOR_REASON_LOCATOR.test(e.reason));
    expect(bad.map((e) => key(e.method, e.path))).toEqual([]);
  });

  it('direct-read is GET only; no-data is never GET and its reason starts `NO-DATA:`', () => {
    const cls = (c: string) => MCP_SERVER_ROUTE_CENSUS.filter((e) => e.class === c);
    expect(cls('direct-read').filter((e) => e.method !== 'GET').map((e) => key(e.method, e.path))).toEqual([]);
    expect(cls('no-data').filter((e) => e.method === 'GET').map((e) => key(e.method, e.path))).toEqual([]);
    expect(cls('no-data').filter((e) => !e.reason.startsWith('NO-DATA:')).map((e) => key(e.method, e.path))).toEqual([]);
  });

  it('B-6: no side door remains; all 7 /api/v2/sessions/* read routes are direct-read', () => {
    const cls = (m: string, p: string) => MCP_SERVER_ROUTE_CENSUS.find((e) => e.method === m && e.path === p)?.class;
    for (const s of B6_SIDE_DOORS) expect(cls(s.method, s.path), key(s.method, s.path)).toBe('side-door');
    expect(MCP_SERVER_ROUTE_CENSUS.filter((e) => e.class === 'side-door').map((e) => key(e.method, e.path))).toEqual([]);
    const sessions = MCP_SERVER_ROUTE_CENSUS.filter((e) => e.path === B6_SIDE_DOOR_PATH_PREFIX || e.path.startsWith(`${B6_SIDE_DOOR_PATH_PREFIX}/`));
    expect(sessions).toHaveLength(7);
    expect(sessions.filter((e) => e.class !== 'direct-read')).toEqual([]);
  });

  it('no census entry has class side-door', () => {
    expect(B6_SIDE_DOORS).toEqual([]);
    expect(SIDE_DOOR_CEILING).toBe(0);
    expect(MCP_SERVER_ROUTE_CENSUS.filter((e) => e.class === 'side-door')).toEqual([]);
  });

  it('the pipeline class is exactly the routes that reach routeExecutor (/mcp, /mcp/tools/:toolName)', () => {
    const pipeline = MCP_SERVER_ROUTE_CENSUS.filter((e) => e.class === 'pipeline').map((e) => key(e.method, e.path)).sort();
    expect(pipeline).toEqual([
      'DELETE /mcp', 'GET /api/decisions', 'GET /mcp', 'POST /api/decisions/:id/answer',
      'POST /api/decisions/:id/discuss', 'POST /mcp', 'POST /mcp/tools/:toolName',
    ]);
  });

  describe('class ratchet — direct-read, no-data, side-door and public counts only go down; ceiling must equal the census', () => {
    const count = (cls: string): number => MCP_SERVER_ROUTE_CENSUS.filter((e) => e.class === cls).length;
    const ratchet: ReadonlyArray<readonly [string, number]> = [
      ['direct-read', DIRECT_READ_CEILING],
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
    it('a newly mounted route with no census entry is reported as unlisted', async () => {
      const probed = await buildMounted((app) => {
        app.get('/census-probe', (_req, res) => res.end());
      });
      const { unlisted } = diff('health-server', MCP_SERVER_ROUTE_CENSUS, probed['health-server']);
      expect(unlisted).toContain('GET /census-probe');
    });

    it('a deleted census entry is reported as an unlisted mounted route', () => {
      const without = MCP_SERVER_ROUTE_CENSUS.filter((e) => !(e.method === 'GET' && e.path === '/api/v2/meta/ai-models'));
      const { unlisted } = diff('health-server', without, mounted['health-server']);
      expect(unlisted).toEqual(['GET /api/v2/meta/ai-models']);
    });

    it('a census entry for a route that is not mounted is reported', () => {
      const ghost: RouteCensusEntry = { surface: 'health-server', method: 'GET', path: '/ghost', class: 'public', reason: 'not mounted anywhere' };
      const { notMounted } = diff('health-server', [...MCP_SERVER_ROUTE_CENSUS, ghost], mounted['health-server']);
      expect(notMounted).toEqual(['GET /ghost']);
    });
  });
});
