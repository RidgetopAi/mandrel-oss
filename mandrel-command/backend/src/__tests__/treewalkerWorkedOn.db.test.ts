/**
 * CONTRACT: the TreeWalker branch list's `lastActiveAt`
 * counts `worked_on` edges (update-shaped work done FROM a branch); the `members` count does
 * not. A branch whose only recent activity is a worked_on edge stays inside the default
 * window; the same branch without the edge ages out.
 *
 * Drives the real Express app with a real JWT against the migrated database.
 */
import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import app from '../server';
import { AuthService } from '../services/auth';
import { db } from '../database/connection';
import { describeDb, assertDbReachable } from './helpers/dbContractGate';

describeDb('TreeWalker branch list counts worked_on edges', () => {
  const U = uuidv4();
  const P = uuidv4();
  let token: string;
  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);

  const cleanup = async () => {
    await db.query('DELETE FROM links WHERE project_id = $1', [P]);
    await db.query('DELETE FROM branch_memberships WHERE project_id = $1', [P]);
    await db.query('DELETE FROM tasks WHERE project_id = $1', [P]);
    await db.query('DELETE FROM contexts WHERE project_id = $1', [P]);
    await db.query('DELETE FROM projects WHERE id = $1', [P]);
    await db.query('DELETE FROM auth_tokens WHERE user_id = $1', [U]);
    await db.query('DELETE FROM principals WHERE id = $1', [U]);
  };

  const drawer = async (title: string, memberAge: number): Promise<string> => {
    const spine = uuidv4();
    const leaf = uuidv4();
    await db.query(
      `INSERT INTO tasks (id, project_id, title, status, type, tags, created_at)
       VALUES ($1,$2,$3,'in_progress','feature','{}',NOW())`, [spine, P, title]);
    await db.query(
      `INSERT INTO contexts (id, project_id, context_type, content, tags, created_at)
       VALUES ($1,$2,'discussion',$3,'{}',NOW())`, [leaf, P, `leaf of ${title}`]);
    await db.query(
      `INSERT INTO branch_memberships (record_id, record_type, spine_id, spine_type,
          attached_to_id, attached_to_type, source, project_id, created_at)
       VALUES ($1,'context',$2,'task',$2,'task','recorded',$3,$4)`,
      [leaf, spine, P, daysAgo(memberAge)]);
    return spine;
  };

  /** A worked_on edge from a fresh task (homed nowhere) to `spine`. */
  const workedOn = async (spine: string, createdAt: Date, changesAt?: Date): Promise<string> => {
    const rec = uuidv4();
    await db.query(
      `INSERT INTO tasks (id, project_id, title, status, type, tags) VALUES ($1,$2,'worked rec','todo','feature','{}')`,
      [rec, P]);
    await db.query(
      `INSERT INTO links (from_id, from_type, to_id, to_type, edge_type, project_id, created_by, mint_via, metadata, created_at)
       VALUES ($1,'task',$2,'task','worked_on',$3,'auto:worked_on','position',$4::jsonb,$5)`,
      [rec, spine, P,
       JSON.stringify({ changes: [{ at: (changesAt ?? createdAt).toISOString(), actor: 'coordinator', what: 'note added' }] }),
       createdAt]);
    return rec;
  };

  const row = async (spine: string) => {
    const res = await request(app).get('/api/treewalker/branches').query({ ids: spine })
      .set('Authorization', `Bearer ${token}`).set('X-Project-ID', P);
    expect(res.status).toBe(200);
    return (res.body.data.branches as Array<{ spineId: string; members: number; lastActiveAt: string }>)
      .find((b) => b.spineId === spine);
  };

  beforeAll(async () => {
    await assertDbReachable(db);
    await cleanup();
    await db.query('INSERT INTO projects (id, name, description) VALUES ($1,$2,$3)', [P, `tw-wo-${P}`, 'worked_on']);
    await db.query(
      `INSERT INTO principals (id, username, email, password_hash, role, is_active)
       VALUES ($1,'twwo','twwo@x.test','$2b$04$notarealhashnotarealhashno','admin',true)`, [U]);
    const { tokenId } = await AuthService.createSession(U);
    token = AuthService.generateJWT({ id: U, username: 'twwo', email: 'twwo@x.test', role: 'admin' } as never, tokenId);
  }, 120000);

  afterAll(async () => {
    await cleanup();
    await db.end();
  });

  it('last_active reflects a worked_on edge newer than any member; members count unchanged', async () => {
    const spine = await drawer('aged drawer', 100);
    const before = await row(spine);
    expect(before!.members).toBe(1);
    expect(new Date(before!.lastActiveAt).getTime()).toBeCloseTo(daysAgo(100).getTime(), -4);

    const edgeAt = daysAgo(2);
    await workedOn(spine, edgeAt);
    const after = await row(spine);
    expect(after!.members).toBe(1); // the edge is NOT a member
    expect(new Date(after!.lastActiveAt).getTime()).toBe(edgeAt.getTime());
  });

  it('a later APPEND to the edge (changes[].at) moves last_active again', async () => {
    const spine = await drawer('append drawer', 100);
    const created = daysAgo(30);
    const appended = daysAgo(1);
    await workedOn(spine, created, appended);
    const r = await row(spine);
    expect(new Date(r!.lastActiveAt).getTime()).toBe(appended.getTime());
    expect(r!.members).toBe(1);
  });

  it('a worked_on edge keeps an otherwise-aged branch inside the DEFAULT window; without it the branch is absent', async () => {
    const quiet = await drawer('quiet drawer', 100);
    const touched = await drawer('touched drawer', 100);
    await workedOn(touched, daysAgo(1));
    const res = await request(app).get('/api/treewalker/branches')
      .set('Authorization', `Bearer ${token}`).set('X-Project-ID', P);
    const ids = (res.body.data.branches as Array<{ spineId: string }>).map((b) => b.spineId);
    expect(ids).toContain(touched);
    expect(ids).not.toContain(quiet);
  });
});
