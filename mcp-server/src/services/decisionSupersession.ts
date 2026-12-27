/**
 * decisionSupersession — a decision's supersession pointer and its declared replacement ->
 * replaced `supersedes` edge, written together. The pointer goes only through
 * repos/supersessionRepo.ts; the edge only through mintEdge, on the same client. A refused
 * edge throws, so the transaction rolls back and neither is written.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';
import { markDecisionSuperseded, clearDecisionSupersededPointer } from '../repos/supersessionRepo.js';
import { getDecisionRowById } from '../repos/decisionsRepo.js';
import { readEdgesOf, deleteLinkByTriple } from '../repos/linksRepo.js';
import { mintEdge, type MintResult } from './links.js';
import { EDGE_MINT_VIA, type EdgeMintVia } from '../config/edgeProvenanceConfig.js';

export interface SupersessionInput {
  /** The decision being replaced (D). */
  decisionId: string;
  /** The decision replacing it (X). */
  replacementId: string;
  createdBy: string;
  via?: EdgeMintVia;
  metadata?: Record<string, unknown>;
}

export interface SupersessionResult {
  decision: any;
  edge: MintResult;
}

/** The edge was refused (today: direction_backwards_in_time); nothing was written. */
export class SupersessionRefusedError extends Error {
  constructor(
    public readonly decisionId: string,
    public readonly replacementId: string,
    public readonly reason: NonNullable<MintResult['refused']>,
  ) {
    super(
      `Cannot supersede decision ${decisionId} with ${replacementId}: the replacement is OLDER ` +
        `than the decision it would replace (${reason}). A supersession points from the LATER ` +
        `decision to the one it replaces. Nothing was written.`,
    );
    this.name = 'SupersessionRefusedError';
  }
}

/** The ONE spelling of the replacement -> replaced edge. */
export async function mintReplacementSupersedesEdge(
  input: {
    decisionId: string;
    replacementId: string;
    projectId: string | null;
    createdBy: string;
    via?: EdgeMintVia;
    metadata?: Record<string, unknown>;
  },
  q: Queryable,
): Promise<MintResult> {
  return mintEdge(
    {
      fromId: input.replacementId,
      fromType: 'decision',
      toId: input.decisionId,
      toType: 'decision',
      edgeType: 'supersedes',
      projectId: input.projectId,
      createdBy: input.createdBy,
      via: input.via ?? EDGE_MINT_VIA.decisionSupersededBy,
      metadata: input.metadata ?? {},
    },
    q,
  );
}

/** Pointer + edge on `q`, which the caller has put inside a unit of work. */
export async function supersedeDecisionOn(q: Queryable, input: SupersessionInput): Promise<SupersessionResult> {
  const decision = await markDecisionSuperseded(q, {
    decisionId: input.decisionId,
    replacementId: input.replacementId,
  });
  if (!decision) throw new Error(`Decision ${input.decisionId} not found`);
  const edge = await mintReplacementSupersedesEdge({ ...input, projectId: decision.project_id ?? null }, q);
  if (edge.refused) throw new SupersessionRefusedError(input.decisionId, input.replacementId, edge.refused);
  return { decision, edge };
}

/**
 * Un-supersede decision `decisionId` on `q` (inside the caller's transaction): clear its
 * pointer, then remove EVERY decision -> decision `supersedes` edge into it, not only the one
 * from the old pointer (the briefing demotes a decision on any declared supersedes edge, and
 * link-tool supersessions can leave several). Context and task edges are left alone. Status is
 * the caller's. A decision with no pointer and no edges is a no-op.
 */
export async function unsupersedeDecisionOn(q: Queryable, decisionId: string): Promise<UnsupersedeResult> {
  const row = await clearDecisionSupersededPointer(q, decisionId);
  const inbound = await readEdgesOf(q, decisionId, 'in', ['supersedes']);
  let edgesRemoved = 0;
  for (const e of inbound) {
    if (e.conn_type !== 'decision') continue;
    if (await deleteLinkByTriple(q, { fromId: e.conn_id, toId: decisionId, edgeType: 'supersedes' })) edgesRemoved += 1;
  }
  return { row, edgesRemoved };
}

/** What {@link unsupersedeDecisionOn} did: the row whose pointer it cleared (null when none), and the edges it removed. */
export interface UnsupersedeResult {
  row: any | null;
  edgesRemoved: number;
}

/** The error-text code of a `status: 'superseded'` update that names no replacement. */
export const SUPERSEDED_NEEDS_REPLACEMENT_CODE = '[DECISION_SUPERSEDED_NEEDS_REPLACEMENT]';

/**
 * A decision may not be set to 'superseded' without a replacement: when `status` is
 * 'superseded', no replacement is named in this call and the decision's row names none either,
 * throw. A row that already names its replacement passes, because Command's edit form sends
 * `status` back on every save.
 */
export function assertSupersededHasReplacement(
  status: string | undefined,
  replacementId: string | undefined,
  existingPointer: string | null | undefined,
): void {
  if (status !== 'superseded' || replacementId !== undefined || existingPointer) return;
  throw new Error(
    `${SUPERSEDED_NEEDS_REPLACEMENT_CODE} status 'superseded' needs a replacement: pass ` +
      `supersededBy with the id of the decision that replaces this one. A superseded decision ` +
      `that names no replacement leaves status, pointer and edge out of step. Nothing was written.`,
  );
}

/**
 * The guard `decision_update` runs before it builds any UPDATE. Returns at once unless the call
 * sets 'superseded' with no supersededBy; otherwise reads the row and applies
 * {@link assertSupersededHasReplacement}. An unknown decision passes through so the update
 * reports its own not-found.
 */
export async function refuseSupersededWithoutReplacement(
  q: Queryable,
  p: { decisionId: string; status?: string; supersededBy?: string },
): Promise<void> {
  if (p.status !== 'superseded' || p.supersededBy !== undefined) return;
  const res = await getDecisionRowById(q, p.decisionId);
  if (res.rows.length === 0) return;
  assertSupersededHasReplacement(p.status, p.supersededBy, res.rows[0].superseded_by ?? null);
}
