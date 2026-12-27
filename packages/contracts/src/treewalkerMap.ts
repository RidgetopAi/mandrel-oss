/**
 * The TreeWalker MAP wire contract — the bodies of `GET /api/treewalker/trunk`,
 * `GET /api/treewalker/branches` and `GET /api/treewalker/record/:id/why`, declared ONCE.
 * The Command backend builds them (services/treewalkerTiers.ts, services/treewalkerWhy.ts)
 * and the Command frontend reads them (api/domains/treewalker.ts); both import these types,
 * so the two sides cannot drift.
 *
 * Types only — no runtime. The Why node's kind is the thread record kind and its trust is
 * the canonical `TrustBand` (trust.ts).
 */
import type { TrustBand } from './trust.js';
import type { ThreadRecordKind } from './treewalkerThread.js';

/** One entry of the trunk timeline (newest first). */
export interface TreewalkerTrunkEntry {
  id: string;
  title: string;
  createdAt: string;
  /**
   * CORROBORATION ONLY (never ordering): a declared `supersedes` edge points at this
   * handoff (its successor formally superseded it). The newest handoff is false here.
   */
  superseded: boolean;
}

/** The trunk timeline: full count + bounded entries + the trunk head (newest handoff). */
export interface TreewalkerTrunkTimeline {
  /** FULL count of live handoff contexts in scope (not capped by the entry limit). */
  count: number;
  /** The newest handoff's id — the jump-to-trunk anchor. Null when count is 0. */
  headId: string | null;
  entries: TreewalkerTrunkEntry[];
}

/** One milestone member of a branch — a station on the Map. */
export interface TreewalkerBranchMilestone {
  id: string;
  createdAt: string;
  title: string;
}

/** The share of recent contexts that sit on no branch (the Map's strip). */
export interface TreewalkerUnbranchedShare {
  /** Non-archived contexts in the window that are on no branch (no membership, no declared strong link to a spine). */
  unbranched: number;
  /** ALL non-archived contexts of the project scope created inside the window. */
  total: number;
  /** The window, in days, these two numbers cover. */
  windowDays: number;
}

/** One branch on the resume surface. */
export interface TreewalkerBranchSummary {
  spineId: string;
  spineType: 'context' | 'decision' | 'task';
  /** The once-on-the-spine `branch:<name>` tag value, else the spine's title. */
  name: string;
  /** True when the name came from a `branch:` tag (vs the title fallback). */
  named: boolean;
  /** Declared membership edges onto this spine. */
  members: number;
  /** Oldest member's created_at — where the branch's line starts on the Map. */
  firstActiveAt: string;
  /** Newest declared member edge's created_at — the "newest-active" ordering key. */
  lastActiveAt: string;
  /** Member contexts of type 'milestone', oldest first, capped by config.map.milestonesMax
   *  (the Map's stations). */
  milestones: TreewalkerBranchMilestone[];
  /** A session is currently standing on this branch (branch_positions). */
  open: boolean;
  /**
   * ALWAYS true as returned by `getBranches`:
   * a section (a spine that is itself a member of another branch) is now excluded from
   * the query BEFORE the cap, so it never reaches this array to be marked false. The
   * field survives as an explicit, defense-in-depth fact on the wire — a renderer must
   * not have to trust an upstream filter it cannot see — rather than because any caller
   * still needs to distinguish drawers from sections in this list.
   */
  isTopLevel: boolean;
  /**
   * How many of THIS branch's members are themselves branch spines (i.e. have
   * members of their own) — the drawer's section count. A member that is an
   * ordinary leaf record does not count; only a member that is itself a spine in
   * `branch_membership` does. 0 for a branch with no nested spines.
   */
  sectionCount: number;
  /** The requesting user has pinned this branch (always false with no user). */
  pinned: boolean;
}

/** The branch list plus the honest totals a caller needs to never mistake a
 *  capped page for the whole set. */
export interface TreewalkerBranchListResult {
  branches: TreewalkerBranchSummary[];
  /**
   * TRUE count of top-level DRAWERS in scope —
   * computed over the full scoped population AFTER sections are filtered out but BEFORE
   * `cap` truncates the returned array. Before this change `total` counted drawers and
   * sections together (the `branch_membership` grouping had no drawer/section split at
   * all), which made it useless as a denominator for "how many drawers am I not seeing"
   * — nobody could answer that question because the number that question needs did not
   * exist. Never itself truncated.
   *
   * ARCHIVED SPINES ARE EXCLUDED FROM THIS NUMBER — from the
   * total and from `branches` by the same predicate, so `total - branches.length` is
   * always either 0 or the number the cap withheld, never a set of drawers that are
   * archived and therefore unreachable by paging.
   */
  total: number;
  /** The `branchListMax` cap actually applied to `branches.length` this call
   *  (config.treewalkerConfig — MANDREL_TW_BRANCH_LIST_MAX). */
  cap: number;
  /** The `sinceDays` window actually applied to the list (echoed, never implied). */
  sinceDays: number;
  /** The unbranched share over the project's recent non-archived contexts. */
  unbranched: TreewalkerUnbranchedShare;
}

/** A record as the Why view shows it: the thread-v2 node fields, without branch membership. */
export interface WhyNode {
  id: string;
  kind: ThreadRecordKind;
  title: string;
  createdAt: string;
  trust: TrustBand;
  contextType?: string | null;
  status?: string | null;
  outcomeStatus?: string | null;
}

/** The declared causes of one edge type. */
export interface WhyCauseGroup {
  edgeType: string;
  targets: WhyNode[];
}

/** The records a decision cause spawned (other records declared decided_by it). */
export interface WhySpawned {
  decisionId: string;
  /** TRUE number of other records with a declared decided_by edge to the decision. */
  total: number;
  /** Up to `why.spawnedMax` of them, newest first. */
  records: WhyNode[];
}

export interface WhySeriesEntry extends WhyNode {
  /** Always true: a series link is suggested (possibly_supersedes), never declared. */
  guessed: true;
  isCurrent: boolean;
}

export interface WhyBeforeEntry extends WhyNode {
  /** Always true: placed by createdAt on the branch, NOT by an edge. */
  byTime: true;
}

export interface WhyWalk {
  prev: WhyNode | null;
  next: WhyNode | null;
  /** 1-based place among the branch members, in the same order `before` uses. */
  position: number;
  total: number;
}

export interface WhyResult {
  record: WhyNode;
  causes: WhyCauseGroup[];
  spawned: WhySpawned[];
  branch: { id: string; title: string } | null;
  series: WhySeriesEntry[];
  before: WhyBeforeEntry[];
  /** The record's place on its branch, for single-step walking. Null when on no branch. */
  walk: WhyWalk | null;
  counts: { declared: number; guessed: number };
}
