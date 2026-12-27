import { Client } from 'pg';
import config from '../config/environment';
import { logger } from '../config/logger';
import { sseService } from './sse';
import { DB_EVENTS_RECONNECT_CONFIG } from '../config/dbEvents';
import { OP_EVENTS_NOTIFY_CHANNEL } from '@mandrel/contracts';
import { listenOpEventsChannel } from '../repos/opEventFeedRepo';

/** What DbEvents needs from the op-event feed (see services/opEventFeed.ts). */
export interface OpEventFeedHooks {
  onListening(): Promise<void>;
  onNotification(): void;
  stop(): void;
}

/**
 * Database Events Listener Service
 * 
 * Listens to PostgreSQL NOTIFY events from database triggers and broadcasts
 * them to connected SSE clients via the SSE Service Hub.
 * 
 * Features:
 * - Dedicated PostgreSQL client for LISTEN
 * - Auto-reconnection on error with exponential backoff
 * - Parse NOTIFY payloads and broadcast to SSE clients
 * - Graceful shutdown support
 */
class DbEvents {
  private client?: Client;
  private reconnectTimeout?: NodeJS.Timeout;
  private reconnectAttempts = 0;
  private isShuttingDown = false;
  private feed?: OpEventFeedHooks;

  /** Also LISTEN on the op-events channel and hand it to `feed`. Call before start(). */
  attachFeed(feed: OpEventFeedHooks): void {
    this.feed = feed;
  }

  /**
   * Start the database events listener
   * Connects to PostgreSQL and listens to the aidis_changes channel
   */
  async start(): Promise<void> {
    if (this.isShuttingDown) {
      logger.warn('DB Events Listener: Cannot start during shutdown');
      return;
    }

    // Reset shutdown flag for reconnections
    this.isShuttingDown = false;

    try {
      // Create dedicated PostgreSQL client
      this.client = new Client({
        user: config.database.user,
        host: config.database.host,
        database: config.database.database,
        password: config.database.password,
        port: config.database.port,
        application_name: 'aidis-db-events',
      });

      // Handle notification events (register BEFORE connect to avoid race)
      this.client.on('notification', (msg) => {
        if (msg.channel === OP_EVENTS_NOTIFY_CHANNEL) {
          this.feed?.onNotification();
          return;
        }
        try {
          if (!msg.payload) {
            logger.warn('DB Events: Received notification without payload', {
              channel: msg.channel
            });
            return;
          }

          const evt = JSON.parse(msg.payload);
          logger.debug('DB Events: Received notification', { 
            channel: msg.channel,
            event: evt 
          });
          
          // Broadcast to all connected SSE clients
          sseService.broadcastDbEvent(evt);
        } catch (error) {
          logger.warn('DB Events: Invalid NOTIFY payload', { 
            channel: msg.channel,
            payload: msg.payload,
            error: error instanceof Error ? error.message : 'Unknown error'
          });
        }
      });

      // Add notice listener for debugging
      this.client.on('notice', (n) => logger.warn('PG notice', { 
        severity: n.severity, 
        message: n.message 
      }));

      // Register lifecycle handlers BEFORE connect: an 'error' emitted with no listener
      // would be an unhandled exception. Each handler is bound to ITS client so a late
      // event from a replaced connection cannot trigger a spurious reconnect.
      const client = this.client;
      client.on('error', (err) => {
        if (this.isStale(client)) return;
        logger.error('DB Events: LISTEN error - will reconnect', {
          error: err.message,
          stack: err.stack
        });
        // Order matters: schedule first, then tear the dead client down WITHOUT touching
        // isShuttingDown (that flag belongs to stop() alone — an earlier change regression).
        this.scheduleReconnect();
        void this.closeClient();
      });

      client.on('end', () => {
        if (this.isShuttingDown || this.isStale(client)) return;
        logger.warn('DB Events: Connection ended unexpectedly - will reconnect');
        this.scheduleReconnect();
        void this.closeClient();
      });

      await this.client.connect();
      await this.client.query("SET application_name TO 'aidis-db-events'");
      await this.client.query('UNLISTEN *');
      await this.client.query('LISTEN aidis_changes');
      if (this.feed) await listenOpEventsChannel(this.client);
      
      // Verify LISTEN is active
      const { rows } = await this.client.query('SELECT array_agg(pg_listening_channels) as channels FROM pg_listening_channels()');
      
      // Reset reconnect attempts on successful connection
      this.reconnectAttempts = 0;

      if (this.feed) {
        // Listening now, so nothing committed from here on is missed; this read covers the gap.
        await this.feed.onListening().catch((error) => {
          logger.warn('DB Events: op-event catch-up failed', {
            error: error instanceof Error ? error.message : 'Unknown error',
          });
        });
      }

      logger.info('DB Events Listener started', { 
        channel: 'aidis_changes',
        database: config.database.database,
        host: config.database.host,
        channels: rows[0]?.channels || []
      });

    } catch (error) {
      logger.error('DB Events: Failed to start listener', { 
        error: error instanceof Error ? error.message : 'Unknown error',
        stack: error instanceof Error ? error.stack : undefined
      });
      void this.closeClient();
      this.scheduleReconnect();
    }
  }

  /** True when `client` has been replaced by a newer connection. */
  private isStale(client: Client): boolean {
    return this.client !== undefined && this.client !== client;
  }

  /**
   * Tear down the current client WITHOUT marking the service as shutting down, so the
   * reconnect path stays alive. Only stop() (the real shutdown) sets isShuttingDown.
   */
  private async closeClient(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    if (!client) return;
    try {
      await client.end();
    } catch (error) {
      logger.debug('DB Events: Error closing dead client', {
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Schedule reconnection with exponential backoff
   */
  private scheduleReconnect(): void {
    // One pending reconnect at a time: error and end both fire for one lost connection.
    if (this.isShuttingDown || this.reconnectTimeout) {
      return;
    }

    // Exponential backoff from DB_EVENTS_RECONNECT_CONFIG (defaults 2s, 4s, 8s, 16s, 30s max)
    const delay = Math.min(
      DB_EVENTS_RECONNECT_CONFIG.baseDelayMs * Math.pow(2, this.reconnectAttempts),
      DB_EVENTS_RECONNECT_CONFIG.maxDelayMs
    );

    this.reconnectAttempts++;

    logger.info('DB Events: Scheduling reconnect', { 
      attempt: this.reconnectAttempts,
      delayMs: delay 
    });

    this.reconnectTimeout = setTimeout(() => {
      this.reconnectTimeout = undefined;
      this.start().catch((error) => {
        logger.error('DB Events: Reconnect failed', { 
          error: error instanceof Error ? error.message : 'Unknown error'
        });
      });
    }, delay);
  }

  /**
   * Stop the database events listener
   * Gracefully closes the connection and clears reconnect timers
   */
  async stop(): Promise<void> {
    this.isShuttingDown = true;
    this.feed?.stop();

    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = undefined;
    }

    try {
      if (this.client) {
        await this.client.end();
        this.client = undefined;
        logger.info('DB Events Listener stopped');
      }
    } catch (error) {
      logger.error('DB Events: Error during shutdown', { 
        error: error instanceof Error ? error.message : 'Unknown error'
      });
    }
  }

  /**
   * Get status of the DB Events Listener
   */
  getStatus(): { connected: boolean; reconnectAttempts: number } {
    return {
      connected: !!(this.client && !(this.client as any).ended),
      reconnectAttempts: this.reconnectAttempts
    };
  }
}

export const dbEvents = new DbEvents();
export { DbEvents };