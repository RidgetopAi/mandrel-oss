/**
 * op_events settings (W3.2 punch 6). Constants only: this module reads no env.
 */

/**
 * Name of the transaction-scoped advisory lock `opEventsRepo.append` takes. The lock key is
 * derived from this name in SQL (`hashtextextended($1, 0)`) — the same form migrate.ts uses for
 * its own lock, with a different name — so no magic number needs coordinating.
 *
 * WHY: `seq` is assigned at INSERT, not at COMMIT. Two concurrent writers can commit out of seq
 * order, and a reader polling `seq > cursor` would skip a row forever. Holding this lock from the
 * append until COMMIT makes seq order equal commit order.
 */
export const OP_EVENTS_COMMIT_ORDER_LOCK_NAME = 'mandrel:op_events:commit-order';
