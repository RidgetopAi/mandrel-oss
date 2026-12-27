/**
 * linksRepo contract — every repo function driven on the disposable migrated lane database,
 * twice: with the process pool, and with a client inside an open transaction (rolled back).
 * Expected values are literals.
 */
import { describe, test, expect, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { db } from '../config/database.js';
import type { Queryable } from '../infra/db/unitOfWork.js';
import {
  insertLinkIfAbsent,
  readLinkByTriple,
  deleteLinkByTriple,
  readEdgesOf,
  mergeLinkMetadata,
  linkExists,
  deleteLinkById,
  repointLink,
  deleteCrossLaneSupersedes,
  appendLinkChanges,
} from '../repos/linksRepo.js';

const STAMP = Date.now();
const projectIds: string[] = [];

async function newProject(q: Queryable, label: string): Promise<string> {
  const r = await q.query(`INSERT INTO projects (name) VALUES ($1) RETURNING id`, [`links-repo-${label}-${STAMP}`]);
  projectIds.push(r.rows[0].id);
  return r.rows[0].id;
}

function base(projectId: string, over: Partial<Parameters<typeof insertLinkIfAbsent>[1]> = {}) {
  return {
    fromId: randomUUID(),
    fromType: 'task',
    toId: randomUUID(),
    toType: 'decision',
    edgeType: 'informs',
    projectId,
    createdBy: 'tester',
    mintVia: 'link-tool',
    metadata: {},
    ...over,
  };
}

async function metadataOf(q: Queryable, id: string): Promise<unknown> {
  return (await q.query(`SELECT metadata FROM links WHERE id = $1`, [id])).rows[0]?.metadata;
}

afterAll(async () => {
  for (const id of projectIds) {
    await db.query(`DELETE FROM links WHERE project_id = $1`, [id]);
    await db.query(`DELETE FROM contexts WHERE project_id = $1`, [id]);
    await db.query(`DELETE FROM projects WHERE id = $1`, [id]);
  }
  await db.end?.();
});

function scenarios(label: string, withQ: (fn: (q: Queryable) => Promise<void>) => Promise<void>) {
  describe(`linksRepo on ${label}`, () => {
    test('insert reads mint_via and provenance_class back; a second insert adds nothing and the conflict read returns the first row', () =>
      withQ(async (q) => {
        const p = await newProject(q, `ins-${label}`);
        const first = base(p, { mintVia: 'link-tool', metadata: { k: 'v' } });
        const row = await insertLinkIfAbsent(q, first);
        expect(row).not.toBeNull();
        expect(row!.mint_via).toBe('link-tool');
        expect(row!.provenance_class).toBe('declared');
        expect(await metadataOf(q, row!.id)).toEqual({ k: 'v' });

        const again = await insertLinkIfAbsent(q, { ...first, mintVia: 'inference', createdBy: 'other' });
        expect(again).toBeNull();
        const count = await q.query(`SELECT count(*)::int AS n FROM links WHERE from_id = $1`, [first.fromId]);
        expect(count.rows[0].n).toBe(1);

        const existing = await readLinkByTriple(q, first);
        expect(existing).toEqual({ id: row!.id, mint_via: 'link-tool', provenance_class: 'declared' });

        const guessed = await insertLinkIfAbsent(q, base(p, { mintVia: 'inference', edgeType: 'related_to' }));
        expect(guessed!.provenance_class).toBe('guessed');
        expect(await readLinkByTriple(q, { fromId: randomUUID(), toId: randomUUID(), edgeType: 'informs' })).toBeNull();
      }));

    test('delete: a non-matching created_by removes nothing; a matching one removes one row and returns id + to_type', () =>
      withQ(async (q) => {
        const p = await newProject(q, `del-${label}`);
        const e = base(p, { createdBy: 'auto:x', toType: 'context' });
        const row = await insertLinkIfAbsent(q, e);

        const miss = await deleteLinkByTriple(q, { ...e, createdBy: 'someone-else' });
        expect(miss).toBeNull();
        expect(await linkExists(q, e)).toBe(true);

        const hit = await deleteLinkByTriple(q, { ...e, createdBy: 'auto:x' });
        expect(hit).toEqual({ id: row!.id, to_type: 'context', mint_via: 'link-tool', provenance_class: 'declared' });
        expect(await linkExists(q, e)).toBe(false);

        const e2 = base(p);
        const row2 = await insertLinkIfAbsent(q, e2);
        const hit2 = await deleteLinkByTriple(q, e2);
        expect(hit2!.id).toBe(row2!.id);
        expect(hit2!.to_type).toBe('decision');
        expect(await deleteLinkByTriple(q, e2)).toBeNull();
      }));

    test('edge read: both directions, with and without an edge-type filter, oldest first', () =>
      withQ(async (q) => {
        const p = await newProject(q, `read-${label}`);
        const hub = randomUUID();
        const a = await insertLinkIfAbsent(q, base(p, { fromId: hub, edgeType: 'informs', toType: 'decision' }));
        const b = await insertLinkIfAbsent(q, base(p, { fromId: hub, edgeType: 'caused', toType: 'context' }));
        const c = await insertLinkIfAbsent(q, base(p, { fromId: hub, edgeType: 'informs', toType: 'task' }));
        const inbound = await insertLinkIfAbsent(q, base(p, { toId: hub, fromType: 'context', toType: 'task', edgeType: 'caused' }));
        // created_at is now() — identical inside one transaction — so pin an order explicitly.
        await q.query(`UPDATE links SET created_at = '2020-01-03T00:00:00Z' WHERE id = $1`, [a!.id]);
        await q.query(`UPDATE links SET created_at = '2020-01-01T00:00:00Z' WHERE id = $1`, [b!.id]);
        await q.query(`UPDATE links SET created_at = '2020-01-02T00:00:00Z' WHERE id = $1`, [c!.id]);

        const out = await readEdgesOf(q, hub, 'out');
        expect(out.map((r) => r.id)).toEqual([b!.id, c!.id, a!.id]);
        expect(out.map((r) => r.conn_type)).toEqual(['context', 'task', 'decision']);
        expect(out.map((r) => r.edge_type)).toEqual(['caused', 'informs', 'informs']);
        expect(out[0]).toMatchObject({ mint_via: 'link-tool', provenance_class: 'declared', metadata: {} });

        const outInforms = await readEdgesOf(q, hub, 'out', ['informs']);
        expect(outInforms.map((r) => r.id)).toEqual([c!.id, a!.id]);
        expect((await readEdgesOf(q, hub, 'out', ['informs', 'caused'])).length).toBe(3);
        expect((await readEdgesOf(q, hub, 'out', [])).length).toBe(3);
        expect((await readEdgesOf(q, hub, 'out', ['supersedes'])).length).toBe(0);

        const inn = await readEdgesOf(q, hub, 'in');
        expect(inn.map((r) => r.id)).toEqual([inbound!.id]);
        expect(inn[0].conn_type).toBe('context');
        expect(inn[0].edge_type).toBe('caused');
        expect((await readEdgesOf(q, hub, 'in', ['informs'])).length).toBe(0);
      }));

    test('metadata merge keeps existing keys; repoint moves to_id and merges; delete by id', () =>
      withQ(async (q) => {
        const p = await newProject(q, `merge-${label}`);
        const row = await insertLinkIfAbsent(q, base(p, { metadata: { a: 1, b: 2 } }));
        await mergeLinkMetadata(q, row!.id, { b: 3, c: 4 });
        expect(await metadataOf(q, row!.id)).toEqual({ a: 1, b: 3, c: 4 });

        const newTo = randomUUID();
        const e = base(p, { metadata: { keep: 'yes', n: 1 } });
        const r2 = await insertLinkIfAbsent(q, e);
        await repointLink(q, r2!.id, newTo, { n: 2, repointedFrom: e.toId });
        const moved = await q.query(`SELECT to_id, metadata FROM links WHERE id = $1`, [r2!.id]);
        expect(moved.rows[0].to_id).toBe(newTo);
        expect(moved.rows[0].metadata).toEqual({ keep: 'yes', n: 2, repointedFrom: e.toId });
        expect(await linkExists(q, { fromId: e.fromId, toId: newTo, edgeType: 'informs' })).toBe(true);
        expect(await linkExists(q, e)).toBe(false);

        expect(await deleteLinkById(q, r2!.id)).toBe(1);
        expect(await deleteLinkById(q, r2!.id)).toBe(0);
      }));

    test('cross-lane delete removes only the cross-lane auto-minted supersedes edge', () =>
      withQ(async (q) => {
        const p = await newProject(q, `lane-${label}`);
        const ctx = async (tags: string[]) =>
          (
            await q.query(
              `INSERT INTO contexts (project_id, context_type, content, tags) VALUES ($1, 'handoff', 'x', $2) RETURNING id`,
              [p, tags]
            )
          ).rows[0].id as string;
        const main = await ctx([]);
        const res = await ctx(['ws:research']);
        const res2 = await ctx(['ws:research']);
        const named = await ctx(['ws:research']);
        const edge = (from: string, to: string, createdBy: string, metadata = {}) =>
          insertLinkIfAbsent(q, {
            ...base(p, { fromId: from, toId: to, fromType: 'context', toType: 'context', edgeType: 'supersedes', createdBy, metadata }),
          });
        const crossAuto = await edge(res, main, 'auto:sup');
        const sameLane = await edge(res2, res, 'auto:sup');
        const crossOther = await edge(res2, main, 'manual:someone');
        const crossKept = await edge(named, main, 'auto:sup', { predecessor_source: 'supersedes-tag' });
        const crossClaimed = await edge(named, res, 'auto:sup', { predecessor_source: 'context-tag' });

        const removed = await deleteCrossLaneSupersedes(q, {
          createdBy: 'auto:sup',
          lanePrefix: 'ws:',
          defaultLane: 'main',
          keepPredecessorSources: ['supersedes-tag'],
        });
        // crossAuto is removed; crossClaimed shares lane `research` with its target so it stays too.
        expect(removed).toBe(1);
        const left = (await q.query(`SELECT id FROM links WHERE project_id = $1 ORDER BY id`, [p])).rows.map((r) => r.id).sort();
        expect(left).toEqual([sameLane!.id, crossOther!.id, crossKept!.id, crossClaimed!.id].sort());
        expect(left).not.toContain(crossAuto!.id);
      }));

    test('changes-append keeps the newest entries, in order, up to the cap', () =>
      withQ(async (q) => {
        const p = await newProject(q, `chg-${label}`);
        const row = await insertLinkIfAbsent(
          q,
          base(p, { edgeType: 'worked_on', metadata: { keep: 'k', changes: [{ n: 1 }, { n: 2 }, { n: 3 }] } })
        );
        await appendLinkChanges(q, row!.id, [{ n: 4 }, { n: 5 }], 4);
        expect(await metadataOf(q, row!.id)).toEqual({ keep: 'k', changes: [{ n: 2 }, { n: 3 }, { n: 4 }, { n: 5 }] });
        await appendLinkChanges(q, row!.id, [{ n: 6 }], 10);
        expect(await metadataOf(q, row!.id)).toEqual({
          keep: 'k',
          changes: [{ n: 2 }, { n: 3 }, { n: 4 }, { n: 5 }, { n: 6 }],
        });
        const fresh = await insertLinkIfAbsent(q, base(p, { edgeType: 'worked_on', metadata: {} }));
        await appendLinkChanges(q, fresh!.id, [{ n: 1 }], 3);
        expect(await metadataOf(q, fresh!.id)).toEqual({ changes: [{ n: 1 }] });
      }));
  });
}

scenarios('a pool', async (fn) => fn(db));

scenarios('a client in an open transaction', async (fn) => {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await fn(client);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});
