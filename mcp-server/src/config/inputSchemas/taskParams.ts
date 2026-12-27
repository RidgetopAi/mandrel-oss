import { z } from 'zod';
import { TASK_MAX_DEPENDENCIES, TASK_MAX_PUNCH_CLAUSES, TASK_MAX_PUNCH_TOUCHES } from '../taskConfig.js';
import { transientCap } from '../fieldLimits.js';
import { BLOCKED_ON_VALUES } from '../blockedOnConfig.js';
import { TASK_STAGES, PUNCH_PROOF_KINDS, PUNCH_SOURCES } from '../taskStageConfig.js';
import { uuidOrShortId } from './primitives.js';

// Task enums — defined ONCE and reused across task_create/list/update/bulk_update
// so the advertised + accepted value sets can never drift apart (one
// centralized definition, not N copies). taskStatusEnum INCLUDES 'cancelled' to
// match the `tasks.status` column (varchar(50), no CHECK constraint — see the
// COMMENT in 000_baseline_schema.sql which documents 'cancelled' as a real value).
// Previously task_create/list/update advertised only todo/in_progress/completed/
// blocked while task_bulk_update already allowed 'cancelled' → a status the DB
// accepts was rejected by the validator on the single-task path (A3).
export const taskStatusEnum = z.enum(['todo', 'in_progress', 'blocked', 'completed', 'cancelled']);
// P5.5 / migration 093 — WHO must act next. Built from BLOCKED_ON_VALUES rather than typed
// here, so the advertised value set, the accepted value set and the database's CHECK
// constraint cannot drift apart (one centralized definition, not N copies).
// `.nullable()` is deliberate and is NOT the same as `.optional()`: OMITTED means "do not
// touch this field" and the statement never names the column; explicit NULL means "clear
// it", and both must be expressible or a caller can set a value and never unset it.
export const taskBlockedOnEnum = z.enum(
  BLOCKED_ON_VALUES as unknown as [string, ...string[]],
);
export const taskPriorityEnum = z.enum(['low', 'medium', 'high', 'urgent']);
// THE PUNCH LIST LANE (migration 101). Defined ONCE from
// config/taskStageConfig.ts (a past incident — one centralized definition, not N copies) so the
// advertised value set, the accepted value set and the DB CHECK cannot drift apart, the same
// discipline taskBlockedOnEnum above follows for BLOCKED_ON_VALUES.
export const taskStageEnum = z.enum(TASK_STAGES as unknown as [string, ...string[]]);
// THE STRUCTURED PUNCH CONTRACT. ONE
// `{ text, owner, proof? }` clause of `punch.doneWhen`. `owner`/`proof` are left OPTIONAL
// here (not `.refine()`d into requiredness) so a malformed clause — one missing `owner`, or
// a `lane` clause missing `proof` — reaches services/taskPunchCompleteness.ts, which is
// what produces the exact `doneWhen[<i>].<field>` refusal path a caller can act on, instead
// of a generic zod error naming the whole array. `.passthrough()` so an extra, forward-
// compatible key on a clause is never silently stripped.
export const punchDoneWhenClauseParam = z.object({
  text: z.string().max(transientCap('punchDoneWhen')).optional(),
  owner: z.string().max(transientCap('punchOwner')).optional(),
  proof: z.string().max(transientCap('punchProof')).optional(),
}).passthrough();

// The punch-list "done when / how proven / where it came from" object (task_create /
// task_update). Stored by shallow merge into `metadata.punch` — see utils/punchMerge.ts.
// Each field independently optional so a caller can fill the form progressively across
// multiple calls without erasing what an earlier call set.
// Each field `.nullable()` — matching baseMetadata's "explicit null deletes a key" merge
// contract (utils/punchMerge.ts) — so a caller can clear ONE punch field (e.g. re-opening
// `proofKind` while keeping `doneWhen`) without deleting the whole object via metadata.
export const punchParam = z.object({
  // THE STRUCTURED CONTRACT: an array of clauses is REQUIRED at stage='ready' (services/
  // taskPunchCompleteness.ts refuses a string, an empty array, or a malformed clause there
  // — naming the exact field). The bare STRING branch is the LEGACY shape: still accepted
  // here (so an in-flight row sitting at any OTHER stage keeps working, an earlier decision's
  // "unguarded off-ready" rule), but refused the moment the row is AT or MOVING TO ready.
  doneWhen: z.union([
    z.string().min(1).max(transientCap('punchDoneWhen')),
    z.array(punchDoneWhenClauseParam).max(TASK_MAX_PUNCH_CLAUSES),
  ]).nullable().optional(),
  proofKind: z.enum(PUNCH_PROOF_KINDS as unknown as [string, ...string[]]).nullable().optional(),
  source: z.enum(PUNCH_SOURCES as unknown as [string, ...string[]]).nullable().optional(),
  // repo-relative paths/globs the change will edit. Optional; when present each entry must
  // be a non-empty string (a caller who means "nothing yet" omits the field, not `[""]`).
  touches: z.array(z.string().min(1).max(transientCap('punchTouches'))).max(TASK_MAX_PUNCH_TOUCHES).nullable().optional(),
  // SERVER-MIRRORED, NEVER CALLER-WRITABLE: the SAME id shape `dependencies`
  // accepts (full UUID or 8+-hex short id). Declared here so the shape is documented and
  // validated on the wire; utils/punchMerge.ts#reconcilePunchDependsOn is what actually
  // enforces "only via `dependencies`" and refuses a direct set with [PUNCH_DEPENDS_ON_DIRECT].
  dependsOn: z.array(uuidOrShortId()).max(TASK_MAX_DEPENDENCIES).optional(),
  // CANONICAL BUILD / VERDICT BLOCKS: declared so the keys survive parsing;
  // their field shapes are owned and validated on write by config/punchMergeRuleConfig.ts
  // (handlers/tasks.ts assertEvidenceShape), which names the offending field.
  // zod 4: a bare z.any() key is REQUIRED (zod 3 treated it as optional) — keep it optional.
  build: z.any().optional(),
  verdict: z.any().optional(),
}).optional();
