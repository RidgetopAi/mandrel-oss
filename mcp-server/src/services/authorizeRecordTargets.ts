/**
 * authorizeRecordTargets — the projects a call REACHES beyond its scope project, for the authorize check:
 * the project a target param names (project_update/project_delete/project_info `project`,
 * project_move_record `toProject`; by id or name) and the project each record named by a full UUID
 * lives in (config/recordAddressedParams.ts). Reads only; skips a malformed arg. Short ids are not
 * looked up: they resolve inside the call's own project, which the scope check evaluates.
 */
import { isValidUuid } from '@mandrel/contracts';
import { db } from '../config/database.js';
import { recordAddressedParamsFor, type RecordKind, type RecordParamKind } from '../config/recordAddressedParams.js';
import { readProjectIdByRef, readRecordProjects, recordKey, type RecordTable } from '../repos/recordProjectRepo.js';
import { explicitProjectTargetParams } from './projectBinding.js';

/** A project the call reaches, and the scopeSource its verdict is logged under. */
export interface ReachedProject {
  projectId: string;
  scopeSource: string;
}

const KIND_TABLES: Readonly<Record<RecordKind, readonly RecordTable[]>> = {
  context: ['contexts'],
  decision: ['technical_decisions'],
  task: ['tasks'],
  attachment: ['task_attachments'],
  session: ['sessions'],
  any: ['contexts', 'technical_decisions', 'tasks'],
};

function kindOf(spec: RecordParamKind, args: Record<string, unknown>): RecordKind {
  if (typeof spec === 'string') return spec;
  const named = args[spec.kindFrom];
  return named === 'context' || named === 'decision' || named === 'task' ? named : 'any';
}

/** The full UUIDs a param value carries: a string, or the strings of an array. */
function fullUuids(value: unknown): string[] {
  const items = Array.isArray(value) ? value : [value];
  return items.filter((v): v is string => typeof v === 'string' && isValidUuid(v.trim())).map((v) => v.trim());
}

/** Projects the call reaches beyond its scope: target params first, then record params, in declaration order. */
export async function projectsReachedByCall(
  toolName: string,
  args: Record<string, unknown> | undefined
): Promise<ReachedProject[]> {
  const a = args ?? {};
  const reached: ReachedProject[] = [];

  for (const param of explicitProjectTargetParams(toolName)) {
    const v = a[param];
    if (typeof v !== 'string' || v.trim() === '') continue;
    const ref = v.trim();
    const projectId = await readProjectIdByRef(db, isValidUuid(ref), ref);
    if (projectId) reached.push({ projectId, scopeSource: `target:${param}` });
  }

  const wanted: Array<{ param: string; tables: readonly RecordTable[]; id: string }> = [];
  const idsByTable = new Map<RecordTable, string[]>();
  for (const [param, spec] of recordAddressedParamsFor(toolName)) {
    const tables = KIND_TABLES[kindOf(spec, a)];
    for (const id of fullUuids(a[param])) {
      wanted.push({ param, tables, id });
      for (const t of tables) idsByTable.set(t, [...(idsByTable.get(t) ?? []), id]);
    }
  }
  if (wanted.length === 0) return reached;
  const rows = await readRecordProjects(db, idsByTable);
  for (const { param, tables, id } of wanted) {
    for (const t of tables) {
      const projectId = rows.get(recordKey(t, id));
      if (projectId) reached.push({ projectId, scopeSource: `record:${param}` });
    }
  }
  return reached;
}
