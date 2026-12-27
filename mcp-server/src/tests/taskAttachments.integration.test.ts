/**
 * Task attachments through the BlobStore port, against the RUN database (op_events exists, and
 * task_attachments is the real migrated table with its CHECK constraints). No production test
 * seam: the failure cases inject a BlobStore through the service's own `store` parameter.
 *
 * Needs DATABASE_NAME/USER/PASSWORD (+HOST/PORT) or ATTACH_DB_*; no default (helpers/scratchTestDb.ts).
 */
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { vi } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { requireScratchDb } from './helpers/scratchTestDb.js';
import type { BlobStore } from '../infra/blob/index.js';
import type { UnitOfWorkWho } from '../infra/db/unitOfWork.js';

const DB = requireScratchDb('ATTACH');
const MAX = 5 * 1024 * 1024; // pinned independently of the config constant under test
const who: UnitOfWorkWho = {
  principalId: null, delegatedBy: null, credentialKind: null, credentialId: null,
  actor: 'attach-test', connectionKey: null, sessionId: null, requestId: null, entry: null,
};

let appDb: typeof import('../config/database.js');
let svc: typeof import('../services/taskAttachments.js');
let cfg: typeof import('../config/taskAttachmentConfig.js');
let projectId: string;
let otherProjectId: string;
let taskId: string;

const b64 = (b: Buffer) => b.toString('base64');
const count = async (sql: string, p: unknown[]) => Number((await appDb.db.query(sql, p)).rows[0].n);
const attachmentRows = (tid: string) => count('SELECT count(*) AS n FROM task_attachments WHERE task_id = $1', [tid]);
const eventRows = (op: string, pid: string) =>
  count('SELECT count(*) AS n FROM op_events WHERE op_id = $1 AND project_id = $2', [op, pid]);

beforeAll(async () => {
  vi.stubEnv('DATABASE_NAME', DB.name);
  vi.stubEnv('DATABASE_USER', DB.user);
  vi.stubEnv('DATABASE_PASSWORD', DB.password);
  vi.stubEnv('DATABASE_HOST', DB.host);
  vi.stubEnv('DATABASE_PORT', DB.port);
  appDb = await import('../config/database.js');
  svc = await import('../services/taskAttachments.js');
  cfg = await import('../config/taskAttachmentConfig.js');
  projectId = randomUUID();
  otherProjectId = randomUUID();
  taskId = randomUUID();
  for (const id of [projectId, otherProjectId]) {
    await appDb.db.query('INSERT INTO projects (id, name) VALUES ($1, $2)', [id, `attach-${id}`]);
  }
  await appDb.db.query(
    `INSERT INTO tasks (id, project_id, title, type, status, priority) VALUES ($1, $2, 'attach host', 'general', 'todo', 'medium')`,
    [taskId, projectId]
  );
});

afterAll(async () => {
  try {
    await appDb.db.query('DELETE FROM op_events WHERE project_id = ANY($1::uuid[])', [[projectId, otherProjectId]]);
    await appDb.db.query('DELETE FROM task_attachments WHERE project_id = ANY($1::uuid[])', [[projectId, otherProjectId]]);
    await appDb.db.query('DELETE FROM tasks WHERE project_id = ANY($1::uuid[])', [[projectId, otherProjectId]]);
    await appDb.db.query('DELETE FROM projects WHERE id = ANY($1::uuid[])', [[projectId, otherProjectId]]);
    await appDb.db.end();
  } finally {
    vi.unstubAllEnvs();
  }
});

const put = (bytes: Buffer, extra: Partial<Parameters<typeof svc.putAttachment>[0]> = {}, store?: BlobStore) =>
  svc.putAttachment(
    { taskId, projectId, kind: 'evidence', filename: 'note.txt', mime: 'text/plain', bytes: b64(bytes), createdBy: 'attach-test', ...extra },
    who,
    store
  );

describe('the cap is the column', () => {
  test('ATTACHMENT_MAX_BYTES equals the byte_size CHECK the table enforces', async () => {
    const def = (await appDb.db.query(
      `SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'task_attachments_byte_size_check'`
    )).rows[0].d as string;
    expect(def).toContain(String(MAX));
    expect(cfg.ATTACHMENT_MAX_BYTES).toBe(MAX);
  });
});

describe('attachment_put', () => {
  test('writes exactly one task_attachments row and exactly one op_events row, and the bytes round-trip', async () => {
    const before = await eventRows('attachment_put', projectId);
    const meta = await put(Buffer.from([0x41]));
    expect(await attachmentRows(taskId)).toBe(1);
    expect(await eventRows('attachment_put', projectId)).toBe(before + 1);
    const ev = (await appDb.db.query(
      `SELECT effect, outcome, target_type, target_id, data FROM op_events WHERE op_id = 'attachment_put' AND project_id = $1 ORDER BY seq DESC LIMIT 1`,
      [projectId]
    )).rows[0];
    expect(ev).toMatchObject({ effect: 'write', outcome: 'ok', target_type: 'task', target_id: taskId });
    expect(ev.data).toMatchObject({ attachment_id: meta.id, byte_size: 1 });
    expect(JSON.stringify(ev.data)).not.toContain('note.txt'); // ids and labels, never content
    const got = await svc.getAttachment(meta.id, projectId);
    expect(got?.data.equals(Buffer.from([0x41]))).toBe(true);
    expect(got).toMatchObject({ byteSize: 1, kind: 'evidence', createdBy: 'attach-test', mime: 'text/plain' });
  });

  test('a 5 MiB file is stored and read back byte-identical; 5 MiB + 1 is refused with nothing written', async () => {
    const tid = randomUUID();
    await appDb.db.query(`INSERT INTO tasks (id, project_id, title, type, status, priority) VALUES ($1,$2,'big','general','todo','medium')`, [tid, projectId]);
    const big = randomBytes(MAX);
    const meta = await svc.putAttachment(
      { taskId: tid, projectId, kind: 'before', filename: 'big.txt', mime: 'text/plain', bytes: b64(big), createdBy: null }, who);
    expect(meta.byteSize).toBe(MAX);
    expect((await svc.getAttachment(meta.id, projectId))?.data.equals(big)).toBe(true);

    const events = await eventRows('attachment_put', projectId);
    const over = randomBytes(MAX + 1);
    await expect(
      svc.putAttachment({ taskId: tid, projectId, kind: 'before', filename: 'o.txt', mime: 'text/plain', bytes: b64(over), createdBy: null }, who)
    ).rejects.toMatchObject({ code: 'ATTACHMENT_TOO_LARGE' });
    expect(await attachmentRows(tid)).toBe(1);
    expect(await eventRows('attachment_put', projectId)).toBe(events);
  });

  test('a BlobStore.put failure leaves neither the row nor the event', async () => {
    const tid = randomUUID();
    await appDb.db.query(`INSERT INTO tasks (id, project_id, title, type, status, priority) VALUES ($1,$2,'fail','general','todo','medium')`, [tid, projectId]);
    const events = await eventRows('attachment_put', projectId);
    let sawHandleRow = false;
    const failing: BlobStore = {
      async put(tx, ref) {
        // The metadata row is visible on the unit's own handle (same transaction) ...
        sawHandleRow = (await tx.query('SELECT 1 FROM task_attachments WHERE id = $1', [ref.attachmentId])).rowCount === 1;
        throw new Error('forced blob put failure');
      },
      get: async () => null,
      delete: async () => undefined,
    };
    await expect(
      svc.putAttachment({ taskId: tid, projectId, kind: 'before', filename: 'f.txt', mime: 'text/plain', bytes: b64(Buffer.from('x')), createdBy: null }, who, failing)
    ).rejects.toThrow('forced blob put failure');
    expect(sawHandleRow).toBe(true);
    // ... and rolled back with the failure.
    expect(await attachmentRows(tid)).toBe(0);
    expect(await eventRows('attachment_put', projectId)).toBe(events);
  });

  test('the bytes are written through the unit-of-work handle, not the pool', async () => {
    let tx: unknown;
    const spy: BlobStore = {
      async put(t, ref, bytes) { tx = t; return (await import('../infra/db/inRowBlobStore.js')).createInRowBlobStore(appDb.db).put(t, ref, bytes); },
      get: async () => null,
      delete: async () => undefined,
    };
    await put(Buffer.from('via handle'), {}, spy);
    expect(tx).toBeDefined();
    expect(tx).not.toBe(appDb.db);
  });

  test('a task outside the named project is refused and writes nothing', async () => {
    const before = await attachmentRows(taskId);
    await expect(put(Buffer.from('x'), { projectId: otherProjectId })).rejects.toMatchObject({ code: 'ATTACHMENT_TASK_NOT_FOUND' });
    expect(await attachmentRows(taskId)).toBe(before);
  });

  test('declared image mime is sniffed: mismatch is stored as the detected type, non-image bytes are refused', async () => {
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const meta = await put(png, { mime: 'image/jpeg', filename: 'p.png' });
    expect(meta.mime).toBe('image/png');
    await expect(put(Buffer.from('not an image'), { mime: 'image/png' })).rejects.toMatchObject({ code: 'ATTACHMENT_TYPE_REJECTED' });
    await expect(put(Buffer.from('x'), { mime: 'application/zip' })).rejects.toMatchObject({ code: 'ATTACHMENT_TYPE_REJECTED' });
  });
});

describe('attachment_get / attachment_delete', () => {
  test('get of an unknown id is null', async () => {
    expect(await svc.getAttachment(randomUUID(), undefined)).toBeNull();
  });

  test('delete removes the row and its bytes with one event; an unknown id is refused with no event', async () => {
    const meta = await put(Buffer.from('to delete'));
    const events = await eventRows('attachment_delete', projectId);
    const removed = await svc.deleteAttachment(meta.id, projectId, who);
    expect(removed.id).toBe(meta.id);
    expect(await count('SELECT count(*) AS n FROM task_attachments WHERE id = $1', [meta.id])).toBe(0);
    expect(await eventRows('attachment_delete', projectId)).toBe(events + 1);
    await expect(svc.deleteAttachment(meta.id, projectId, who)).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' });
    expect(await eventRows('attachment_delete', projectId)).toBe(events + 1);
  });

  test('another project cannot read or delete it', async () => {
    const meta = await put(Buffer.from('scoped'));
    expect(await svc.getAttachment(meta.id, otherProjectId)).toBeNull();
    await expect(svc.deleteAttachment(meta.id, otherProjectId, who)).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' });
    expect(await svc.getAttachment(meta.id, projectId)).not.toBeNull();
  });
});
