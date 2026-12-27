/**
 * project list suggests a next page only while rows remain past the page shown, and the
 * suggested offset is the first row not yet shown. structuredContent is unchanged.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../handlers/project.js', () => ({
  projectHandler: {
    listProjects: vi.fn(async () =>
      Array.from({ length: 26 }, (_, i) => ({
        id: `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`,
        name: `proj-${i}`,
        description: `desc ${i}`,
        status: 'active',
        isActive: false,
        contextCount: 0,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      }))),
  },
}));

import { projectRoutes } from '../routes/project.routes.js';
import { testCallContext } from './helpers/testCallContext.js';

async function list(offset: number, limit: number) {
  const res: any = await projectRoutes.handleList({ offset, limit }, { sessionId: 'paging-hint', call: testCallContext() } as any);
  const text = res.content.map((c: any) => c.text).join('\n');
  const m = text.match(/offset:\s*(\d+)/);
  return { res, text, suggested: m ? Number(m[1]) : null };
}

describe('project list next-page suggestion', () => {
  it.each([
    [0, 20, 20],
    [5, 10, 15],
    [0, 25, 25],
  ])('offset %i limit %i suggests %i', async (offset, limit, expected) => {
    expect((await list(offset, limit)).suggested).toBe(expected);
  });

  it.each([
    [20, 20], [20, 6], [16, 10], [26, 20], [40, 20], [0, 26], [0, 100],
  ])('offset %i limit %i suggests no offset', async (offset, limit) => {
    expect((await list(offset, limit)).suggested).toBeNull();
  });

  it('leaves structuredContent paging fields unchanged', async () => {
    const pick = (r: any) => {
      const { total, returned, offset, limit, truncated } = r.structuredContent;
      return { total, returned, offset, limit, truncated };
    };
    expect(pick((await list(0, 20)).res)).toEqual({ total: 26, returned: 20, offset: 0, limit: 20, truncated: true });
    expect(pick((await list(20, 20)).res)).toEqual({ total: 26, returned: 6, offset: 20, limit: 20, truncated: true });
  });
});
