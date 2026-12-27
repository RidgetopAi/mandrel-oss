/**
 * OP_PARAMS (@mandrel/contracts) is total over the registry and names nothing else.
 *
 * The Command backend reads OP_PARAMS instead of parsing the registry source, so the table
 * must cover every op id and invent none. The per-op key-set equality is enforced at
 * import by OP_REGISTRY itself; this file pins totality in both directions and that the
 * import check is live.
 */
import { describe, test, expect } from 'vitest';
import { OP_PARAMS } from '@mandrel/contracts';
import { ALL_OP_IDS, OP_REGISTRY } from '../config/opRegistry.js';

describe('OP_PARAMS totality', () => {
  test('every ALL_OP_IDS entry has an OP_PARAMS entry', () => {
    expect(ALL_OP_IDS.length).toBeGreaterThan(0);
    const missing = ALL_OP_IDS.filter((id) => !Object.prototype.hasOwnProperty.call(OP_PARAMS, id));
    expect(missing).toEqual([]);
  });

  test('OP_PARAMS names no op outside ALL_OP_IDS', () => {
    const known = new Set(ALL_OP_IDS);
    const extra = Object.keys(OP_PARAMS).filter((id) => !known.has(id));
    expect(extra).toEqual([]);
  });

  test('each registry entry declares exactly the OP_PARAMS names for its op', () => {
    for (const entry of OP_REGISTRY) {
      const declared = Object.keys(entry.humanDescriptions).sort();
      const table = [...(OP_PARAMS as Record<string, readonly string[]>)[entry.opId]].sort();
      expect({ op: entry.opId, declared }).toEqual({ op: entry.opId, declared: table });
    }
  });

  test('no op lists the same parameter twice', () => {
    for (const [op, names] of Object.entries(OP_PARAMS) as Array<[string, readonly string[]]>) {
      expect({ op, dupes: names.filter((n, i) => names.indexOf(n) !== i) }).toEqual({ op, dupes: [] });
    }
  });
});
