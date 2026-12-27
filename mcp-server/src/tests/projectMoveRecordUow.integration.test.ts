/**
 * project_move_record on the unit of work, driven through routeExecutor with a CallContext against the run database.
 *
 *   1. Moving a context, a decision and a task each writes EXACTLY ONE op_events row (op_id project_move_record,
 *      target_type the record type, target_id the record, project_id the DESTINATION, data.fromProjectId the source,
 *      data.satellites and data.edgesTouched numbers), and the record, its follower row and its edges follow.
 *   2. A move to the project the record is already in changes nothing, writes no event and gives today's response.
 *   3. A forced op_events append failure leaves the record, every follower row and every links row in the source
 *      project exactly as before the call.
 *   4. The pool-inside-unit-of-work count for a call is 0, and the statement timeline of a call holds the unit's one
 *      BEGIN and one COMMIT; the move's own statements (moveRecordSteps) issue none.
 *   5. A call with no CallContext still moves the record, writes no event and moves the without-call counter by 1.
 *
 * Env is set with vi.stubEnv and restored with vi.unstubAllEnvs in afterAll inside a finally.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Pool } from 'pg';
import { randomUUID } from 'node:crypto';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import { testCallContext } from './helpers/testCallContext.js';
import type { Principal } from '../identity/resolvePrincipal.js';
import type { RouteContext } from '../routes/index.js';

vi.unmock('crypto');
vi.unmock('node:crypto');
vi.mock('../services/embedding.js', async () => {
  const { embedDim } = await import('./helpers/embedGeometry.js');
  return {
    embeddingService: {
      generateEmbedding: vi.fn(async () => ({
        embedding: new Array(embedDim()).fill(0.01),
        dimensions: embedDim(),
        model: 'stub-local',
      })),
    },
  };
});

/** The repo's append, passed through unless `fail.on` is set. */
const fail = vi.hoisted(() => ({ on: false }));
vi.mock('../repos/opEventsRepo.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../repos/opEventsRepo.js')>();
  return {
    ...real,
    append: vi.fn(async (...args: Parameters<typeof real.append>) => {
      if (fail.on) throw new Error('stub append failure');
      return real.append(...args);
    }),
  };
});

const SCRATCH = requireScratchDb('PMR');
const PRINCIPAL_ID = randomUUID();
const marker = `pmr-${randomUUID().slice(0, 8)}`;
const PNAMES = [`${marker}-src`, `${marker}-dst`];
const ACTOR = 'pmr-actor';
const CONN = 'c1';
const principal: Principal = { status: 'resolved', id: PRINCIPAL_ID, kind: 'human', handle: 'pmr-a', role: 'admin' };
type RecordType = 'context' | 'decision' | 'task';
const TYPES: RecordType[] = ['context', 'decision', 'task'];
const TABLE: Record<RecordType, string> = { context: 'contexts', decision: 'technical_decisions', task: 'tasks' };
const FOLLOWER: Record<RecordType, string> = { context: 'branch_memberships', decision: 'decision_outcomes', task: 'task_attachments' };
const FOLLOWER_KEY: Record<RecordType, string> = { context: 'record_id', decision: 'decision_id', task: 'task_id' };

let pool: Pool;
let src: string;
let dst: string;
let routes: typeof import('../routes/index.js');
let reproject: typeof import('../services/reproject.js');
let guard: typeof import('../infra/db/poolScopeGuard.js');
let appDb: { end: () => Promise<void> };
const seeded: Record<RecordType, { id: string; otherInSrc: string; otherInDst: string }> = {} as never;

const ctx = (): RouteContext => ({
  connectionId: CONN,
  declaredConnectionId: CONN,
  identified: true,
  actor: ACTOR,
  call: testCallContext({ actor: ACTOR, declared: { connectionId: CONN } }, principal),
});
const noCallCtx = (): RouteContext => ({ connectionId: CONN, declaredConnectionId: CONN, identified: true, actor: ACTOR });
const move = (type: RecordType, to: string, c: RouteContext = ctx(), id: string = seeded[type].id) =>
  routes.routeExecutor('project_move_record', { recordType: type, recordId: id, toProject: to }, c) as Promise<{
    isError?: boolean;
    content: Array<{ text: string }>;
    structuredContent?: any;
  }>;
const textOf = (r: { content: Array<{ text: string }> }) => r.content.map((c) => c.text).join('\n');
const events = async (...ids: string[]) =>
  (await pool.query(`SELECT * FROM op_events WHERE op_id = 'project_move_record' AND target_id = ANY($1) ORDER BY seq`, [ids])).rows;
const recordProject = async (type: RecordType, id: string) =>
  (await pool.query(`SELECT project_id FROM ${TABLE[type]} WHERE id = $1`, [id])).rows[0].project_id as string;

/** Everything a move can touch for one record, as stored: the row, its followers and every links row at it. */
async function snapshot(type: RecordType) {
  const { id } = seeded[type];
  const rec = (await pool.query(`SELECT row_to_json(t)::text AS j FROM ${TABLE[type]} t WHERE id = $1`, [id])).rows;
  const followers = (await pool.query(`SELECT row_to_json(t)::text AS j FROM ${FOLLOWER[type]} t WHERE ${FOLLOWER_KEY[type]} = $1 ORDER BY 1`, [id])).rows;
  const links = (await pool.query(`SELECT row_to_json(l)::text AS j FROM links l WHERE from_id = $1 OR to_id = $1 ORDER BY id`, [id])).rows;
  return { rec, followers, links };
}

async function insertRecord(type: RecordType, project: string, label: string): Promise<string> {
  const id = randomUUID();
  if (type === 'context') {
    await pool.query(`INSERT INTO contexts (id, project_id, context_type, content) VALUES ($1,$2,'note',$3)`, [id, project, label]);
  } else if (type === 'decision') {
    await pool.query(
      `INSERT INTO technical_decisions (id, project_id, decision_type, title, description, rationale) VALUES ($1,$2,'process',$3,'d','r')`,
      [id, project, label]
    );
  } else {
    await pool.query(`INSERT INTO tasks (id, project_id, title) VALUES ($1,$2,$3)`, [id, project, label]);
  }
  return id;
}

async function seed(type: RecordType): Promise<void> {
  const id = await insertRecord(type, src, `${marker}-${type}`);
  const otherInSrc = await insertRecord(type, src, `${marker}-${type}-other-src`);
  const otherInDst = await insertRecord(type, dst, `${marker}-${type}-other-dst`);
  if (type === 'context') {
    await pool.query(
      `INSERT INTO branch_memberships (record_id, record_type, spine_id, spine_type, attached_to_id, attached_to_type, source, project_id)
       VALUES ($1,'context',$2,'context',$2,'context','recorded',$3)`,
      [id, otherInSrc, src]
    );
  } else if (type === 'decision') {
    await pool.query(`INSERT INTO decision_outcomes (decision_id, project_id, outcome_type) VALUES ($1,$2,'performance')`, [id, src]);
  } else {
    await pool.query(
      `INSERT INTO task_attachments (task_id, project_id, kind, filename, mime, byte_size, data, created_by)
       VALUES ($1,$2,'before','b.png','image/png',4,'\\x89504e47'::bytea,'pmr')`,
      [id, src]
    );
  }
  // One edge to a record that stays in the source (stays stamped, marked cross-project after the move) and one to a
  // record already in the destination (re-stamped to it).
  for (const other of [otherInSrc, otherInDst]) {
    await pool.query(
      `INSERT INTO links (from_id, from_type, to_id, to_type, edge_type, project_id, mint_via) VALUES ($1,$2,$3,$2,'related_to',$4,'link-tool')`,
      [id, type, other, src]
    );
  }
  seeded[type] = { id, otherInSrc, otherInDst };
}

async function reset(): Promise<void> {
  fail.on = false;
  await pool.query('DELETE FROM op_events WHERE project_id = ANY($1)', [[src, dst]]);
  for (const t of TYPES) {
    if (seeded[t]) {
      await pool.query(`DELETE FROM links WHERE from_id = ANY($1) OR to_id = ANY($1)`, [[seeded[t].id, seeded[t].otherInSrc, seeded[t].otherInDst]]);
      await pool.query(`DELETE FROM ${FOLLOWER[t]} WHERE ${FOLLOWER_KEY[t]} = $1`, [seeded[t].id]);
      await pool.query(`DELETE FROM ${TABLE[t]} WHERE id = ANY($1)`, [[seeded[t].id, seeded[t].otherInSrc, seeded[t].otherInDst]]);
    }
    await seed(t);
  }
}

beforeAll(async () => {
  vi.stubEnv('DATABASE_NAME', SCRATCH.name);
  vi.stubEnv('DATABASE_USER', SCRATCH.user);
  vi.stubEnv('DATABASE_PASSWORD', SCRATCH.password);
  vi.stubEnv('DATABASE_HOST', SCRATCH.host);
  vi.stubEnv('DATABASE_PORT', SCRATCH.port);
  vi.stubEnv('AIDIS_SKIP_BACKGROUND', 'true');
  vi.stubEnv('AIDIS_SKIP_STDIO', 'true');

  pool = new Pool({
    user: SCRATCH.user, host: SCRATCH.host, database: SCRATCH.name,
    password: SCRATCH.password, port: parseInt(SCRATCH.port, 10),
  });
  await pool.query('DELETE FROM principals WHERE id = $1', [PRINCIPAL_ID]);
  for (const n of PNAMES) await pool.query(`INSERT INTO projects (name, description) VALUES ($1, 'pmr')`, [n]);
  const rows = (await pool.query('SELECT id, name FROM projects WHERE name = ANY($1)', [PNAMES])).rows;
  [src, dst] = PNAMES.map((n) => rows.find((r) => r.name === n).id as string);
  await pool.query(
    `INSERT INTO principals (id, username, email, password_hash, role, is_active)
     VALUES ($1,'pmr-a','pmr-a@x.test','$2b$04$notarealhashnotarealhashno','admin',true)`,
    [PRINCIPAL_ID]
  );
  routes = await import('../routes/index.js');
  reproject = await import('../services/reproject.js');
  guard = await import('../infra/db/poolScopeGuard.js');
  appDb = (await import('../config/database.js')).db as never;
}, 120000);

afterAll(async () => {
  try {
    if (pool) {
      const ids = [src, dst].filter(Boolean);
      await pool.query('DELETE FROM op_events WHERE project_id = ANY($1)', [ids]).catch(() => {});
      for (const t of TYPES) {
        if (!seeded[t]) continue;
        const all = [seeded[t].id, seeded[t].otherInSrc, seeded[t].otherInDst];
        await pool.query(`DELETE FROM links WHERE from_id = ANY($1) OR to_id = ANY($1)`, [all]).catch(() => {});
        await pool.query(`DELETE FROM ${FOLLOWER[t]} WHERE ${FOLLOWER_KEY[t]} = $1`, [seeded[t].id]).catch(() => {});
        await pool.query(`DELETE FROM ${TABLE[t]} WHERE id = ANY($1)`, [all]).catch(() => {});
      }
      await pool.query('DELETE FROM sessions WHERE project_id = ANY($1)', [ids]).catch(() => {});
      await pool.query('DELETE FROM principals WHERE id = $1', [PRINCIPAL_ID]);
      await pool.query('DELETE FROM projects WHERE id = ANY($1)', [ids]);
      await pool.end();
    }
    if (appDb) await appDb.end().catch(() => {});
  } finally {
    vi.unstubAllEnvs();
  }
});

beforeEach(reset, 60000);

describe('project_move_record runs on the unit of work', () => {
  for (const type of TYPES) {
    it(`moving a ${type} writes the record, its follower and its edges and exactly one event`, async () => {
      const poolBefore = guard.poolInsideUnitOfWorkCount();
      const { id, otherInSrc, otherInDst } = seeded[type];
      const res = await move(type, PNAMES[1]);
      expect(res.isError).not.toBe(true);
      expect(res.structuredContent).toMatchObject({ action: 'moved', recordId: id });

      expect(await recordProject(type, id)).toBe(dst);
      expect((await pool.query(`SELECT project_id FROM ${FOLLOWER[type]} WHERE ${FOLLOWER_KEY[type]} = $1`, [id])).rows.map((r) => r.project_id)).toEqual([dst]);
      const edgeToDst = (await pool.query(`SELECT project_id, metadata FROM links WHERE from_id = $1 AND to_id = $2`, [id, otherInDst])).rows[0];
      expect(edgeToDst.project_id).toBe(dst);
      const edgeToSrc = (await pool.query(`SELECT project_id, metadata FROM links WHERE from_id = $1 AND to_id = $2`, [id, otherInSrc])).rows[0];
      expect(edgeToSrc.project_id).toBe(src);
      expect(edgeToSrc.metadata).toMatchObject({ cross_project: true });

      const rows = await events(id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        op_id: 'project_move_record',
        effect: 'write',
        outcome: 'ok',
        target_type: type,
        target_id: id,
        project_id: dst,
        principal_id: PRINCIPAL_ID,
        actor: ACTOR,
        data: { fromProjectId: src, satellites: 1, edgesTouched: 2 },
      });
      expect(guard.poolInsideUnitOfWorkCount() - poolBefore).toBe(0);
    }, 60000);
  }

  it('an already-there move changes nothing, writes no event and gives today\'s response', async () => {
    for (const type of TYPES) {
      const before = await snapshot(type);
      const res = await move(type, PNAMES[0]);
      expect(res.isError).not.toBe(true);
      expect(res.structuredContent).toMatchObject({ action: 'already_there', moved: false, recordId: seeded[type].id });
      expect(textOf(res)).toContain(`${type} ${seeded[type].id} is already in "${PNAMES[0]}" (${src}) — nothing moved.`);
      expect(await snapshot(type)).toEqual(before);
    }
    expect(await events(...TYPES.map((t) => seeded[t].id))).toHaveLength(0);
  }, 60000);

  for (const type of TYPES) {
    it(`a forced append failure leaves the ${type}, its follower rows and every links row as before the call`, async () => {
      const before = await snapshot(type);
      const poolBefore = guard.poolInsideUnitOfWorkCount();
      fail.on = true;
      const res = await move(type, PNAMES[1]);
      fail.on = false;
      expect(res.isError).toBe(true);
      expect(textOf(res)).toContain('stub append failure');
      expect(await snapshot(type)).toEqual(before);
      expect(await recordProject(type, seeded[type].id)).toBe(src);
      expect(await events(seeded[type].id)).toHaveLength(0);
      expect(guard.poolInsideUnitOfWorkCount() - poolBefore).toBe(0);
    }, 60000);
  }

  it('the statement timeline of a call holds the unit\'s one BEGIN and one COMMIT and no ROLLBACK', async () => {
    const seen: string[] = [];
    // The unit checks its client out of the process pool: record every statement sent on a client it hands out.
    const appPool = (await import('../config/database.js')).db as unknown as { connect: (...a: any[]) => Promise<any> };
    const realConnect = appPool.connect.bind(appPool);
    const spy = vi.spyOn(appPool, 'connect').mockImplementation((async (...a: any[]) => {
      const client = await realConnect(...a);
      const q = client.query.bind(client);
      client.query = (first: any, ...rest: any[]) => {
        seen.push(typeof first === 'string' ? first : (first?.text ?? ''));
        return q(first, ...rest);
      };
      return client;
    }) as never);
    try {
      const res = await move('task', PNAMES[1]);
      expect(res.isError).not.toBe(true);
    } finally {
      spy.mockRestore();
    }
    const control = (word: string) => seen.filter((s) => s.trim().toUpperCase().startsWith(word)).length;
    expect(control('BEGIN')).toBe(1);
    expect(control('COMMIT')).toBe(1);
    expect(control('ROLLBACK')).toBe(0);
  }, 60000);

  it('the move\'s own statements issue no BEGIN, COMMIT or ROLLBACK', async () => {
    const seen: string[] = [];
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const recorder = {
        query: (q: any, v?: any[]) => {
          seen.push(typeof q === 'string' ? q : q.text);
          return client.query(q, v);
        },
      };
      const out = await reproject.moveRecordSteps(recorder as never, 'decision', seeded.decision.id, { id: dst, name: PNAMES[1] });
      expect(out.moved).toBe(true);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    expect(seen.length).toBeGreaterThan(5);
    expect(seen.filter((s) => /^\s*(BEGIN|COMMIT|ROLLBACK|START TRANSACTION|END)\b/i.test(s))).toEqual([]);
    expect(await recordProject('decision', seeded.decision.id)).toBe(src);
  }, 60000);

  it('a call with no CallContext is not run: 503 [PROJECT_ACCESS_UNCHECKED], the record stays, no event, the without-call counter does not move', async () => {
    const countBefore = reproject.reprojectWithoutCallCount();
    const res = await move('context', PNAMES[1], noCallCtx());
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toContain('[PROJECT_ACCESS_UNCHECKED]');
    expect(await recordProject('context', seeded.context.id)).toBe(src);
    expect(await events(seeded.context.id)).toHaveLength(0);
    expect(reproject.reprojectWithoutCallCount() - countBefore).toBe(0);
  }, 60000);
});
