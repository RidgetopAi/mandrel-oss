/**
 * connectionPresenceRepo — DB-free SQL pin plus the service's decisions over a mocked pool and a
 * mocked endSession. The repo functions run on a recording Queryable; SQL text (whitespace runs
 * collapsed) and parameters are asserted against committed literals.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Queryable } from '../infra/db/unitOfWork.js';

const { poolQuery, endSession } = vi.hoisted(() => ({ poolQuery: vi.fn(), endSession: vi.fn() }));

vi.mock('../config/database.js', () => ({ db: { query: poolQuery } }));
vi.mock('../services/session/domain/lifecycle/SessionLifecycleService.js', () => ({
  SessionLifecycleService: { endSession },
}));

import { readSessionCloseRow, readConnectedIdleSessions } from '../repos/connectionPresenceRepo.js';
import { closeConnection, sweepConnectedIdle, resetConnectionPresenceForTests } from '../services/session/connectionPresence.js';
import { SESSION_CONFIG } from '../config/sessionConfig.js';

interface Recorded { text: string; values: unknown[] | undefined }

function recorder(rows: unknown[]): { q: Queryable; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const q = {
    query: async (text: string, values?: unknown[]) => {
      calls.push({ text: String(text).replace(/\s+/g, ' ').trim(), values });
      return { rows, rowCount: rows.length };
    },
  } as unknown as Queryable;
  return { q, calls };
}

describe('connectionPresenceRepo — SQL pin', () => {
  it('readSessionCloseRow sends the id-keyed SELECT and returns the rows', async () => {
    const rows = [{ creation_reason: 'connect', ended_at: null }];
    const { q, calls } = recorder(rows);
    expect(await readSessionCloseRow(q, 'SID-1')).toBe(rows);
    expect(calls).toEqual([
      { text: 'SELECT creation_reason, ended_at FROM sessions WHERE id = $1', values: ['SID-1'] },
    ]);
  });

  it('readConnectedIdleSessions sends the presence-only idle SELECT and returns the rows', async () => {
    const rows = [{ id: 'SID-1' }];
    const { q, calls } = recorder(rows);
    expect(await readConnectedIdleSessions(q, '1800')).toBe(rows);
    expect(calls).toEqual([
      {
        text:
          "SELECT s.id FROM sessions s WHERE s.ended_at IS NULL AND s.creation_reason = 'connect' " +
          'AND COALESCE(s.activity_count, 0) = 0 ' +
          'AND NOT EXISTS (SELECT 1 FROM contexts c WHERE c.session_id = s.id) ' +
          'AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.session_id = s.id) ' +
          'AND NOT EXISTS (SELECT 1 FROM technical_decisions d WHERE d.session_id = s.id) ' +
          'AND GREATEST(s.started_at, s.last_activity_at, s.last_heartbeat_at) ' +
          "< now() - ($1 || ' seconds')::interval",
        values: ['1800'],
      },
    ]);
  });
});

describe('connectionPresence service over the repo', () => {
  beforeEach(() => {
    poolQuery.mockReset();
    endSession.mockReset();
    resetConnectionPresenceForTests();
  });

  it('closeConnection returns kept-held-elsewhere without reading', async () => {
    expect(await closeConnection('SID-1', true)).toBe('kept-held-elsewhere');
    expect(poolQuery).not.toHaveBeenCalled();
  });

  it('closeConnection is already-gone for zero rows and for an ended row', async () => {
    poolQuery.mockResolvedValueOnce({ rows: [] });
    expect(await closeConnection('SID-1', false)).toBe('already-gone');
    poolQuery.mockResolvedValueOnce({ rows: [{ creation_reason: 'connect', ended_at: new Date(0) }] });
    expect(await closeConnection('SID-1', false)).toBe('already-gone');
    expect(endSession).not.toHaveBeenCalled();
  });

  it('closeConnection keeps a non-connect session', async () => {
    poolQuery.mockResolvedValueOnce({ rows: [{ creation_reason: 'explicit', ended_at: null }] });
    expect(await closeConnection('SID-1', false)).toBe('kept-not-connect-session');
    expect(endSession).not.toHaveBeenCalled();
  });

  it('closeConnection ends an open connect session', async () => {
    poolQuery.mockResolvedValueOnce({ rows: [{ creation_reason: 'connect', ended_at: null }] });
    endSession.mockResolvedValue({});
    expect(await closeConnection('SID-1', false)).toBe('ended');
    expect(endSession).toHaveBeenCalledWith('SID-1');
  });

  it('sweepConnectedIdle passes the idle seconds as a string and ends every returned id in order', async () => {
    poolQuery.mockResolvedValueOnce({ rows: [{ id: 'SID-1' }, { id: 'SID-2' }] });
    endSession.mockResolvedValue({});
    expect(await sweepConnectedIdle()).toEqual(['SID-1', 'SID-2']);
    expect(poolQuery.mock.calls[0][1]).toEqual([String(SESSION_CONFIG.connectedIdleEndSec)]);
    expect(endSession.mock.calls.map((c) => c[0])).toEqual(['SID-1', 'SID-2']);
  });
});
