-- =============================================================================
-- 136_context_type_report.sql
-- =============================================================================
-- Widens contexts_context_type_check to admit the `report` context type (12 values).
-- Keeps the database copy in step with CONTEXT_TYPES in packages/contracts/src/contextTypes.ts
-- (same values, same order); that file is the one declaration, this CHECK its only other copy.
-- Existing rows are unaffected (every one carries a type the wider set still admits).
--
-- TO REVERSE: re-add the 11-value CHECK (the list below without 'report'). It FAILS while any
-- context row has context_type = 'report' -- delete or retype those rows first.
-- =============================================================================

ALTER TABLE public.contexts DROP CONSTRAINT IF EXISTS contexts_context_type_check;
ALTER TABLE public.contexts
    ADD CONSTRAINT contexts_context_type_check
    CHECK (((context_type)::text = ANY ((ARRAY['code'::character varying, 'decision'::character varying, 'error'::character varying, 'discussion'::character varying, 'planning'::character varying, 'completion'::character varying, 'milestone'::character varying, 'reflections'::character varying, 'handoff'::character varying, 'lessons'::character varying, 'note'::character varying, 'report'::character varying])::text[])));
