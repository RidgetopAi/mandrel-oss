/**
 * `report` CONTEXT TYPE — a report is a context record of type `report`. Stores one through
 * the real express /mcp/tools surface (context_store), then reads it back by id
 * (context_search by id) and from the row itself, against the disposable migrated DB. Fails with the
 * validator's unknown-type rejection if `report` leaves CONTEXT_TYPES, and on the DB CHECK
 * insert if migration 136 does not admit it. Embeddings are stubbed.
 */


import { describe, test, expect, beforeAll, afterAll, vi } from 'vitest';
import { embedDim, patternEmbedding } from './helpers/embedGeometry.js';
import type * as http from 'http';
import type express from 'express';

vi.unmock('crypto');
vi.unmock('node:crypto');

vi.mock('../services/embedding.js', () => ({
  embeddingService: {
    generateEmbedding: vi.fn(async () => ({
      embedding: patternEmbedding(),
      dimensions: embedDim(),
      model: 'stub-local',
    })),
  },
}));

import { db } from '../config/database.js';
import MandrelMcpServer from '../server/MandrelMcpServer.js';
import { CONTEXT_TYPES } from '../config/contextTypes.js';

const STAMP = Date.now();
const CONN = `reporttype-conn-${STAMP}`;
const PROJ_NAME = `reporttype-P-${STAMP}`;

let projectId: string;
let server: MandrelMcpServer;
let listener: http.Server;
let baseUrl: string;

interface ToolPost {
  status: number;
  body: { success: boolean; result?: any; error?: string };
}

async function postTool(toolName: string, args: Record<string, unknown>): Promise<ToolPost> {
  const res = await fetch(`${baseUrl}/mcp/tools/${toolName}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Connection-ID': CONN },
    body: JSON.stringify({ arguments: args }),
  });
  const body = (await res.json()) as ToolPost['body'];
  return { status: res.status, body };
}

function parseContextId(resp: ToolPost): string {
  const text: string = resp.body?.result?.content?.[0]?.text ?? '';
  const m = text.match(/ID:\s*([0-9a-f-]{36})/i);
  if (!m) throw new Error(`Could not parse context id from response: ${JSON.stringify(resp).slice(0, 300)}`);
  return m[1];
}

describe('context type `report`', () => {
  beforeAll(async () => {
    server = new MandrelMcpServer();
    const app = (server as any).healthServer.app as express.Application;
    listener = await new Promise<http.Server>((resolve) => {
      const l = app.listen(0, () => resolve(l));
    });
    const addr = listener.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
    projectId = (await db.query(
      `INSERT INTO projects (name, description) VALUES ($1, 'report context type contract') RETURNING id`,
      [PROJ_NAME]
    )).rows[0].id;
    const sw = await postTool('project_switch', { project: projectId });
    expect(sw.body.success).toBe(true);
  }, 60000);

  afterAll(async () => {
    try {
      if (projectId) {
        await db.query('DELETE FROM contexts WHERE project_id = $1', [projectId]);
        await db.query('DELETE FROM sessions WHERE project_id = $1', [projectId]);
        await db.query('DELETE FROM projects WHERE id = $1', [projectId]);
      }
    } catch { /* ignore */ }
    await new Promise<void>((resolve) => listener?.close(() => resolve()));
    await db.end();
  });

  test('`report` is the last of the 12 declared types', () => {
    expect(CONTEXT_TYPES).toHaveLength(12);
    expect(CONTEXT_TYPES[CONTEXT_TYPES.length - 1]).toBe('report');
  });

  test('a report stores through context_store and reads back by id with contextType report', async () => {
    const marker = `report-roundtrip-${STAMP}`;
    const resp = await postTool('context_store', {
      content: `A report body ${marker} describing findings in enough words to be stored.`,
      type: 'report',
      tags: ['reporttype-contract'],
    });
    expect(resp.status).toBe(200);
    expect(resp.body.success).toBe(true);
    const ctxId = parseContextId(resp);

    const row = await db.query('SELECT context_type FROM contexts WHERE id = $1', [ctxId]);
    expect(row.rows[0]?.context_type).toBe('report');

    const got = await postTool('context_search', { id: ctxId });
    expect(got.body.success).toBe(true);
    const text: string = got.body?.result?.content?.[0]?.text ?? '';
    expect(text).toContain(marker);
    expect(text.toLowerCase()).toContain('report');
  });

  test('the DB CHECK constraint itself admits report (raw INSERT)', async () => {
    const ok = await db.query(
      `INSERT INTO contexts (project_id, context_type, content) VALUES ($1, 'report', 'constraint probe') RETURNING context_type`,
      [projectId]
    );
    expect(ok.rows[0].context_type).toBe('report');
  });
});
