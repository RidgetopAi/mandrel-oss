/**
 * taskStageConfig — the SEVEN-STAGE PUNCH LIST LANE (migration 101).
 *
 * ONE declaration of the stage vocabulary so the validator's enum, the DB CHECK, the
 * status-derivation rules and the completeness rule all read the same list (
 * one centralized definition, not N copies). The DB CHECK in migration 101 is the
 * authoritative mirror at the lowest layer; this is the application-layer copy pinned to
 * it by an executed test (taskStageStatusSync.contract.test.ts).
 */

import { TASK_STAGES } from '@mandrel/contracts';
import type { TaskStage } from '@mandrel/contracts';

/** The seven stages, in punch-list order — declared in @mandrel/contracts. */
export { TASK_STAGES };
export type { TaskStage };

/**
 * The stage that triggers the "punch is complete" gate (task_create / task_update).
 * Setting stage to this value REQUIRES title, `metadata.punch.doneWhen`,
 * `metadata.punch.proofKind`, and a resolved project — see services/taskPunchCompleteness.ts.
 */
export const PUNCH_GATE_STAGE: TaskStage = 'ready';

/** The reserved metadata key the punch fields live under: `metadata.punch`. */
export const PUNCH_METADATA_KEY = 'punch';

/** `metadata.punch.proofKind` legal values. */
export const PUNCH_PROOF_KINDS = ['test', 'browser', 'look'] as const;
export type PunchProofKind = (typeof PUNCH_PROOF_KINDS)[number];

/** `metadata.punch.source` legal values. */
export const PUNCH_SOURCES = ['form', 'chat', 'machine'] as const;
export type PunchSource = (typeof PUNCH_SOURCES)[number];

/**
 * `metadata.punch.doneWhen[].owner` legal values.
 * `lane` = a confined lane can produce the proof itself, and REQUIRES `proof`
 * (a repo-relative path or a test id — the artifact the critic opens); `human` = the clause
 * needs a person and carries no proof.
 */
export const PUNCH_CLAUSE_OWNERS = ['lane', 'human'] as const;
export type PunchClauseOwner = (typeof PUNCH_CLAUSE_OWNERS)[number];

/**
 * THE STAGE TRANSITION TABLE (an earlier decision phase P2a).
 *
 * ONE declaration of the legal from -> to moves of the punch loop, so no client (our runtime,
 * mandrel-loop, a user's agent) can move a punch ready -> merged unobserved. Includes the
 * recovery moves real runners use: claimed->ready (stale claim), verifying->ready (retry),
 * verifying->draft (park), evidence->verifying (sha moved), evidence->ready (send a punch back
 * after a merge-gate RED), merged->deployed, merged->ready (revert). Any stage -> draft is a park and is legal from everywhere. A same-stage write is
 * always legal and is not listed. A row with NO stage yet (legacy / never-staged) has no
 * "from" to judge, so any first stage is legal.
 */
export const TASK_STAGE_TRANSITIONS: Readonly<Record<TaskStage, readonly TaskStage[]>> = {
  draft: ['ready'],
  ready: ['claimed', 'draft'],
  claimed: ['verifying', 'ready', 'draft'],
  verifying: ['evidence', 'ready', 'draft'],
  evidence: ['merged', 'verifying', 'ready', 'draft'],
  merged: ['deployed', 'ready', 'draft'],
  deployed: ['draft'],
};

/**
 * The stage a legacy STATUS-ONLY write implies. Mirrors rules (c)/(d) of the DB
 * trigger tasks_sync_stage_status (migrations 101/107): a status CHANGE with no stage derives
 * todo->draft, in_progress->claimed, completed->merged. blocked/cancelled are override statuses
 * the trigger never derives a stage from, so they imply none and are not listed. A status-only
 * write must be judged by the SAME transition + merge rules as the stage it will land in —
 * otherwise `task_update {status:'completed'}` is a back door around every punch rule.
 */
export const STATUS_IMPLIED_STAGE: Readonly<Record<string, TaskStage>> = {
  todo: 'draft',
  in_progress: 'claimed',
  completed: 'merged',
};

/**
 * The stage this write will land the row in, as the rules must judge it: the caller's explicit
 * `stage` wins (stage wins when both are named, exactly as the trigger decides); otherwise a
 * status that CHANGES the row's status implies a stage; otherwise undefined (no stage move).
 * `currentStatus` is the row's stored status — a re-assert of the same status is a no-op to the
 * trigger and so implies nothing.
 */
export function effectiveTargetStage(
  stage: string | undefined,
  status: string | undefined,
  currentStatus: string | null | undefined,
): string | undefined {
  if (stage !== undefined) return stage;
  if (status === undefined || status === currentStatus) return undefined;
  return STATUS_IMPLIED_STAGE[status];
}

/** The rules modes, most permissive first. */
export const PUNCH_RULES_MODES = ['off', 'observe', 'enforce'] as const;
export type PunchRulesMode = (typeof PUNCH_RULES_MODES)[number];

/** Mode when MANDREL_PUNCH_RULES is unset: report illegal moves, refuse nothing. */
export const PUNCH_RULES_DEFAULT_MODE: PunchRulesMode = 'observe';

/**
 * Read MANDREL_PUNCH_RULES. Unset/empty -> the default; any value outside
 * PUNCH_RULES_MODES THROWS at load (a typo must not silently disable enforcement).
 */
export function readPunchRulesMode(raw: string | undefined): PunchRulesMode {
  if (raw === undefined || raw.trim() === '') return PUNCH_RULES_DEFAULT_MODE;
  const v = raw.trim().toLowerCase();
  if ((PUNCH_RULES_MODES as readonly string[]).includes(v)) return v as PunchRulesMode;
  throw new Error(
    `MANDREL_PUNCH_RULES="${raw}" is not valid; expected one of: ${PUNCH_RULES_MODES.join(', ')}`,
  );
}

/** Env reader for the rules mode (named env* so the settings-reference generator finds it). */
function envPunchRules(name: string, fallback: PunchRulesMode): PunchRulesMode {
  const raw = process.env[name]; // env-read: via-callers
  return raw === undefined || raw.trim() === '' ? fallback : readPunchRulesMode(raw);
}

/**
 * Punch stage-rule settings. MUTABLE on purpose so a test can flip the mode per case and
 * restore it without writing process.env (same pattern as TASK_CLAIM_CONFIG).
 */
export const PUNCH_RULES_CONFIG: { mode: PunchRulesMode } = {
  /** Whether an illegal stage move is ignored (off), reported (observe) or refused (enforce). Env: MANDREL_PUNCH_RULES. */
  mode: envPunchRules('MANDREL_PUNCH_RULES', 'observe'),
};

/** Legal targets from `from`, in table order (excludes the same-stage no-op). */
export function legalStageTargets(from: string): readonly TaskStage[] {
  return TASK_STAGE_TRANSITIONS[from as TaskStage] ?? [];
}

/** True when `from -> to` is legal. Same-stage and unstaged-origin moves always are. */
export function isLegalStageMove(from: string | null | undefined, to: string): boolean {
  if (from === null || from === undefined || from === to) return true;
  return legalStageTargets(from).includes(to as TaskStage);
}

/** The `stageRule` block carried by a response for an illegal move in observe mode. */
export interface StageRuleReport {
  from: string;
  to: string;
  legal: false;
  rule: string;
}

/** Human-readable rule text naming from, to and the legal targets. */
export function stageRuleText(from: string, to: string): string {
  const legal = legalStageTargets(from);
  return `stage ${from} -> ${to} is not a legal punch move; legal targets from ${from}: ${legal.length ? legal.join(', ') : '(none)'}`;
}

/**
 * THE ONE DECISION of whether a task is a punch. A task is
 * a punch iff its (resulting) metadata carries a `punch` object. A task with no punch — the
 * coordinator's ordinary work item — is EXEMPT from the stage, evidence and merge rules, so
 * todo -> in_progress -> completed works under enforce. The claim fence is NOT part of those
 * rules and still applies to it. Call sites pass the metadata the row will END UP with
 * (existing + this write's metadata/punch), so a write that introduces a punch is judged as one.
 */
export function taskHasPunch(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== 'object') return false;
  const punch = (metadata as Record<string, unknown>)[PUNCH_METADATA_KEY];
  return punch !== null && typeof punch === 'object' && !Array.isArray(punch);
}

/**
 * ENTRY STAGES: the only stages a punch may START at —
 * either as a create (no prior row) or as the stage a claim moves it away from. A punch is
 * filed as a draft, or as ready (which still needs a complete punch). Everything later is
 * reached by moving through the transition table, never by being born there. Named config,
 * so create and claim read the same list the update-path table implies (nothing precedes
 * `draft`; `ready` is the only forward move from it).
 */
export const PUNCH_ENTRY_STAGES: readonly TaskStage[] = ['draft', 'ready'];

/** Stage a punch must be in before task_claim may take it: draft is parked, not claimable. */
export const PUNCH_CLAIMABLE_FROM_STAGES: readonly TaskStage[] = TASK_STAGES.filter((s) => s !== 'draft');

/** Report for a punch create/claim that the rules would refuse (observe mode carries it out). */
export interface EntryRuleReport {
  tool: 'task_create' | 'task_claim';
  to: string;
  from: string | null;
  legal: false;
  rule: string;
}

/**
 * Judge a punch CREATE: `target` is the stage the row will land in (effectiveTargetStage with
 * no prior status). Null when legal (an entry stage, or no stage implied at all).
 */
export function evaluateCreateEntry(target: string | undefined): EntryRuleReport | null {
  if (target === undefined || (PUNCH_ENTRY_STAGES as readonly string[]).includes(target)) return null;
  return {
    tool: 'task_create',
    to: target,
    from: null,
    legal: false,
    rule: `a punch may be created only at an entry stage (${PUNCH_ENTRY_STAGES.join(', ')}); a create at ${target} is not legal — file it at draft/ready and move it through the stages`,
  };
}

/** Judge a punch CLAIM from `stage`: a draft punch must go through ready (and its completeness check) first. */
export function evaluateClaimEntry(stage: string | null | undefined): EntryRuleReport | null {
  if (stage !== 'draft') return null;
  return {
    tool: 'task_claim',
    to: 'claimed',
    from: stage,
    legal: false,
    rule: `a punch at stage draft cannot be claimed: move it to ready first (the ready gate checks the punch is complete); claimable from: ${PUNCH_CLAIMABLE_FROM_STAGES.join(', ')}`,
  };
}

/** Thrown by an `enforce`-mode refusal of a punch create or claim. Nothing has been written. */
export class PunchEntryStageError extends Error {
  readonly code = 'PUNCH_ENTRY_STAGE_ILLEGAL';
  constructor(readonly report: EntryRuleReport) {
    super(`${report.tool}: refused — ${report.rule}`);
    this.name = 'PunchEntryStageError';
  }
}

/** Report for an illegal move, or null when the move is legal. */
export function evaluateStageMove(from: string | null | undefined, to: string): StageRuleReport | null {
  if (isLegalStageMove(from, to)) return null;
  return { from: from as string, to, legal: false, rule: stageRuleText(from as string, to) };
}

/** Thrown by an `enforce`-mode refusal. Nothing has been written when this is thrown. */
export class PunchStageRuleError extends Error {
  readonly code = 'PUNCH_STAGE_ILLEGAL_MOVE';
  constructor(
    tool: string,
    readonly moves: ReadonlyArray<{ taskId?: string; from: string; to: string }>,
  ) {
    super(
      `${tool}: refused — ` +
        moves
          .map((m) => `${m.taskId ? `task ${m.taskId.slice(0, 8)}: ` : ''}${stageRuleText(m.from, m.to)}`)
          .join('; '),
    );
    this.name = 'PunchStageRuleError';
  }
}

// ---------------------------------------------------------------------------------------
// P2c PER-INSTANCE PUNCH-LOOP SWITCH (an earlier decision phase P2).
// Every instance runs the same build, so whether the loop may RUN is per-instance config.
// ---------------------------------------------------------------------------------------

/** The legal values of MANDREL_PUNCH_LOOP. */
export const PUNCH_LOOP_MODES = ['on', 'off'] as const;
export type PunchLoopMode = (typeof PUNCH_LOOP_MODES)[number];

/** Mode when MANDREL_PUNCH_LOOP is unset: the loop runs as before. */
export const PUNCH_LOOP_DEFAULT_MODE: PunchLoopMode = 'on';

/** Name of the switch, quoted in every refusal and in status. */
export const PUNCH_LOOP_ENV = 'MANDREL_PUNCH_LOOP';

/** Stages that only the loop can reach: every stage past `ready`. */
export const PUNCH_LOOP_STAGES: readonly TaskStage[] = TASK_STAGES.slice(TASK_STAGES.indexOf('ready') + 1);

/** Read MANDREL_PUNCH_LOOP. Unset/empty -> the default; any other unknown value THROWS at load. */
export function readPunchLoopMode(raw: string | undefined): PunchLoopMode {
  if (raw === undefined || raw.trim() === '') return PUNCH_LOOP_DEFAULT_MODE;
  const v = raw.trim().toLowerCase();
  if ((PUNCH_LOOP_MODES as readonly string[]).includes(v)) return v as PunchLoopMode;
  throw new Error(`${PUNCH_LOOP_ENV}="${raw}" is not valid; expected one of: ${PUNCH_LOOP_MODES.join(', ')}`);
}

/** Env reader for the loop switch (named env* so the settings-reference generator finds it). */
function envPunchLoop(name: string, fallback: PunchLoopMode): PunchLoopMode {
  const raw = process.env[name]; // env-read: via-callers
  return raw === undefined || raw.trim() === '' ? fallback : readPunchLoopMode(raw);
}

/** Punch-loop switch. MUTABLE on purpose so a test can flip it per case (same pattern as PUNCH_RULES_CONFIG). */
export const PUNCH_LOOP_CONFIG: { mode: PunchLoopMode } = {
  /** Whether punches may be claimed and moved past ready on this instance. Env: MANDREL_PUNCH_LOOP. */
  mode: envPunchLoop('MANDREL_PUNCH_LOOP', PUNCH_LOOP_DEFAULT_MODE),
};

/** True when the loop is switched off on this instance. */
export function punchLoopOff(): boolean {
  return PUNCH_LOOP_CONFIG.mode === 'off';
}

/** True when moving to `stage` is a loop move (past ready). */
export function isPunchLoopStage(stage: string | undefined | null): boolean {
  return stage !== undefined && stage !== null && (PUNCH_LOOP_STAGES as readonly string[]).includes(stage);
}

/** Thrown when the loop is off and the caller tries to run it. Nothing has been written. */
export class PunchLoopDisabledError extends Error {
  readonly code = 'PUNCH_LOOP_DISABLED';
  constructor(tool: string, what: string) {
    super(`${tool}: refused — the punch loop is disabled on this instance (${PUNCH_LOOP_ENV}=off): ${what}. Filing punches (draft/ready), reading them and editing their text still work.`);
    this.name = 'PunchLoopDisabledError';
  }
}

/** Refuse a stage move past ready when the loop is off. */
export function assertPunchLoopStage(tool: string, stage: string | undefined | null): void {
  if (punchLoopOff() && isPunchLoopStage(stage)) {
    throw new PunchLoopDisabledError(tool, `stage move to ${stage} is not allowed`);
  }
}
