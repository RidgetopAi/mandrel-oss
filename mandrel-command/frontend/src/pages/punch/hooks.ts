/**
 * Punch List data hooks — every read/write rides the UNIFIED client (`api.tasks.*` /
 * `api.attachments.*`) through react-query. The board's task list is the SAME
 * task cache the Tasks screen uses (one `['tasks','list',…]` prefix, one invalidation set),
 * so a stage drag here and a status drag there never disagree. NO axios/generated clients here.
 */
import { queryKeys } from '../../lib/queryKeys';
import React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api';
import { useUpdateTask, type TaskUpdateInput } from '../tasks/hooks';
import { patchTaskListEntry, type TaskListCacheEntry, type TaskListSnapshot } from '../tasks/taskListCache';
import type { Task } from '../../types/task';
import type { TaskAttachment, AttachmentKind } from '../../types/attachment';
import { PUNCH_CONFIG, STAGES, BLOCKED_LANE } from './config';
import { TASKS_CONFIG } from '../tasks/config';
import { keepPreviousData } from '@tanstack/react-query';
import type { RequestScope } from '../tasks/hooks';
import { isPunch } from './stage';

export {
  useTaskColumnPage,
  useTask,
  useCreateTask,
  useUpdateTask,
  useResolveTaskSearch,
} from '../tasks/hooks';
export type { RequestScope, TaskColumnPage } from '../tasks/hooks';

const attachmentsKey = (taskId: string | null) => queryKeys.attachments.forTask(taskId);

/** GET /api/tasks/:id/attachments — lazy per task; `[]` is an honest empty. */
export function useAttachments(taskId: string | null) {
  return useQuery<TaskAttachment[]>({
    queryKey: attachmentsKey(taskId),
    queryFn: () => api.attachments.list(taskId as string),
    enabled: Boolean(taskId),
    staleTime: PUNCH_CONFIG.attachmentsStaleTimeMs,
  });
}

/**
 * The `before` thumbnail per card — ONE bulk read per board load (lane B's
 * `GET /api/attachments?taskIds=…`, chunked at 100 inside the domain method). Only tasks
 * carrying punch metadata are asked; a legacy task has no attachments to show. Returns a
 * map taskId → FIRST `before` attachment id (the route orders by taskId, createdAt), absent
 * when there is none. Pure over the response — `pickFirstBefore` — so it is testable alone.
 */
export function pickFirstBefore(rows: ReadonlyArray<TaskAttachment>): Record<string, string> {
  const map: Record<string, string> = {};
  for (const a of rows) {
    // Only an image can be a thumbnail — a text/json `before` would render as a broken glyph
    // on the card (Reviewer A); the gallery already tiles those by mime.
    if (a.kind === 'before' && a.mime.startsWith('image/') && !(a.taskId in map)) map[a.taskId] = a.id;
  }
  return map;
}

export function useBeforeThumbnails(tasks: Task[]): Record<string, string> {
  const ids = React.useMemo(() => tasks.filter(isPunch).map((t) => t.id).sort(), [tasks]);
  const q = useQuery<TaskAttachment[]>({
    queryKey: queryKeys.attachments.bulk(ids),
    queryFn: () => api.attachments.listForTasks(ids),
    enabled: ids.length > 0,
    staleTime: PUNCH_CONFIG.attachmentsStaleTimeMs,
  });
  return React.useMemo(() => pickFirstBefore(q.data ?? []), [q.data]);
}

/** POST /api/tasks/:id/attachments — one file. Refreshes that task's attachment list. */
export function useUploadAttachment() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ taskId, file, kind }: { taskId: string; file: File; kind?: AttachmentKind }) =>
      api.attachments.upload(taskId, file, kind),
    onSuccess: (_a, { taskId }) => {
      qc.invalidateQueries({ queryKey: attachmentsKey(taskId) });
      qc.invalidateQueries({ queryKey: queryKeys.attachments.bulkAll() });
    },
  });
}

/** DELETE /api/attachments/:id — refreshes the owning task's list. */
export function useDeleteAttachment() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id }: { id: string; taskId: string }) => api.attachments.remove(id),
    onSuccess: (_v, { taskId }) => {
      qc.invalidateQueries({ queryKey: attachmentsKey(taskId) });
      qc.invalidateQueries({ queryKey: queryKeys.attachments.bulkAll() });
    },
  });
}

export interface StageDrag {
  /** Apply a drop's updates optimistically; rolled back if the request fails. */
  move: (id: string, updates: TaskUpdateInput) => void;
  isError: boolean;
  error: unknown;
  reset: () => void;
}

/**
 * The board's drag write — the stage twin of `useBoardStatusDrag`. Optimistic on every
 * cached task list (the same task sits in several), snapshot-restored on failure so a
 * rejected move (a `PUNCH_INCOMPLETE` draft dragged to Ready) snaps back rather than
 * leaving the board claiming a stage the server refused. `onError` is exposed so the
 * board can open the card with the missing fields highlighted.
 */
export function useStageDrag(onError?: (err: unknown, id: string, updates: TaskUpdateInput) => void): StageDrag {
  const qc = useQueryClient();
  const update = useUpdateTask();

  const move = React.useCallback(
    (id: string, updates: TaskUpdateInput) => {
      qc.cancelQueries({ queryKey: queryKeys.tasks.lists() });
      const snapshot = qc.getQueriesData<TaskListCacheEntry>({
        queryKey: queryKeys.tasks.lists(),
      }) as TaskListSnapshot;
      qc.setQueriesData<TaskListCacheEntry>({ queryKey: queryKeys.tasks.lists() }, (entry) =>
        patchTaskListEntry(entry, id, (t) => ({ ...t, ...updates })),
      );
      update.mutate(
        { id, updates },
        {
          onError: (err) => {
            for (const [key, data] of snapshot) qc.setQueryData(key, data);
            onError?.(err, id, updates);
          },
        },
      );
    },
    [qc, update, onError],
  );

  return { move, isError: update.isError, error: update.error, reset: update.reset };
}


export interface PunchBoardTotal {
  /** The TRUE number of cards on the board: every column's uncapped `total`, summed. */
  total: number;
  isLoading: boolean;
  isError: boolean;
  error: unknown;
}

/**
 * The header's "N on the board" — the sum of the real `total`s (`COUNT(*) OVER()`, uncapped)
 * of the board's columns: the seven stage columns excluding blocked, plus the blocked lane.
 * TWO count reads through the existing `GET /api/tasks`, each `limit: countReadLimit` (only
 * `total` is used), with the SAME filters the column reads use and NEVER the attention
 * filter — the header is the whole board, not the filtered view. No whole-project list.
 */
export function usePunchBoardTotal(
  projectId: string | undefined,
  scope: RequestScope,
  enabled: boolean,
): PunchBoardTotal {
  const scoped = Boolean(projectId) && projectId !== 'all';
  const limit = PUNCH_CONFIG.countReadLimit;
  const stageFilter = STAGES.join(',');
  const read = (params: Record<string, unknown>) => async () => {
    const { total } = await api.tasks.list(
      { limit, ...(scoped ? { project_id: projectId } : {}), ...params },
      scope(),
    );
    return total;
  };
  const stageQ = useQuery<number>({
    queryKey: queryKeys.tasks.column(projectId, null, stageFilter, 'blocked', false, limit, 'count'),
    queryFn: read({ stage: stageFilter, exclude_status: 'blocked' }),
    enabled,
    staleTime: TASKS_CONFIG.staleTimeMs,
    placeholderData: keepPreviousData,
  });
  const blockedQ = useQuery<number>({
    queryKey: queryKeys.tasks.column(projectId, BLOCKED_LANE, null, null, false, limit, 'count'),
    queryFn: read({ status: BLOCKED_LANE }),
    enabled,
    staleTime: TASKS_CONFIG.staleTimeMs,
    placeholderData: keepPreviousData,
  });
  return {
    total: (stageQ.data ?? 0) + (blockedQ.data ?? 0),
    isLoading: stageQ.isLoading || blockedQ.isLoading,
    isError: stageQ.isError || blockedQ.isError,
    error: stageQ.error ?? blockedQ.error,
  };
}
