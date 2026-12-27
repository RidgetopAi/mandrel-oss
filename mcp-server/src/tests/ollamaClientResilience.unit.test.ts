/**
 * OLLAMA EMBED CLIENT: request timeout, keep_alive, bounded concurrency.
 *
 * Drives the shipped generateOllamaEmbedding against a real local HTTP server standing in for
 * Ollama (only the daemon is fake). Config is read from env before the modules load.
 *   1. a server that never answers → fails within the timeout (+ margin) with a TIMEOUT
 *      EmbeddingError, which is what context_store's embed-failure catch already handles;
 *   2. every request body carries keep_alive with the configured value;
 *   3. cap N, 3N embeds at a slow server → at most N in flight, all 3N complete.
 */
import { vi, describe, test, expect, beforeAll, afterAll } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const CAP = 2;
const TIMEOUT_MS = 300;
// The slow fake's answer delay is a small fraction of the client timeout, so a loaded full suite
// (event-loop stalls of 100s of ms) cannot push a healthy slow answer past the timeout.
const SLOW_ANSWER_MS = TIMEOUT_MS / 6;
const KEEP_ALIVE = '17m';

const fake = vi.hoisted(() => ({
  mode: 'hang' as 'hang' | 'slow',
  bodies: [] as any[],
  inFlight: 0,
  maxInFlight: 0,
  sockets: new Set<any>(),
}));

let server: http.Server;
let gen: typeof import('../services/embedding/ollamaModel.js').generateOllamaEmbedding;
let types: typeof import('../services/embedding/types.js');
const retry = { maxRetries: 0, baseDelay: 1, maxDelay: 1, backoffMultiplier: 1 };

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      fake.bodies.push(JSON.parse(raw));
      if (fake.mode === 'hang') return; // never answers
      fake.inFlight++;
      fake.maxInFlight = Math.max(fake.maxInFlight, fake.inFlight);
      setTimeout(() => {
        fake.inFlight--;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ embedding: [0.1, 0.2, 0.3] }));
      }, SLOW_ANSWER_MS);
    });
  });
  server.on('connection', (s) => fake.sockets.add(s));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  process.env.MANDREL_OLLAMA_ENDPOINT = `http://127.0.0.1:${port}`;
  process.env.MANDREL_OLLAMA_REQUEST_TIMEOUT_MS = String(TIMEOUT_MS);
  process.env.MANDREL_OLLAMA_KEEP_ALIVE = KEEP_ALIVE;
  process.env.MANDREL_OLLAMA_MAX_CONCURRENT = String(CAP);
  vi.resetModules();
  gen = (await import('../services/embedding/ollamaModel.js')).generateOllamaEmbedding;
  types = await import('../services/embedding/types.js');
});

afterAll(async () => {
  for (const s of fake.sockets) s.destroy();
  await new Promise((r) => server.close(r));
  for (const k of ['ENDPOINT', 'REQUEST_TIMEOUT_MS', 'KEEP_ALIVE', 'MAX_CONCURRENT']) delete process.env[`MANDREL_OLLAMA_${k}`];
});

describe('ollama embed client resilience', () => {
  test('(1) a server that never answers fails within the timeout with a named TIMEOUT error', async () => {
    fake.mode = 'hang';
    const t0 = Date.now();
    const err = await gen('x', 'm', retry).then(() => null, (e) => e);
    const elapsed = Date.now() - t0;
    expect(err).toBeInstanceOf(types.EmbeddingError);
    expect(err.type).toBe(types.EmbeddingErrorType.TIMEOUT);
    expect(err.message).toMatch(/timed out after 300ms/);
    expect(elapsed).toBeGreaterThanOrEqual(TIMEOUT_MS - 20);
    expect(elapsed).toBeLessThan(TIMEOUT_MS + 700);
  });

  test('(2) every request body carries keep_alive with the configured value', async () => {
    fake.mode = 'slow';
    fake.bodies.length = 0;
    await Promise.all([gen('a', 'm', retry), gen('b', 'm', retry)]);
    expect(fake.bodies.length).toBe(2);
    for (const b of fake.bodies) expect(b.keep_alive).toBe(KEEP_ALIVE);
  });

  test('(3) cap N, 3N embeds: at most N in flight, all 3N complete', async () => {
    fake.mode = 'slow';
    fake.inFlight = 0;
    fake.maxInFlight = 0;
    const results = await Promise.all(Array.from({ length: 3 * CAP }, (_, i) => gen(`t${i}`, 'm', retry)));
    expect(results).toHaveLength(3 * CAP);
    for (const r of results) expect(r.dimensions).toBe(3);
    expect(fake.maxInFlight).toBe(CAP);
  });
});
