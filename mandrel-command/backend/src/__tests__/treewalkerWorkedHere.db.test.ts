/**
 * CONTRACT: the TreeWalker branch read returns
 * `workedHere` — exactly the records with a worked_on edge to the spine that are NOT members
 * of it — each with type, title, url and its changes, newest first. A member that also has a
 * worked_on edge is excluded; a branch with none returns an empty list.
 *
 * Drives the real Express app with a real JWT against the migrated database.
 */
import request from 'supertest';
import { v4 as uuidv4 } from 'uuid';
import app from '../server';
import { AuthService } from '../services/auth';
import { db } from '../database/connection';
import { describeDb, assertDbReachable } from './helpers/dbContractGate';

describeDb('TreeWalker branch read returns workedHere', () => {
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

  const spineOf = async (title: string): Promise<string> => {
    const spine = uuidv4();
    await db.query(
      `INSERT INTO tasks (id, project_id, title, status, type, tags, created_at)
       VALUES ($1,$2,$3,'in_progress','feature','{}',NOW())`, [spine, P, title]);
    return spine;
  };
  const member = async (spine: string, title: string): Promise<string> => {
    const id = uuidv4();
    await db.query(
      `INSERT INTO contexts (id, project_id, context_type, content, tags, created_at)
       VALUES ($1,$2,'discussion',$3,'{}',NOW())`, [id, P, title]);
    await db.query(
      `INSERT INTO branch_memberships (record_id, record_type, spine_id, spine_type,
          attached_to_id, attached_to_type, source, project_id, created_at)
       VALUES ($1,'context',$2,'task',$2,'task','recorded',$3,NOW())`, [id, spine, P]);
    return id;
  };
  const edge = async (from: string, fromType: 'task' | 'context', spine: string, whens: Date[]) => {
    await db.query(
      `INSERT INTO links (from_id, from_type, to_id, to_type, edge_type, project_id, created_by, mint_via, metadata, created_at)
       VALUES ($1,$2,$3,'task','worked_on',$4,'auto:worked_on','position',$5::jsonb,$6)`,
      [from, fromType, spine, P,
       JSON.stringify({ changes: whens.map((w, i) => ({ at: w.toISOString(), actor: 'coordinator', what: `change ${i}` })) }),
       whens[0]]);
  };
  const task = async (title: string): Promise<string> => {
    const id = uuidv4();
    await db.query(
      `INSERT INTO tasks (id, project_id, title, status, type, tags) VALUES ($1,$2,$3,'todo','feature','{}')`, [id, P, title]);
    return id;
  };
  const read = async (spine: string) => {
    const res = await request(app).get(`/api/treewalker/${spine}/thread`)
      .set('Authorization', `Bearer ${token}`).set('X-Project-ID', P);
    expect(res.status).toBe(200);
    return res.body.data.workedHere as Array<{
      id: string; type: string; title: string; url: string; changes: Array<{ at: string; actor: string; what: string }>;
    }>;
  };

  beforeAll(async () => {
    await assertDbReachable(db);
    await cleanup();
    await db.query('INSERT INTO projects (id, name, description) VALUES ($1,$2,$3)', [P, `tw-wh-${P}`, 'worked here']);
    await db.query(
      `INSERT INTO principals (id, username, email, password_hash, role, is_active)
       VALUES ($1,'twwh','twwh@x.test','$2b$04$notarealhashnotarealhashno','admin',true)`, [U]);
    const { tokenId } = await AuthService.createSession(U);
    token = AuthService.generateJWT({ id: U, username: 'twwh', email: 'twwh@x.test', role: 'admin' } as never, tokenId);
  }, 120000);

  afterAll(async () => {
    await cleanup();
    await db.end();
  });

  it('returns exactly the non-member worked_on records, newest first, each with type/title/url/changes', async () => {
    const spine = await spineOf('wh spine');
    const m = await member(spine, 'a member');
    await edge(m, 'context', spine, [daysAgo(1)]); // member with a worked_on edge: EXCLUDED
    const older = await task('older worked');
    const newer = await task('newer worked');
    await edge(older, 'task', spine, [daysAgo(5)]);
    await edge(newer, 'task', spine, [daysAgo(2), daysAgo(3)]);

    const wh = await read(spine);
    expect(wh.map((r) => r.id)).toEqual([newer, older]);
    expect(wh.map((r) => r.id)).not.toContain(m);
    expect(wh[0]).toMatchObject({ type: 'task', title: 'newer worked', url: `/r/${newer.replace(/-/g, '')}` });
    expect(wh[0].changes).toHaveLength(2);
    expect(wh[0].changes[0]).toMatchObject({ actor: 'coordinator', what: 'change 0' });
    expect(Date.parse(wh[0].changes[0].at)).toBeGreaterThan(Date.parse(wh[0].changes[1].at)); // newest first
  });

  it('a branch with no worked_on records returns an empty list', async () => {
    const spine = await spineOf('quiet spine');
    await member(spine, 'only member');
    expect(await read(spine)).toEqual([]);
  });
});
