/**
 * task_bulk_update CHARACTERIZATION — pins what the shipped entry (validate → routeExecutor)
 * returns and writes today, case by case, against COMMITTED literals. It exists so the body of
 * TasksHandler.bulkUpdateTasks can be moved between modules with a test that fails on any
 * behavioural drift: the same file passes on the tree before the move and after it.
 *
 * Per case it asserts the response text, the structuredContent (totalRequested,
 * successfullyUpdated, failed, updatedTaskIds, errors, stage and merge rule reports) and every
 * seeded row's status, stage, metadata and claim columns. Ids and timestamps are masked
 * (UUID → <id>, ISO instant → <ts>) so the literals are stable. Real Postgres, migrated by
 * the real runner. Claims are enabled the way taskAtomicClaim.contract.test.ts enables them.
 */
import { appendFileSync } from 'node:fs';
import { describe, test, expect, beforeAll, afterAll, afterEach } from 'vitest';

import { db } from '../config/database.js';
import { validateToolArguments } from '../middleware/validation.js';
import { routeExecutor } from './helpers/routeExecutorServiceCall.js';
import { TASK_CLAIM_CONFIG } from '../config/claimConfig.js';

/** Committed literals, filled from a reviewed observation run (CHAR_DUMP=<file> records one). */
const EXPECTED: Record<string, unknown> = {
  "status three": {
    "isError": false,
    "text": "⚠️ ACTION REQUIRED — RELAY THIS TO YOUR USER, DO NOT SUMMARIZE IT AWAY:\nThis write was attributed to \"anonymous\" because no X-Actor-ID header reached Mandrel.\nEvery record written from this client is unattributed, so this user's history cannot be told apart from anyone else's.\nFix: set the header  X-Actor-ID: <your-name>  in your Mandrel MCP server config.\nVerify with discover({action:'ping'}) — it must print  caller actor: <your-name>\n\nBulk update: 3/3 updated",
    "structured": {
      "totalRequested": 3,
      "successfullyUpdated": 3,
      "failed": 0,
      "appliedUpdates": {
        "status": "in_progress"
      },
      "updatedTaskIds": [
        "<id>",
        "<id>",
        "<id>"
      ],
      "errors": [],
      "ok": true,
      "attributionNotice": "⚠️ ACTION REQUIRED — RELAY THIS TO YOUR USER, DO NOT SUMMARIZE IT AWAY:\nThis write was attributed to \"anonymous\" because no X-Actor-ID header reached Mandrel.\nEvery record written from this client is unattributed, so this user's history cannot be told apart from anyone else's.\nFix: set the header  X-Actor-ID: <your-name>  in your Mandrel MCP server config.\nVerify with discover({action:'ping'}) — it must print  caller actor: <your-name>"
    },
    "rows": [
      {
        "status": "in_progress",
        "stage": "claimed",
        "priority": "medium",
        "assigned_to": null,
        "metadata": {
          "drop": 2,
          "keep": 1
        },
        "claim_id": null,
        "claim_actor": null,
        "claim_expires_at": null
      },
      {
        "status": "in_progress",
        "stage": "claimed",
        "priority": "medium",
        "assigned_to": null,
        "metadata": {
          "drop": 2,
          "keep": 1
        },
        "claim_id": null,
        "claim_actor": null,
        "claim_expires_at": null
      },
      {
        "status": "in_progress",
        "stage": "claimed",
        "priority": "medium",
        "assigned_to": null,
        "metadata": {
          "drop": 2,
          "keep": 1
        },
        "claim_id": null,
        "claim_actor": null,
        "claim_expires_at": null
      }
    ]
  },
  "other project": {
    "isError": true,
    "text": "Bulk update failed: Tasks belong to different project: <id>",
    "structured": {
      "ok": false,
      "error": "Tasks belong to different project: <id>",
      "requestedCount": 3
    },
    "rows": [
      {
        "status": "todo",
        "stage": "draft",
        "priority": "medium",
        "assigned_to": null,
        "metadata": {
          "drop": 2,
          "keep": 1
        },
        "claim_id": null,
        "claim_actor": null,
        "claim_expires_at": null
      },
      {
        "status": "todo",
        "stage": "draft",
        "priority": "medium",
        "assigned_to": null,
        "metadata": {
          "drop": 2,
          "keep": 1
        },
        "claim_id": null,
        "claim_actor": null,
        "claim_expires_at": null
      },
      {
        "status": "todo",
        "stage": "draft",
        "priority": "medium",
        "assigned_to": null,
        "metadata": {
          "drop": 2,
          "keep": 1
        },
        "claim_id": null,
        "claim_actor": null,
        "claim_expires_at": null
      }
    ]
  },
  "unknown id": {
    "isError": true,
    "text": "Bulk update failed: Tasks not found: <id>",
    "structured": {
      "ok": false,
      "error": "Tasks not found: <id>",
      "requestedCount": 3
    },
    "rows": [
      {
        "status": "todo",
        "stage": "draft",
        "priority": "medium",
        "assigned_to": null,
        "metadata": {
          "drop": 2,
          "keep": 1
        },
        "claim_id": null,
        "claim_actor": null,
        "claim_expires_at": null
      },
      {
        "status": "todo",
        "stage": "draft",
        "priority": "medium",
        "assigned_to": null,
        "metadata": {
          "drop": 2,
          "keep": 1
        },
        "claim_id": null,
        "claim_actor": null,
        "claim_expires_at": null
      }
    ]
  },
  "claimed fenced": {
    "isError": false,
    "text": "Bulk update: 1/2 updated, 1 failed\nskipped: 1 task(s) skipped: held by a live claim. Acquire the claim (task_claim) or pass force:true to override. Ids: <id>",
    "structured": {
      "totalRequested": 2,
      "successfullyUpdated": 1,
      "failed": 1,
      "appliedUpdates": {
        "priority": "high"
      },
      "updatedTaskIds": [
        "<id>"
      ],
      "errors": [
        "1 task(s) skipped: held by a live claim. Acquire the claim (task_claim) or pass force:true to override. Ids: <id>"
      ],
      "ok": true
    },
    "rows": [
      {
        "status": "in_progress",
        "stage": "claimed",
        "priority": "medium",
        "assigned_to": "holder-a",
        "metadata": {
          "punch": {
            "doneWhen": [
              {
                "text": "when green",
                "owner": "lane",
                "proof": "src/x.test.ts"
              }
            ],
            "proofKind": "test"
          }
        },
        "claim_id": "<id>",
        "claim_actor": "holder-a",
        "claim_expires_at": "<ts>"
      },
      {
        "status": "todo",
        "stage": "ready",
        "priority": "high",
        "assigned_to": null,
        "metadata": {
          "punch": {
            "doneWhen": [
              {
                "text": "when green",
                "owner": "lane",
                "proof": "src/x.test.ts"
              }
            ],
            "proofKind": "test"
          }
        },
        "claim_id": null,
        "claim_actor": null,
        "claim_expires_at": null
      }
    ]
  },
  "stage punch merge": {
    "isError": false,
    "text": "Bulk update: 2/2 updated",
    "structured": {
      "totalRequested": 2,
      "successfullyUpdated": 2,
      "failed": 0,
      "appliedUpdates": {},
      "updatedTaskIds": [
        "<id>",
        "<id>"
      ],
      "errors": [],
      "ok": true
    },
    "rows": [
      {
        "status": "todo",
        "stage": "ready",
        "priority": "medium",
        "assigned_to": null,
        "metadata": {
          "keep": 1,
          "punch": {
            "note": "old",
            "doneWhen": [
              {
                "text": "when green",
                "owner": "lane",
                "proof": "src/x.test.ts"
              }
            ],
            "proofKind": "test"
          }
        },
        "claim_id": null,
        "claim_actor": null,
        "claim_expires_at": null
      },
      {
        "status": "todo",
        "stage": "ready",
        "priority": "medium",
        "assigned_to": null,
        "metadata": {
          "other": 2,
          "punch": {
            "doneWhen": [
              {
                "text": "when green",
                "owner": "lane",
                "proof": "src/x.test.ts"
              }
            ],
            "proofKind": "test"
          }
        },
        "claim_id": null,
        "claim_actor": null,
        "claim_expires_at": null
      }
    ]
  },
  "ready incomplete": {
    "isError": true,
    "text": "Bulk update failed: task_bulk_update: refusing to set stage='ready' — 1 row(s) incomplete: <id> (missing: doneWhen, proofKind). NOTHING WAS WRITTEN. [PUNCH_INCOMPLETE]",
    "structured": {
      "ok": false,
      "error": "task_bulk_update: refusing to set stage='ready' — 1 row(s) incomplete: <id> (missing: doneWhen, proofKind). NOTHING WAS WRITTEN. [PUNCH_INCOMPLETE]",
      "requestedCount": 2,
      "code": "PUNCH_INCOMPLETE",
      "missing": [],
      "rows": [
        {
          "taskId": "<id>",
          "missing": [
            "doneWhen",
            "proofKind"
          ]
        }
      ]
    },
    "rows": [
      {
        "status": "todo",
        "stage": "draft",
        "priority": "medium",
        "assigned_to": null,
        "metadata": {
          "punch": {
            "doneWhen": [
              {
                "text": "when green",
                "owner": "lane",
                "proof": "src/x.test.ts"
              }
            ],
            "proofKind": "test"
          }
        },
        "claim_id": null,
        "claim_actor": null,
        "claim_expires_at": null
      },
      {
        "status": "todo",
        "stage": "draft",
        "priority": "medium",
        "assigned_to": null,
        "metadata": {
          "drop": 2,
          "keep": 1
        },
        "claim_id": null,
        "claim_actor": null,
        "claim_expires_at": null
      }
    ]
  },
  "merge rule report": {
    "isError": false,
    "text": "Bulk update: 2/2 updated",
    "structured": {
      "totalRequested": 2,
      "successfullyUpdated": 2,
      "failed": 0,
      "appliedUpdates": {},
      "updatedTaskIds": [
        "<id>",
        "<id>"
      ],
      "errors": [],
      "stageRules": [
        {
          "taskId": "<id>",
          "from": "ready",
          "to": "merged",
          "legal": false,
          "rule": "stage ready -> merged is not a legal punch move; legal targets from ready: claimed, draft"
        },
        {
          "taskId": "<id>",
          "from": "draft",
          "to": "merged",
          "legal": false,
          "rule": "stage draft -> merged is not a legal punch move; legal targets from draft: ready"
        }
      ],
      "mergeRules": [
        {
          "taskId": "<id>",
          "to": "merged",
          "passed": false,
          "failed": [
            {
              "check": "build-present",
              "reason": "metadata.punch.build is missing"
            },
            {
              "check": "verdict-present",
              "reason": "metadata.punch.verdict is missing"
            }
          ]
        },
        {
          "taskId": "<id>",
          "to": "merged",
          "passed": false,
          "failed": [
            {
              "check": "build-present",
              "reason": "metadata.punch.build is missing"
            },
            {
              "check": "verdict-present",
              "reason": "metadata.punch.verdict is missing"
            }
          ]
        }
      ],
      "ok": true
    },
    "rows": [
      {
        "status": "completed",
        "stage": "merged",
        "priority": "medium",
        "assigned_to": null,
        "metadata": {
          "punch": {
            "doneWhen": [
              {
                "text": "when green",
                "owner": "lane",
                "proof": "src/x.test.ts"
              }
            ],
            "proofKind": "test"
          }
        },
        "claim_id": null,
        "claim_actor": null,
        "claim_expires_at": null
      },
      {
        "status": "completed",
        "stage": "merged",
        "priority": "medium",
        "assigned_to": null,
        "metadata": {
          "punch": {
            "doneWhen": [
              {
                "text": "when green",
                "owner": "lane",
                "proof": "src/x.test.ts"
              }
            ],
            "proofKind": "test"
          }
        },
        "claim_id": null,
        "claim_actor": null,
        "claim_expires_at": null
      }
    ]
  },
  "metadata merge": {
    "isError": false,
    "text": "Bulk update: 2/2 updated",
    "structured": {
      "totalRequested": 2,
      "successfullyUpdated": 2,
      "failed": 0,
      "appliedUpdates": {
        "notes": "swept",
        "metadata": {
          "added": "x",
          "drop": null
        }
      },
      "updatedTaskIds": [
        "<id>",
        "<id>"
      ],
      "errors": [],
      "ok": true
    },
    "rows": [
      {
        "status": "todo",
        "stage": "draft",
        "priority": "medium",
        "assigned_to": null,
        "metadata": {
          "keep": 1,
          "added": "x",
          "notes": "swept",
          "lastUpdated": "<ts>"
        },
        "claim_id": null,
        "claim_actor": null,
        "claim_expires_at": null
      },
      {
        "status": "todo",
        "stage": "draft",
        "priority": "medium",
        "assigned_to": null,
        "metadata": {
          "keep": 9,
          "added": "x",
          "extra": true,
          "notes": "swept",
          "lastUpdated": "<ts>"
        },
        "claim_id": null,
        "claim_actor": null,
        "claim_expires_at": null
      }
    ]
  },
  "empty ids": {
    "thrown": "Validation failed for task_bulk_update: 'task_ids' is too small (minimum 1 items).\n💡 Try: fix the field(s) above; the allowed values/types are listed inline.",
    "rows": [
      {
        "status": "todo",
        "stage": "draft",
        "priority": "medium",
        "assigned_to": null,
        "metadata": {
          "drop": 2,
          "keep": 1
        },
        "claim_id": null,
        "claim_actor": null,
        "claim_expires_at": null
      }
    ]
  },
};

const STAMP = Date.now();
let projectId: string;
let otherProjectId: string;
const SAVED_CLAIM = { ...TASK_CLAIM_CONFIG };

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const ISO_RE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;
const SHORT_RE = /\b[0-9a-f]{8}\b/g;

/** Deep-mask ids and instants in any JSON-ish value (strings, arrays, objects, Dates). */
function mask(v: any): any {
  if (v === null || v === undefined) return v ?? null;
  if (v instanceof Date) return '<ts>';
  if (typeof v === 'string') return v.replace(ISO_RE, '<ts>').replace(UUID_RE, '<id>').replace(SHORT_RE, '<id8>');
  if (Array.isArray(v)) return v.map(mask);
  if (typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mask(x)]));
  return v;
}

async function seed(over: Record<string, any> = {}): Promise<string> {
  const r = await db.query(
    `INSERT INTO tasks (project_id, title, description, type, priority, status, stage, tags, metadata)
     VALUES ($1, $2, 'seed description', 'general', $3, $4, $5, ARRAY['alpha'], $6::jsonb) RETURNING id`,
    [
      over.projectId ?? projectId, over.title ?? 'seed title', over.priority ?? 'medium',
      over.status ?? 'todo', over.stage ?? 'draft', JSON.stringify(over.metadata ?? { keep: 1, drop: 2 }),
    ],
  );
  return r.rows[0].id;
}

async function rows(taskIds: string[]) {
  const out = [];
  for (const id of taskIds) {
    const r = await db.query(
      `SELECT status, stage, priority, assigned_to, metadata,
              claim_id::text AS claim_id, claim_actor, claim_expires_at
         FROM tasks WHERE id = $1`,
      [id],
    );
    out.push(mask(r.rows[0]));
  }
  return out;
}

/** The observable surface of one call: masked text + structuredContent + every seeded row. */
async function observe(seeded: string[], args: Record<string, any>) {
  let res: any;
  try {
    res = await routeExecutor('task_bulk_update', validateToolArguments('task_bulk_update', args));
  } catch (e: any) {
    // Refused at the validation edge, before any handler runs: the rows must be untouched.
    return { thrown: mask(String(e?.message ?? e)), rows: await rows(seeded) };
  }
  return {
    isError: res.isError === true,
    text: mask(res.content?.[0]?.text ?? ''),
    structured: mask(res.structuredContent ?? null),
    rows: await rows(seeded),
  };
}

function check(name: string, got: unknown) {
  if (process.env.CHAR_DUMP) {
    appendFileSync(process.env.CHAR_DUMP, `${JSON.stringify([name, got])}\n`);
    return;
  }
  expect(got).toEqual(EXPECTED[name]);
}

const laneClause = (text: string, proof: string) => ({ text, owner: 'lane', proof });
const completePunch = { proofKind: 'test', doneWhen: [laneClause('when green', 'src/x.test.ts')] };

beforeAll(async () => {
  projectId = (
    await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'bulk characterization') RETURNING id`, [`bulk-char-${STAMP}`])
  ).rows[0].id;
  otherProjectId = (
    await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'bulk characterization other') RETURNING id`, [`bulk-char-other-${STAMP}`])
  ).rows[0].id;
  TASK_CLAIM_CONFIG.enabled = true;
});

afterEach(() => {
  Object.assign(TASK_CLAIM_CONFIG, SAVED_CLAIM, { enabled: true });
});

afterAll(async () => {
  Object.assign(TASK_CLAIM_CONFIG, SAVED_CLAIM);
  for (const pid of [projectId, otherProjectId]) {
    await db.query(`DELETE FROM task_claim_events WHERE task_id IN (SELECT id FROM tasks WHERE project_id = $1)`, [pid]);
    await db.query(`DELETE FROM tasks WHERE project_id = $1`, [pid]);
    await db.query(`DELETE FROM projects WHERE id = $1`, [pid]);
  }
});

describe('task_bulk_update characterization (shipped entry, real DB)', () => {
  test('status change on three tasks', async () => {
    const ids = [await seed(), await seed(), await seed()];
    check('status three', await observe(ids, { projectId, task_ids: ids, status: 'in_progress' }));
  });

  test('one id from another project is refused, nothing written', async () => {
    const mine = [await seed(), await seed()];
    const foreign = await seed({ projectId: otherProjectId });
    const all = [...mine, foreign];
    check('other project', await observe(all, { projectId, task_ids: all, status: 'in_progress' }));
  });

  test('one unknown id is refused, nothing written', async () => {
    const ids = [await seed(), await seed()];
    const all = [...ids, '00000000-0000-4000-8000-000000000000'];
    check('unknown id', await observe(ids, { projectId, task_ids: all, status: 'in_progress' }));
  });

  test('a live-claimed task is fenced and reported, the rest updated', async () => {
    const ids = [await seed({ stage: 'ready', metadata: { punch: completePunch } }), await seed({ stage: 'ready', metadata: { punch: completePunch } })];
    const claim: any = await routeExecutor('task_claim', validateToolArguments('task_claim', { projectId, taskId: ids[0], actor: 'holder-a' }));
    expect(claim.structuredContent.claimed).toBe(true);
    check('claimed fenced', await observe(ids, { projectId, task_ids: ids, priority: 'high' }));
  });

  test('stage plus punch merge across rows', async () => {
    const ids = [
      await seed({ metadata: { keep: 1, punch: { proofKind: 'build', note: 'old' } } }),
      await seed({ metadata: { other: 2 } }),
    ];
    check('stage punch merge', await observe(ids, { projectId, task_ids: ids, stage: 'ready', punch: completePunch }));
  });

  test('stage ready with an incomplete punch is refused as a whole', async () => {
    const ids = [await seed({ metadata: { punch: completePunch } }), await seed()];
    check('ready incomplete', await observe(ids, { projectId, task_ids: ids, stage: 'ready' }));
  });

  test('stage move onto merged with a punch that fails the merge rule', async () => {
    const ids = [await seed({ stage: 'ready', metadata: { punch: completePunch } }), await seed({ stage: 'draft', metadata: { punch: completePunch } })];
    check('merge rule report', await observe(ids, { projectId, task_ids: ids, stage: 'merged' }));
  });

  test('metadata merge plus notes', async () => {
    const ids = [await seed(), await seed({ metadata: { keep: 9, extra: true } })];
    check('metadata merge', await observe(ids, { projectId, task_ids: ids, metadata: { added: 'x', drop: null }, notes: 'swept' }));
  });

  test('empty id list', async () => {
    const ids = [await seed()];
    check('empty ids', await observe(ids, { projectId, task_ids: [], status: 'in_progress' }));
  });
});
