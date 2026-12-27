import type { SessionEntity } from '../api/generated';

export interface Session extends SessionEntity {
  // SessionEntity now has all the fields we need, but we can add overrides if needed

  // Git integration (not in SessionEntity)
  active_branch?: string;
  working_commit_sha?: string;
}

/**
 * One loop-written handoff/event on an agent's session (mcp-server `session({action:'activity'})`,
 * an earlier task; read model: Command backend services/sessionLoopActivity.ts).
 */
export interface LoopActivity {
  id: number;
  session_id: string;
  kind: string;
  occurred_at: string;
  detail: string | null;
  /** The punch (task) this event concerns, with its title resolved server-side. */
  task_id: string | null;
  task_title: string | null;
  /** The actor the event was recorded FOR (a picker writing on a worker's behalf). */
  on_behalf_of: string | null;
  /** The actor that wrote the row. */
  recorded_by: string | null;
  /** The declared link to ANOTHER session (migration 116), with a displayable ref. */
  to_session_id: string | null;
  to_session: { id: string; title: string | null; actor: string | null; display_id: string | null } | null;
}

export interface SessionDetail extends Session {
  /** Loop handoffs/events, newest first. Absent on an older backend. */
  loop_activities?: LoopActivity[];
  session_id?: string;  // Backend returns session_id instead of id
  start_time?: string;  // Backend also uses start_time
  end_time?: string;    // Backend also uses end_time
  contexts?: Array<{
    id: string;
    // The Command backend serialises `context_type`; older shapes used `type`.
    context_type?: string;
    type?: string;
    content: string;
    created_at: string;
    tags?: string[];
  }>;
  duration?: number;
  metadata?: Record<string, unknown>;

  // Detail activity contract served by GET /api/sessions/:id (SessionDetailService).
  // The list read model omits these; the detail endpoint fills them in.
  decisions_created?: number;
  tasks_completed?: number;
  tasks_updated?: number;
  decisions?: Array<{
    id: string;
    decision_type?: string;
    title: string;
    description?: string;
    status?: string;
    impact_level?: string;
    created_at: string;
  }>;
  tasks?: Array<{
    id: string;
    title: string;
    type?: string;
    status?: string;
    priority?: string;
    created_at: string;
    completed_at?: string;
  }>;
  linked_commits?: Array<{
    id: string;
    commit_sha: string;
    short_sha: string;
    message: string;
    author_name?: string;
    author_email?: string;
    author_date: string;
    confidence_score?: number;
    link_type?: string;
    author_match?: boolean;
  }>;
  commits_contributed?: number;
  git_correlation_confidence?: number;
}

export interface SessionFile {
  id: string;
  session_id: string;
  file_path: string;
  lines_added: number;
  lines_deleted: number;
  source: 'tool' | 'git' | 'manual';
  first_modified_at: string;
  last_modified_at: string;
}
