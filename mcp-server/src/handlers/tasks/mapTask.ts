import type { Task } from '../../types/task.js';

/**
 * The single row → Task mapper every task READ surface renders through (moved verbatim out of
 * TasksHandler.mapTask, which stays as a one-line delegate).
 */
export function mapTask(row: any): Task {
    return {
        id: row.id,
        projectId: row.project_id,
        sessionId: row.session_id,  // TS005-1: Include session_id in mapped task
        title: row.title,
        description: row.description,
        type: row.type,
        status: row.status,
        // migration 101: the Punch List lane, source of truth over
        // `status`. Present whenever the row was SELECTed with `*` (every existing task
        // read already is); null on a cancelled task or a legacy row nothing has touched.
        stage: row.stage ?? null,
        priority: row.priority,
        dependencies: row.dependencies || [],
        tags: row.tags || [],
        metadata: row.metadata || {},
        assignedTo: row.assigned_to,
        createdBy: row.created_by,
        progress: row.progress || 0,
        startedAt: row.started_at,
        completedAt: row.completed_at,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        // P5.5: ABSENT-WHEN-ABSENT. `in row` and not `?? null`, because a SELECT that
        // never named the column and a column whose value is NULL are different facts,
        // and only one of them is "nobody is blocking this task".
        ...('blocked_on' in row ? { blockedOn: row.blocked_on } : {}),
        ...('due_at' in row ? { dueAt: row.due_at } : {}),
        ...('archived_at' in row ? { archivedAt: row.archived_at } : {}),
        // 098: WHEN THIS TASK LEFT THE BOARD, by either terminal door.
        // Same absent-when-absent rule and the same three facts: key ABSENT means this
        // deployment has no such column (pre-098), `null` means the task is still open,
        // a value means it closed. Collapsing the first two would make every task on an
        // un-migrated instance look permanently open.
        ...('closed_at' in row ? { closedAt: row.closed_at } : {}),
        // DECLARED BRANCH MEMBERSHIP, under the SAME absent-when-absent
        // rule and for the same reason: three different facts, three different values,
        // never collapsed.
        //   key ABSENT  — this SELECT did not join membership. Nobody measured.
        //   value null  — it DID join and this task is a member of no branch. A fact.
        //   an object   — the spine it was written on.
        // Collapsing the first two is the bug this field exists to fix, one layer up: a
        // consumer that reads a missing key as "no branch" is exactly the board that
        // called 14 declared members branchless.
        ...('membership_spine_id' in row
            ? {
                branchMembership: row.membership_spine_id
                    ? {
                        spineId: row.membership_spine_id,
                        spineType: row.membership_spine_type,
                        source: row.membership_source,
                    }
                    : null,
              }
            : {}),
        // ATOMIC TASK CLAIM: surface the claim state through the TOOL
        // contract, so "who holds this task?" is answerable without reaching past the
        // public surface into SQL ([[no-cheating-feel-the-pain]]). Undefined (not null)
        // when the column is absent from the projection, so partial SELECTs stay honest.
        //
        // THE TOKEN IS WITHHELD HERE, AND THIS IS THE CHOKE POINT THAT ENFORCES IT.
        // `row.claim_id` is read (a plain `SELECT *` returns it) and deliberately NOT
        // mapped: mapTask is the single function every task READ surface — task_details,
        // task_list, create/update responses, the Command UI — renders through, so one
        // omission here withholds the token from ALL of them instead of N per-surface
        // redactions free to drift. A published fencing token is a bearer
        // capability, not a fence. "Who holds it / until when / is it live" is enough to
        // reason about a claim; only the winner needs the key.
        version: row.version,
        claimActor: row.claim_actor,
        claimExpiresAt: row.claim_expires_at,
        claimLive: row.claim_expires_at === undefined && row.claim_id === undefined
            ? undefined // the projection carried no claim columns — stay honest, don't assert "not live"
            : Boolean(row.claim_id && row.claim_expires_at && new Date(row.claim_expires_at).getTime() > Date.now())
    };
}
