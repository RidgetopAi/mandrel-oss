/**
 * The eight embedding hooks ride `api.embedding` → `http.get`. For each hook this asserts
 * the request (path, query params, X-Project-ID header) against a committed table taken
 * from the generated `api/generated/services/EmbeddingsService.ts` for the same inputs, and
 * that the hook's `data` is the stubbed response body. A hook with no project sends nothing.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import { QueryClient, QueryClientProvider, type UseQueryResult } from '@tanstack/react-query';
import { http } from '../api/request';
import {
  useEmbeddingDatasets,
  useSimilarityMatrixQuery,
  useEmbeddingProjectionQuery,
  useEmbeddingClustersQuery,
  useEmbeddingMetricsQuery,
  useEmbeddingRelationshipsQuery,
  useEmbeddingKnowledgeGapsQuery,
  useEmbeddingUsagePatternsQuery,
} from './useEmbeddings';

const PROJECT = 'aaaaaaaa-1111-4111-8111-111111111111';
const DATASET = 'dddddddd-3333-4333-8333-333333333333';

interface Row {
  name: string;
  /** Path, query and header the generated EmbeddingsService sends for these inputs. */
  expected: { path: string; params: Record<string, unknown> | undefined };
  useRun: (projectId: string | undefined) => UseQueryResult<unknown>;
}

const TABLE: Row[] = [
  {
    name: 'useEmbeddingDatasets',
    expected: { path: '/embedding/list', params: undefined },
    useRun: (p) => useEmbeddingDatasets(p),
  },
  {
    name: 'useSimilarityMatrixQuery',
    expected: { path: '/embedding/similarity', params: { id: DATASET, rows: 40, cols: 30 } },
    useRun: (p) => useSimilarityMatrixQuery({ datasetId: DATASET, rows: 40, cols: 30, projectId: p }),
  },
  {
    name: 'useEmbeddingProjectionQuery',
    expected: { path: '/embedding/projection', params: { id: DATASET, algo: 'umap', n: 250 } },
    useRun: (p) =>
      useEmbeddingProjectionQuery({ datasetId: DATASET, algorithm: 'umap', sampleSize: 250, projectId: p }),
  },
  {
    name: 'useEmbeddingClustersQuery',
    expected: { path: '/embedding/cluster', params: { id: DATASET, k: 6 } },
    useRun: (p) => useEmbeddingClustersQuery({ datasetId: DATASET, clusterCount: 6, projectId: p }),
  },
  {
    name: 'useEmbeddingMetricsQuery',
    expected: { path: '/embedding/metrics', params: { id: DATASET } },
    useRun: (p) => useEmbeddingMetricsQuery({ datasetId: DATASET, projectId: p }),
  },
  {
    name: 'useEmbeddingRelationshipsQuery',
    expected: { path: '/embedding/relationships', params: undefined },
    useRun: (p) => useEmbeddingRelationshipsQuery(p),
  },
  {
    name: 'useEmbeddingKnowledgeGapsQuery',
    expected: { path: '/embedding/knowledge-gaps', params: undefined },
    useRun: (p) => useEmbeddingKnowledgeGapsQuery(p),
  },
  {
    name: 'useEmbeddingUsagePatternsQuery',
    expected: { path: '/embedding/usage', params: undefined },
    useRun: (p) => useEmbeddingUsagePatternsQuery(p),
  },
];

let container: HTMLDivElement;
let root: Root;
let getSpy: MockInstance<Parameters<typeof http.get>, Promise<unknown>>;

async function render(useRun: Row['useRun'], projectId: string | undefined) {
  const result: { current?: UseQueryResult<unknown> } = {};
  const Probe: React.FC = () => {
    result.current = useRun(projectId);
    return null;
  };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  container = document.createElement('div');
  document.body.appendChild(container);
  await act(async () => {
    root = createRoot(container);
    root.render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 4; i++) {
    // eslint-disable-next-line no-await-in-loop
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
  return result;
}

beforeEach(() => {
  getSpy = vi.spyOn(http, 'get') as unknown as typeof getSpy;
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  getSpy.mockRestore();
});

describe('embedding hooks ride api.embedding over http.get', () => {
  it.each(TABLE)('$name sends the generated service request and returns the body', async (row) => {
    const body = { marker: row.name, rows: [1, 2, 3] };
    getSpy.mockResolvedValue(body);

    const result = await render(row.useRun, PROJECT);

    expect(getSpy).toHaveBeenCalledTimes(1);
    const [path, config] = getSpy.mock.calls[0] as [string, { params?: unknown; headers?: Record<string, string> }];
    expect(path).toBe(row.expected.path);
    expect(config.params).toEqual(row.expected.params);
    expect(config.headers).toEqual({ 'X-Project-ID': PROJECT });
    expect(result.current?.data).toEqual(body);
  });

  it.each(TABLE)('$name with no projectId sends no request', async (row) => {
    getSpy.mockResolvedValue({});
    const result = await render(row.useRun, undefined);
    expect(getSpy).not.toHaveBeenCalled();
    expect(result.current?.data).toBeUndefined();
  });
});
