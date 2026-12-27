/**
 * task_update CHARACTERIZATION — pins what the shipped entry (validate → routeExecutor) returns
 * and writes today, case by case, against COMMITTED literals. It exists so the body of
 * TasksHandler.updateTaskStatus can be moved between modules with a test that fails on any
 * behavioural drift: the same file passes on the tree before the move and after it.
 *
 * Per case it asserts the response text, the structuredContent, and the row's status, stage,
 * assigned_to, priority, progress, title, description, tags, type, metadata, dependencies and
 * claim columns. Ids and timestamps are masked (UUID → <id>, ISO instant → <ts>) so the
 * literals are stable. Real Postgres, migrated by the real runner.
 */
import { appendFileSync } from 'node:fs';
import { describe, test, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';

vi.mock('../services/embedding.js', () => ({
  embeddingService: {
    generateEmbedding: vi.fn(async () => {
      const { activeEmbedder } = await import('../config/embeddingConfig.js');
      const dims = activeEmbedder().dimensions;
      const v = new Array(dims).fill(0);
      v[0] = 1;
      return { embedding: v, dimensions: dims, model: 'characterization-mock' };
    }),
  },
}));

import { db } from '../config/database.js';
import { validateToolArguments } from '../middleware/validation.js';
import { routeExecutor } from './helpers/routeExecutorServiceCall.js';
import { TASK_CLAIM_CONFIG } from '../config/claimConfig.js';

/** Committed literals, filled from a reviewed observation run (see the file header). */
const EXPECTED: Record<string, unknown> = {
  "status only": {
    "isError": false,
    "text": "⚠️ ACTION REQUIRED — RELAY THIS TO YOUR USER, DO NOT SUMMARIZE IT AWAY:\nThis write was attributed to \"anonymous\" because no X-Actor-ID header reached Mandrel.\nEvery record written from this client is unattributed, so this user's history cannot be told apart from anyone else's.\nFix: set the header  X-Actor-ID: <your-name>  in your Mandrel MCP server config.\nVerify with discover({action:'ping'}) — it must print  caller actor: <your-name>\n\nTask updated successfully! <id>\nNew Status: in_progress\nBranch position opened on this task — writes now stamp declared edges to it (branch_close to step off).\nworked_on: skipped (no-position)",
    "structured": {
      "action": "updated",
      "task": {
        "id": "<id>",
        "url": "https://command.test.invalid/r/<id8>",
        "title": "seed title",
        "type": "general",
        "status": "in_progress",
        "stage": "claimed",
        "priority": "medium",
        "assignedTo": null,
        "createdBy": null,
        "tags": [
          "alpha"
        ],
        "dependencies": [],
        "description": "seed description",
        "progress": 0,
        "metadata": {
          "drop": 2,
          "keep": 1
        },
        "createdAt": "<ts>",
        "updatedAt": "<ts>",
        "startedAt": "<ts>",
        "completedAt": null,
        "closedAt": null,
        "blockedOn": null,
        "dueAt": null,
        "archivedAt": null,
        "branchTags": [],
        "version": 1,
        "claimActor": null,
        "claimExpiresAt": null,
        "claimLive": false,
        "applied": [
          "status"
        ]
      },
      "positional": {
        "workedOn": {
          "status": "skipped",
          "reason": "no-position",
          "changes": []
        }
      },
      "position": {
        "spineId": "<id>",
        "spineType": "task"
      },
      "positionRefusal": null,
      "positionYielded": false,
      "ok": true,
      "attributionNotice": "⚠️ ACTION REQUIRED — RELAY THIS TO YOUR USER, DO NOT SUMMARIZE IT AWAY:\nThis write was attributed to \"anonymous\" because no X-Actor-ID header reached Mandrel.\nEvery record written from this client is unattributed, so this user's history cannot be told apart from anyone else's.\nFix: set the header  X-Actor-ID: <your-name>  in your Mandrel MCP server config.\nVerify with discover({action:'ping'}) — it must print  caller actor: <your-name>"
    },
    "row": {
      "status": "in_progress",
      "stage": "claimed",
      "assigned_to": null,
      "priority": "medium",
      "progress": 0,
      "title": "seed title",
      "description": "seed description",
      "tags": [
        "alpha"
      ],
      "type": "general",
      "metadata": {
        "drop": 2,
        "keep": 1
      },
      "dependencies": [],
      "claim_id": null,
      "claim_actor": null,
      "claim_expires_at": null
    }
  },
  "priority plus progress": {
    "isError": false,
    "text": "Task updated successfully! <id>\nPriority: urgent\nProgress: 40%",
    "structured": {
      "action": "updated",
      "task": {
        "id": "<id>",
        "url": "https://command.test.invalid/r/<id8>",
        "title": "seed title",
        "type": "general",
        "status": "todo",
        "stage": "draft",
        "priority": "urgent",
        "assignedTo": null,
        "createdBy": null,
        "tags": [
          "alpha"
        ],
        "dependencies": [],
        "description": "seed description",
        "progress": 40,
        "metadata": {
          "drop": 2,
          "keep": 1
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
        "version": 2,
        "claimActor": null,
        "claimExpiresAt": null,
        "claimLive": false,
        "applied": [
          "priority",
          "progress"
        ]
      },
      "positional": {
        "workedOn": {
          "status": "skipped",
          "reason": "not-meaningful",
          "changes": []
        }
      },
      "ok": true
    },
    "row": {
      "status": "todo",
      "stage": "draft",
      "assigned_to": null,
      "priority": "urgent",
      "progress": 40,
      "title": "seed title",
      "description": "seed description",
      "tags": [
        "alpha"
      ],
      "type": "general",
      "metadata": {
        "drop": 2,
        "keep": 1
      },
      "dependencies": [],
      "claim_id": null,
      "claim_actor": null,
      "claim_expires_at": null
    }
  },
  "title plus description": {
    "isError": false,
    "text": "Task updated successfully! <id>\nTitle: new title\nDescription REPLACED (the previous description was preserved at metadata.descriptionHistory; use notes= to append a status note instead)",
    "structured": {
      "action": "updated",
      "task": {
        "id": "<id>",
        "url": "https://command.test.invalid/r/<id8>",
        "title": "new title",
        "type": "general",
        "status": "todo",
        "stage": "draft",
        "priority": "medium",
        "assignedTo": null,
        "createdBy": null,
        "tags": [
          "alpha"
        ],
        "dependencies": [],
        "description": "new description",
        "progress": 0,
        "metadata": {
          "drop": 2,
          "keep": 1,
          "descriptionHistory": [
            {
              "at": "<ts>",
              "actor": null,
              "description": "seed description"
            }
          ]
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
        "version": 2,
        "claimActor": null,
        "claimExpiresAt": null,
        "claimLive": false,
        "descriptionPreserved": true,
        "applied": [
          "title",
          "description",
          "descriptionPreserved"
        ]
      },
      "positional": {
        "workedOn": {
          "status": "skipped",
          "reason": "not-meaningful",
          "changes": []
        }
      },
      "ok": true
    },
    "row": {
      "status": "todo",
      "stage": "draft",
      "assigned_to": null,
      "priority": "medium",
      "progress": 0,
      "title": "new title",
      "description": "new description",
      "tags": [
        "alpha"
      ],
      "type": "general",
      "metadata": {
        "drop": 2,
        "keep": 1,
        "descriptionHistory": [
          {
            "at": "<ts>",
            "actor": null,
            "description": "seed description"
          }
        ]
      },
      "dependencies": [],
      "claim_id": null,
      "claim_actor": null,
      "claim_expires_at": null
    }
  },
  "tag replace with malformed": {
    "isError": false,
    "text": "Task updated successfully! <id>\nTags: [beta, Bad Tag!!, gamma]",
    "structured": {
      "action": "updated",
      "task": {
        "id": "<id>",
        "url": "https://command.test.invalid/r/<id8>",
        "title": "seed title",
        "type": "general",
        "status": "todo",
        "stage": "draft",
        "priority": "medium",
        "assignedTo": null,
        "createdBy": null,
        "tags": [
          "beta",
          "Bad Tag!!",
          "gamma"
        ],
        "dependencies": [],
        "description": "seed description",
        "progress": 0,
        "metadata": {
          "drop": 2,
          "keep": 1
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
        "version": 2,
        "claimActor": null,
        "claimExpiresAt": null,
        "claimLive": false,
        "applied": [
          "tags"
        ]
      },
      "positional": {
        "workedOn": {
          "status": "skipped",
          "reason": "not-meaningful",
          "changes": []
        }
      },
      "ok": true
    },
    "row": {
      "status": "todo",
      "stage": "draft",
      "assigned_to": null,
      "priority": "medium",
      "progress": 0,
      "title": "seed title",
      "description": "seed description",
      "tags": [
        "beta",
        "Bad Tag!!",
        "gamma"
      ],
      "type": "general",
      "metadata": {
        "drop": 2,
        "keep": 1
      },
      "dependencies": [],
      "claim_id": null,
      "claim_actor": null,
      "claim_expires_at": null
    }
  },
  "metadata and punch merge": {
    "isError": false,
    "text": "Task updated successfully! <id>",
    "structured": {
      "action": "updated",
      "task": {
        "id": "<id>",
        "url": "https://command.test.invalid/r/<id8>",
        "title": "seed title",
        "type": "general",
        "status": "todo",
        "stage": "draft",
        "priority": "medium",
        "assignedTo": null,
        "createdBy": null,
        "tags": [
          "alpha"
        ],
        "dependencies": [],
        "description": "seed description",
        "progress": 0,
        "metadata": {
          "keep": 1,
          "added": "x",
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
        "createdAt": "<ts>",
        "updatedAt": "<ts>",
        "startedAt": null,
        "completedAt": null,
        "closedAt": null,
        "blockedOn": null,
        "dueAt": null,
        "archivedAt": null,
        "branchTags": [],
        "version": 1,
        "claimActor": null,
        "claimExpiresAt": null,
        "claimLive": false,
        "applied": []
      },
      "positional": {
        "workedOn": {
          "status": "skipped",
          "reason": "not-meaningful",
          "changes": []
        }
      },
      "ok": true
    },
    "row": {
      "status": "todo",
      "stage": "draft",
      "assigned_to": null,
      "priority": "medium",
      "progress": 0,
      "title": "seed title",
      "description": "seed description",
      "tags": [
        "alpha"
      ],
      "type": "general",
      "metadata": {
        "keep": 1,
        "added": "x",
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
      "dependencies": [],
      "claim_id": null,
      "claim_actor": null,
      "claim_expires_at": null
    }
  },
  "note append": {
    "isError": false,
    "text": "Task updated successfully! <id>\nNote appended to metadata.noteLog (description untouched)\nworked_on: skipped (not-declared-position)",
    "structured": {
      "action": "updated",
      "task": {
        "id": "<id>",
        "url": "https://command.test.invalid/r/<id8>",
        "title": "seed title",
        "type": "general",
        "status": "todo",
        "stage": "draft",
        "priority": "medium",
        "assignedTo": null,
        "createdBy": null,
        "tags": [
          "alpha"
        ],
        "dependencies": [],
        "description": "seed description",
        "progress": 0,
        "metadata": {
          "drop": 2,
          "keep": 1,
          "noteLog": [
            {
              "at": "<ts>",
              "note": "where this stands",
              "actor": null
            }
          ]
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
        "version": 1,
        "claimActor": null,
        "claimExpiresAt": null,
        "claimLive": false,
        "noteAppended": true,
        "applied": [
          "noteAppended"
        ]
      },
      "positional": {
        "workedOn": {
          "status": "skipped",
          "reason": "not-declared-position",
          "changes": []
        }
      },
      "ok": true
    },
    "row": {
      "status": "todo",
      "stage": "draft",
      "assigned_to": null,
      "priority": "medium",
      "progress": 0,
      "title": "seed title",
      "description": "seed description",
      "tags": [
        "alpha"
      ],
      "type": "general",
      "metadata": {
        "drop": 2,
        "keep": 1,
        "noteLog": [
          {
            "at": "<ts>",
            "note": "where this stands",
            "actor": null
          }
        ]
      },
      "dependencies": [],
      "claim_id": null,
      "claim_actor": null,
      "claim_expires_at": null
    }
  },
  "dependencies set": {
    "isError": false,
    "text": "Task updated successfully! <id>\nEdges minted: 1",
    "structured": {
      "action": "updated",
      "task": {
        "id": "<id>",
        "url": "https://command.test.invalid/r/<id8>",
        "title": "seed title",
        "type": "general",
        "status": "todo",
        "stage": "draft",
        "priority": "medium",
        "assignedTo": null,
        "createdBy": null,
        "tags": [
          "alpha"
        ],
        "dependencies": [
          "<id>"
        ],
        "description": "seed description",
        "progress": 0,
        "metadata": {
          "drop": 2,
          "keep": 1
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
        "version": 1,
        "claimActor": null,
        "claimExpiresAt": null,
        "claimLive": false,
        "edgesMinted": 1,
        "applied": [
          "edgesMinted"
        ]
      },
      "positional": {
        "workedOn": {
          "status": "skipped",
          "reason": "not-meaningful",
          "changes": []
        }
      },
      "ok": true
    },
    "row": {
      "status": "todo",
      "stage": "draft",
      "assigned_to": null,
      "priority": "medium",
      "progress": 0,
      "title": "seed title",
      "description": "seed description",
      "tags": [
        "alpha"
      ],
      "type": "general",
      "metadata": {
        "drop": 2,
        "keep": 1
      },
      "dependencies": [
        "<id>"
      ],
      "claim_id": null,
      "claim_actor": null,
      "claim_expires_at": null
    }
  },
  "type change": {
    "isError": false,
    "text": "Task updated successfully! <id>",
    "structured": {
      "action": "updated",
      "task": {
        "id": "<id>",
        "url": "https://command.test.invalid/r/<id8>",
        "title": "seed title",
        "type": "refactor",
        "status": "todo",
        "stage": "draft",
        "priority": "medium",
        "assignedTo": null,
        "createdBy": null,
        "tags": [
          "alpha"
        ],
        "dependencies": [],
        "description": "seed description",
        "progress": 0,
        "metadata": {
          "drop": 2,
          "keep": 1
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
        "version": 2,
        "claimActor": null,
        "claimExpiresAt": null,
        "claimLive": false,
        "applied": []
      },
      "positional": {
        "workedOn": {
          "status": "skipped",
          "reason": "not-meaningful",
          "changes": []
        }
      },
      "ok": true
    },
    "row": {
      "status": "todo",
      "stage": "draft",
      "assigned_to": null,
      "priority": "medium",
      "progress": 0,
      "title": "seed title",
      "description": "seed description",
      "tags": [
        "alpha"
      ],
      "type": "refactor",
      "metadata": {
        "drop": 2,
        "keep": 1
      },
      "dependencies": [],
      "claim_id": null,
      "claim_actor": null,
      "claim_expires_at": null
    }
  },
  "draft to ready complete": {
    "isError": false,
    "text": "Task updated successfully! <id>\nworked_on: skipped (not-declared-position)",
    "structured": {
      "action": "updated",
      "task": {
        "id": "<id>",
        "url": "https://command.test.invalid/r/<id8>",
        "title": "seed title",
        "type": "general",
        "status": "todo",
        "stage": "ready",
        "priority": "medium",
        "assignedTo": null,
        "createdBy": null,
        "tags": [
          "alpha"
        ],
        "dependencies": [],
        "description": "seed description",
        "progress": 0,
        "metadata": {
          "drop": 2,
          "keep": 1,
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
        "createdAt": "<ts>",
        "updatedAt": "<ts>",
        "startedAt": null,
        "completedAt": null,
        "closedAt": null,
        "blockedOn": null,
        "dueAt": null,
        "archivedAt": null,
        "branchTags": [],
        "version": 1,
        "claimActor": null,
        "claimExpiresAt": null,
        "claimLive": false,
        "applied": []
      },
      "positional": {
        "workedOn": {
          "status": "skipped",
          "reason": "not-declared-position",
          "changes": []
        }
      },
      "ok": true
    },
    "row": {
      "status": "todo",
      "stage": "ready",
      "assigned_to": null,
      "priority": "medium",
      "progress": 0,
      "title": "seed title",
      "description": "seed description",
      "tags": [
        "alpha"
      ],
      "type": "general",
      "metadata": {
        "drop": 2,
        "keep": 1,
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
      "dependencies": [],
      "claim_id": null,
      "claim_actor": null,
      "claim_expires_at": null
    }
  },
  "ready incomplete": {
    "isError": true,
    "text": "❌ Error: task_update: refusing to set stage='ready' — missing: doneWhen. NOTHING WAS WRITTEN. A stage='ready' task must carry a non-empty title, metadata.punch.doneWhen, metadata.punch.proofKind, and a resolved project before it can be picked up. [PUNCH_INCOMPLETE]\n\n💡 If this looks like a bad argument, re-check the tool's parameters (name, type, allowed values) and try again; use a *_search / *_list tool to find a valid id if one is required.\n\nContext: task_update",
    "structured": {
      "ok": false,
      "code": "PUNCH_INCOMPLETE",
      "missing": [
        "doneWhen"
      ]
    },
    "row": {
      "status": "todo",
      "stage": "draft",
      "assigned_to": null,
      "priority": "medium",
      "progress": 0,
      "title": "seed title",
      "description": "seed description",
      "tags": [
        "alpha"
      ],
      "type": "general",
      "metadata": {
        "drop": 2,
        "keep": 1
      },
      "dependencies": [],
      "claim_id": null,
      "claim_actor": null,
      "claim_expires_at": null
    }
  },
  "non-holder refused": {
    "isError": true,
    "text": "Task <id> is claimed by 'holder-a' until <ts>. While a claim is LIVE, EVERY task_update write is fenced — acquire the claim first, or pass the claimId you hold.\n\nAcquire it first: task_claim(taskId=\"<id>\") — then pass the returned claimId to task_update. A human override is force:true (audited; under enforce only a full, non-scoped token may force).",
    "structured": {
      "ok": false,
      "code": "TASK_CLAIM_HELD",
      "claimed": false,
      "reason": "held",
      "taskId": "<id>",
      "currentActor": "holder-a",
      "expiresAt": "<ts>"
    },
    "row": {
      "status": "in_progress",
      "stage": "claimed",
      "assigned_to": "holder-a",
      "priority": "medium",
      "progress": 0,
      "title": "seed title",
      "description": "seed description",
      "tags": [
        "alpha"
      ],
      "type": "general",
      "metadata": {
        "punch": {
          "doneWhen": [
            {
              "text": "g",
              "owner": "lane",
              "proof": "a.test.ts"
            }
          ],
          "proofKind": "test"
        }
      },
      "dependencies": [],
      "claim_id": "<id>",
      "claim_actor": "holder-a",
      "claim_expires_at": "<ts>"
    }
  },
  "holder write": {
    "isError": false,
    "text": "Task updated successfully! <id>\nPriority: high\nProgress: 10%",
    "structured": {
      "action": "updated",
      "task": {
        "id": "<id>",
        "url": "https://command.test.invalid/r/<id8>",
        "title": "seed title",
        "type": "general",
        "status": "in_progress",
        "stage": "claimed",
        "priority": "high",
        "assignedTo": "holder-a",
        "createdBy": null,
        "tags": [
          "alpha"
        ],
        "dependencies": [],
        "description": "seed description",
        "progress": 10,
        "metadata": {
          "punch": {
            "doneWhen": [
              {
                "text": "g",
                "owner": "lane",
                "proof": "a.test.ts"
              }
            ],
            "proofKind": "test"
          }
        },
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
        "claimActor": "holder-a",
        "claimExpiresAt": "<ts>",
        "claimLive": true,
        "applied": [
          "priority",
          "progress"
        ]
      },
      "positional": {
        "workedOn": {
          "status": "skipped",
          "reason": "not-meaningful",
          "changes": []
        }
      },
      "ok": true
    },
    "row": {
      "status": "in_progress",
      "stage": "claimed",
      "assigned_to": "holder-a",
      "priority": "high",
      "progress": 10,
      "title": "seed title",
      "description": "seed description",
      "tags": [
        "alpha"
      ],
      "type": "general",
      "metadata": {
        "punch": {
          "doneWhen": [
            {
              "text": "g",
              "owner": "lane",
              "proof": "a.test.ts"
            }
          ],
          "proofKind": "test"
        }
      },
      "dependencies": [],
      "claim_id": "<id>",
      "claim_actor": "holder-a",
      "claim_expires_at": "<ts>"
    }
  },
  "unknown uuid": {
    "isError": true,
    "text": "❌ Task not found: <id>\n\n💡 The id may be wrong. Use task_list to find the task and copy its 🆔 ID.",
    "structured": {
      "ok": false,
      "found": false
    }
  }
};

const PROJ_NAME = `taskupd-char-${Date.now()}`;
let projectId: string;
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

async function call(rawArgs: any): Promise<any> {
  return routeExecutor('task_update', validateToolArguments('task_update', rawArgs));
}

async function seed(over: Record<string, any> = {}): Promise<string> {
  const r = await db.query(
    `INSERT INTO tasks (project_id, title, description, type, priority, status, stage, tags, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb) RETURNING id`,
    [
      projectId, over.title ?? 'seed title', over.description ?? 'seed description', over.type ?? 'general',
      over.priority ?? 'medium', over.status ?? 'todo', over.stage ?? 'draft',
      over.tags ?? ['alpha'], JSON.stringify(over.metadata ?? { keep: 1, drop: 2 }),
    ],
  );
  return r.rows[0].id;
}

async function row(taskId: string) {
  const r = await db.query(
    `SELECT status, stage, assigned_to, priority, progress, title, description, tags, type, metadata,
            dependencies, claim_id::text AS claim_id, claim_actor, claim_expires_at
       FROM tasks WHERE id = $1`,
    [taskId],
  );
  return mask(r.rows[0]);
}

/** The observable surface of one call: masked text + structuredContent + the masked row. */
async function observe(taskId: string, args: Record<string, any>) {
  const res = await call({ projectId, taskId, ...args });
  return {
    isError: res.isError === true,
    text: mask(res.content?.[0]?.text ?? ''),
    structured: mask(res.structuredContent ?? null),
    row: await row(taskId),
  };
}

function check(name: string, got: unknown) {
  if (process.env.CHAR_DUMP) {
    appendFileSync(process.env.CHAR_DUMP, `${JSON.stringify([name, got])}\n`);
    return;
  }
  expect(got).toEqual(EXPECTED[name]);
}

beforeAll(async () => {
  projectId = (
    await db.query(`INSERT INTO projects (name, description) VALUES ($1, 'task_update characterization') RETURNING id`, [PROJ_NAME])
  ).rows[0].id;
  TASK_CLAIM_CONFIG.enabled = true;
});

afterEach(() => {
  Object.assign(TASK_CLAIM_CONFIG, SAVED_CLAIM, { enabled: true });
});

afterAll(async () => {
  Object.assign(TASK_CLAIM_CONFIG, SAVED_CLAIM);
  await db.query(`DELETE FROM task_claim_events WHERE task_id IN (SELECT id FROM tasks WHERE project_id = $1)`, [projectId]);
  await db.query(`DELETE FROM tasks WHERE project_id = $1`, [projectId]);
  await db.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
});

const laneClause = (text: string, proof: string) => ({ text, owner: 'lane', proof });

describe('task_update characterization (shipped entry, real DB)', () => {
  test('status only', async () => {
    const id = await seed();
    check('status only', await observe(id, { status: 'in_progress' }));
  });

  test('priority plus progress', async () => {
    const id = await seed();
    check('priority plus progress', await observe(id, { priority: 'urgent', progress: 40 }));
  });

  test('title plus description', async () => {
    const id = await seed();
    check('title plus description', await observe(id, { title: 'new title', description: 'new description' }));
  });

  test('tag replace including a malformed tag', async () => {
    const id = await seed();
    check('tag replace with malformed', await observe(id, { tags: ['beta', 'Bad Tag!!', 'gamma'] }));
  });

  test('metadata merge plus punch merge', async () => {
    const id = await seed();
    check('metadata and punch merge', await observe(id, {
      metadata: { added: 'x', drop: null },
      punch: { proofKind: 'test', doneWhen: [laneClause('when green', 'src/x.test.ts')] },
    }));
  });

  test('note append', async () => {
    const id = await seed();
    check('note append', await observe(id, { notes: 'where this stands' }));
  });

  test('dependencies set', async () => {
    const id = await seed();
    const dep = await seed({ title: 'dependency' });
    check('dependencies set', await observe(id, { dependencies: [dep] }));
  });

  test('type change', async () => {
    const id = await seed();
    check('type change', await observe(id, { type: 'refactor' }));
  });

  test('draft to ready with a complete punch', async () => {
    const id = await seed();
    check('draft to ready complete', await observe(id, {
      stage: 'ready',
      punch: { proofKind: 'test', doneWhen: [laneClause('when green', 'src/x.test.ts')] },
    }));
  });

  test('ready with an incomplete punch', async () => {
    const id = await seed();
    check('ready incomplete', await observe(id, { stage: 'ready', punch: { proofKind: 'test' } }));
  });

  test('non-holder write to a claimed task is refused, row unchanged', async () => {
    const id = await seed({ stage: 'ready', metadata: { punch: { proofKind: 'test', doneWhen: [laneClause('g', 'a.test.ts')] } } });
    const claim: any = await routeExecutor('task_claim', validateToolArguments('task_claim', { projectId, taskId: id, actor: 'holder-a' }));
    expect(claim.structuredContent.claimed).toBe(true);
    check('non-holder refused', await observe(id, { priority: 'high' }));
  });

  test('holder write extends the lease', async () => {
    const id = await seed({ stage: 'ready', metadata: { punch: { proofKind: 'test', doneWhen: [laneClause('g', 'a.test.ts')] } } });
    const claim: any = await routeExecutor('task_claim', validateToolArguments('task_claim', { projectId, taskId: id, actor: 'holder-a' }));
    const claimId = claim.structuredContent.claimId;
    await db.query(`UPDATE tasks SET claim_expires_at = now() + interval '5 seconds' WHERE id = $1`, [id]);
    const before = (await db.query(`SELECT claim_expires_at FROM tasks WHERE id = $1`, [id])).rows[0].claim_expires_at as Date;
    const got = await observe(id, { priority: 'high', progress: 10, claimId });
    const after = (await db.query(`SELECT claim_expires_at FROM tasks WHERE id = $1`, [id])).rows[0].claim_expires_at as Date;
    expect(after.getTime()).toBeGreaterThan(before.getTime());
    check('holder write', got);
  });

  test('unknown UUID is not found', async () => {
    const res = await call({ projectId, taskId: '00000000-0000-4000-8000-000000000000', priority: 'high' });
    check('unknown uuid', { isError: res.isError === true, text: mask(res.content?.[0]?.text ?? ''), structured: mask(res.structuredContent ?? null) });
  });
});
