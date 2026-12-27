-- =============================================================================
-- schema-fingerprint.sql — canonical, version-agnostic schema fingerprint
-- =============================================================================
-- Emits ONE sorted line per schema object (columns, constraints, indexes, views,
-- sequences, enums, triggers, functions). Deterministic and stable across PostgreSQL 15 and 16 and
-- across pg_dump tool versions, because it reads catalog metadata directly rather
-- than relying on pg_dump's (version-sensitive) text formatting.
--
-- This is the single source of truth for BOTH:
--   * the committed CI reference   (scripts/schema-reference.sql.txt)
--   * a per-instance schema audit
-- so a tenant on pg15 is compared apples-to-apples with a pg16-migrated reference.
--
-- Usage:  psql -d <db> -f scripts/schema-fingerprint.sql   (READ ONLY — pure SELECTs)
-- Restricted to schema 'public'. Sort the output for a stable diff (callers pipe
-- through `LC_ALL=C sort`).
--
-- EXTENSION MEMBERS ARE NOT MIGRATION-OWNED SCHEMA (an earlier punch / v0.77.0 RED).
-- Every section below drops objects that belong to an extension: a relation or type
-- with a pg_depend row deptype='e' (member of a pg_extension), and anything hanging
-- off such a relation (its columns, constraints, indexes, triggers), and a function
-- or trigger that is itself an extension member (pg_depend deptype='e' on pg_proc /
-- pg_trigger, e.g. pg_buffercache's public.pg_buffercache_pages()). The extension's install
-- script owns those, not mcp-server/database/migrations — and init/00-extensions.sql
-- installs extensions the live fleet may not have yet, so counting them would turn
-- every disposable DB into drift (pg_stat_statements' two views did exactly that).
-- The predicate is the same NOT EXISTS in every section; a section without it is
-- the bug. Guarded by the fleet schema-parity test, in its EXTENSION MEMBERS section.
-- =============================================================================
\pset format unaligned
\pset tuples_only on
\pset footer off
SET client_min_messages = warning;

-- --- COLUMNS: COLUMN <table>.<col> | <type>[(len)] | null=<Y/N> | default=<expr> | generated=<expr|-> -
-- Column defaults are stripped of their explicit ::type casts so the same logical
-- default reads identically on pg15 and pg16.
-- generated=<expr> carries the GENERATED ALWAYS AS (<expr>) STORED expression (same cast
-- stripping: ::type only, never the operator text after it), or `generated=-` for an ordinary column: a generated column replaced by a
-- plain column of the same type has the same type/null/default (a generated column's
-- default is NULL in information_schema) and used to read as no drift at all (tenant
-- `app`, git_commits.short_sha / is_merge_commit).
SELECT 'COLUMN ' || c.table_name || '.' || c.column_name
       || ' | ' || c.data_type
       || COALESCE('(' || c.character_maximum_length || ')', '')
       || ' | null=' || c.is_nullable
       || ' | default=' || COALESCE(regexp_replace(c.column_default, '::[a-zA-Z0-9_ \."\[\]]+', '', 'g'), '')
       || ' | generated=' || COALESCE(NULLIF(regexp_replace(c.generation_expression, '::(character varying|character|bit varying|double precision|timestamp with(out)? time zone|time with(out)? time zone|[a-zA-Z0-9_."]+)(\[\])*', '', 'g'), ''), '-')
FROM information_schema.columns c
JOIN information_schema.tables t
  ON t.table_schema = c.table_schema AND t.table_name = c.table_name
 AND t.table_type = 'BASE TABLE'
WHERE c.table_schema = 'public'
  AND NOT EXISTS (SELECT 1 FROM pg_depend xd WHERE xd.classid = 'pg_class'::regclass
                    AND xd.objid = to_regclass(quote_ident(c.table_schema) || '.' || quote_ident(c.table_name)) AND xd.deptype = 'e')
ORDER BY 1;

-- --- CONSTRAINTS: CONSTRAINT <table> <type> <name> (<def>) ---------------------
-- PK / FK / UNIQUE / CHECK, by definition. pg_get_constraintdef is semantically
-- portable but COSMETICALLY version-sensitive: a CHECK ... IN (...) is rendered as
--   pg16:  ANY (ARRAY[('a'::character varying)::text, ...])
--   pg15:  ANY ((ARRAY['a'::character varying, ...])::text[])
-- and the SAME baseline can land in either form depending on when/how it was loaded.
-- To make the contract robust we NORMALIZE the def: strip every explicit ::cast and
-- all '(', ')', '[', ']', ' ' so both renderings collapse to the same token string.
-- This preserves the real content (the allowed values / FK target) while erasing the
-- pure-formatting variance that would otherwise show as false drift on pg15 tenants.
SELECT 'CONSTRAINT ' || rel.relname || ' '
       || CASE con.contype WHEN 'p' THEN 'PRIMARY_KEY'
                           WHEN 'f' THEN 'FOREIGN_KEY'
                           WHEN 'u' THEN 'UNIQUE'
                           WHEN 'c' THEN 'CHECK'
                           ELSE con.contype::text END
       || ' ' || con.conname
       || ' :: ' ||
       regexp_replace(
         regexp_replace(pg_get_constraintdef(con.oid),
                        '::[a-zA-Z0-9_ \."]+(\[\])?', '', 'g'),  -- drop ::type / ::type[] casts
         '[][() ]', '', 'g')                                      -- drop ()[] and spaces
FROM pg_constraint con
JOIN pg_class rel ON rel.oid = con.conrelid
JOIN pg_namespace ns ON ns.oid = rel.relnamespace
WHERE ns.nspname = 'public'
  AND NOT EXISTS (SELECT 1 FROM pg_depend xd WHERE xd.classid = 'pg_class'::regclass
                    AND xd.objid = rel.oid AND xd.deptype = 'e')
ORDER BY 1;

-- --- INDEXES: INDEX <table>.<index> :: <definition> ---------------------------
-- pg_get_indexdef is schema-qualified + stable; strip the leading schema noise so
-- it reads the same regardless of search_path.
SELECT 'INDEX ' || tablename || '.' || indexname || ' :: '
       || regexp_replace(indexdef, ' ON public\.', ' ON ')
FROM pg_indexes
WHERE schemaname = 'public'
  AND NOT EXISTS (SELECT 1 FROM pg_depend xd WHERE xd.classid = 'pg_class'::regclass
                    AND xd.objid = to_regclass(quote_ident(schemaname) || '.' || quote_ident(tablename)) AND xd.deptype = 'e')
ORDER BY 1;

-- --- VIEWS: VIEW <name> :: <normalized definition> ----------------------------
-- View defs are the MOST version-fragile object: pg15 vs pg16 differ in whitespace,
-- in whether output columns carry their source TABLE-ALIAS qualifier
-- (pg15 'gc.project_id' vs pg16 'project_id'), and in casts. We normalize all three:
--   1. collapse whitespace
--   2. strip '<alias>.' qualifiers (safe: views here are public-schema only and the
--      public. qualifier is already gone, so the remaining word. are table aliases)
--   3. strip ::type casts
-- so the SAME logical view reads identically on pg15 and pg16. (Verified: this turns
-- the 2-view "drift" seen on every pg15 tenant into a clean match.)
SELECT 'VIEW ' || table_name || ' :: '
       || regexp_replace(
            regexp_replace(
              regexp_replace(
                regexp_replace(view_definition, '\s+', ' ', 'g'),  -- 1. ws
                '::[a-zA-Z0-9_ \."\[\]]+', '', 'g'),                -- 3. casts
              '\m[a-z_][a-z0-9_]*\.', '', 'g'),                     -- 2. alias.
            '^ | $', '', 'g')
FROM information_schema.views
WHERE table_schema = 'public'
  AND NOT EXISTS (SELECT 1 FROM pg_depend xd WHERE xd.classid = 'pg_class'::regclass
                    AND xd.objid = to_regclass(quote_ident(table_schema) || '.' || quote_ident(table_name)) AND xd.deptype = 'e')
ORDER BY 1;

-- --- SEQUENCES: SEQUENCE <name> -----------------------------------------------
SELECT 'SEQUENCE ' || sequence_name
FROM information_schema.sequences
WHERE sequence_schema = 'public'
  AND NOT EXISTS (SELECT 1 FROM pg_depend xd WHERE xd.classid = 'pg_class'::regclass
                    AND xd.objid = to_regclass(quote_ident(sequence_schema) || '.' || quote_ident(sequence_name)) AND xd.deptype = 'e')
ORDER BY 1;

-- --- ENUM TYPES: ENUM <type> = <ordered labels> -------------------------------
SELECT 'ENUM ' || t.typname || ' = '
       || string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder)
FROM pg_type t
JOIN pg_enum e ON e.enumtypid = t.oid
JOIN pg_namespace ns ON ns.oid = t.typnamespace
WHERE ns.nspname = 'public'
  AND NOT EXISTS (SELECT 1 FROM pg_depend xd WHERE xd.classid = 'pg_type'::regclass
                    AND xd.objid = t.oid AND xd.deptype = 'e')
GROUP BY t.typname
ORDER BY 1;

-- --- TRIGGERS: TRIGGER <table>.<name> | <timing> <events> <level> | calls=<fn>(<args>) | enabled=<state> [| of=<cols>] [| when=<expr>]
-- Built from pg_trigger's tgtype bits rather than pg_get_triggerdef(), whose text is
-- version-sensitive (only the WHEN (...) clause is lifted out of it: a trigger condition
-- references OLD and NEW, which pg_get_expr cannot render). Excluded: tgisinternal (the FK / constraint-enforcement triggers
-- Postgres creates for REFERENCES, already pinned by the CONSTRAINT lines),
-- partition-clone children (tgparentid <> 0: the parent's trigger is the definition),
-- triggers of extension-member tables, and triggers that are themselves extension
-- members. A dropped notify trigger (tenant `app` lacked trg_{contexts,projects,tasks,
-- technical_decisions}_notify) removes its line.
SELECT 'TRIGGER ' || rel.relname || '.' || tg.tgname
       || ' | ' || CASE WHEN tg.tgtype & 64 <> 0 THEN 'INSTEAD OF'
                        WHEN tg.tgtype & 2  <> 0 THEN 'BEFORE'
                        ELSE 'AFTER' END
       || ' ' || concat_ws(',',
            CASE WHEN tg.tgtype & 4  <> 0 THEN 'INSERT' END,
            CASE WHEN tg.tgtype & 8  <> 0 THEN 'DELETE' END,
            CASE WHEN tg.tgtype & 16 <> 0 THEN 'UPDATE' END,
            CASE WHEN tg.tgtype & 32 <> 0 THEN 'TRUNCATE' END)
       || ' ' || CASE WHEN tg.tgtype & 1 <> 0 THEN 'ROW' ELSE 'STATEMENT' END
       || ' | calls=' || CASE WHEN fn.nspname = 'public' THEN '' ELSE fn.nspname || '.' END || fn.proname
       || '(' || replace(encode(tg.tgargs, 'escape'), '\000', ',') || ')'
       || ' | enabled=' || tg.tgenabled::text
       || COALESCE(' | of=' || (SELECT string_agg(a.attname, ',' ORDER BY a.attname)
                                  FROM pg_attribute a
                                 WHERE a.attrelid = tg.tgrelid AND a.attnum = ANY (tg.tgattr::int2[])
                                   AND cardinality(tg.tgattr::int2[]) > 0), '')
       || COALESCE(' | when=' || regexp_replace(
              regexp_replace(substring(pg_get_triggerdef(tg.oid) FROM ' WHEN \((.*)\) EXECUTE '), '::(character varying|character|bit varying|double precision|timestamp with(out)? time zone|time with(out)? time zone|[a-zA-Z0-9_."]+)(\[\])*', '', 'g'),
              '\s+', ' ', 'g'), '')
FROM pg_trigger tg
JOIN pg_class rel ON rel.oid = tg.tgrelid
JOIN pg_namespace ns ON ns.oid = rel.relnamespace
JOIN (SELECT p.oid, p.proname, pn.nspname FROM pg_proc p JOIN pg_namespace pn ON pn.oid = p.pronamespace) fn
  ON fn.oid = tg.tgfoid
WHERE ns.nspname = 'public'
  AND NOT tg.tgisinternal
  AND tg.tgparentid = 0
  AND NOT EXISTS (SELECT 1 FROM pg_depend xd WHERE xd.classid = 'pg_class'::regclass
                    AND xd.objid = rel.oid AND xd.deptype = 'e')
  AND NOT EXISTS (SELECT 1 FROM pg_depend xd WHERE xd.classid = 'pg_trigger'::regclass
                    AND xd.objid = tg.oid AND xd.deptype = 'e')
ORDER BY 1;

-- --- FUNCTIONS: FUNCTION <name>(<arg types>) | returns=<type> | lang=<l> | kind=<f/p> | vol=<v> | secdef=<Y/N> | md5=<body> ---
-- Functions and procedures in schema public that are not extension members.
-- md5 is of the NORMALISED body: whitespace runs collapsed to one space and the ends
-- trimmed, so re-creating the same function (CREATE OR REPLACE with identical text, or
-- a dump/restore that re-flows indentation) reads identically while a changed body
-- differs. A `LANGUAGE sql ... BEGIN ATOMIC` function has no prosrc; its parsed body
-- (pg_get_function_sqlbody) is hashed instead, casts stripped like the other sections.
-- Argument TYPES only (no names): oidvectortypes is portable across pg15/pg16.
SELECT 'FUNCTION ' || p.proname || '(' || oidvectortypes(p.proargtypes) || ')'
       || ' | returns=' || CASE WHEN p.proretset THEN 'setof ' ELSE '' END || format_type(p.prorettype, NULL)
       || ' | lang=' || l.lanname
       || ' | kind=' || p.prokind::text
       || ' | vol=' || p.provolatile::text
       || ' | secdef=' || CASE WHEN p.prosecdef THEN 'Y' ELSE 'N' END
       || ' | md5=' || md5(btrim(regexp_replace(
              COALESCE(NULLIF(p.prosrc, ''),
                       regexp_replace(pg_get_function_sqlbody(p.oid), '::(character varying|character|bit varying|double precision|timestamp with(out)? time zone|time with(out)? time zone|[a-zA-Z0-9_."]+)(\[\])*', '', 'g'),
                       ''),
              '\s+', ' ', 'g')))
FROM pg_proc p
JOIN pg_namespace ns ON ns.oid = p.pronamespace
JOIN pg_language l ON l.oid = p.prolang
WHERE ns.nspname = 'public'
  AND NOT EXISTS (SELECT 1 FROM pg_depend xd WHERE xd.classid = 'pg_proc'::regclass
                    AND xd.objid = p.oid AND xd.deptype = 'e')
ORDER BY 1;
