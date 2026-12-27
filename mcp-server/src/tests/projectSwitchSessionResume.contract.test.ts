/**
 * Project-switch session resume — contract test.
 *
 * THE BUG (Amp fix list item 9): a connection that moves project A → B leaves its A session
 * open, and moving back to A started ANOTHER new A session instead of resuming the open one.
 *
 * Drives the REAL action gate (routes/index.resolveOrCreateSession) and the REAL
 * projectHandler.switchProject against REAL Postgres, one connection (one X-Connection-ID):
 *   write in A (S1) → switch to B, write (S2) → switch back to A, write ⇒ S1, and the
 *   connection owns exactly ONE open session per project.
 * Also: a BOUND connection (X-Mandrel-Project) is exactly as an earlier change left it, and an ENDED
 * session is never reopened by a switch-back.
 */
import { describe, test, expect, afterAll, beforeAll, afterEach } from 'vitest';
import { db } from '../config/database.js';
import { SESSION_CONFIG } from '../config/sessionConfig.js';
import { ActiveSessionStore } from '../services/session/state/ActiveSessionStore.js';
import { runWithProjectScope } from '../services/effectiveProjectScope.js';
import { resolveOrCreateSession } from '../routes/index.js';
import { projectHandler } from '../handlers/project.js';
import { ensureTestPrincipal, principalCtx } from './helpers/principalCtx.js';

const STAMP = Date.now();
let pidA: string;
let pidB: string;
const actors: string[] = [];
const savedMode = SESSION_CONFIG.resolverMode;

afterEach(() => {
  SESSION_CONFIG.resolverMode = savedMode;
  ActiveSessionStore.clearAll();
});

beforeAll(async () => {
  await ensureTestPrincipal();
  pidA = (await db.query(`INSERT INTO projects (name) VALUES ($1) RETURNING id`, [`QA-Switch-A-${STAMP}`])).rows[0].id;
  pidB = (await db.query(`INSERT INTO projects (name) VALUES ($1) RETURNING id`, [`QA-Switch-B-${STAMP}`])).rows[0].id;
});

afterAll(async () => {
  await db.query('DELETE FROM analytics_events WHERE session_id IN (SELECT id FROM sessions WHERE project_id = ANY($1::uuid[]))', [[pidA, pidB]]);
  await db.query('DELETE FROM sessions WHERE project_id = ANY($1::uuid[])', [[pidA, pidB]]);
  await db.query('DELETE FROM projects WHERE id = ANY($1::uuid[])', [[pidA, pidB]]);
});

/** One tool call on connection `conn`: (optionally switch project, then) pass the action gate. */
async function call(actor: string, conn: string, opts: { switchTo?: string; binding?: string } = {}): Promise<string> {
  // A request builds one CallContext per tool call (it memoises its scope answer), so the
  // switch and the gate each run under their own.
  const scoped = <T>(fn: () => Promise<T>) =>
    runWithProjectScope(
      { connectionId: conn, actor, projectBinding: opts.binding, declaredConnectionId: conn, call: principalCtx(conn, actor).call },
      fn
    );
  if (opts.switchTo) await scoped(() => projectHandler.switchProject(opts.switchTo!, conn));
  return scoped(() => resolveOrCreateSession('context_store', conn, actor, 'automatic-write'));
}

/** The write the gate's session receives — gives the session content, as a real tool call would. */
async function write(sid: string, pid: string): Promise<string> {
  await db.query(
    `INSERT INTO contexts (project_id, session_id, context_type, content) VALUES ($1, $2, 'note', 'switch write')`,
    [pid, sid]
  );
  return sid;
}

const openIn = async (actor: string, pid: string) =>
  (await db.query(
    `SELECT id FROM sessions WHERE actor=$1 AND project_id=$2 AND ended_at IS NULL`, [actor, pid]
  )).rows.map((r) => r.id as string);
const projectOf = async (sid: string) =>
  (await db.query('SELECT project_id FROM sessions WHERE id=$1', [sid])).rows[0]?.project_id;

describe.each(['legacy', 'actor', 'connection'] as const)('unbound connection switching A→B→A, mode %s', (mode) => {
  test('switch-back resumes the still-open A session; exactly one open session per project', async () => {
    SESSION_CONFIG.resolverMode = mode;
    const actor = `switch-${mode}-${STAMP}`;
    const conn = `sw-${mode}-${STAMP}`;
    actors.push(actor);

    const s1 = await write(await call(actor, conn, { switchTo: pidA }), pidA);
    expect(await projectOf(s1)).toBe(pidA);

    const s2 = await write(await call(actor, conn, { switchTo: pidB }), pidB);
    expect(s2).not.toBe(s1);
    expect(await projectOf(s2)).toBe(pidB);
    // the A session was left alone — still open, still in A
    expect(await projectOf(s1)).toBe(pidA);
    expect(await openIn(actor, pidA)).toEqual([s1]);

    const back = await write(await call(actor, conn, { switchTo: pidA }), pidA);
    expect(back).toBe(s1);
    expect(await openIn(actor, pidA)).toEqual([s1]);
    expect(await openIn(actor, pidB)).toEqual([s2]);

    // and B again resumes S2 (round trip leaks nothing)
    expect(await call(actor, conn, { switchTo: pidB })).toBe(s2);
    expect(await openIn(actor, pidB)).toEqual([s2]);
  });

  test('an ENDED session is never reopened by switching back', async () => {
    SESSION_CONFIG.resolverMode = mode;
    const actor = `ended-${mode}-${STAMP}`;
    const conn = `en-${mode}-${STAMP}`;
    const s1 = await write(await call(actor, conn, { switchTo: pidA }), pidA);
    await write(await call(actor, conn, { switchTo: pidB }), pidB);
    await db.query(`UPDATE sessions SET ended_at = now(), status = 'inactive' WHERE id = $1`, [s1]);
    const back = await call(actor, conn, { switchTo: pidA });
    expect(back).not.toBe(s1);
    expect(await projectOf(back)).toBe(pidA);
    const row = (await db.query('SELECT ended_at FROM sessions WHERE id=$1', [s1])).rows[0];
    expect(row.ended_at).not.toBeNull();
  });
});

describe.each(['actor', 'connection'] as const)('bound connection (X-Mandrel-Project), mode %s', (mode) => {
  test('stays in its bound project and resumes that one session', async () => {
    SESSION_CONFIG.resolverMode = mode;
    const actor = `bound-sw-${mode}-${STAMP}`;
    const conn = `bs-${mode}-${STAMP}`;
    const s1 = await call(actor, conn, { binding: pidA });
    expect(await projectOf(s1)).toBe(pidA);
    ActiveSessionStore.clearAll();
    expect(await call(actor, conn, { binding: pidA })).toBe(s1);
    expect(await openIn(actor, pidA)).toEqual([s1]);
    expect(await openIn(actor, pidB)).toEqual([]);
  });
});

describe('a session with NO content follows the switch (an earlier change re-pin kept; no empty leak)', () => {
  test('connect-then-switch leaves one session, in the new project', async () => {
    SESSION_CONFIG.resolverMode = 'actor';
    const actor = `pristine-${STAMP}`;
    const conn = `pr-${STAMP}`;
    const s1 = await call(actor, conn, { switchTo: pidA }); // no write
    const again = await call(actor, conn, { switchTo: pidB });
    expect(again).toBe(s1);
    expect(await projectOf(s1)).toBe(pidB);
    expect(await openIn(actor, pidA)).toEqual([]);
  });
});
