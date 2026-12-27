/**
 * op_events notify trigger (migration 135) — REAL Postgres.
 *
 * A committed row announces its seq on the contracts channel; a rolled-back row announces
 * nothing; the migration adds no foreign key and touches only op_events.
 */
import { Client, Pool } from 'pg';
import * as fs from 'fs';
import * as path from 'path';
import { OP_EVENTS_NOTIFY_CHANNEL } from '@mandrel/contracts';
import { describeDb, contractDbConfig } from './helpers/dbContractGate';

const MIGRATION = path.resolve(__dirname, '../../../../mcp-server/database/migrations/135_op_events_notify.sql');
/** How long a rolled-back insert is watched for a notification that must not come. */
const NO_NOTIFICATION_WAIT_MS = 1500;
const NOTIFICATION_TIMEOUT_MS = 5000; // reserved-port-ok: a millisecond timeout, not a bound port
const OP_ID_PREFIX = 'test.notify.';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describeDb('op_events notify trigger (real Postgres)', () => {
  let pool: Pool;
  let listener: Client;
  const received: string[] = [];
  const insertedIds: string[] = [];

  const waitFor = async (pred: () => boolean, timeoutMs: number) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (pred()) return true;
      await sleep(20);
    }
    return pred();
  };

  const INSERT =
    `INSERT INTO op_events (op_id, effect) VALUES ($1, 'write') RETURNING seq::text AS seq`;

  beforeAll(async () => {
    pool = new Pool({ ...contractDbConfig, max: 3 });
    listener = new Client(contractDbConfig);
    await listener.connect();
    listener.on('notification', (m) => {
      if (m.channel === OP_EVENTS_NOTIFY_CHANNEL && m.payload) received.push(m.payload);
    });
    await listener.query(`LISTEN ${OP_EVENTS_NOTIFY_CHANNEL}`);
  });

  beforeEach(() => {
    received.length = 0;
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM op_events WHERE op_id LIKE $1`, [`${OP_ID_PREFIX}%`]);
    await listener.end();
    await pool.end();
  });

  it('a committed row produces exactly one notification carrying its seq', async () => {
    const { rows } = await pool.query(INSERT, [`${OP_ID_PREFIX}commit`]);
    insertedIds.push(rows[0].seq);
    expect(await waitFor(() => received.length >= 1, NOTIFICATION_TIMEOUT_MS)).toBe(true);
    await sleep(300); // a duplicate would arrive in the same burst
    expect(received).toEqual([rows[0].seq]);
  });

  it('a row inserted and rolled back produces none within the named wait', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(INSERT, [`${OP_ID_PREFIX}rollback`]);
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }
    await sleep(NO_NOTIFICATION_WAIT_MS);
    expect(received).toEqual([]);
  });

  it('the notification is delivered only at commit, not at insert', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const { rows } = await c.query(INSERT, [`${OP_ID_PREFIX}pending`]);
      await sleep(400);
      expect(received).toEqual([]);
      await c.query('COMMIT');
      expect(await waitFor(() => received.length >= 1, NOTIFICATION_TIMEOUT_MS)).toBe(true);
      expect(received).toEqual([rows[0].seq]);
    } finally {
      c.release();
    }
  });

  it('adds no foreign key to op_events, and the trigger is the only one on it', async () => {
    const fks = await pool.query(
      `SELECT 1 FROM pg_constraint WHERE contype = 'f'
          AND (conrelid = 'public.op_events'::regclass OR confrelid = 'public.op_events'::regclass)`,
    );
    expect(fks.rows).toEqual([]);
    const trg = await pool.query(
      `SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.op_events'::regclass AND NOT tgisinternal`,
    );
    expect(trg.rows.map((r) => r.tgname)).toEqual(['trg_op_events_notify']);
  });

  describe('migration file', () => {
    const sql = fs.readFileSync(MIGRATION, 'utf8');
    const code = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');

    it('notifies on the channel the contracts constant names', () => {
      expect(code).toContain(`pg_notify('${OP_EVENTS_NOTIFY_CHANNEL}', NEW.seq::text)`);
    });

    it('declares no foreign key and names no table but op_events', () => {
      expect(code).not.toMatch(/REFERENCES|FOREIGN KEY/i);
      const tables = [...code.matchAll(/\b(?:ON|TABLE|INTO|FROM|UPDATE)\s+(?:public\.)?([a-z_]+)/gi)].map((m) => m[1].toLowerCase());
      expect(new Set(tables)).toEqual(new Set(['op_events']));
    });
  });
});
