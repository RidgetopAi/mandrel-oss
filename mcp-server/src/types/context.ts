/**
 * ContextEntry: the `contexts` read model. A leaf types module so services/ can name the
 * shape without importing handlers/context.ts (layering: services never import handlers).
 * handlers/context.ts re-exports it, so every existing importer is unchanged.
 */
import type { ResumePointerReport } from '../services/handoffResumePointer.js';
import type { CarriedFieldsReport } from '../services/handoffCarriedFields.js';
import type { autoMintFromTags, MintExplicitResult } from '../services/links.js';

/** What a store's tag and explicit-link edge mints reported (see StoreContextRequest.edgeMints). */
export interface StoreEdgeMints {
  tags: Awaited<ReturnType<typeof autoMintFromTags>>;
  links: MintExplicitResult;
}

export interface ContextEntry {
  id: string;
  projectId: string;
  sessionId: string | null;
  contextType: string;
  content: string;
  createdAt: Date;
  relevanceScore: number;
  tags: string[];
  metadata: Record<string, any>;
  /** SOFT-DELETE stamp; absent when the projection did not select it. */
  archivedAt?: Date | null;
  embedding?: number[];
  /**
   * Non-fatal warnings produced while storing — currently ref-grammar normalization
   * notes (e.g. a malformed `ref:` tag that was normalized or could not be fixed).
   * Empty/absent on a clean store. The route surfaces these to the caller.
   */
  warnings?: string[];
  /**
   * RESUME POINTER: what the handoff resume-pointer layer did for this
   * write — `null` for every non-handoff type, `{added:false}` when the caller already
   * supplied `ref:resume`, `{added:true}` when the SERVER appended it. Reported so a
   * caller can always tell "I passed this" from "Mandrel added this".
   */
  resumePointer?: ResumePointerReport | null;
  /**
   * CARRIED FIELDS (P5.4): what the mode/spine layer did for this write. `null` when the
   * caller supplied neither field (and for every non-handoff type), so a machine reader
   * can tell "nothing was declared" from "something was declared and normalized".
   */
  carriedFields?: CarriedFieldsReport | null;
  /**
   * The tag and explicit-link edges minted inside the store's unit of work, each in its own
   * savepoint. Present only when the caller asked for them (StoreContextRequest.edgeMints).
   */
  edgeMints?: StoreEdgeMints;
}
