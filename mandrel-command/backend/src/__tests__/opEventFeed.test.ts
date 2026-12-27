import { OpEventFeed } from '../services/opEventFeed';
import { OP_EVENT_FEED_CONFIG } from '../config/opEventFeed';

jest.mock('../config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

/** A fake table: `rows` ascending by seq; the handle answers the feed's two reads. */
function fakeTable(initial: number[]) {
  const rows = initial.map((n) => row(n));
  const failNext = { value: false };
  const db = {
    query: jest.fn(async (text: string, values?: unknown[]) => {
      if (failNext.value) {
        failNext.value = false;
        throw new Error('connection lost');
      }
      if (/max\(seq\)/.test(text)) {
        return { rows: [{ head: String(rows.length ? rows[rows.length - 1].seq : 0) }] };
      }
      const [after, limit] = values as [string, number];
      return { rows: rows.filter((r) => BigInt(r.seq) > BigInt(after)).slice(0, limit) };
    }),
  };
  return { rows, db, failNext, add: (n: number) => rows.push(row(n)) };
}

function row(n: number) {
  return {
    seq: String(n),
    op_id: `op.${n}`,
    target_type: 'context',
    target_id: '11111111-1111-4111-8111-111111111111',
    project_id: '22222222-2222-4222-8222-222222222222',
    occurred_at: new Date('2026-01-01T00:00:00Z'),
  };
}

const flush = () => new Promise((r) => setImmediate(r));

describe('OpEventFeed', () => {
  it('starts its cursor at the table head: earlier rows are never sent', async () => {
    const t = fakeTable([1, 2, 3]);
    const sent: string[] = [];
    const feed = new OpEventFeed(t.db, (f) => sent.push(f.seq));
    await feed.onListening();
    expect(feed.getCursor()).toBe('3');
    expect(sent).toEqual([]);
    feed.stop();
  });

  it('publishes each new row once, in order, however many notifications arrive', async () => {
    const t = fakeTable([1]);
    const sent: string[] = [];
    const feed = new OpEventFeed(t.db, (f) => sent.push(f.seq));
    await feed.onListening();
    t.add(2);
    t.add(3);
    feed.onNotification();
    feed.onNotification();
    feed.onNotification();
    await flush();
    await flush();
    expect(sent).toEqual(['2', '3']);
    feed.stop();
  });

  it('a reconnect reads what committed while the connection was down', async () => {
    const t = fakeTable([]);
    const sent: string[] = [];
    const feed = new OpEventFeed(t.db, (f) => sent.push(f.seq));
    await feed.onListening();
    t.add(1);
    t.add(2); // no notification reaches the feed
    await feed.onListening(); // the listener is back
    expect(sent).toEqual(['1', '2']);
    await feed.onListening();
    expect(sent).toEqual(['1', '2']);
    feed.stop();
  });

  it('drains a backlog longer than one batch', async () => {
    const t = fakeTable([]);
    const sent: string[] = [];
    const feed = new OpEventFeed(t.db, (f) => sent.push(f.seq));
    await feed.onListening();
    const n = OP_EVENT_FEED_CONFIG.batchSize * 2 + 5;
    for (let i = 1; i <= n; i++) t.add(i);
    await feed.onListening();
    expect(sent).toHaveLength(n);
    expect(sent[0]).toBe('1');
    expect(sent[n - 1]).toBe(String(n));
    feed.stop();
  });

  it('a failed read leaves the cursor, and the next read delivers without a duplicate', async () => {
    const t = fakeTable([]);
    const sent: string[] = [];
    const feed = new OpEventFeed(t.db, (f) => sent.push(f.seq));
    await feed.onListening();
    t.add(1);
    t.failNext.value = true;
    feed.onNotification();
    await flush();
    expect(sent).toEqual([]);
    expect(feed.getCursor()).toBe('0');
    feed.onNotification();
    await flush();
    expect(sent).toEqual(['1']);
    feed.stop();
  });

  it('a row that is not a valid frame is skipped without wedging the rows behind it', async () => {
    const t = fakeTable([]);
    const sent: string[] = [];
    const feed = new OpEventFeed(t.db, (f) => sent.push(f.seq));
    await feed.onListening();
    t.rows.push({ ...row(1), op_id: '' });
    t.add(2);
    await feed.onListening();
    expect(sent).toEqual(['2']);
    expect(feed.getCursor()).toBe('2');
    feed.stop();
  });

  it('reads nothing once stopped, and resumes from the same cursor', async () => {
    const t = fakeTable([]);
    const sent: string[] = [];
    const feed = new OpEventFeed(t.db, (f) => sent.push(f.seq));
    await feed.onListening();
    feed.stop();
    t.add(1);
    feed.onNotification();
    await flush();
    expect(sent).toEqual([]);
    await feed.onListening();
    expect(sent).toEqual(['1']);
    feed.stop();
  });
});
