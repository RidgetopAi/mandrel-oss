/**
 * The decision gateway's record action keeps inbox `options` intact, whether the client sent
 * them as an array or as a JSON-encoded string (the lazy gateway envelope declares no type for
 * `options`, so a gateway client sends a string), while a legacy list of plain names still
 * becomes alternativesConsidered.
 *
 * Drives the shipped entry point (dispatchGateway, wrapped by bindTestCall so the call carries a
 * resolved-principal CallContext) against the run database and reads the stored
 * technical_decisions row back. Embeddings are mocked so the test is deterministic and offline.
 */
import { describe, test, expect, beforeAll, afterAll, vi } from 'vitest';
import { embedDim, zeroEmbedding } from './helpers/embedGeometry.js';

vi.mock('../services/embedding.js', () => ({
  embeddingService: {
    generateEmbedding: vi.fn(async () => ({
      embedding: zeroEmbedding(),
      dimensions: embedDim(),
      model: 'stub',
    })),
  },
}));

import { db } from '../config/database.js';
import { dispatchGateway as dispatchGatewayBare } from '../routes/gateway.js';
import { bindTestCall } from './helpers/gatewayDispatch.js';

const dispatchGateway = bindTestCall(dispatchGatewayBare);
const STAMP = Date.now();
const CONN = `decision-gw-options-conn-${STAMP}`;

const INBOX_OPTIONS = [
  { key: 'a', label: 'Option alpha', pros: ['fast', 'cheap'], cons: ['narrow'], recommended: true },
  { key: 'b', label: 'Option beta', pros: ['broad'], cons: ['slow', 'costly'], recommended: false },
];
const LEGACY_NAMES = ['plain-one', 'plain-two'];

let projectId: string;
const decisionIds: string[] = [];

const textOf = (resp: any): string => resp?.content?.map((c: any) => c.text).join('\n') ?? '';

async function record(extra: Record<string, unknown>): Promise<{ id: string; row: any }> {
  const resp = await dispatchGateway(
    'decision',
    {
      action: 'record',
      decisionType: 'architecture',
      title: `gateway options ${STAMP} ${decisionIds.length}`,
      description: 'd',
      rationale: 'r',
      impactLevel: 'medium',
      projectId,
      ...extra,
    },
    { connectionId: CONN }
  );
  expect(resp.isError, textOf(resp)).toBeFalsy();
  const id = (resp as any).structuredContent?.decision?.id;
  expect(id, textOf(resp)).toBeTruthy();
  decisionIds.push(id);
  const row = (await db.query('SELECT options, alternatives_considered FROM technical_decisions WHERE id = $1', [id])).rows[0];
  return { id, row };
}

beforeAll(async () => {
  const resp = await dispatchGateway(
    'project',
    { action: 'create', name: `decision-gw-options-${STAMP}`, description: 'decision gateway options' },
    { connectionId: CONN }
  );
  projectId = (resp as any).structuredContent.project.id;
});

afterAll(async () => {
  try {
    if (decisionIds.length) await db.query('DELETE FROM technical_decisions WHERE id = ANY($1::uuid[])', [decisionIds]);
    if (projectId) {
      await db.query('DELETE FROM technical_decisions WHERE project_id = $1', [projectId]);
      await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
    }
  } finally {
    await db.end();
  }
});

describe('decision gateway record: options', () => {
  const inbox = (options: unknown) => ({ answerStatus: 'open', question: 'Which option?', options });

  test.each([
    ['an array', () => INBOX_OPTIONS],
    ['a JSON string', () => JSON.stringify(INBOX_OPTIONS)],
  ])('inbox options sent as %s are stored intact as options', async (_label, make) => {
    const { row } = await record(inbox(make()));
    expect(row.options).toEqual(INBOX_OPTIONS);
    expect(row.alternatives_considered).toEqual([]);
  });

  test.each([
    ['an array', () => LEGACY_NAMES],
    ['a JSON string', () => JSON.stringify(LEGACY_NAMES)],
  ])('a legacy list of names sent as %s becomes alternativesConsidered', async (_label, make) => {
    const { row } = await record({ options: make() });
    expect(row.alternatives_considered).toEqual(LEGACY_NAMES.map((name) => ({ name, reasonRejected: 'Not selected' })));
    expect(row.options ?? []).toEqual([]);
  });
});
