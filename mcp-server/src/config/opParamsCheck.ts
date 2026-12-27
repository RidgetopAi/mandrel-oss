/**
 * The registry's declared-parameter check against OP_PARAMS (@mandrel/contracts).
 *
 * The Command backend reads OP_PARAMS instead of parsing the registry source, so a spec whose
 * `humanDescriptions` keys differ from it must fail at import, naming the op and the
 * difference. Kept out of opRegistry.ts, which may only shrink.
 */
import { OP_PARAMS, type OpId } from '@mandrel/contracts';

export function withCheckedParams<S extends { opId: OpId; humanDescriptions: Readonly<Record<string, string>> }>(
  spec: S,
): S {
  const { opId, humanDescriptions } = spec;
  const expected: readonly string[] = OP_PARAMS[opId];
  const actual = Object.keys(humanDescriptions);
  const missing = expected.filter((k) => !actual.includes(k));
  const extra = actual.filter((k) => !expected.includes(k));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      `opRegistry: humanDescriptions of op '${opId}' differ from OP_PARAMS (@mandrel/contracts): ` +
        `missing from the spec [${missing.join(', ')}], not in OP_PARAMS [${extra.join(', ')}]`,
    );
  }
  return spec;
}
