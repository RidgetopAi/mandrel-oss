/**
 * The TreeWalker THREAD wire contract — the body of `GET /api/treewalker/thread` (and
 * `GET /api/treewalker/:anchorId/thread`), declared ONCE. The Command backend builds a
 * `ThreadGraph` (services/treewalker.ts) and the Command frontend renders one
 * (api/domains/treewalker.ts); both import these types, so the two sides cannot drift.
 *
 * Types only — no runtime. The trust band is the canonical `TrustBand` (trust.ts).
 */
import type { TrustBand } from './trust.js';

/** The record kinds a thread node can be (colour-encoded on the canvas). */
export type ThreadRecordKind = 'decision' | 'task' | 'context' | 'handoff';

/** The spindle marker a story step draws. */
export type ThreadStoryMarker = 'decided' | 'informs' | 'now' | 'next' | 'default';

/** The tiers of the spine ribbon the server emits. */
export type ThreadSpineTier = 'root' | 'tree' | 'trunk' | 'branch';

/** One node on the thread graph — a record, its kind (colour), and its trust read (ring). */
export interface ThreadNode {
  id: string;
  kind: ThreadRecordKind;
  title: string;
  trust: TrustBand;
  /** ISO creation time (decisions: decision_date) — what a client lays the node out by. */
  createdAt: string;
  /** True for the spine + members; false for a GHOST cause (context the branch leans on). */
  inBranch: boolean;
  /** Contexts only — the context_type. */
  contextType?: string | null;
  /** Tasks only — the task status. */
  status?: string | null;
  /** Decisions only — outcome_status, null when unset. */
  outcomeStatus?: string | null;
  /** The highlighted spine node this thread is anchored on. */
  isSpine?: boolean;
  /** The "you are here" resume node. */
  isCurrent?: boolean;
}

/** One typed edge between two thread nodes (source/target are ThreadNode ids). */
export interface ThreadEdge {
  id: string;
  source: string;
  target: string;
  edgeType: string;
  /** links.mint_via — the derivation path that minted the edge. */
  mintVia: string;
  /** links.provenance_class — always 'declared' on this endpoint. */
  provenance: string;
}

/** One tier of the spine ribbon. */
export interface ThreadSpineNode {
  label: string;
  tier: ThreadSpineTier;
  /** Optional anchor id this tier resolves to (for a jump). */
  id?: string;
}

/** One step of the recall_thread-ordered story rail. */
export interface ThreadStoryStep {
  id: string;
  kind: ThreadRecordKind;
  title: string;
  /** May be absent for a not-yet-walked "next" step. */
  trust?: TrustBand;
  /** The relation caption ("the why · decided_by", "informs → spine", "you are here …"). */
  relation: string;
  /** The emphasised term inside the relation caption. */
  relationTerm?: string;
  marker: ThreadStoryMarker;
}

/** One entry of a worked_on edge's metadata `changes` list. */
export interface ThreadWorkedHereChange {
  at: string;
  actor: string;
  what: string;
}

/** A record worked on FROM the branch (worked_on edge to the spine) that is not a member. */
export interface ThreadWorkedHereRecord {
  id: string;
  type: ThreadRecordKind;
  title: string;
  /** The record's landing route, `/r/<id>`. */
  url: string;
  /** What changed, newest first. */
  changes: ThreadWorkedHereChange[];
  /** The newest change time (else the edge's creation time) — what the list is ordered by. */
  lastChangedAt: string;
}

/** The anchor readout ("Walking <branch> · anchored on <id> · N records"). */
export interface ThreadAnchor {
  branchLabel: string;
  anchorId: string;
  recordCount: number;
}

/** The full thread the screen walks: anchor + spine lineage + graph (nodes/edges) + story. */
export interface ThreadGraph {
  anchor: ThreadAnchor;
  spine: ThreadSpineNode[];
  nodes: ThreadNode[];
  edges: ThreadEdge[];
  story: ThreadStoryStep[];
  /**
   * The trunk HEAD (the project's newest handoff context) — the real jump-to-trunk
   * target. Null when the project has no handoffs (the honest state).
   */
  trunkAnchorId: string | null;
  /** TRUE number of eligible branch members (spine included) before the maxMembers cap. */
  memberTotal: number;
  /** True when memberTotal exceeded maxMembers and only the newest were returned. */
  truncated: boolean;
  /** Records worked on from this branch that are not members, newest first. */
  workedHere: ThreadWorkedHereRecord[];
}
