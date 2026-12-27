-- =============================================================================
-- 138_user_project_access_role.sql
-- =============================================================================
-- Gives each project grant (user_project_access) a membership role: viewer | editor | manager.
-- Every existing grant becomes 'editor' (the column default), which is how both readers treated a
-- grant before this column existed, so nothing a user sees changes. No writer sets a role yet; they
-- insert without one and get the default. The authorize rule (@mandrel/contracts) reads the role.
-- Re-runnable: the column is added IF NOT EXISTS and the constraint only when it is absent.
-- =============================================================================

ALTER TABLE public.user_project_access
    ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT 'editor';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conrelid = 'public.user_project_access'::regclass
           AND conname = 'user_project_access_role_check'
    ) THEN
        ALTER TABLE public.user_project_access
            ADD CONSTRAINT user_project_access_role_check
            CHECK (role IN ('viewer', 'editor', 'manager'));
    END IF;
END
$$;
