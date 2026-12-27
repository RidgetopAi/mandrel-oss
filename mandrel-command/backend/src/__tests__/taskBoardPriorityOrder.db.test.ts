/**
 * DB-integration test: the Command board's task list sorts `urgent` ABOVE
 * `high`, `high` above `medium`, `medium` above `low`. The queue ORDER BY
 * used a hand-copied `CASE t.priority` with no `critical` arm (NULL rank → last, below
 * `low`). It is now built from the rank declared in @mandrel/contracts.
 */
import { Pool } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { TaskService } from '../services/task';
import { projectsScope } from '../services/projectListScope';
import { describeDb } from './helpers/dbContractGate';

describeDb('Command task list priority order (DB integration)', () => {
  let pool: Pool;
  let projectId: string;

  beforeAll(async () => {
    pool = new Pool({
      user: process.env.DATABASE_USER || 'mandrel',
      host: process.env.DATABASE_HOST || 'localhost',
      database: process.env.DATABASE_NAME || 'mandrel',
      password: process.env.DATABASE_PASSWORD || '',
      port: parseInt(process.env.DATABASE_PORT || '5432'),
    });
    projectId = uuidv4();
    await pool.query(`INSERT INTO projects (id, name, status) VALUES ($1, $2, 'active')`, [
      projectId,
      `prio-order-${projectId.slice(0, 8)}`,
    ]);
    // Newest row is the LEAST important, so created_at DESC alone cannot fake the order.
    const order = ['urgent', 'high', 'medium', 'low'];
    for (let i = 0; i < order.length; i++) {
      await pool.query(
        `INSERT INTO tasks (project_id, title, type, priority, status, stage, created_at)
         VALUES ($1, $2, 'general', $3, 'todo', 'draft', now() - ($4 || ' minutes')::interval)`,
        [projectId, `t-${order[i]}`, order[i], String(order.length - i)],
      );
    }
  });

  afterAll(async () => {
    await pool.query('DELETE FROM tasks WHERE project_id = $1', [projectId]);
    await pool.query('DELETE FROM projects WHERE id = $1', [projectId]);
    await pool.end();
  });

  it('lists urgent > high > medium > low', async () => {
    const { tasks } = await TaskService.getTasks({ scope: projectsScope([projectId]), limit: 100 });
    const p = tasks.map((t) => t.priority as string);
    expect(p).toHaveLength(4);
    const first = (x: string) => p.indexOf(x);
    expect(first('urgent')).toBeLessThan(first('high'));
    expect(first('high')).toBeLessThan(first('medium'));
    expect(first('medium')).toBeLessThan(first('low'));
  });
});
