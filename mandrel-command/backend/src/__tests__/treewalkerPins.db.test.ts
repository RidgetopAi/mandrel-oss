/**
 * CONTRACT: TreeWalker branch PINS. A user pins a
 * top-level drawer; GET /api/treewalker/branches then lists it FIRST at any age (it ignores
 * sinceDays and does not consume a branchListMax slot), per user and per project. PUT/DELETE
 * /api/treewalker/branches/:spineId/pin are idempotent, answer one 404 for anything that is
 * not a drawer in the caller's scope, and refuse a pin past pinsMax with 409.
 *
 * Drives the real Express app with real JWTs against the migrated database.
 */
import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import app from '../server';
import { AuthService } from '../services/auth';
import { db } from '../database/connection';
import { TREEWALKER_CONFIG } from '../config/treewalkerConfig';
import { describeDb, assertDbReachable } from './helpers/dbContractGate';

describeDb('TreeWalker branch pins', () => {
  const U_A = uuidv4();
  const U_B = uuidv4();
  const P = uuidv4();
  const Q = uuidv4();
  const RECENT = TREEWALKER_CONFIG.branchListMax + 2; // more recent drawers than slots
  let tokenA: string;
  let tokenB: string;
  let oldDrawer: string;       // last active 200 days ago, in P
  const recent: string[] = [];   // recent drawers in P
  let qDrawer: string;         // a drawer in Q
  let sectionSpine: string;    // a spine that is a member of recentParent
  let foreignInQ: string;      // same as qDrawer, used for cross-project PUT
  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);

  const cleanup = async () => {
    await db.query('DELETE FROM branch_memberships WHERE project_id = ANY($1::uuid[])', [[P, Q]]);
    await db.query('DELETE FROM tasks WHERE project_id = ANY($1::uuid[])', [[P, Q]]);
    await db.query('DELETE FROM contexts WHERE project_id = ANY($1::uuid[])', [[P, Q]]);
    await db.query('DELETE FROM projects WHERE id = ANY($1::uuid[])', [[P, Q]]); // cascades pins
    await db.query('DELETE FROM auth_tokens WHERE user_id = ANY($1::uuid[])', [[U_A, U_B]]);
    await db.query('DELETE FROM principals WHERE id = ANY($1::uuid[])', [[U_A, U_B]]);
  };

  /** A task spine in `project` with one member context created `age` days ago. */
  const drawer = async (project: string, title: string, age: number): Promise<string> => {
    const spine = uuidv4();
    const leaf = uuidv4();
    await db.query(
      `INSERT INTO tasks (id, project_id, title, status, type, tags, created_at)
       VALUES ($1,$2,$3,'in_progress','feature','{}',NOW())`, [spine, project, title]);
    await db.query(
      `INSERT INTO contexts (id, project_id, context_type, content, tags, created_at)
       VALUES ($1,$2,'discussion',$3,'{}',NOW())`, [leaf, project, `leaf of ${title}`]);
    await db.query(
      `INSERT INTO branch_memberships (record_id, record_type, spine_id, spine_type,
          attached_to_id, attached_to_type, source, project_id, created_at)
       VALUES ($1,'context',$2,'task',$2,'task','recorded',$3,$4)`,
      [leaf, spine, project, daysAgo(age)]);
    return spine;
  };

  const mintToken = async (id: string, name: string) => {
    await db.query(
      `INSERT INTO principals (id, username, email, password_hash, role, is_active)
       VALUES ($1,$2,$3,$4,'admin',true)`,
      [id, name, `${name}@x.test`, '$2b$04$notarealhashnotarealhashno']);
    const { tokenId } = await AuthService.createSession(id);
    return AuthService.generateJWT({ id, username: name, email: `${name}@x.test`, role: 'admin' } as never, tokenId);
  };

  const list = (token: string, project: string, query: Record<string, string> = {}) =>
    request(app).get('/api/treewalker/branches').query(query)
      .set('Authorization', `Bearer ${token}`).set('X-Project-ID', project);
  const pin = (token: string, spine: string, project: string = P) =>
    request(app).put(`/api/treewalker/branches/${spine}/pin`)
      .set('Authorization', `Bearer ${token}`).set('X-Project-ID', project);
  const unpin = (token: string, spine: string, project: string = P) =>
    request(app).delete(`/api/treewalker/branches/${spine}/pin`)
      .set('Authorization', `Bearer ${token}`).set('X-Project-ID', project);
  const pinCount = async (user: string) =>
    (await db.query('SELECT count(*)::int AS n FROM user_branch_pins WHERE user_id=$1', [user])).rows[0].n as number;

  beforeAll(async () => {
    await assertDbReachable(db);
    await cleanup();
    await db.query('INSERT INTO projects (id, name, description) VALUES ($1,$2,$3),($4,$5,$6)',
      [P, `tw-pins-p-${P}`, 'pins P', Q, `tw-pins-q-${Q}`, 'pins Q']);
    oldDrawer = await drawer(P, 'old drawer', 200);
    for (let i = 0; i < RECENT; i += 1) recent.push(await drawer(P, `recent ${i}`, 1 + i * 0.01));
    qDrawer = await drawer(Q, 'q drawer', 200);
    foreignInQ = qDrawer;
    // sectionSpine is a member of recent[0], so it is a SECTION, not a drawer.
    sectionSpine = await drawer(P, 'section', 2);
    await db.query(
      `INSERT INTO branch_memberships (record_id, record_type, spine_id, spine_type,
          attached_to_id, attached_to_type, source, project_id, created_at)
       VALUES ($1,'task',$2,'task',$2,'task','recorded',$3,$4)`,
      [sectionSpine, recent[0], P, daysAgo(1)]);
    tokenA = await mintToken(U_A, 'twpins-a');
    tokenB = await mintToken(U_B, 'twpins-b');
  }, 120000);

  afterAll(async () => {
    await cleanup();
    await db.end();
  });

  it('(1) A pins a 200-day-old drawer: first, pinned=true, and the recent drawers still fill branchListMax', async () => {
    const before = await list(tokenA, P);
    expect(before.status).toBe(200);
    expect(before.body.data.branches.some((b: { spineId: string }) => b.spineId === oldDrawer)).toBe(false);

    expect((await pin(tokenA, oldDrawer)).status).toBe(200);
    const res = await list(tokenA, P);
    const rows = res.body.data.branches as Array<{ spineId: string; pinned: boolean }>;
    expect(rows[0].spineId).toBe(oldDrawer);
    expect(rows[0].pinned).toBe(true);
    expect(rows.slice(1)).toHaveLength(TREEWALKER_CONFIG.branchListMax); // pin took no slot
    expect(rows.slice(1).every((r) => !r.pinned)).toBe(true);
  });

  it('(1) B does not see it pinned or at all; A\'s list for Q is unaffected', async () => {
    const b = await list(tokenB, P);
    const bRows = b.body.data.branches as Array<{ spineId: string; pinned: boolean }>;
    expect(bRows.some((r) => r.spineId === oldDrawer)).toBe(false);
    expect(bRows.some((r) => r.pinned)).toBe(false);

    const q = await list(tokenA, Q, { sinceDays: '3650' });
    const qRows = q.body.data.branches as Array<{ spineId: string; pinned: boolean }>;
    expect(qRows.map((r) => r.spineId)).toEqual([qDrawer]);
    expect(qRows[0].pinned).toBe(false);
    const qDefault = await list(tokenA, Q);
    expect(qDefault.body.data.branches).toHaveLength(0); // 200 days old, not pinned in Q
  });

  it('(2) PUT twice then DELETE twice are idempotent and leave no pin', async () => {
    const d = recent[1];
    expect((await pin(tokenA, d)).status).toBe(200);
    expect((await pin(tokenA, d)).status).toBe(200);
    expect(await db.query('SELECT 1 FROM user_branch_pins WHERE user_id=$1 AND spine_id=$2', [U_A, d]))
      .toMatchObject({ rowCount: 1 });
    expect((await unpin(tokenA, d)).status).toBe(200);
    expect((await unpin(tokenA, d)).status).toBe(200);
    expect(await db.query('SELECT 1 FROM user_branch_pins WHERE user_id=$1 AND spine_id=$2', [U_A, d]))
      .toMatchObject({ rowCount: 0 });
  });

  it('(2) a spine from another project, an unknown uuid and a section are all the SAME 404', async () => {
    const cross = await pin(tokenA, foreignInQ, P);
    const unknown = await pin(tokenA, uuidv4(), P);
    const section = await pin(tokenA, sectionSpine, P);
    expect(cross.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(section.status).toBe(404);
    const bodyOf = (r: { body: Record<string, unknown> }) => ({ ...r.body, timestamp: undefined });
    expect(bodyOf(cross)).toEqual(bodyOf(unknown));
    expect(bodyOf(section)).toEqual(bodyOf(unknown));
    expect((await db.query('SELECT 1 FROM user_branch_pins WHERE spine_id = ANY($1::uuid[])',
      [[foreignInQ, sectionSpine]])).rowCount).toBe(0);
  });

  it('(2) pinning past pinsMax is 409 and writes nothing', async () => {
    const original = TREEWALKER_CONFIG.pinsMax;
    try {
      const have = await pinCount(U_A);
      TREEWALKER_CONFIG.pinsMax = have; // full
      const over = await pin(tokenA, recent[2]);
      expect(over.status).toBe(409);
      expect(await pinCount(U_A)).toBe(have);
      // re-pinning an already pinned drawer at the limit is still fine (idempotent)
      expect((await pin(tokenA, oldDrawer)).status).toBe(200);
      expect(await pinCount(U_A)).toBe(have);
    } finally {
      TREEWALKER_CONFIG.pinsMax = original;
    }
  });

  it('(3) q and ids responses carry pinned=true on the pinned drawer and false otherwise', async () => {
    const byIds = await list(tokenA, P, { ids: `${oldDrawer},${recent[3]}` });
    const m = Object.fromEntries(byIds.body.data.branches.map((b: { spineId: string; pinned: boolean }) => [b.spineId, b.pinned]));
    expect(m[oldDrawer]).toBe(true);
    expect(m[recent[3]]).toBe(false);
    const byQ = await list(tokenA, P, { q: 'old drawer' });
    expect(byQ.body.data.branches.map((b: { spineId: string; pinned: boolean }) => [b.spineId, b.pinned]))
      .toEqual([[oldDrawer, true]]);
    const asB = await list(tokenB, P, { q: 'old drawer' });
    expect(asB.body.data.branches[0].pinned).toBe(false);
  });

  it('deleting a user removes their pins', async () => {
    expect(await pinCount(U_A)).toBeGreaterThan(0);
    await db.query('DELETE FROM auth_tokens WHERE user_id=$1', [U_A]);
    await db.query('DELETE FROM principals WHERE id=$1', [U_A]);
    expect(await pinCount(U_A)).toBe(0);
  });
});
