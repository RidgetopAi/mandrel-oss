/**
 * SSE replay through sseService.handleSubscribe — REAL Postgres, recording SSE clients.
 * A client that reconnects with a `lastEventId` cursor is replayed the authorized op_events
 * rows after it, then told whether the replay was complete.
 */
import { Pool } from 'pg';
import { randomUUID } from 'crypto';
import { describeDb, contractDbConfig } from './helpers/dbContractGate';
import { connectRecordingClient, RecordedFrame, RecordingClient } from './helpers/sseRecordingClient';
import { DbEvents } from '../services/dbEvents';
import { OpEventFeed } from '../services/opEventFeed';
import { sseService } from '../services/sse';
import { OP_EVENT_FEED_CONFIG } from '../config/opEventFeed';
import { parseReplayCursor } from '../services/sseReplay';

const OP_ID_PREFIX = 'test.replay.';
const FRAME_TIMEOUT_MS = 5000; // reserved-port-ok: a millisecond timeout, not a bound port
const QUIET_WAIT_MS = 500;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describeDb('SSE replay from a lastEventId cursor (real Postgres)', () => {
  let pool: Pool;
  let listener: DbEvents | undefined;
  let clients: RecordingClient[] = [];
  const P1 = randomUUID();
  const P2 = randomUUID();

  const waitFor = async (pred: () => boolean, timeoutMs = FRAME_TIMEOUT_MS) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (pred()) return true;
      await sleep(20);
    }
    return pred();
  };

  const insert = async (opId: string, projectId: string | null, targetType: string | null = 'context') => {
    const { rows } = await pool.query(
      `INSERT INTO op_events (op_id, effect, project_id, target_type, target_id)
       VALUES ($1, 'write', $2, $3, $4) RETURNING seq::text AS seq`,
      [`${OP_ID_PREFIX}${opId}`, projectId, targetType, targetType ? randomUUID() : null],
    );
    return (rows[0] as { seq: string }).seq;
  };

  const connect = (opts: Parameters<typeof connectRecordingClient>[1]) => {
    const c = connectRecordingClient(sseService, opts);
    clients.push(c);
    return c;
  };

  const opSeqs = (c: RecordingClient) => c.framesNamed('op').map((f) => f.id);
  const replayFrames = (c: RecordingClient) =>
    c.framesNamed('system').map((f: RecordedFrame) => JSON.parse(f.data as string)).filter((d) => d.type === 'replay');
  const setCap = (n: number) => jest.replaceProperty(OP_EVENT_FEED_CONFIG as { replayMaxRows: number }, 'replayMaxRows', n);

  beforeAll(() => {
    pool = new Pool({ ...contractDbConfig, max: 4 });
    sseService.attachReplaySource(pool);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const c of clients) c.close();
    clients = [];
    await listener?.stop();
    listener = undefined;
    sseService.attachReplaySource(pool);
    await pool.query(`DELETE FROM op_events WHERE op_id LIKE $1`, [`${OP_ID_PREFIX}%`]);
  });

  afterAll(async () => {
    sseService.attachReplaySource(undefined);
    sseService.disconnectAll();
    await pool.end();
  });

  it('five deliverable rows with the cursor at the second: op frames for rows 3, 4, 5 in order, then replay complete through row 5', async () => {
    const seqs: string[] = [];
    for (const n of ['1', '2', '3', '4', '5']) seqs.push(await insert(n, P1));
    const admin = connect({ userId: 'admin', authorizedProjectIds: null, lastEventId: seqs[1] });
    expect(await waitFor(() => replayFrames(admin).length === 1)).toBe(true);

    const frames = admin.frames();
    expect(frames.map((f) => f.event)).toEqual(['system', 'op', 'op', 'op', 'system']);
    expect(JSON.parse(frames[0].data as string).message).toBe('connected');
    expect(opSeqs(admin)).toEqual([seqs[2], seqs[3], seqs[4]]);
    expect(frames[4].data && JSON.parse(frames[4].data)).toEqual({ type: 'replay', complete: true, through: seqs[4] });
  });

  it('rows whose seqs cross a decimal digit boundary are replayed in numeric order, none dropped', async () => {
    // Explicit seqs straddling a power of ten well above every committed row, written inside a
    // transaction the replay reads through and then rolled back: nothing is committed, the
    // identity is untouched, and no other suite's row can land between the cursor and ours.
    const tx = await pool.connect();
    try {
      await tx.query('BEGIN');
      const { rows } = await tx.query(`SELECT COALESCE(max(seq), 0)::text AS head FROM op_events`);
      let base = 10n;
      while (base - 2n <= BigInt((rows[0] as { head: string }).head) + 1000n) base *= 10n;
      const seqs = [-2n, -1n, 0n, 1n, 2n].map((d) => String(base + d));
      for (const s of seqs) {
        await tx.query(
          `INSERT INTO op_events (seq, op_id, effect, project_id, target_type, target_id)
           OVERRIDING SYSTEM VALUE VALUES ($1::bigint, $2, 'write', $3, 'context', $4)`,
          [s, `${OP_ID_PREFIX}digit.${s}`, P1, randomUUID()],
        );
      }
      sseService.attachReplaySource(tx);
      const c = connect({ userId: 'digits', authorizedProjectIds: null, lastEventId: String(base - 3n) });
      expect(await waitFor(() => replayFrames(c).length === 1)).toBe(true);
      expect(opSeqs(c)).toEqual(seqs);
      expect(replayFrames(c)).toEqual([{ type: 'replay', complete: true, through: seqs[4] }]);
    } finally {
      await tx.query('ROLLBACK');
      tx.release();
    }
  });

  it('a Last-Event-ID header is used when the query has no cursor; a query cursor wins over it', async () => {
    const a = await insert('a', P1);
    const b = await insert('b', P1);
    const viaHeader = connect({ userId: 'h', authorizedProjectIds: null, lastEventIdHeader: a });
    const queryWins = connect({ userId: 'q', authorizedProjectIds: null, lastEventId: b, lastEventIdHeader: '0' });
    expect(await waitFor(() => replayFrames(viaHeader).length === 1 && replayFrames(queryWins).length === 1)).toBe(true);
    expect(opSeqs(viaHeader)).toEqual([b]);
    expect(opSeqs(queryWins)).toEqual([]);
    expect(replayFrames(queryWins)).toEqual([{ type: 'replay', complete: true, through: b }]);
  });

  it('a non-admin is never replayed another project\'s row or a row with no project', async () => {
    // Connect from the table head read BEFORE this case's rows exist: the replay cap is applied
    // to rows after the cursor, so a cursor of '0' would count every row other suites left behind.
    const { rows: headRows } = await pool.query(`SELECT COALESCE(max(seq), 0)::text AS head FROM op_events`);
    const head = (headRows[0] as { head: string }).head;
    const own1 = await insert('own1', P1);
    await insert('other', P2);
    await insert('none', null, null);
    const own2 = await insert('own2', P1);
    const c = connect({ userId: 'p1', authorizedProjectIds: new Set([P1]), lastEventId: head });
    expect(await waitFor(() => replayFrames(c).length === 1)).toBe(true);
    // rows from other suites are not in this prefix; assert on ours via the op frames written
    const written = c.framesNamed('op').map((f) => JSON.parse(f.data as string));
    expect(written.filter((d) => d.opId.startsWith(OP_ID_PREFIX)).map((d) => d.seq)).toEqual([own1, own2]);
    expect(written.every((d) => d.projectId === P1)).toBe(true);
  });

  it('more rows after the cursor than the cap: no op frames, replay incomplete', async () => {
    const N = 3;
    setCap(N);
    const first = await insert('0', P1);
    for (let i = 1; i <= N + 1; i++) await insert(String(i), P1);
    const over = connect({ userId: 'over', authorizedProjectIds: null, lastEventId: first });
    // N rows after the cursor is exactly the cap: complete
    const exact = connect({ userId: 'exact', authorizedProjectIds: null, lastEventId: String(BigInt(first) + 1n) });
    expect(await waitFor(() => replayFrames(over).length === 1 && replayFrames(exact).length === 1)).toBe(true);
    // N+1 rows after `first`
    expect(opSeqs(over)).toEqual([]);
    expect(replayFrames(over)).toEqual([{ type: 'replay', complete: false, through: first }]);
    expect(replayFrames(exact)[0].complete).toBe(true);
    expect(opSeqs(exact)).toHaveLength(N);
  });

  it('a cursor above the table\'s max seq: incomplete, no op frames', async () => {
    const head = await insert('head', P1);
    const cursor = String(BigInt(head) + 1000n);
    const c = connect({ userId: 'ahead', authorizedProjectIds: null, lastEventId: cursor });
    expect(await waitFor(() => replayFrames(c).length === 1)).toBe(true);
    expect(opSeqs(c)).toEqual([]);
    expect(replayFrames(c)).toEqual([{ type: 'replay', complete: false, through: cursor }]);
  });

  it('a row committed while the replay read is paused reaches the client exactly once, ascending', async () => {
    const r1 = await insert('r1', P1);
    const r2 = await insert('r2', P1);
    listener = new DbEvents();
    listener.attachFeed(new OpEventFeed(pool, (frame) => sseService.broadcastOpEvent(frame)));
    await listener.start();

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reads = 0;
    sseService.attachReplaySource({
      query: async (text: string, values?: unknown[]) => {
        reads++;
        await gate;
        return pool.query(text, values);
      },
    });
    const c = connect({ userId: 'paused', authorizedProjectIds: null, lastEventId: r1 });
    expect(await waitFor(() => reads > 0)).toBe(true);

    // Committed while the replay read is held: the live feed publishes it to this connection.
    const r3 = await insert('r3', P1);
    await sleep(QUIET_WAIT_MS);
    expect(opSeqs(c)).toEqual([]); // held back until the replay is written
    release();
    expect(await waitFor(() => replayFrames(c).length === 1)).toBe(true);
    const r4 = await insert('r4', P1);
    expect(await waitFor(() => opSeqs(c).length >= 3)).toBe(true);
    await sleep(QUIET_WAIT_MS);

    const seqs = opSeqs(c) as string[];
    expect(seqs).toEqual([r2, r3, r4]);
    for (let i = 1; i < seqs.length; i++) expect(BigInt(seqs[i]) > BigInt(seqs[i - 1])).toBe(true);
  });

  it('with no cursor, or a non-numeric one, the connection opens with only the connected frame', async () => {
    await insert('x', P1);
    const none = connect({ userId: 'n1', authorizedProjectIds: null });
    const junk = ['abc', '-1', '1.5', '', '0x10', '99999999999999999999', ['1', '2']].map((v, i) =>
      connect({ userId: `j${i}`, authorizedProjectIds: null, lastEventId: v }),
    );
    const badHeader = connect({ userId: 'jh', authorizedProjectIds: null, lastEventIdHeader: 'nope' });
    await sleep(QUIET_WAIT_MS);
    for (const c of [none, ...junk, badHeader]) {
      expect(c.frames().map((f) => f.event)).toEqual(['system']);
      expect(JSON.parse(c.frames()[0].data as string).message).toBe('connected');
    }
  });

  it('parseReplayCursor accepts decimal int8 only', () => {
    expect(parseReplayCursor({ lastEventId: '12' }, {})).toBe('12');
    expect(parseReplayCursor({}, { 'last-event-id': '7' })).toBe('7');
    expect(parseReplayCursor({ lastEventId: 'x' }, { 'last-event-id': '7' })).toBeNull();
    expect(parseReplayCursor({ lastEventId: '9223372036854775807' }, {})).toBe('9223372036854775807');
    expect(parseReplayCursor({ lastEventId: '9223372036854775808' }, {})).toBeNull();
    expect(parseReplayCursor(undefined, undefined)).toBeNull();
  });
});
