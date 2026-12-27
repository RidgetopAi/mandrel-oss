/**
 * Op-event feed through the real DbEvents listener, OpEventFeed and sseService — REAL Postgres,
 * recording SSE clients. Committed op_events rows reach authorized clients as `op` frames
 * whose `id:` is the row's seq.
 */
import { Pool } from 'pg';
import { randomUUID } from 'crypto';
import { sseOpFrameSchema } from '@mandrel/contracts';
import { describeDb, contractDbConfig } from './helpers/dbContractGate';
import { connectRecordingClient, RecordingClient } from './helpers/sseRecordingClient';
import { DbEvents } from '../services/dbEvents';
import { OpEventFeed } from '../services/opEventFeed';
import { sseService } from '../services/sse';

const OP_ID_PREFIX = 'test.feed.';
const FRAME_TIMEOUT_MS = 5000; // reserved-port-ok: a millisecond timeout, not a bound port
/** Long enough for a stray or duplicate frame to have shown up. */
const QUIET_WAIT_MS = 800;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describeDb('op-event feed to SSE clients (real Postgres)', () => {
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

  const insert = async (opId: string, projectId: string | null, targetType: string | null, targetId: string | null) => {
    const { rows } = await pool.query(
      `INSERT INTO op_events (op_id, effect, project_id, target_type, target_id)
       VALUES ($1, 'write', $2, $3, $4) RETURNING seq::text AS seq, occurred_at`,
      [`${OP_ID_PREFIX}${opId}`, projectId, targetType, targetId],
    );
    return rows[0] as { seq: string; occurred_at: Date };
  };

  const opFrames = (c: RecordingClient) => c.framesNamed('op').filter((f) => JSON.parse(f.data as string).opId.startsWith(OP_ID_PREFIX));

  const startFeed = async () => {
    listener = new DbEvents();
    listener.attachFeed(new OpEventFeed(pool, (frame) => sseService.broadcastOpEvent(frame)));
    await listener.start();
  };

  beforeAll(() => {
    pool = new Pool({ ...contractDbConfig, max: 4 });
  });

  afterEach(async () => {
    for (const c of clients) c.close();
    clients = [];
    await listener?.stop();
    listener = undefined;
    await pool.query(`DELETE FROM op_events WHERE op_id LIKE $1`, [`${OP_ID_PREFIX}%`]);
  });

  afterAll(async () => {
    sseService.disconnectAll();
    await pool.end();
  });

  it('three rows for P1, P2 and no project reach an admin as three op frames, ascending, id = seq; a P1-only client gets the P1 frame', async () => {
    const before = await insert('before-start', P1, 'context', randomUUID()); // history: never sent
    await startFeed();
    const admin = connectRecordingClient(sseService, { userId: 'admin', authorizedProjectIds: null });
    const p1Only = connectRecordingClient(sseService, { userId: 'p1-user', authorizedProjectIds: new Set([P1]) });
    clients.push(admin, p1Only);

    const t1 = randomUUID();
    const t2 = randomUUID();
    const r1 = await insert('one', P1, 'context', t1);
    const r2 = await insert('two', P2, 'task', t2);
    const r3 = await insert('three', null, null, null);

    expect(await waitFor(() => opFrames(admin).length >= 3)).toBe(true);
    await sleep(QUIET_WAIT_MS);

    const frames = opFrames(admin);
    expect(frames).toHaveLength(3); // each once
    expect(frames.map((f) => f.id)).toEqual([r1.seq, r2.seq, r3.seq]);
    expect(frames.map((f) => f.id)).not.toContain(before.seq);
    expect(BigInt(r1.seq) < BigInt(r2.seq) && BigInt(r2.seq) < BigInt(r3.seq)).toBe(true);

    const parsed = frames.map((f) => sseOpFrameSchema.parse(JSON.parse(f.data as string)));
    expect(parsed).toEqual([
      { seq: r1.seq, opId: `${OP_ID_PREFIX}one`, targetType: 'context', targetId: t1, projectId: P1, at: r1.occurred_at.toISOString() },
      { seq: r2.seq, opId: `${OP_ID_PREFIX}two`, targetType: 'task', targetId: t2, projectId: P2, at: r2.occurred_at.toISOString() },
      { seq: r3.seq, opId: `${OP_ID_PREFIX}three`, targetType: null, targetId: null, projectId: null, at: r3.occurred_at.toISOString() },
    ]);

    const scoped = opFrames(p1Only);
    expect(scoped.map((f) => f.id)).toEqual([r1.seq]);
  });

  it('an entity-filtered client receives only op frames whose target maps to its entities', async () => {
    await startFeed();
    const tasksOnly = connectRecordingClient(sseService, { userId: 'a', authorizedProjectIds: null, entities: 'tasks' });
    clients.push(tasksOnly);
    await insert('ctx', P1, 'context', randomUUID());
    const task = await insert('task', P1, 'task', randomUUID());
    await insert('link', P1, 'link', randomUUID());
    expect(await waitFor(() => opFrames(tasksOnly).length >= 1)).toBe(true);
    await sleep(QUIET_WAIT_MS);
    expect(opFrames(tasksOnly).map((f) => f.id)).toEqual([task.seq]);
  });

  it('trigger frames keep their event names and are not renumbered by op frames', async () => {
    await startFeed();
    const admin = connectRecordingClient(sseService, { userId: 'admin2', authorizedProjectIds: null });
    clients.push(admin);
    const id = randomUUID();
    await pool.query(`INSERT INTO projects (id, name, description, status) VALUES ($1, $2, 'feed test', 'active')`, [id, `feed-${id}`]);
    try {
      expect(await waitFor(() => admin.framesNamed('projects').some((f) => JSON.parse(f.data as string).id === id))).toBe(true);
      const f = admin.framesNamed('projects').find((x) => JSON.parse(x.data as string).id === id)!;
      expect(Object.keys(JSON.parse(f.data as string)).sort()).toEqual(['action', 'at', 'entity', 'id', 'projectId']);
    } finally {
      await pool.query('DELETE FROM projects WHERE id = $1', [id]);
    }
  });
});
