-- =============================================================================
-- 134_api_tokens_role_read.sql
-- =============================================================================
-- Widens api_tokens_role_check to admit the read-only role: full | worker | critic | read.
-- A `read` token may call only ops the op registry classifies read (config/readOnlyTokenConfig.ts).
-- Existing rows are unaffected (every one carries a role the wider set still admits).
-- =============================================================================

ALTER TABLE public.api_tokens DROP CONSTRAINT IF EXISTS api_tokens_role_check;
ALTER TABLE public.api_tokens
    ADD CONSTRAINT api_tokens_role_check
    CHECK (((role)::text = ANY ((ARRAY['full'::character varying, 'worker'::character varying, 'critic'::character varying, 'read'::character varying])::text[])));
