/**
 * WHEN THE NODE CAP BITES, recall_thread KEEPS A BRANCH'S NEWEST MEMBERS.
 *
 * WHAT WENT WRONG. A branch spine reaches every member through the same edge type with no
 * weight, so the frontier ranking's last tie-break (discovery order = oldest edge first)
 * decided alone and the cap kept the OLDEST members. The default walk and `altitude:
 * current` (same traversal) returned a frozen oldest set while the branch kept growing.
 *
 * THE PROPERTY. Among equally ranked candidates the reaching edge's MINT TIME decides,
 * newest first. The fixture is one anchor and THREAD_CONFIG.maxNodes + 20 members joined by
 * `informs` edges, every record and edge stamped one minute after the previous. The cap is
 * read from THREAD_CONFIG, never typed, so the test follows a retuned default.
 *
 * Embedding service mocked → deterministic + offline (mirrors threadTruncationResumable).
 */

import { describe, test, expect, beforeAll, afterAll, vi } from 'vitest';
import { embedDim, zeroEmbedding } from './helpers/embedGeometry.js';

vi.unmock('crypto');
vi.unmock('node:crypto');

vi.mock('../services/embedding.js', () => ({
  embeddingService: {
    generateEmbedding: vi.fn(async () => ({
      embedding: zeroEmbedding(),
      dimensions: embedDim(),
      model: 'stub',
    })),
  },
}));

import { db } from '../config/database.js';
import { routeExecutor } from './helpers/routeExecutorWithCall.js';
import { validateToolArguments } from '../middleware/validation.js';
import { THREAD_CONFIG } from '../config/threadConfig.js';

const STAMP = Date.now();
const CONN = `cap-newest-conn-${STAMP}`;
const PROJ_NAME = `cap-newest-P-${STAMP}`;
const MEMBER_COUNT = THREAD_CONFIG.maxNodes + 20;
const MINUTE_MS = 60_000;

let projectId: string;
let anchor: string;
/** Members oldest → newest; index i was minted i+1 minutes after the anchor. */
const members: string[] = [];

async function viaTool(toolName: string, rawArgs: any): Promise<any> {
  const validated = validateToolArguments(toolName, rawArgs);
  return routeExecutor(toolName, validated, { connectionId: CONN });
}
const responseText = (resp: any): string => resp?.content?.map((c: any) => c.text).join('\n') ?? '';

describe('recall_thread cap keeps the NEWEST members of a big branch', () => {
  beforeAll(async () => {
    projectId = (
      await db.query(
        `INSERT INTO projects (name, description) VALUES ($1, 'thread cap keeps newest contract') RETURNING id`,
        [PROJ_NAME]
      )
    ).rows[0].id;
    await routeExecutor('project_switch', { project: projectId }, { connectionId: CONN });

    const store = async (content: string): Promise<string> =>
      (await viaTool('context_store', { content, type: 'planning' })).structuredContent.context.id;

    anchor = await store('cap-newest spine ANCHOR (the oldest record)');
    for (let i = 0; i < MEMBER_COUNT; i++) {
      const m = await store(`cap-newest spine member ${String(i).padStart(4, '0')}`);
      members.push(m);
      await viaTool('link', { from: anchor, fromType: 'context', to: m, toType: 'context', edgeType: 'informs' });
    }

    // Stamp every record and every edge one minute after the previous (anchor = minute 0).
    const base = Date.now() - (MEMBER_COUNT + 10) * MINUTE_MS;
    const ids = [anchor, ...members];
    const stamps = ids.map((_, i) => new Date(base + i * MINUTE_MS).toISOString());
    await db.query(
      `UPDATE contexts c SET created_at = t.ts::timestamptz FROM unnest($1::uuid[], $2::text[]) AS t(id, ts) WHERE c.id = t.id`,
      [ids, stamps]
    );
    await db.query(
      `UPDATE links l SET created_at = t.ts::timestamptz FROM unnest($1::uuid[], $2::text[]) AS t(id, ts)
        WHERE l.from_id = $3 AND l.to_id = t.id AND l.edge_type = 'informs'`,
      [members, stamps.slice(1), anchor]
    );
  }, 600_000);

  afterAll(async () => {
    try {
      await db.query('DELETE FROM links WHERE project_id = $1', [projectId]);
      await db.query('DELETE FROM contexts WHERE project_id = $1', [projectId]);
      await db.query('DELETE FROM technical_decisions WHERE project_id = $1', [projectId]);
      await db.query('DELETE FROM tasks WHERE project_id = $1', [projectId]);
      await db.query('DELETE FROM sessions WHERE project_id = $1', [projectId]);
      await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
    } catch { /* ignore */ }
    await db.end();
  });

  test('control — with maxNodes above the branch size the whole branch is returned untruncated', async () => {
    const r = await viaTool('recall_thread', { anchor, altitude: 'headline', maxNodes: MEMBER_COUNT + 5 });
    const sc = r.structuredContent;
    expect(MEMBER_COUNT + 5).toBeLessThanOrEqual(THREAD_CONFIG.maxNodesCeiling);
    expect(sc.truncated).toBe(false);
    expect(sc.nodes.length).toBe(MEMBER_COUNT + 1);
    expect(new Set(sc.nodes.map((n: any) => n.id))).toEqual(new Set([anchor, ...members]));
  });

  test('at the DEFAULT cap the anchor and the newest maxNodes-1 members survive; the oldest are dropped', async () => {
    const r = await viaTool('recall_thread', { anchor, altitude: 'headline' });
    const sc = r.structuredContent;
    const keep = THREAD_CONFIG.maxNodes - 1;
    const dropped = MEMBER_COUNT - keep;

    expect(sc.truncated).toBe(true);
    expect(sc.nodes.length).toBe(THREAD_CONFIG.maxNodes);
    const got = new Set(sc.nodes.map((n: any) => n.id));
    expect(got.has(anchor)).toBe(true);
    expect(new Set([...got].filter((id) => id !== anchor))).toEqual(new Set(members.slice(-keep)));
    expect(got.has(members[0])).toBe(false);
    expect(sc.truncatedCount).toBe(dropped);
    expect(responseText(r)).toContain(`${dropped} more reachable`);
  });

  test('altitude current leads its recentContexts with the NEWEST member', async () => {
    const r = await viaTool('recall_thread', { anchor, altitude: 'current' });
    const items = r.structuredContent.currentState.recentContexts.items;
    expect(items.length).toBeGreaterThan(0);
    expect(items[0].id).toBe(members[members.length - 1]);
  });
});
