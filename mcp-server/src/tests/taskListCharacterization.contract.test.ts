/**
 * task_list / task_progress_summary CHARACTERIZATION — pins what the shipped entry
 * (validate → routeExecutor) returns today, case by case, against COMMITTED literals, so the
 * list / count / progress read path can be moved between modules with a test that fails on any
 * behavioural drift: the same file passes on the tree before the move and after it.
 *
 * task_list cases assert the returned task ids IN ORDER (as seed labels), `total`, `returned`,
 * `hasMore` and each row's branch-membership fields. task_progress_summary cases assert the
 * whole structuredContent: every group, count and percentage. Ids are masked to seed labels
 * (UUID → label) and instants to <ts>. Real Postgres, migrated by the real runner.
 * CHAR_DUMP=<file> records an observation run instead of asserting.
 */
import { appendFileSync } from 'node:fs';
import { describe, test, expect, beforeAll, afterAll } from 'vitest';

import { db } from '../config/database.js';
import { validateToolArguments } from '../middleware/validation.js';
import { routeExecutor } from './helpers/routeExecutorServiceCall.js';

/** Committed literals, filled from a reviewed observation run. */
const EXPECTED: Record<string, unknown> = {
    "list no filter": {
      "isError": false,
      "ids": [
        "e-urgent-block",
        "h-high-prog",
        "a-high-todo",
        "g-med-todo",
        "f-med-done",
        "c-med-prog",
        "b-med-todo",
        "d-low-done"
      ],
      "total": 8,
      "returned": 8,
      "hasMore": false,
      "memberships": {
        "e-urgent-block": null,
        "h-high-prog": {
          "spineId": "a-high-todo",
          "spineType": "task",
          "source": "recorded"
        },
        "a-high-todo": null,
        "g-med-todo": null,
        "f-med-done": null,
        "c-med-prog": null,
        "b-med-todo": null,
        "d-low-done": null
      }
    },
    "list includeArchived": {
      "isError": false,
      "ids": [
        "e-urgent-block",
        "x-arch-todo",
        "h-high-prog",
        "a-high-todo",
        "y-arch-done",
        "g-med-todo",
        "f-med-done",
        "c-med-prog",
        "b-med-todo",
        "d-low-done"
      ],
      "total": 10,
      "returned": 10,
      "hasMore": false,
      "memberships": {
        "e-urgent-block": null,
        "x-arch-todo": null,
        "h-high-prog": {
          "spineId": "a-high-todo",
          "spineType": "task",
          "source": "recorded"
        },
        "a-high-todo": null,
        "y-arch-done": null,
        "g-med-todo": null,
        "f-med-done": null,
        "c-med-prog": null,
        "b-med-todo": null,
        "d-low-done": null
      }
    },
    "list status": {
      "isError": false,
      "ids": [
        "a-high-todo",
        "g-med-todo",
        "b-med-todo"
      ],
      "total": 3,
      "returned": 3,
      "hasMore": false,
      "memberships": {
        "a-high-todo": null,
        "g-med-todo": null,
        "b-med-todo": null
      }
    },
    "list statuses": {
      "isError": false,
      "ids": [
        "e-urgent-block",
        "f-med-done",
        "d-low-done"
      ],
      "total": 3,
      "returned": 3,
      "hasMore": false,
      "memberships": {
        "e-urgent-block": null,
        "f-med-done": null,
        "d-low-done": null
      }
    },
    "list tags": {
      "isError": false,
      "ids": [
        "e-urgent-block",
        "h-high-prog",
        "b-med-todo"
      ],
      "total": 3,
      "returned": 3,
      "hasMore": false,
      "memberships": {
        "e-urgent-block": null,
        "h-high-prog": {
          "spineId": "a-high-todo",
          "spineType": "task",
          "source": "recorded"
        },
        "b-med-todo": null
      }
    },
    "list phase 2": {
      "isError": false,
      "ids": [
        "c-med-prog",
        "b-med-todo"
      ],
      "total": 2,
      "returned": 2,
      "hasMore": false,
      "memberships": {
        "c-med-prog": null,
        "b-med-todo": null
      }
    },
    "list phase 1": {
    "isError": false,
    "ids": [
      "a-high-todo",
      "f-med-done"
    ],
    "total": 2,
    "returned": 2,
    "hasMore": false,
    "memberships": {
      "a-high-todo": null,
      "f-med-done": null
    }
  },
  "list assignedTo": {
      "isError": false,
      "ids": [
        "a-high-todo",
        "f-med-done",
        "c-med-prog"
      ],
      "total": 3,
      "returned": 3,
      "hasMore": false,
      "memberships": {
        "a-high-todo": null,
        "f-med-done": null,
        "c-med-prog": null
      }
    },
    "list priority": {
      "isError": false,
      "ids": [
        "g-med-todo",
        "f-med-done",
        "c-med-prog",
        "b-med-todo"
      ],
      "total": 4,
      "returned": 4,
      "hasMore": false,
      "memberships": {
        "g-med-todo": null,
        "f-med-done": null,
        "c-med-prog": null,
        "b-med-todo": null
      }
    },
    "list page": {
      "isError": false,
      "ids": [
        "a-high-todo",
        "g-med-todo"
      ],
      "total": 8,
      "returned": 2,
      "hasMore": true,
      "memberships": {
        "a-high-todo": null,
        "g-med-todo": null
      }
    },
    "list sort dueAt": {
      "isError": false,
      "ids": [
        "b-med-todo",
        "e-urgent-block",
        "a-high-todo",
        "h-high-prog",
        "g-med-todo",
        "f-med-done",
        "c-med-prog",
        "d-low-done"
      ],
      "total": 8,
      "returned": 8,
      "hasMore": false,
      "memberships": {
        "b-med-todo": null,
        "e-urgent-block": null,
        "a-high-todo": null,
        "h-high-prog": {
          "spineId": "a-high-todo",
          "spineType": "task",
          "source": "recorded"
        },
        "g-med-todo": null,
        "f-med-done": null,
        "c-med-prog": null,
        "d-low-done": null
      }
    },
    "list membership": {
      "isError": false,
      "ids": [
        "h-high-prog"
      ],
      "total": 1,
      "returned": 1,
      "hasMore": false,
      "memberships": {
        "h-high-prog": {
          "spineId": "a-high-todo",
          "spineType": "task",
          "source": "recorded"
        }
      }
    },
    "progress phase": {
      "isError": false,
      "structured": {
        "totalTasks": 8,
        "overallProgress": {
          "completed": 2,
          "total": 8,
          "percentage": 25
        },
        "groupBy": "phase",
        "groupedProgress": [
          {
            "group": "phase-1",
            "totalTasks": 2,
            "completedTasks": 1,
            "completionPercentage": 50,
            "pendingTasks": 1,
            "inProgressTasks": 0,
            "blockedTasks": 0
          },
          {
            "group": "phase-2",
            "totalTasks": 2,
            "completedTasks": 0,
            "completionPercentage": 0,
            "pendingTasks": 1,
            "inProgressTasks": 1,
            "blockedTasks": 0
          },
          {
            "group": "phase-3",
            "totalTasks": 1,
            "completedTasks": 1,
            "completionPercentage": 100,
            "pendingTasks": 0,
            "inProgressTasks": 0,
            "blockedTasks": 0
          }
        ],
        "ok": true,
        "archiveDisclosure": {
          "includeArchived": false,
          "state": "excluded",
          "excludedCount": 2,
          "entity": "task",
          "scopeNote": "count of archived rows in this project excluded from consideration before query, ranking and limit — not a count of results withheld"
        }
      }
    },
    "progress phase +archived": {
      "isError": false,
      "structured": {
        "totalTasks": 10,
        "overallProgress": {
          "completed": 3,
          "total": 10,
          "percentage": 30
        },
        "groupBy": "phase",
        "groupedProgress": [
          {
            "group": "phase-1",
            "totalTasks": 3,
            "completedTasks": 1,
            "completionPercentage": 33.3,
            "pendingTasks": 2,
            "inProgressTasks": 0,
            "blockedTasks": 0
          },
          {
            "group": "phase-2",
            "totalTasks": 3,
            "completedTasks": 1,
            "completionPercentage": 33.3,
            "pendingTasks": 1,
            "inProgressTasks": 1,
            "blockedTasks": 0
          },
          {
            "group": "phase-3",
            "totalTasks": 1,
            "completedTasks": 1,
            "completionPercentage": 100,
            "pendingTasks": 0,
            "inProgressTasks": 0,
            "blockedTasks": 0
          }
        ],
        "ok": true,
        "archiveDisclosure": {
          "includeArchived": true,
          "state": "included",
          "excludedCount": 2,
          "entity": "task",
          "scopeNote": "count of archived rows in this project excluded from consideration before query, ranking and limit — not a count of results withheld"
        }
      }
    },
    "progress status": {
      "isError": false,
      "structured": {
        "totalTasks": 8,
        "overallProgress": {
          "completed": 2,
          "total": 8,
          "percentage": 25
        },
        "groupBy": "status",
        "groupedProgress": [
          {
            "group": "blocked",
            "totalTasks": 1,
            "completedTasks": 0,
            "completionPercentage": 0,
            "pendingTasks": 0,
            "inProgressTasks": 0,
            "blockedTasks": 1
          },
          {
            "group": "completed",
            "totalTasks": 2,
            "completedTasks": 2,
            "completionPercentage": 100,
            "pendingTasks": 0,
            "inProgressTasks": 0,
            "blockedTasks": 0
          },
          {
            "group": "in_progress",
            "totalTasks": 2,
            "completedTasks": 0,
            "completionPercentage": 0,
            "pendingTasks": 0,
            "inProgressTasks": 2,
            "blockedTasks": 0
          },
          {
            "group": "todo",
            "totalTasks": 3,
            "completedTasks": 0,
            "completionPercentage": 0,
            "pendingTasks": 3,
            "inProgressTasks": 0,
            "blockedTasks": 0
          }
        ],
        "ok": true,
        "archiveDisclosure": {
          "includeArchived": false,
          "state": "excluded",
          "excludedCount": 2,
          "entity": "task",
          "scopeNote": "count of archived rows in this project excluded from consideration before query, ranking and limit — not a count of results withheld"
        }
      }
    },
    "progress status +archived": {
      "isError": false,
      "structured": {
        "totalTasks": 10,
        "overallProgress": {
          "completed": 3,
          "total": 10,
          "percentage": 30
        },
        "groupBy": "status",
        "groupedProgress": [
          {
            "group": "blocked",
            "totalTasks": 1,
            "completedTasks": 0,
            "completionPercentage": 0,
            "pendingTasks": 0,
            "inProgressTasks": 0,
            "blockedTasks": 1
          },
          {
            "group": "completed",
            "totalTasks": 3,
            "completedTasks": 3,
            "completionPercentage": 100,
            "pendingTasks": 0,
            "inProgressTasks": 0,
            "blockedTasks": 0
          },
          {
            "group": "in_progress",
            "totalTasks": 2,
            "completedTasks": 0,
            "completionPercentage": 0,
            "pendingTasks": 0,
            "inProgressTasks": 2,
            "blockedTasks": 0
          },
          {
            "group": "todo",
            "totalTasks": 4,
            "completedTasks": 0,
            "completionPercentage": 0,
            "pendingTasks": 4,
            "inProgressTasks": 0,
            "blockedTasks": 0
          }
        ],
        "ok": true,
        "archiveDisclosure": {
          "includeArchived": true,
          "state": "included",
          "excludedCount": 2,
          "entity": "task",
          "scopeNote": "count of archived rows in this project excluded from consideration before query, ranking and limit — not a count of results withheld"
        }
      }
    },
    "progress priority": {
      "isError": false,
      "structured": {
        "totalTasks": 8,
        "overallProgress": {
          "completed": 2,
          "total": 8,
          "percentage": 25
        },
        "groupBy": "priority",
        "groupedProgress": [
          {
            "group": "high",
            "totalTasks": 2,
            "completedTasks": 0,
            "completionPercentage": 0,
            "pendingTasks": 1,
            "inProgressTasks": 1,
            "blockedTasks": 0
          },
          {
            "group": "low",
            "totalTasks": 1,
            "completedTasks": 1,
            "completionPercentage": 100,
            "pendingTasks": 0,
            "inProgressTasks": 0,
            "blockedTasks": 0
          },
          {
            "group": "medium",
            "totalTasks": 4,
            "completedTasks": 1,
            "completionPercentage": 25,
            "pendingTasks": 2,
            "inProgressTasks": 1,
            "blockedTasks": 0
          },
          {
            "group": "urgent",
            "totalTasks": 1,
            "completedTasks": 0,
            "completionPercentage": 0,
            "pendingTasks": 0,
            "inProgressTasks": 0,
            "blockedTasks": 1
          }
        ],
        "ok": true,
        "archiveDisclosure": {
          "includeArchived": false,
          "state": "excluded",
          "excludedCount": 2,
          "entity": "task",
          "scopeNote": "count of archived rows in this project excluded from consideration before query, ranking and limit — not a count of results withheld"
        }
      }
    },
    "progress priority +archived": {
      "isError": false,
      "structured": {
        "totalTasks": 10,
        "overallProgress": {
          "completed": 3,
          "total": 10,
          "percentage": 30
        },
        "groupBy": "priority",
        "groupedProgress": [
          {
            "group": "high",
            "totalTasks": 3,
            "completedTasks": 0,
            "completionPercentage": 0,
            "pendingTasks": 2,
            "inProgressTasks": 1,
            "blockedTasks": 0
          },
          {
            "group": "low",
            "totalTasks": 1,
            "completedTasks": 1,
            "completionPercentage": 100,
            "pendingTasks": 0,
            "inProgressTasks": 0,
            "blockedTasks": 0
          },
          {
            "group": "medium",
            "totalTasks": 5,
            "completedTasks": 2,
            "completionPercentage": 40,
            "pendingTasks": 2,
            "inProgressTasks": 1,
            "blockedTasks": 0
          },
          {
            "group": "urgent",
            "totalTasks": 1,
            "completedTasks": 0,
            "completionPercentage": 0,
            "pendingTasks": 0,
            "inProgressTasks": 0,
            "blockedTasks": 1
          }
        ],
        "ok": true,
        "archiveDisclosure": {
          "includeArchived": true,
          "state": "included",
          "excludedCount": 2,
          "entity": "task",
          "scopeNote": "count of archived rows in this project excluded from consideration before query, ranking and limit — not a count of results withheld"
        }
      }
    },
    "progress type": {
      "isError": false,
      "structured": {
        "totalTasks": 8,
        "overallProgress": {
          "completed": 2,
          "total": 8,
          "percentage": 25
        },
        "groupBy": "type",
        "groupedProgress": [
          {
            "group": "bug",
            "totalTasks": 2,
            "completedTasks": 0,
            "completionPercentage": 0,
            "pendingTasks": 1,
            "inProgressTasks": 0,
            "blockedTasks": 1
          },
          {
            "group": "feature",
            "totalTasks": 4,
            "completedTasks": 1,
            "completionPercentage": 25,
            "pendingTasks": 1,
            "inProgressTasks": 2,
            "blockedTasks": 0
          },
          {
            "group": "general",
            "totalTasks": 2,
            "completedTasks": 1,
            "completionPercentage": 50,
            "pendingTasks": 1,
            "inProgressTasks": 0,
            "blockedTasks": 0
          }
        ],
        "ok": true,
        "archiveDisclosure": {
          "includeArchived": false,
          "state": "excluded",
          "excludedCount": 2,
          "entity": "task",
          "scopeNote": "count of archived rows in this project excluded from consideration before query, ranking and limit — not a count of results withheld"
        }
      }
    },
    "progress type +archived": {
      "isError": false,
      "structured": {
        "totalTasks": 10,
        "overallProgress": {
          "completed": 3,
          "total": 10,
          "percentage": 30
        },
        "groupBy": "type",
        "groupedProgress": [
          {
            "group": "bug",
            "totalTasks": 3,
            "completedTasks": 1,
            "completionPercentage": 33.3,
            "pendingTasks": 1,
            "inProgressTasks": 0,
            "blockedTasks": 1
          },
          {
            "group": "feature",
            "totalTasks": 5,
            "completedTasks": 1,
            "completionPercentage": 20,
            "pendingTasks": 2,
            "inProgressTasks": 2,
            "blockedTasks": 0
          },
          {
            "group": "general",
            "totalTasks": 2,
            "completedTasks": 1,
            "completionPercentage": 50,
            "pendingTasks": 1,
            "inProgressTasks": 0,
            "blockedTasks": 0
          }
        ],
        "ok": true,
        "archiveDisclosure": {
          "includeArchived": true,
          "state": "included",
          "excludedCount": 2,
          "entity": "task",
          "scopeNote": "count of archived rows in this project excluded from consideration before query, ranking and limit — not a count of results withheld"
        }
      }
    },
    "progress assignedTo": {
      "isError": false,
      "structured": {
        "totalTasks": 8,
        "overallProgress": {
          "completed": 2,
          "total": 8,
          "percentage": 25
        },
        "groupBy": "assignedTo",
        "groupedProgress": [
          {
            "group": "ann",
            "totalTasks": 3,
            "completedTasks": 1,
            "completionPercentage": 33.3,
            "pendingTasks": 1,
            "inProgressTasks": 1,
            "blockedTasks": 0
          },
          {
            "group": "bob",
            "totalTasks": 2,
            "completedTasks": 0,
            "completionPercentage": 0,
            "pendingTasks": 1,
            "inProgressTasks": 0,
            "blockedTasks": 1
          },
          {
            "group": "cat",
            "totalTasks": 1,
            "completedTasks": 0,
            "completionPercentage": 0,
            "pendingTasks": 0,
            "inProgressTasks": 1,
            "blockedTasks": 0
          },
          {
            "group": "unassigned",
            "totalTasks": 2,
            "completedTasks": 1,
            "completionPercentage": 50,
            "pendingTasks": 1,
            "inProgressTasks": 0,
            "blockedTasks": 0
          }
        ],
        "ok": true,
        "archiveDisclosure": {
          "includeArchived": false,
          "state": "excluded",
          "excludedCount": 2,
          "entity": "task",
          "scopeNote": "count of archived rows in this project excluded from consideration before query, ranking and limit — not a count of results withheld"
        }
      }
    },
    "progress assignedTo +archived": {
      "isError": false,
      "structured": {
        "totalTasks": 10,
        "overallProgress": {
          "completed": 3,
          "total": 10,
          "percentage": 30
        },
        "groupBy": "assignedTo",
        "groupedProgress": [
          {
            "group": "ann",
            "totalTasks": 4,
            "completedTasks": 1,
            "completionPercentage": 25,
            "pendingTasks": 2,
            "inProgressTasks": 1,
            "blockedTasks": 0
          },
          {
            "group": "bob",
            "totalTasks": 3,
            "completedTasks": 1,
            "completionPercentage": 33.3,
            "pendingTasks": 1,
            "inProgressTasks": 0,
            "blockedTasks": 1
          },
          {
            "group": "cat",
            "totalTasks": 1,
            "completedTasks": 0,
            "completionPercentage": 0,
            "pendingTasks": 0,
            "inProgressTasks": 1,
            "blockedTasks": 0
          },
          {
            "group": "unassigned",
            "totalTasks": 2,
            "completedTasks": 1,
            "completionPercentage": 50,
            "pendingTasks": 1,
            "inProgressTasks": 0,
            "blockedTasks": 0
          }
        ],
        "ok": true,
        "archiveDisclosure": {
          "includeArchived": true,
          "state": "included",
          "excludedCount": 2,
          "entity": "task",
          "scopeNote": "count of archived rows in this project excluded from consideration before query, ranking and limit — not a count of results withheld"
        }
      }
    },
    "progress empty": {
      "isError": false,
      "structured": {
        "totalTasks": 0,
        "overallProgress": {
          "completed": 0,
          "total": 0,
          "percentage": 0
        },
        "groupBy": "status",
        "groupedProgress": [],
        "ok": true,
        "archiveDisclosure": {
          "includeArchived": false,
          "state": "none-archived",
          "excludedCount": 0,
          "entity": "task",
          "scopeNote": "count of archived rows in this project excluded from consideration before query, ranking and limit — not a count of results withheld"
        }
      }
    }
  };

const STAMP = Date.now();
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const ISO_RE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;

let projectId: string;
let emptyProjectId: string;
const labelOf = new Map<string, string>();

function mask(v: any): any {
  if (v === null || v === undefined) return v ?? null;
  if (v instanceof Date) return '<ts>';
  if (typeof v === 'string') return v.replace(ISO_RE, '<ts>').replace(UUID_RE, (m) => labelOf.get(m) ?? '<id>');
  if (Array.isArray(v)) return v.map(mask);
  if (typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mask(x)]));
  return v;
}

interface Seed {
  label: string;
  status: string;
  priority: string;
  type: string;
  assignedTo: string | null;
  tags: string[];
  minutes: number;
  dueAt?: string;
  archived?: boolean;
}

// created_at = BASE + minutes, so the ORDER BY (priority rank, created_at DESC, id DESC) is fixed.
const SEEDS: Seed[] = [
  { label: 'a-high-todo', status: 'todo', priority: 'high', type: 'feature', assignedTo: 'ann', tags: ['phase-1', 'alpha'], minutes: 1, dueAt: '2031-03-01T00:00:00Z' },
  { label: 'b-med-todo', status: 'todo', priority: 'medium', type: 'bug', assignedTo: 'bob', tags: ['phase:2', 'beta'], minutes: 2, dueAt: '2031-01-01T00:00:00Z' },
  { label: 'c-med-prog', status: 'in_progress', priority: 'medium', type: 'feature', assignedTo: 'ann', tags: ['phase2', 'alpha'], minutes: 3 },
  { label: 'd-low-done', status: 'completed', priority: 'low', type: 'general', assignedTo: null, tags: ['phase-3'], minutes: 4 },
  { label: 'e-urgent-block', status: 'blocked', priority: 'urgent', type: 'bug', assignedTo: 'bob', tags: ['beta'], minutes: 5, dueAt: '2031-02-01T00:00:00Z' },
  { label: 'f-med-done', status: 'completed', priority: 'medium', type: 'feature', assignedTo: 'ann', tags: ['phase-1'], minutes: 6 },
  { label: 'g-med-todo', status: 'todo', priority: 'medium', type: 'general', assignedTo: null, tags: [], minutes: 7 },
  { label: 'h-high-prog', status: 'in_progress', priority: 'high', type: 'feature', assignedTo: 'cat', tags: ['alpha', 'branch:ws'], minutes: 8 },
  { label: 'x-arch-todo', status: 'todo', priority: 'high', type: 'feature', assignedTo: 'ann', tags: ['phase-1', 'alpha'], minutes: 9, archived: true },
  { label: 'y-arch-done', status: 'completed', priority: 'medium', type: 'bug', assignedTo: 'bob', tags: ['phase-2'], minutes: 10, archived: true },
];

async function seedAll(): Promise<void> {
  const base = Date.parse('2030-01-01T00:00:00Z');
  for (const s of SEEDS) {
    const r = await db.query(
      `INSERT INTO tasks (project_id, title, description, type, priority, status, assigned_to, tags, created_at, due_at, archived_at)
       VALUES ($1, $2, 'seed', $3, $4, $5, $6, $7::text[], $8, $9, $10) RETURNING id::text AS id`,
      [
        projectId, s.label, s.type, s.priority, s.status, s.assignedTo, s.tags,
        new Date(base + s.minutes * 60_000).toISOString(), s.dueAt ?? null,
        s.archived ? new Date(base + 3_600_000).toISOString() : null,
      ],
    );
    labelOf.set(r.rows[0].id, s.label);
  }
  const idOf = (label: string) => [...labelOf.entries()].find(([, l]) => l === label)![0];
  await db.query(
    `INSERT INTO branch_memberships (record_id, record_type, spine_id, spine_type, attached_to_id, attached_to_type, source, project_id)
     VALUES ($1, 'task', $2, 'task', $2, 'task', 'recorded', $3)`,
    [idOf('h-high-prog'), idOf('a-high-todo'), projectId],
  );
}

async function run(tool: string, args: Record<string, any>): Promise<any> {
  const res: any = await routeExecutor(tool, validateToolArguments(tool, args));
  return res;
}

async function observeList(args: Record<string, any>) {
  const res = await run('task_list', { projectId, ...args });
  const sc = res.structuredContent ?? {};
  return mask({
    isError: res.isError === true,
    ids: (sc.results ?? []).map((t: any) => t.id),
    total: sc.total,
    returned: sc.returned,
    hasMore: sc.hasMore,
    memberships: Object.fromEntries(
      (sc.results ?? []).filter((t: any) => 'branchMembership' in t).map((t: any) => [labelOf.get(t.id) ?? t.id, t.branchMembership]),
    ),
  });
}

async function observeProgress(args: Record<string, any>) {
  const res = await run('task_progress_summary', { projectId, ...args });
  return mask({ isError: res.isError === true, structured: res.structuredContent ?? null });
}

function check(name: string, got: unknown) {
  if (process.env.CHAR_DUMP) {
    appendFileSync(process.env.CHAR_DUMP, `${JSON.stringify([name, got])}\n`);
    return;
  }
  expect(got).toEqual(EXPECTED[name]);
}

beforeAll(async () => {
  projectId = (await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'list characterization') RETURNING id`, [`list-char-${STAMP}`])).rows[0].id;
  emptyProjectId = (await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'list characterization empty') RETURNING id`, [`list-char-empty-${STAMP}`])).rows[0].id;
  await seedAll();
});

afterAll(async () => {
  for (const pid of [projectId, emptyProjectId]) {
    await db.query(`DELETE FROM branch_memberships WHERE project_id = $1`, [pid]);
    await db.query(`DELETE FROM tasks WHERE project_id = $1`, [pid]);
    await db.query(`DELETE FROM projects WHERE id = $1`, [pid]);
  }
});

describe('task_list characterization (shipped entry, real DB)', () => {
  const listCases: Array<[string, Record<string, any>]> = [
    ['list no filter', { limit: 100 }],
    ['list includeArchived', { limit: 100, includeArchived: true }],
    ['list status', { limit: 100, status: 'todo' }],
    ['list statuses', { limit: 100, statuses: ['completed', 'blocked'] }],
    ['list tags', { limit: 100, tags: ['beta', 'branch:ws'] }],
    ['list phase 2', { limit: 100, phase: '2' }],
    ['list phase 1', { limit: 100, phase: '1' }],
    ['list assignedTo', { limit: 100, assignedTo: 'ann' }],
    ['list priority', { limit: 100, priority: 'medium' }],
    ['list page', { limit: 2, offset: 2 }],
    ['list sort dueAt', { limit: 100, sort: 'dueAt' }],
    ['list membership', { limit: 100, tags: ['branch:ws'] }],
  ];
  for (const [name, args] of listCases) {
    test(name, async () => {
      check(name, await observeList(args));
    });
  }
});

describe('task_progress_summary characterization (shipped entry, real DB)', () => {
  for (const groupBy of ['phase', 'status', 'priority', 'type', 'assignedTo']) {
    for (const includeArchived of [false, true]) {
      const name = `progress ${groupBy}${includeArchived ? ' +archived' : ''}`;
      test(name, async () => {
        check(name, await observeProgress({ groupBy, includeArchived }));
      });
    }
  }
  test('progress on a project with no tasks (overall fallback)', async () => {
    const res = await run('task_progress_summary', { projectId: emptyProjectId, groupBy: 'status' });
    check('progress empty', mask({ isError: res.isError === true, structured: res.structuredContent ?? null }));
  });
});
