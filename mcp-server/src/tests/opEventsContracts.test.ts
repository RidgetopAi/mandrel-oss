/**
 * The op-event vocabulary and strict row schema in @mandrel/contracts. The lists and
 * the literal row are written out here on purpose: the test must fail if the shared
 * declaration moves, not follow it.
 */
import { describe, it, expect } from 'vitest';
import {
  OP_EVENT_EFFECTS,
  OP_EVENT_OUTCOMES,
  OP_EVENT_TARGET_TYPES,
  OP_EVENT_SCHEMA_VERSION,
  OP_EVENT_DATA_MAX_STRING,
  opEventRowSchema,
} from '@mandrel/contracts';

const ROW = {
  seq: '42',
  event_id: '6a1cf00d-0278-4c44-9e01-9e56a374c48c',
  occurred_at: '2026-12-01T10:00:00.000Z',
  op_id: 'context.store',
  effect: 'write',
  outcome: 'ok',
  project_id: '6a1cf00d-0278-4c44-9e01-9e56a374c48c',
  target_type: 'context',
  target_id: '88e3332b-35b3-498d-9d4e-e8552cdaa7f8',
  principal_id: null,
  delegated_by: null,
  credential_kind: 'token',
  credential_id: 'cred-1',
  actor: 'agent-1',
  connection_key: 'conn-1',
  session_id: 'sess-1',
  request_id: 'req-1',
  entry: 'mcp',
  data: { contextType: 'note', tagCount: 2 },
  schema_version: 1,
};

describe('op-event vocabulary', () => {
  it('declares the lists', () => {
    expect([...OP_EVENT_EFFECTS]).toEqual(['write', 'scope-switch', 'security']);
    expect([...OP_EVENT_OUTCOMES]).toEqual(['ok', 'denied']);
    expect(OP_EVENT_TARGET_TYPES).toContain('context');
    expect(OP_EVENT_SCHEMA_VERSION).toBe(1);
    expect(OP_EVENT_DATA_MAX_STRING).toBe(200);
  });
});

describe('opEventRowSchema', () => {
  it('accepts the literal row', () => {
    expect(opEventRowSchema.safeParse(ROW).success).toBe(true);
  });
  it('accepts a Date occurred_at', () => {
    expect(opEventRowSchema.safeParse({ ...ROW, occurred_at: new Date() }).success).toBe(true);
  });
  it.each<[string, Record<string, unknown>]>([
    ['effect delete', { ...ROW, effect: 'delete' }],
    ['outcome error', { ...ROW, outcome: 'error' }],
    ['schema_version 2', { ...ROW, schema_version: 2 }],
    ['extra top-level key content', { ...ROW, content: 'secret body' }],
    ['nested object in data', { ...ROW, data: { a: { b: 1 } } }],
    [
      'data string one over the cap',
      { ...ROW, data: { a: 'x'.repeat(OP_EVENT_DATA_MAX_STRING + 1) } },
    ],
  ])('rejects %s', (_name, row) => {
    expect(opEventRowSchema.safeParse(row).success).toBe(false);
  });
  it('accepts a data string exactly at the cap', () => {
    const data = { a: 'x'.repeat(OP_EVENT_DATA_MAX_STRING) };
    expect(opEventRowSchema.safeParse({ ...ROW, data }).success).toBe(true);
  });
});
