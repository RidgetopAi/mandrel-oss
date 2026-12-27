/**
 * TYPE-LEVEL PROBE (checked by `npm run type-check`; never executed).
 *
 * `execute`'s context must carry a BRANDED CallContext in `call`. Each `@ts-expect-error`
 * line below must be a real type error: if the signature ever loosens (an optional `call`,
 * `call: CallContext | undefined`, a structural CallContext) the directive becomes unused and
 * the type-check fails (TS2578). The last line is the control: a real CallContext compiles.
 */
import { execute } from '../../routes/execute.js';
import { testCallContext } from '../helpers/testCallContext.js';

export async function probe(): Promise<void> {
  // @ts-expect-error — a context with no `call`
  await execute('mandrel_ping', {}, { connectionId: 'c' });

  // @ts-expect-error — `call: undefined`
  await execute('mandrel_ping', {}, { call: undefined });

  await execute('mandrel_ping', {}, {
    // @ts-expect-error — a plain object literal shaped like a CallContext (no brand)
    call: {
      requestId: 'r',
      entry: 'flat',
      principal: { status: 'unknown', reason: 'x' },
      delegatedBy: undefined,
      delegationRefusal: null,
      credential: { kind: 'static', tokenRole: null },
      actor: 'a',
      connectionKey: null,
      connectionKind: null,
      declared: {},
      scope: { current: null },
    },
  });

  // control: a CallContext built through fromTransport is accepted.
  await execute('mandrel_ping', {}, { call: testCallContext() });
}
