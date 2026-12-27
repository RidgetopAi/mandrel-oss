import { sseOpFrameSchema } from '@mandrel/contracts';
import type { SseOpFrame } from '@mandrel/contracts';
import { logger } from '../config/logger';
import { OP_EVENT_FEED_CONFIG } from '../config/opEventFeed';
import {
  readOpEventHead,
  readOpEventsAfter,
  type OpEventFeedQueryable,
  type OpEventFeedRow,
} from '../repos/opEventFeedRepo';

/**
 * Op-event feed: turns each committed `op_events` row into one `op` frame.
 *
 * The notification (see migration 135) only says "there is something after your cursor"; the
 * row itself is always read from the table. So a notification that is lost, late or
 * coalesced with others costs a delay, never an event: the feed reads after its cursor on
 * every notification, on every (re)connect of the LISTEN connection, and on a timer.
 *
 * The cursor is the highest `seq` handed to the publisher. It starts at the table's head when
 * the feed first starts (rows committed earlier are history, not news) and advances only
 * AFTER a row has been published, one row at a time, so a failure part-way through a batch
 * re-reads the unpublished rest and a row is never published twice.
 *
 * Order: writers take a commit-order advisory lock (mcp-server repos/opEventsRepo.ts), so
 * rows become visible in `seq` order and reading `seq > cursor` cannot skip one.
 */
export class OpEventFeed {
  private cursor?: string;
  private draining = false;
  private rerun = false;
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private readonly db: OpEventFeedQueryable,
    private readonly publish: (frame: SseOpFrame) => void,
  ) {}

  /**
   * The LISTEN connection is (re)established and listening. The first call fixes the cursor
   * at the table's head; every call then reads whatever committed since the cursor, which
   * covers the time the connection was down.
   */
  async onListening(): Promise<void> {
    this.stopped = false;
    if (this.cursor === undefined) {
      this.cursor = await readOpEventHead(this.db);
      this.startTimer();
    }
    await this.drain();
  }

  /** A notification arrived on the op-events channel. */
  onNotification(): void {
    if (this.cursor === undefined) return;
    void this.drain();
  }

  /** Stop reading. A later onListening() resumes from the same cursor. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Current cursor (decimal string), or undefined before the first onListening(). */
  getCursor(): string | undefined {
    return this.cursor;
  }

  private startTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.drain(), OP_EVENT_FEED_CONFIG.catchUpIntervalMs);
    this.timer.unref();
  }

  /** One drain at a time; a request that arrives mid-drain makes the running one read again. */
  private async drain(): Promise<void> {
    if (this.cursor === undefined || this.stopped) return;
    if (this.draining) {
      this.rerun = true;
      return;
    }
    this.draining = true;
    try {
      do {
        this.rerun = false;
        await this.readAndPublish();
      } while (this.rerun && !this.stopped);
    } catch (error) {
      logger.warn('Op event feed: read failed; the next notification, reconnect or timer retries', {
        cursor: this.cursor,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    } finally {
      this.draining = false;
    }
  }

  private async readAndPublish(): Promise<void> {
    for (;;) {
      const rows = await readOpEventsAfter(this.db, this.cursor as string, OP_EVENT_FEED_CONFIG.batchSize);
      for (const row of rows) {
        this.publishRow(row);
        this.cursor = row.seq;
      }
      if (rows.length < OP_EVENT_FEED_CONFIG.batchSize || this.stopped) return;
    }
  }

  private publishRow(row: OpEventFeedRow): void {
    const frame = opEventRowToFrame(row);
    if (frame) this.publish(frame);
  }
}

/**
 * One `op_events` row as an `op` frame, or null when the row is not a valid frame (logged).
 * Shared by the live feed and the replay, so both say exactly the same thing about a row.
 */
export function opEventRowToFrame(row: OpEventFeedRow): SseOpFrame | null {
  const parsed = sseOpFrameSchema.safeParse({
    seq: row.seq,
    opId: row.op_id,
    targetType: row.target_type,
    targetId: row.target_id,
    projectId: row.project_id,
    at: row.occurred_at.toISOString(),
  });
  if (!parsed.success) {
    // A row that is not a frame must not wedge every row behind it.
    logger.error('Op event feed: row is not a valid frame; skipped', { seq: row.seq });
    return null;
  }
  return parsed.data;
}
