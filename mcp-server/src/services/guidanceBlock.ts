/**
 * GUIDANCE BLOCK — orientation + capture policy, generated from the op registry
 * (served unauthenticated at GUIDANCE_PATH).
 *
 * NO SECOND CATALOG: every op name, gateway spelling and description is read live from
 * OP_BY_ID; record shapes from CAPTURE_RECORD_SHAPES; the spine from the branch_open /
 * branch_current descriptions. The only hand-written input is config/capturePolicyConfig.ts
 * (judgment rules keyed by opId). guidanceBlock.contract.test.ts is the drift guard.
 * It holds no project data, hence no auth (the coordinator ruling 2026-11-07).
 */
import { createHash } from 'node:crypto';
import { OP_BY_ID } from '../config/opRegistry.js';
import { CAPTURE_RECORD_SHAPES } from '../config/captureVocab.js';
import {
  CAPTURE_POLICY_RULES,
  GUIDANCE_CHARS_PER_TOKEN,
  GUIDANCE_RESPONSE_CHANNEL,
  getGuidanceFloorMaxTokens,
  type CapturePolicyKind,
} from '../config/capturePolicyConfig.js';

export const GUIDANCE_PATH = '/api/v2/meta/guidance';

export interface GuidanceOp {
  opId: string;
  /** Gateway name, or the flat tool's own name. */
  gateway: string;
  action: string | null;
  /** How to call it, e.g. `context({action:'store'})`. */
  call: string;
  description: string;
}

export interface GuidancePolicyEntry {
  opId: string;
  contextType?: string;
  kind: CapturePolicyKind;
  rule: string;
  call: string;
}

export interface GuidanceSpine {
  openOpId: string;
  currentOpId: string;
  /** From branch_open's description: how to stand on a branch. */
  open: string;
  /** From branch_open's description: writes thread to the open branch. */
  threading: string;
  /** From branch_current's description. */
  current: string;
  /** Write responses report membership. */
  responseChannel: string;
}

export interface GuidanceBlock {
  /** sha256 (hex) of the rendered text of the block without this field. */
  version: string;
  floor: string;
  orientation: string[];
  capturePolicy: GuidancePolicyEntry[];
  spine: GuidanceSpine;
  ops: GuidanceOp[];
}

function opOrThrow(opId: string) {
  const e = OP_BY_ID.get(opId);
  if (!e) throw new Error(`guidanceBlock: opId '${opId}' is not in the op registry`);
  return e;
}

function callLabel(opId: string): string {
  const e = opOrThrow(opId);
  return e.kind === 'gateway' && e.action ? `${e.gateway}({action:'${e.action}'})` : e.opId;
}

function toGuidanceOp(opId: string): GuidanceOp {
  const e = opOrThrow(opId);
  return { opId, gateway: e.gateway, action: e.action, call: callLabel(opId), description: e.description };
}

function firstSentence(text: string): string {
  const m = /^[\s\S]*?[.!?](?=\s|$)/.exec(text);
  return (m ? m[0] : text).trim();
}

/** The sentence of `text` containing `marker`; throws if the description no longer says it. */
function sentenceWith(text: string, marker: RegExp, who: string): string {
  const sentences = text.match(/[^.!?]+(?:\([^)]*\)[^.!?]*)*[.!?](?=\s|$)/g) ?? [text];
  const hit = sentences.find((s) => marker.test(s));
  if (!hit) throw new Error(`guidanceBlock: ${who} description no longer contains ${marker} — spine cannot be generated`);
  return hit.trim();
}

function budgetCheck(floor: string): void {
  const tokens = Math.ceil(floor.length / GUIDANCE_CHARS_PER_TOKEN);
  const max = getGuidanceFloorMaxTokens();
  if (tokens < 1 || tokens > max) {
    throw new Error(`guidanceBlock: floor is ${tokens} tokens (chars/${GUIDANCE_CHARS_PER_TOKEN}), budget is ${max}`);
  }
}

function buildUnversioned(): Omit<GuidanceBlock, 'version'> {
  const runReport = CAPTURE_RECORD_SHAPES[0];
  const floor =
    `Before acting: ${callLabel('branch_open')}. ` +
    `Before handing back: ${callLabel(runReport.opId)} type=${runReport.contextType ?? 'note'} (run report). ` +
    `Full policy: ${GUIDANCE_PATH}`;
  budgetCheck(floor);

  const orientation = [
    ...CAPTURE_RECORD_SHAPES.map(
      (s) =>
        `${s.shape} → ${callLabel(s.opId)}${s.contextType ? ` type=${s.contextType}` : ''}. When: ${s.when}. Why: ${s.why}.`,
    ),
    `Full machine-readable capture contract: ${callLabel('mandrel_contract')}.`,
  ];

  const capturePolicy: GuidancePolicyEntry[] = CAPTURE_POLICY_RULES.map((r) => ({
    opId: r.opId,
    ...(r.contextType ? { contextType: r.contextType } : {}),
    kind: r.kind,
    rule: r.rule,
    call: callLabel(r.opId),
  }));

  const open = opOrThrow('branch_open');
  const current = opOrThrow('branch_current');
  const spine: GuidanceSpine = {
    openOpId: 'branch_open',
    currentOpId: 'branch_current',
    open: `${callLabel('branch_open')} — ${firstSentence(open.description)}`,
    threading: sentenceWith(open.description, /While the branch is open/, 'branch_open'),
    current: `${callLabel('branch_current')} — ${firstSentence(current.description)}`,
    responseChannel: GUIDANCE_RESPONSE_CHANNEL,
  };

  // Every op the block references, once, in first-reference order.
  const ids: string[] = [];
  const add = (id: string) => { if (!ids.includes(id)) ids.push(id); };
  add('branch_open'); add('branch_current');
  CAPTURE_RECORD_SHAPES.forEach((s) => add(s.opId));
  CAPTURE_POLICY_RULES.forEach((r) => add(r.opId));
  add('mandrel_contract');

  return { floor, orientation, capturePolicy, spine, ops: ids.map(toGuidanceOp) };
}

/** Render a block as markdown. Does not include `version` (the version is a hash of this). */
export function renderGuidanceText(block: Omit<GuidanceBlock, 'version'> | GuidanceBlock): string {
  const lines: string[] = ['# Mandrel guidance', '', '## Floor', block.floor, '', '## Orientation'];
  block.orientation.forEach((o) => lines.push(`- ${o}`));
  lines.push('', '## Spine', block.spine.open, block.spine.threading, block.spine.current, block.spine.responseChannel);
  lines.push('', '## Capture policy');
  for (const p of block.capturePolicy) {
    lines.push(`- [${p.kind}] ${p.call}${p.contextType ? ` type=${p.contextType}` : ''}: ${p.rule}`);
  }
  lines.push('', '## Ops');
  block.ops.forEach((o) => lines.push(`- ${o.call}: ${o.description}`));
  return lines.join('\n') + '\n';
}

export function buildGuidanceBlock(): GuidanceBlock {
  const body = buildUnversioned();
  const version = createHash('sha256').update(renderGuidanceText(body)).digest('hex');
  return { version, ...body };
}
