/**
 * Resolution of a mint referent (a threading tag's or an explicit link's ref) to a record id, for
 * the edge minters in services/links.ts. It takes any Queryable, so the same code resolves on the
 * process pool or inside a unit of work's transaction.
 */
import type { Queryable } from '../infra/db/unitOfWork.js';
import { logger } from '../utils/logger.js';
import type { EdgeNodeType } from '../config/edgeTypes.js';
import {
  resolveMintEndpoint,
  probeCrossProject,
  isFullUuid,
  IdNotFoundError,
  AmbiguousIdError,
  type CrossProjectHit,
} from '../utils/idResolver.js';

/**
 * The MACHINE-READABLE reason a referent did not become an edge. The `reason` string is for
 * a human and is free to be reworded; a consumer (or a contract test) that needs to branch on
 * WHY reads this instead, so nobody ends up substring-matching prose.
 *   bad_id_shape       — not a usable id at all (too short / non-hex).
 *   not_found          — matched no record anywhere we looked.
 *   cross_project_ref  — the record EXISTS, in another project, and the ref was a short id.
 *   ambiguous          — the prefix matched several records in scope.
 *   self_link          — the referent is the record being written.
 *   unresolved         — anything else the resolver refused.
 *   mint_failed        — resolution succeeded but writing the edge threw.
 */
export type MintSkipCode =
  | 'bad_id_shape'
  | 'not_found'
  | 'cross_project_ref'
  | 'ambiguous'
  | 'self_link'
  | 'unresolved'
  | 'mint_failed';

/**
 * The PROVENANCE stamped on a link whose endpoint lives in a different project from the
 * record that wrote it. Absent (an empty spread) on the ordinary same-project mint, so a
 * normal edge's metadata is byte-identical to before.
 *
 * WHY ON THE EDGE AND NOT ONLY IN A LOG: `links.project_id` records the WRITER's project, so
 * without this the row is indistinguishable from an in-project edge, and the one question a
 * later audit will ask — "which of our edges cross a project boundary?" — has no answer in
 * the data. It is queryable: `metadata->>'cross_project' = 'true'`.
 */
export function crossProjectMetadata(hit: CrossProjectHit | undefined): Record<string, unknown> {
  if (!hit) return {};
  return {
    cross_project: true,
    to_project_id: hit.projectId,
    to_project_name: hit.projectName,
    // Recorded because a cross-project edge is ONLY mintable from a full uuid; if this ever
    // reads anything else, the guard has been widened and this row is the evidence.
    cross_project_ref_form: 'uuid',
  };
}

/**
 * Resolve a referent (id8 or full uuid) to a full uuid, project-scoped, returning null
 * (NEVER throwing) when it can't be resolved — a bad/typo'd/ambiguous ref must NOT break
 * the write; it simply doesn't mint that edge.
 *
 * FULL-UUID GUARD: resolution goes through resolveMintEndpoint, which —
 * unlike the old `if (isFullUuid(ref)) return ref` short-circuit — existence- AND
 * project-checks a full UUID exactly as it does an id8. Before this, a pasted/typo'd UUID
 * minted a DANGLING edge (no FK backstop on `links`) and a UUID from another project minted
 * a CROSS-PROJECT edge. See the resolveMintEndpoint doc for the full class.
 *
 * DENY + SURFACE: the reason is returned (not just logged at debug) so the caller can put
 * the skip in its response. A silently-swallowed skip is how the original hole stayed
 * invisible — the write still succeeds, but the user is TOLD their ref minted nothing.
 */
export async function resolveRefSafe(
  toType: EdgeNodeType,
  ref: string,
  projectId: string | undefined,
  pool: Queryable
): Promise<{ id: string; crossProject?: CrossProjectHit } | { skip: string; skipCode: MintSkipCode }> {
  try {
    return { id: await resolveMintEndpoint(toType, ref, projectId, pool) };
  } catch (e) {
    // ── CROSS-PROJECT: the referent may be real, just not HERE ────────────────────────
    // Measured on the dev snapshot: 25 of 25 `task:<id8>` tags whose referent lives in a
    // sibling project minted zero edges, and the message ("not found in this project")
    // named neither the project it IS in nor any way to reach it. Two different answers are
    // owed, and they are NOT the same answer:
    //
    //   FULL UUID → unambiguous by construction. Mint the edge, and record the crossing on
    //     the link's metadata so the provenance is inspectable rather than inferred.
    //   SHORT ID  → an 8-char prefix is NOT unique across projects. Resolving it here would
    //     mint an edge to whichever row happened to match — the exact wrong-edge class the
    //     mint guard exists to prevent. It still dies. It just dies LOUD, naming the project
    //     the record lives in and the full id to pass instead.
    if (e instanceof IdNotFoundError && !e.reason && projectId) {
      const hits = await probeCrossProject(toType, ref, pool);
      if (hits.length > 0) {
        if (isFullUuid(ref) && hits.length === 1) {
          logger.debug(`🔗 auto-mint: cross-project ${toType} ${ref} resolved by full uuid`);
          return { id: hits[0].id, crossProject: hits[0] };
        }
        const where = hits
          .map((h) => `${h.projectName ?? h.projectId} (${h.id})`)
          .slice(0, 5)
          .join(', ');
        const skip =
          `${toType} "${ref}" is not in this project — it matches ${hits.length} record(s) in: ${where}. ` +
          `A short id is not unique across projects, so no edge was minted. ` +
          `Re-tag with the FULL uuid (${toType}:${hits[0].id}) to link across projects.`;
        logger.debug(`🔗 auto-mint: skipped ${skip} — write unaffected`);
        return { skip, skipCode: 'cross_project_ref' };
      }
    }

    const shapeRejected = e instanceof IdNotFoundError && Boolean(e.reason);
    const reason =
      e instanceof IdNotFoundError
        ? // A shape rejection (too short / non-hex) carries its own reason — surface THAT
          // rather than "not found", which would send the writer hunting for a record that
          // was never the problem.
          (e.reason
            ? `${toType} ref "${ref}" is not a usable id — ${e.reason}`
            : `${toType} "${ref}" not found in this project`)
        : e instanceof AmbiguousIdError
          ? `${toType} "${ref}" is ambiguous (${e.candidates.length} matches) — use the full id`
          : `${toType} "${ref}" could not be resolved`;
    const skipCode: MintSkipCode = shapeRejected
      ? 'bad_id_shape'
      : e instanceof IdNotFoundError
        ? 'not_found'
        : e instanceof AmbiguousIdError
          ? 'ambiguous'
          : 'unresolved';
    logger.debug(`🔗 auto-mint: skipped ${reason} — write unaffected`);
    return { skip: reason, skipCode };
  }
}
