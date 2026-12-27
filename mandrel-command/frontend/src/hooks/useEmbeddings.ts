import { queryKeys } from '../lib/queryKeys';
import { useQuery, type UseQueryOptions } from '@tanstack/react-query';
import { api } from '../api';
import type {
  EmbeddingClusterResult,
  EmbeddingDataset,
  EmbeddingProjection,
  EmbeddingQualityMetrics,
  EmbeddingSimilarityMatrix,
  EmbeddingProjectRelationships,
  EmbeddingKnowledgeGaps,
  EmbeddingUsagePatterns,
} from '../api/generated';

const embeddingsQueryKeys = queryKeys.embeddings;

type QueryOptions<T> = Partial<UseQueryOptions<T>>;

export const useEmbeddingDatasets = (
  projectId: string | undefined,
  options?: QueryOptions<EmbeddingDataset[]>
) => {
  const { enabled, ...rest } = options ?? {};

  return useQuery({
    queryKey: embeddingsQueryKeys.datasets(projectId),
    queryFn: () => api.embedding.list(projectId),
    enabled: Boolean(projectId) && (enabled ?? true),
    staleTime: 5 * 60 * 1000,
    ...rest,
  });
};

export const useSimilarityMatrixQuery = (
  params: {
    datasetId: string | undefined;
    rows: number;
    cols: number;
    projectId?: string;
  },
  options?: QueryOptions<EmbeddingSimilarityMatrix>
) => {
  const { datasetId, rows, cols, projectId } = params;
  const { enabled, ...rest } = options ?? {};

  return useQuery({
    queryKey: embeddingsQueryKeys.similarity(datasetId, rows, cols, projectId),
    queryFn: () => {
      if (!datasetId) {
        throw new Error('Dataset ID is required for similarity matrix queries.');
      }
      if (!projectId) {
        throw new Error('Project context is required for similarity matrix queries.');
      }
      return api.embedding.similarity(datasetId, rows, cols, projectId);
    },
    enabled: Boolean(datasetId && projectId) && (enabled ?? true),
    ...rest,
  });
};

export const useEmbeddingProjectionQuery = (
  params: {
    datasetId: string | undefined;
    algorithm: string;
    sampleSize: number;
    projectId?: string;
  },
  options?: QueryOptions<EmbeddingProjection>
) => {
  const { datasetId, algorithm, sampleSize, projectId } = params;
  const { enabled, ...rest } = options ?? {};

  return useQuery({
    queryKey: embeddingsQueryKeys.projection(datasetId, algorithm, sampleSize, projectId),
    queryFn: () => {
      if (!datasetId) {
        throw new Error('Dataset ID is required for embedding projection.');
      }
      if (!projectId) {
        throw new Error('Project context is required for embedding projection.');
      }
      return api.embedding.projection(datasetId, algorithm, sampleSize, projectId);
    },
    enabled: Boolean(datasetId && projectId) && (enabled ?? true),
    ...rest,
  });
};

export const useEmbeddingClustersQuery = (
  params: { datasetId: string | undefined; clusterCount: number; projectId?: string },
  options?: QueryOptions<EmbeddingClusterResult>
) => {
  const { datasetId, clusterCount, projectId } = params;
  const { enabled, ...rest } = options ?? {};

  return useQuery({
    queryKey: embeddingsQueryKeys.clusters(datasetId, clusterCount, projectId),
    queryFn: () => {
      if (!datasetId) {
        throw new Error('Dataset ID is required for embedding clusters.');
      }
      if (!projectId) {
        throw new Error('Project context is required for embedding clusters.');
      }
      return api.embedding.cluster(datasetId, clusterCount, projectId);
    },
    enabled: Boolean(datasetId && projectId) && (enabled ?? true),
    ...rest,
  });
};

export const useEmbeddingMetricsQuery = (
  params: { datasetId: string | undefined; projectId?: string },
  options?: QueryOptions<EmbeddingQualityMetrics>
) => {
  const { datasetId, projectId } = params;
  const { enabled, ...rest } = options ?? {};

  return useQuery({
    queryKey: embeddingsQueryKeys.metrics(datasetId, projectId),
    queryFn: () => {
      if (!datasetId) {
        throw new Error('Dataset ID is required for embedding metrics.');
      }
      if (!projectId) {
        throw new Error('Project context is required for embedding metrics.');
      }
      return api.embedding.metrics(datasetId, projectId);
    },
    enabled: Boolean(datasetId && projectId) && (enabled ?? true),
    ...rest,
  });
};

export const useEmbeddingRelationshipsQuery = (
  projectId: string | undefined,
  options?: QueryOptions<EmbeddingProjectRelationships>
) => {
  const { enabled, ...rest } = options ?? {};

  return useQuery({
    queryKey: embeddingsQueryKeys.relationships(projectId),
    queryFn: () => {
      if (!projectId) {
        throw new Error('Project context is required for relationship analytics.');
      }
      return api.embedding.relationships(projectId);
    },
    enabled: Boolean(projectId) && (enabled ?? true),
    staleTime: 5 * 60 * 1000,
    ...rest,
  });
};

export const useEmbeddingKnowledgeGapsQuery = (
  projectId: string | undefined,
  options?: QueryOptions<EmbeddingKnowledgeGaps>
) => {
  const { enabled, ...rest } = options ?? {};

  return useQuery({
    queryKey: embeddingsQueryKeys.knowledge(projectId),
    queryFn: () => {
      if (!projectId) {
        throw new Error('Project context is required for knowledge gap analytics.');
      }
      return api.embedding.knowledgeGaps(projectId);
    },
    enabled: Boolean(projectId) && (enabled ?? true),
    staleTime: 5 * 60 * 1000,
    ...rest,
  });
};

export const useEmbeddingUsagePatternsQuery = (
  projectId: string | undefined,
  options?: QueryOptions<EmbeddingUsagePatterns>
) => {
  const { enabled, ...rest } = options ?? {};

  return useQuery({
    queryKey: embeddingsQueryKeys.usage(projectId),
    queryFn: () => {
      if (!projectId) {
        throw new Error('Project context is required for usage analytics.');
      }
      return api.embedding.usage(projectId);
    },
    enabled: Boolean(projectId) && (enabled ?? true),
    staleTime: 5 * 60 * 1000,
    ...rest,
  });
};
