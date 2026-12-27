/**
 * DB-integration tests for stored branch names in TreeWalker:
 * display-name precedence stored name → `branch:` tag → title,
 * `named` for stored names, search over current name + aliases, and the parity of the SQL
 * display-name expression with the JS branchNameOf over the SAME fixture rows.
 */
import { Pool } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { TreeWalkerTiersService, BRANCH_DISPLAY_NAME_SQL } from '../services/treewalkerTiers';
import { TreeWalkerService, branchNameOf } from '../services/treewalker';
import { TREEWALKER_CONFIG } from '../config/treewalkerConfig';
import { projectsScope } from '../services/projectListScope';
import { describeDb } from './helpers/dbContractGate';

const LONG_TITLE =
  'Named branches: branch_open takes a name — stored once per branch, unique per project, aliases kept on rename';
const STORED = 'mandrel-branch-naming';
const ALIAS = 'mandrel-old-branch-label';

describeDb('TreeWalker stored branch names (DB integration)', () => {
  let pool: Pool;
  let projectId: string;
  let spineStored: string, spineTag: string, spineTitle: string;

  beforeAll(async () => {
    pool = new Pool({
      user: process.env.DATABASE_USER || 'mandrel',
      host: process.env.DATABASE_HOST || 'localhost',
      database: process.env.DATABASE_NAME || 'mandrel',
      password: process.env.DATABASE_PASSWORD || '',
      port: parseInt(process.env.DATABASE_PORT || '5432'),
    });
    projectId = uuidv4();
    [spineStored, spineTag, spineTitle] = [uuidv4(), uuidv4(), uuidv4()];
    await pool.query(
      `INSERT INTO projects (id, name, description, status, created_at)
       VALUES ($1, $2, 'branch names fixture', 'active', NOW())`,
      [projectId, `bnames-${Date.now()}`],
    );
    const task = (id: string, title: string, tags: string[]) =>
      pool.query(
        `INSERT INTO tasks (id, project_id, title, status, type, tags, created_at)
         VALUES ($1, $2, $3, 'in_progress', 'feature', $4, NOW())`,
        [id, projectId, title, tags],
      );
    // Stored name AND a branch: tag AND a long title: the stored name must win.
    await task(spineStored, LONG_TITLE, ['branch:tag-only-loser']);
    await task(spineTag, 'a title the tag must beat', ['branch:mandrel-tag-branch']);
    await task(spineTitle, 'unnamed-title-only-spine zebra', []);
    await pool.query(
      `INSERT INTO branch_names (project_id, name, spine_id, spine_type, is_alias) VALUES
         ($1, $2, $3, 'task', false), ($1, $4, $3, 'task', true)`,
      [projectId, STORED, spineStored, ALIAS],
    );
    for (const spine of [spineStored, spineTag, spineTitle]) {
      const member = uuidv4();
      await pool.query(
        `INSERT INTO contexts (id, project_id, context_type, content, tags, created_at)
         VALUES ($1, $2, 'discussion', 'member note', '{}', NOW())`,
        [member, projectId],
      );
      await pool.query(
        `INSERT INTO links (from_id, from_type, to_id, to_type, edge_type, project_id, created_by, mint_via, created_at)
         VALUES ($1, 'context', $2, 'task', 'informs', $3, 'auto:positional', 'position', NOW())`,
        [member, spine, projectId],
      );
      await pool.query(
        `INSERT INTO branch_memberships
           (record_id, record_type, spine_id, spine_type, attached_to_id, attached_to_type,
            source, project_id, created_at)
         VALUES ($1, 'context', $2, 'task', $2, 'task', 'recorded', $3, NOW())`,
        [member, spine, projectId],
      );
    }
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM branch_memberships WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM links WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM contexts WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM tasks WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]); // cascades branch_names
    await pool.end();
  });

  const list = async (q?: string) =>
    (await TreeWalkerTiersService.getBranches(
      projectsScope([projectId]), TREEWALKER_CONFIG, pool, undefined, q === undefined ? {} : { q },
    )).branches;

  it('names each spine by stored name, else tag, else title', async () => {
    const by = new Map((await list()).map((b) => [b.spineId, b]));
    expect(by.get(spineStored)).toMatchObject({ name: STORED, named: true });
    expect(by.get(spineTag)).toMatchObject({ name: 'mandrel-tag-branch', named: true });
    expect(by.get(spineTitle)).toMatchObject({ name: 'unnamed-title-only-spine zebra', named: false });
  });

  it('search finds the branch by current name, listed under it', async () => {
    const hits = await list(STORED);
    expect(hits.map((b) => [b.spineId, b.name])).toEqual([[spineStored, STORED]]);
  });

  it('search by an alias finds the same branch under its CURRENT name', async () => {
    const hits = await list(ALIAS);
    expect(hits.map((b) => [b.spineId, b.name])).toEqual([[spineStored, STORED]]);
  });

  it('search by spine-title text still finds an unnamed branch', async () => {
    const hits = await list('title-only-spine');
    expect(hits.map((b) => b.spineId)).toEqual([spineTitle]);
  });

  it('thread header path: fetchRecords carries the stored name into branchNameOf', async () => {
    const recs = await TreeWalkerService.fetchRecords([spineStored, spineTag, spineTitle], pool, projectId);
    expect(branchNameOf(recs.get(spineStored))).toEqual({ name: STORED, named: true });
    expect(branchNameOf(recs.get(spineTag))).toEqual({ name: 'mandrel-tag-branch', named: true });
    expect(branchNameOf(recs.get(spineTitle))).toEqual({ name: 'unnamed-title-only-spine zebra', named: false });
  });

  it('PARITY: the SQL display-name expression equals branchNameOf for every case', async () => {
    const prefix = TREEWALKER_CONFIG.spine.branchNameTagPrefix;
    const cases: Array<{ stored: string | null; tags: string[]; title: string }> = [
      { stored: STORED, tags: ['branch:tag-only-loser'], title: LONG_TITLE },
      { stored: null, tags: ['x', 'branch:mandrel-tag-branch'], title: 'title' },
      { stored: null, tags: [], title: 'unnamed title' },
      { stored: null, tags: ['branch:'], title: 'bare prefix is not a name' },
    ];
    for (const c of cases) {
      const r = await pool.query(
        `SELECT ${BRANCH_DISPLAY_NAME_SQL('$1::text', '$2::text[]', '$3::text', '$4::text')} AS name`,
        [c.stored, c.tags, c.title, prefix],
      );
      const js = branchNameOf({ title: c.title, tags: c.tags, storedBranchName: c.stored });
      expect(r.rows[0].name).toBe(js.name);
    }
  });
});
