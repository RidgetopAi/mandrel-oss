/**
 * DB-integration tests for the PHASE 2 derived tiers:
 *   (a) getTrunk        — the handoff TIMELINE: created_at ordering ALWAYS, full count,
 *                         supersedes as per-entry CORROBORATION only.
 *   (b) getRootDoc      — the newest live `ref:canonical`/`ref:north-star` context.
 *   (c) getBranches     — spines with MEMBERS via the branch_membership VIEW (the
 *                         branch_memberships table, migration 086 — one row per write,
 *                         keyed on the RECORDED position spine). Was the LOOSE
 *                         declared+informs predicate over link_provenance until SK2
 *.
 *                         (P1 'auto:positional' + tag/links-arg provenance), newest-active
 *                         first, named by the once-on-the-spine `branch:` tag else title,
 *                         open positions marked. A GUESSED-only spine must NOT appear —
 *                         that is the declared/guessed split the meter exists for.
 *
 * Seeds a throwaway project in the provisioned test DB (real migrated schema incl. the
 * 079/081 view + 080 branch_positions) and cleans up. Gated by describeDb: runs whenever
 * Postgres is reachable, fails loudly when not (never a silent skip in a gate).
 */
import { Pool } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { TreeWalkerTiersService } from '../services/treewalkerTiers';
import { TREEWALKER_CONFIG } from '../config/treewalkerConfig';
import { projectsScope } from '../services/projectListScope';
import { describeDb } from './helpers/dbContractGate';

/**
 * links.mint_via is NOT NULL since migration 085 (SK4) and, since the
 * same migration, provenance_class (declared vs guessed) is GENERATED from it — which is what
 * TreeWalkerTiersService.getBranches filters on. So the via is NOT a constant here: this
 * suite's whole point is that a GUESSED edge does not surface a branch while DECLARED ones do,
 * and stamping every fixture row with one via would erase exactly that distinction. Each stamp
 * therefore carries the via its real minter passes. The vocabulary's home is the MCP server
 * (mcp-server/src/config/edgeProvenanceConfig.ts); this package reads the links table but never
 * mints into it, so it holds no copy — only the values its fixtures need.
 */
const MINT_VIA_FOR_STAMP: Record<string, string> = {
  'auto:handoff-supersession': 'handoff-timeline', // declared
  'auto:positional': 'position',                   // declared
  'auto:context_store': 'tag',                     // declared
  link: 'link-tool',                               // declared
  'auto:belief-adjudicator': 'belief-adjudication', // GUESSED
  'auto:inference': 'inference',                    // GUESSED
};
function mintViaFor(createdBy: string): string {
  const v = MINT_VIA_FOR_STAMP[createdBy];
  if (!v) throw new Error(`treewalkerTiers fixture: no mint_via mapped for stamp "${createdBy}"`);
  return v;
}


describeDb('TreeWalker derived tiers (PHASE 2, DB integration)', () => {
  let pool: Pool;
  let projectId: string;
  // Trunk: three handoffs, oldest→newest H1 H2 H3; corroboration edges H3→H2, H2→H1.
  let h1: string, h2: string, h3: string;
  // Roots: the canonical doc.
  let rootDocId: string;
  // Branches: named spine T (2 declared members, open), unnamed spine T2 (1 declared,
  // older), guessed-only spine T3 (must not appear).
  let tNamed: string, tUnnamed: string, tGuessed: string;
  let noteId: string;
  /** A tip-chained member of tNamed (attaches to h1, recorded branch tNamed). */
  let tipWrite: string;
  /**
   * CLAUSE 5: two ARCHIVED drawer spines, each a drawer by every other
   * test — position-minted members, nobody's member — differing from tNamed/tUnnamed only
   * in that their task row carries archived_at. M = 4 drawer-shaped spines, N = 2 archived,
   * so a correct getBranches reports total = 2 AND 2 rows. Before the fix the archived pair
   * rode through the `drawers` CTE into `count(*) OVER ()` and was then dropped from the
   * rows, giving total=4 with 2 rows — the dishonest denominator.
   */
  let tArchivedA: string, tArchivedB: string;
  /** The member records of the two archived spines (one each; PK is record_id). */
  let archivedMemberA: string, archivedMemberB: string;

  const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000);

  beforeAll(async () => {
    pool = new Pool({
      user: process.env.DATABASE_USER || 'mandrel',
      host: process.env.DATABASE_HOST || 'localhost',
      database: process.env.DATABASE_NAME || 'mandrel',
      password: process.env.DATABASE_PASSWORD || '',
      port: parseInt(process.env.DATABASE_PORT || '5432'),
    });
    projectId = uuidv4();
    [h1, h2, h3, rootDocId, tNamed, tUnnamed, tGuessed, noteId, tipWrite] = [
      uuidv4(), uuidv4(), uuidv4(), uuidv4(), uuidv4(), uuidv4(), uuidv4(), uuidv4(), uuidv4(),
    ];
    [tArchivedA, tArchivedB, archivedMemberA, archivedMemberB] = [
      uuidv4(), uuidv4(), uuidv4(), uuidv4(),
    ];

    const c = await pool.connect();
    try {
      await c.query(
        `INSERT INTO projects (id, name, description, status, created_at)
         VALUES ($1, $2, 'P2 tiers fixture', 'active', NOW())`,
        [projectId, `p2tiers-${Date.now()}`],
      );
      const ctx = (id: string, type: string, content: string, tags: string[], created: Date) =>
        c.query(
          `INSERT INTO contexts (id, project_id, context_type, content, tags, created_at)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [id, projectId, type, content, tags, created],
        );
      await ctx(h1, 'handoff', '★ HANDOFF one — oldest', [], daysAgo(3));
      await ctx(h2, 'handoff', '★ HANDOFF two — middle', [], daysAgo(2));
      await ctx(h3, 'handoff', '★ HANDOFF three — newest', [], daysAgo(1));
      await ctx(rootDocId, 'milestone', '★ CANONICAL — the north star doc', ['ref:canonical'], daysAgo(5));
      await ctx(noteId, 'discussion', 'a member note', [], daysAgo(1));
      await ctx(tipWrite, 'discussion', 'written on tNamed after its tip advanced', [], daysAgo(1));

      const task = (id: string, title: string, tags: string[]) =>
        c.query(
          `INSERT INTO tasks (id, project_id, title, status, type, tags, created_at)
           VALUES ($1, $2, $3, 'in_progress', 'feature', $4, NOW())`,
          [id, projectId, title, tags],
        );
      await task(tNamed, 'the spine record title', ['branch:phase2-test-branch']);
      await task(tUnnamed, 'unnamed-branch-spine', []);
      await task(tGuessed, 'guessed-only-spine', []);
      // CLAUSE 5: the same shape as tUnnamed in every respect EXCEPT archived_at. The
      // archive stamp is the ONLY difference, so a test that distinguishes them is
      // testing the liveness predicate and nothing else.
      const archivedTask = (id: string, title: string) =>
        c.query(
          `INSERT INTO tasks (id, project_id, title, status, type, tags, created_at, archived_at)
           VALUES ($1, $2, $3, 'completed', 'feature', '{}', NOW(), NOW())`,
          [id, projectId, title],
        );
      await archivedTask(tArchivedA, 'archived-drawer-spine-a');
      await archivedTask(tArchivedB, 'archived-drawer-spine-b');
      await ctx(archivedMemberA, 'discussion', 'a member of archived drawer a', [], daysAgo(4));
      await ctx(archivedMemberB, 'discussion', 'a member of archived drawer b', [], daysAgo(4));

      const link = (from: string, fromType: string, to: string, toType: string, edgeType: string, createdBy: string, created: Date) =>
        c.query(
          `INSERT INTO links (from_id, from_type, to_id, to_type, edge_type, project_id, created_by, mint_via, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [from, fromType, to, toType, edgeType, projectId, createdBy, mintViaFor(createdBy), created],
        );
      // MEMBERSHIP IS ITS OWN ROW (branch_memberships, migration 086) — deliberately written
      // here as a SEPARATE act from the edge, because that is what it is in the product: the
      // positional edge can be deduped away by an earlier tag mint on the same triple, and
      // membership must not ride on it. `spine` is the BRANCH (the position's ROOT) and
      // `attachedTo` is where the edge points; they DIFFER when the branch advanced its tip,
      // which is the case this fixture exists to cover.
      const member = (
        recordId: string, recordType: string, spine: { id: string; type: string },
        attachedTo: { id: string; type: string }, created: Date,
      ) =>
        c.query(
          `INSERT INTO branch_memberships
             (record_id, record_type, spine_id, spine_type, attached_to_id, attached_to_type,
              source, project_id, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, 'recorded', $7, $8)`,
          [recordId, recordType, spine.id, spine.type, attachedTo.id, attachedTo.type, projectId, created],
        );
      // Trunk corroboration (declared handoff-supersession chain — a LINE, not a web).
      await link(h3, 'context', h2, 'context', 'supersedes', 'auto:handoff-supersession', daysAgo(1));
      await link(h2, 'context', h1, 'context', 'supersedes', 'auto:handoff-supersession', daysAgo(2));
      // A SOFT (belief-adjudicator) supersession onto the NEWEST handoff: the trunk's
      // corroboration flag promises DECLARED, so this must NOT flip h3 (Reviewer NIT 1).
      //
      // an earlier change: this row used to be edge_type='supersedes' with the adjudicator stamp. That
      // combination is now UNWRITABLE — links_supersedes_declared_only (migration 087) rejects
      // any `supersedes` whose GENERATED provenance_class is not 'declared' — so the fixture
      // carries the channel an inferred supersession can actually occupy. The assertion is
      // unchanged and still discriminating: getTrunk's corroboration query matches on
      // edge_type='supersedes', so this row must not set h3.superseded either way.
      //
      // COVERAGE CHANGED: the `created_by IS DISTINCT FROM BELIEF_EDGE_CREATED_BY` clause in
      // treewalkerTiers.ts is no longer reachable by any writable row — the DB constraint now
      // guarantees what that clause was checking. It is left in place (it is the safety net if
      // 087 is rolled back) but it is dead-by-constraint and worth a follow-up.
      await link(noteId, 'context', h3, 'context', 'possibly_supersedes', 'auto:belief-adjudicator', daysAgo(1));
      // Declared members: two onto the NAMED spine (newest activity), one older onto the
      // unnamed spine. One GUESSED edge onto tGuessed — must not surface a branch.
      await link(h1, 'context', tNamed, 'task', 'informs', 'auto:positional', new Date());
      await member(h1, 'context', { id: tNamed, type: 'task' }, { id: tNamed, type: 'task' }, new Date());
      await link(noteId, 'context', tNamed, 'task', 'informs', 'auto:context_store', daysAgo(1));
      await link(h2, 'context', tUnnamed, 'task', 'informs', 'auto:positional', daysAgo(2));
      await member(h2, 'context', { id: tUnnamed, type: 'task' }, { id: tUnnamed, type: 'task' }, daysAgo(2));
      await link(noteId, 'context', tGuessed, 'task', 'informs', 'auto:inference', new Date());
      // A TIP-CHAINED member of tNamed: written while standing on tNamed AFTER its tip
      // advanced onto h1, so the edge ATTACHES to h1 while its recorded branch is tNamed.
      // This is the case the two surfaces used to disagree about — the walk in mcp-server
      // reached it and this GROUP BY did not. Both now key on the recorded spine.
      await link(tipWrite, 'context', h1, 'context', 'informs', 'auto:positional', new Date());
      await member(tipWrite, 'context', { id: tNamed, type: 'task' }, { id: h1, type: 'context' }, new Date());
      // CLAUSE 5: one position-minted member onto each ARCHIVED spine. These make
      // tArchivedA/B drawer-shaped in branch_membership (they have members, and nobody
      // has them as a member), which is precisely why they used to reach the total.
      await link(archivedMemberA, 'context', tArchivedA, 'task', 'informs', 'auto:positional', daysAgo(4));
      await member(archivedMemberA, 'context', { id: tArchivedA, type: 'task' }, { id: tArchivedA, type: 'task' }, daysAgo(4));
      await link(archivedMemberB, 'context', tArchivedB, 'task', 'informs', 'auto:positional', daysAgo(4));
      await member(archivedMemberB, 'context', { id: tArchivedB, type: 'task' }, { id: tArchivedB, type: 'task' }, daysAgo(4));
      // An open position on the named spine.
      await c.query(
        `INSERT INTO branch_positions (project_id, session_key, spine_id, spine_type, opened_at, updated_at)
         VALUES ($1, $2, $3, 'task', NOW(), NOW())`,
        [projectId, `p2tiers-session-${Date.now()}`, tNamed],
      );
    } finally {
      c.release();
    }
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM branch_positions WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM links WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM tasks WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM contexts WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    await pool.end();
  });

  it('(a) trunk: TIME orders (newest first), full count, head = newest handoff', async () => {
    const trunk = await TreeWalkerTiersService.getTrunk(projectsScope([projectId]), undefined, pool);
    expect(trunk.count).toBe(3);
    expect(trunk.headId).toBe(h3);
    expect(trunk.entries.map((e) => e.id)).toEqual([h3, h2, h1]);
    expect(trunk.entries[0].title).toBe('★ HANDOFF three — newest');
  });

  it('(a) supersession is DECLARED corroboration only — flags, never order; a soft (adjudicator) edge does not corroborate', async () => {
    const trunk = await TreeWalkerTiersService.getTrunk(projectsScope([projectId]), undefined, pool);
    // h3 carries a SOFT supersedes edge (auto:belief-adjudicator) and must stay FALSE —
    // the flag promises DECLARED (the canonical BL-4 split). h2/h1 carry declared
    // handoff-supersession edges → TRUE.
    expect(trunk.entries.map((e) => e.superseded)).toEqual([false, true, true]);
  });

  it('(b) roots resolve to the newest live root-tagged doc (id + title, from data)', async () => {
    const root = await TreeWalkerTiersService.getRootDoc(projectsScope([projectId]), undefined, pool);
    expect(root).toMatchObject({ id: rootDocId, title: '★ CANONICAL — the north star doc' });
  });

  it('(b) a project with no root-tagged doc resolves null (honest, no fake canonical)', async () => {
    const root = await TreeWalkerTiersService.getRootDoc(projectsScope([uuidv4()]), undefined, pool);
    expect(root).toBeNull();
  });

  it('(c) branch list: POSITION-minted members only, newest-active first, named by the spine tag else title, open marked', async () => {
    const { branches, total, cap } = await TreeWalkerTiersService.getBranches(projectsScope([projectId]), undefined, pool);
    expect(branches.map((b) => b.spineId)).toEqual([tNamed, tUnnamed]);
    expect(total).toBe(2);
    expect(cap).toBe(30); // TREEWALKER_CONFIG.branchListMax default, unchanged by P1
    expect(branches[0]).toMatchObject({
      name: 'phase2-test-branch', // the once-on-the-spine `branch:` tag — NOT the title
      named: true,
      // TWO things are being asserted by this one number, and each was a separate defect.
      //
      // 2 -> 1 (SK2 round 1). tNamed carries TWO declared informs edges pointing AT it, and
      // exactly one is membership: the 'auto:positional' one (mint_via 'position'). The
      // other is 'auto:context_store' (mint_via 'tag') — a record that NAMED this spine, not
      // one written while standing on it. This query counted both: measured on prod
      // 2026-08-15, an earlier spine reported 17 members against a true 9, corpus 1979 vs 77.
      //
      // 1 -> 2 (SK2 round 2). `tipWrite` was written while standing on tNamed after its tip
      // advanced, so its edge points at h1 and NOT at tNamed. This GROUP BY keys on
      // branch_memberships.spine_id (migration 086), so it is counted here without any
      // traversal — the residual divergence between this surface and branch_history is
      // closed, and closed by the stored value rather than by two walkers agreeing.
      members: 2,
      open: true,
      spineType: 'task',
      isTopLevel: true, // neither fixture spine is itself anyone's member
      sectionCount: 0, // none of tNamed's members are themselves branch spines
    });
    expect(branches[1]).toMatchObject({
      name: 'unnamed-branch-spine', // no name tag → the spine's own title
      named: false,
      members: 1,
      open: false,
      isTopLevel: true,
      sectionCount: 0,
    });
    // The guessed-only spine is ABSENT — a guessed edge is not membership.
    expect(branches.map((b) => b.spineId)).not.toContain(tGuessed);
  });

  it('(c) the DECLARED-but-not-POSITIONAL edge is the one this list used to over-count', async () => {
    // The differential, asserted directly rather than left implicit in a count above: the
    // loose predicate this query used to run still matches strictly MORE rows than the
    // membership predicate it runs now. If somebody re-inlines the loose predicate, the
    // count above changes and this row explains why.
    const { rows } = await pool.query(
      `SELECT (SELECT count(*)::int FROM branch_membership WHERE spine_id = $1) AS precise,
              (SELECT count(*)::int FROM links
                WHERE to_id = $1 AND provenance_class = 'declared' AND edge_type = 'informs') AS loose`,
      [tNamed],
    );
    expect(rows[0].precise).toBe(2);
    expect(rows[0].loose).toBe(2);
  });

  it('(c) the tip-chained member is NOT also listed as a branch of its own', async () => {
    // The over-count the round-1 walk produced, asserted from the other side. `tipWrite`
    // attaches to h1, so under a to_id-keyed view h1 would surface as its own branch with
    // one member. Keyed on the recorded membership row, h1 is not a branch at all — nobody
    // ever stood on it — and the write that attached to it belongs to tNamed.
    const { branches } = await TreeWalkerTiersService.getBranches(projectsScope([projectId]), undefined, pool);
    expect(branches.map((b) => b.spineId)).not.toContain(h1);
    expect(branches.map((b) => b.spineId)).toEqual([tNamed, tUnnamed]);
  });

  it('(c) CLAUSE 5: archiving N of M drawers removes them from the TOTAL as well as the rows', async () => {
    // The arithmetic the count line depends on, asserted as arithmetic rather than as two
    // magic numbers: M drawer-shaped spines exist in this project, N of them are archived,
    // so an honest getBranches reports total = M - N and returns exactly M - N rows.
    const { rows } = await pool.query(
      `WITH scoped AS (
         SELECT spine_id, member_id FROM branch_membership WHERE project_id = $1
       )
       SELECT count(*)::int AS m
         FROM (SELECT DISTINCT spine_id FROM scoped) d
        WHERE NOT EXISTS (SELECT 1 FROM scoped s WHERE s.member_id = d.spine_id)`,
      [projectId],
    );
    const M = rows[0].m as number;
    const N = 2; // tArchivedA, tArchivedB
    expect(M).toBe(4); // tNamed, tUnnamed, tArchivedA, tArchivedB — all drawer-shaped

    const { branches, total, cap } = await TreeWalkerTiersService.getBranches(
      projectsScope([projectId]), undefined, pool,
    );
    // No cap is in play (4 << 30), so total MUST equal the row count: any gap here is a
    // count line claiming drawers the user can never reach.
    expect(M).toBeLessThan(cap);
    expect(total).toBe(M - N);
    expect(branches).toHaveLength(M - N);
    expect(total).toBe(branches.length);
    // And the archived spines are absent from the rows, in both directions.
    expect(branches.map((b) => b.spineId)).not.toContain(tArchivedA);
    expect(branches.map((b) => b.spineId)).not.toContain(tArchivedB);
  });

  it('(c) the empty population: a project with no members lists no branches, honest zero total', async () => {
    const result = await TreeWalkerTiersService.getBranches(projectsScope([uuidv4()]), undefined, pool);
    expect(result.branches).toEqual([]);
    expect(result.total).toBe(0);
    expect(result.cap).toBe(30);
  });
});

/**
 * The Map view's backend: firstActiveAt + milestone stations per branch,
 * the `sinceDays` window (applied + echoed) and the `unbranched` share. Own fixture project
 * so it cannot disturb the counts the suite above pins.
 */
describeDb('TreeWalker Map payload (branches: firstActiveAt, milestones, window, unbranched)', () => {
  let pool: Pool;
  let projectId: string;
  let spine: string, oldSpine: string;
  let m1: string, m2: string, m3: string, oldMember: string;
  let loose1: string, loose2: string, punchCompletion: string, ancient: string, archivedLoose: string;
  const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000);
  const t1 = daysAgo(10), t2 = daysAgo(6), t3 = daysAgo(2);

  beforeAll(async () => {
    pool = new Pool({
      user: process.env.DATABASE_USER || 'mandrel',
      host: process.env.DATABASE_HOST || 'localhost',
      database: process.env.DATABASE_NAME || 'mandrel',
      password: process.env.DATABASE_PASSWORD || '',
      port: parseInt(process.env.DATABASE_PORT || '5432'),
    });
    projectId = uuidv4();
    [spine, oldSpine, m1, m2, m3, oldMember] = [uuidv4(), uuidv4(), uuidv4(), uuidv4(), uuidv4(), uuidv4()];
    [loose1, loose2, punchCompletion, ancient, archivedLoose] = [uuidv4(), uuidv4(), uuidv4(), uuidv4(), uuidv4()];
    await pool.query(
      `INSERT INTO projects (id, name, description, status, created_at)
       VALUES ($1, $2, 'map payload fixture', 'active', NOW())`,
      [projectId, `twmap-${Date.now()}`],
    );
    const ctx = (id: string, type: string, content: string, created: Date, archived = false) =>
      pool.query(
        `INSERT INTO contexts (id, project_id, context_type, content, tags, created_at, archived_at)
         VALUES ($1, $2, $3, $4, '{}', $5, $6)`,
        [id, projectId, type, content, created, archived ? new Date() : null],
      );
    const task = (id: string, title: string) =>
      pool.query(
        `INSERT INTO tasks (id, project_id, title, status, type, tags, created_at)
         VALUES ($1, $2, $3, 'in_progress', 'feature', '{}', NOW())`,
        [id, projectId, title],
      );
    const member = (recordId: string, spineId: string, created: Date) =>
      pool.query(
        `INSERT INTO branch_memberships
           (record_id, record_type, spine_id, spine_type, attached_to_id, attached_to_type,
            source, project_id, created_at)
         VALUES ($1, 'context', $2, 'task', $2, 'task', 'recorded', $3, $4)`,
        [recordId, spineId, projectId, created],
      );
    await task(spine, 'map-branch-spine');
    await task(oldSpine, 'map-old-spine');
    await ctx(m1, 'discussion', 'first member', t1);
    await ctx(m2, 'milestone', 'Milestone alpha shipped\nwith detail', t2);
    await ctx(m3, 'discussion', 'third member', t3);
    await ctx(oldMember, 'milestone', 'a long-gone milestone', daysAgo(100));
    await member(m1, spine, t1);
    await member(m2, spine, t2);
    await member(m3, spine, t3);
    await member(oldMember, oldSpine, daysAgo(100));
    await ctx(loose1, 'discussion', 'on no branch one', daysAgo(5));
    await ctx(loose2, 'note', 'on no branch two', daysAgo(1));
    // A punch completion linked to the spine only by a declared tag-minted `informs` edge:
    // no membership row, but a declared strong link to a spine -> NOT unbranched.
    await ctx(punchCompletion, 'completion', 'punch done, tagged onto the branch', daysAgo(3));
    await pool.query(
      `INSERT INTO links (from_id, from_type, to_id, to_type, edge_type, project_id, created_by, mint_via, created_at)
       VALUES ($1, 'context', $2, 'task', 'informs', $3, 'auto:context_store', 'tag', NOW())`,
      [punchCompletion, spine, projectId],
    );
    await ctx(ancient, 'discussion', 'older than the window', daysAgo(400));
    await ctx(archivedLoose, 'discussion', 'archived, on no branch', daysAgo(1), true);
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM links WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM branch_memberships WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM tasks WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM contexts WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    await pool.end();
  });

  it('firstActiveAt is the oldest member createdAt and exactly one milestone carries its title', async () => {
    const r = await TreeWalkerTiersService.getBranches(projectsScope([projectId]), undefined, pool);
    const b = r.branches.find((x) => x.spineId === spine);
    expect(b).toBeDefined();
    expect(b!.members).toBe(3);
    expect(b!.firstActiveAt).toBe(t1.toISOString());
    expect(b!.lastActiveAt).toBe(t3.toISOString());
    expect(b!.milestones).toEqual([
      { id: m2, createdAt: t2.toISOString(), title: 'Milestone alpha shipped' },
    ]);
  });

  it('a branch active only before the sinceDays window is not listed, and the window applied is stated', async () => {
    const def = await TreeWalkerTiersService.getBranches(projectsScope([projectId]), undefined, pool);
    expect(def.sinceDays).toBe(45);
    expect(def.branches.map((b) => b.spineId)).toEqual([spine]);
    expect(def.total).toBe(1);

    const wide = await TreeWalkerTiersService.getBranches(projectsScope([projectId]), undefined, pool, 200);
    expect(wide.sinceDays).toBe(200);
    expect(wide.branches.map((b) => b.spineId).sort()).toEqual([spine, oldSpine].sort());

    const narrow = await TreeWalkerTiersService.getBranches(projectsScope([projectId]), undefined, pool, 1);
    expect(narrow.sinceDays).toBe(1);
    expect(narrow.branches).toEqual([]);
  });

  it('unbranched counts contexts on no branch and no declared strong spine link; total is the windowed non-archived count', async () => {
    const { unbranched } = await TreeWalkerTiersService.getBranches(projectsScope([projectId]), undefined, pool);
    expect(unbranched.windowDays).toBe(60);
    // loose1 + loose2 only: m1..m3 are branch members, punchCompletion is tag-linked to the
    // spine, oldMember/ancient are outside the 60d window, archivedLoose is archived.
    expect(unbranched.unbranched).toBe(2);
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM contexts
        WHERE project_id = $1 AND archived_at IS NULL AND created_at >= now() - interval '60 days'`,
      [projectId],
    );
    expect(unbranched.total).toBe(rows[0].n);
    expect(unbranched.total).toBe(6);
  });

  it('the unbranched share is stated even when the branch list is empty', async () => {
    const r = await TreeWalkerTiersService.getBranches(projectsScope([projectId]), undefined, pool, 1);
    expect(r.branches).toEqual([]);
    expect(r.unbranched).toEqual({ unbranched: 2, total: 6, windowDays: 60 });
  });
});

/**
 * Branch-list search (`q`) and fetch-by-id (`ids`) — multi-select 1 of 4.
 * Own fixture projects so no count above is disturbed.
 */
describeDb('TreeWalker branches: q searches all time, ids fetches named drawers', () => {
  let pool: Pool;
  let projectId: string, otherProject: string;
  let ctxSpine: string, alpha: string, foreign: string, oldTagged: string, section: string, parent: string;
  const recent: string[] = [];
  const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000);
  const scope = () => projectsScope([projectId]);

  beforeAll(async () => {
    pool = new Pool({
      user: process.env.DATABASE_USER || 'mandrel',
      host: process.env.DATABASE_HOST || 'localhost',
      database: process.env.DATABASE_NAME || 'mandrel',
      password: process.env.DATABASE_PASSWORD || '',
      port: parseInt(process.env.DATABASE_PORT || '5432'),
    });
    [projectId, otherProject] = [uuidv4(), uuidv4()];
    [alpha, foreign, oldTagged, section, parent] = [uuidv4(), uuidv4(), uuidv4(), uuidv4(), uuidv4()];
    for (const [id, name] of [[projectId, 'one'], [otherProject, 'two']]) {
      await pool.query(
        `INSERT INTO projects (id, name, description, status, created_at)
         VALUES ($1, $2, 'branch search fixture', 'active', NOW())`,
        [id, `twsearch-${name}-${Date.now()}`],
      );
    }
    const task = (id: string, project: string, title: string, tags: string[] = []) =>
      pool.query(
        `INSERT INTO tasks (id, project_id, title, status, type, tags, created_at)
         VALUES ($1, $2, $3, 'in_progress', 'feature', $4, NOW())`,
        [id, project, title, tags],
      );
    const member = async (spine: string, project: string, created: Date) => {
      const rec = uuidv4();
      await pool.query(
        `INSERT INTO contexts (id, project_id, context_type, content, tags, created_at)
         VALUES ($1, $2, 'discussion', 'member', '{}', $3)`,
        [rec, project, created],
      );
      await pool.query(
        `INSERT INTO branch_memberships
           (record_id, record_type, spine_id, spine_type, attached_to_id, attached_to_type,
            source, project_id, created_at)
         VALUES ($1, 'context', $2, 'task', $2, 'task', 'recorded', $3, $4)`,
        [rec, spine, project, created],
      );
      return rec;
    };
    await task(alpha, projectId, 'oss release alpha');
    await member(alpha, projectId, daysAgo(200));
    await task(oldTagged, projectId, 'untitled thing', ['branch:Legacy 100% done_v2']);
    await member(oldTagged, projectId, daysAgo(300));
    for (let i = 0; i < 35; i++) {
      const id = uuidv4();
      recent.push(id);
      await task(id, projectId, `recent drawer ${i}`);
      await member(id, projectId, daysAgo(1 + (i % 20)));
    }
    // a section: a spine that is itself a member of `parent`
    await task(parent, projectId, 'parent drawer');
    await task(section, projectId, 'oss release section');
    await member(section, projectId, daysAgo(2)); // placeholder leaf for section's own member
    await pool.query(
      `INSERT INTO branch_memberships
         (record_id, record_type, spine_id, spine_type, attached_to_id, attached_to_type,
          source, project_id, created_at)
       VALUES ($1, 'task', $2, 'task', $2, 'task', 'recorded', $3, NOW())`,
      [section, parent, projectId],
    );
    // a CONTEXT spine: its name is the first non-empty line, whitespace collapsed
    ctxSpine = uuidv4();
    await pool.query(
      `INSERT INTO contexts (id, project_id, context_type, content, tags, created_at)
       VALUES ($1, $2, 'discussion', E'\\n\\n  Context   spine   Zeta\\nsecond line', '{}', $3)`,
      [ctxSpine, projectId, daysAgo(120)],
    );
    const ctxLeaf = uuidv4();
    await pool.query(
      `INSERT INTO contexts (id, project_id, context_type, content, tags, created_at)
       VALUES ($1, $2, 'discussion', 'leaf', '{}', $3)`,
      [ctxLeaf, projectId, daysAgo(120)],
    );
    await pool.query(
      `INSERT INTO branch_memberships
         (record_id, record_type, spine_id, spine_type, attached_to_id, attached_to_type,
          source, project_id, created_at)
       VALUES ($1, 'context', $2, 'context', $2, 'context', 'recorded', $3, $4)`,
      [ctxLeaf, ctxSpine, projectId, daysAgo(120)],
    );
    // a drawer in ANOTHER project whose name also matches
    await task(foreign, otherProject, 'oss release alpha (foreign)');
    await member(foreign, otherProject, daysAgo(3));
  });

  afterAll(async () => {
    for (const p of [projectId, otherProject]) {
      await pool.query(`DELETE FROM branch_memberships WHERE project_id = $1`, [p]);
      await pool.query(`DELETE FROM tasks WHERE project_id = $1`, [p]);
      await pool.query(`DELETE FROM contexts WHERE project_id = $1`, [p]);
      await pool.query(`DELETE FROM projects WHERE id = $1`, [p]);
    }
    await pool.end();
  });

  it('without q the 200-day-old alpha drawer is outside the window; with q it is found (case-insensitive), total counts all matches before the cap', async () => {
    const plain = await TreeWalkerTiersService.getBranches(scope(), undefined, pool);
    expect(plain.branches.some((b) => b.spineId === alpha)).toBe(false);

    const hit = await TreeWalkerTiersService.getBranches(scope(), undefined, pool, undefined, { q: 'ALPHA' });
    expect(hit.branches.map((b) => b.spineId)).toEqual([alpha]);
    expect(hit.total).toBe(1);

    // total counts every match even past the cap
    const capped = await TreeWalkerTiersService.getBranches(
      scope(), { ...TREEWALKER_CONFIG, branchListMax: 5 }, pool, undefined, { q: 'drawer' },
    );
    expect(capped.branches.length).toBe(5);
    expect(capped.total).toBe(36); // 35 recent + 'parent drawer'
  });

  it('search matches the branch: tag name (not the title) and ignores sinceDays', async () => {
    const r = await TreeWalkerTiersService.getBranches(scope(), undefined, pool, 1, { q: 'legacy' });
    expect(r.branches.map((b) => b.spineId)).toEqual([oldTagged]);
    expect(r.branches[0].name).toBe('Legacy 100% done_v2');
    const byTitle = await TreeWalkerTiersService.getBranches(scope(), undefined, pool, undefined, { q: 'untitled' });
    expect(byTitle.branches).toEqual([]);
  });

  it("LIKE wildcards are literal: '%' matches only names containing '%'; '_' likewise", async () => {
    const pct = await TreeWalkerTiersService.getBranches(scope(), undefined, pool, undefined, { q: '%' });
    expect(pct.branches.map((b) => b.spineId)).toEqual([oldTagged]); // the only name with a literal %
    const none = await TreeWalkerTiersService.getBranches(scope(), undefined, pool, undefined, { q: '100%x' });
    expect(none.branches).toEqual([]);
    expect(none.total).toBe(0);
    const us = await TreeWalkerTiersService.getBranches(scope(), undefined, pool, undefined, { q: 'done_v2' });
    expect(us.branches.map((b) => b.spineId)).toEqual([oldTagged]);
    const usWild = await TreeWalkerTiersService.getBranches(scope(), undefined, pool, undefined, { q: 'done_v_' });
    expect(usWild.branches).toEqual([]);
  });

  it("a context spine is named by its first non-empty line, whitespace collapsed", async () => {
    const hit = await TreeWalkerTiersService.getBranches(scope(), undefined, pool, undefined, { q: 'spine zeta' });
    expect(hit.branches.map((b) => b.spineId)).toEqual([ctxSpine]);
    const miss = await TreeWalkerTiersService.getBranches(scope(), undefined, pool, undefined, { q: 'second line' });
    expect(miss.branches).toEqual([]);
  });

  it('whitespace-only q is the same list as no q', async () => {
    const plain = await TreeWalkerTiersService.getBranches(scope(), undefined, pool);
    const blank = await TreeWalkerTiersService.getBranches(scope(), undefined, pool, undefined, { q: '   ' });
    expect(blank.branches.map((b) => b.spineId)).toEqual(plain.branches.map((b) => b.spineId));
    expect(blank.total).toBe(plain.total);
  });

  it('project scope: a matching drawer in a second project is never returned, by q or by ids (empty, no error)', async () => {
    const byQ = await TreeWalkerTiersService.getBranches(scope(), undefined, pool, undefined, { q: 'foreign' });
    expect(byQ.branches).toEqual([]);
    const byIds = await TreeWalkerTiersService.getBranches(scope(), undefined, pool, undefined, { ids: [foreign] });
    expect(byIds.branches).toEqual([]);
    expect(byIds.total).toBe(0);
  });

  it('ids returns exactly those drawers (any age) regardless of sinceDays and q; short ids work; sections and bad shapes are absent', async () => {
    const r = await TreeWalkerTiersService.getBranches(
      scope(), undefined, pool, 1, { q: 'nomatch', ids: [alpha, recent[0].slice(0, 8)] },
    );
    expect(r.branches.map((b) => b.spineId).sort()).toEqual([alpha, recent[0]].sort());
    expect(r.total).toBe(2);

    const withSection = await TreeWalkerTiersService.getBranches(
      scope(), undefined, pool, undefined, { ids: [alpha, section, 'not-an-id', '%'] },
    );
    expect(withSection.branches.map((b) => b.spineId)).toEqual([alpha]);

    const allBad = await TreeWalkerTiersService.getBranches(scope(), undefined, pool, undefined, { ids: ['zzz'] });
    expect(allBad.branches).toEqual([]);
  });

  it('the controller refuses more than branchIdsMax ids with 400', async () => {
    const { TreeWalkerController } = await import('../controllers/treewalker');
    const ids = Array.from({ length: TREEWALKER_CONFIG.branchIdsMax + 1 }, () => uuidv4()).join(',');
    const res: any = { statusCode: 0, body: undefined };
    res.status = (c: number) => { res.statusCode = c; return res; };
    res.json = (b: unknown) => { res.body = b; return res; };
    await TreeWalkerController.getBranches({ query: { ids } } as any, res);
    expect(res.statusCode).toBe(400);
    expect(res.body.success).toBe(false);
  });
});
