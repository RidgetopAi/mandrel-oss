/**
 * Repair for delete auto-minted handoff supersession edges whose two endpoints
 * are in DIFFERENT workstream lanes (the pre-fix project-wide minting). Same-lane edges and
 * edges with any other created_by are untouched. Idempotent — a second run deletes nothing.
 * an edge whose predecessor the writer named with a `supersedes:` tag
 * (metadata.predecessor_source) is a deliberate cross-lane override and is never deleted.
 * Every other source — including `context:`, which is same-lane by construction — is.
 * Lane rule: SQL function mandrel_handoff_lane (migration 105) fed from handoffLaneConfig.
 */
import type { Pool } from 'pg';
import { db } from '../config/database.js';
import { deleteCrossLaneSupersedes } from '../repos/linksRepo.js';
import { READ_HANDOFF_LANE_TAG_PREFIX, READ_HANDOFF_DEFAULT_LANE } from '../config/handoffLaneConfig.js';
import {
  HANDOFF_SUPERSESSION_CREATED_BY,
  HANDOFF_CROSS_LANE_PREDECESSOR_SOURCES,
} from './handoffSupersession.js';

export async function repairCrossLaneHandoffSupersession(pool: Pool = db): Promise<number> {
  return deleteCrossLaneSupersedes(pool, {
    createdBy: HANDOFF_SUPERSESSION_CREATED_BY,
    lanePrefix: READ_HANDOFF_LANE_TAG_PREFIX(),
    defaultLane: READ_HANDOFF_DEFAULT_LANE(),
    keepPredecessorSources: HANDOFF_CROSS_LANE_PREDECESSOR_SOURCES,
  });
}
