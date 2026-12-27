import { describe, it, expect } from 'vitest';
import { activeEmbeddingColumn } from '../config/embeddingConfig.js';
import { SEARCH_ID_MATCH_SCORE_BOOST } from '../config/searchConfig.js';
import { TASK_SEARCH_TRGM_ADMIT_FLOOR } from '../config/taskConfig.js';
import { selectTaskSearchRows, TASK_SEARCH_DOCUMENT_SQL } from '../repos/taskSearchRepo.js';

const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();

function recorder(rows: any[] = []) {
  const calls: Array<{ sql: string; params?: any[] }> = [];
  return {
    calls,
    query: async (sql: string, params?: any[]) => {
      calls.push({ sql, params });
      return { rows, rowCount: rows.length };
    },
  };
}

const DOC = TASK_SEARCH_DOCUMENT_SQL;
const TAG_ARM = (i: number) => `EXISTS (SELECT 1 FROM unnest(tags) AS _tag WHERE _tag ILIKE $${i})`;

describe('selectTaskSearchRows', () => {
  it('embedder down: text score, archived filter, tag arm, ILIKE, total order, limit last', async () => {
    const rows = [{ id: 'a' }, { id: 'b' }];
    const q = recorder(rows);
    const out = await selectTaskSearchRows(q as any, {
      projectId: 'p', query: 'expiring credentials', queryEmbeddingLiteral: null, includeArchived: false, limit: 20,
    });
    expect(out).toBe(rows);
    expect(q.calls).toHaveLength(1);
    const score = `word_similarity($2, ${DOC})`;
    const hit = `(${TAG_ARM(3)})`;
    const sql = collapse(q.calls[0].sql);
    expect(sql).toContain(`${score} AS search_score`);
    expect(sql).toContain('WHERE project_id = $1 AND archived_at IS NULL AND (');
    expect(sql).toContain(`${DOC} ILIKE $4`);
    expect(sql).toContain(`> ${TASK_SEARCH_TRGM_ADMIT_FLOOR} OR (${TAG_ARM(3)}) )`);
    expect(sql).toContain(
      `ORDER BY (${score} + CASE WHEN (${hit}) THEN ${SEARCH_ID_MATCH_SCORE_BOOST} ELSE 0 END) DESC, created_at DESC, id DESC LIMIT $5`,
    );
    expect(q.calls[0].params).toEqual(['p', 'expiring credentials', '%expiring credentials%', '%expiring credentials%', 20]);
  });

  it('embedded with includeArchived: floored cosine on $3::vector and no archived predicate', async () => {
    const q = recorder();
    await selectTaskSearchRows(q as any, {
      projectId: 'p', query: 'expiring credentials', queryEmbeddingLiteral: '[0.1,0.2]', includeArchived: true, limit: 7,
    });
    const col = activeEmbeddingColumn();
    const sql = collapse(q.calls[0].sql);
    expect(sql).toContain(`CASE WHEN ${col} IS NULL THEN 0 ELSE 1 - (${col} <=> $3::vector) END AS search_score`);
    expect(sql).not.toContain('archived_at');
    expect(sql).toContain('WHERE project_id = $1 AND (');
    expect(sql).toContain(`${DOC} ILIKE $5`);
    expect(sql).toContain('LIMIT $6');
    expect(q.calls[0].params).toEqual([
      'p', 'expiring credentials', '[0.1,0.2]', '%expiring credentials%', '%expiring credentials%', 7,
    ]);
  });

  it('id8 query: the id-prefix arm comes before the tag arm and the limit is bound last', async () => {
    const q = recorder();
    await selectTaskSearchRows(q as any, {
      projectId: 'p', query: '0a1b2c3d', queryEmbeddingLiteral: null, includeArchived: false, limit: 5,
    });
    const sql = collapse(q.calls[0].sql);
    const idArm = "REPLACE(id::text, '-', '') LIKE $3 || '%'";
    expect(sql).toContain(`(${idArm} OR ${TAG_ARM(4)})`);
    expect(sql).toContain(`${DOC} ILIKE $5`);
    expect(sql).toContain('LIMIT $6');
    expect(q.calls[0].params).toEqual(['p', '0a1b2c3d', '0a1b2c3d', '%0a1b2c3d%', '%0a1b2c3d%', 5]);
  });
});
