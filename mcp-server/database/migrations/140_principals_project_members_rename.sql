-- =============================================================================
-- 140_principals_project_members_rename.sql
-- =============================================================================
-- Renames the two identity tables to the identity design's names and leaves UPDATABLE VIEWS under
-- the old names, so every reader and writer that still says the old name keeps working for one
-- release (a rolling deploy runs the old backend against the renamed schema; a rollback runs the
-- previous image against it):
--     admin_users         -> principals       (view admin_users stays)
--     user_project_access -> project_members  (view user_project_access stays)
-- The views are plain `SELECT *` of the renamed tables, hence auto-updatable: INSERT (with ON
-- CONFLICT), UPDATE .. RETURNING, SELECT .. FOR UPDATE and DELETE all reach the base table, and the
-- base table's column defaults and foreign keys (ON DELETE CASCADE included) apply.
-- Index and constraint names are NOT renamed (admin_users_pkey etc. only appear in error text).
-- Foreign keys that point at the tables follow the rename by OID.
--
-- GRANT COPY: a new view carries no privileges, so each privilege a role OTHER THAN THE TABLE OWNER
-- holds on the renamed table (PUBLIC included) is granted on the new view. Read from the catalog
-- (pg_class.relacl); no role name literal.
--
-- Guarded by the catalog at every step, so a second application changes nothing and does not error.
-- No BEGIN/COMMIT: the migration runner wraps every migration above the baseline in one transaction.
-- ROLL-FORWARD ONLY; the views are dropped by a later migration once every reader has moved.
-- =============================================================================

DO $$
DECLARE
    pair       text[];
    old_name   text;
    new_name   text;
    grant_rec  record;
    made_view  boolean;
BEGIN
    FOREACH pair SLICE 1 IN ARRAY ARRAY[
        ARRAY['admin_users', 'principals'],
        ARRAY['user_project_access', 'project_members']
    ] LOOP
        old_name := pair[1];
        new_name := pair[2];
        made_view := false;

        -- 1. rename: the old name is a TABLE and the new name is free.
        IF EXISTS (
            SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public' AND c.relname = old_name AND c.relkind = 'r'
        ) AND NOT EXISTS (
            SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public' AND c.relname = new_name
        ) THEN
            EXECUTE format('ALTER TABLE public.%I RENAME TO %I', old_name, new_name);
        END IF;

        -- 2. view under the old name: only when the new name is a table and the old name is free.
        IF EXISTS (
            SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public' AND c.relname = new_name AND c.relkind = 'r'
        ) AND NOT EXISTS (
            SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public' AND c.relname = old_name
        ) THEN
            EXECUTE format('CREATE VIEW public.%I AS SELECT * FROM public.%I', old_name, new_name);
            made_view := true;
        END IF;

        -- 3. copy every non-owner privilege from the table onto the view it just got.
        IF made_view THEN
            FOR grant_rec IN
                SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(r.rolname) END AS grantee_sql,
                       a.privilege_type
                  FROM pg_class c
                  JOIN pg_namespace n ON n.oid = c.relnamespace
                  CROSS JOIN LATERAL aclexplode(c.relacl) a
                  LEFT JOIN pg_roles r ON r.oid = a.grantee
                 WHERE n.nspname = 'public' AND c.relname = new_name AND c.relkind = 'r'
                   AND a.grantee <> c.relowner
                 ORDER BY 1, 2
            LOOP
                EXECUTE format('GRANT %s ON public.%I TO %s', grant_rec.privilege_type, old_name, grant_rec.grantee_sql);
            END LOOP;
        END IF;
    END LOOP;
END
$$;
