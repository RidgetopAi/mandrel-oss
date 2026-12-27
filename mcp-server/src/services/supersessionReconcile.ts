/**
 * Supersession reconcile — reads the three supersession stores, classifies every
 * disagreement, and (with `apply`) mints ONLY the missing replacement -> replaced edges.
 * Everything else (contradicting and edge-only rows, status-only decisions, cycles, dangling
 * and cross-project pointers) is listed for a human and never touched.
 *
 * Chronology comes from checkEdgeChronology and minting goes through mintEdge, both from
 * services/links.ts: one rule, one choke point, no second copy.
 */
import type { Pool } from 'pg';
import { readSupersessionState } from '../repos/supersessionReconcileRepo.js';
import { classifySupersession } from './supersessionClassify.js';
import { checkEdgeChronology, mintEdge } from './links.js';
import { EDGE_MINT_VIA } from '../config/edgeProvenanceConfig.js';
import type {
  MintCounts,
  MissingEdgeItem,
  SupersessionReconcileReport,
} from '../types/supersession.js';

/** The `links.created_by` stamp on every edge this reconcile mints. */
export const SUPERSESSION_RECONCILE_CREATED_BY = 'supersession-reconcile';

export async function runSupersessionReconcile(opts: {
  apply: boolean;
  pool: Pool;
}): Promise<SupersessionReconcileReport> {
  const classified = classifySupersession(await readSupersessionState(opts.pool));

  const mintable: MissingEdgeItem[] = [];
  const chronologyInverted: MissingEdgeItem[] = [];
  const chronologyUnmeasured: MissingEdgeItem[] = [];
  for (const pair of classified.missingEdge) {
    const verdict = await checkEdgeChronology(
      { fromId: pair.replacementId, fromType: 'decision', toId: pair.decisionId, toType: 'decision' },
      opts.pool
    );
    if (verdict === 'backwards') chronologyInverted.push(pair);
    else if (verdict === 'unknown') chronologyUnmeasured.push(pair);
    else mintable.push(pair);
  }

  const report: SupersessionReconcileReport = {
    ...classified,
    apply: opts.apply,
    mintable,
    chronologyInverted,
    chronologyUnmeasured,
  };
  if (!opts.apply) return report;

  const minted: MintCounts = { created: 0, alreadyPresent: 0, refused: 0 };
  for (const pair of mintable) {
    const result = await mintEdge(
      {
        fromId: pair.replacementId,
        fromType: 'decision',
        toId: pair.decisionId,
        toType: 'decision',
        edgeType: 'supersedes',
        projectId: pair.projectId,
        createdBy: SUPERSESSION_RECONCILE_CREATED_BY,
        via: EDGE_MINT_VIA.decisionSupersededBy,
      },
      opts.pool
    );
    if (result.refused) minted.refused++;
    else if (result.created) minted.created++;
    else minted.alreadyPresent++;
  }
  report.minted = minted;
  return report;
}
