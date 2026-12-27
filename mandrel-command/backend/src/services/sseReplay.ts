import type { SseOpFrame } from '@mandrel/contracts';
import { OP_EVENT_FEED_CONFIG } from '../config/opEventFeed';
import { readOpEventHead, readOpEventsAfter, type OpEventFeedQueryable } from '../repos/opEventFeedRepo';
import { opEventRowToFrame } from './opEventFeed';

/** The largest value an int8 `seq` can hold; a cursor beyond it can never name a row. */
const INT8_MAX = 9223372036854775807n;

/**
 * A reconnecting client's cursor: the query's `lastEventId`, or the `Last-Event-ID` header when
 * the query carries none. Returns the cursor as a canonical decimal string, or null when there
 * is none or it is not a non-negative decimal int8 (then the stream opens as it always did).
 * A query value that is present but invalid does NOT fall back to the header.
 */
export function parseReplayCursor(query: unknown, headers: unknown): string | null {
  const fromQuery = (query as Record<string, unknown> | undefined)?.lastEventId;
  const raw = fromQuery !== undefined ? fromQuery : (headers as Record<string, unknown> | undefined)?.['last-event-id'];
  if (typeof raw !== 'string' || !/^(0|[1-9][0-9]*)$/.test(raw)) return null;
  return BigInt(raw) > INT8_MAX ? null : raw;
}

/** What one replay read found. `frames` is empty whenever `complete` is false. */
export interface ReplayPlan {
  complete: boolean;
  frames: SseOpFrame[];
}

/**
 * Read the rows after `cursor` for a replay. Incomplete (and no frames) when the cursor is
 * above the table's head — the table was rebuilt, the client's numbering is from another
 * life — or when more than the configured cap of rows lie after it. Authorization is NOT
 * applied here: the caller filters each frame with the live-frame predicate.
 */
export async function readReplayPlan(db: OpEventFeedQueryable, cursor: string): Promise<ReplayPlan> {
  const head = await readOpEventHead(db);
  if (BigInt(cursor) > BigInt(head)) return { complete: false, frames: [] };

  const cap = OP_EVENT_FEED_CONFIG.replayMaxRows;
  const rows = await readOpEventsAfter(db, cursor, cap + 1);
  if (rows.length > cap) return { complete: false, frames: [] };

  const frames: SseOpFrame[] = [];
  for (const row of rows) {
    const frame = opEventRowToFrame(row);
    if (frame) frames.push(frame);
  }
  return { complete: true, frames };
}
