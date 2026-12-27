/**
 * WORKED-HERE EDGES — the update-path mint.
 *
 * When a caller standing on a DECLARED branch position (branch_open — not an auto/byproduct/
 * trunk one) makes a MEANINGFUL update to a task / decision / context, mint ONE `worked_on`
 * edge from the record to the branch spine. A repeat update appends to that edge's metadata
 * `changes` ({at, actor, what}), capped by config. The record's home membership never moves
 * (this file never touches branch_memberships except to READ it).
 *
 * Every tunable — the meaningful-field list, the system-actor list, the changes cap — lives
 * in config/workedOnConfig.ts. NEVER THROWS: the update is already persisted; a failure here
 * is reported as a skip, not an error.
 */
import type { Pool } from 'pg';
import { db } from '../config/database.js';
import { logger } from '../utils/logger.js';
import { normalizeActor } from '../config/actorRegistry.js';
import { EDGE_MINT_VIA } from '../config/edgeProvenanceConfig.js';
import { danglingSpineRefused } from '../config/danglingSpineConfig.js';
import {
  WORKED_ON_ANSWERED_VALUE,
  WORKED_ON_CONFIG,
  WORKED_ON_CREATED_BY,
  WORKED_ON_MEANINGFUL_FIELDS,
  type WorkedOnRecordType,
  type WorkedOnSkipReason,
} from '../config/workedOnConfig.js';
import { readPositionAny } from './branchPosition.js';
import { resolvePositionKeys } from './projectLookup.js';
import { mintEdge } from './links.js';
import { isMemberOfSpine } from '../repos/branchMembershipsRepo.js';
import { appendLinkChanges } from '../repos/linksRepo.js';
import { spineRecordExists } from './spineResolver.js';

/** The stored values of the fields a meaningful-change test compares against. */
export type WorkedOnBefore = Record<string, unknown>;

/** One entry of a worked_on edge's metadata `changes` list. */
export interface WorkedOnChange {
  at: string;
  actor: string | null;
  what: string;
}

/** What the update response's positional block reports. */
export interface WorkedOnReport {
  status: 'minted' | 'existing' | 'skipped';
  reason?: WorkedOnSkipReason;
  edgeId?: string;
  spineId?: string;
  spineType?: string;
  /** The `what` strings recorded on the edge by THIS update. */
  changes: string[];
}

/**
 * PURE: the human `what` strings for the meaningful fields this update touched, per the
 * config's field list. Empty = not meaningful. `before` holds the stored values for the
 * CHANGE fields (and `answerStatus` for a decision).
 */
export function describeMeaningfulChanges(
  recordType: WorkedOnRecordType,
  before: WorkedOnBefore,
  args: Record<string, unknown>
): string[] {
  const spec: {
    change: readonly string[];
    event: readonly string[];
    answered?: boolean;
  } = WORKED_ON_MEANINGFUL_FIELDS[recordType];
  const out: string[] = [];
  for (const f of spec.change) {
    const next = args[f];
    if (next === undefined || next === null) continue;
    const prev = before[f];
    if (String(prev ?? '') !== String(next)) {
      out.push(`${f} ${prev === undefined || prev === null ? '(none)' : String(prev)}->${String(next)}`);
    }
  }
  for (const f of spec.event) {
    const v = args[f];
    if (typeof v === 'string' && v.trim() !== '') {
      out.push(f === 'notes' ? 'note added' : `${f} edited`);
    }
  }
  if (spec.answered) {
    const next = args.answerStatus;
    if (next === WORKED_ON_ANSWERED_VALUE && before.answerStatus !== WORKED_ON_ANSWERED_VALUE) {
      out.push('answered');
    }
  }
  return out;
}

/** PURE: is this (already normalized) actor one of the configured system actors? */
export function isWorkedOnSystemActor(actor: string | null | undefined): boolean {
  const n = normalizeActor(actor ?? undefined);
  return n !== null && WORKED_ON_CONFIG.systemActors.includes(n);
}

function skipped(reason: WorkedOnSkipReason): WorkedOnReport {
  return { status: 'skipped', reason, changes: [] };
}

export interface RecordWorkedOnInput {
  recordId: string;
  recordType: WorkedOnRecordType;
  projectId: string | undefined;
  /** The connection id (RouteContext.connectionId), exactly as mintPositional receives it. */
  sessionId?: string;
  actor?: string;
  /** The `what` strings from describeMeaningfulChanges — empty = not meaningful. */
  changes: string[];
  pool?: Pool;
}

/** The ONE entry point the three update routes call. Never throws. */
export async function recordWorkedOn(input: RecordWorkedOnInput): Promise<WorkedOnReport> {
  const pool = input.pool ?? db;
  try {
    if (input.changes.length === 0) return skipped('not-meaningful');
    if (isWorkedOnSystemActor(input.actor)) return skipped('system-actor');
    if (!input.projectId) return skipped('no-project');

    const keying = resolvePositionKeys(input.sessionId);
    if (keying.refusal !== undefined) return skipped('key-refused');
    const position = await readPositionAny(input.projectId, keying.keys, pool);
    if (!position || position.origin === 'trunk') return skipped('no-position');
    // Only a DECLARED act (branch_open) counts. An auto-opened or byproduct position is
    // inferred standing, not a statement of where the work was done.
    if (position.origin !== 'declared') return skipped('not-declared-position');

    const spineId = position.spineId;
    if (spineId === input.recordId) return skipped('record-is-spine');

    if (danglingSpineRefused() && !(await spineRecordExists(spineId, position.spineType, pool))) {
      return skipped('spine-missing');
    }

    if (await isMemberOfSpine(pool, input.recordId, spineId)) return skipped('already-member');

    const actor = normalizeActor(input.actor) ?? null;
    const at = new Date().toISOString();
    const entries: WorkedOnChange[] = input.changes.map((what) => ({ at, actor, what }));
    const cap = WORKED_ON_CONFIG.maxChanges;

    const minted = await mintEdge(
      {
        fromId: input.recordId,
        fromType: input.recordType,
        toId: spineId,
        toType: position.spineType,
        edgeType: 'worked_on',
        projectId: input.projectId,
        createdBy: WORKED_ON_CREATED_BY,
        via: EDGE_MINT_VIA.position,
        metadata: { changes: entries.slice(-cap) },
      },
      pool
    );
    const base = {
      edgeId: minted.edgeId,
      spineId,
      spineType: position.spineType,
      changes: input.changes,
    };
    if (minted.created) return { status: 'minted', ...base };

    // The edge already exists: append this update's changes, keeping the newest `cap`.
    // No edge id means nothing to append to (the old UPDATE matched no row).
    if (minted.edgeId) await appendLinkChanges(pool, minted.edgeId, entries, cap);
    return { status: 'existing', ...base };
  } catch (e) {
    logger.warn(`worked_on mint failed for ${input.recordType} ${input.recordId}: ${(e as Error)?.message}`);
    return skipped('mint-failed');
  }
}

/** Text line for the update response (null when nothing worth saying). */
export function workedOnResponseLine(r: WorkedOnReport): string | null {
  if (r.status === 'skipped') return r.reason === 'not-meaningful' ? null : `worked_on: skipped (${r.reason})`;
  return `worked_on: ${r.status} → ${r.spineType} ${r.spineId}`;
}

/** The structuredContent shape of the report's `workedOn` entry. */
export function serializeWorkedOn(r: WorkedOnReport) {
  return {
    status: r.status,
    ...(r.reason ? { reason: r.reason } : {}),
    ...(r.edgeId ? { edgeId: r.edgeId } : {}),
    ...(r.spineId ? { edgeType: 'worked_on', toType: r.spineType, toId: r.spineId } : {}),
    changes: r.changes,
  };
}
