/**
 * BRANCH NAMES — the rule check and the storage for the
 * names `branch_open` takes. Table: migration 112 `branch_names`.
 *
 * Uniqueness is the DATABASE's job (UNIQUE (project_id, name)); the reads here only choose
 * which answer to give, and every write is an INSERT whose conflict is re-read, so two
 * concurrent claims cannot both win.
 */

import type { PoolClient } from 'pg';
import { db } from '../config/database.js';
import {
  BRANCH_NAME_CONFIG,
  BRANCH_NAME_PREFIXES,
  branchNameFormatFor,
  projectPrefixWords,
} from '../config/branchNameConfig.js';
import type { Queryable } from '../infra/db/unitOfWork.js';
import type { SpineType } from './branchPosition.js';
import {
  type BranchNameDbRow,
  insertBranchName,
  markBranchNameAlias,
  selectBranchNameHolder,
  selectCurrentNameBySpine,
  selectCurrentNameInProject,
  unmarkBranchNameAlias,
} from '../repos/branchNamesRepo.js';

export type BranchNameCheck = { ok: true; name: string } | { ok: false; message: string };

/**
 * Check a candidate name against the rule. Pure — no DB. `projectName` is the project the
 * branch is being named IN: its prefix form (when it has one) is accepted alongside the
 * fixed product list. Omitted/unknown → the fixed list only.
 */
export function checkBranchName(raw: unknown, projectName?: string | null): BranchNameCheck {
  const refuse = (why: string): BranchNameCheck => ({
    ok: false,
    message: `Branch name ${JSON.stringify(raw)} refused: ${why}. Format — ${branchNameFormatFor(projectName)}`,
  });
  if (typeof raw !== 'string' || raw.length === 0) return refuse('it is empty');
  const words = raw.split('-');
  if (words.some((w) => !BRANCH_NAME_CONFIG.wordPattern.test(w))) {
    return refuse('words must be lowercase [a-z0-9], separated by single hyphens (no uppercase, underscores or spaces)');
  }
  if (words.length < BRANCH_NAME_CONFIG.minWords || words.length > BRANCH_NAME_CONFIG.maxWords) {
    return refuse(
      `it has ${words.length} word${words.length === 1 ? '' : 's'}, need ` +
        `${BRANCH_NAME_CONFIG.minWords}-${BRANCH_NAME_CONFIG.maxWords}`
    );
  }
  const projWords = projectPrefixWords(projectName);
  const fixedOk = (BRANCH_NAME_PREFIXES as readonly string[]).includes(words[0]);
  const projectOk =
    projWords !== null &&
    words.length > projWords.length &&
    projWords.every((w, i) => words[i] === w);
  if (!fixedOk && !projectOk) {
    return refuse(
      `'${words[0]}' is neither a product prefix (${BRANCH_NAME_PREFIXES.join(', ')}) nor ` +
        (projWords ? `this project's prefix '${projWords.join('-')}'` : `a valid prefix of this project (its name has no valid prefix form)`)
    );
  }
  const dateWord = words.find((w) => BRANCH_NAME_CONFIG.dateWordPatterns.some((p) => p.test(w)));
  if (dateWord !== undefined) return refuse(`'${dateWord}' looks like a date`);
  return { ok: true, name: raw };
}

export interface BranchNameRow {
  projectId: string;
  name: string;
  spineId: string;
  spineType: SpineType;
  isAlias: boolean;
}

function toRow(r: BranchNameDbRow): BranchNameRow {
  return {
    projectId: r.project_id,
    name: r.name,
    spineId: r.spine_id,
    spineType: r.spine_type as SpineType,
    isAlias: r.is_alias,
  };
}

/** Who holds this name (as name OR alias) in this project, or null. */
export async function lookupBranchName(
  projectId: string,
  name: string,
  q: Queryable = db,
): Promise<BranchNameRow | null> {
  const row = await selectBranchNameHolder(q, projectId, name);
  return row ? toRow(row) : null;
}

/** The spine's current (non-alias) name, or null when unnamed. Never throws. */
export async function currentBranchName(
  projectId: string | undefined,
  spineId: string,
  pool: Queryable = db,
): Promise<string | null> {
  try {
    const current = projectId
      ? await selectCurrentNameInProject(pool, projectId, spineId)
      : await selectCurrentNameBySpine(pool, spineId);
    return current ?? null;
  } catch {
    return null;
  }
}

export type ClaimResult =
  | { outcome: 'named' | 'renamed' | 'unchanged'; name: string; previousName: string | null }
  | { outcome: 'taken'; holder: BranchNameRow };

/**
 * Give `spineId` the name on a connection the CALLER owns the transaction of (BEGIN and
 * COMMIT/ROLLBACK are the caller's). Unnamed → named. Named N1 → renamed (N1 becomes an alias of
 * the same spine). Already the current name → unchanged. Held by ANOTHER spine (name or alias)
 * → taken, with NOTHING written. A lost race surfaces as the database's unique violation (23505):
 * it aborts the caller's transaction (or savepoint), which is the caller's to handle.
 */
export async function claimBranchNameOn(
  q: Queryable,
  projectId: string,
  spineId: string,
  spineType: SpineType,
  name: string,
): Promise<ClaimResult> {
  const held = await selectBranchNameHolder(q, projectId, name);
  const holder = held ? toRow(held) : null;
  if (holder && holder.spineId !== spineId) return { outcome: 'taken', holder };
  const previousName: string | null = (await selectCurrentNameInProject(q, projectId, spineId)) ?? null;
  if (previousName === name) return { outcome: 'unchanged', name, previousName };
  if (previousName !== null) {
    await markBranchNameAlias(q, projectId, previousName);
  }
  if (holder) {
    // The name is one of THIS spine's own aliases: promote it back to the current name.
    await unmarkBranchNameAlias(q, projectId, name);
  } else {
    await insertBranchName(q, projectId, name, spineId, spineType);
  }
  return { outcome: previousName === null ? 'named' : 'renamed', name, previousName };
}

/** The claim in its own transaction on the pool (the path of a call with no CallContext). */
export async function claimBranchName(
  projectId: string,
  spineId: string,
  spineType: SpineType,
  name: string,
): Promise<ClaimResult> {
  const client: PoolClient = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await claimBranchNameOn(client, projectId, spineId, spineType, name);
    await client.query(result.outcome === 'named' || result.outcome === 'renamed' ? 'COMMIT' : 'ROLLBACK');
    return result;
  } catch (e: any) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (e?.code === '23505') {
      // Lost a race to a concurrent claim: the constraint held. Re-read who won.
      const holder = await lookupBranchName(projectId, name);
      if (holder && holder.spineId !== spineId) return { outcome: 'taken', holder };
    }
    throw e;
  } finally {
    client.release();
  }
}
