/**
 * Supersession classifier — PURE. Sorts every disagreement between the three supersession
 * stores (the `superseded_by` pointer, the `superseded` status, the `supersedes` edge) into a
 * class. Imports no database module; the state arrives as data.
 *
 * Direction: `superseded_by = X` on decision D means X replaces D, and the agreeing edge runs
 * X -> D (from the newer record).
 */
import type {
  ClassifiedSupersession,
  EdgeDisagreementItem,
  SupersessionDecisionRow,
  SupersessionReconcileReport,
  SupersessionState,
} from '../types/supersession.js';

const SUPERSEDED_STATUS = 'superseded';

/** Pointer cycles: each reported once, rotated to its smallest id, in chain order. */
function findCycles(decisions: Map<string, SupersessionDecisionRow>): string[][] {
  const next = (id: string): string | null => {
    const p = decisions.get(id)?.supersededBy ?? null;
    return p !== null && decisions.has(p) ? p : null;
  };
  const done = new Set<string>();
  const cycles: string[][] = [];
  for (const start of [...decisions.keys()].sort()) {
    if (done.has(start)) continue;
    const path: string[] = [];
    const onPath = new Map<string, number>();
    let cur: string | null = start;
    while (cur !== null && !done.has(cur) && !onPath.has(cur)) {
      onPath.set(cur, path.length);
      path.push(cur);
      cur = next(cur);
    }
    if (cur !== null && onPath.has(cur)) {
      const loop = path.slice(onPath.get(cur)!);
      const at = loop.indexOf([...loop].sort()[0]);
      cycles.push([...loop.slice(at), ...loop.slice(0, at)]);
    }
    for (const id of path) done.add(id);
  }
  return cycles.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

export function classifySupersession(state: SupersessionState): ClassifiedSupersession {
  const decisions = new Map(state.decisions.map((d) => [d.id, d]));
  const edgeKeys = new Set(state.edges.map((e) => `${e.fromId}>${e.toId}`));
  const edgeTargets = new Set(state.edges.map((e) => e.toId));

  const cycles = findCycles(decisions);
  const inCycle = new Set(cycles.flat());

  const out: ClassifiedSupersession = {
    missingEdge: [],
    danglingPointer: [],
    crossProject: [],
    pointerWithoutStatus: [],
    contradictingEdge: [],
    edgeOnly: [],
    statusOnly: [],
    cycles,
  };

  for (const d of [...decisions.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const x = d.supersededBy;
    if (x === null) {
      if (d.status === SUPERSEDED_STATUS && !edgeTargets.has(d.id)) out.statusOnly.push(d.id);
      continue;
    }
    if (d.status !== SUPERSEDED_STATUS) {
      out.pointerWithoutStatus.push({ decisionId: d.id, replacementId: x, status: d.status });
    }
    const target = decisions.get(x);
    if (!target) {
      out.danglingPointer.push({ decisionId: d.id, pointsTo: x });
      continue;
    }
    if (target.projectId !== d.projectId) {
      out.crossProject.push({
        decisionId: d.id,
        replacementId: x,
        decisionProjectId: d.projectId,
        replacementProjectId: target.projectId,
      });
      continue;
    }
    if (inCycle.has(d.id)) continue;
    if (!edgeKeys.has(`${x}>${d.id}`)) {
      out.missingEdge.push({ decisionId: d.id, replacementId: x, projectId: d.projectId });
    }
  }

  for (const e of state.edges) {
    if (e.fromType !== 'decision') continue;
    const item: EdgeDisagreementItem = { edgeId: e.id, fromId: e.fromId, toId: e.toId, mintVia: e.mintVia };
    if (decisions.get(e.fromId)?.supersededBy === e.toId) out.contradictingEdge.push(item);
    else if (decisions.get(e.toId)?.supersededBy !== e.fromId) out.edgeOnly.push(item);
  }
  return out;
}

const short = (id: string): string => id.slice(0, 8);

/** Human-readable report: header, one count line per class, then each non-empty class's rows. */
export function formatSupersessionReport(r: SupersessionReconcileReport): string {
  const lines: string[] = [];
  lines.push(r.apply ? 'APPLY — minting the mintable replacement -> replaced edges' : 'DRY RUN — nothing written');
  lines.push(`missing edges (pointer with no X -> D edge): ${r.missingEdge.length}`);
  const classes: Array<[string, number, string[]]> = [
    ['mintable', r.mintable.length, r.mintable.map((m) => `${short(m.replacementId)} -> ${short(m.decisionId)}`)],
    ['chronologyInverted', r.chronologyInverted.length, r.chronologyInverted.map((m) => `${short(m.decisionId)} superseded_by older ${short(m.replacementId)}`)],
    ['chronologyUnmeasured', r.chronologyUnmeasured.length, r.chronologyUnmeasured.map((m) => `${short(m.decisionId)} / ${short(m.replacementId)}`)],
    ['danglingPointer', r.danglingPointer.length, r.danglingPointer.map((m) => `${short(m.decisionId)} points to absent ${short(m.pointsTo)}`)],
    ['crossProject', r.crossProject.length, r.crossProject.map((m) => `${short(m.decisionId)} -> ${short(m.replacementId)} (other project)`)],
    ['pointerWithoutStatus', r.pointerWithoutStatus.length, r.pointerWithoutStatus.map((m) => `${short(m.decisionId)} has status ${m.status ?? 'null'}`)],
    ['contradictingEdge', r.contradictingEdge.length, r.contradictingEdge.map((m) => `${short(m.fromId)} -> ${short(m.toId)} (${m.mintVia ?? 'no mint_via'})`)],
    ['edgeOnly', r.edgeOnly.length, r.edgeOnly.map((m) => `${short(m.fromId)} -> ${short(m.toId)} (${m.mintVia ?? 'no mint_via'})`)],
    ['statusOnly', r.statusOnly.length, r.statusOnly.map(short)],
    ['cycles', r.cycles.length, r.cycles.map((c) => c.map(short).join(' -> '))],
  ];
  for (const [name, count] of classes) lines.push(`${name}: ${count}`);
  for (const [name, count, rows] of classes) {
    if (count === 0) continue;
    lines.push('', `${name}:`);
    for (const row of rows) lines.push(`  ${row}`);
  }
  if (r.minted) {
    lines.push('', `minted: created ${r.minted.created}, already present ${r.minted.alreadyPresent}, refused ${r.minted.refused}`);
  }
  return lines.join('\n');
}
