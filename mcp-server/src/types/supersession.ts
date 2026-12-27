/**
 * Shapes for the decision-supersession reconcile: the raw state read from the database, the
 * classification of its disagreements, and the report built on top. Types only — no runtime
 * code, so the pure classifier and the SQL repo can share them without importing each other.
 *
 * Direction convention: `technical_decisions.superseded_by = X` on decision D means X
 * REPLACES D, and the agreeing `supersedes` edge runs X -> D (from the newer record).
 */

/** One `supersedes` edge whose target is a decision. */
export interface SupersedesEdgeRow {
  id: string;
  fromId: string;
  /** The source node type (`decision`, `context`, ...): only decision sources can disagree. */
  fromType: string;
  toId: string;
  mintVia: string | null;
}

/** One decision taking part in supersession (status, pointer, pointer target or edge end). */
export interface SupersessionDecisionRow {
  id: string;
  projectId: string | null;
  status: string | null;
  supersededBy: string | null;
  archived: boolean;
}

export interface SupersessionState {
  edges: SupersedesEdgeRow[];
  decisions: SupersessionDecisionRow[];
}

/** A pointer D -> X whose agreeing edge X -> D does not exist. */
export interface MissingEdgeItem {
  decisionId: string;
  replacementId: string;
  /** The decision's project (equal to the replacement's: cross-project pointers never get here). */
  projectId: string | null;
}

export interface DanglingPointerItem {
  decisionId: string;
  /** The id the pointer names, which is not a decision row. */
  pointsTo: string;
}

export interface CrossProjectItem {
  decisionId: string;
  replacementId: string;
  decisionProjectId: string | null;
  replacementProjectId: string | null;
}

export interface PointerWithoutStatusItem {
  decisionId: string;
  replacementId: string;
  status: string | null;
}

/** A decision -> decision supersedes edge that disagrees with the pointers. */
export interface EdgeDisagreementItem {
  edgeId: string;
  fromId: string;
  toId: string;
  mintVia: string | null;
}

export interface ClassifiedSupersession {
  missingEdge: MissingEdgeItem[];
  danglingPointer: DanglingPointerItem[];
  crossProject: CrossProjectItem[];
  pointerWithoutStatus: PointerWithoutStatusItem[];
  /** Decision edge A -> B where A's own pointer names B: it runs backwards. */
  contradictingEdge: EdgeDisagreementItem[];
  /** Decision -> decision edge whose target's pointer does not name its source. */
  edgeOnly: EdgeDisagreementItem[];
  /** Status superseded, no pointer, no supersedes edge into it. */
  statusOnly: string[];
  /** Pointer chains that return; each cycle once, smallest id first, in chain order. */
  cycles: string[][];
}

export interface MintCounts {
  created: number;
  alreadyPresent: number;
  refused: number;
}

export interface SupersessionReconcileReport extends ClassifiedSupersession {
  apply: boolean;
  /** missingEdge pairs whose replacement is strictly later than the decision: safe to mint. */
  mintable: MissingEdgeItem[];
  /** missingEdge pairs where the replacement is OLDER than the decision. */
  chronologyInverted: MissingEdgeItem[];
  /** missingEdge pairs whose age could not be read. */
  chronologyUnmeasured: MissingEdgeItem[];
  /** Present only on an apply run. */
  minted?: MintCounts;
}
