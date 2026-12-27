import { EventEmitter } from 'events';

/** One parsed SSE frame. */
export interface RecordedFrame {
  id?: string;
  event?: string;
  data?: string;
}

export interface RecordingClient {
  /** Every complete frame written to this client so far (the retry hint is not a frame). */
  frames(): RecordedFrame[];
  /** Frames with the given event name. */
  framesNamed(event: string): RecordedFrame[];
  /** Disconnect: fires the request's 'close' so the service forgets the client. */
  close(): void;
}

/**
 * Connect a recording client to an SseService the way the route does: the request carries the
 * authorization the middleware resolved (`null` = admin, a Set = those projects only).
 * Not a test file (no ".test.ts" suffix) — jest's testMatch never runs it as a suite.
 */
export function connectRecordingClient(
  sseService: { handleSubscribe(req: unknown, res: unknown): void },
  opts: {
    userId: string;
    authorizedProjectIds: Set<string> | null;
    entities?: string;
    /** The `lastEventId` query value, passed through verbatim (any type, as Express would parse it). */
    lastEventId?: unknown;
    /** The `Last-Event-ID` request header. */
    lastEventIdHeader?: string;
  },
): RecordingClient {
  let raw = '';
  const req = Object.assign(new EventEmitter(), {
    query: {
      ...(opts.entities ? { entities: opts.entities } : {}),
      ...(opts.lastEventId !== undefined ? { lastEventId: opts.lastEventId } : {}),
    },
    headers: opts.lastEventIdHeader !== undefined ? { 'last-event-id': opts.lastEventIdHeader } : {},
    user: { id: opts.userId },
    sseAuthorizedProjectIds: opts.authorizedProjectIds,
  });
  const res = {
    setHeader: () => undefined,
    flushHeaders: () => undefined,
    write: (chunk: string) => {
      raw += chunk;
      return true;
    },
    end: () => undefined,
    writableEnded: false,
    status: () => res,
    send: () => undefined,
  };
  sseService.handleSubscribe(req, res);

  const frames = (): RecordedFrame[] =>
    raw
      .split('\n\n')
      .slice(0, -1)
      .map((block) => {
        const f: RecordedFrame = {};
        for (const line of block.split('\n')) {
          if (line.startsWith('id: ')) f.id = line.slice(4);
          else if (line.startsWith('event: ')) f.event = line.slice(7);
          else if (line.startsWith('data: ')) f.data = line.slice(6);
        }
        return f;
      })
      .filter((f) => f.event !== undefined);

  return {
    frames,
    framesNamed: (event) => frames().filter((f) => f.event === event),
    close: () => {
      req.emit('close');
    },
  };
}
