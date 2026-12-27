import type { SseEntity } from '@mandrel/contracts';

/** The entities a trigger frame can be about — the contracts list, not a copy of it. */
export type AidisEntity = SseEntity;

export interface AidisDbEvent {
  entity: AidisEntity;
  action: 'insert' | 'update' | 'delete';
  id: string;
  projectId?: string;
  at: string;
}
