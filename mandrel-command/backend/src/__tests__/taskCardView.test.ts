/**
 * taskCardView.test.ts — the card view of `GET /api/tasks` (`?view=card`): the projection
 * itself (size + preserved fields + no mutation) and the controller wiring (only the exact
 * value `card` projects). DB-free: `TaskService.getTasks` and the scope resolver are mocked.
 */
import { TaskController } from '../controllers/task';
import { TaskService } from '../services/task';
import { toCardRows } from '../config/taskCardView';

jest.mock('../services/projectListScope', () => ({
  resolveListScope: jest.fn().mockResolvedValue({ kind: 'all' }),
  resolveCallerScope: jest.fn(),
}));

function fixtureRows(n = 60): any[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `row-${i}`,
    title: `Punch ${i}`,
    description: 'a description',
    status: 'in_progress',
    stage: 'claimed',
    tags: ['punch', `n:${i}`],
    metadata: {
      noteLog: [{ at: '2026-12-01', text: 'n'.repeat(1000) }],
      descriptionHistory: [{ text: 'h'.repeat(5000) }], // reserved-port-ok: string length, not a port
      other: { keep: true },
      punch: {
        walkthrough: 'w'.repeat(15000),
        doneWhen: 'd'.repeat(500),
        proofKind: 'test',
      },
    },
  }));
}

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), 'utf8');

describe('card view projection', () => {
  it('shrinks 60 heavy rows below 200 kB (unprojected is over 1 MB), keeping card fields', () => {
    const rows = fixtureRows();
    const before = JSON.parse(JSON.stringify(rows));
    expect(bytes(rows)).toBeGreaterThan(1_000_000);

    const out = toCardRows(rows);

    expect(bytes(out)).toBeLessThan(200_000);
    expect(rows).toEqual(before); // input not mutated
    out.forEach((r, i) => {
      const src = rows[i];
      for (const k of ['id', 'title', 'description', 'status', 'stage', 'tags'] as const) {
        expect(r[k]).toEqual(src[k]);
      }
      expect(r.metadata.noteLog).toEqual(src.metadata.noteLog);
      expect(r.metadata.other).toEqual(src.metadata.other);
      expect(r.metadata.punch.doneWhen).toEqual(src.metadata.punch.doneWhen);
      expect(r.metadata.punch.proofKind).toEqual(src.metadata.punch.proofKind);
      expect(r.metadata.punch).not.toHaveProperty('walkthrough');
      expect(r.metadata).not.toHaveProperty('descriptionHistory');
    });
  });

  it('passes rows without metadata or punch through', () => {
    const rows: any[] = [{ id: 'a' }, { id: 'b', metadata: null }, { id: 'c', metadata: { x: 1 } }];
    expect(toCardRows(rows)).toEqual(rows);
  });
});

describe('GET /api/tasks controller wiring', () => {
  afterEach(() => jest.restoreAllMocks());

  async function call(query: Record<string, unknown>) {
    const rows = fixtureRows(3);
    jest.spyOn(TaskService, 'getTasks').mockResolvedValue({ tasks: rows, total: 3 } as any);
    const res: any = { json: jest.fn(), status: jest.fn().mockReturnThis() };
    await TaskController.getTasks({ query, user: { username: 'tester' } } as any, res);
    return { rows, body: res.json.mock.calls[0][0] };
  }

  it('view=card returns rows without the walkthrough', async () => {
    const { body } = await call({ view: 'card' });
    expect(body.data.total).toBe(3);
    for (const r of body.data.tasks) {
      expect(r.metadata.punch).not.toHaveProperty('walkthrough');
      expect(r.metadata).not.toHaveProperty('descriptionHistory');
    }
  });

  it.each([[{}], [{ view: 'full' }], [{ view: 'bogus' }]])('query %j returns the service rows unchanged', async (q) => {
    const { rows, body } = await call(q);
    expect(body.data.tasks).toEqual(rows);
    expect(body.data.tasks[0].metadata.punch.walkthrough).toBeDefined();
  });
});
