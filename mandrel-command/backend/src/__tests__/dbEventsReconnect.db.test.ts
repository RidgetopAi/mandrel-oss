/**
 * dbEvents reconnect — REAL Postgres.
 *
 * The bug: the 'error' handler called stop(), which set isShuttingDown, so the very
 * next scheduleReconnect() returned immediately and ANY lost LISTEN connection (a
 * Postgres restart) left Command's live updates dead until the backend restarted.
 */
import { Pool } from 'pg';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { describeDb, contractDbConfig } from './helpers/dbContractGate';
import { connectRecordingClient } from './helpers/sseRecordingClient';

/**
 * WHERE THE TERMINATIONS LAND.
 *
 * This suite's method is a real pg_terminate_backend on the LISTEN connection. Every
 * such kill logs `FATAL: terminating connection due to administrator command`, and
 * the gate's database-capacity check deliberately invalidates a gate run on ANY unclassified
 * FATAL in the run database (it is also the signature of connection exhaustion or a
 * Postgres restart) — so killing connections in the gate's own run DB turned every full
 * gate into HARNESS ERROR. The established fix (poolSurvivesDatastoreBounce)
 * is a DERIVED database: the suite's DATABASE_NAME plus a suffix, provisioned by
 * scripts/provision-test-db.sh, dropped here and by the CI gate's cleanup (which sweeps
 * every `${DBNAME}_*` database). The detector and its benign list are NOT touched.
 *
 * IN A PUNCH LANE OR WALK SANDBOX that path cannot work: the run DB is a
 * per-lane `ra_lane_*` name (which provision-test-db.sh's ci_*-only guard rightly refuses),
 * the lane role has no CREATEDB, and sudo is blocked — so NO name could be provisioned there.
 * The lane therefore provisions this suite's own throwaway DB and names it in
 * DATABASE_NAME_SCRATCH_DBEV — scratch role `dbev`, declared in scripts/config/scratch-db-roles.json
 * and in the runtime picker's `laneDbScratchRoles`. When that is set this
 * suite uses it AS GIVEN: no provisioning, no drop (the lane owns its lifecycle), and if it is
 * unreachable the suite FAILS LOUDLY in beforeAll — it never falls back or skips. When it is
 * unset, the derived-DB path above runs unchanged. Neither path ever uses the ambient
 * DATABASE_NAME: that is refused below, before anything connects.
 */
const SUITE_DB = process.env.DATABASE_NAME || process.env.DB_NAME || 'mandrel';
const LANE_SCRATCH_DB = process.env.DATABASE_NAME_SCRATCH_DBEV || '';
const DERIVED_DB_SUFFIX = '_dbev';
const DERIVED_DB = LANE_SCRATCH_DB || `${SUITE_DB}${DERIVED_DB_SUFFIX}`;
const PROVISION = path.resolve(__dirname, '../../../../scripts/provision-test-db.sh');
const ENV_KEYS = ['DATABASE_HOST', 'DATABASE_PORT', 'DATABASE_NAME', 'DATABASE_USER', 'DATABASE_PASSWORD'] as const;

/** Run the provisioner; returns the DATABASE_* it printed (the creds that authenticate). */
function provisionDerivedDb(): Record<string, string> {
  const r = spawnSync('bash', [PROVISION, DERIVED_DB], {
    env: {
      ...process.env,
      TEST_DB_HOST: process.env.DATABASE_HOST || process.env.DB_HOST || 'localhost',
      TEST_DB_PORT: process.env.DATABASE_PORT || process.env.DB_PORT || '5432',
    },
    encoding: 'utf8',
  });
  if (r.status !== 0) {
    throw new Error(`provision-test-db.sh failed for '${DERIVED_DB}' (rc=${r.status}).\n${r.stdout}\n${r.stderr}`);
  }
  const env: Record<string, string> = {};
  for (const line of (r.stdout ?? '').split('\n')) {
    const m = /^export (DATABASE_[A-Z_]+)=(.*)$/.exec(line.trim());
    if (m) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return env;
}

/** The lane's pre-provisioned scratch DB, with the ambient connection settings (peer auth in a lane). */
function laneScratchDbEnv(): Record<string, string> {
  if (LANE_SCRATCH_DB === SUITE_DB) {
    throw new Error(`DATABASE_NAME_SCRATCH_DBEV ('${LANE_SCRATCH_DB}') is the suite's own DATABASE_NAME — this suite terminates connections and must never run in the run DB.`);
  }
  const env: Record<string, string> = { DATABASE_NAME: LANE_SCRATCH_DB };
  for (const k of ['DATABASE_HOST', 'DATABASE_PORT', 'DATABASE_USER', 'DATABASE_PASSWORD'] as const) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  return env;
}

const APP_NAME = 'aidis-db-events';
const BASE_MS = 300;
const MAX_MS = 600;
// Backoff window used for "no reconnect happened": past the longest possible delay.
const WINDOW_MS = MAX_MS + 700;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describeDb('dbEvents reconnect (real Postgres)', () => {
  let admin: Pool;
  let DbEvents: any;
  let sseService: any;
  let logger: any;
  let broadcast: jest.SpyInstance;
  let listener: any;
  let savedEnv: Record<string, string | undefined> = {};
  let derivedDbConfig: typeof contractDbConfig;

  const listenerPids = async (): Promise<number[]> => {
    const { rows } = await admin.query(
      `SELECT pid FROM pg_stat_activity WHERE application_name = $1 AND datname = current_database() AND pid <> pg_backend_pid()`,
      [APP_NAME]
    );
    return rows.map((r) => r.pid);
  };

  const waitFor = async (pred: () => Promise<boolean> | boolean, timeoutMs: number) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (await pred()) return true;
      await sleep(50);
    }
    return false;
  };

  const scheduledCount = () =>
    (logger.info as jest.Mock).mock.calls.filter((c) => c[0] === 'DB Events: Scheduling reconnect').length;

  /** Terminate a backend, first PROVING it lives in the derived DB and not the suite DB. */
  const terminate = async (pid: number) => {
    const { rows } = await admin.query(
      `SELECT datname FROM pg_stat_activity WHERE pid = $1`, [pid]
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].datname).toBe(DERIVED_DB);
    expect(rows[0].datname).not.toBe(SUITE_DB);
    await admin.query('SELECT pg_terminate_backend($1)', [pid]);
  };

  beforeAll(async () => {
    const printed = LANE_SCRATCH_DB ? laneScratchDbEnv() : provisionDerivedDb();
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    // The service under test reads DATABASE_* at import (config/environment): point it at the
    // derived DB BEFORE requiring it, so its LISTEN client lives there.
    Object.assign(process.env, printed);
    derivedDbConfig = {
      user: printed.DATABASE_USER,
      host: printed.DATABASE_HOST || contractDbConfig.host,
      database: printed.DATABASE_NAME,
      password: printed.DATABASE_PASSWORD,
      port: parseInt(printed.DATABASE_PORT || String(contractDbConfig.port), 10),
    };
    process.env.DB_EVENTS_RECONNECT_BASE_MS = String(BASE_MS);
    process.env.DB_EVENTS_RECONNECT_MAX_MS = String(MAX_MS);
    // config modules read env at import: load AFTER setting it.
    DbEvents = require('../services/dbEvents').DbEvents;
    sseService = require('../services/sse').sseService;
    logger = require('../config/logger').logger;
    admin = new Pool({ ...derivedDbConfig, max: 2 });
    // FAIL LOUDLY, naming the DB, if it is unreachable or is not the one we were handed.
    let reached: string;
    try {
      reached = (await admin.query('SELECT current_database() AS db')).rows[0].db;
    } catch (err) {
      throw new Error(`dbEvents suite DB '${DERIVED_DB}'${LANE_SCRATCH_DB ? ' (from DATABASE_NAME_SCRATCH_DBEV)' : ''} is unreachable: ${(err as Error).message}`);
    }
    expect(reached).toBe(DERIVED_DB);
    expect(reached).not.toBe(SUITE_DB);
    // A lane's scratch DB is handed over EMPTY and this suite never migrates it: carry the one table
    // the op-event catch-up test reads (the columns the feed selects, same names and types as the
    // migrated table; a migrated DB already has it, so this is a no-op there).
    await admin.query(`CREATE TABLE IF NOT EXISTS op_events (
      seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      occurred_at timestamptz NOT NULL DEFAULT now(),
      op_id text NOT NULL,
      effect text NOT NULL,
      project_id uuid,
      target_type text,
      target_id uuid
    )`);
  });

  afterAll(async () => {
    await admin?.end();
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    // Fast path; the CI gate's cleanup drops the same derived name on every exit path.
    // A lane's scratch DB is the lane's to drop — never this suite's.
    if (!LANE_SCRATCH_DB) spawnSync('bash', [PROVISION, DERIVED_DB, '--drop'], { encoding: 'utf8' });
  });

  beforeEach(async () => {
    broadcast = jest.spyOn(sseService, 'broadcastDbEvent').mockImplementation(() => undefined);
    jest.spyOn(logger, 'info');
    listener = new DbEvents();
    await listener.start();
    expect((await listenerPids()).length).toBe(1);
  });

  afterEach(async () => {
    await listener.stop();
    jest.restoreAllMocks();
  });

  it('reconnects after its backend is terminated and delivers NOTIFY again', async () => {
    const [oldPid] = await listenerPids();
    await terminate(oldPid);

    const back = await waitFor(async () => {
      const pids = await listenerPids();
      return pids.length === 1 && pids[0] !== oldPid;
    }, BASE_MS + 3000);
    expect(back).toBe(true);
    expect(scheduledCount()).toBe(1);

    const evt = { entity: 'tasks', op: 'update', id: 'reconnect-probe' };
    await admin.query(`SELECT pg_notify('aidis_changes', $1)`, [JSON.stringify(evt)]);
    expect(await waitFor(() => broadcast.mock.calls.length > 0, 3000)).toBe(true);
    expect(broadcast).toHaveBeenCalledWith(evt);
  });

  it('survives repeated terminations (flag never latched)', async () => {
    for (let i = 0; i < 2; i++) {
      const [pid] = await listenerPids();
      await terminate(pid);
      const back = await waitFor(async () => {
        const pids = await listenerPids();
        return pids.length === 1 && pids[0] !== pid;
      }, MAX_MS + 3000);
      expect(back).toBe(true);
    }
  });

  it('real stop() ends the listener and no reconnect happens afterwards', async () => {
    await listener.stop();
    expect(await listenerPids()).toEqual([]);
    await sleep(WINDOW_MS);
    expect(await listenerPids()).toEqual([]);
    expect(scheduledCount()).toBe(0);
  });

  it('stop() right after a lost connection cancels the pending reconnect', async () => {
    const [pid] = await listenerPids();
    await terminate(pid);
    expect(await waitFor(() => scheduledCount() === 1, 2000)).toBe(true);
    await listener.stop();
    await sleep(WINDOW_MS);
    expect(await listenerPids()).toEqual([]);
  });

  it('error AND end for one lost connection schedule exactly one reconnect', async () => {
    const client = listener.client;
    client.emit('error', new Error('boom'));
    client.emit('end');
    expect(scheduledCount()).toBe(1);
    expect(await waitFor(async () => (await listenerPids()).length === 1, BASE_MS + 3000)).toBe(true);
    await sleep(WINDOW_MS);
    expect(scheduledCount()).toBe(1);
    expect((await listenerPids()).length).toBe(1);
  });

  it('op-event catch-up: rows committed while the LISTEN connection is down arrive once, in seq order, after the reconnect; earlier rows never', async () => {
    await listener.stop(); // this test runs its own listener, with the feed attached
    const { OpEventFeed } = require('../services/opEventFeed');
    const insertRow = async (opId: string) =>
      (await admin.query(
        `INSERT INTO op_events (op_id, effect) VALUES ($1, 'write') RETURNING seq::text AS seq`, [`test.catchup.${opId}`],
      )).rows[0].seq as string;
    const frames = (c: any) => c.framesNamed('op').filter((f: any) => JSON.parse(f.data).opId.startsWith('test.catchup.'));

    const history = await insertRow('history'); // committed before the feed starts
    listener = new DbEvents();
    listener.attachFeed(new OpEventFeed(admin, (f: any) => sseService.broadcastOpEvent(f)));
    await listener.start();
    const client = connectRecordingClient(sseService, { userId: 'catchup', authorizedProjectIds: null });
    try {
      const [pid] = await listenerPids();
      await terminate(pid);
      expect(await waitFor(async () => (await listenerPids()).length === 0, 2000)).toBe(true);
      const a = await insertRow('a'); // committed while the connection is down: its NOTIFY is lost
      const b = await insertRow('b');
      expect(frames(client)).toEqual([]);

      const back = await waitFor(async () => (await listenerPids()).length === 1, BASE_MS + 3000);
      expect(back).toBe(true);
      expect(await waitFor(() => frames(client).length >= 2, 3000)).toBe(true); // no further commit
      await sleep(WINDOW_MS);
      expect(frames(client).map((f: any) => f.id)).toEqual([a, b]);
      expect(frames(client).map((f: any) => f.id)).not.toContain(history);
    } finally {
      client.close();
      await admin.query(`DELETE FROM op_events WHERE op_id LIKE 'test.catchup.%'`);
    }
  });

  it('reconnect backoff lives in named config with defaults, declared in .env.example', () => {
    const cfg = require('../config/dbEvents').DB_EVENTS_RECONNECT_CONFIG;
    expect(cfg.baseDelayMs).toBe(BASE_MS); // env override honoured
    expect(cfg.maxDelayMs).toBe(MAX_MS);

    let defaults: any;
    const saved = { b: process.env.DB_EVENTS_RECONNECT_BASE_MS, m: process.env.DB_EVENTS_RECONNECT_MAX_MS };
    delete process.env.DB_EVENTS_RECONNECT_BASE_MS;
    delete process.env.DB_EVENTS_RECONNECT_MAX_MS;
    jest.isolateModules(() => {
      defaults = require('../config/dbEvents').DB_EVENTS_RECONNECT_CONFIG;
    });
    process.env.DB_EVENTS_RECONNECT_BASE_MS = saved.b;
    process.env.DB_EVENTS_RECONNECT_MAX_MS = saved.m;
    expect(defaults).toEqual({ baseDelayMs: 2000, maxDelayMs: 30000 });

    const src = fs.readFileSync(path.join(__dirname, '../services/dbEvents.ts'), 'utf8');
    expect(src).not.toMatch(/\b2000\b|\b30000\b/);

    const envExample = fs.readFileSync(path.join(__dirname, '../../../../.env.example'), 'utf8');
    expect(envExample).toMatch(/^DB_EVENTS_RECONNECT_BASE_MS=2000$/m);
    expect(envExample).toMatch(/^DB_EVENTS_RECONNECT_MAX_MS=30000$/m);
  });
});
