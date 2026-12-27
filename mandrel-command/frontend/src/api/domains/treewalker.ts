/**
 * treewalker domain — the work/thread MAP surface: a whole-thread typed-edge GRAPH
 * (every record + the edges linking them) plus its `recall_thread`-ordered STORY and a
 * per-record TRUST read. This is the scaled-up counterpart of the per-record thread box
 * (`api.decisions.links` etc.) — a full walk of one branch, not one record's 1-hop edges.
 *
 * ── BACKEND STATUS (LIVE 2026-07-15) ─────────────────────────────
 * The Command backend now exposes the whole-thread graph + recall_thread story + trust read:
 *   • GET /api/treewalker/thread            → the LIVE resume anchor (newest `ref:resume`
 *     context in the active project, X-Project-ID scoped) — the screen's default.
 *   • GET /api/treewalker/:anchorId/thread  → an EXPLICIT anchor.
 * Both return the `ThreadGraph` below. TRUST is derived from REAL columns/edges and a
 * genuinely-empty thread returns an honest empty graph — never fabricated.
 * `TREEWALKER_CONFIG.backendReady` is now true; the screen reads live.
 */
import { http, unwrapData, type ApiEnvelope } from '../request';
import type { AxiosRequestConfig } from 'axios';

/*
 * SCOPING: this domain took a bare `projectId` and built its own pinned-header config —
 * a second, private copy of the rule that now lives in `api/http/projectScope.ts`
 * (C5: two paths doing one job drift, and this one had already drifted, silently falling
 * back to the ambient interceptor when the id was absent). Both methods now take the
 * axios config that `usePageProject().scope()` produces, which pins X-Project-ID to the
 * page's own project and THROWS rather than falling back to the ambient default.
 *
 * The header is load-bearing here, not decorative: neither endpoint takes the project in
 * its path or query. `TreeWalkerController.getResumeThread` resolves the newest
 * `ref:resume` context via `resolveListScope(req)`, so an unscoped call to it does not
 * return nothing — for an admin it walks EVERY project's threads.
 */

/**
 * A record's trust read — the CANONICAL band vocabulary (PHASE 2 item e):
 * the same bands every mcp-server recall surface renders, served by the backend's mirrored
 * canonical model, declared once in @mandrel/contracts (TRUST_BANDS). Labels/colours
 * live in pages/treewalker/config.
 */
import type { TrustBand as TrustLevel } from '@mandrel/contracts';
export type { TrustLevel };

/*
 * The thread wire types (GET .../thread) are declared once in @mandrel/contracts
 * (treewalkerThread.ts) and shared with the backend builder; re-exported here under the
 * names the screen already imports.
 */
import type {
  ThreadNode,
  ThreadEdge,
  ThreadAnchor,
  ThreadGraph,
  ThreadRecordKind as RecordKind,
  ThreadStoryMarker as StoryMarker,
  ThreadSpineNode as SpineNode,
  ThreadStoryStep as StoryStep,
  ThreadWorkedHereChange as WorkedHereChange,
  ThreadWorkedHereRecord as WorkedHereRecord,
} from '@mandrel/contracts';
export type {
  ThreadNode,
  ThreadEdge,
  ThreadAnchor,
  ThreadGraph,
  RecordKind,
  StoryMarker,
  SpineNode,
  StoryStep,
  WorkedHereChange,
  WorkedHereRecord,
};

/*
 * The trunk, branch-list and Why wire types (GET .../trunk, .../branches, .../record/:id/why)
 * are declared once in @mandrel/contracts (treewalkerMap.ts), shared with the backend.
 */
import type {
  TreewalkerTrunkEntry as TrunkEntry,
  TreewalkerTrunkTimeline as TrunkTimeline,
  TreewalkerBranchMilestone as BranchMilestone,
  TreewalkerUnbranchedShare as UnbranchedShare,
  TreewalkerBranchSummary as BranchSummary,
  TreewalkerBranchListResult as BranchListResult,
  WhyNode,
  WhyResult,
} from '@mandrel/contracts';
export type {
  TrunkEntry,
  TrunkTimeline,
  BranchMilestone,
  UnbranchedShare,
  BranchSummary,
  BranchListResult,
  WhyNode,
  WhyResult,
};

export const treewalkerApi = {
  /** GET /api/treewalker/record/:id/why — header-scoped like every TreeWalker read; foreign record → 404. */
  async getWhy(recordId: string, config?: AxiosRequestConfig): Promise<WhyResult> {
    const body = await http.get<ApiEnvelope<WhyResult>>(
      `/treewalker/record/${encodeURIComponent(recordId)}/why`,
      config,
    );
    const why = unwrapData(body, 'Failed to load the why view');
    if (!why) {
      throw new Error('Why payload missing in response');
    }
    return why;
  },

  /**
   * GET /api/treewalker/:anchorId/thread — the whole-thread graph + recall_thread story +
   * trust reads for one EXPLICIT anchor.
   */
  async getThread(anchorId: string, config?: AxiosRequestConfig): Promise<ThreadGraph> {
    const body = await http.get<ApiEnvelope<ThreadGraph>>(
      `/treewalker/${encodeURIComponent(anchorId)}/thread`,
      config,
    );
    const thread = unwrapData(body, 'Failed to load thread');
    if (!thread) {
      throw new Error('Thread payload missing in response');
    }
    return thread;
  },

  /**
   * GET /api/treewalker/thread — the LIVE resume-anchor thread: the backend resolves the
   * newest `ref:resume` context in the project THIS REQUEST NAMES (via `config`, i.e. the
   * page's `scope()`) and returns its walked thread. The screen's default read when no
   * explicit anchor is selected.
   */
  async getResumeThread(config?: AxiosRequestConfig): Promise<ThreadGraph> {
    const body = await http.get<ApiEnvelope<ThreadGraph>>(
      `/treewalker/thread`,
      config,
    );
    const thread = unwrapData(body, 'Failed to load resume thread');
    if (!thread) {
      throw new Error('Thread payload missing in response');
    }
    return thread;
  },

  /** GET /api/treewalker/trunk — the handoff TIMELINE (time-ordered; PHASE 2 item a). */
  async getTrunk(config?: AxiosRequestConfig): Promise<TrunkTimeline> {
    const body = await http.get<ApiEnvelope<TrunkTimeline>>(`/treewalker/trunk`, config);
    const trunk = unwrapData(body, 'Failed to load the trunk timeline');
    if (!trunk) {
      throw new Error('Trunk payload missing in response');
    }
    return trunk;
  },

  /**
   * GET /api/treewalker/branches — the resume surface (top-level drawers only, newest-
   * active first; item c). Returns the full envelope, not just the array: `total`/`cap`
   * (P1, an earlier decision / an earlier task; drawer-only semantics from P2)
   * are how a caller (the BranchRail) tells a capped page from the whole set instead of
   * inferring it from `branches.length`.
   */
  async getBranches(
    config?: AxiosRequestConfig,
    query: { q?: string; ids?: string[]; sinceDays?: number } = {},
  ): Promise<BranchListResult> {
    const extra: Record<string, string | number> = {};
    if (query.sinceDays !== undefined) extra.sinceDays = query.sinceDays;
    if (query.q !== undefined && query.q.trim() !== '') extra.q = query.q;
    if (query.ids !== undefined && query.ids.length > 0) extra.ids = query.ids.join(',');
    const withQuery: AxiosRequestConfig | undefined =
      Object.keys(extra).length === 0 ? config : { ...config, params: { ...config?.params, ...extra } };
    const body = await http.get<ApiEnvelope<BranchListResult>>(`/treewalker/branches`, withQuery);
    const data = unwrapData(body, 'Failed to load the branch list');
    if (!data) {
      throw new Error('Branch list payload missing in response');
    }
    return data;
  },

  /** PUT /api/treewalker/branches/:spineId/pin — pin a top-level branch (idempotent). */
  async pin(spineId: string, config?: AxiosRequestConfig): Promise<void> {
    await http.put(`/treewalker/branches/${encodeURIComponent(spineId)}/pin`, undefined, config);
  },

  /** DELETE /api/treewalker/branches/:spineId/pin — unpin (idempotent). */
  async unpin(spineId: string, config?: AxiosRequestConfig): Promise<void> {
    await http.del(`/treewalker/branches/${encodeURIComponent(spineId)}/pin`, config);
  },
};

export type TreewalkerApi = typeof treewalkerApi;
