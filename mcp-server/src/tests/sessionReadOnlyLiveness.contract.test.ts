/**
 * an earlier Task — READ-ONLY CALLS MUST NOT KEEP A SESSION LIVE, and `session list/get` must
 * report the same liveness Command derives for the same row.
 *
 * MEASURED on prod: an idle cron actor (merge, every 15 min, nothing merged) showed Live on
 * Sessions forever. Every call re-attached via SessionRepo.reactivate(), which bumped
 * last_activity_at for ANY action (reads included); session list printed the stored status
 * while Command derived liveness from the timestamps — one session, two answers.
 *
 * Everything drives shipped seams: SessionTracker.getActiveSession (the re-attach every read
 * handler uses), routeExecutor (the transport choke point), SessionTracker.updateSessionActivity
 * (the write seam), and SessionRepo.getIdentityRow/buildSessionIdentity (what session_get /
 * session_list render). The shared @mandrel/contracts derivation is IMPORTED, not copied.
 *
 * DB target: an isolated throwaway test database (scripts/provision-test-db.sh).
 */
import {
  describe,
  test,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
} from "vitest";

import { db } from "../config/database.js";
import { sessionRoutes } from "../routes/session.routes.js";
import { routeExecutor } from "../routes/index.js";
import { SessionTracker } from "../services/session/SessionTracker.js";
import { SessionRepo } from "../services/session/infra/db/SessionRepo.js";
import { ActiveSessionStore } from "../services/session/state/ActiveSessionStore.js";
import { SESSION_CONFIG } from "../config/sessionConfig.js";
import {
  awaitPendingActivityTouches,
  resetActivityTouchState,
} from "../services/session/activityTouch.js";
import {
  buildSessionIdentity,
  renderSessionIdentityLine,
} from "../services/session/domain/identity/sessionIdentity.js";
import { deriveSessionLiveness as contractsDerive } from "@mandrel/contracts";

const sharedDerive = (row: Parameters<typeof contractsDerive>[0]) =>
  contractsDerive(row, new Date(), SESSION_CONFIG);

const STAMP = Date.now();
const CONN = (l: string) => `rol-${STAMP}-${l}`;
const FORTY_MIN = 40 * 60;

let projectId: string;

async function plant(
  connectionId: string,
  status: string,
  o: {
    activityAgoSec: number;
    hbAgoSec?: number;
    explicitHbAgoSec?: number;
    ended?: boolean;
  },
): Promise<string> {
  const ago = (sec?: number) => (sec === undefined ? null : String(sec));
  const r = await db.query(
    `INSERT INTO sessions (project_id, connection_id, agent_type, status, started_at,
                           last_activity_at, last_heartbeat_at, last_explicit_heartbeat_at, ended_at)
     VALUES ($1, $2, 'test', $3,
             CURRENT_TIMESTAMP - interval '1 day',
             CURRENT_TIMESTAMP - ($4 || ' seconds')::interval,
             CASE WHEN $5::text IS NULL THEN NULL ELSE CURRENT_TIMESTAMP - ($5 || ' seconds')::interval END,
             CASE WHEN $6::text IS NULL THEN NULL ELSE CURRENT_TIMESTAMP - ($6 || ' seconds')::interval END,
             CASE WHEN $7 THEN CURRENT_TIMESTAMP ELSE NULL END)
     RETURNING id`,
    [
      projectId,
      connectionId,
      status,
      String(o.activityAgoSec),
      ago(o.hbAgoSec),
      ago(o.explicitHbAgoSec),
      !!o.ended,
    ],
  );
  return r.rows[0].id;
}

async function row(id: string) {
  return (
    await db.query(
      `SELECT status::text AS status, (EXTRACT(EPOCH FROM last_activity_at) * 1000)::float8 AS ms,
              last_activity_at, last_heartbeat_at, last_explicit_heartbeat_at, started_at, ended_at
         FROM sessions WHERE id = $1`,
      [id],
    )
  ).rows[0];
}

describe("an earlier change", () => {
  beforeAll(async () => {
    projectId = (
      await db.query(
        `INSERT INTO projects (name, description) VALUES ($1, '723aab04') RETURNING id`,
        [`rol-proj-${STAMP}`],
      )
    ).rows[0].id;
  });
  afterAll(async () => {
    ActiveSessionStore.clearAll();
    try {
      await db.query(`DELETE FROM sessions WHERE connection_id LIKE $1`, [
        `rol-${STAMP}-%`,
      ]);
      await db.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    } catch {
      /* ignore */
    }
    await db.end();
  });
  beforeEach(() => {
    resetActivityTouchState();
    ActiveSessionStore.clearAll();
  });

  test("the shipped default is: reads do not touch", () => {
    expect(SESSION_CONFIG.activityTouchOnRead).toBe(false);
  });

  for (const parked of ["interrupted", "active"] as const) {
    test(`40-min-old '${parked}' session: re-attach + reads leave last_activity_at unchanged, derive dormant; a write makes it live`, async () => {
      const c = CONN(`reattach-${parked}`);
      const id = await plant(c, parked, { activityAgoSec: FORTY_MIN });
      const before = (await row(id)).ms;

      // The re-attach every READ handler (task list, context search, ...) performs.
      expect(await SessionTracker.getActiveSession(c)).toBe(id);
      // ...and a read through the transport choke point (RAM-cached session).
      await routeExecutor("mandrel_ping", {}, { connectionId: c } as any);
      await awaitPendingActivityTouches();

      const afterReads = await row(id);
      expect(afterReads.ms, "reads must not move last_activity_at").toBe(
        before,
      );
      expect(afterReads.status, "re-attach still resumes the session").toBe(
        "active",
      );
      expect(sharedDerive(afterReads).liveness).toBe("dormant");
      expect(
        buildSessionIdentity({ ...(await SessionRepo.getIdentityRow(id))! })
          .liveness,
      ).toBe("dormant");

      // A content write (the seam every write handler goes through) makes it live.
      await SessionTracker.updateSessionActivity(id);
      const afterWrite = await row(id);
      expect(afterWrite.ms).toBeGreaterThan(before);
      expect(sharedDerive(afterWrite).liveness).toBe("live");
      expect(
        buildSessionIdentity((await SessionRepo.getIdentityRow(id))!).liveness,
      ).toBe("live");
    });
  }

  describe("session list / get liveness == the shared derivation, in all five states", () => {
    const lost =
      Math.max(
        SESSION_CONFIG.lostAfterSec,
        SESSION_CONFIG.liveActivityWithinSec,
      ) + 600;
    const cases: Array<[string, string, Parameters<typeof plant>[2]]> = [
      ["live", "active", { activityAgoSec: 5 }],
      [
        "quiet",
        "active",
        { activityAgoSec: SESSION_CONFIG.quietAfterSec + 60, hbAgoSec: 5 },
      ],
      [
        "lost",
        "active",
        { activityAgoSec: lost, hbAgoSec: lost, explicitHbAgoSec: lost },
      ],
      ["dormant", "dormant", { activityAgoSec: FORTY_MIN }],
      ["ended", "inactive", { activityAgoSec: 5, ended: true }],
    ];

    test.each(cases)("%s", async (expected, status, o) => {
      const id = await plant(CONN(`five-${expected}`), status, o);
      const r = await row(id);
      const identityRow = (await SessionRepo.getIdentityRow(id))!;
      const identity = buildSessionIdentity(identityRow);
      expect(sharedDerive(r).liveness).toBe(expected);
      expect(identity.liveness).toBe(expected); // session get
      const listed = (
        await SessionRepo.listIdentityRows({
          projectId,
          openOnly: false,
          limit: 50,
          offset: 0,
        })
      ).rows.find((x) => x.id === id)!;
      expect(buildSessionIdentity(listed).liveness).toBe(expected); // session list
      expect(renderSessionIdentityLine(identity)).toContain(
        ` | ${expected} | `,
      );
    });
  });
  test("token flush (every tool call records usage) leaves last_activity_at unchanged; a content delta still advances it", async () => {
    const id = await plant(CONN("flush"), "active", { activityAgoSec: FORTY_MIN });
    const before = (await row(id)).ms;
    await SessionRepo.addTokens(id, 10, 5, 15);
    const afterTokens = await row(id);
    expect(afterTokens.ms).toBe(before);
    expect(sharedDerive(afterTokens).liveness).toBe("dormant");
    await SessionRepo.applyActivityCounts(id, 0, 0, 0, 1);
    expect((await row(id)).ms).toBeGreaterThan(before);
  });

  describe("session_list / session_get HANDLERS report the shared liveness, not the stored status", () => {
    test("a 40-min-idle row stored as 'active' is dormant through both handlers", async () => {
      const id = await plant(CONN("handler"), "active", { activityAgoSec: FORTY_MIN });
      expect(sharedDerive(await row(id)).liveness).toBe("dormant");
      const list: any = await sessionRoutes.handleList({ project: projectId, limit: 100 }, {
        connectionId: CONN("handler-caller"),
      } as any);
      const listed = list.structuredContent.sessions.find((x: any) => x.sessionId === id);
      expect(listed.liveness).toBe("dormant");
      expect(list.content[0].text).toContain(" | dormant | ");
      const got: any = await sessionRoutes.handleGet({ sessionId: id }, {
        connectionId: CONN("handler-caller"),
      } as any);
      expect(got.structuredContent.session?.liveness ?? got.structuredContent.identity?.liveness).toBe("dormant");
    });
  });
});
