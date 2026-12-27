-- =============================================================================
-- 137_drop_actor_project_defaults.sql
-- =============================================================================
-- Drops actor_project_defaults (migration 073). Its rows were copied into principal_project_state
-- as 'handle' rows (scope_key = the actor) by the boot copy; nothing reads or writes it now.
-- GUARD: the data loss is accepted ONLY because principal_project_state holds the copied rows.
-- RAISEs, changing nothing, while any NON-composite row (actor without '/') has no
-- principal_project_state row with key_kind 'handle' and scope_key = that actor. Composite rows
-- (actor containing '/') were never copied; they are counted in a NOTICE and dropped.
-- ROLL-FORWARD ONLY: an older image still boots; its boot copy fails inside its try/catch and logs.
-- =============================================================================

DO $$
DECLARE
    missing_count bigint;
    missing_sample text;
    composite_count bigint;
BEGIN
    IF to_regclass('public.actor_project_defaults') IS NOT NULL THEN
        SELECT count(*), string_agg(m.actor, ', ' ORDER BY m.actor)
          INTO missing_count, missing_sample
          FROM public.actor_project_defaults m
         WHERE position('/' in m.actor) = 0
           AND NOT EXISTS (
               SELECT 1
                 FROM public.principal_project_state s
                WHERE s.key_kind = 'handle'
                  AND s.scope_key = m.actor
           );
        IF missing_count > 0 THEN
            RAISE EXCEPTION 'actor_project_defaults not dropped: % non-composite row(s) have no principal_project_state handle row (actors: %)',
                missing_count, missing_sample;
        END IF;

        SELECT count(*)
          INTO composite_count
          FROM public.actor_project_defaults
         WHERE position('/' in actor) > 0;
        RAISE NOTICE 'actor_project_defaults: dropping % composite row(s) that were never copied', composite_count;
    END IF;
END
$$;

DROP TABLE IF EXISTS public.actor_project_defaults;
