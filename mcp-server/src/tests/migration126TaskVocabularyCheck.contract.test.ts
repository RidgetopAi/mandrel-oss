/**
 * CHECK constraints on tasks.type / tasks.priority. Every claim is made against the lane DB migrated to head:
 *
 *   (1) Both constraints exist, are validated, and the updated_at trigger is enabled.
 *   (2) REJECTION: a raw INSERT with type bugfix / documentation or priority critical fails 23514,
 *       while task_create through the public tool path still accepts bugfix / documentation and stores
 *       bug / docs.
 *   (3) ONE DEFINITION: both constraint definitions equal TASK_TYPES / TASK_PRIORITIES, and the tool
 *       params accept exactly the canonical sets (plus the coerced spellings for type).
 *
 * ISOLATION: everything that seeds rows raw runs in a transaction that always ROLLBACKs.
 */
import { describe, test, expect } from 'vitest';
import type { PoolClient } from 'pg';
import { db } from '../config/database.js';
import { validateToolArguments } from '../middleware/validation.js';
import { routeExecutor } from './helpers/routeExecutorServiceCall.js';
import {
  TASK_PRIORITIES,
  TASK_TYPES,
  TASK_TYPE_CANONICAL,
} from '../config/taskPriorityConfig.js';

const TYPE_CHECK = 'tasks_type_check';
const PRIORITY_CHECK = 'tasks_priority_check';
const LONG_AGO = '2020-01-02T03:04:05Z';

async function inRolledBackTx(fn: (c: PoolClient) => Promise<void>) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await fn(client);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

async function newProject(c: { query: PoolClient['query'] }): Promise<string> {
  return (await c.query(`INSERT INTO projects (name) VALUES ($1) RETURNING id`, [`m126-${Math.random()}`])).rows[0].id;
}

async function rawTask(c: { query: PoolClient['query'] }, projectId: string, title: string, type: string, priority: string) {
  return (
    await c.query(
      `INSERT INTO tasks (project_id, title, type, priority, status, stage, updated_at)
       VALUES ($1, $2, $3, $4, 'todo', 'draft', $5) RETURNING id`,
      [projectId, title, type, priority, LONG_AGO],
    )
  ).rows[0].id as string;
}

async function constraintDefs(q: { query: PoolClient['query'] }) {
  const r = await q.query(
    `SELECT conname, convalidated, pg_get_constraintdef(oid) AS def
       FROM pg_constraint WHERE conrelid = 'public.tasks'::regclass AND conname = ANY($1)`,
    [[TYPE_CHECK, PRIORITY_CHECK]],
  );
  return Object.fromEntries(r.rows.map((x: any) => [x.conname, x])) as Record<string, { convalidated: boolean; def: string }>;
}

/** The quoted literals of a constraint definition, as a sorted set. */
function literals(def: string): string[] {
  return [...def.matchAll(/'([^']+)'::/g)].map((m) => m[1]).sort();
}

describe('constraints present and validated', () => {
  test('both CHECK constraints exist and are validated; the updated_at trigger is enabled', async () => {
    const defs = await constraintDefs(db);
    expect(Object.keys(defs).sort()).toEqual([PRIORITY_CHECK, TYPE_CHECK]);
    expect(defs[TYPE_CHECK].convalidated).toBe(true);
    expect(defs[PRIORITY_CHECK].convalidated).toBe(true);
    const trg = await db.query(
      `SELECT tgenabled FROM pg_trigger WHERE tgrelid='public.tasks'::regclass AND tgname='trigger_update_tasks_updated_at'`,
    );
    expect(trg.rows[0].tgenabled).toBe('O');
  });
});

describe('the constraints reject non-canonical values; the tool edge still coerces', () => {
  test.each([
    ['type', 'bugfix'],
    ['type', 'documentation'],
    ['priority', 'critical'],
  ])('raw INSERT with %s %s fails 23514', async (col, val) => {
    await inRolledBackTx(async (c) => {
      const p = await newProject(c);
      await c.query('SAVEPOINT s');
      const type = col === 'type' ? val : 'general';
      const priority = col === 'priority' ? val : 'medium';
      await expect(rawTask(c, p, 'x', type, priority)).rejects.toMatchObject({ code: '23514' });
      await c.query('ROLLBACK TO SAVEPOINT s');
    });
  });

  test.each([
    ['bugfix', 'bug'],
    ['documentation', 'docs'],
  ])('task_create type %s still succeeds and stores %s', async (old, canon) => {
    const projectId = await newProject(db);
    try {
      const resp = await routeExecutor('task_create', validateToolArguments('task_create', { projectId, title: `m126-${old}`, type: old }));
      expect(resp.isError, JSON.stringify(resp.content)).toBeFalsy();
      const id = (resp.content?.[0]?.text ?? '').match(/ID: ([0-9a-f-]{36})/)![1];
      expect((await db.query(`SELECT type FROM tasks WHERE id = $1`, [id])).rows[0].type).toBe(canon);
    } finally {
      await db.query(`DELETE FROM tasks WHERE project_id = $1`, [projectId]);
      await db.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    }
  });
});

describe('one definition: constraints, config and tool params agree', () => {
  test('constraint value sets equal TASK_TYPES / TASK_PRIORITIES', async () => {
    const defs = await constraintDefs(db);
    expect(literals(defs[TYPE_CHECK].def)).toEqual([...TASK_TYPES].sort());
    expect(literals(defs[PRIORITY_CHECK].def)).toEqual([...TASK_PRIORITIES].sort());
  });

  test('task_create accepts exactly TASK_TYPES + the coerced spellings, and exactly TASK_PRIORITIES', () => {
    const accepts = (field: 'type' | 'priority', v: string) => {
      try {
        validateToolArguments('task_create', { projectId: 'p', title: 'x', [field]: v });
        return true;
      } catch {
        return false;
      }
    };
    const candidates = [
      ...TASK_TYPES, ...Object.keys(TASK_TYPE_CANONICAL), 'testing', 'database', 'critical', 'nope',
      ...TASK_PRIORITIES,
    ];
    const typeAccepted = [...new Set(candidates)].filter((v) => accepts('type', v)).sort();
    expect(typeAccepted).toEqual([...TASK_TYPES, ...Object.keys(TASK_TYPE_CANONICAL)].sort());
    const prioAccepted = [...new Set(candidates)].filter((v) => accepts('priority', v)).sort();
    expect(prioAccepted).toEqual([...TASK_PRIORITIES].sort());
  });
});
