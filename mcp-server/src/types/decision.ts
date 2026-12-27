/**
 * Technical-decision read model types. A leaf types module so services/ can name the shape
 * without importing handlers/decisions.ts (layering: services never import handlers).
 * handlers/decisions.ts re-exports every name, so existing importers are unchanged.
 */
import type {
  DecisionStatus, OutcomeStatus, ImplementationStatus, AnswerStatus,
} from '../config/decisionVocab.js';

export type DecisionType = 
  | 'architecture' | 'library' | 'framework' | 'pattern' | 'api_design' 
  | 'database' | 'deployment' | 'security' | 'performance' | 'ui_ux' 
  | 'testing' | 'tooling' | 'process' | 'naming_convention' | 'code_style';

export type ImpactLevel = 'low' | 'medium' | 'high' | 'critical';

export interface Alternative {
  name: string;
  pros: string[];
  cons: string[];
  reasonRejected: string;
  cost?: string;
  timeframe?: string;
}

/**
 * One choice in an open decision's `options` array (migration 104). `pros`/`cons` are
 * REQUIRED non-empty whenever the owning decision's answerStatus is 'open' — enforced by
 * `validateOpenDecisionShape` below, not by this type (a record/update call with
 * answerStatus omitted or 'discussing'/'decided' may carry options with empty pros/cons,
 * or no options at all; the shape is shared, the RULE is conditional on the lane).
 */
export interface DecisionOption {
  key: string;
  label: string;
  pros: string[];
  cons: string[];
  recommended?: boolean;
}

export interface TechnicalDecision {
  id: string;
  projectId: string;
  sessionId: string | null;
  decisionType: DecisionType;
  title: string;
  description: string;
  rationale: string;
  problemStatement: string | null;
  successCriteria: string | null;
  alternativesConsidered: Alternative[];
  decisionDate: Date;
  decidedBy: string | null;
  stakeholders: string[];
  status: DecisionStatus;
  supersededBy: string | null;
  supersededDate: Date | null;
  supersededReason: string | null;
  /** Transient: the supersedes edge the supersession transaction created (never serialized). */
  supersessionEdgeCreated?: boolean;
  impactLevel: ImpactLevel;
  affectedComponents: string[];
  tags: string[];
  category: string | null;
  outcomeStatus: OutcomeStatus;
  outcomeNotes: string | null;
  lessonsLearned: string | null;
  implementationStatus: ImplementationStatus;
  /** SOFT-DELETE stamp; absent when the projection did not select it. */
  archivedAt?: Date | null;
  /**
   * Arbitrary structured annotations (jsonb, default {}). Persisted from
   * decision_record(metadata:{...}) (migration 047); mirrors contexts/tasks metadata.
   */
  metadata: Record<string, any>;
  /**
   * Tag-grammar warnings from THIS write (SCOPE §3.3). Present only when the write produced
   * one. NOTHING WAS REJECTED AND NOTHING WAS DROPPED — the tag is stored as given (after
   * canonical casing); this says it probably will not thread the way its prefix implies.
   */
  tagWarnings?: string[];
  /**
   * Vector-similarity score (0–100) to the search query, populated ONLY by
   * searchDecisions when a semantic `query` was supplied. Mirrors the `similarity`
   * surfaced by context_search so callers/UI can rank + display a relevance number.
   * Undefined for record/update results and for filter-only searches.
   */
  similarity?: number;

  // ── THE DECISION INBOX ──────────────────────
  /** open | discussing | decided. DEFAULT 'decided' — see config/decisionVocab.ts. */
  answerStatus: AnswerStatus;
  /** The one-sentence thing being decided. Required (non-empty) whenever answerStatus='open'. */
  question: string | null;
  /** Required >=2 entries, each with >=1 pro and >=1 con, whenever answerStatus='open'. */
  options: DecisionOption[];
  /** The `options[].key` decision_answer selected. Null until answered. */
  chosen: string | null;
  answeredAt: Date | null;
  answeredBy: string | null;
  answerNote: string | null;
  deadline: Date | null;
}

