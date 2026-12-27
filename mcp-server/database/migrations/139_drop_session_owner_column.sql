-- =============================================================================
-- 139_drop_session_owner_column.sql
-- =============================================================================
-- Drops sessions.user_id (identity design 3.6: no reader or writer remains; every instance holds 0
-- rows with it set). The FK sessions_user_id_fkey and the partial index idx_sessions_user_id go
-- with the column. 'user_id' also leaves public.sessions_notify_meaningful_columns().
-- GUARD: RAISEs EXCEPTION, changing nothing, while any sessions row still carries a user_id.
-- ROLL-FORWARD ONLY, no down migration. Idempotent: a second apply on the dropped schema is a no-op.
-- =============================================================================

DO $$
DECLARE
    carrying_count bigint;
BEGIN
    IF EXISTS (
        SELECT 1
          FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'sessions'
           AND column_name = 'user_id'
    ) THEN
        EXECUTE 'SELECT count(*) FROM public.sessions WHERE user_id IS NOT NULL' INTO carrying_count;
        IF carrying_count > 0 THEN
            RAISE EXCEPTION 'sessions.user_id not dropped: % sessions row(s) still carry a user_id', carrying_count;
        END IF;
    END IF;
END
$$;

CREATE OR REPLACE FUNCTION public.sessions_notify_meaningful_columns() RETURNS text[]
    LANGUAGE sql IMMUTABLE
    AS $$
  SELECT ARRAY[
    'status',              -- lifecycle: active / inactive / disconnected
    'ended_at',            -- session end
    'title',               -- display name (user-editable)
    'agent_display_name',
    'description',
    'session_goal',
    'tags',
    'ai_model',
    'project_id',          -- re-homing a session
    'agent_type',          -- agent identity
    'actor',               -- actor identity
    'actor_declared'
  ]::text[]
$$;

ALTER TABLE public.sessions DROP COLUMN IF EXISTS user_id;
