/**
 * opEventFeed (Command backend) — the named home for the op-event feed's tunables.
 *
 * Constants, not environment: the feed reads no env name of its own.
 */
export const OP_EVENT_FEED_CONFIG = {
  /** Most `op_events` rows one read returns; a longer backlog is drained batch after batch. */
  batchSize: 200,
  /**
   * How often the feed reads after its cursor with no notification, so a lost notification
   * (a connection that dropped silently, a coalesced NOTIFY) costs at most this delay.
   */
  catchUpIntervalMs: 15_000,
  /**
   * Most `op_events` rows a reconnecting client's replay may cover. When more rows than this
   * lie after its cursor nothing is replayed and the replay frame says `complete: false`, so
   * the client refetches instead of the server streaming an unbounded backlog.
   */
  replayMaxRows: 1_000,
} as const;
