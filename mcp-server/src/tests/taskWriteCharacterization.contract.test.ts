/**
 * task_create / task_details / task_delete / task_restore CHARACTERIZATION — pins what the
 * shipped entry (validate → routeExecutor) returns today, case by case, against COMMITTED
 * literals, so the create / read-one / archive / restore SQL can move between modules with a
 * test that fails on any behavioural drift: the same file passes on the tree before the move
 * and after it. Task claims are ENABLED for the whole file.
 *
 * Each case records the returned body (isError, the text, the structured payload) and the
 * resulting row columns read straight from the lane database. Ids are masked to labels
 * (UUID → label), instants to <ts>; claim tokens and the embedding vector are never recorded.
 * Real Postgres, migrated by the real runner. CHAR_DUMP=<file> records an observation run
 * instead of asserting.
 */
import { appendFileSync } from 'node:fs';
import { describe, test, expect, beforeAll, afterAll } from 'vitest';

import { db } from '../config/database.js';
import { TASK_CLAIM_CONFIG } from '../config/claimConfig.js';
import { validateToolArguments } from '../middleware/validation.js';
import { routeExecutor } from './helpers/routeExecutorServiceCall.js';

/** Committed literals, filled from a reviewed observation run. */
const EXPECTED: Record<string, unknown> = {
    "create defaults": {
      "body": {
        "isError": false,
        "text": "Task created successfully! \"create-defaults\"\nType: general | Priority: medium | Status: todo\nID: created-defaults\nhttps://command.test.invalid/r/created-defaults~\nProject: '<project-name>' (<project>)",
        "structured": {
          "action": "created",
          "task": {
            "id": "created-defaults",
            "url": "https://command.test.invalid/r/created-defaults~",
            "title": "create-defaults",
            "type": "general",
            "status": "todo",
            "stage": "draft",
            "priority": "medium",
            "assignedTo": null,
            "createdBy": "char-actor",
            "tags": [],
            "dependencies": [],
            "description": null,
            "progress": 0,
            "metadata": {},
            "createdAt": "<ts>",
            "updatedAt": "<ts>",
            "startedAt": null,
            "completedAt": null,
            "closedAt": null,
            "blockedOn": null,
            "dueAt": null,
            "archivedAt": null,
            "branchTags": [],
            "version": 0,
            "claimActor": null,
            "claimExpiresAt": null,
            "claimLive": false,
            "tagWarnings": [],
            "edgesMinted": 0,
            "mintedBySource": {
              "tags": 0,
              "dependencies": 0,
              "links": 0,
              "parent": 0,
              "positional": 0
            },
            "edgeSkips": [],
            "linkWarnings": []
          },
          "ok": true
        }
      },
      "row": {
        "title": "create-defaults",
        "description": null,
        "type": "general",
        "priority": "medium",
        "status": "todo",
        "stage": "draft",
        "assigned_to": null,
        "created_by": "char-actor",
        "tags": [],
        "dependencies": [],
        "metadata": {},
        "version": 0,
        "archived": false,
        "claim_held": false,
        "claim_actor": null,
        "claim_has_expiry": false,
        "in_project": true,
        "embedded": true
      }
    },
    "create full": {
      "body": {
        "isError": false,
        "text": "Task created successfully! \"create-full\"\nType: bug | Priority: high | Status: todo\nID: created-full\nhttps://command.test.invalid/r/created-full~\nEdges minted: 1\nProject: '<project-name>' (<project>)",
        "structured": {
          "action": "created",
          "task": {
            "id": "created-full",
            "url": "https://command.test.invalid/r/created-full~",
            "title": "create-full",
            "type": "bug",
            "status": "todo",
            "stage": "draft",
            "priority": "high",
            "assignedTo": "ann",
            "createdBy": "char-actor",
            "tags": [
              "alpha",
              "beta"
            ],
            "dependencies": [
              "dep-target"
            ],
            "description": "every optional field",
            "progress": 0,
            "metadata": {
              "note": "kept",
              "nested": {
                "n": 1
              }
            },
            "createdAt": "<ts>",
            "updatedAt": "<ts>",
            "startedAt": null,
            "completedAt": null,
            "closedAt": null,
            "blockedOn": null,
            "dueAt": null,
            "archivedAt": null,
            "branchTags": [],
            "version": 0,
            "claimActor": null,
            "claimExpiresAt": null,
            "claimLive": false,
            "tagWarnings": [],
            "edgesMinted": 1,
            "mintedBySource": {
              "tags": 0,
              "dependencies": 1,
              "links": 0,
              "parent": 0,
              "positional": 0
            },
            "edgeSkips": [],
            "linkWarnings": []
          },
          "ok": true
        }
      },
      "row": {
        "title": "create-full",
        "description": "every optional field",
        "type": "bug",
        "priority": "high",
        "status": "todo",
        "stage": "draft",
        "assigned_to": "ann",
        "created_by": "char-actor",
        "tags": [
          "alpha",
          "beta"
        ],
        "dependencies": [
          "dep-target"
        ],
        "metadata": {
          "note": "kept",
          "nested": {
            "n": 1
          }
        },
        "version": 0,
        "archived": false,
        "claim_held": false,
        "claim_actor": null,
        "claim_has_expiry": false,
        "in_project": true,
        "embedded": true
      }
    },
    "create missing project": {
      "body": {
        "isError": true,
        "text": "❌ Error: [PROJECT_ARG_UNRESOLVED] Project '<id>' named in 'projectId' on 'task_create' does not match any project (by id or by name). Refusing to run the call against an unresolved project scope — that is how a write lands nowhere and a reference silently fails to resolve.\n\n💡 Use project_list to see available projects, then pass an existing project id (recommended — a rename cannot break it) or name as 'projectId'.\n\nContext: task_create",
        "structured": {
          "ok": false
        }
      },
      "rowsWritten": 0
    },
    "details live": {
      "isError": false,
      "text": "ID: details-live\nTitle: details-live\nType: general\nStatus: todo\nPriority: medium\nAssigned: (unassigned)\n\nDescription:\nseed\n\nCreated: <ts>\nUpdated: <ts>",
      "structured": {
        "found": true,
        "task": {
          "id": "details-live",
          "url": "https://command.test.invalid/r/details-live~",
          "title": "details-live",
          "type": "general",
          "status": "todo",
          "stage": "draft",
          "priority": "medium",
          "assignedTo": null,
          "createdBy": null,
          "tags": [],
          "dependencies": [],
          "description": "seed",
          "progress": 0,
          "metadata": {},
          "createdAt": "<ts>",
          "updatedAt": "<ts>",
          "startedAt": null,
          "completedAt": null,
          "closedAt": null,
          "blockedOn": null,
          "dueAt": null,
          "archivedAt": null,
          "branchMembership": null,
          "branch": null,
          "branchTags": [],
          "version": 0,
          "claimActor": null,
          "claimExpiresAt": null,
          "claimLive": false
        },
        "claimEvents": [],
        "ok": true
      }
    },
    "details archived": {
      "isError": false,
      "text": "ID: details-archived\nTitle: details-archived\nType: general\nStatus: todo\nPriority: medium\nAssigned: (unassigned)\n\nDescription:\nseed\n\nCreated: <ts>\nUpdated: <ts>",
      "structured": {
        "found": true,
        "task": {
          "id": "details-archived",
          "url": "https://command.test.invalid/r/details-archived~",
          "title": "details-archived",
          "type": "general",
          "status": "todo",
          "stage": "draft",
          "priority": "medium",
          "assignedTo": null,
          "createdBy": null,
          "tags": [],
          "dependencies": [],
          "description": "seed",
          "progress": 0,
          "metadata": {},
          "createdAt": "<ts>",
          "updatedAt": "<ts>",
          "startedAt": null,
          "completedAt": null,
          "closedAt": null,
          "blockedOn": null,
          "dueAt": null,
          "archivedAt": "<ts>",
          "branchMembership": null,
          "branch": null,
          "branchTags": [],
          "version": 0,
          "claimActor": null,
          "claimExpiresAt": null,
          "claimLive": false
        },
        "claimEvents": [],
        "ok": true
      }
    },
    "details foreign project": {
    "isError": false,
    "text": "Task not found\n\nTask ID: details-foreign\nProject: <project>\n\nUse task_list to see available tasks",
    "structured": {
      "ok": true,
      "found": false
    }
  },
  "details unknown": {
      "isError": false,
      "text": "Task not found\n\nTask ID: <id>\nProject: <project>\n\nUse task_list to see available tasks",
      "structured": {
        "ok": true,
        "found": false
      }
    },
    "delete plain": {
      "first": {
        "isError": false,
        "text": "Task archived (soft-delete) — delete-plain\nIt is hidden from task_list but NOT deleted. Restore with: task_restore(taskId=\"delete-plain\")",
        "structured": {
          "action": "archived",
          "task": {
            "id": "delete-plain",
            "url": "https://command.test.invalid/r/delete-plain~",
            "title": "delete-plain",
            "type": "general",
            "status": "todo",
            "stage": "draft",
            "priority": "medium",
            "assignedTo": null,
            "createdBy": null,
            "tags": [],
            "dependencies": [],
            "description": "seed",
            "progress": 0,
            "metadata": {},
            "createdAt": "<ts>",
            "updatedAt": "<ts>",
            "startedAt": null,
            "completedAt": null,
            "closedAt": null,
            "blockedOn": null,
            "dueAt": null,
            "archivedAt": "<ts>",
            "branchTags": [],
            "version": 1,
            "claimActor": null,
            "claimExpiresAt": null,
            "claimLive": false
          },
          "alreadyArchived": false,
          "ok": true
        }
      },
      "rowAfterFirst": {
        "title": "delete-plain",
        "description": "seed",
        "type": "general",
        "priority": "medium",
        "status": "todo",
        "stage": "draft",
        "assigned_to": null,
        "created_by": null,
        "tags": [],
        "dependencies": [],
        "metadata": {},
        "version": 1,
        "archived": true,
        "claim_held": false,
        "claim_actor": null,
        "claim_has_expiry": false,
        "in_project": true,
        "embedded": false
      },
      "second": {
        "isError": false,
        "text": "Task was already archived (soft-delete) — delete-plain\nIt is hidden from task_list but NOT deleted. Restore with: task_restore(taskId=\"delete-plain\")",
        "structured": {
          "action": "archived",
          "task": {
            "id": "delete-plain",
            "url": "https://command.test.invalid/r/delete-plain~",
            "title": "delete-plain",
            "type": "general",
            "status": "todo",
            "stage": "draft",
            "priority": "medium",
            "assignedTo": null,
            "createdBy": null,
            "tags": [],
            "dependencies": [],
            "description": "seed",
            "progress": 0,
            "metadata": {},
            "createdAt": "<ts>",
            "updatedAt": "<ts>",
            "startedAt": null,
            "completedAt": null,
            "closedAt": null,
            "blockedOn": null,
            "dueAt": null,
            "archivedAt": "<ts>",
            "branchTags": [],
            "version": 1,
            "claimActor": null,
            "claimExpiresAt": null,
            "claimLive": false
          },
          "alreadyArchived": true,
          "ok": true
        }
      },
      "rowAfterSecond": {
        "title": "delete-plain",
        "description": "seed",
        "type": "general",
        "priority": "medium",
        "status": "todo",
        "stage": "draft",
        "assigned_to": null,
        "created_by": null,
        "tags": [],
        "dependencies": [],
        "metadata": {},
        "version": 1,
        "archived": true,
        "claim_held": false,
        "claim_actor": null,
        "claim_has_expiry": false,
        "in_project": true,
        "embedded": false
      }
    },
    "delete unknown": {
      "isError": true,
      "text": "Task not found: <id>\n\nUse task_list to see this project's tasks and copy an ID.",
      "structured": {
        "ok": false,
        "found": false
      }
    },
    "delete claimed": {
      "refused": {
        "isError": true,
        "text": "Task delete-claimed is held by a live claim ('worker-a' until <ts>) and was NOT archived.\n\nWait for the lease, have the holder release it (task_release), or override with force:true (audited).",
        "structured": {
          "ok": false,
          "reason": "held",
          "taskId": "delete-claimed",
          "currentActor": "worker-a",
          "expiresAt": "<ts>"
        }
      },
      "rowAfterRefusal": {
        "title": "delete-claimed",
        "description": "seed",
        "type": "general",
        "priority": "medium",
        "status": "in_progress",
        "stage": "claimed",
        "assigned_to": "worker-a",
        "created_by": null,
        "tags": [],
        "dependencies": [],
        "metadata": {},
        "version": 1,
        "archived": false,
        "claim_held": true,
        "claim_actor": "worker-a",
        "claim_has_expiry": true,
        "in_project": true,
        "embedded": false
      },
      "forced": {
        "isError": false,
        "text": "Task archived (soft-delete) — delete-claimed\nIt is hidden from task_list but NOT deleted. Restore with: task_restore(taskId=\"delete-claimed\")",
        "structured": {
          "action": "archived",
          "task": {
            "id": "delete-claimed",
            "url": "https://command.test.invalid/r/delete-claimed~",
            "title": "delete-claimed",
            "type": "general",
            "status": "in_progress",
            "stage": "claimed",
            "priority": "medium",
            "assignedTo": "worker-a",
            "createdBy": null,
            "tags": [],
            "dependencies": [],
            "description": "seed",
            "progress": 0,
            "metadata": {},
            "createdAt": "<ts>",
            "updatedAt": "<ts>",
            "startedAt": "<ts>",
            "completedAt": null,
            "closedAt": null,
            "blockedOn": null,
            "dueAt": null,
            "archivedAt": "<ts>",
            "branchTags": [],
            "version": 2,
            "claimActor": "worker-a",
            "claimExpiresAt": "<ts>",
            "claimLive": true
          },
          "alreadyArchived": false,
          "ok": true
        }
      },
      "rowAfterForce": {
        "title": "delete-claimed",
        "description": "seed",
        "type": "general",
        "priority": "medium",
        "status": "in_progress",
        "stage": "claimed",
        "assigned_to": "worker-a",
        "created_by": null,
        "tags": [],
        "dependencies": [],
        "metadata": {},
        "version": 2,
        "archived": true,
        "claim_held": true,
        "claim_actor": "worker-a",
        "claim_has_expiry": true,
        "in_project": true,
        "embedded": false
      }
    },
    "restore stale": {
      "rowArchived": {
        "title": "restore-stale",
        "description": "seed",
        "type": "general",
        "priority": "medium",
        "status": "in_progress",
        "stage": "claimed",
        "assigned_to": "worker-a",
        "created_by": null,
        "tags": [],
        "dependencies": [],
        "metadata": {},
        "version": 3,
        "archived": true,
        "claim_held": true,
        "claim_actor": "worker-a",
        "claim_has_expiry": true,
        "in_project": true,
        "embedded": false
      },
      "first": {
        "isError": false,
        "text": "Task restored — restore-stale",
        "structured": {
          "action": "restored",
          "task": {
            "id": "restore-stale",
            "url": "https://command.test.invalid/r/restore-stale~",
            "title": "restore-stale",
            "type": "general",
            "status": "in_progress",
            "stage": "claimed",
            "priority": "medium",
            "assignedTo": "worker-a",
            "createdBy": null,
            "tags": [],
            "dependencies": [],
            "description": "seed",
            "progress": 0,
            "metadata": {},
            "createdAt": "<ts>",
            "updatedAt": "<ts>",
            "startedAt": "<ts>",
            "completedAt": null,
            "closedAt": null,
            "blockedOn": null,
            "dueAt": null,
            "archivedAt": null,
            "branchTags": [],
            "version": 4,
            "claimActor": null,
            "claimExpiresAt": null,
            "claimLive": false
          },
          "alreadyArchived": false,
          "ok": true
        }
      },
      "rowAfterFirst": {
        "title": "restore-stale",
        "description": "seed",
        "type": "general",
        "priority": "medium",
        "status": "in_progress",
        "stage": "claimed",
        "assigned_to": "worker-a",
        "created_by": null,
        "tags": [],
        "dependencies": [],
        "metadata": {},
        "version": 4,
        "archived": false,
        "claim_held": false,
        "claim_actor": null,
        "claim_has_expiry": false,
        "in_project": true,
        "embedded": false
      },
      "second": {
        "isError": false,
        "text": "Task was already live (not archived) — restore-stale",
        "structured": {
          "action": "restored",
          "task": {
            "id": "restore-stale",
            "url": "https://command.test.invalid/r/restore-stale~",
            "title": "restore-stale",
            "type": "general",
            "status": "in_progress",
            "stage": "claimed",
            "priority": "medium",
            "assignedTo": "worker-a",
            "createdBy": null,
            "tags": [],
            "dependencies": [],
            "description": "seed",
            "progress": 0,
            "metadata": {},
            "createdAt": "<ts>",
            "updatedAt": "<ts>",
            "startedAt": "<ts>",
            "completedAt": null,
            "closedAt": null,
            "blockedOn": null,
            "dueAt": null,
            "archivedAt": null,
            "branchTags": [],
            "version": 4,
            "claimActor": null,
            "claimExpiresAt": null,
            "claimLive": false
          },
          "alreadyArchived": true,
          "ok": true
        }
      },
      "rowAfterSecond": {
        "title": "restore-stale",
        "description": "seed",
        "type": "general",
        "priority": "medium",
        "status": "in_progress",
        "stage": "claimed",
        "assigned_to": "worker-a",
        "created_by": null,
        "tags": [],
        "dependencies": [],
        "metadata": {},
        "version": 4,
        "archived": false,
        "claim_held": false,
        "claim_actor": null,
        "claim_has_expiry": false,
        "in_project": true,
        "embedded": false
      }
    },
    "restore unknown": {
      "isError": true,
      "text": "Task not found: <id>\n\nUse task_list(includeArchived:true) to see archived tasks and copy an ID.",
      "structured": {
        "ok": false,
        "found": false
      }
    }
};

const STAMP = Date.now();
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const ISO_RE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;
const SAVED_CLAIMS = { ...TASK_CLAIM_CONFIG };
const ACTOR = 'char-actor';
const PROJECT_NAME = `write-char-${STAMP}`;

let projectId: string;
let otherProjectId: string;
const labelOf = new Map<string, string>();

function label(id: string, name: string): string {
  labelOf.set(id, name);
  return id;
}

/** A short (8-hex) id as the permalink / project echo renders it, back to the seed label. */
function shortLabelOf(short: string): string {
  for (const [id, name] of labelOf) if (id.startsWith(short)) return `${name}~`;
  return '<short>';
}

function mask(v: any): any {
  if (v === null || v === undefined) return v ?? null;
  if (v instanceof Date) return '<ts>';
  if (typeof v === 'string') {
    return v
      .replace(ISO_RE, '<ts>')
      .split(projectId).join('<project>')
      .split(projectId.slice(0, 8)).join('<project>')
      .split(PROJECT_NAME).join('<project-name>')
      .replace(UUID_RE, (m) => labelOf.get(m) ?? '<id>')
      .replace(/\b[0-9a-f]{8}\b/g, (m) => shortLabelOf(m));
  }
  if (Array.isArray(v)) return v.map(mask);
  if (typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mask(x)]));
  return v;
}

async function run(tool: string, args: Record<string, any>, actor: string = ACTOR): Promise<any> {
  return routeExecutor(tool, validateToolArguments(tool, args), { actor });
}

/** The recorded body: error flag, human text, structured payload — with ids/instants masked. */
// The branch / positional echo depends on session history (which earlier case ran first), not on the
// write under test, so it is dropped from the recorded body; everything the write returns stays.
const SESSION_STATE_LINE = /Branch OPENED|Second same-type|Positional notes|not on a branch/;

function body(res: any) {
  const text = (res.content ?? []).map((c: any) => c.text ?? '').join('\n')
    .split('\n').filter((l: string) => !SESSION_STATE_LINE.test(l)).join('\n');
  const structured = res.structuredContent
    ? { ...res.structuredContent, ...(res.structuredContent.task ? { task: { ...res.structuredContent.task, positional: undefined } } : {}) }
    : null;
  if (structured?.task) delete structured.task.positional;
  return mask({ isError: res.isError === true, text, structured });
}

const ROW_SQL = `SELECT title, description, type, priority, status, stage, assigned_to, created_by, tags,
                        dependencies, metadata, version, (archived_at IS NOT NULL) AS archived,
                        (claim_id IS NOT NULL) AS claim_held, claim_actor,
                        (claim_expires_at IS NOT NULL) AS claim_has_expiry,
                        (project_id = $2) AS in_project, (embedding IS NOT NULL OR embedding_gemma IS NOT NULL) AS embedded
                   FROM tasks WHERE id = $1`;

async function rowOf(taskId: string) {
  const r = await db.query(ROW_SQL, [taskId, projectId]);
  return mask(r.rows[0] ?? null);
}

async function makeTask(name: string, opts: { archived?: boolean } = {}): Promise<string> {
  const r = await db.query(
    `INSERT INTO tasks (project_id, title, description, type, priority, status, stage, archived_at)
     VALUES ($1, $2, 'seed', 'general', 'medium', 'todo', 'draft', $3) RETURNING id::text AS id`,
    [projectId, name, opts.archived ? new Date('2030-01-01T00:00:00Z').toISOString() : null],
  );
  return label(r.rows[0].id, name);
}

async function claim(taskId: string, actor: string): Promise<void> {
  const r = await run('task_claim', { projectId, taskId }, actor);
  expect(r.structuredContent.claimed).toBe(true);
}

async function expireClaim(taskId: string): Promise<void> {
  await db.query(`UPDATE tasks SET claim_expires_at = now() - interval '1 second' WHERE id = $1`, [taskId]);
}

function check(name: string, got: unknown) {
  if (process.env.CHAR_DUMP) {
    appendFileSync(process.env.CHAR_DUMP, `${JSON.stringify([name, got])}\n`);
    return;
  }
  expect(got).toEqual(EXPECTED[name]);
}

beforeAll(async () => {
  TASK_CLAIM_CONFIG.enabled = true;
  otherProjectId = (await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'write characterization other') RETURNING id`, [`${PROJECT_NAME}-other`])).rows[0].id;
  projectId = (await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'write characterization') RETURNING id`, [PROJECT_NAME])).rows[0].id;
});

afterAll(async () => {
  Object.assign(TASK_CLAIM_CONFIG, SAVED_CLAIMS);
  await db.query(`DELETE FROM task_claim_events WHERE task_id IN (SELECT id FROM tasks WHERE project_id = $1)`, [projectId]);
  await db.query(`DELETE FROM tasks WHERE project_id = $1`, [projectId]);
  await db.query(`DELETE FROM tasks WHERE project_id = $1`, [otherProjectId]);
  await db.query(`DELETE FROM projects WHERE id IN ($1, $2)`, [projectId, otherProjectId]);
});

describe('task_create characterization (shipped entry, real DB)', () => {
  test('create with defaults', async () => {
    const res = await run('task_create', { projectId, title: 'create-defaults' });
    const id = res.structuredContent?.id ?? res.structuredContent?.task?.id;
    if (id) label(id, 'created-defaults');
    check('create defaults', { body: body(res), row: id ? await rowOf(id) : null });
  });

  test('create with every optional field', async () => {
    const dep = await makeTask('dep-target');
    const res = await run('task_create', {
      projectId,
      title: 'create-full',
      description: 'every optional field',
      type: 'bugfix',
      priority: 'high',
      assignedTo: 'ann',
      tags: ['alpha', 'beta'],
      dependencies: [dep],
      metadata: { note: 'kept', nested: { n: 1 } },
      stage: 'draft',
      status: 'in_progress',
    });
    const id = res.structuredContent?.id ?? res.structuredContent?.task?.id;
    if (id) label(id, 'created-full');
    check('create full', { body: body(res), row: id ? await rowOf(id) : null });
  });

  test('create against a project id that does not exist', async () => {
    const res = await run('task_create', { projectId: '00000000-0000-4000-8000-000000000000', title: 'ghost-project' });
    const n = await db.query(`SELECT count(*)::int AS n FROM tasks WHERE title = 'ghost-project'`);
    check('create missing project', { body: body(res), rowsWritten: n.rows[0].n });
  });
});

describe('task_details characterization (shipped entry, real DB)', () => {
  test('details of a live task', async () => {
    const id = await makeTask('details-live');
    check('details live', body(await run('task_details', { projectId, taskId: id })));
  });
  test('details of an archived task', async () => {
    const id = await makeTask('details-archived', { archived: true });
    check('details archived', body(await run('task_details', { projectId, taskId: id })));
  });
  test('details of a task that belongs to another project', async () => {
    const r = await db.query(
      `INSERT INTO tasks (project_id, title, description, type, priority, status, stage)
       VALUES ($1, 'details-foreign', 'seed', 'general', 'medium', 'todo', 'draft') RETURNING id::text AS id`,
      [otherProjectId],
    );
    const id = label(r.rows[0].id, 'details-foreign');
    check('details foreign project', body(await run('task_details', { projectId, taskId: id })));
  });
  test('details of an unknown task', async () => {
    check('details unknown', body(await run('task_details', { projectId, taskId: '00000000-0000-4000-8000-000000000001' })));
  });
});

describe('task_delete characterization (shipped entry, real DB)', () => {
  test('delete of an unclaimed task, then a second delete', async () => {
    const id = await makeTask('delete-plain');
    const first = body(await run('task_delete', { projectId, taskId: id }));
    const rowAfterFirst = await rowOf(id);
    const second = body(await run('task_delete', { projectId, taskId: id }));
    check('delete plain', { first, rowAfterFirst, second, rowAfterSecond: await rowOf(id) });
  });

  test('delete of an unknown task', async () => {
    check('delete unknown', body(await run('task_delete', { projectId, taskId: '00000000-0000-4000-8000-000000000002' })));
  });

  test('delete of a task with a live claim is refused; with force it is archived', async () => {
    const id = await makeTask('delete-claimed');
    await claim(id, 'worker-a');
    const refused = body(await run('task_delete', { projectId, taskId: id }));
    const rowAfterRefusal = await rowOf(id);
    const forced = body(await run('task_delete', { projectId, taskId: id, force: true }));
    check('delete claimed', { refused, rowAfterRefusal, forced, rowAfterForce: await rowOf(id) });
  });
});

describe('task_restore characterization (shipped entry, real DB)', () => {
  test('restore of an archived task with a stale claim, then a second restore', async () => {
    const id = await makeTask('restore-stale');
    await claim(id, 'worker-a');
    await expireClaim(id);
    await run('task_delete', { projectId, taskId: id });
    const rowArchived = await rowOf(id);
    const first = body(await run('task_restore', { projectId, taskId: id }));
    const rowAfterFirst = await rowOf(id);
    const second = body(await run('task_restore', { projectId, taskId: id }));
    check('restore stale', { rowArchived, first, rowAfterFirst, second, rowAfterSecond: await rowOf(id) });
  });

  test('restore of an unknown id', async () => {
    check('restore unknown', body(await run('task_restore', { projectId, taskId: '00000000-0000-4000-8000-000000000003' })));
  });
});
