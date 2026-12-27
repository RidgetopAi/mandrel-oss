/**
 * Every param of every op that is named like a record id is classified: record-addressed (with the kind of
 * record it names) or not a record (with the reason). A new op's id param that nobody classified is RED here,
 * not silently skipped by the authorize record-project check.
 */
import { describe, expect, it } from 'vitest';
import { ALL_OP_IDS } from '../config/opRegistry.js';
import { declaredParamKeys } from '../middleware/validation.js';
import { PROJECT_PARAM_PATTERN } from '../services/projectBinding.js';
import {
  NON_RECORD_ID_PARAMS,
  RECORD_ADDRESSED_PARAMS,
  RECORD_ID_PARAM_PATTERN,
} from '../config/recordAddressedParams.js';

const MIN_SELECTED = 40;

/** '<op>.<param>' for every declared param named like a record id that is not a project param. */
const selected: string[] = [];
const declared = new Set<string>();
for (const op of ALL_OP_IDS) {
  for (const param of declaredParamKeys(op) ?? []) {
    declared.add(`${op}.${param}`);
    if (RECORD_ID_PARAM_PATTERN.test(param) && !PROJECT_PARAM_PATTERN.test(param)) selected.push(`${op}.${param}`);
  }
}

describe('record-id-named params are all classified', () => {
  it('the walk selects a real population', () => {
    expect(ALL_OP_IDS.length).toBeGreaterThan(0);
    expect(selected.length).toBeGreaterThan(MIN_SELECTED);
  });

  it('each selected param is in exactly one of the two lists', () => {
    const unclassified = selected.filter((k) => !(k in RECORD_ADDRESSED_PARAMS) && !(k in NON_RECORD_ID_PARAMS));
    const both = selected.filter((k) => k in RECORD_ADDRESSED_PARAMS && k in NON_RECORD_ID_PARAMS);
    expect({ unclassified, both }).toEqual({ unclassified: [], both: [] });
  });

  it('no list entry names an undeclared param, and no entry sits outside the selected population', () => {
    const listed = [...Object.keys(RECORD_ADDRESSED_PARAMS), ...Object.keys(NON_RECORD_ID_PARAMS)];
    expect(listed.filter((k) => !declared.has(k))).toEqual([]);
    expect(listed.filter((k) => !selected.includes(k))).toEqual([]);
  });

  it('every non-record entry states its reason, and a sibling-named kind names a declared sibling', () => {
    for (const [k, reason] of Object.entries(NON_RECORD_ID_PARAMS)) expect(reason.length, k).toBeGreaterThan(10);
    for (const [k, kind] of Object.entries(RECORD_ADDRESSED_PARAMS)) {
      if (typeof kind === 'string') continue;
      const op = k.slice(0, k.indexOf('.'));
      expect(declared.has(`${op}.${kind.kindFrom}`), k).toBe(true);
    }
  });
});
