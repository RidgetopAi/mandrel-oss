-- =============================================================================
-- 141_drop_admin_users_user_project_access_views.sql
-- =============================================================================
-- Drops the two compatibility views that migration 140 left under the pre-rename names:
--     admin_users          (view over principals)
--     user_project_access  (view over project_members)
-- Every reader and writer now says principals / project_members. principals and project_members are
-- not touched: every row stays.
--
-- Guarded by the catalog:
--   * a name that is a VIEW (pg_class relkind 'v') is dropped;
--   * a name that is a TABLE (the rename never ran) raises an error and NOTHING is changed: every
--     name is checked before any is dropped;
--   * a name that is absent is a no-op, so a second application changes nothing and does not error.
-- No BEGIN/COMMIT: the migration runner wraps every migration above the baseline in one transaction.
-- ROLL-FORWARD ONLY: an image from before the rename needs the old names and no longer works.
-- =============================================================================

DO $$
DECLARE
    old_name text;
    kind     "char";
BEGIN
    FOREACH old_name IN ARRAY ARRAY['admin_users', 'user_project_access'] LOOP
        SELECT c.relkind INTO kind
          FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = old_name AND c.relkind NOT IN ('i', 'I', 'S', 'c', 't', 'T');
        IF kind IS NOT NULL AND kind <> 'v' THEN
            RAISE EXCEPTION 'migration 141: public.% exists as relkind % (not a view): the 140 rename has not run; nothing was changed', old_name, kind;
        END IF;
    END LOOP;

    FOREACH old_name IN ARRAY ARRAY['admin_users', 'user_project_access'] LOOP
        IF EXISTS (
            SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public' AND c.relname = old_name AND c.relkind = 'v'
        ) THEN
            EXECUTE format('DROP VIEW public.%I', old_name);
        END IF;
    END LOOP;
END
$$;
