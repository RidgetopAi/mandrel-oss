-- =============================================================================
-- 000_baseline_through_132.sql  —  CONSOLIDATED BASELINE, THROUGH MIGRATION 132
-- =============================================================================
-- This file is the single source of truth for a FRESH Mandrel database's schema.
-- It replaces the earlier 000_baseline_schema.sql (000..042) plus the 92 numbered
-- files 043..132 that used to replay on top of it. It was made by:
--   1. fresh-migrating an empty database with the previous runner (000_baseline_schema.sql
--      then 043..132, 134 ledger rows);
--   2. pg_dump --schema-only --no-owner --no-privileges of that database;
--   3. cleaning the dump: the CREATE
--      EXTENSION / COMMENT ON EXTENSION statements are removed (extensions are provisioned
--      by database/init/00-extensions.sql), and so are the dump's session SET lines and
--      psql \restrict meta-commands, which cannot run through a pooled connection;
--      the private task / decision references in COMMENT text and in the comment lines of
--      function bodies are dropped;
--   4. appending the one DATA row the schema carries: the instance service principal that
--      migration 131 seeds, in 131's idempotent form (the guarded DO block at the end).
--
-- HOW THE RUNNER USES IT (see scripts/migrate.ts):
--   * On a FRESH database (no _aidis_migrations table) the runner executes THIS file and
--     stamps its ledger row; every numbered migration above 132 then runs on top of it.
--   * On an EXISTING database at 132 or above the runner never executes this file: it only
--     stamps this file's ledger row if it is missing.
--   * A database whose highest applied migration is below 132 is REFUSED before anything is
--     stamped; migrate it with a release that still carries the numbered 001..132 files first.
--
-- BASELINE_THROUGH: 132   (highest migration number folded into this baseline)
--
-- DO NOT EDIT BY HAND to change schema. Schema changes are new migrations numbered above 132.
-- =============================================================================

-- A plpgsql function body here may name a table created later in the file; defer body
-- validation to first call (RESET at the end), as pg_dump's own preamble does.
SET check_function_bodies = false;

--
-- PostgreSQL database dump
--


-- Dumped from database version 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1)
-- Dumped by pg_dump version 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1)


--
-- Name: pg_stat_statements; Type: EXTENSION; Schema: -; Owner: -
--


--
-- Name: EXTENSION pg_stat_statements; Type: COMMENT; Schema: -; Owner: -
--


--
-- Name: pg_trgm; Type: EXTENSION; Schema: -; Owner: -
--


--
-- Name: EXTENSION pg_trgm; Type: COMMENT; Schema: -; Owner: -
--


--
-- Name: pgcrypto; Type: EXTENSION; Schema: -; Owner: -
--


--
-- Name: EXTENSION pgcrypto; Type: COMMENT; Schema: -; Owner: -
--


--
-- Name: uuid-ossp; Type: EXTENSION; Schema: -; Owner: -
--


--
-- Name: EXTENSION "uuid-ossp"; Type: COMMENT; Schema: -; Owner: -
--


--
-- Name: vector; Type: EXTENSION; Schema: -; Owner: -
--


--
-- Name: EXTENSION vector; Type: COMMENT; Schema: -; Owner: -
--


--
-- Name: task_type_enum; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.task_type_enum AS ENUM (
    'feature',
    'bug',
    'bugfix',
    'refactor',
    'test',
    'review',
    'docs',
    'documentation',
    'devops',
    'general'
);


--
-- Name: archive_old_pattern_sessions(integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.archive_old_pattern_sessions(retention_days integer DEFAULT 90) RETURNS integer
    LANGUAGE plpgsql
    AS $$
DECLARE
    archived_count INTEGER;
BEGIN
    -- Mark old sessions as outdated instead of deleting (preserves history)
    UPDATE pattern_discovery_sessions 
    SET 
        status = 'outdated',
        updated_at = CURRENT_TIMESTAMP
    WHERE 
        discovery_timestamp < CURRENT_TIMESTAMP - (retention_days || ' days')::INTERVAL
        AND status = 'completed'
        AND superseded_by IS NOT NULL;
    
    GET DIAGNOSTICS archived_count = ROW_COUNT;
    
    -- Log the maintenance operation
    INSERT INTO pattern_operation_metrics (
        operation_type,
        operation_subtype,
        execution_time_ms,
        records_updated,
        status,
        started_at
    ) VALUES (
        'maintenance',
        'archive_sessions',
        0, -- Will be updated by caller if needed
        archived_count,
        'completed',
        CURRENT_TIMESTAMP
    );
    
    RETURN archived_count;
END;
$$;


--
-- Name: auto_expire_insights(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.auto_expire_insights() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    -- Set expiration dates for different insight types
    IF NEW.expires_at IS NULL THEN
        NEW.expires_at = CASE NEW.insight_type
            WHEN 'temporal_patterns' THEN CURRENT_TIMESTAMP + INTERVAL '90 days'
            WHEN 'developer_specialization' THEN CURRENT_TIMESTAMP + INTERVAL '180 days'
            WHEN 'high_risk_files' THEN CURRENT_TIMESTAMP + INTERVAL '30 days'
            WHEN 'architectural_hotspots' THEN CURRENT_TIMESTAMP + INTERVAL '120 days'
            ELSE CURRENT_TIMESTAMP + INTERVAL '60 days'
        END;
    END IF;
    
    -- Set refresh needed date (earlier than expiration)
    IF NEW.refresh_needed_at IS NULL THEN
        NEW.refresh_needed_at = NEW.expires_at - INTERVAL '7 days';
    END IF;
    
    RETURN NEW;
END;
$$;


--
-- Name: auto_generate_metric_alerts(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.auto_generate_metric_alerts() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
    alert_title TEXT;
    alert_description TEXT;
    alert_severity VARCHAR(20);
    alert_urgency VARCHAR(20);
BEGIN
    -- Only generate alerts for significant changes or threshold breaches
    IF NEW.alert_triggered = TRUE OR 
       (OLD.alert_triggered IS DISTINCT FROM NEW.alert_triggered) OR
       (NEW.change_significance IN ('significant', 'major')) THEN
        
        -- Determine alert content based on metric type and change
        CASE NEW.metric_type
            WHEN 'code_velocity' THEN
                alert_title = 'Code Velocity Change Detected';
                alert_description = format('Code velocity changed from %s to %s %s (%s%% change)',
                    COALESCE(OLD.metric_value::TEXT, 'baseline'), 
                    NEW.metric_value, 
                    NEW.metric_unit,
                    COALESCE(NEW.percent_change_from_baseline::TEXT, 'unknown'));
            WHEN 'technical_debt_accumulation' THEN
                alert_title = 'Technical Debt Level Change';
                alert_description = format('Technical debt indicator changed to %s (trend: %s)',
                    NEW.metric_value, 
                    COALESCE(NEW.trend_direction, 'unknown'));
            ELSE
                alert_title = format('%s Metric Alert', replace(initcap(NEW.metric_type), '_', ' '));
                alert_description = format('%s metric for %s changed to %s %s',
                    replace(initcap(NEW.metric_type), '_', ' '),
                    COALESCE(NEW.scope_identifier, 'project'),
                    NEW.metric_value,
                    NEW.metric_unit);
        END CASE;
        
        -- Determine severity and urgency
        alert_severity = COALESCE(NEW.alert_severity, 'warning');
        alert_urgency = CASE 
            WHEN NEW.alert_severity = 'critical' THEN 'immediate'
            WHEN NEW.alert_severity = 'error' THEN 'high'
            WHEN NEW.change_significance = 'major' THEN 'high'
            WHEN NEW.change_significance = 'significant' THEN 'medium'
            ELSE 'low'
        END;
        
        -- Create the alert
        INSERT INTO metrics_alerts (
            project_id,
            alert_type,
            metric_type,
            metric_scope,
            scope_identifier,
            trigger_value,
            threshold_value,
            baseline_value,
            severity,
            urgency,
            title,
            description,
            estimated_impact,
            immediate_actions,
            recommended_actions,
            source_metric_id
        ) VALUES (
            NEW.project_id,
            CASE 
                WHEN NEW.alert_triggered THEN 'threshold_exceeded'
                WHEN NEW.change_significance IN ('significant', 'major') THEN 'trend_change'
                ELSE 'anomaly_detected'
            END,
            NEW.metric_type,
            NEW.metric_scope,
            NEW.scope_identifier,
            NEW.metric_value,
            COALESCE(NEW.threshold_high, NEW.threshold_low),
            NEW.baseline_value,
            alert_severity,
            alert_urgency,
            alert_title,
            alert_description,
            CASE NEW.change_significance
                WHEN 'major' THEN 'high'
                WHEN 'significant' THEN 'medium'
                ELSE 'low'
            END,
            ARRAY['Review metric trend', 'Analyze contributing factors', 'Consider intervention if needed'],
            ARRAY['Investigate root causes', 'Update baselines if appropriate', 'Monitor for continued changes'],
            NEW.id
        );
    END IF;
    
    RETURN NEW;
END;
$$;


--
-- Name: auto_generate_session_display_id(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.auto_generate_session_display_id() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  -- Only generate if display_id is NULL
  IF NEW.display_id IS NULL THEN
    NEW.display_id := get_next_session_display_id();
  END IF;

  RETURN NEW;
END;
$$;


--
-- Name: bump_tasks_version(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.bump_tasks_version() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  probe public.tasks;
BEGIN
  -- Compare the incoming row against the old one with ONLY the derived columns (and version
  -- itself) neutralised. If they are then identical, this UPDATE authored nothing.
  probe := NEW;
  probe.declared_limbs := OLD.declared_limbs;
  probe.declared_limbs_ambiguous_drops := OLD.declared_limbs_ambiguous_drops;
  -- Migration 091: STORED GENERATED columns are computed AFTER this BEFORE trigger, so NEW
  -- carries NULL for them here while OLD carries the stored value. Without these two lines
  -- every UPDATE reads as a change.
  probe.search_tsv := OLD.search_tsv;
  probe.search_idents := OLD.search_idents;
  probe.version := OLD.version;
  IF probe IS NOT DISTINCT FROM OLD THEN
    NEW.version := OLD.version;
    RETURN NEW;
  END IF;

  NEW.version := OLD.version + 1;
  RETURN NEW;
END;
$$;


--
-- Name: calculate_metric_classifications(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.calculate_metric_classifications() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    -- Update timestamps
    IF TG_OP = 'INSERT' THEN
        NEW.created_at = CURRENT_TIMESTAMP;
        NEW.updated_at = CURRENT_TIMESTAMP;
    ELSIF TG_OP = 'UPDATE' THEN
        NEW.updated_at = CURRENT_TIMESTAMP;
    END IF;
    
    -- Auto-calculate percentile ranks for core metrics
    IF TG_TABLE_NAME = 'core_development_metrics' THEN
        -- Calculate percentile rank within same metric type
        -- Fixed: Use proper subquery instead of cross join
        NEW.percentile_rank = (
            WITH total_metrics AS (
                SELECT COUNT(*) as total_count
                FROM core_development_metrics 
                WHERE metric_type = NEW.metric_type 
                    AND project_id = NEW.project_id
                    AND is_active = TRUE
            ),
            rank_calculation AS (
                SELECT COUNT(*) as rank_count
                FROM core_development_metrics cdm
                WHERE cdm.metric_type = NEW.metric_type 
                    AND cdm.project_id = NEW.project_id
                    AND cdm.is_active = TRUE
                    AND cdm.metric_value <= NEW.metric_value
            )
            SELECT 
                CASE 
                    WHEN tm.total_count = 0 THEN 0::DECIMAL
                    ELSE rc.rank_count::DECIMAL / tm.total_count::DECIMAL
                END
            FROM total_metrics tm, rank_calculation rc
        );
        
        -- Auto-classify change significance
        IF NEW.baseline_value IS NOT NULL AND NEW.baseline_value > 0 THEN
            NEW.percent_change_from_baseline = ((NEW.metric_value - NEW.baseline_value) / NEW.baseline_value) * 100;
            
            NEW.change_significance = CASE 
                WHEN ABS(NEW.percent_change_from_baseline) >= 50 THEN 'major'
                WHEN ABS(NEW.percent_change_from_baseline) >= 25 THEN 'significant'
                WHEN ABS(NEW.percent_change_from_baseline) >= 10 THEN 'moderate'
                WHEN ABS(NEW.percent_change_from_baseline) >= 5 THEN 'minor'
                ELSE 'insignificant'
            END;
        END IF;
        
        -- Check for threshold alerts
        IF (NEW.threshold_high IS NOT NULL AND NEW.metric_value > NEW.threshold_high) OR
           (NEW.threshold_low IS NOT NULL AND NEW.metric_value < NEW.threshold_low) THEN
            NEW.alert_triggered = TRUE;
            NEW.alert_severity = CASE 
                WHEN NEW.threshold_high IS NOT NULL AND NEW.metric_value > NEW.threshold_high * 1.5 THEN 'critical'
                WHEN NEW.threshold_low IS NOT NULL AND NEW.metric_value < NEW.threshold_low * 0.5 THEN 'critical'
                WHEN NEW.threshold_high IS NOT NULL AND NEW.metric_value > NEW.threshold_high * 1.2 THEN 'high'
                WHEN NEW.threshold_low IS NOT NULL AND NEW.metric_value < NEW.threshold_low * 0.8 THEN 'high'
                ELSE 'medium'
            END;
        ELSE
            NEW.alert_triggered = FALSE;
            NEW.alert_severity = NULL;
        END IF;
    END IF;
    
    -- Similar classification logic for other metric types would go here
    -- (pattern_intelligence_metrics, productivity_health_metrics)
    
    RETURN NEW;
END;
$$;


--
-- Name: calculate_validation_hash_with_metadata(text, jsonb, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.calculate_validation_hash_with_metadata(p_table_name text, p_record_data jsonb, p_operation text DEFAULT 'INSERT'::text) RETURNS text
    LANGUAGE plpgsql IMMUTABLE
    AS $$
BEGIN
    RETURN encode(
        digest(
            format('%s::%s::%s::%s',
                p_table_name,
                p_operation,
                extract(epoch from CURRENT_TIMESTAMP)::bigint,
                p_record_data::text
            ),
            'sha256'
        ),
        'hex'
    );
END;
$$;


--
-- Name: classify_commit_type(text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.classify_commit_type(message text) RETURNS character varying
    LANGUAGE plpgsql IMMUTABLE
    AS $$
BEGIN
    -- Pattern-based commit type detection
    IF message ~* '^(fix|fixed|fixes|bug)[\s\(\[]' THEN RETURN 'fix';
    ELSIF message ~* '^(feat|feature|add)[\s\(\[]' THEN RETURN 'feature';
    ELSIF message ~* '^(docs|doc)[\s\(\[]' THEN RETURN 'docs';
    ELSIF message ~* '^(refactor|refact)[\s\(\[]' THEN RETURN 'refactor';
    ELSIF message ~* '^(test|tests)[\s\(\[]' THEN RETURN 'test';
    ELSIF message ~* '^(style|format)[\s\(\[]' THEN RETURN 'style';
    ELSIF message ~* '^(chore|build|ci)[\s\(\[]' THEN RETURN 'chore';
    ELSIF message ~* '^(merge|merged)' THEN RETURN 'merge';
    ELSE RETURN 'feature';
    END IF;
END;
$$;


--
-- Name: create_sample_analysis_session(uuid, uuid, character varying); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.create_sample_analysis_session(proj_id uuid, session_id uuid DEFAULT NULL::uuid, commit_hash character varying DEFAULT NULL::character varying) RETURNS uuid
    LANGUAGE plpgsql
    AS $$
DECLARE
    new_analysis_id UUID;
    sample_files TEXT[];
BEGIN
    -- Create sample file list
    sample_files := ARRAY['src/server.ts', 'src/handlers/codeAnalysis.ts', 'src/config/database.ts'];
    
    INSERT INTO code_analysis_sessions (
        project_id,
        development_session_id,
        commit_sha,
        branch_name,
        session_type,
        analysis_scope,
        files_analyzed,
        target_files,
        components_found,
        dependencies_found,
        analysis_duration_ms,
        parse_duration_ms,
        database_duration_ms,
        cache_hit_rate,
        trigger_type,
        auto_triggered,
        session_correlation_confidence,
        analysis_context,
        quality_score,
        status,
        analyzer_version,
        metadata
    ) VALUES (
        proj_id,
        session_id,
        commit_hash,
        'main',
        'incremental',
        'targeted', 
        sample_files,
        sample_files,
        12,
        8,
        2500,
        2000,
        500,
        0.75,
        CASE WHEN session_id IS NOT NULL THEN 'session_start' ELSE 'manual' END,
        session_id IS NOT NULL,
        CASE WHEN session_id IS NOT NULL THEN 0.9 ELSE 0.0 END,
        'Sample analysis session for TC005 testing',
        85.5,
        'completed',
        '1.1.0',
        '{
            "performance": {"cache_hits": 6, "cache_misses": 2},
            "git_context": {"clean_working_dir": true, "staged_files": 0},
            "session_context": {"active_development": true},
            "analysis_config": {"language_filter": "typescript", "complexity_threshold": 10}
        }'::jsonb
    ) RETURNING id INTO new_analysis_id;
    
    RAISE NOTICE 'Created sample analysis session: %', new_analysis_id;
    RETURN new_analysis_id;
END;
$$;


--
-- Name: create_sample_pattern_session(uuid, character varying); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.create_sample_pattern_session(p_project_id uuid, p_algorithm_version character varying DEFAULT 'tc011_v1.0'::character varying) RETURNS uuid
    LANGUAGE plpgsql
    AS $$
DECLARE
    session_id UUID;
BEGIN
    INSERT INTO pattern_discovery_sessions (
        project_id,
        algorithm_version,
        total_commits_analyzed,
        total_files_analyzed,
        execution_time_ms,
        patterns_discovered,
        cooccurrence_time_ms,
        temporal_time_ms,
        developer_time_ms,
        magnitude_time_ms,
        insights_time_ms,
        status,
        metadata
    ) VALUES (
        p_project_id,
        p_algorithm_version,
        1092, -- From TC011 analysis
        1082, -- From TC011 analysis
        641,  -- Sum of individual algorithm times
        92606, -- Total patterns from TC011
        140,  -- TC011 co-occurrence execution time
        165,  -- TC011 temporal execution time
        168,  -- TC011 developer execution time
        164,  -- TC011 magnitude execution time
        4,    -- TC011 insights execution time
        'completed',
        jsonb_build_object(
            'tc011_validation', true,
            'algorithm_source', 'TC011 research implementation',
            'confidence_baseline', 0.70,
            'statistical_validation', 'chi_square_z_score'
        )
    ) RETURNING id INTO session_id;
    
    RETURN session_id;
END;
$$;


--
-- Name: dormant_idle_sessions(interval); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.dormant_idle_sessions(idle_threshold interval DEFAULT '01:00:00'::interval) RETURNS TABLE(session_id uuid, connection_id text, went_dormant_at timestamp with time zone)
    LANGUAGE plpgsql
    AS $$
BEGIN
  RETURN QUERY
  UPDATE sessions s
  SET status = 'dormant'
  WHERE s.status IN ('active', 'interrupted')
    AND s.last_activity_at IS NOT NULL
    AND s.last_activity_at < (CURRENT_TIMESTAMP - idle_threshold)
    AND s.ended_at IS NULL
  RETURNING s.id, s.connection_id, CURRENT_TIMESTAMP;
END;
$$;


--
-- Name: ensure_session_title(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.ensure_session_title() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  -- If description is provided but title is null, auto-generate a title
  IF NEW.description IS NOT NULL AND NEW.description != '' AND (NEW.title IS NULL OR NEW.title = '') THEN
    -- Extract first 50 characters of description as title
    NEW.title := LEFT(TRIM(NEW.description), 50);
    -- Clean up title by removing newlines and extra spaces
    NEW.title := REGEXP_REPLACE(NEW.title, '\s+', ' ', 'g');
    -- Add ellipsis if truncated
    IF LENGTH(TRIM(NEW.description)) > 50 THEN
      NEW.title := NEW.title || '...';
    END IF;
  END IF;
  
  RETURN NEW;
END;
$$;


--
-- Name: find_sessions_to_close(interval, interval); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.find_sessions_to_close(hard_cap interval DEFAULT '24:00:00'::interval, absolute_cap interval DEFAULT '168:00:00'::interval) RETURNS TABLE(session_id uuid, reason text)
    LANGUAGE plpgsql
    AS $$
BEGIN
  RETURN QUERY
  SELECT
    s.id,
    (CASE
       WHEN s.started_at < (CURRENT_TIMESTAMP - absolute_cap) THEN 'absolute_cap'
       ELSE 'hard_cap'
     END)::text
  FROM sessions s
  WHERE s.ended_at IS NULL
    AND (
      (s.status = 'dormant'
        AND COALESCE(s.last_activity_at, s.started_at) < (CURRENT_TIMESTAMP - hard_cap))
      OR (s.status IN ('active', 'interrupted', 'dormant')
        AND s.started_at < (CURRENT_TIMESTAMP - absolute_cap))
    )
  ORDER BY s.started_at ASC;
END;
$$;


--
-- Name: find_timed_out_sessions(interval); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.find_timed_out_sessions(timeout_threshold interval DEFAULT '01:00:00'::interval) RETURNS TABLE(session_id uuid, project_id uuid, agent_type character varying, started_at timestamp with time zone, last_activity_at timestamp with time zone, inactive_duration interval)
    LANGUAGE plpgsql
    AS $$
BEGIN
  RETURN QUERY
  SELECT
    s.id,
    s.project_id,
    s.agent_type,
    s.started_at,
    s.last_activity_at,
    CURRENT_TIMESTAMP - s.last_activity_at AS inactive_duration
  FROM sessions s
  WHERE s.status IN ('active', 'interrupted')
    AND s.last_activity_at IS NOT NULL
    AND s.last_activity_at < (CURRENT_TIMESTAMP - timeout_threshold)
    AND s.ended_at IS NULL
  ORDER BY s.last_activity_at ASC;
END;
$$;


--
-- Name: FUNCTION find_timed_out_sessions(timeout_threshold interval); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.find_timed_out_sessions(timeout_threshold interval) IS 'Read-only helper to find sessions that should be timed out. Useful for monitoring and debugging.';


--
-- Name: generate_learning_insights(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.generate_learning_insights() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
    pattern_threshold INTEGER := 3; -- Minimum occurrences to create pattern
    similar_decisions INTEGER;
BEGIN
    -- Only process successful outcomes with high scores
    IF NEW.outcome_status = 'successful' AND NEW.outcome_score >= 8 THEN
        -- Check if we have similar successful decisions to form a pattern
        SELECT COUNT(*) INTO similar_decisions
        FROM decision_outcomes outcomes
        JOIN technical_decisions decisions ON outcomes.decision_id = decisions.id
        WHERE outcomes.outcome_status = 'successful' 
        AND outcomes.outcome_score >= 8
        AND decisions.decision_type = (SELECT decision_type FROM technical_decisions WHERE id = NEW.decision_id)
        AND decisions.impact_level = (SELECT impact_level FROM technical_decisions WHERE id = NEW.decision_id);
        
        -- If we have enough similar successes, create/update pattern
        IF similar_decisions >= pattern_threshold THEN
            INSERT INTO decision_learning_insights (
                project_id, insight_type, pattern_name, pattern_description,
                pattern_conditions, confidence_score, supporting_evidence_count,
                recommendation, decision_types, impact_levels, source_decisions
            )
            SELECT 
                decisions.project_id,
                'success_pattern',
                'Successful ' || decisions.decision_type || ' decisions at ' || decisions.impact_level || ' impact',
                'Pattern identified from successful ' || decisions.decision_type || ' decisions with high outcome scores',
                jsonb_build_object(
                    'decision_type', decisions.decision_type,
                    'impact_level', decisions.impact_level,
                    'min_outcome_score', 8
                ),
                LEAST(similar_decisions / 10.0, 0.95), -- Cap confidence at 95%
                similar_decisions,
                'Continue applying similar approaches for ' || decisions.decision_type || ' decisions',
                ARRAY[decisions.decision_type],
                ARRAY[decisions.impact_level],
                ARRAY[NEW.decision_id]
            FROM technical_decisions decisions 
            WHERE decisions.id = NEW.decision_id
            ON CONFLICT (project_id, pattern_name) DO UPDATE SET
                supporting_evidence_count = EXCLUDED.supporting_evidence_count,
                confidence_score = EXCLUDED.confidence_score,
                last_confirmed = CURRENT_TIMESTAMP,
                source_decisions = array_append(decision_learning_insights.source_decisions, NEW.decision_id);
        END IF;
    END IF;
    
    RETURN NEW;
END;
$$;


--
-- Name: get_next_session_display_id(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.get_next_session_display_id() RETURNS character varying
    LANGUAGE plpgsql
    AS $$
DECLARE
  current_year INTEGER;
  sequence_name TEXT;
  next_num INTEGER;
  display_id VARCHAR(20);
BEGIN
  -- Get current year
  current_year := EXTRACT(YEAR FROM CURRENT_TIMESTAMP)::INTEGER;

  -- Build sequence name for this year
  sequence_name := 'session_seq_' || current_year;

  -- Create sequence if it doesn't exist (atomic operation)
  EXECUTE format('CREATE SEQUENCE IF NOT EXISTS %I START WITH 1', sequence_name);

  -- Get next number from sequence
  EXECUTE format('SELECT nextval(%L)', sequence_name) INTO next_num;

  -- Format as SES-YYYY-NNNN (e.g., SES-2025-0042)
  display_id := 'SES-' || current_year || '-' || LPAD(next_num::TEXT, 4, '0');

  RETURN display_id;
END;
$$;


--
-- Name: get_project_analysis_insights(uuid, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.get_project_analysis_insights(proj_id uuid, days_back integer DEFAULT 30) RETURNS TABLE(total_sessions integer, avg_session_duration_ms double precision, most_active_branch character varying, top_trigger_type character varying, performance_trend double precision, files_per_session double precision)
    LANGUAGE plpgsql
    AS $$
BEGIN
    RETURN QUERY
    SELECT 
        COUNT(*)::INTEGER as total_sessions,
        AVG(cas.analysis_duration_ms)::FLOAT as avg_session_duration_ms,
        MODE() WITHIN GROUP (ORDER BY cas.branch_name) as most_active_branch,
        MODE() WITHIN GROUP (ORDER BY cas.trigger_type) as top_trigger_type,
        CASE 
            WHEN COUNT(*) > 1 THEN
                -- Calculate performance trend (positive = getting faster)
                (FIRST_VALUE(cas.analysis_duration_ms) OVER (ORDER BY cas.started_at DESC ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) -
                 LAST_VALUE(cas.analysis_duration_ms) OVER (ORDER BY cas.started_at DESC ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)) * -1.0
            ELSE 0.0
        END as performance_trend,
        AVG(array_length(cas.files_analyzed, 1))::FLOAT as files_per_session
    FROM code_analysis_sessions cas
    WHERE cas.project_id = proj_id
    AND cas.started_at >= CURRENT_TIMESTAMP - INTERVAL '1 day' * days_back
    AND cas.status = 'completed';
END;
$$;


--
-- Name: get_session_analysis_summary(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.get_session_analysis_summary(session_uuid uuid) RETURNS TABLE(total_analyses integer, avg_duration_ms double precision, total_files_analyzed integer, total_components_found integer, avg_cache_hit_rate double precision, most_common_trigger character varying, quality_trend double precision)
    LANGUAGE plpgsql
    AS $$
BEGIN
    RETURN QUERY
    SELECT 
        COUNT(*)::INTEGER as total_analyses,
        AVG(cas.analysis_duration_ms)::FLOAT as avg_duration_ms,
        SUM(array_length(cas.files_analyzed, 1))::INTEGER as total_files_analyzed,
        SUM(cas.components_found)::INTEGER as total_components_found,
        AVG(cas.cache_hit_rate)::FLOAT as avg_cache_hit_rate,
        MODE() WITHIN GROUP (ORDER BY cas.trigger_type) as most_common_trigger,
        CASE 
            WHEN COUNT(*) > 1 THEN 
                (LAST_VALUE(cas.quality_score) OVER (ORDER BY cas.started_at ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) - 
                 FIRST_VALUE(cas.quality_score) OVER (ORDER BY cas.started_at ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING))
            ELSE NULL 
        END as quality_trend
    FROM code_analysis_sessions cas
    WHERE cas.development_session_id = session_uuid
    AND cas.status = 'completed';
END;
$$;


--
-- Name: git_branches_update_stats_fn(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.git_branches_update_stats_fn() RETURNS trigger
    LANGUAGE plpgsql
    AS $$ BEGIN IF TG_OP = 'INSERT' AND NEW.branch_name IS NOT NULL THEN UPDATE git_branches SET commit_count = (SELECT COUNT(*) FROM git_commits WHERE project_id = NEW.project_id AND branch_name = NEW.branch_name), last_commit_date = (SELECT MAX(author_date) FROM git_commits WHERE project_id = NEW.project_id AND branch_name = NEW.branch_name), first_commit_date = COALESCE(first_commit_date, (SELECT MIN(author_date) FROM git_commits WHERE project_id = NEW.project_id AND branch_name = NEW.branch_name)), current_sha = NEW.commit_sha, updated_at = CURRENT_TIMESTAMP WHERE project_id = NEW.project_id AND branch_name = NEW.branch_name; INSERT INTO git_branches (project_id, branch_name, current_sha, commit_count, last_commit_date, first_commit_date) SELECT NEW.project_id, NEW.branch_name, NEW.commit_sha, 1, NEW.author_date, NEW.author_date WHERE NEW.branch_name IS NOT NULL AND NOT EXISTS (SELECT 1 FROM git_branches WHERE project_id = NEW.project_id AND branch_name = NEW.branch_name); END IF; RETURN COALESCE(NEW, OLD); END; $$;


--
-- Name: git_commits_trigger_fn(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.git_commits_trigger_fn() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    -- Auto-classify commit type if not provided or is default
    IF NEW.commit_type IS NULL OR NEW.commit_type = 'feature' THEN
        NEW.commit_type = classify_commit_type(NEW.message);
    END IF;
    
    -- Update timestamps
    IF TG_OP = 'INSERT' THEN
        NEW.created_at = CURRENT_TIMESTAMP;
        NEW.updated_at = CURRENT_TIMESTAMP;
    ELSIF TG_OP = 'UPDATE' THEN
        NEW.updated_at = CURRENT_TIMESTAMP;
    END IF;
    
    RETURN NEW;
END;
$$;


--
-- Name: manage_pattern_lifecycle(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.manage_pattern_lifecycle() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    -- Update timestamps
    IF TG_OP = 'INSERT' THEN
        NEW.created_at = CURRENT_TIMESTAMP;
        NEW.updated_at = CURRENT_TIMESTAMP;
    ELSIF TG_OP = 'UPDATE' THEN
        NEW.updated_at = CURRENT_TIMESTAMP;
    END IF;
    
    -- Auto-classify pattern strength for co-occurrence patterns
    IF TG_TABLE_NAME = 'file_cooccurrence_patterns' THEN
        IF NEW.lift_score >= 10.0 AND NEW.confidence_score >= 0.8 THEN
            NEW.pattern_strength = 'very_strong';
        ELSIF NEW.lift_score >= 5.0 AND NEW.confidence_score >= 0.6 THEN
            NEW.pattern_strength = 'strong';
        ELSIF NEW.lift_score >= 2.0 AND NEW.confidence_score >= 0.4 THEN
            NEW.pattern_strength = 'moderate';
        ELSE
            NEW.pattern_strength = 'weak';
        END IF;
    END IF;
    
    -- Auto-classify risk levels for magnitude patterns
    IF TG_TABLE_NAME = 'change_magnitude_patterns' THEN
        IF NEW.anomaly_score >= 0.9 OR NEW.hotspot_score >= 0.95 THEN
            NEW.risk_level = 'critical';
        ELSIF NEW.anomaly_score >= 0.7 OR NEW.hotspot_score >= 0.8 THEN
            NEW.risk_level = 'high';
        ELSIF NEW.anomaly_score >= 0.5 OR NEW.hotspot_score >= 0.6 THEN
            NEW.risk_level = 'medium';
        ELSE
            NEW.risk_level = 'low';
        END IF;
    END IF;
    
    -- Auto-calculate composite scores for developer patterns
    IF TG_TABLE_NAME = 'developer_patterns' THEN
        -- Calculate knowledge silo risk
        NEW.knowledge_silo_risk_score = LEAST(1.0, (
            (COALESCE(NEW.exclusive_ownership_count, 0) / GREATEST(COALESCE(NEW.unique_files_touched, 1), 1))::DECIMAL * 0.6 +
            (1.0 - COALESCE(NEW.temporal_overlap_score, 0)) * 0.4
        ));
        
        -- Classify work schedule
        IF array_length(NEW.preferred_hours, 1) IS NOT NULL THEN
            IF NEW.preferred_hours <@ ARRAY[9,10,11,12,13,14,15,16,17] THEN
                NEW.work_schedule_classification = 'business_hours';
            ELSIF NEW.preferred_hours && ARRAY[22,23,0,1,2,3,4,5] THEN
                NEW.work_schedule_classification = 'night_owl';
            ELSE
                NEW.work_schedule_classification = 'flexible';
            END IF;
        END IF;
    END IF;
    
    RETURN NEW;
END;
$$;


--
-- Name: mandrel_handoff_lane(text[], text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.mandrel_handoff_lane(p_tags text[], p_prefix text, p_default text) RETURNS text
    LANGUAGE sql IMMUTABLE
    AS $$
  SELECT COALESCE(
    (SELECT NULLIF(substr(u.t, length(p_prefix) + 1), '')
       FROM unnest(COALESCE(p_tags, ARRAY[]::text[])) WITH ORDINALITY AS u(t, ord)
      WHERE left(u.t, length(p_prefix)) = p_prefix
      ORDER BY u.ord
      LIMIT 1),
    p_default)
$$;


--
-- Name: mandrel_search_idents(text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.mandrel_search_idents(txt text) RETURNS tsvector
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
    AS $$
  SELECT array_to_tsvector(
    COALESCE(
      (SELECT array_agg(DISTINCT lower(m[1]))
         FROM regexp_matches(
                left(txt, 65536),
                '([A-Za-z][A-Za-z0-9_]*\.[a-z]{1,4}(?::[0-9]+)?|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+){1,}|\m[0-9a-f]{7,40}\M)',
                'g') AS m
        WHERE length(m[1]) <= 128),
      ARRAY[]::text[]));
$$;


--
-- Name: FUNCTION mandrel_search_idents(txt text); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.mandrel_search_idents(txt text) IS 'SEARCH P2a (migration 091): identifier half of the lexical layer. Extracts file.ext[:line], SCREAMING_SNAKE and 7-40 char hex tokens and indexes them VERBATIM via array_to_tsvector (to_tsvector would re-parse and re-split on underscore, which is the bug this exists to fix). Alternation order is load-bearing: file.ext FIRST so JavaScript leftmost-first agrees with POSIX leftmost-longest. Mirrors LEXICAL_SEARCH_CONFIG.identifierPatternPg / .identifierMaxLength in mcp-server/src/config/lexicalSearchConfig.ts.';


--
-- Name: mandrel_search_tsv(text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.mandrel_search_tsv(txt text) RETURNS tsvector
    LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
    AS $$
  SELECT to_tsvector('english'::regconfig, left(txt, 65536));
$$;


--
-- Name: FUNCTION mandrel_search_tsv(txt text); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.mandrel_search_tsv(txt text) IS 'SEARCH P2a (migration 091): prose half of the lexical layer. english stemming over the first 65536 characters. The bound is REQUIRED, not tidiness: to_tsvector throws past 1048575 bytes and this feeds a GENERATED column, where a throw rejects the write. Mirrors LEXICAL_SEARCH_CONFIG.tsConfig / .indexMaxChars in mcp-server/src/config/lexicalSearchConfig.ts.';


--
-- Name: mandrel_task_search_text(text, text, jsonb); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.mandrel_task_search_text(title text, description text, meta jsonb) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
  SELECT coalesce(title, '') || ' ' || coalesce(description, '') || ' ' ||
         coalesce(
           (SELECT string_agg(e.value ->> 'note', ' ' ORDER BY e.ordinality)
              FROM jsonb_array_elements(
                     CASE WHEN jsonb_typeof(meta -> 'noteLog') = 'array'
                          THEN meta -> 'noteLog' ELSE '[]'::jsonb END
                   ) WITH ORDINALITY AS e(value, ordinality)
             WHERE jsonb_typeof(e.value) = 'object'),
           '');
$$;


--
-- Name: FUNCTION mandrel_task_search_text(title text, description text, meta jsonb); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.mandrel_task_search_text(title text, description text, meta jsonb) IS 'Migration 110: the task lexical document = title + description + every metadata.noteLog note. Key mirrors TASK_NOTE_LOG_KEY in mcp-server/src/config/taskNotes.ts.';


--
-- Name: notify_aidis_change(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.notify_aidis_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_id uuid;
  v_project_id uuid;
  v_entity text;
  v_action text;
BEGIN
  -- Get ID from NEW (insert/update) or OLD (delete)
  v_id := COALESCE(NEW.id, OLD.id);
  
  -- Get project_id if it exists (some tables may not have this column)
  BEGIN
    v_project_id := COALESCE(NEW.project_id, OLD.project_id);
  EXCEPTION WHEN undefined_column THEN
    v_project_id := NULL;
  END;
  
  -- Map table name to entity name (handle technical_decisions -> decisions)
  v_entity := CASE TG_TABLE_NAME
    WHEN 'technical_decisions' THEN 'decisions'
    ELSE TG_TABLE_NAME
  END;
  
  -- Map operation to action (INSERT -> insert, UPDATE -> update, DELETE -> delete)
  v_action := lower(TG_OP);
  
  -- Emit NOTIFY with JSON payload
  PERFORM pg_notify(
    'aidis_changes',
    json_build_object(
      'entity', v_entity,
      'action', v_action,
      'id', v_id,
      'projectId', v_project_id,
      'at', to_char(NOW() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    )::text
  );
  
  -- Trigger must return NULL for AFTER triggers
  RETURN NULL;
END;
$$;


--
-- Name: FUNCTION notify_aidis_change(); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.notify_aidis_change() IS 'Generic trigger function that emits NOTIFY events on the aidis_changes channel when database records change. Used for real-time SSE updates.';


--
-- Name: notify_sessions_change(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.notify_sessions_change() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  v_id uuid;
  v_project_id uuid;
  v_old jsonb;
  v_new jsonb;
  v_changed boolean;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    v_old := to_jsonb(OLD);
    v_new := to_jsonb(NEW);
    SELECT COALESCE(bool_or((v_old -> c) IS DISTINCT FROM (v_new -> c)), false)
      INTO v_changed
      FROM unnest(public.sessions_notify_meaningful_columns()) AS c;
    IF NOT v_changed THEN
      RETURN NULL;  -- bookkeeping-only update: no NOTIFY
    END IF;
  END IF;

  v_id := COALESCE(NEW.id, OLD.id);
  v_project_id := COALESCE(NEW.project_id, OLD.project_id);

  PERFORM pg_notify(
    'aidis_changes',
    json_build_object(
      'entity', 'sessions',
      'action', lower(TG_OP),
      'id', v_id,
      'projectId', v_project_id,
      'at', to_char(NOW() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    )::text
  );
  RETURN NULL; END; -- (END kept off its own line: migrate.ts's transaction-verb scan is line-anchored)
$$;


--
-- Name: FUNCTION notify_sessions_change(); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.notify_sessions_change() IS 'sessions-only NOTIFY: INSERT/DELETE always; UPDATE only when a sessions_notify_meaningful_columns() column changed (mig 123).';


--
-- Name: refresh_complexity_materialized_views(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.refresh_complexity_materialized_views() RETURNS void
    LANGUAGE plpgsql
    AS $$
BEGIN
    REFRESH MATERIALIZED VIEW CONCURRENTLY project_complexity_dashboard;
    REFRESH MATERIALIZED VIEW CONCURRENTLY high_risk_complexity_items;
END;
$$;


--
-- Name: sessions_notify_meaningful_columns(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.sessions_notify_meaningful_columns() RETURNS text[]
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
    'actor_declared',
    'user_id'
  ]::text[]
$$;


--
-- Name: FUNCTION sessions_notify_meaningful_columns(); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.sessions_notify_meaningful_columns() IS 'The ONE set of sessions columns whose UPDATE emits an aidis_changes NOTIFY (mig 123). Everything else is bookkeeping.';


--
-- Name: task_claim_events_immutable(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.task_claim_events_immutable() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  RAISE EXCEPTION 'task_claim_events is an immutable audit log — UPDATE is not permitted (row id %)', OLD.id
    USING ERRCODE = 'restrict_violation';
END;
$$;


--
-- Name: tasks_stamp_closed_at(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.tasks_stamp_closed_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  -- The terminal set. Held identically by TASK_TERMINAL_STATUSES in
  -- src/config/taskLifecycleConfig.ts; a third terminal status is a two-place edit.
  terminal CONSTANT text[] := ARRAY['completed', 'cancelled'];
BEGIN
  -- ═══ IT STAMPS ON THE *TRANSITION*, NEVER ON AN EDIT OF AN ALREADY-CLOSED ROW ═══
  -- This is the whole correctness of the column and the first cut got it wrong. That version
  -- keyed on "does this row END UP terminal with no stamp", which is true of every unrelated
  -- UPDATE to a LEGACY row — so retitling one of the 113 pre-098 cancelled tasks stamped it
  -- with TODAY. MEASURED before this fix: a cancelled row with closed_at NULL, given a
  -- retitle, came back closed_at = 2026-09-05. That is a fabricated close date on the exact
  -- rows this migration's header promises to leave NULL, and it is worse than the NULL it
  -- replaced: a NULL is visibly missing, a plausible date is silently believed. Same argument
  -- that keeps a forced value out of `blocked_on` and `anonymous` out of `created_by`.
  IF TG_OP = 'INSERT' THEN
    -- A row born terminal closed at its own creation. A caller-supplied value still wins, so
    -- a faithful restore can carry real history in.
    IF NEW.status = ANY(terminal) AND NEW.closed_at IS NULL THEN
      NEW.closed_at := CURRENT_TIMESTAMP;
    END IF;

  ELSIF NEW.status = ANY(terminal) AND NOT (OLD.status = ANY(terminal)) THEN
    -- TRANSITION IN — the only moment a close actually happens. Stamp unless the caller
    -- supplied one.
    IF NEW.closed_at IS NULL THEN
      NEW.closed_at := CURRENT_TIMESTAMP;
    END IF;

  ELSIF NOT (NEW.status = ANY(terminal)) AND OLD.status = ANY(terminal) THEN
    -- TRANSITION OUT — the row is back on the board, so it has no close moment.
    NEW.closed_at := NULL;
  END IF;

  -- EVERY OTHER UPDATE FALLS THROUGH UNTOUCHED, and that silence is the feature:
  --   · terminal -> terminal (completed -> cancelled): closed_at carries over unchanged, so
  --     the ORIGINAL close moment survives. The task closed once.
  --   · a re-save or unrelated edit of a closed row: unchanged, so a stamp can never be moved
  --     forward and every lead/cycle time computed from it stays honest.
  --   · a LEGACY row with closed_at NULL: STAYS NULL, through any number of edits. That is
  --     the promise in this file's header, and it is now kept by construction rather than
  --     asserted in prose.
  --   · an operator explicitly correcting closed_at on a closed row: HONORED. The first cut
  --     recovered OLD.closed_at over any supplied value, which silently defeated repair.
  RETURN NEW;
END;
$$;


--
-- Name: FUNCTION tasks_stamp_closed_at(); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.tasks_stamp_closed_at() IS 'Stamps tasks.closed_at ON THE TRANSITION (migration 098). INSERT born terminal -> CURRENT_TIMESTAMP unless supplied. UPDATE crossing INTO the terminal set -> CURRENT_TIMESTAMP unless supplied. UPDATE crossing OUT -> NULL. EVERY OTHER UPDATE IS UNTOUCHED, which is the point: completed -> cancelled keeps the ORIGINAL close moment, a re-save can never move a stamp forward, and a LEGACY row with closed_at NULL stays NULL through unrelated edits instead of being stamped with today. Deliberately the ONLY writer of this column: the application layer never names it, which is what makes the fleet roll order-independent in both directions.';


--
-- Name: tasks_stamp_completed_at(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.tasks_stamp_completed_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'completed' AND NEW.completed_at IS NULL THEN
      NEW.completed_at := CURRENT_TIMESTAMP;
    END IF;

  ELSIF NEW.status = 'completed' AND OLD.status <> 'completed' THEN
    -- TRANSITION IN — the only moment a completion actually happens.
    IF NEW.completed_at IS NULL THEN
      NEW.completed_at := CURRENT_TIMESTAMP;
    END IF;

  ELSIF NEW.status <> 'completed' AND OLD.status = 'completed' THEN
    -- TRANSITION OUT — the row is no longer completed, so it has no completion moment.
    NEW.completed_at := NULL;
  END IF;

  -- Every other UPDATE falls through untouched. See the header: a legacy unstamped row stays
  -- NULL, a re-save cannot move the stamp, an explicit correction is honored.
  RETURN NEW;
END;
$$;


--
-- Name: FUNCTION tasks_stamp_completed_at(); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.tasks_stamp_completed_at() IS 'Stamps tasks.completed_at ON THE TRANSITION (migration 099, replaces the 094 body). INSERT born completed -> CURRENT_TIMESTAMP unless supplied. UPDATE crossing INTO completed -> CURRENT_TIMESTAMP unless supplied. UPDATE crossing OUT -> NULL. EVERY OTHER UPDATE IS UNTOUCHED: a legacy unstamped row stays NULL through unrelated edits instead of being stamped with today, a re-save cannot move a stamp forward, and an explicit correction (including to NULL) is honored.';


--
-- Name: tasks_sync_stage_status(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.tasks_sync_stage_status() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  -- (a) OVERRIDE STATUSES — blocked/cancelled are never rewritten by a stage-derivation pass.
  --
  -- blocked: an UPDATE leaves stage exactly as it is (carve-out, migration 101 — a task
  -- blocked while `claimed` resumes at `claimed`, unchanged by this migration). A bare INSERT
  -- with no stage supplied mints `draft` — NOT `ready` — because a blocked task is not
  -- pickable by construction and has no metadata.punch to pass the picker's gate (migration
  -- 103).
  --
  -- cancelled: stage is ALWAYS cleared to NULL, on INSERT or UPDATE alike, matching the
  -- column's own documented contract ("or NULL for a cancelled task", migration 101 line 71)
  -- and the one-time backfill's own mapping (cancelled -> NULL, migration 101 line 86). Before
  -- migration 103 this branch left stage untouched on UPDATE, so cancelling a task out of
  -- stage='ready' never cleared it from the pick lane — that contradiction is what this closes.
  IF NEW.status IN ('blocked', 'cancelled') THEN
    IF TG_OP = 'INSERT' AND NEW.stage IS NULL AND NEW.status = 'blocked' THEN
      NEW.stage := 'draft';
    END IF;
    IF NEW.status = 'cancelled' THEN
      NEW.stage := NULL;
    END IF;
    RETURN NEW;
  END IF;

  -- (b) STAGE WINS: an INSERT that supplies a stage, or an UPDATE that CHANGES it, derives
  -- status from stage. Checked before (c) so a call that sets BOTH stage and status has
  -- stage govern, per the contract ("stage wins if both changed"). UNCHANGED from migration 101.
  IF (TG_OP = 'INSERT' AND NEW.stage IS NOT NULL)
     OR (TG_OP = 'UPDATE' AND OLD.stage IS DISTINCT FROM NEW.stage) THEN
    NEW.status := CASE NEW.stage
                    WHEN 'draft'     THEN 'todo'
                    WHEN 'ready'     THEN 'todo'
                    WHEN 'claimed'    THEN 'in_progress'
                    WHEN 'verifying'  THEN 'in_progress'
                    WHEN 'evidence'   THEN 'in_progress'
                    WHEN 'merged'     THEN 'completed'
                    WHEN 'deployed'   THEN 'completed'
                    ELSE NEW.status
                  END;
    RETURN NEW;
  END IF;

  -- (c) LEGACY STATUS-ONLY WRITE: an UPDATE that changes status but not stage (a caller
  -- that has never heard of this column) derives stage from status, so an old MCP client
  -- or tenant stays truthful.
  --
  -- (d) INSERT with no stage supplied: an INSERT is a status "change" from nothing, so it
  -- takes the SAME derivation as (c) — a row born directly into e.g. status='completed'
  -- (a restore script, a seed, a legacy writer that has never heard of `stage`) derives
  -- stage='merged' rather than being left NULL, which is what made this a single shared
  -- branch rather than two: an INSERT-with-status is not a materially different event from
  -- an UPDATE-that-changes-status for the purpose of this derivation. UNCHANGED from
  -- migration 101 — neither rule (c) nor (d) can ever see status IN ('blocked', 'cancelled'),
  -- rule (a) has already RETURNed for those.
  IF (TG_OP = 'UPDATE' AND OLD.status IS DISTINCT FROM NEW.status)
     OR (TG_OP = 'INSERT' AND NEW.stage IS NULL) THEN
    NEW.stage := CASE NEW.status
                   WHEN 'todo'        THEN 'draft'
                   WHEN 'in_progress' THEN 'claimed'
                   WHEN 'completed'   THEN 'merged'
                   ELSE NEW.stage
                 END;
  END IF;

  RETURN NEW;
END;
$$;


--
-- Name: FUNCTION tasks_sync_stage_status(); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.tasks_sync_stage_status() IS 'Keeps tasks.stage and tasks.status in sync (migrations 101, 103, 107). stage is the source of truth: a stage-aware write derives status from stage (rule b, checked first so stage wins when both changed); a legacy status-only write, OR an INSERT naming no stage, derives stage from status (rules c/d, one shared branch — todo->draft, in_progress->claimed, completed->merged). todo derives draft, NEVER ready: ready is the picker pick lane and is reachable only by an explicit stage write that passed the punch completeness gate (migration 107). Override statuses (rule a): blocked leaves an existing stage untouched on UPDATE (carve-out) and mints a bare INSERT into draft; cancelled always clears stage to NULL. Named WITHOUT a trg_ prefix so it sorts, and therefore FIRES, before trg_tasks_closed_at_stamp (098) and trg_tasks_completed_at_stamp (094/099) in Postgres BEFORE-trigger name order; migrations 103 and 107 replaced the body in place and did not touch the trigger name or timing.';


--
-- Name: timeout_inactive_sessions(interval); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.timeout_inactive_sessions(timeout_threshold interval DEFAULT '01:00:00'::interval) RETURNS TABLE(session_id uuid, connection_id text, timed_out_at timestamp with time zone)
    LANGUAGE plpgsql
    AS $$
BEGIN
  RETURN QUERY
  UPDATE sessions s
  SET
    status = 'inactive',
    -- Floored: never below the session's own (app-clock) start. See header.
    ended_at = GREATEST(s.started_at, CURRENT_TIMESTAMP)
  WHERE s.status IN ('active', 'interrupted')
    AND s.last_activity_at IS NOT NULL
    AND s.last_activity_at < (CURRENT_TIMESTAMP - timeout_threshold)
    AND s.ended_at IS NULL
  RETURNING s.id, s.connection_id, GREATEST(s.started_at, CURRENT_TIMESTAMP);
END;
$$;


--
-- Name: FUNCTION timeout_inactive_sessions(timeout_threshold interval); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.timeout_inactive_sessions(timeout_threshold interval) IS 'Reap sessions idle beyond the threshold (active + interrupted). ended_at is FLOORED at started_at (GREATEST) because started_at is written from the app/Node clock while this writes the Postgres clock — an unfloored CURRENT_TIMESTAMP violates reasonable_session_duration under a Node-ahead skew larger than the threshold, and because this is one whole-table UPDATE, a single such row aborts the entire sweep. Migration 072.';


--
-- Name: update_bug_workflow_timestamp(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_bug_workflow_timestamp() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;


--
-- Name: update_complexity_analysis_session_summary(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_complexity_analysis_session_summary() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    -- Update the analysis session with summary statistics
    UPDATE complexity_analysis_sessions 
    SET 
        files_analyzed = (
            SELECT COUNT(DISTINCT file_path) 
            FROM file_complexity_summary 
            WHERE analysis_session_id = NEW.analysis_session_id
        ),
        functions_analyzed = (
            SELECT COUNT(*) 
            FROM cyclomatic_complexity_metrics 
            WHERE analysis_session_id = NEW.analysis_session_id
        ),
        complexity_metrics_calculated = (
            SELECT COUNT(*) 
            FROM cyclomatic_complexity_metrics 
            WHERE analysis_session_id = NEW.analysis_session_id
        ) + (
            SELECT COUNT(*) 
            FROM cognitive_complexity_metrics 
            WHERE analysis_session_id = NEW.analysis_session_id
        ) + (
            SELECT COUNT(*) 
            FROM halstead_complexity_metrics 
            WHERE analysis_session_id = NEW.analysis_session_id
        ),
        hotspots_identified = (
            SELECT COUNT(*) 
            FROM file_complexity_summary 
            WHERE analysis_session_id = NEW.analysis_session_id 
            AND is_complexity_hotspot = TRUE
        ),
        refactoring_opportunities = (
            SELECT COUNT(*) 
            FROM refactoring_opportunities 
            WHERE analysis_session_id = NEW.analysis_session_id
        ),
        avg_complexity_score = (
            SELECT AVG(overall_complexity_score) 
            FROM file_complexity_summary 
            WHERE analysis_session_id = NEW.analysis_session_id
        ),
        max_complexity_score = (
            SELECT MAX(overall_complexity_score) 
            FROM file_complexity_summary 
            WHERE analysis_session_id = NEW.analysis_session_id
        ),
        updated_at = CURRENT_TIMESTAMP
    WHERE id = NEW.analysis_session_id;
    
    RETURN NEW;
END;
$$;


--
-- Name: update_decision_outcome_status(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_decision_outcome_status() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    -- Calculate overall outcome status based on individual outcomes
    UPDATE technical_decisions SET
        outcome_status = (
            SELECT CASE 
                WHEN AVG(outcome_score) >= 8 THEN 'successful'
                WHEN AVG(outcome_score) <= 3 THEN 'failed'
                WHEN AVG(outcome_score) BETWEEN 4 AND 7 THEN 'mixed'
                ELSE 'unknown'
            END
            FROM decision_outcomes 
            WHERE decision_id = NEW.decision_id 
            AND outcome_status IN ('successful', 'failed', 'mixed')
        ),
        updated_at = CURRENT_TIMESTAMP
    WHERE id = NEW.decision_id;
    
    RETURN NEW;
END;
$$;


--
-- Name: update_git_branches_comprehensive(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_git_branches_comprehensive() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF TG_OP = 'INSERT' OR TG_OP = 'UPDATE' THEN
        -- Update branch statistics when commits are added/updated
        UPDATE git_branches
        SET
            current_commit_sha = NEW.commit_sha,
            last_commit_date = GREATEST(COALESCE(last_commit_date, NEW.author_date), NEW.author_date),
            total_commits = total_commits + CASE WHEN TG_OP = 'INSERT' THEN 1 ELSE 0 END
        WHERE project_id = NEW.project_id
        AND branch_name = NEW.branch_name;

        -- Set first commit date if this is the first commit
        UPDATE git_branches
        SET first_commit_date = NEW.author_date
        WHERE project_id = NEW.project_id
        AND branch_name = NEW.branch_name
        AND (first_commit_date IS NULL OR first_commit_date > NEW.author_date);

        -- Update full_ref_name if not set
        UPDATE git_branches
        SET full_ref_name = 'refs/heads/' || branch_name
        WHERE project_id = NEW.project_id
        AND branch_name = NEW.branch_name
        AND full_ref_name IS NULL;
    END IF;

    RETURN COALESCE(NEW, OLD);
END;
$$;


--
-- Name: update_metrics_timestamps(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_metrics_timestamps() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$;


--
-- Name: update_pattern_session_stats(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_pattern_session_stats() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    -- Update patterns_discovered count when patterns are added/removed
    UPDATE pattern_discovery_sessions 
    SET 
        patterns_discovered = (
            SELECT 
                (SELECT COUNT(*) FROM file_cooccurrence_patterns WHERE discovery_session_id = NEW.discovery_session_id AND is_active = TRUE) +
                (SELECT COUNT(*) FROM temporal_patterns WHERE discovery_session_id = NEW.discovery_session_id AND is_active = TRUE) +
                (SELECT COUNT(*) FROM developer_patterns WHERE discovery_session_id = NEW.discovery_session_id AND is_active = TRUE) +
                (SELECT COUNT(*) FROM change_magnitude_patterns WHERE discovery_session_id = NEW.discovery_session_id AND is_active = TRUE) +
                (SELECT COUNT(*) FROM pattern_insights WHERE discovery_session_id = NEW.discovery_session_id AND is_active = TRUE)
        ),
        updated_at = CURRENT_TIMESTAMP
    WHERE id = NEW.discovery_session_id;
    
    RETURN NEW;
END;
$$;


--
-- Name: update_session_activity(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_session_activity() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  -- Only update last_activity_at if session is active
  IF NEW.status = 'active' THEN
    NEW.last_activity_at = CURRENT_TIMESTAMP;
  END IF;

  RETURN NEW;
END;
$$;


--
-- Name: update_sessions_updated_at(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_sessions_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$;


--
-- Name: update_tasks_updated_at(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_tasks_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$;


--
-- Name: update_updated_at_column(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_updated_at_column() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$;


--
-- Name: update_user_sessions_updated_at(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.update_user_sessions_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    NEW.updated_at = NOW();
    NEW.last_activity = NOW();
    RETURN NEW;
END;
$$;


--
-- Name: validate_code_analysis_session(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.validate_code_analysis_session() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    -- Validate correlation confidence
    IF NEW.session_correlation_confidence IS NOT NULL AND 
       (NEW.session_correlation_confidence < 0 OR NEW.session_correlation_confidence > 1) THEN
        RAISE EXCEPTION 'session_correlation_confidence must be between 0 and 1';
    END IF;
    
    -- Validate performance metrics
    IF NEW.cache_hit_rate IS NOT NULL AND 
       (NEW.cache_hit_rate < 0 OR NEW.cache_hit_rate > 1) THEN
        RAISE EXCEPTION 'cache_hit_rate must be between 0 and 1';
    END IF;
    
    -- Auto-set session correlation if development_session_id is provided
    IF NEW.development_session_id IS NOT NULL AND NEW.session_correlation_confidence = 0 THEN
        NEW.session_correlation_confidence := 0.9; -- High confidence for explicit linking
    END IF;
    
    -- Auto-detect trigger context
    IF NEW.trigger_type = 'manual' AND NEW.development_session_id IS NOT NULL THEN
        NEW.trigger_type := 'session_start';
        NEW.auto_triggered := FALSE;
    END IF;
    
    -- Calculate total analysis duration if components are provided
    IF NEW.parse_duration_ms > 0 AND NEW.database_duration_ms > 0 THEN
        NEW.analysis_duration_ms := NEW.parse_duration_ms + NEW.database_duration_ms;
    END IF;
    
    -- Set git status clean flag based on working directory
    IF NEW.working_directory IS NOT NULL AND NEW.git_status_clean IS NULL THEN
        -- This would be set by the analysis service based on actual git status
        NEW.git_status_clean := FALSE; -- Conservative default
    END IF;
    
    RETURN NEW;
END;
$$;


--
-- Name: validate_git_commits_normalized(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.validate_git_commits_normalized() RETURNS trigger
    LANGUAGE plpgsql
    AS $_$
BEGIN
    -- Auto-generate tree_sha validation
    IF NEW.tree_sha IS NOT NULL AND NEW.tree_sha !~ '^[a-f0-9]{40}$' THEN
        RAISE EXCEPTION 'Invalid tree SHA format: %', NEW.tree_sha;
    END IF;

    -- Auto-set analysis defaults
    NEW.is_analyzed := COALESCE(NEW.is_analyzed, FALSE);
    NEW.analysis_version := COALESCE(NEW.analysis_version, 1);
    NEW.first_seen := COALESCE(NEW.first_seen, CURRENT_TIMESTAMP);

    -- Auto-detect repository URL from project if not set
    IF NEW.repository_url IS NULL THEN
        SELECT git_repo_url INTO NEW.repository_url
        FROM projects WHERE id = NEW.project_id;
    END IF;

    RETURN NEW;
END;
$_$;


--
-- Name: _aidis_migrations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public._aidis_migrations (
    id integer NOT NULL,
    filename character varying(255) NOT NULL,
    migration_number integer NOT NULL,
    applied_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    checksum character varying(64)
);


--
-- Name: _aidis_migrations_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public._aidis_migrations_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: _aidis_migrations_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public._aidis_migrations_id_seq OWNED BY public._aidis_migrations.id;


--
-- Name: account; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.account (
    id text NOT NULL,
    "accountId" text NOT NULL,
    "providerId" text NOT NULL,
    "userId" text NOT NULL,
    "accessToken" text,
    "refreshToken" text,
    "idToken" text,
    "accessTokenExpiresAt" timestamp with time zone,
    "refreshTokenExpiresAt" timestamp with time zone,
    scope text,
    password text,
    "createdAt" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp with time zone NOT NULL
);


--
-- Name: active_thread_anchors; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.active_thread_anchors (
    project_id uuid NOT NULL,
    session_key text NOT NULL,
    task_id uuid,
    decision_id uuid,
    set_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: TABLE active_thread_anchors; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.active_thread_anchors IS 'Durable/honest active-thread anchor (reliable-auto-threading ST-3). DB-authoritative per-session anchor; in-memory sessionStates is a cache. Keyed by (project_id, session_key); TTL computed at read from set_at; D2 project-fallback via the (project_id, updated_at DESC) index.';


--
-- Name: COLUMN active_thread_anchors.session_key; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.active_thread_anchors.session_key IS 'Per-session handle: resolved DB session id when bound, else the connection id. TEXT (not a FK) — a raw connection id has no sessions row.';


--
-- Name: COLUMN active_thread_anchors.set_at; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.active_thread_anchors.set_at IS 'Anchor establishment time. TTL (ANCHOR_TTL_MS) is measured from here at READ; preserved across merge upserts.';


--
-- Name: actor_project_defaults; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.actor_project_defaults (
    actor text NOT NULL,
    project_id uuid NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: TABLE actor_project_defaults; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.actor_project_defaults IS 'Actor-keyed current-project: one durable current-project per derived actor, replacing the connection-keyed in-memory slot when MANDREL_ACTOR_PROJECT_STATE_ENABLED=true. Never holds the anonymous actor.';


--
-- Name: COLUMN actor_project_defaults.actor; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.actor_project_defaults.actor IS 'Normalized derived actor (composite <sub>/<handle> kept whole). The anonymous/absent actor is never written — a shared-literal key here would recreate the shared-slot leak.';


--
-- Name: admin_users; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.admin_users (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    username character varying(50) NOT NULL,
    email character varying(100) NOT NULL,
    password_hash character varying(255),
    role character varying(20) DEFAULT 'admin'::character varying,
    is_active boolean DEFAULT true,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    last_login timestamp without time zone,
    theme character varying(20) DEFAULT 'light'::character varying,
    must_change_password boolean DEFAULT false NOT NULL,
    default_project_id uuid,
    auth_user_id text,
    kind text DEFAULT 'human'::text NOT NULL,
    owner_principal_id uuid,
    CONSTRAINT admin_users_has_credential_check CHECK (((kind <> 'human'::text) OR (password_hash IS NOT NULL) OR (auth_user_id IS NOT NULL))),
    CONSTRAINT admin_users_kind_check CHECK ((kind = ANY (ARRAY['human'::text, 'agent'::text, 'service'::text]))),
    CONSTRAINT admin_users_theme_check CHECK (((theme)::text = ANY (ARRAY[('light'::character varying)::text, ('dark'::character varying)::text])))
);


--
-- Name: analysis_session_links; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.analysis_session_links (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    analysis_session_id uuid NOT NULL,
    development_session_id uuid,
    context_id uuid,
    decision_id uuid,
    link_type character varying(50) DEFAULT 'analysis'::character varying,
    confidence_score double precision DEFAULT 1.0,
    time_correlation_score double precision DEFAULT 0.0,
    content_correlation_score double precision DEFAULT 0.0,
    git_correlation_score double precision DEFAULT 0.0,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    created_by character varying(100),
    metadata jsonb DEFAULT '{}'::jsonb,
    CONSTRAINT analysis_session_links_confidence_score_check CHECK (((confidence_score >= (0)::double precision) AND (confidence_score <= (1)::double precision))),
    CONSTRAINT analysis_session_links_link_type_check CHECK (((link_type)::text = ANY (ARRAY[('analysis'::character varying)::text, ('validation'::character varying)::text, ('impact_assessment'::character varying)::text, ('quality_check'::character varying)::text, ('pre_commit'::character varying)::text, ('post_commit'::character varying)::text, ('debugging'::character varying)::text, ('refactoring'::character varying)::text])))
);


--
-- Name: analytics_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.analytics_events (
    event_id uuid DEFAULT gen_random_uuid() NOT NULL,
    "timestamp" timestamp with time zone DEFAULT now() NOT NULL,
    actor character varying(20) NOT NULL,
    project_id uuid,
    session_id uuid,
    context_id uuid,
    event_type character varying(50) NOT NULL,
    payload jsonb,
    status character varying(20),
    duration_ms integer,
    tags text[],
    ai_model_used character varying(100),
    prompt_tokens integer,
    completion_tokens integer,
    feedback integer,
    metadata jsonb
);


--
-- Name: TABLE analytics_events; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.analytics_events IS 'Canonical event logging table for AIDIS analytics tracking';


--
-- Name: analyzer_versions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.analyzer_versions (
    analyzer_name text NOT NULL,
    version text NOT NULL,
    params jsonb,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now()
);


--
-- Name: TABLE analyzer_versions; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.analyzer_versions IS 'Analyzer algorithm versions for reproducibility and recomputation';


--
-- Name: COLUMN analyzer_versions.params; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.analyzer_versions.params IS 'Frozen algorithm parameters (weights, regex patterns, etc.)';


--
-- Name: api_tokens; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.api_tokens (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    name character varying(100) NOT NULL,
    token_hash character(64) NOT NULL,
    display_prefix character varying(16) NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_used_at timestamp with time zone,
    revoked_at timestamp with time zone,
    expires_at timestamp with time zone,
    role character varying(16) DEFAULT 'full'::character varying NOT NULL,
    CONSTRAINT api_tokens_name_nonblank_check CHECK ((length(btrim((name)::text)) > 0)),
    CONSTRAINT api_tokens_role_check CHECK (((role)::text = ANY ((ARRAY['full'::character varying, 'worker'::character varying, 'critic'::character varying])::text[]))),
    CONSTRAINT api_tokens_token_hash_hex_check CHECK ((token_hash ~ '^[0-9a-f]{64}$'::text))
);


--
-- Name: auth_tokens; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.auth_tokens (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    token_id uuid NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    invalidated_at timestamp with time zone,
    last_used_at timestamp with time zone,
    auth_session_id text
);


--
-- Name: belief_adjudication_attempts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.belief_adjudication_attempts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid,
    scope text NOT NULL,
    outcome text NOT NULL,
    pair_key text,
    a_id uuid,
    b_id uuid,
    source_id uuid,
    provider text,
    model text,
    failed_stage text,
    failed_tier text,
    error_class text,
    http_status integer,
    error_message text,
    duration_ms integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT belief_adjudication_attempts_failed_stage_check CHECK ((failed_stage = ANY (ARRAY['provider'::text, 'provider_init'::text, 'pairing'::text, 'derivation'::text, 'persist'::text, 'unknown'::text]))),
    CONSTRAINT belief_adjudication_attempts_failed_tier_check CHECK ((failed_tier = ANY (ARRAY['tier1'::text, 'tier2'::text, 'single'::text]))),
    CONSTRAINT belief_adjudication_attempts_outcome_check CHECK ((outcome = ANY (ARRAY['completed'::text, 'failed'::text]))),
    CONSTRAINT belief_adjudication_attempts_scope_check CHECK ((scope = ANY (ARRAY['pair'::text, 'neighbourhood'::text])))
);


--
-- Name: TABLE belief_adjudication_attempts; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.belief_adjudication_attempts IS 'Belief layer. APPEND-ONLY attempt ledger: one row per adjudication ATTEMPT, written for BOTH outcomes (completed/failed), at two scopes (pair | neighbourhood). Makes the pipeline MISS RATE computable from ONE query over ONE population — belief_adjudications and belief_adjudication_costs can only ever record successes, so neither can report its own miss rate. Failure attribution: failed_stage / failed_tier / http_status. Written fail-safe in src/services/belief/attemptLedger.ts.';


--
-- Name: belief_adjudication_costs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.belief_adjudication_costs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid,
    pair_key text,
    tier text NOT NULL,
    provider text NOT NULL,
    model text NOT NULL,
    input_tokens integer DEFAULT 0 NOT NULL,
    output_tokens integer DEFAULT 0 NOT NULL,
    cache_creation_tokens integer DEFAULT 0 NOT NULL,
    cache_read_tokens integer DEFAULT 0 NOT NULL,
    cost_usd numeric(14,8) DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT belief_adjudication_costs_tier_check CHECK ((tier = ANY (ARRAY['tier1'::text, 'tier2'::text, 'single'::text])))
);


--
-- Name: TABLE belief_adjudication_costs; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.belief_adjudication_costs IS 'Belief layer (Phase 4, BL-10). APPEND-ONLY cost ledger: one row per REAL adjudication LLM call (tiered writes tier1 always + tier2 on escalation; single modes write one). cost_usd = tokens x per-model rate (config/beliefCostConfig.ts). Source for the $/day rollup + runaway alarm. Distinct from belief_adjudications (an upserting verdict snapshot — wrong for money). Tier vocab single-sourced in src/services/belief/types.ts.';


--
-- Name: belief_adjudications; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.belief_adjudications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid,
    pair_key text NOT NULL,
    a_id uuid NOT NULL,
    a_type text NOT NULL,
    b_id uuid NOT NULL,
    b_type text NOT NULL,
    same_subject boolean NOT NULL,
    subject text,
    verdict text NOT NULL,
    direction text DEFAULT 'none'::text NOT NULL,
    mode text DEFAULT 'none'::text NOT NULL,
    confidence numeric(4,3),
    rationale text,
    cosine numeric(6,5),
    provider text NOT NULL,
    model text NOT NULL,
    derived_action text NOT NULL,
    no_edge_reason text,
    minted_edge_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    adjudicated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT belief_adjudications_a_type_check CHECK ((a_type = ANY (ARRAY['context'::text, 'decision'::text, 'task'::text]))),
    CONSTRAINT belief_adjudications_b_type_check CHECK ((b_type = ANY (ARRAY['context'::text, 'decision'::text, 'task'::text]))),
    CONSTRAINT belief_adjudications_derived_action_check CHECK ((derived_action = ANY (ARRAY['mint_supersedes'::text, 'soft_possibly_superseded'::text, 'none'::text]))),
    CONSTRAINT belief_adjudications_direction_check CHECK ((direction = ANY (ARRAY['a_supersedes_b'::text, 'b_supersedes_a'::text, 'none'::text]))),
    CONSTRAINT belief_adjudications_mode_check CHECK ((mode = ANY (ARRAY['replaced'::text, 'fallback_retained'::text, 'none'::text]))),
    CONSTRAINT belief_adjudications_verdict_check CHECK ((verdict = ANY (ARRAY['supersedes'::text, 'contests'::text, 'restates'::text, 'unrelated'::text])))
);


--
-- Name: TABLE belief_adjudications; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.belief_adjudications IS 'Belief layer (Phase 4). One row per pairwise adjudicator verdict — audit trail + idempotency (pair_key,provider,model) + labeled-set feeder. Supersedes edges live in links; this records why each was/wasn''t minted. Verdict vocabulary single-sourced in src/services/belief/types.ts.';


--
-- Name: COLUMN belief_adjudications.minted_edge_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.belief_adjudications.minted_edge_id IS 'The links row id of the supersedes edge this verdict minted, or NULL. ENFORCED since migration 096 by belief_adjudications_minted_edge_id_fkey (ON DELETE SET NULL): retracting the edge nulls this pointer automatically and keeps the adjudication as the audit record. Before 096 this was a comment-only claim and 30 prod rows pointed at links rows that no longer existed.';


--
-- Name: branch_memberships; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.branch_memberships (
    record_id uuid NOT NULL,
    record_type text NOT NULL,
    spine_id uuid NOT NULL,
    spine_type text NOT NULL,
    attached_to_id uuid NOT NULL,
    attached_to_type text NOT NULL,
    source text NOT NULL,
    project_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT branch_memberships_attached_to_type_check CHECK ((attached_to_type = ANY (ARRAY['context'::text, 'decision'::text, 'task'::text]))),
    CONSTRAINT branch_memberships_not_self CHECK ((record_id <> spine_id)),
    CONSTRAINT branch_memberships_record_type_check CHECK ((record_type = ANY (ARRAY['context'::text, 'decision'::text, 'task'::text]))),
    CONSTRAINT branch_memberships_source_check CHECK ((source = ANY (ARRAY['recorded'::text, 'legacy-approx'::text, 'assigned'::text]))),
    CONSTRAINT branch_memberships_spine_type_check CHECK ((spine_type = ANY (ARRAY['context'::text, 'decision'::text, 'task'::text])))
);


--
-- Name: TABLE branch_memberships; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.branch_memberships IS 'WHICH BRANCH EACH WRITE BELONGS TO (SK2, made correctable by P3). One row per record. Written by services/positionalMint.ts at the membership decision — INDEPENDENTLY of edge minting, because the `informs` edge it also mints can be deduped away by an earlier tag mint on the same (from,to,edge_type) triple and membership must not ride on that. It is also written and MOVED by branch_assign, and DELETED by branch_unassign, both of which append to branch_membership_moves; created_at is never touched by a move, because it is the branch''s write-order key. PK on record_id encodes the model: a record belongs to one branch. Read through the branch_membership VIEW, which is the single predicate both mcp-server (services/branchMembership.ts -> branch_history) and mandrel-command (services/treewalkerTiers.ts getBranches) go through.';


--
-- Name: COLUMN branch_memberships.spine_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.branch_memberships.spine_id IS 'The branch ROOT — branch_positions.spine_id of the position that was open when this record was written. NOT attached_to_id: a capture attaches to the position TIP, which may be an earlier member.';


--
-- Name: COLUMN branch_memberships.source; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.branch_memberships.source IS '''recorded'' (from the live position at mint time — a fact, written by positionalMint) | ''assigned'' (a human DECLARED this branch after the fact via branch_assign — also a fact, and the audit trail is branch_membership_moves) | ''legacy-approx'' (migration 086 backfill from a pre-migration position edge''s to_id — correct for a directly-attached write, WRONG in the under-counting direction for a tip-chained one, and unrecoverable). Consumers MUST surface the APPROXIMATE one: branch_history reports approximateMembers / possiblyIncomplete / exact. Which values are approximate is defined in ONE place, config/membershipSourceConfig.ts MEMBERSHIP_SOURCE_TRUST — never as `source <> ''recorded''`, which would classify a declared assignment as an approximation.';


--
-- Name: links; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.links (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    from_id uuid NOT NULL,
    from_type text NOT NULL,
    to_id uuid NOT NULL,
    to_type text NOT NULL,
    edge_type text NOT NULL,
    project_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by text,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    mint_via text NOT NULL,
    provenance_class text GENERATED ALWAYS AS (
CASE
    WHEN (mint_via = ANY (ARRAY['tag'::text, 'links-param'::text, 'task-dependencies'::text, 'decision-evidence'::text, 'decision-superseded-by'::text, 'parent-task-param'::text, 'position'::text, 'trunk-ref'::text, 'named-ref'::text, 'handoff-timeline'::text, 'link-tool'::text])) THEN 'declared'::text
    WHEN (mint_via = ANY (ARRAY['inference'::text, 'belief-adjudication'::text, 'anchor'::text])) THEN 'guessed'::text
    ELSE 'unclassified'::text
END) STORED,
    CONSTRAINT links_edge_type_check CHECK ((edge_type = ANY (ARRAY['decided_by'::text, 'caused'::text, 'built_by'::text, 'supersedes'::text, 'possibly_supersedes'::text, 'learned_from'::text, 'proposed_by'::text, 'informs'::text, 'produced_outcome'::text, 'depends_on'::text, 'subtask_of'::text, 'worked_on'::text, 'related_to'::text]))),
    CONSTRAINT links_from_type_check CHECK ((from_type = ANY (ARRAY['context'::text, 'decision'::text, 'task'::text]))),
    CONSTRAINT links_mint_via_nonempty CHECK ((btrim(mint_via) <> ''::text)),
    CONSTRAINT links_supersedes_declared_only CHECK (((edge_type <> 'supersedes'::text) OR (provenance_class = 'declared'::text))),
    CONSTRAINT links_to_type_check CHECK ((to_type = ANY (ARRAY['context'::text, 'decision'::text, 'task'::text])))
);


--
-- Name: TABLE links; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.links IS 'Typed-edge graph (Mandrel Core Redesign T2a). Directed, bidirectionally-indexed, repairable edges between contexts/decisions/tasks. Edges carry STRUCTURE; tags carry labels. edge_type domain is single-sourced in src/config/edgeTypes.ts.';


--
-- Name: COLUMN links.edge_type; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.links.edge_type IS 'Typed edge value. Allowed set = src/config/edgeTypes.ts EDGE_TYPES (DB CHECK kept in sync by the typedEdges contract test).';


--
-- Name: COLUMN links.created_by; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.links.created_by IS 'Edge provenance: auto:<tool> (minted at write-time), link (explicit link tool), or backfill.';


--
-- Name: COLUMN links.mint_via; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.links.mint_via IS 'THE mint-path label: which derivation path chose this edge''s target. Vocabulary: src/config/edgeProvenanceConfig.ts (EDGE_MINT_VIA, mintable) + LEGACY_ONLY_MINT_VIA (anchor, legacy-unlabeled — historical only). NOT NULL: an edge that names no mint path cannot be written, by any client. provenance_class is GENERATED from this column.';


--
-- Name: COLUMN links.provenance_class; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.links.provenance_class IS 'THE declared-vs-guessed classification, GENERATED from mint_via (SK4, supersedes the created_by CASE of migrations 079/081 as the single source). declared = the target was explicitly named; guessed = the system inferred it; unclassified = fail-closed (unknown via, or the closed legacy-unlabeled class).';


--
-- Name: CONSTRAINT links_supersedes_declared_only ON links; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON CONSTRAINT links_supersedes_declared_only ON public.links IS 'AN INFERRED EDGE MUST NEVER BE ABLE TO MAKE A RECORD INVISIBLE. `supersedes` is an EXCLUSION predicate in projectBriefing.ts, so only a DECLARED edge (a human/agent explicitly named the target) may carry it; an inferred supersession belongs in `possibly_supersedes`, which annotates and demotes but never hides. provenance_class is the GENERATED classifier from migration 085 — this constraint reads it rather than re-listing the mint_via vocabulary, so the two cannot drift.';


--
-- Name: branch_membership; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.branch_membership AS
 SELECT bm.record_id AS id,
    bm.record_id AS member_id,
    bm.record_type AS member_type,
    bm.spine_id,
    bm.spine_type,
    bm.attached_to_id,
    bm.attached_to_type,
    bm.source AS spine_source,
    bm.project_id,
    bm.created_at,
    l.edge_type,
    l.created_by,
    l.mint_via,
    l.provenance_class
   FROM (public.branch_memberships bm
     LEFT JOIN public.links l ON (((l.from_id = bm.record_id) AND (l.to_id = bm.attached_to_id) AND (l.edge_type = 'informs'::text))));


--
-- Name: VIEW branch_membership; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON VIEW public.branch_membership IS 'THE branch-membership predicate, in one place (SK2). A record is a member of a branch iff `branch_memberships` says so: one row per record, written by positionalMint at the membership decision. spine_id is the branch ROOT — NOT attached_to_id, which is where the graph edge points (the root for a create, the branch TIP for a capture). Flat equality, no traversal: `spine_id = <root> AND project_id = <p>`. edge_type/mint_via/provenance_class/created_by come from a LEFT JOIN to the surviving `informs` edge and describe THAT edge, not membership — they are frequently mint_via=''tag'' (an earlier tag mint won the ON CONFLICT triple) and may be NULL (the edge was unlinked); neither makes the record any less a member. spine_source flags pre-086 rows as ''legacy-approx'' — consumers must surface that, not hide it. Consumers: mcp-server services/branchMembership.ts (branch_history) and mandrel-command services/treewalkerTiers.ts getBranches, which compute the SAME set.';


--
-- Name: branch_membership_moves; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.branch_membership_moves (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    record_id uuid NOT NULL,
    project_id uuid NOT NULL,
    from_spine_id uuid,
    to_spine_id uuid,
    actor text NOT NULL,
    moved_at timestamp with time zone DEFAULT now() NOT NULL,
    reason text,
    CONSTRAINT branch_membership_moves_has_an_end CHECK (((from_spine_id IS NOT NULL) OR (to_spine_id IS NOT NULL))),
    CONSTRAINT branch_membership_moves_not_noop CHECK ((from_spine_id IS DISTINCT FROM to_spine_id))
);


--
-- Name: TABLE branch_membership_moves; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.branch_membership_moves IS 'APPEND-ONLY AUDIT of every change to a record''s branch membership (P3). One row per branch_assign / branch_unassign that actually changed something. Never updated, never deleted by the product. NOT foreign-keyed to branch_memberships on purpose: an unassign deletes that row and this trace must outlive it. from_spine_id IS NULL = the record had no membership before (a first assign); to_spine_id IS NULL = the membership was REMOVED. Read back with branch_history / readMembershipMoves — branch_memberships.source=''assigned'' is the DENORMALIZED summary of this log on the hot read path, not a second source of truth: this table is the truth.';


--
-- Name: COLUMN branch_membership_moves.from_spine_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.branch_membership_moves.from_spine_id IS 'The branch the record was a member of BEFORE this event, or NULL if it was a member of nothing (a first assign, not a move).';


--
-- Name: COLUMN branch_membership_moves.to_spine_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.branch_membership_moves.to_spine_id IS 'The branch the record is a member of AFTER this event, or NULL if the membership was REMOVED (branch_unassign). The removal case is why this is a log and not a previous_spine_id column.';


--
-- Name: COLUMN branch_membership_moves.actor; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.branch_membership_moves.actor IS 'The X-Actor-ID that made the change, or the configured stand-in when the caller presented none (MEMBERSHIP_MOVE_CONFIG.unknownActor). Any actor scoped to the project may reassign any record in it (Operator''s call) — there is no per-record ownership model, consistent with link/unlink; this column is what makes that accountable.';


--
-- Name: branch_names; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.branch_names (
    project_id uuid NOT NULL,
    name text NOT NULL,
    spine_id uuid NOT NULL,
    spine_type text NOT NULL,
    is_alias boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT branch_names_spine_type_check CHECK ((spine_type = ANY (ARRAY['context'::text, 'decision'::text, 'task'::text])))
);


--
-- Name: branch_positions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.branch_positions (
    project_id uuid NOT NULL,
    session_key text NOT NULL,
    spine_id uuid NOT NULL,
    spine_type text NOT NULL,
    opened_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    origin text DEFAULT 'declared'::text NOT NULL,
    tip_id uuid,
    tip_type text,
    member_writes integer DEFAULT 0 NOT NULL,
    CONSTRAINT branch_positions_declared_has_no_tip_check CHECK (((origin <> ALL (ARRAY['declared'::text, 'byproduct'::text])) OR (tip_id IS NULL))),
    CONSTRAINT branch_positions_origin_check CHECK ((origin = ANY (ARRAY['declared'::text, 'auto'::text, 'byproduct'::text, 'trunk'::text]))),
    CONSTRAINT branch_positions_spine_type_check CHECK ((spine_type = ANY (ARRAY['context'::text, 'decision'::text, 'task'::text]))),
    CONSTRAINT branch_positions_tip_pair_check CHECK (((tip_id IS NULL) = (tip_type IS NULL))),
    CONSTRAINT branch_positions_tip_type_check CHECK (((tip_type IS NULL) OR (tip_type = ANY (ARRAY['context'::text, 'decision'::text, 'task'::text]))))
);


--
-- Name: TABLE branch_positions; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.branch_positions IS 'PHASE 1 positional membership: the per-(project, session) CURRENT BRANCH. Every write made while positioned stamps a declared informs edge (created_by auto:positional) to the spine. Keyed exactly like active_thread_anchors (the X-Connection-ID isolation shape); NO TTL — a position lives until branch_close or re-open. spine_id is a soft reference (context/decision/task span three tables).';


--
-- Name: COLUMN branch_positions.origin; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.branch_positions.origin IS 'HOW this position came to exist, and which rule set governs it (082 + 084/an earlier task): declared = branch_open, a stated stance; byproduct = task_claim or task_update(in_progress), work-start inferred from another act — mints identically to declared but YIELDS to a declared position rather than overwriting it; auto = opened as a byproduct of a create by an unpositioned session (R1); trunk = the session fanned out (R2) and reverted, minting nothing until a declared act (R5). For trunk rows spine_id retains the record reverted FROM — provenance, not a position. Rows predating 084 carry declared and are therefore protected, which is the conservative direction.';


--
-- Name: COLUMN branch_positions.tip_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.branch_positions.tip_id IS 'R3/R4 TIP: the deepest record on an auto branch. NULL means tip = root (spine_id), which is why declared positions behave exactly as in P1. Membership from a cross-type create is minted to the ROOT, not the tip, to stay inside recall_thread defaultDepth.';


--
-- Name: COLUMN branch_positions.member_writes; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.branch_positions.member_writes IS 'R2 virginity counter: member writes made from this position. Zero = VIRGIN; a second same-type create on a still-virgin auto position is fan-out (coordinator), not depth.';


--
-- Name: bug_workflow_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.bug_workflow_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    workflow_id uuid NOT NULL,
    sequence integer NOT NULL,
    action character varying(50) NOT NULL,
    details jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: bug_workflows; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.bug_workflows (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_path text NOT NULL,
    state character varying(50) DEFAULT 'draft'::character varying NOT NULL,
    bug_report jsonb NOT NULL,
    analysis jsonb,
    review jsonb,
    implementation jsonb,
    failure_reason text,
    failure_stage character varying(50),
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    failed_at timestamp with time zone,
    branch_name text,
    CONSTRAINT valid_state CHECK (((state)::text = ANY (ARRAY[('draft'::character varying)::text, ('submitted'::character varying)::text, ('analyzing'::character varying)::text, ('proposed'::character varying)::text, ('reviewing'::character varying)::text, ('approved'::character varying)::text, ('changes_requested'::character varying)::text, ('rejected'::character varying)::text, ('implementing'::character varying)::text, ('verifying'::character varying)::text, ('completed'::character varying)::text, ('failed'::character varying)::text])))
);


--
-- Name: COLUMN bug_workflows.branch_name; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.bug_workflows.branch_name IS 'Optional git branch name for committing fixes. When specified, the implementation phase commits changes to this branch.';


--
-- Name: code_analysis_sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.code_analysis_sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    analyzer_agent_id uuid,
    session_type character varying(100) DEFAULT 'full'::character varying NOT NULL,
    files_analyzed text[] DEFAULT '{}'::text[],
    components_found integer DEFAULT 0,
    dependencies_found integer DEFAULT 0,
    analysis_duration_ms integer,
    status character varying(50) DEFAULT 'completed'::character varying NOT NULL,
    error_message text,
    metadata jsonb DEFAULT '{"triggers": {}, "git_context": {}, "performance": {}, "analysis_config": {}, "session_context": {}}'::jsonb,
    started_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    completed_at timestamp with time zone,
    commit_sha character varying(40),
    branch_name character varying(255),
    working_directory text,
    git_status_clean boolean,
    development_session_id uuid,
    session_correlation_confidence double precision DEFAULT 0.0,
    analysis_context text,
    files_changed_count integer DEFAULT 0,
    new_components_count integer DEFAULT 0,
    updated_components_count integer DEFAULT 0,
    deleted_components_count integer DEFAULT 0,
    cache_hit_rate double precision DEFAULT 0.0,
    parse_duration_ms integer DEFAULT 0,
    database_duration_ms integer DEFAULT 0,
    trigger_type character varying(100) DEFAULT 'manual'::character varying,
    triggered_by_agent uuid,
    auto_triggered boolean DEFAULT false,
    trigger_metadata jsonb DEFAULT '{}'::jsonb,
    analysis_scope character varying(100) DEFAULT 'full'::character varying,
    target_files text[] DEFAULT '{}'::text[],
    excluded_patterns text[] DEFAULT '{}'::text[],
    language_filter character varying(50),
    total_complexity_delta integer DEFAULT 0,
    total_loc_delta integer DEFAULT 0,
    dependency_changes_count integer DEFAULT 0,
    quality_score double precision,
    analyzer_version character varying(50) DEFAULT '1.0.0'::character varying,
    schema_version integer DEFAULT 1,
    compatibility_flags jsonb DEFAULT '{}'::jsonb,
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT code_analysis_sessions_analysis_scope_check CHECK (((analysis_scope)::text = ANY (ARRAY[('full'::character varying)::text, ('incremental'::character varying)::text, ('targeted'::character varying)::text, ('file_specific'::character varying)::text, ('commit_diff'::character varying)::text, ('branch_diff'::character varying)::text]))),
    CONSTRAINT code_analysis_sessions_session_correlation_confidence_check CHECK (((session_correlation_confidence >= (0)::double precision) AND (session_correlation_confidence <= (1)::double precision))),
    CONSTRAINT code_analysis_sessions_trigger_type_check CHECK (((trigger_type)::text = ANY (ARRAY[('manual'::character varying)::text, ('commit_hook'::character varying)::text, ('file_watch'::character varying)::text, ('scheduled'::character varying)::text, ('session_start'::character varying)::text, ('request_analysis'::character varying)::text, ('git_status_change'::character varying)::text, ('branch_switch'::character varying)::text, ('api_request'::character varying)::text, ('test_scenario'::character varying)::text, ('integration_test'::character varying)::text])))
);


--
-- Name: code_components; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.code_components (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    file_path text NOT NULL,
    component_type character varying(100) NOT NULL,
    name character varying(500) NOT NULL,
    signature text,
    start_line integer,
    end_line integer,
    complexity_score integer DEFAULT 0,
    lines_of_code integer DEFAULT 0,
    documentation text,
    is_exported boolean DEFAULT false,
    is_deprecated boolean DEFAULT false,
    tags text[] DEFAULT '{}'::text[],
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    analyzed_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    last_modified_commit character varying(40),
    creation_commit character varying(40),
    modification_frequency integer DEFAULT 0,
    last_analysis_session_id uuid,
    analysis_frequency integer DEFAULT 0
);


--
-- Name: code_dependencies; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.code_dependencies (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    from_component_id uuid NOT NULL,
    to_component_id uuid,
    dependency_type character varying(100) NOT NULL,
    import_path text,
    import_alias character varying(255),
    is_external boolean DEFAULT false,
    confidence_score double precision DEFAULT 1.0,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP
);


--
-- Name: commit_session_links; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.commit_session_links (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    commit_id uuid NOT NULL,
    session_id uuid NOT NULL,
    link_type character varying(50) DEFAULT 'contributed'::character varying,
    confidence_score numeric(3,2) DEFAULT 0.50,
    context_ids uuid[] DEFAULT '{}'::uuid[],
    decision_ids uuid[] DEFAULT '{}'::uuid[],
    time_proximity_minutes integer,
    author_match boolean DEFAULT false,
    content_similarity numeric(3,2),
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    relevant_context_ids uuid[] DEFAULT '{}'::uuid[],
    created_by character varying(100),
    CONSTRAINT commit_session_links_confidence_score_check CHECK (((confidence_score >= 0.0) AND (confidence_score <= 1.0))),
    CONSTRAINT commit_session_links_link_type_check CHECK (((link_type)::text = ANY (ARRAY[('contributed'::character varying)::text, ('reviewed'::character varying)::text, ('planned'::character varying)::text, ('discussed'::character varying)::text, ('debugged'::character varying)::text, ('tested'::character varying)::text, ('mentioned'::character varying)::text, ('related'::character varying)::text])))
);


--
-- Name: complexity_metrics; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.complexity_metrics (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    spindle_id uuid NOT NULL,
    char_count integer NOT NULL,
    word_count integer NOT NULL,
    sentence_count integer NOT NULL,
    paragraph_count integer NOT NULL,
    nesting_depth integer,
    branching_factor integer,
    reasoning_layers integer,
    causal_chain_length integer,
    thinking_duration_ms integer,
    chars_per_second numeric(6,2),
    structural_complexity_score numeric(5,2),
    cognitive_complexity_score numeric(5,2),
    overall_complexity_score numeric(5,2),
    analyzer_version text DEFAULT 'complexity-v1'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT complexity_metrics_cognitive_complexity_score_check CHECK (((cognitive_complexity_score >= (0)::numeric) AND (cognitive_complexity_score <= (100)::numeric))),
    CONSTRAINT complexity_metrics_overall_complexity_score_check CHECK (((overall_complexity_score >= (0)::numeric) AND (overall_complexity_score <= (100)::numeric))),
    CONSTRAINT complexity_metrics_structural_complexity_score_check CHECK (((structural_complexity_score >= (0)::numeric) AND (structural_complexity_score <= (100)::numeric)))
);


--
-- Name: TABLE complexity_metrics; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.complexity_metrics IS 'Structural and cognitive complexity metrics for thinking blocks';


--
-- Name: COLUMN complexity_metrics.reasoning_layers; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.complexity_metrics.reasoning_layers IS 'Depth of reasoning chain (e.g., assumption -> inference -> conclusion)';


--
-- Name: COLUMN complexity_metrics.causal_chain_length; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.complexity_metrics.causal_chain_length IS 'Length of causal reasoning chain (A causes B causes C)';


--
-- Name: COLUMN complexity_metrics.analyzer_version; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.complexity_metrics.analyzer_version IS 'Analyzer version for reproducibility (e.g., complexity-v1)';


--
-- Name: contexts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.contexts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid,
    session_id uuid,
    context_type character varying(50) NOT NULL,
    content text NOT NULL,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    relevance_score double precision DEFAULT 1.0,
    tags text[] DEFAULT '{}'::text[],
    metadata jsonb DEFAULT '{}'::jsonb,
    related_commit_sha character varying(40),
    commit_context_type character varying(50),
    pattern_session_id uuid,
    related_insights uuid[] DEFAULT '{}'::uuid[],
    pattern_relevance_score numeric(6,4),
    embedding public.vector(1536),
    vector_x double precision,
    vector_y double precision,
    vector_z double precision,
    mapping_method character varying(20) DEFAULT 'umap'::character varying,
    mapped_at timestamp with time zone,
    archived_at timestamp with time zone,
    embedding_gemma public.vector(768),
    declared_limbs uuid[],
    declared_limbs_ambiguous_drops integer,
    search_tsv tsvector GENERATED ALWAYS AS (public.mandrel_search_tsv(content)) STORED,
    search_idents tsvector GENERATED ALWAYS AS (public.mandrel_search_idents(content)) STORED,
    content_hash text,
    embedded_hash text,
    CONSTRAINT content_not_empty CHECK ((length(TRIM(BOTH FROM content)) > 0)),
    CONSTRAINT contexts_context_type_check CHECK (((context_type)::text = ANY ((ARRAY['code'::character varying, 'decision'::character varying, 'error'::character varying, 'discussion'::character varying, 'planning'::character varying, 'completion'::character varying, 'milestone'::character varying, 'reflections'::character varying, 'handoff'::character varying, 'lessons'::character varying, 'note'::character varying])::text[]))),
    CONSTRAINT contexts_embedding_gemma_dimension_check CHECK (((embedding_gemma IS NULL) OR (public.vector_dims(embedding_gemma) = 768))),
    CONSTRAINT contexts_pattern_relevance_score_check CHECK (((pattern_relevance_score >= (0)::numeric) AND (pattern_relevance_score <= (1)::numeric))),
    CONSTRAINT contexts_relevance_score_check CHECK (((relevance_score >= (0)::double precision) AND (relevance_score <= (10)::double precision)))
);


--
-- Name: COLUMN contexts.archived_at; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.contexts.archived_at IS 'Soft-delete/archive marker. NULL = live; a timestamp = archived (when). Set by context_delete, cleared by context_restore. Default queries exclude archived rows (includeArchived to see them). Reversible — the row is never hard-deleted.';


--
-- Name: COLUMN contexts.declared_limbs; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.contexts.declared_limbs IS 'Limb roots (task/decision ids) this record declares, from its task:/decision:/epic: tags and the 8-hex ids named in its content. NULL = not yet derived (backfill owes it); empty array = derived and declares nothing (unassignable). Derived by src/services/declaredLimbs.ts, migration 078.';


--
-- Name: COLUMN contexts.declared_limbs_ambiguous_drops; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.contexts.declared_limbs_ambiguous_drops IS 'How many 8-hex mentions on this record were DROPPED because the prefix matched more than one record. Ambiguity is never guessed; it is dropped and counted here so the derivation''s own error rate is queryable rather than swallowed. Migration 078.';


--
-- Name: COLUMN contexts.content_hash; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.contexts.content_hash IS 'sha256 hex of the exact embed text (buildContextEmbeddingText) for the current content/tags; NULL = unknown (pre-122 row)';


--
-- Name: COLUMN contexts.embedded_hash; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.contexts.embedded_hash IS 'content_hash value the stored embedding was computed from; stale = content_hash IS DISTINCT FROM embedded_hash';


--
-- Name: decision_impact_analysis; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.decision_impact_analysis (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    source_decision_id uuid,
    impacted_decision_id uuid,
    project_id uuid,
    impact_type character varying(50) NOT NULL,
    impact_strength character varying(20) DEFAULT 'medium'::character varying,
    impact_direction character varying(20),
    time_impact_days integer,
    cost_impact_amount numeric(10,2),
    complexity_impact_score integer,
    analysis_method character varying(50),
    description text,
    confidence_score numeric(3,2),
    discovered_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    discovered_by character varying(100),
    validated boolean DEFAULT false,
    validation_notes text,
    CONSTRAINT decision_impact_analysis_analysis_method_check CHECK (((analysis_method)::text = ANY (ARRAY[('manual_review'::character varying)::text, ('automated_analysis'::character varying)::text, ('stakeholder_feedback'::character varying)::text, ('performance_correlation'::character varying)::text, ('timeline_analysis'::character varying)::text, ('dependency_graph'::character varying)::text]))),
    CONSTRAINT decision_impact_analysis_complexity_impact_score_check CHECK (((complexity_impact_score >= '-10'::integer) AND (complexity_impact_score <= 10))),
    CONSTRAINT decision_impact_analysis_confidence_score_check CHECK (((confidence_score >= (0)::numeric) AND (confidence_score <= (1)::numeric))),
    CONSTRAINT decision_impact_analysis_impact_direction_check CHECK (((impact_direction)::text = ANY (ARRAY[('positive'::character varying)::text, ('negative'::character varying)::text, ('neutral'::character varying)::text]))),
    CONSTRAINT decision_impact_analysis_impact_strength_check CHECK (((impact_strength)::text = ANY (ARRAY[('low'::character varying)::text, ('medium'::character varying)::text, ('high'::character varying)::text]))),
    CONSTRAINT decision_impact_analysis_impact_type_check CHECK (((impact_type)::text = ANY (ARRAY[('enables'::character varying)::text, ('conflicts_with'::character varying)::text, ('depends_on'::character varying)::text, ('supersedes'::character varying)::text, ('complements'::character varying)::text, ('complicates'::character varying)::text, ('simplifies'::character varying)::text, ('blocks'::character varying)::text, ('accelerates'::character varying)::text])))
);


--
-- Name: decision_learning_insights; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.decision_learning_insights (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid,
    insight_type character varying(50) NOT NULL,
    pattern_name character varying(200) NOT NULL,
    pattern_description text NOT NULL,
    pattern_conditions jsonb NOT NULL,
    confidence_score numeric(3,2),
    supporting_evidence_count integer DEFAULT 1,
    contradicting_evidence_count integer DEFAULT 0,
    recommendation text,
    prevention_strategy text,
    enhancement_strategy text,
    decision_types text[],
    impact_levels text[],
    applicable_components text[],
    contextual_factors jsonb DEFAULT '{}'::jsonb,
    first_observed timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    last_confirmed timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    status character varying(20) DEFAULT 'active'::character varying,
    source_decisions uuid[],
    derived_from_insights uuid[],
    times_applied integer DEFAULT 0,
    last_applied timestamp with time zone,
    application_success_rate numeric(3,2),
    CONSTRAINT decision_learning_insights_application_success_rate_check CHECK (((application_success_rate >= (0)::numeric) AND (application_success_rate <= (1)::numeric))),
    CONSTRAINT decision_learning_insights_confidence_score_check CHECK (((confidence_score >= (0)::numeric) AND (confidence_score <= (1)::numeric))),
    CONSTRAINT decision_learning_insights_insight_type_check CHECK (((insight_type)::text = ANY (ARRAY[('success_pattern'::character varying)::text, ('failure_pattern'::character varying)::text, ('risk_indicator'::character varying)::text, ('best_practice'::character varying)::text, ('anti_pattern'::character varying)::text, ('correlation'::character varying)::text, ('threshold'::character varying)::text, ('timing_pattern'::character varying)::text]))),
    CONSTRAINT decision_learning_insights_status_check CHECK (((status)::text = ANY (ARRAY[('active'::character varying)::text, ('deprecated'::character varying)::text, ('under_review'::character varying)::text])))
);


--
-- Name: decision_metrics; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.decision_metrics (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    spindle_id uuid NOT NULL,
    confidence_level text,
    confidence_keywords jsonb,
    alternatives_count integer DEFAULT 0,
    alternatives_explored jsonb,
    evidence_references integer DEFAULT 0,
    evidence_types jsonb,
    revision_count integer DEFAULT 0,
    revision_markers jsonb,
    coherence_score numeric(5,2),
    clarity_score numeric(5,2),
    decision_quality_score numeric(5,2),
    analyzer_version text DEFAULT 'decision-v1'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT decision_metrics_clarity_score_check CHECK (((clarity_score >= (0)::numeric) AND (clarity_score <= (100)::numeric))),
    CONSTRAINT decision_metrics_coherence_score_check CHECK (((coherence_score >= (0)::numeric) AND (coherence_score <= (100)::numeric))),
    CONSTRAINT decision_metrics_confidence_level_check CHECK ((confidence_level = ANY (ARRAY['high'::text, 'medium'::text, 'low'::text, 'uncertain'::text]))),
    CONSTRAINT decision_metrics_decision_quality_score_check CHECK (((decision_quality_score >= (0)::numeric) AND (decision_quality_score <= (100)::numeric)))
);


--
-- Name: TABLE decision_metrics; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.decision_metrics IS 'Decision quality metrics: confidence, alternatives, evidence, coherence';


--
-- Name: COLUMN decision_metrics.decision_quality_score; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.decision_metrics.decision_quality_score IS 'Weighted quality score: confidence*0.20 + alternatives*0.25 + evidence*0.25 + coherence*0.15 + clarity*0.15';


--
-- Name: COLUMN decision_metrics.analyzer_version; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.decision_metrics.analyzer_version IS 'Analyzer version with frozen weights (e.g., decision-v1)';


--
-- Name: decision_outcomes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.decision_outcomes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    decision_id uuid,
    project_id uuid,
    outcome_type character varying(50) NOT NULL,
    predicted_value numeric(10,2),
    actual_value numeric(10,2),
    variance_percentage numeric(5,2),
    outcome_score integer,
    outcome_status character varying(50) DEFAULT 'in_progress'::character varying NOT NULL,
    measured_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    measurement_period_days integer,
    evidence_type character varying(50),
    evidence_data jsonb DEFAULT '{}'::jsonb,
    notes text,
    measured_by character varying(100),
    confidence_level character varying(20) DEFAULT 'medium'::character varying,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT decision_outcomes_confidence_level_check CHECK (((confidence_level)::text = ANY (ARRAY[('low'::character varying)::text, ('medium'::character varying)::text, ('high'::character varying)::text]))),
    CONSTRAINT decision_outcomes_evidence_type_check CHECK (((evidence_type)::text = ANY (ARRAY[('metrics'::character varying)::text, ('user_feedback'::character varying)::text, ('performance_data'::character varying)::text, ('cost_analysis'::character varying)::text, ('developer_survey'::character varying)::text, ('incident_report'::character varying)::text, ('code_review'::character varying)::text, ('automated_test'::character varying)::text]))),
    CONSTRAINT decision_outcomes_outcome_score_check CHECK (((outcome_score >= 1) AND (outcome_score <= 10))),
    CONSTRAINT decision_outcomes_outcome_status_check CHECK (((outcome_status)::text = ANY (ARRAY[('in_progress'::character varying)::text, ('successful'::character varying)::text, ('failed'::character varying)::text, ('mixed'::character varying)::text, ('abandoned'::character varying)::text, ('superseded'::character varying)::text]))),
    CONSTRAINT decision_outcomes_outcome_type_check CHECK (((outcome_type)::text = ANY (ARRAY[('implementation'::character varying)::text, ('performance'::character varying)::text, ('maintenance'::character varying)::text, ('cost'::character varying)::text, ('adoption'::character varying)::text, ('security'::character varying)::text, ('scalability'::character varying)::text, ('developer_experience'::character varying)::text, ('user_experience'::character varying)::text])))
);


--
-- Name: technical_decisions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.technical_decisions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid,
    session_id uuid,
    decision_type character varying(50) NOT NULL,
    title character varying(255) NOT NULL,
    description text NOT NULL,
    rationale text NOT NULL,
    problem_statement text,
    success_criteria text,
    alternatives_considered jsonb DEFAULT '[]'::jsonb,
    decision_date timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    decided_by text,
    stakeholders text[],
    status character varying(50) DEFAULT 'active'::character varying,
    superseded_by uuid,
    superseded_date timestamp with time zone,
    superseded_reason text,
    impact_level character varying(20) DEFAULT 'medium'::character varying NOT NULL,
    affected_components text[],
    tags text[] DEFAULT '{}'::text[],
    category text,
    outcome_status character varying(50) DEFAULT 'unknown'::character varying,
    outcome_notes text,
    lessons_learned text,
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    implementing_commits text[] DEFAULT '{}'::text[],
    implementation_status character varying(50) DEFAULT 'planned'::character varying,
    embedding public.vector(1536),
    archived_at timestamp with time zone,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    embedding_gemma public.vector(768),
    declared_limbs uuid[],
    declared_limbs_ambiguous_drops integer,
    search_tsv tsvector GENERATED ALWAYS AS (public.mandrel_search_tsv((((((((COALESCE(title, ''::character varying))::text || ' '::text) || COALESCE(description, ''::text)) || ' '::text) || COALESCE(rationale, ''::text)) || ' '::text) || COALESCE(problem_statement, ''::text)))) STORED,
    search_idents tsvector GENERATED ALWAYS AS (public.mandrel_search_idents((((((((COALESCE(title, ''::character varying))::text || ' '::text) || COALESCE(description, ''::text)) || ' '::text) || COALESCE(rationale, ''::text)) || ' '::text) || COALESCE(problem_statement, ''::text)))) STORED,
    answer_status character varying(20) DEFAULT 'decided'::character varying NOT NULL,
    question text,
    options jsonb DEFAULT '[]'::jsonb NOT NULL,
    chosen text,
    answered_at timestamp with time zone,
    answered_by text,
    answer_note text,
    deadline timestamp with time zone,
    CONSTRAINT technical_decisions_answer_status_check CHECK (((answer_status)::text = ANY ((ARRAY['open'::character varying, 'discussing'::character varying, 'decided'::character varying])::text[]))),
    CONSTRAINT technical_decisions_decision_type_check CHECK (((decision_type)::text = ANY (ARRAY[('architecture'::character varying)::text, ('library'::character varying)::text, ('framework'::character varying)::text, ('pattern'::character varying)::text, ('api_design'::character varying)::text, ('database'::character varying)::text, ('deployment'::character varying)::text, ('security'::character varying)::text, ('performance'::character varying)::text, ('ui_ux'::character varying)::text, ('testing'::character varying)::text, ('tooling'::character varying)::text, ('process'::character varying)::text, ('naming_convention'::character varying)::text, ('code_style'::character varying)::text]))),
    CONSTRAINT technical_decisions_embedding_dimension_check CHECK (((embedding IS NULL) OR (public.vector_dims(embedding) = 1536))),
    CONSTRAINT technical_decisions_embedding_gemma_dimension_check CHECK (((embedding_gemma IS NULL) OR (public.vector_dims(embedding_gemma) = 768))),
    CONSTRAINT technical_decisions_impact_level_check CHECK (((impact_level)::text = ANY (ARRAY[('low'::character varying)::text, ('medium'::character varying)::text, ('high'::character varying)::text, ('critical'::character varying)::text]))),
    CONSTRAINT technical_decisions_implementation_status_check CHECK (((implementation_status)::text = ANY (ARRAY[('planned'::character varying)::text, ('in_progress'::character varying)::text, ('implemented'::character varying)::text, ('validated'::character varying)::text, ('deprecated'::character varying)::text]))),
    CONSTRAINT technical_decisions_outcome_status_check CHECK (((outcome_status)::text = ANY (ARRAY[('unknown'::character varying)::text, ('successful'::character varying)::text, ('failed'::character varying)::text, ('mixed'::character varying)::text, ('too_early'::character varying)::text]))),
    CONSTRAINT technical_decisions_status_check CHECK (((status)::text = ANY (ARRAY[('active'::character varying)::text, ('deprecated'::character varying)::text, ('superseded'::character varying)::text, ('under_review'::character varying)::text])))
);


--
-- Name: COLUMN technical_decisions.archived_at; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.technical_decisions.archived_at IS 'Soft-delete/archive marker. NULL = live; a timestamp = archived (when). Set by decision_delete, cleared by decision_restore. Default queries exclude archived rows (includeArchived to see them). Reversible — the row is never hard-deleted.';


--
-- Name: COLUMN technical_decisions.metadata; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.technical_decisions.metadata IS 'Arbitrary structured annotations for a decision (jsonb, default {}). Mirrors contexts.metadata / tasks.metadata. Set via decision_record(metadata:{...}); returned in decision_get / decision_search detail. NOT NULL with default {} so an omitted metadata is an empty object, never NULL.';


--
-- Name: COLUMN technical_decisions.declared_limbs; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.technical_decisions.declared_limbs IS 'Limb roots this decision declares — itself, plus its task:/decision:/epic: tags and the 8-hex ids named in title/description/rationale/problem_statement/outcome_notes. NULL = not yet derived. Migration 078.';


--
-- Name: COLUMN technical_decisions.declared_limbs_ambiguous_drops; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.technical_decisions.declared_limbs_ambiguous_drops IS 'Ambiguous 8-hex mentions dropped when deriving declared_limbs. See contexts.declared_limbs_ambiguous_drops. Migration 078.';


--
-- Name: COLUMN technical_decisions.answer_status; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.technical_decisions.answer_status IS 'The decision inbox lane: open | discussing | decided. DEFAULT decided — orthogonal to `status` (record lifecycle) and `outcome_status` (learning-loop result). An open row must carry a non-empty `question` and >=2 `options`, each with >=1 pro and >=1 con (enforced by handlers/decisions.ts, not a DB CHECK).';


--
-- Name: COLUMN technical_decisions.question; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.technical_decisions.question IS 'The one-sentence thing being decided. Required (non-empty) whenever answer_status=''open''.';


--
-- Name: COLUMN technical_decisions.options; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.technical_decisions.options IS 'jsonb array of {key, label, pros: string[], cons: string[], recommended?: boolean}. Required >=2 entries, each with >=1 pro and >=1 con, whenever answer_status=''open''.';


--
-- Name: COLUMN technical_decisions.chosen; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.technical_decisions.chosen IS 'The `options[].key` decision_answer selected. Set only once answer_status transitions to decided via decision_answer.';


--
-- Name: COLUMN technical_decisions.answered_at; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.technical_decisions.answered_at IS 'When decision_answer was called. NULL until answered.';


--
-- Name: COLUMN technical_decisions.answered_by; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.technical_decisions.answered_by IS 'The actor (X-Actor-ID) who called decision_answer. NULL until answered.';


--
-- Name: COLUMN technical_decisions.answer_note; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.technical_decisions.answer_note IS 'Free-text note carried by decision_answer (folded into alternatives_considered.reasonRejected for every non-chosen option) and/or appended to by decision_discuss.';


--
-- Name: COLUMN technical_decisions.deadline; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.technical_decisions.deadline IS 'Optional: when this decision needs an answer by. Purely informational — nothing auto-transitions on it.';


--
-- Name: decision_outcome_summary; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.decision_outcome_summary AS
 SELECT td.id AS decision_id,
    td.title,
    td.decision_type,
    td.impact_level,
    td.status,
    td.decision_date,
    count(outcomes.id) AS outcome_measurements,
    avg(outcomes.outcome_score) AS avg_outcome_score,
    max(outcomes.measured_at) AS last_measured,
    string_agg(DISTINCT (outcomes.outcome_status)::text, ', '::text) AS outcome_statuses,
    avg(outcomes.variance_percentage) AS avg_variance,
    count(impacts.id) AS impact_connections
   FROM ((public.technical_decisions td
     LEFT JOIN public.decision_outcomes outcomes ON ((td.id = outcomes.decision_id)))
     LEFT JOIN public.decision_impact_analysis impacts ON (((td.id = impacts.source_decision_id) OR (td.id = impacts.impacted_decision_id))))
  GROUP BY td.id, td.title, td.decision_type, td.impact_level, td.status, td.decision_date;


--
-- Name: decision_retrospectives; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.decision_retrospectives (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    decision_id uuid,
    project_id uuid,
    retrospective_date timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    retrospective_type character varying(30),
    participants text[],
    facilitator character varying(100),
    overall_satisfaction integer,
    would_decide_same_again boolean,
    recommendation_to_others integer,
    what_went_well text,
    what_went_poorly text,
    what_we_learned text,
    what_we_would_do_differently text,
    recommendations_for_similar_decisions text,
    process_improvements text,
    tools_or_resources_needed text,
    unforeseen_risks text,
    risk_mitigation_effectiveness text,
    new_risks_discovered text,
    time_to_value_actual_days integer,
    time_to_value_predicted_days integer,
    total_effort_actual_hours numeric(8,2),
    total_effort_predicted_hours numeric(8,2),
    stakeholder_feedback jsonb DEFAULT '{}'::jsonb,
    adoption_challenges text,
    change_management_lessons text,
    retrospective_quality_score integer,
    action_items jsonb DEFAULT '[]'::jsonb,
    follow_up_required boolean DEFAULT false,
    follow_up_date timestamp with time zone,
    CONSTRAINT decision_retrospectives_overall_satisfaction_check CHECK (((overall_satisfaction >= 1) AND (overall_satisfaction <= 10))),
    CONSTRAINT decision_retrospectives_recommendation_to_others_check CHECK (((recommendation_to_others >= 1) AND (recommendation_to_others <= 10))),
    CONSTRAINT decision_retrospectives_retrospective_quality_score_check CHECK (((retrospective_quality_score >= 1) AND (retrospective_quality_score <= 10))),
    CONSTRAINT decision_retrospectives_retrospective_type_check CHECK (((retrospective_type)::text = ANY (ARRAY[('quarterly'::character varying)::text, ('post_implementation'::character varying)::text, ('incident_driven'::character varying)::text, ('milestone'::character varying)::text, ('ad_hoc'::character varying)::text])))
);


--
-- Name: git_commits; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.git_commits (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    commit_sha character varying(40) NOT NULL,
    short_sha character varying(12) GENERATED ALWAYS AS ("left"((commit_sha)::text, 12)) STORED,
    message text NOT NULL,
    author_name character varying(255) NOT NULL,
    author_email character varying(255) NOT NULL,
    author_date timestamp with time zone NOT NULL,
    committer_name character varying(255) NOT NULL,
    committer_email character varying(255) NOT NULL,
    committer_date timestamp with time zone NOT NULL,
    branch_name character varying(255),
    parent_shas text[] DEFAULT '{}'::text[],
    is_merge_commit boolean GENERATED ALWAYS AS ((array_length(parent_shas, 1) > 1)) STORED,
    files_changed integer DEFAULT 0,
    insertions integer DEFAULT 0,
    deletions integer DEFAULT 0,
    commit_type character varying(50) DEFAULT 'feature'::character varying,
    tags text[] DEFAULT '{}'::text[],
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    tree_sha character varying(40),
    repository_url text,
    merge_strategy character varying(50),
    discovered_by character varying(100),
    first_seen timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    is_analyzed boolean DEFAULT false,
    analysis_version integer DEFAULT 1,
    total_changes integer GENERATED ALWAYS AS ((insertions + deletions)) STORED,
    CONSTRAINT git_commits_author_email_check CHECK (((author_email)::text ~ '^[^@]+@[^@]+\.[^@]+$'::text)),
    CONSTRAINT git_commits_check CHECK ((committer_date >= author_date)),
    CONSTRAINT git_commits_commit_sha_check CHECK (((commit_sha)::text ~ '^[a-f0-9]{40}$'::text)),
    CONSTRAINT git_commits_committer_email_check CHECK (((committer_email)::text ~ '^[^@]+@[^@]+\.[^@]+$'::text)),
    CONSTRAINT git_commits_deletions_check CHECK ((deletions >= 0)),
    CONSTRAINT git_commits_files_changed_check CHECK ((files_changed >= 0)),
    CONSTRAINT git_commits_insertions_check CHECK ((insertions >= 0)),
    CONSTRAINT git_commits_merge_strategy_values CHECK (((merge_strategy IS NULL) OR ((merge_strategy)::text = ANY (ARRAY[('recursive'::character varying)::text, ('ours'::character varying)::text, ('theirs'::character varying)::text, ('octopus'::character varying)::text, ('resolve'::character varying)::text, ('subtree'::character varying)::text])))),
    CONSTRAINT git_commits_message_check CHECK ((length(TRIM(BOTH FROM message)) > 0)),
    CONSTRAINT git_commits_tree_sha_format CHECK (((tree_sha IS NULL) OR ((tree_sha)::text ~ '^[a-f0-9]{40}$'::text)))
);


--
-- Name: developer_productivity; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.developer_productivity AS
 SELECT project_id,
    author_email,
    author_name,
    count(*) AS total_commits,
    sum(insertions) AS total_insertions,
    sum(deletions) AS total_deletions,
    sum(files_changed) AS total_files_changed,
    count(DISTINCT branch_name) AS branches_contributed,
    min(author_date) AS first_commit,
    max(author_date) AS last_commit,
    count(*) FILTER (WHERE (author_date >= (now() - '7 days'::interval))) AS commits_last_week,
    avg((insertions + deletions)) AS avg_lines_per_commit
   FROM public.git_commits gc
  GROUP BY project_id, author_email, author_name;


--
-- Name: envelope_audit; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.envelope_audit (
    id text NOT NULL,
    op text NOT NULL,
    idempotency_key text,
    hash text NOT NULL,
    envelope_raw jsonb NOT NULL,
    actor text,
    origin text,
    thread text,
    received_at timestamp with time zone DEFAULT now() NOT NULL,
    result jsonb
);


--
-- Name: event_log; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.event_log (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    event_type character varying(100) NOT NULL,
    event_data jsonb DEFAULT '{}'::jsonb,
    session_id uuid,
    project_id uuid,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP
);


--
-- Name: feedback; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.feedback (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    username text,
    type text DEFAULT 'bug'::text NOT NULL,
    severity text DEFAULT 'medium'::text NOT NULL,
    message text NOT NULL,
    page text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    user_id uuid,
    CONSTRAINT feedback_message_check CHECK ((length(TRIM(BOTH FROM message)) > 0)),
    CONSTRAINT feedback_severity_check CHECK ((severity = ANY (ARRAY['low'::text, 'medium'::text, 'high'::text]))),
    CONSTRAINT feedback_type_check CHECK ((type = ANY (ARRAY['bug'::text, 'idea'::text, 'question'::text])))
);


--
-- Name: TABLE feedback; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.feedback IS 'Tester-submitted feedback (bug/idea/question) from the Mandrel Command dashboard. Owner is user_id (immutable admin_users.id); username is a stale-able display label re-read from admin_users at request time, not an authorization key.';


--
-- Name: COLUMN feedback.username; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.feedback.username IS 'Denormalized human-readable author label for the out-of-band readers (out-of-band feedback reports). NOT an authorization key: usernames are user-editable and recyclable. Authorization uses user_id.';


--
-- Name: COLUMN feedback.user_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.feedback.user_id IS 'Owning admin_users.id — the immutable ownership key the API authorizes on. NULL means no live account owns this row (author deleted, renamed away before migration 077, or submitted with no username); such rows are withheld from the API and remain visible only to the out-of-band psql readers.';


--
-- Name: file_analysis_cache; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.file_analysis_cache (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    file_path text NOT NULL,
    file_hash character varying(64) NOT NULL,
    language character varying(50),
    analysis_result jsonb NOT NULL,
    components_count integer DEFAULT 0,
    dependencies_count integer DEFAULT 0,
    complexity_total integer DEFAULT 0,
    lines_of_code integer DEFAULT 0,
    last_modified timestamp with time zone,
    analyzed_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP
);


--
-- Name: git_file_changes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.git_file_changes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    commit_id uuid NOT NULL,
    file_path text NOT NULL,
    old_file_path text,
    change_type character varying(20) NOT NULL,
    lines_added integer DEFAULT 0,
    lines_removed integer DEFAULT 0,
    is_binary boolean DEFAULT false,
    is_generated boolean DEFAULT false,
    file_size_bytes integer,
    component_id uuid,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    file_type character varying(50),
    old_file_mode character varying(10),
    new_file_mode character varying(10),
    affects_exports boolean DEFAULT false,
    complexity_delta integer DEFAULT 0,
    lines_changed integer GENERATED ALWAYS AS ((lines_added + lines_removed)) STORED,
    CONSTRAINT git_file_changes_change_type_check CHECK (((change_type)::text = ANY (ARRAY[('added'::character varying)::text, ('modified'::character varying)::text, ('deleted'::character varying)::text, ('renamed'::character varying)::text, ('copied'::character varying)::text, ('type_changed'::character varying)::text, ('typechange'::character varying)::text]))),
    CONSTRAINT git_file_changes_file_mode_format CHECK ((((old_file_mode IS NULL) OR ((old_file_mode)::text ~ '^[0-7]{6}$'::text)) AND ((new_file_mode IS NULL) OR ((new_file_mode)::text ~ '^[0-7]{6}$'::text)))),
    CONSTRAINT git_file_changes_lines_added_check CHECK ((lines_added >= 0)),
    CONSTRAINT git_file_changes_lines_removed_check CHECK ((lines_removed >= 0))
);


--
-- Name: file_change_hotspots; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.file_change_hotspots AS
 SELECT gfc.project_id,
    gfc.file_path,
    count(*) AS change_count,
    count(DISTINCT gc.author_email) AS contributor_count,
    sum(gfc.lines_added) AS total_lines_added,
    sum(gfc.lines_removed) AS total_lines_removed,
    max(gc.author_date) AS last_changed,
    min(gc.author_date) AS first_changed,
    array_agg(DISTINCT gc.commit_type) AS change_types
   FROM (public.git_file_changes gfc
     JOIN public.git_commits gc ON ((gfc.commit_id = gc.id)))
  GROUP BY gfc.project_id, gfc.file_path;


--
-- Name: git_branches; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.git_branches (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    branch_name character varying(255) NOT NULL,
    current_sha character varying(40),
    is_default boolean DEFAULT false,
    is_protected boolean DEFAULT false,
    branch_type character varying(50) DEFAULT 'feature'::character varying,
    upstream_branch character varying(255),
    commit_count integer DEFAULT 0,
    last_commit_date timestamp with time zone,
    first_commit_date timestamp with time zone,
    base_branch character varying(255),
    merge_target character varying(255),
    session_id uuid,
    description text,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    current_commit_sha character varying(40),
    full_ref_name character varying(500),
    is_default_branch boolean DEFAULT false,
    is_active boolean DEFAULT true,
    deleted_at timestamp with time zone,
    commits_ahead integer DEFAULT 0,
    commits_behind integer DEFAULT 0,
    total_commits integer DEFAULT 0,
    unique_authors integer DEFAULT 0,
    associated_sessions uuid[] DEFAULT '{}'::uuid[],
    CONSTRAINT git_branches_active_deleted_logic CHECK ((((is_active = true) AND (deleted_at IS NULL)) OR (is_active = false))),
    CONSTRAINT git_branches_commit_count_check CHECK ((commit_count >= 0)),
    CONSTRAINT git_branches_current_commit_sha_format CHECK (((current_commit_sha IS NULL) OR ((current_commit_sha)::text ~ '^[a-f0-9]{40}$'::text))),
    CONSTRAINT git_branches_current_sha_check CHECK (((current_sha)::text ~ '^[a-f0-9]{40}$'::text)),
    CONSTRAINT git_branches_stats_positive CHECK (((commits_ahead >= 0) AND (commits_behind >= 0) AND (total_commits >= 0) AND (unique_authors >= 0)))
);


--
-- Name: jwks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.jwks (
    id text NOT NULL,
    "publicKey" text NOT NULL,
    "privateKey" text NOT NULL,
    "createdAt" timestamp with time zone NOT NULL,
    "expiresAt" timestamp with time zone
);


--
-- Name: learning_insights_effectiveness; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.learning_insights_effectiveness AS
 SELECT id,
    project_id,
    insight_type,
    pattern_name,
    pattern_description,
    pattern_conditions,
    confidence_score,
    supporting_evidence_count,
    contradicting_evidence_count,
    recommendation,
    prevention_strategy,
    enhancement_strategy,
    decision_types,
    impact_levels,
    applicable_components,
    contextual_factors,
    first_observed,
    last_confirmed,
    status,
    source_decisions,
    derived_from_insights,
    times_applied,
    last_applied,
    application_success_rate,
        CASE
            WHEN (application_success_rate >= 0.8) THEN 'highly_effective'::text
            WHEN (application_success_rate >= 0.6) THEN 'effective'::text
            WHEN (application_success_rate >= 0.4) THEN 'moderately_effective'::text
            ELSE 'needs_review'::text
        END AS effectiveness_rating,
    (supporting_evidence_count - contradicting_evidence_count) AS evidence_strength
   FROM public.decision_learning_insights dli
  WHERE ((status)::text = 'active'::text)
  ORDER BY confidence_score DESC, (supporting_evidence_count - contradicting_evidence_count) DESC;


--
-- Name: link_provenance; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.link_provenance AS
 SELECT id,
    from_id,
    from_type,
    to_id,
    to_type,
    edge_type,
    project_id,
    created_at,
    created_by,
    provenance_class,
    mint_via
   FROM public.links l;


--
-- Name: VIEW link_provenance; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON VIEW public.link_provenance IS 'Edge provenance read surface. The classification itself is NO LONGER HERE (SK4): provenance_class is a GENERATED column on links, derived from links.mint_via, and this view selects it. Consumers are unchanged — they still read provenance_class from this view — and now also get mint_via (the derivation path) alongside created_by (the mechanism stamp). Supersedes the CASE in migrations 079 and 081.';


--
-- Name: link_provenance_weekly; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.link_provenance_weekly AS
 SELECT (date_trunc('week'::text, created_at))::date AS week_start,
    project_id,
    created_by,
    provenance_class,
    (count(*))::integer AS edges
   FROM public.link_provenance
  GROUP BY ((date_trunc('week'::text, created_at))::date), project_id, created_by, provenance_class;


--
-- Name: VIEW link_provenance_weekly; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON VIEW public.link_provenance_weekly IS 'Edge provenance meter, source grain: edges minted per week × project × created_by × class. The grain the 2026-07-28 auto:active_thread collapse is visible at (93→4→8→0/wk).';


--
-- Name: link_provenance_weekly_class; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.link_provenance_weekly_class AS
 SELECT (date_trunc('week'::text, created_at))::date AS week_start,
    project_id,
    (count(*) FILTER (WHERE (provenance_class = 'declared'::text)))::integer AS declared,
    (count(*) FILTER (WHERE (provenance_class = 'guessed'::text)))::integer AS guessed,
    (count(*) FILTER (WHERE (provenance_class = 'unclassified'::text)))::integer AS unclassified,
    (count(*))::integer AS total,
    round(((count(*) FILTER (WHERE (provenance_class = 'declared'::text)))::numeric / (NULLIF(count(*), 0))::numeric), 4) AS declared_rate
   FROM public.link_provenance
  GROUP BY ((date_trunc('week'::text, created_at))::date), project_id;


--
-- Name: VIEW link_provenance_weekly_class; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON VIEW public.link_provenance_weekly_class IS 'Edge provenance meter, class rollup: declared/guessed/unclassified counts + declared_rate per week × project. declared_rate is NULL only when a group is empty (a group only exists with >=1 edge, so in practice never NULL — but the guard stays).';


--
-- Name: oauthAccessToken; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."oauthAccessToken" (
    id text NOT NULL,
    token text NOT NULL,
    "clientId" text NOT NULL,
    "sessionId" text,
    "userId" text,
    "referenceId" text,
    "refreshId" text,
    "expiresAt" timestamp with time zone NOT NULL,
    "createdAt" timestamp with time zone NOT NULL,
    scopes jsonb NOT NULL
);


--
-- Name: oauthClient; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."oauthClient" (
    id text NOT NULL,
    "clientId" text NOT NULL,
    "clientSecret" text,
    disabled boolean,
    "skipConsent" boolean,
    "enableEndSession" boolean,
    "subjectType" text,
    scopes jsonb,
    "userId" text,
    "createdAt" timestamp with time zone,
    "updatedAt" timestamp with time zone,
    name text,
    uri text,
    icon text,
    contacts jsonb,
    tos text,
    policy text,
    "softwareId" text,
    "softwareVersion" text,
    "softwareStatement" text,
    "redirectUris" jsonb NOT NULL,
    "postLogoutRedirectUris" jsonb,
    "tokenEndpointAuthMethod" text,
    "grantTypes" jsonb,
    "responseTypes" jsonb,
    public boolean,
    type text,
    "requirePKCE" boolean,
    "referenceId" text,
    metadata jsonb
);


--
-- Name: oauthConsent; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."oauthConsent" (
    id text NOT NULL,
    "clientId" text NOT NULL,
    "userId" text,
    "referenceId" text,
    scopes jsonb NOT NULL,
    "createdAt" timestamp with time zone NOT NULL,
    "updatedAt" timestamp with time zone NOT NULL
);


--
-- Name: oauthRefreshToken; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."oauthRefreshToken" (
    id text NOT NULL,
    token text NOT NULL,
    "clientId" text NOT NULL,
    "sessionId" text,
    "userId" text NOT NULL,
    "referenceId" text,
    "expiresAt" timestamp with time zone NOT NULL,
    "createdAt" timestamp with time zone NOT NULL,
    revoked timestamp with time zone,
    "authTime" timestamp with time zone,
    scopes jsonb NOT NULL
);


--
-- Name: op_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.op_events (
    seq bigint NOT NULL,
    event_id uuid DEFAULT gen_random_uuid() NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    op_id text NOT NULL,
    effect text NOT NULL,
    outcome text DEFAULT 'ok'::text NOT NULL,
    project_id uuid,
    target_type text,
    target_id uuid,
    principal_id uuid,
    delegated_by uuid,
    credential_kind text,
    credential_id text,
    actor text,
    connection_key text,
    session_id text,
    request_id text,
    entry text,
    data jsonb DEFAULT '{}'::jsonb NOT NULL,
    schema_version smallint DEFAULT 1 NOT NULL,
    CONSTRAINT op_events_effect_check CHECK ((effect = ANY (ARRAY['write'::text, 'scope-switch'::text, 'security'::text]))),
    CONSTRAINT op_events_outcome_check CHECK ((outcome = ANY (ARRAY['ok'::text, 'denied'::text]))),
    CONSTRAINT op_events_target_type_check CHECK (((target_type IS NULL) OR (target_type = ANY (ARRAY['context'::text, 'decision'::text, 'task'::text, 'link'::text, 'project'::text]))))
);


--
-- Name: op_events_seq_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.op_events ALTER COLUMN seq ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.op_events_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: principal_project_state; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.principal_project_state (
    principal_id uuid NOT NULL,
    scope_key text NOT NULL,
    project_id uuid NOT NULL,
    key_kind text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT principal_project_state_key_kind_check CHECK ((key_kind = ANY (ARRAY['declared'::text, 'transport'::text, 'handle'::text])))
);


--
-- Name: productivity_config; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.productivity_config (
    id integer NOT NULL,
    config_name text NOT NULL,
    formula_weights jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    CONSTRAINT valid_config_name CHECK ((length(config_name) > 0))
);


--
-- Name: TABLE productivity_config; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.productivity_config IS 'Configurable productivity formula weights - allows flexible experimentation with scoring approaches';


--
-- Name: COLUMN productivity_config.config_name; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.productivity_config.config_name IS 'Unique name for this configuration (e.g., "default", "code-focused", "collaboration-focused")';


--
-- Name: COLUMN productivity_config.formula_weights; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.productivity_config.formula_weights IS 'JSONB weights for productivity components (e.g., {"tasks": 0.3, "context": 0.2, "decisions": 0.1, "loc": 0.3, "time": 0.1})';


--
-- Name: productivity_config_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.productivity_config_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: productivity_config_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.productivity_config_id_seq OWNED BY public.productivity_config.id;


--
-- Name: projects; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.projects (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name character varying(255) NOT NULL,
    description text,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    status character varying(50) DEFAULT 'active'::character varying,
    git_repo_url text,
    root_directory text,
    metadata jsonb DEFAULT '{}'::jsonb,
    CONSTRAINT projects_status_check CHECK (((status)::text = ANY (ARRAY[('active'::character varying)::text, ('archived'::character varying)::text, ('completed'::character varying)::text, ('paused'::character varying)::text])))
);


--
-- Name: project_decision_health; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.project_decision_health AS
 SELECT p.id AS project_id,
    p.name AS project_name,
    count(td.id) AS total_decisions,
    count(
        CASE
            WHEN ((td.status)::text = 'active'::text) THEN 1
            ELSE NULL::integer
        END) AS active_decisions,
    count(
        CASE
            WHEN ((td.outcome_status)::text = 'successful'::text) THEN 1
            ELSE NULL::integer
        END) AS successful_decisions,
    count(
        CASE
            WHEN ((td.outcome_status)::text = 'failed'::text) THEN 1
            ELSE NULL::integer
        END) AS failed_decisions,
    round(avg(outcomes.outcome_score), 2) AS avg_outcome_score,
    count(insights.id) AS learning_insights_generated,
    count(retros.id) AS retrospectives_conducted,
    max(td.decision_date) AS last_decision_date
   FROM ((((public.projects p
     LEFT JOIN public.technical_decisions td ON ((p.id = td.project_id)))
     LEFT JOIN public.decision_outcomes outcomes ON ((td.id = outcomes.decision_id)))
     LEFT JOIN public.decision_learning_insights insights ON ((p.id = insights.project_id)))
     LEFT JOIN public.decision_retrospectives retros ON ((td.id = retros.decision_id)))
  GROUP BY p.id, p.name;


--
-- Name: project_git_activity; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.project_git_activity AS
 SELECT p.id AS project_id,
    p.name AS project_name,
    count(DISTINCT gc.id) AS total_commits,
    count(DISTINCT gc.author_email) AS contributors,
    count(DISTINCT gb.id) AS total_branches,
    max(gc.author_date) AS last_commit_date,
    count(DISTINCT gc.id) FILTER (WHERE (gc.author_date >= (now() - '7 days'::interval))) AS commits_last_week,
    count(DISTINCT gc.id) FILTER (WHERE (gc.author_date >= (now() - '30 days'::interval))) AS commits_last_month
   FROM ((public.projects p
     LEFT JOIN public.git_commits gc ON ((p.id = gc.project_id)))
     LEFT JOIN public.git_branches gb ON ((p.id = gb.project_id)))
  GROUP BY p.id, p.name;


--
-- Name: reasoning_patterns; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.reasoning_patterns (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    spindle_id uuid NOT NULL,
    pattern_type text NOT NULL,
    pattern_subtype text,
    start_pos integer NOT NULL,
    end_pos integer NOT NULL,
    matched_text text NOT NULL,
    confidence numeric(3,2),
    metadata jsonb,
    analyzer_version text DEFAULT 'patterns-v1'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT reasoning_patterns_check CHECK ((end_pos >= start_pos)),
    CONSTRAINT reasoning_patterns_confidence_check CHECK (((confidence >= (0)::numeric) AND (confidence <= (1)::numeric))),
    CONSTRAINT reasoning_patterns_start_pos_check CHECK ((start_pos >= 1))
);


--
-- Name: TABLE reasoning_patterns; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.reasoning_patterns IS 'Detected reasoning patterns: enumerated_list, bullet_list, conditional, sequential, question_driven, conclusion, alternative, evidence';


--
-- Name: COLUMN reasoning_patterns.pattern_type; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.reasoning_patterns.pattern_type IS '8 pattern types: enumerated_list, bullet_list, conditional, sequential, question_driven, conclusion, alternative, evidence';


--
-- Name: COLUMN reasoning_patterns.confidence; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.reasoning_patterns.confidence IS 'Detection confidence 0-1 (regex patterns = 1.0)';


--
-- Name: COLUMN reasoning_patterns.analyzer_version; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.reasoning_patterns.analyzer_version IS 'Analyzer version for reproducibility (e.g., patterns-v1)';


--
-- Name: tasks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tasks (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid NOT NULL,
    title character varying(500) NOT NULL,
    description text,
    type character varying(100) DEFAULT 'general'::character varying NOT NULL,
    status character varying(50) DEFAULT 'todo'::character varying NOT NULL,
    priority character varying(20) DEFAULT 'medium'::character varying NOT NULL,
    assigned_to character varying(200),
    dependencies uuid[] DEFAULT '{}'::uuid[],
    tags text[] DEFAULT '{}'::text[],
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    progress integer DEFAULT 0,
    started_at timestamp with time zone,
    completed_at timestamp with time zone,
    created_by character varying(200),
    session_id uuid,
    archived_at timestamp with time zone,
    version integer DEFAULT 0 NOT NULL,
    claim_id uuid,
    claim_actor character varying(200),
    claim_expires_at timestamp with time zone,
    declared_limbs uuid[],
    declared_limbs_ambiguous_drops integer,
    embedding public.vector(1536),
    embedding_gemma public.vector(768),
    blocked_on character varying(16),
    due_at timestamp with time zone,
    closed_at timestamp with time zone,
    stage character varying(20),
    search_tsv tsvector GENERATED ALWAYS AS (public.mandrel_search_tsv(public.mandrel_task_search_text((title)::text, description, metadata))) STORED,
    search_idents tsvector GENERATED ALWAYS AS (public.mandrel_search_idents(public.mandrel_task_search_text((title)::text, description, metadata))) STORED,
    CONSTRAINT tasks_blocked_on_check CHECK (((blocked_on IS NULL) OR ((blocked_on)::text = ANY ((ARRAY['human'::character varying, 'agent'::character varying, 'external'::character varying])::text[])))),
    CONSTRAINT tasks_embedding_gemma_dimension_check CHECK (((embedding_gemma IS NULL) OR (public.vector_dims(embedding_gemma) = 768))),
    CONSTRAINT tasks_priority_check CHECK (((priority IS NULL) OR ((priority)::text = ANY (ARRAY['low'::text, 'medium'::text, 'high'::text, 'urgent'::text])))),
    CONSTRAINT tasks_progress_check CHECK (((progress >= 0) AND (progress <= 100))),
    CONSTRAINT tasks_stage_check CHECK (((stage IS NULL) OR ((stage)::text = ANY ((ARRAY['draft'::character varying, 'ready'::character varying, 'claimed'::character varying, 'verifying'::character varying, 'evidence'::character varying, 'merged'::character varying, 'deployed'::character varying])::text[])))),
    CONSTRAINT tasks_type_check CHECK (((type IS NULL) OR ((type)::text = ANY (ARRAY['feature'::text, 'bug'::text, 'refactor'::text, 'test'::text, 'review'::text, 'docs'::text, 'devops'::text, 'general'::text]))))
);


--
-- Name: TABLE tasks; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.tasks IS 'Task management system for AI development coordination';


--
-- Name: COLUMN tasks.status; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tasks.status IS 'Task status: todo (not started), in_progress (actively worked on), blocked (waiting on dependency), completed (finished), cancelled (abandoned)';


--
-- Name: COLUMN tasks.priority; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tasks.priority IS 'Task priority: low (nice to have), medium (normal), high (important), urgent (critical/blocking)';


--
-- Name: COLUMN tasks.dependencies; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tasks.dependencies IS 'Array of task UUIDs that must be completed before this task';


--
-- Name: COLUMN tasks.metadata; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tasks.metadata IS 'Flexible JSON storage for additional task data like estimated time, labels, etc.';


--
-- Name: COLUMN tasks.completed_at; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tasks.completed_at IS 'When this task actually reached status=completed. Owned by trigger trg_tasks_completed_at_stamp, which since migration 099 stamps ONLY on a transition into completed and clears only on a transition out — never on an edit of an already-completed row, so the 208 legacy unstamped rows (measured 2026-08-25 and again 2026-09-08) stay NULL through unrelated updates instead of being stamped with the date of the edit. Migration 094''s CHECK tasks_completed_needs_stamp was dropped by 099: a CHECK has no OLD, cannot tell a legacy row from a new violation, and made that fabrication mandatory on every legacy-row UPDATE (098 PART 1d has the full argument). NULL here means "we did not record this", and it is never backfilled by inference.';


--
-- Name: COLUMN tasks.session_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tasks.session_id IS 'Link to session where task was created. Nullable for tasks created outside of sessions or before migration. Used for session analytics and task filtering.';


--
-- Name: COLUMN tasks.archived_at; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tasks.archived_at IS 'Soft-delete/archive marker. NULL = live; a timestamp = archived (when). Set by task_delete, cleared by task_restore. Default queries exclude archived rows (includeArchived to see them). Reversible (distinct from the cancelled status, which is a lifecycle state, not a deletion).';


--
-- Name: COLUMN tasks.version; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tasks.version IS 'Optimistic-lock counter for the task claim''s expectedVersion CAS. Bumped by trigger_bump_tasks_version on every update that changes AUTHORED state, from every surface (migration 067). An update that changes only the server-derived declared_limbs columns leaves it alone (migration 078) — those are recomputed from the row''s own tags and prose and author nothing.';


--
-- Name: COLUMN tasks.claim_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tasks.claim_id IS 'Server-minted fencing token for the atomic task claim. THE exclusion key — mutual exclusion is NEVER keyed on claim_actor/assigned_to (free-form, no FK).';


--
-- Name: COLUMN tasks.claim_actor; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tasks.claim_actor IS 'Who holds the claim — ATTRIBUTION ONLY, never the lock key (see claim_id).';


--
-- Name: COLUMN tasks.claim_expires_at; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tasks.claim_expires_at IS 'Lease deadline. A claim with claim_expires_at <= now() is EXPIRED and re-claimable by anyone.';


--
-- Name: COLUMN tasks.declared_limbs; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tasks.declared_limbs IS 'Limb roots this task declares — itself (a task IS a limb root), plus its task:/decision:/epic: tags and the 8-hex ids named in title+description. NULL = not yet derived; empty array is impossible for a live task since it always declares itself. Migration 078.';


--
-- Name: COLUMN tasks.declared_limbs_ambiguous_drops; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tasks.declared_limbs_ambiguous_drops IS 'Ambiguous 8-hex mentions dropped when deriving declared_limbs. See contexts.declared_limbs_ambiguous_drops. Migration 078.';


--
-- Name: COLUMN tasks.blocked_on; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tasks.blocked_on IS 'WHO must act next for this task to move: human | agent | external. NULL (the default) means "not blocked on anyone in particular" and is NOT a fourth value. Orthogonal to status: an in_progress task can be waiting on a human, and a status=blocked task is usually waiting on another TASK. Migration 093 (P5.5).';


--
-- Name: COLUMN tasks.due_at; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tasks.due_at IS 'The task DEADLINE, as a structured field. Authoritative and SORTABLE — the briefing''s "Waiting on a human" section orders by it. Distinct from a date found in a task''s PROSE, which the briefing labels `due?` and states is a hint, not a deadline. NULL = no deadline recorded. Migration 093 (P5.5).';


--
-- Name: COLUMN tasks.closed_at; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tasks.closed_at IS 'When this task LEFT THE BOARD, by either terminal door (completed or cancelled). Added by migration 098 because completed_at was NULL on all 113 cancelled tasks, so no flow question could be answered without inferring a date from updated_at. Distinct from completed_at, which keeps its exact prior meaning ("reached completed") and all its consumers. Owned entirely by trigger trg_tasks_closed_at_stamp, which stamps only on a TRANSITION into or out of the terminal set — never on an edit of an already-closed row, so a legacy unstamped row stays NULL through any number of unrelated updates. The application layer never names this column in a write, which is what makes the fleet roll order-independent. There is deliberately NO CHECK constraint (see migration 098 PART 1d): a CHECK has no OLD, so it cannot tell a legacy row from a new violation and would force a fabricated close date onto the 113 pre-098 cancelled rows, whose real dates are unrecoverable.';


--
-- Name: COLUMN tasks.stage; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tasks.stage IS 'The Punch List lane: draft/ready/claimed/verifying/evidence/merged/deployed, or NULL for a cancelled task. SOURCE OF TRUTH over `status`, kept in sync by trigger tasks_stage_status_sync (migrations 101, 103, 107) in both directions — a stage-aware write derives status from stage, a legacy status-only write derives stage from status: todo->draft (never ready; migration 107 — ready needs an explicit, punch-gated stage write), in_progress->claimed, completed->merged. blocked is an override status: an existing stage is left untouched on UPDATE, and a bare INSERT with no stage mints draft. cancelled is an override status whose stage is ALWAYS NULL.';


--
-- Name: record_declared_inbound; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.record_declared_inbound AS
 WITH records AS (
         SELECT 'task'::text AS record_type,
            t.id AS record_id,
            t.project_id,
            t.created_at
           FROM public.tasks t
        UNION ALL
         SELECT 'decision'::text AS record_type,
            d.id AS record_id,
            d.project_id,
            d.decision_date AS created_at
           FROM public.technical_decisions d
        )
 SELECT r.record_type,
    r.record_id,
    r.project_id,
    r.created_at,
    (count(lp.id) FILTER (WHERE (lp.provenance_class = 'declared'::text)))::integer AS declared_inbound,
    (count(lp.id) FILTER (WHERE (lp.provenance_class = 'guessed'::text)))::integer AS guessed_inbound
   FROM (records r
     LEFT JOIN public.link_provenance lp ON (((lp.to_id = r.record_id) AND (lp.to_type = r.record_type))))
  GROUP BY r.record_type, r.record_id, r.project_id, r.created_at;


--
-- Name: VIEW record_declared_inbound; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON VIEW public.record_declared_inbound IS 'Q3 METER, record grain: every decision and task with its DECLARED and GUESSED inbound edge counts. declared_inbound = 0 is exactly the shape the rivet session produced — a record nothing points at, whose "what this shaped" renders empty. Classification is read from link_provenance (079), the single source.';


--
-- Name: schema_migrations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.schema_migrations (
    version character varying(255) NOT NULL,
    description text,
    applied_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP
);


--
-- Name: session; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.session (
    id text NOT NULL,
    "expiresAt" timestamp with time zone NOT NULL,
    token text NOT NULL,
    "createdAt" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp with time zone NOT NULL,
    "ipAddress" text,
    "userAgent" text,
    "userId" text NOT NULL
);


--
-- Name: session_activities; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.session_activities (
    id integer NOT NULL,
    session_id uuid NOT NULL,
    activity_type text NOT NULL,
    activity_data jsonb DEFAULT '{}'::jsonb,
    occurred_at timestamp with time zone DEFAULT now(),
    created_at timestamp with time zone DEFAULT now(),
    to_session_id uuid
);


--
-- Name: TABLE session_activities; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.session_activities IS 'High-granularity activity timeline for sessions - tracks every significant action';


--
-- Name: COLUMN session_activities.activity_type; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.session_activities.activity_type IS 'Type of activity (e.g., "context_stored", "task_created", "file_edited", "decision_recorded")';


--
-- Name: COLUMN session_activities.activity_data; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.session_activities.activity_data IS 'Flexible JSONB metadata for activity-specific data (e.g., file path, task title, context type)';


--
-- Name: COLUMN session_activities.occurred_at; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.session_activities.occurred_at IS 'When the activity actually occurred (may differ from created_at for batch imports)';


--
-- Name: COLUMN session_activities.to_session_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.session_activities.to_session_id IS 'Declared link to another session (same project), set by session({action:activity, toSessionId}). NULL = no link.';


--
-- Name: session_activities_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.session_activities_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: session_activities_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.session_activities_id_seq OWNED BY public.session_activities.id;


--
-- Name: session_files; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.session_files (
    id integer NOT NULL,
    session_id uuid NOT NULL,
    file_path text NOT NULL,
    lines_added integer DEFAULT 0,
    lines_deleted integer DEFAULT 0,
    source text NOT NULL,
    first_modified timestamp with time zone DEFAULT now(),
    last_modified timestamp with time zone DEFAULT now(),
    CONSTRAINT valid_file_source CHECK ((source = ANY (ARRAY['tool'::text, 'git'::text, 'manual'::text])))
);


--
-- Name: TABLE session_files; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.session_files IS 'Multi-source file tracking for sessions - aggregates from tool operations, git commits, and manual entries';


--
-- Name: COLUMN session_files.file_path; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.session_files.file_path IS 'Relative or absolute file path (normalized for consistency)';


--
-- Name: COLUMN session_files.source; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.session_files.source IS 'Source of file tracking: "tool" (Read/Write/Edit tools), "git" (commit analysis), "manual" (user entry)';


--
-- Name: COLUMN session_files.first_modified; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.session_files.first_modified IS 'When this file was first touched in this session';


--
-- Name: COLUMN session_files.last_modified; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.session_files.last_modified IS 'When this file was last touched in this session';


--
-- Name: session_files_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.session_files_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: session_files_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.session_files_id_seq OWNED BY public.session_files.id;


--
-- Name: session_pins; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.session_pins (
    actor text NOT NULL,
    session_id uuid NOT NULL,
    pinned_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: TABLE session_pins; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.session_pins IS 'Sessions Foundation Phase 2a: DB-persisted session PIN (the user-controlled targeting primitive "this is my session"). One row per actor (PK). Read by the shared resolver as precedence step 2 (after an explicit session id, before newest-open). Openness is re-validated at read time; a pin to a closed session is ignored, never resurrected. INERT until SESSION_CONFIG.resolverMode != legacy.';


--
-- Name: session_project_mappings; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.session_project_mappings (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    session_id character varying(255) NOT NULL,
    project_id uuid,
    created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    metadata jsonb DEFAULT '{}'::jsonb
);


--
-- Name: session_seq_2025; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.session_seq_2025
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: session_seq_2026; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.session_seq_2026
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: sessions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id uuid,
    agent_type character varying(50) NOT NULL,
    started_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    ended_at timestamp with time zone,
    context_summary text,
    tokens_used integer DEFAULT 0,
    metadata jsonb DEFAULT '{}'::jsonb,
    updated_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP,
    active_branch character varying(255),
    working_commit_sha character varying(40),
    commits_contributed integer DEFAULT 0,
    pattern_preferences jsonb DEFAULT '{}'::jsonb,
    insights_generated integer DEFAULT 0,
    last_pattern_analysis timestamp with time zone,
    title character varying(255),
    description text,
    agent_display_name character varying(100),
    status character varying(20) DEFAULT 'active'::character varying,
    last_activity_at timestamp with time zone,
    display_id character varying(20) NOT NULL,
    input_tokens bigint DEFAULT 0 NOT NULL,
    output_tokens bigint DEFAULT 0 NOT NULL,
    total_tokens bigint DEFAULT 0 NOT NULL,
    tasks_created integer DEFAULT 0 NOT NULL,
    tasks_updated integer DEFAULT 0 NOT NULL,
    tasks_completed integer DEFAULT 0 NOT NULL,
    contexts_created integer DEFAULT 0 NOT NULL,
    session_goal text,
    tags text[] DEFAULT '{}'::text[],
    lines_added integer DEFAULT 0,
    lines_deleted integer DEFAULT 0,
    lines_net integer DEFAULT 0,
    productivity_score numeric(5,2),
    ai_model text,
    files_modified_count integer DEFAULT 0,
    activity_count integer DEFAULT 0,
    user_id uuid,
    token_id character varying(255),
    ip_address inet,
    user_agent text,
    decisions_created integer DEFAULT 0 NOT NULL,
    connection_id text,
    actor text,
    created_via_connection text,
    creation_reason text,
    last_heartbeat_at timestamp with time zone,
    last_explicit_heartbeat_at timestamp with time zone,
    actor_declared text,
    expect_next_within_sec integer,
    CONSTRAINT reasonable_session_duration CHECK (((ended_at IS NULL) OR (ended_at >= started_at))),
    CONSTRAINT reasonable_title_length CHECK (((title IS NULL) OR ((length((title)::text) >= 1) AND (length((title)::text) <= 255)))),
    CONSTRAINT sessions_creation_reason_check CHECK (((creation_reason IS NULL) OR (creation_reason = ANY (ARRAY['explicit'::text, 'automatic-write'::text, 'reconnect'::text, 'connect'::text])))),
    CONSTRAINT sessions_status_check CHECK (((status)::text = ANY (ARRAY[('active'::character varying)::text, ('inactive'::character varying)::text, ('disconnected'::character varying)::text, ('interrupted'::character varying)::text, ('ended'::character varying)::text, ('dormant'::character varying)::text])))
);


--
-- Name: TABLE sessions; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.sessions IS 'Mandrel sessions table - used for correlating spindles to development sessions';


--
-- Name: COLUMN sessions.agent_type; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.agent_type IS 'Machine-readable agent type identifier (lowercase, hyphenated). Used for programmatic filtering and analytics. Examples: claude-code, cline, roo-code, windsurf, cursor, mcp-client';


--
-- Name: COLUMN sessions.metadata; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.metadata IS 'Additional session data (browser info, feature usage, etc.)';


--
-- Name: COLUMN sessions.title; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.title IS 'Short descriptive title for the session (e.g., "Implement user authentication", "Debug payment flow")';


--
-- Name: COLUMN sessions.description; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.description IS 'Detailed description of session goals, context, and objectives';


--
-- Name: COLUMN sessions.agent_display_name; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.agent_display_name IS 'Human-readable agent display name (e.g., "Claude Code", "Cline", "Roo Code"). User-customizable for cross-platform analytics and identification. Auto-populated from agent_type on session creation.';


--
-- Name: COLUMN sessions.status; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.status IS 'Session status: active (currently running), inactive (ended or timed out), disconnected (project archived/disconnected)';


--
-- Name: COLUMN sessions.last_activity_at; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.last_activity_at IS 'Last activity timestamp for timeout tracking. Updated on context storage, task operations, decisions, etc. Timeout threshold: 2 hours.';


--
-- Name: COLUMN sessions.input_tokens; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.input_tokens IS 'Estimated input tokens consumed by this session (characters/4)';


--
-- Name: COLUMN sessions.output_tokens; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.output_tokens IS 'Estimated output tokens generated by this session (characters/4)';


--
-- Name: COLUMN sessions.total_tokens; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.total_tokens IS 'Total tokens (input + output) for this session';


--
-- Name: COLUMN sessions.tasks_created; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.tasks_created IS 'Number of tasks created during this session';


--
-- Name: COLUMN sessions.tasks_updated; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.tasks_updated IS 'Number of task updates during this session';


--
-- Name: COLUMN sessions.tasks_completed; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.tasks_completed IS 'Number of tasks completed during this session';


--
-- Name: COLUMN sessions.contexts_created; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.contexts_created IS 'Number of contexts created during this session';


--
-- Name: COLUMN sessions.session_goal; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.session_goal IS 'User-defined goal or objective for this session (e.g., "Implement user authentication", "Fix payment bug")';


--
-- Name: COLUMN sessions.tags; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.tags IS 'Array of tags for categorization (e.g., ["bug-fix", "frontend", "urgent"])';


--
-- Name: COLUMN sessions.lines_added; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.lines_added IS 'Total lines of code added during this session (aggregated from session_files)';


--
-- Name: COLUMN sessions.lines_deleted; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.lines_deleted IS 'Total lines of code deleted during this session (aggregated from session_files)';


--
-- Name: COLUMN sessions.lines_net; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.lines_net IS 'Net lines of code change (lines_added - lines_deleted)';


--
-- Name: COLUMN sessions.productivity_score; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.productivity_score IS 'Calculated productivity score (0-100) based on configurable formula weights';


--
-- Name: COLUMN sessions.ai_model; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.ai_model IS 'AI model used in this session (e.g., "claude-sonnet-4-5", "gpt-4", "claude-opus-3")';


--
-- Name: COLUMN sessions.files_modified_count; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.files_modified_count IS 'Count of unique files modified during this session (cached from session_files)';


--
-- Name: COLUMN sessions.activity_count; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.activity_count IS 'Count of activities recorded during this session (cached from session_activities)';


--
-- Name: COLUMN sessions.connection_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.connection_id IS 'SR-1: the stable per-connection identity (X-Connection-ID the bridge sends). The session key. Survives server restart so an action re-attaches to the open session for this connection instead of minting a new one. NULL = never re-attaches (safe).';


--
-- Name: COLUMN sessions.actor; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.actor IS 'Sessions Foundation Phase 1: the stable, human-meaningful principal that owns the session (operator, coordinator, builder-<id8>, tick, deploy-smoke, anonymous…). Derived from the authenticated OAuth `sub` where auth exists, else the declared X-Actor-ID header, else the flagged `anonymous` fallback (counted for coverage). ADDITIVE in Phase 1 — NULLABLE, NOT yet part of session resolution (connection_id remains the key until Phase 2 re-keys onto actor). Attribution, NOT an authz boundary on the single-tenant container.';


--
-- Name: COLUMN sessions.created_via_connection; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.created_via_connection IS 'Sessions Foundation Phase 2b: TELEMETRY — the physical connection id (X-Connection-ID) that minted this session row on the actor-mode create path. In actor mode connection_id itself is NULL (so the connection-scoped partial unique index never conflicts when two actors share one connection); this column preserves "which connection created it" for debugging. NULLABLE, written only by the actor-mode create; NOT part of identity or resolution and never read for behavior. NULL on every legacy/shadow-created row.';


--
-- Name: COLUMN sessions.creation_reason; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.creation_reason IS 'WHY this session row exists, stamped at INSERT. explicit = session_start / REST start; automatic-write = the lazy action gate minted it for a content-producing write; reconnect = contract-declared, not currently produced; connect = the streamable /mcp transport minted it on MCP initialize with X-Actor-ID. NULL = NOT RECORDED. Vocabulary single-sourced in src/config/sessionIdentityConfig.ts (SESSION_CREATION_REASONS).';


--
-- Name: COLUMN sessions.last_heartbeat_at; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.last_heartbeat_at IS 'Last session({action:heartbeat}) from the session''s owner. NOT content activity. NULL = never heartbeated.';


--
-- Name: COLUMN sessions.last_explicit_heartbeat_at; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.last_explicit_heartbeat_at IS 'Last EXPLICIT session({action:heartbeat}) (a promise made on a timer). Connection-presence beats do not touch it. NULL = never explicit; such a session is never LOST.';


--
-- Name: COLUMN sessions.actor_declared; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.actor_declared IS 'Actor as declared by the client (original case, trimmed). Display/link only; identity is sessions.actor. NULL = not recorded or same as actor.';


--
-- Name: COLUMN sessions.expect_next_within_sec; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.sessions.expect_next_within_sec IS 'Cadence declared by the latest EXPLICIT session heartbeat (seconds until the next beat is due). NULL = none declared: plain lostAfterSec rule.';


--
-- Name: spindles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.spindles (
    id uuid NOT NULL,
    session_id uuid,
    captured_at timestamp with time zone NOT NULL,
    processed_at timestamp with time zone,
    content text NOT NULL,
    content_hash text NOT NULL,
    content_length integer NOT NULL,
    model text NOT NULL,
    thinking_duration_ms integer,
    processing_status text DEFAULT 'pending'::text,
    processing_error text,
    raw_metadata jsonb,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    fts tsvector GENERATED ALWAYS AS (to_tsvector('english'::regconfig, content)) STORED,
    embedding public.vector(1536),
    CONSTRAINT spindles_processing_status_check CHECK ((processing_status = ANY (ARRAY['pending'::text, 'running'::text, 'done'::text, 'error'::text])))
);


--
-- Name: TABLE spindles; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.spindles IS 'Raw captured thinking blocks from Claude Code extended thinking';


--
-- Name: COLUMN spindles.content_hash; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.spindles.content_hash IS 'SHA256 hash for deduplication analysis (no UNIQUE constraint per Oracle)';


--
-- Name: COLUMN spindles.processing_status; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.spindles.processing_status IS 'Job queue state: pending, running, done, error';


--
-- Name: COLUMN spindles.fts; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.spindles.fts IS 'Full-text search vector (auto-generated from content)';


--
-- Name: task_attachments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.task_attachments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    task_id uuid NOT NULL,
    project_id uuid NOT NULL,
    kind character varying(20) DEFAULT 'before'::character varying NOT NULL,
    filename character varying(255) NOT NULL,
    mime character varying(100) NOT NULL,
    byte_size integer NOT NULL,
    data bytea NOT NULL,
    created_by character varying(200),
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT task_attachments_byte_size_check CHECK (((byte_size > 0) AND (byte_size <= 5242880))),
    CONSTRAINT task_attachments_kind_check CHECK (((kind)::text = ANY ((ARRAY['before'::character varying, 'evidence'::character varying])::text[])))
);


--
-- Name: TABLE task_attachments; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.task_attachments IS 'Images attached to a task: a phone-filed "before" screenshot, or "evidence" stored by the Walkthrough critic (Punch List).';


--
-- Name: COLUMN task_attachments.kind; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.task_attachments.kind IS 'before (filed with the bug report) or evidence (stored by a later reviewer/critic).';


--
-- Name: COLUMN task_attachments.byte_size; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.task_attachments.byte_size IS 'Bytes in `data`. Capped at 5 MiB (5242880) — matches the upload route multer limit.';


--
-- Name: task_claim_events; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.task_claim_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    task_id uuid NOT NULL,
    project_id uuid,
    event_type character varying(40) NOT NULL,
    outcome character varying(20) NOT NULL,
    actor character varying(200),
    claim_id uuid,
    previous_claim_id uuid,
    old_version integer,
    new_version integer,
    reason character varying(40),
    lease_seconds integer,
    expires_at timestamp with time zone,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: TABLE task_claim_events; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.task_claim_events IS 'Immutable, insert-only audit of every atomic-task-claim attempt (won and lost). The winner event is written INSIDE the claim transaction — if it fails, the claim rolls back: an unauditable claim is not a claim.';


--
-- Name: user; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."user" (
    id text NOT NULL,
    name text NOT NULL,
    email text NOT NULL,
    "emailVerified" boolean NOT NULL,
    image text,
    "createdAt" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);


--
-- Name: user_branch_pins; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_branch_pins (
    user_id uuid NOT NULL,
    project_id uuid NOT NULL,
    spine_id uuid NOT NULL,
    pinned_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: user_project_access; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_project_access (
    user_id uuid NOT NULL,
    project_id uuid NOT NULL,
    granted_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: v_consolidation_candidates; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.v_consolidation_candidates AS
 SELECT c.session_id,
    s.display_id,
    s.project_id,
    p.name AS project_name,
    c.context_type,
    count(*) AS context_count,
    array_agg(c.id ORDER BY c.created_at) AS source_context_ids,
    string_agg("left"(c.content, 200), '
---
'::text ORDER BY c.created_at) AS aggregated_content,
    sum(length(c.content)) AS total_chars,
    avg(c.relevance_score) AS avg_importance,
    min(c.created_at) AS earliest,
    max(c.created_at) AS latest,
    (((((count(*))::numeric * 0.4))::double precision + (avg(c.relevance_score) * (0.3)::double precision)) + (((EXTRACT(epoch FROM (now() - max(c.created_at))) / (3600)::numeric) * 0.3))::double precision) AS consolidation_priority
   FROM ((public.contexts c
     JOIN public.sessions s ON ((c.session_id = s.id)))
     JOIN public.projects p ON ((c.project_id = p.id)))
  WHERE (((EXTRACT(epoch FROM (now() - c.created_at)) / (3600)::numeric) >= (2)::numeric) AND ((EXTRACT(epoch FROM (now() - c.created_at)) / (3600)::numeric) <= (24)::numeric) AND ((c.context_type)::text = ANY (ARRAY[('planning'::character varying)::text, ('code'::character varying)::text, ('discussion'::character varying)::text])))
  GROUP BY c.session_id, s.display_id, s.project_id, p.name, c.context_type
 HAVING (count(*) >= 3);


--
-- Name: v_session_summaries; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.v_session_summaries AS
 SELECT s.id,
    s.display_id,
    s.project_id,
    p.name AS project_name,
    s.agent_type,
    s.started_at,
    s.ended_at,
    (EXTRACT(epoch FROM (COALESCE(s.ended_at, now()) - s.started_at)) / (60)::numeric) AS duration_minutes,
    s.status,
    s.title,
    s.description,
    NULL::text AS session_goal,
    NULL::text[] AS tags,
    NULL::numeric AS productivity_score,
    (COALESCE(( SELECT count(*) AS count
           FROM public.tasks t
          WHERE ((t.session_id = s.id) AND (t.archived_at IS NULL))), (0)::bigint))::integer AS tasks_created,
    (COALESCE(( SELECT count(*) AS count
           FROM public.tasks t
          WHERE ((t.session_id = s.id) AND (t.archived_at IS NULL) AND ((t.status)::text = 'completed'::text))), (0)::bigint))::integer AS tasks_completed,
        CASE
            WHEN (( SELECT count(*) AS count
               FROM public.tasks t
              WHERE ((t.session_id = s.id) AND (t.archived_at IS NULL))) > 0) THEN round((((( SELECT count(*) AS count
               FROM public.tasks t
              WHERE ((t.session_id = s.id) AND (t.archived_at IS NULL) AND ((t.status)::text = 'completed'::text))))::numeric / (( SELECT count(*) AS count
               FROM public.tasks t
              WHERE ((t.session_id = s.id) AND (t.archived_at IS NULL))))::numeric) * (100)::numeric), 2)
            ELSE (0)::numeric
        END AS task_completion_rate,
    (COALESCE(( SELECT count(*) AS count
           FROM public.contexts c
          WHERE ((c.session_id = s.id) AND (c.archived_at IS NULL))), (0)::bigint))::integer AS contexts_created,
    (COALESCE(( SELECT count(*) AS count
           FROM public.technical_decisions d
          WHERE ((d.session_id = s.id) AND (d.archived_at IS NULL))), (0)::bigint))::integer AS decisions_created,
    0 AS lines_added,
    0 AS lines_deleted,
    0 AS lines_net,
    0 AS files_modified_count,
    0 AS activity_count,
    s.input_tokens,
    s.output_tokens,
    s.total_tokens,
    NULL::text AS ai_model,
    s.last_activity_at,
    s.metadata
   FROM (public.sessions s
     LEFT JOIN public.projects p ON ((s.project_id = p.id)))
  WHERE ((s.agent_type)::text IS DISTINCT FROM 'deploy-smoke'::text);


--
-- Name: VIEW v_session_summaries; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON VIEW public.v_session_summaries IS 'Pre-joined session data for reporting. Counts derived from child tables, NOT the denormalized sessions.*_created counters. Excludes agent_type = ''deploy-smoke'' litter.';


--
-- Name: v_working_memory_classification; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.v_working_memory_classification AS
 SELECT c.id,
    c.project_id,
    c.session_id,
    c.context_type,
    c.content,
    c.created_at,
    c.relevance_score,
    c.tags,
    c.metadata,
    c.related_commit_sha,
    c.commit_context_type,
    c.pattern_session_id,
    c.related_insights,
    c.pattern_relevance_score,
    c.embedding,
    s.display_id AS session_display,
    (EXTRACT(epoch FROM (now() - c.created_at)) / (3600)::numeric) AS age_hours,
        CASE
            WHEN ((EXTRACT(epoch FROM (now() - c.created_at)) / (3600)::numeric) < (2)::numeric) THEN 'working'::text
            WHEN ((EXTRACT(epoch FROM (now() - c.created_at)) / (3600)::numeric) < (48)::numeric) THEN 'session'::text
            ELSE 'project'::text
        END AS memory_tier,
    ((((exp(((- EXTRACT(epoch FROM (now() - c.created_at))) / (24.0 * (3600)::numeric))))::double precision + (COALESCE(c.relevance_score, (5.0)::double precision) / (10.0)::double precision)) + (
        CASE c.context_type
            WHEN 'milestone'::text THEN 1.0
            WHEN 'decision'::text THEN 0.9
            WHEN 'completion'::text THEN 0.8
            WHEN 'reflections'::text THEN 0.7
            WHEN 'planning'::text THEN 0.6
            WHEN 'code'::text THEN 0.5
            ELSE 0.4
        END)::double precision) / (3.0)::double precision) AS combined_score
   FROM (public.contexts c
     JOIN public.sessions s ON ((c.session_id = s.id)))
  WHERE ((s.status)::text = 'active'::text);


--
-- Name: verification; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.verification (
    id text NOT NULL,
    identifier text NOT NULL,
    value text NOT NULL,
    "expiresAt" timestamp with time zone NOT NULL,
    "createdAt" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);


--
-- Name: zero_declared_inbound_weekly; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.zero_declared_inbound_weekly AS
 SELECT (date_trunc('week'::text, created_at))::date AS week_start,
    project_id,
    record_type,
    (count(*))::integer AS records,
    (count(*) FILTER (WHERE (declared_inbound = 0)))::integer AS zero_declared,
    round(((count(*) FILTER (WHERE (declared_inbound = 0)))::numeric / (NULLIF(count(*), 0))::numeric), 4) AS zero_declared_rate
   FROM public.record_declared_inbound
  GROUP BY ((date_trunc('week'::text, created_at))::date), project_id, record_type;


--
-- Name: VIEW zero_declared_inbound_weekly; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON VIEW public.zero_declared_inbound_weekly IS 'Q3 METER, rate grain: share of decisions/tasks created per week x project that end with ZERO declared inbound edges. Q3 ruling — inference-widening to decision/task targets is DEFERRED because a guess can never mint trust; this meter is what decides whether it ever earns a designed pass, and it is the instrument that shows whether the accepted R2 coordinator-misclassification shape occurs at a rate that matters.';


--
-- Name: _aidis_migrations id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public._aidis_migrations ALTER COLUMN id SET DEFAULT nextval('public._aidis_migrations_id_seq'::regclass);


--
-- Name: productivity_config id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.productivity_config ALTER COLUMN id SET DEFAULT nextval('public.productivity_config_id_seq'::regclass);


--
-- Name: session_activities id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_activities ALTER COLUMN id SET DEFAULT nextval('public.session_activities_id_seq'::regclass);


--
-- Name: session_files id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_files ALTER COLUMN id SET DEFAULT nextval('public.session_files_id_seq'::regclass);


--
-- Name: _aidis_migrations _aidis_migrations_filename_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public._aidis_migrations
    ADD CONSTRAINT _aidis_migrations_filename_key UNIQUE (filename);


--
-- Name: _aidis_migrations _aidis_migrations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public._aidis_migrations
    ADD CONSTRAINT _aidis_migrations_pkey PRIMARY KEY (id);


--
-- Name: account account_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.account
    ADD CONSTRAINT account_pkey PRIMARY KEY (id);


--
-- Name: active_thread_anchors active_thread_anchors_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.active_thread_anchors
    ADD CONSTRAINT active_thread_anchors_pkey PRIMARY KEY (project_id, session_key);


--
-- Name: actor_project_defaults actor_project_defaults_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.actor_project_defaults
    ADD CONSTRAINT actor_project_defaults_pkey PRIMARY KEY (actor);


--
-- Name: admin_users admin_users_email_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_users
    ADD CONSTRAINT admin_users_email_key UNIQUE (email);


--
-- Name: admin_users admin_users_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_users
    ADD CONSTRAINT admin_users_pkey PRIMARY KEY (id);


--
-- Name: admin_users admin_users_username_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_users
    ADD CONSTRAINT admin_users_username_key UNIQUE (username);


--
-- Name: analysis_session_links analysis_session_links_analysis_session_id_development_sess_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.analysis_session_links
    ADD CONSTRAINT analysis_session_links_analysis_session_id_development_sess_key UNIQUE (analysis_session_id, development_session_id, link_type);


--
-- Name: analysis_session_links analysis_session_links_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.analysis_session_links
    ADD CONSTRAINT analysis_session_links_pkey PRIMARY KEY (id);


--
-- Name: analytics_events analytics_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.analytics_events
    ADD CONSTRAINT analytics_events_pkey PRIMARY KEY (event_id);


--
-- Name: analyzer_versions analyzer_versions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.analyzer_versions
    ADD CONSTRAINT analyzer_versions_pkey PRIMARY KEY (analyzer_name);


--
-- Name: api_tokens api_tokens_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_tokens
    ADD CONSTRAINT api_tokens_pkey PRIMARY KEY (id);


--
-- Name: auth_tokens auth_tokens_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_tokens
    ADD CONSTRAINT auth_tokens_pkey PRIMARY KEY (id);


--
-- Name: auth_tokens auth_tokens_token_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_tokens
    ADD CONSTRAINT auth_tokens_token_id_key UNIQUE (token_id);


--
-- Name: belief_adjudication_attempts belief_adjudication_attempts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.belief_adjudication_attempts
    ADD CONSTRAINT belief_adjudication_attempts_pkey PRIMARY KEY (id);


--
-- Name: belief_adjudication_costs belief_adjudication_costs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.belief_adjudication_costs
    ADD CONSTRAINT belief_adjudication_costs_pkey PRIMARY KEY (id);


--
-- Name: belief_adjudications belief_adjudications_pair_model_uniq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.belief_adjudications
    ADD CONSTRAINT belief_adjudications_pair_model_uniq UNIQUE (pair_key, provider, model);


--
-- Name: belief_adjudications belief_adjudications_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.belief_adjudications
    ADD CONSTRAINT belief_adjudications_pkey PRIMARY KEY (id);


--
-- Name: branch_membership_moves branch_membership_moves_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.branch_membership_moves
    ADD CONSTRAINT branch_membership_moves_pkey PRIMARY KEY (id);


--
-- Name: branch_memberships branch_memberships_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.branch_memberships
    ADD CONSTRAINT branch_memberships_pkey PRIMARY KEY (record_id);


--
-- Name: branch_names branch_names_project_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.branch_names
    ADD CONSTRAINT branch_names_project_name_key UNIQUE (project_id, name);


--
-- Name: branch_positions branch_positions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.branch_positions
    ADD CONSTRAINT branch_positions_pkey PRIMARY KEY (project_id, session_key);


--
-- Name: bug_workflow_events bug_workflow_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bug_workflow_events
    ADD CONSTRAINT bug_workflow_events_pkey PRIMARY KEY (id);


--
-- Name: bug_workflows bug_workflows_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bug_workflows
    ADD CONSTRAINT bug_workflows_pkey PRIMARY KEY (id);


--
-- Name: code_analysis_sessions code_analysis_sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.code_analysis_sessions
    ADD CONSTRAINT code_analysis_sessions_pkey PRIMARY KEY (id);


--
-- Name: code_components code_components_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.code_components
    ADD CONSTRAINT code_components_pkey PRIMARY KEY (id);


--
-- Name: code_dependencies code_dependencies_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.code_dependencies
    ADD CONSTRAINT code_dependencies_pkey PRIMARY KEY (id);


--
-- Name: commit_session_links commit_session_links_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.commit_session_links
    ADD CONSTRAINT commit_session_links_pkey PRIMARY KEY (id);


--
-- Name: complexity_metrics complexity_metrics_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.complexity_metrics
    ADD CONSTRAINT complexity_metrics_pkey PRIMARY KEY (id);


--
-- Name: complexity_metrics complexity_metrics_spindle_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.complexity_metrics
    ADD CONSTRAINT complexity_metrics_spindle_id_key UNIQUE (spindle_id);


--
-- Name: contexts contexts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.contexts
    ADD CONSTRAINT contexts_pkey PRIMARY KEY (id);


--
-- Name: decision_impact_analysis decision_impact_analysis_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.decision_impact_analysis
    ADD CONSTRAINT decision_impact_analysis_pkey PRIMARY KEY (id);


--
-- Name: decision_impact_analysis decision_impact_analysis_source_decision_id_impacted_decisi_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.decision_impact_analysis
    ADD CONSTRAINT decision_impact_analysis_source_decision_id_impacted_decisi_key UNIQUE (source_decision_id, impacted_decision_id, impact_type);


--
-- Name: decision_learning_insights decision_learning_insights_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.decision_learning_insights
    ADD CONSTRAINT decision_learning_insights_pkey PRIMARY KEY (id);


--
-- Name: decision_learning_insights decision_learning_insights_project_id_pattern_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.decision_learning_insights
    ADD CONSTRAINT decision_learning_insights_project_id_pattern_name_key UNIQUE (project_id, pattern_name);


--
-- Name: decision_metrics decision_metrics_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.decision_metrics
    ADD CONSTRAINT decision_metrics_pkey PRIMARY KEY (id);


--
-- Name: decision_metrics decision_metrics_spindle_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.decision_metrics
    ADD CONSTRAINT decision_metrics_spindle_id_key UNIQUE (spindle_id);


--
-- Name: decision_outcomes decision_outcomes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.decision_outcomes
    ADD CONSTRAINT decision_outcomes_pkey PRIMARY KEY (id);


--
-- Name: decision_retrospectives decision_retrospectives_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.decision_retrospectives
    ADD CONSTRAINT decision_retrospectives_pkey PRIMARY KEY (id);


--
-- Name: envelope_audit envelope_audit_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.envelope_audit
    ADD CONSTRAINT envelope_audit_pkey PRIMARY KEY (id);


--
-- Name: event_log event_log_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_log
    ADD CONSTRAINT event_log_pkey PRIMARY KEY (id);


--
-- Name: feedback feedback_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.feedback
    ADD CONSTRAINT feedback_pkey PRIMARY KEY (id);


--
-- Name: file_analysis_cache file_analysis_cache_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.file_analysis_cache
    ADD CONSTRAINT file_analysis_cache_pkey PRIMARY KEY (id);


--
-- Name: file_analysis_cache file_analysis_cache_project_id_file_path_file_hash_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.file_analysis_cache
    ADD CONSTRAINT file_analysis_cache_project_id_file_path_file_hash_key UNIQUE (project_id, file_path, file_hash);


--
-- Name: git_branches git_branches_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.git_branches
    ADD CONSTRAINT git_branches_pkey PRIMARY KEY (id);


--
-- Name: git_commits git_commits_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.git_commits
    ADD CONSTRAINT git_commits_pkey PRIMARY KEY (id);


--
-- Name: git_file_changes git_file_changes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.git_file_changes
    ADD CONSTRAINT git_file_changes_pkey PRIMARY KEY (id);


--
-- Name: jwks jwks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.jwks
    ADD CONSTRAINT jwks_pkey PRIMARY KEY (id);


--
-- Name: links links_from_to_edge_uniq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.links
    ADD CONSTRAINT links_from_to_edge_uniq UNIQUE (from_id, to_id, edge_type);


--
-- Name: links links_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.links
    ADD CONSTRAINT links_pkey PRIMARY KEY (id);


--
-- Name: oauthAccessToken oauthAccessToken_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."oauthAccessToken"
    ADD CONSTRAINT "oauthAccessToken_pkey" PRIMARY KEY (id);


--
-- Name: oauthAccessToken oauthAccessToken_token_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."oauthAccessToken"
    ADD CONSTRAINT "oauthAccessToken_token_key" UNIQUE (token);


--
-- Name: oauthClient oauthClient_clientId_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."oauthClient"
    ADD CONSTRAINT "oauthClient_clientId_key" UNIQUE ("clientId");


--
-- Name: oauthClient oauthClient_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."oauthClient"
    ADD CONSTRAINT "oauthClient_pkey" PRIMARY KEY (id);


--
-- Name: oauthConsent oauthConsent_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."oauthConsent"
    ADD CONSTRAINT "oauthConsent_pkey" PRIMARY KEY (id);


--
-- Name: oauthRefreshToken oauthRefreshToken_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."oauthRefreshToken"
    ADD CONSTRAINT "oauthRefreshToken_pkey" PRIMARY KEY (id);


--
-- Name: oauthRefreshToken oauthRefreshToken_token_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."oauthRefreshToken"
    ADD CONSTRAINT "oauthRefreshToken_token_key" UNIQUE (token);


--
-- Name: op_events op_events_event_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.op_events
    ADD CONSTRAINT op_events_event_id_key UNIQUE (event_id);


--
-- Name: op_events op_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.op_events
    ADD CONSTRAINT op_events_pkey PRIMARY KEY (seq);


--
-- Name: principal_project_state principal_project_state_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.principal_project_state
    ADD CONSTRAINT principal_project_state_pkey PRIMARY KEY (principal_id, scope_key);


--
-- Name: productivity_config productivity_config_config_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.productivity_config
    ADD CONSTRAINT productivity_config_config_name_key UNIQUE (config_name);


--
-- Name: productivity_config productivity_config_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.productivity_config
    ADD CONSTRAINT productivity_config_pkey PRIMARY KEY (id);


--
-- Name: projects projects_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_name_key UNIQUE (name);


--
-- Name: projects projects_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_pkey PRIMARY KEY (id);


--
-- Name: reasoning_patterns reasoning_patterns_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.reasoning_patterns
    ADD CONSTRAINT reasoning_patterns_pkey PRIMARY KEY (id);


--
-- Name: schema_migrations schema_migrations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.schema_migrations
    ADD CONSTRAINT schema_migrations_pkey PRIMARY KEY (version);


--
-- Name: session_activities session_activities_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_activities
    ADD CONSTRAINT session_activities_pkey PRIMARY KEY (id);


--
-- Name: session_files session_files_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_files
    ADD CONSTRAINT session_files_pkey PRIMARY KEY (id);


--
-- Name: session_pins session_pins_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_pins
    ADD CONSTRAINT session_pins_pkey PRIMARY KEY (actor);


--
-- Name: session session_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session
    ADD CONSTRAINT session_pkey PRIMARY KEY (id);


--
-- Name: session_project_mappings session_project_mappings_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_project_mappings
    ADD CONSTRAINT session_project_mappings_pkey PRIMARY KEY (id);


--
-- Name: session session_token_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session
    ADD CONSTRAINT session_token_key UNIQUE (token);


--
-- Name: sessions sessions_display_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_display_id_key UNIQUE (display_id);


--
-- Name: sessions sessions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_pkey PRIMARY KEY (id);


--
-- Name: spindles spindles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.spindles
    ADD CONSTRAINT spindles_pkey PRIMARY KEY (id);


--
-- Name: task_attachments task_attachments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.task_attachments
    ADD CONSTRAINT task_attachments_pkey PRIMARY KEY (id);


--
-- Name: task_claim_events task_claim_events_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.task_claim_events
    ADD CONSTRAINT task_claim_events_pkey PRIMARY KEY (id);


--
-- Name: tasks tasks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT tasks_pkey PRIMARY KEY (id);


--
-- Name: technical_decisions technical_decisions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.technical_decisions
    ADD CONSTRAINT technical_decisions_pkey PRIMARY KEY (id);


--
-- Name: session_files unique_session_file; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_files
    ADD CONSTRAINT unique_session_file UNIQUE (session_id, file_path);


--
-- Name: session_project_mappings unique_session_mapping; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_project_mappings
    ADD CONSTRAINT unique_session_mapping UNIQUE (session_id);


--
-- Name: bug_workflow_events unique_workflow_sequence; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bug_workflow_events
    ADD CONSTRAINT unique_workflow_sequence UNIQUE (workflow_id, sequence);


--
-- Name: commit_session_links uq_commit_session_links_unique; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.commit_session_links
    ADD CONSTRAINT uq_commit_session_links_unique UNIQUE (commit_id, session_id);


--
-- Name: git_branches uq_git_branches_project_name; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.git_branches
    ADD CONSTRAINT uq_git_branches_project_name UNIQUE (project_id, branch_name);


--
-- Name: git_commits uq_git_commits_project_sha; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.git_commits
    ADD CONSTRAINT uq_git_commits_project_sha UNIQUE (project_id, commit_sha);


--
-- Name: user_branch_pins user_branch_pins_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_branch_pins
    ADD CONSTRAINT user_branch_pins_pkey PRIMARY KEY (user_id, project_id, spine_id);


--
-- Name: user user_email_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."user"
    ADD CONSTRAINT user_email_key UNIQUE (email);


--
-- Name: user user_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."user"
    ADD CONSTRAINT user_pkey PRIMARY KEY (id);


--
-- Name: user_project_access user_project_access_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_project_access
    ADD CONSTRAINT user_project_access_pkey PRIMARY KEY (user_id, project_id);


--
-- Name: verification verification_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.verification
    ADD CONSTRAINT verification_pkey PRIMARY KEY (id);


--
-- Name: account_userId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "account_userId_idx" ON public.account USING btree ("userId");


--
-- Name: contexts_embedding_1536_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX contexts_embedding_1536_idx ON public.contexts USING ivfflat (embedding public.vector_cosine_ops);


--
-- Name: envelope_audit_op_key_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX envelope_audit_op_key_unique ON public.envelope_audit USING btree (op, idempotency_key) WHERE (idempotency_key IS NOT NULL);


--
-- Name: idx_active_thread_anchors_project_recent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_active_thread_anchors_project_recent ON public.active_thread_anchors USING btree (project_id, updated_at DESC);


--
-- Name: idx_actor_project_defaults_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_actor_project_defaults_project ON public.actor_project_defaults USING btree (project_id);


--
-- Name: idx_admin_users_auth_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_admin_users_auth_user_id ON public.admin_users USING btree (auth_user_id) WHERE (auth_user_id IS NOT NULL);


--
-- Name: idx_admin_users_default_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_admin_users_default_project ON public.admin_users USING btree (default_project_id);


--
-- Name: idx_admin_users_owner_principal; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_admin_users_owner_principal ON public.admin_users USING btree (owner_principal_id);


--
-- Name: idx_admin_users_single_service; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_admin_users_single_service ON public.admin_users USING btree (kind) WHERE (kind = 'service'::text);


--
-- Name: idx_analysis_session_links_analysis; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_analysis_session_links_analysis ON public.analysis_session_links USING btree (analysis_session_id);


--
-- Name: idx_analysis_session_links_context; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_analysis_session_links_context ON public.analysis_session_links USING btree (context_id) WHERE (context_id IS NOT NULL);


--
-- Name: idx_analysis_session_links_decision_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_analysis_session_links_decision_id ON public.analysis_session_links USING btree (decision_id) WHERE (decision_id IS NOT NULL);


--
-- Name: idx_analysis_session_links_development; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_analysis_session_links_development ON public.analysis_session_links USING btree (development_session_id) WHERE (development_session_id IS NOT NULL);


--
-- Name: idx_analysis_session_links_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_analysis_session_links_project ON public.analysis_session_links USING btree (project_id);


--
-- Name: idx_analysis_session_links_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_analysis_session_links_type ON public.analysis_session_links USING btree (link_type, confidence_score DESC);


--
-- Name: idx_analytics_events_actor; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_analytics_events_actor ON public.analytics_events USING btree (actor);


--
-- Name: idx_analytics_events_context_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_analytics_events_context_id ON public.analytics_events USING btree (context_id) WHERE (context_id IS NOT NULL);


--
-- Name: idx_analytics_events_event_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_analytics_events_event_type ON public.analytics_events USING btree (event_type);


--
-- Name: idx_analytics_events_project_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_analytics_events_project_id ON public.analytics_events USING btree (project_id);


--
-- Name: idx_analytics_events_session_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_analytics_events_session_id ON public.analytics_events USING btree (session_id);


--
-- Name: idx_analytics_events_timestamp; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_analytics_events_timestamp ON public.analytics_events USING btree ("timestamp");


--
-- Name: idx_api_tokens_token_hash; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_api_tokens_token_hash ON public.api_tokens USING btree (token_hash);


--
-- Name: idx_api_tokens_user_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_api_tokens_user_created ON public.api_tokens USING btree (user_id, created_at DESC);


--
-- Name: idx_auth_tokens_auth_session_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_auth_tokens_auth_session_id ON public.auth_tokens USING btree (auth_session_id) WHERE (auth_session_id IS NOT NULL);


--
-- Name: idx_auth_tokens_expires; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_auth_tokens_expires ON public.auth_tokens USING btree (expires_at);


--
-- Name: idx_auth_tokens_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_auth_tokens_user_id ON public.auth_tokens USING btree (user_id);


--
-- Name: idx_belief_adj_a; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_belief_adj_a ON public.belief_adjudications USING btree (a_id);


--
-- Name: idx_belief_adj_action; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_belief_adj_action ON public.belief_adjudications USING btree (derived_action);


--
-- Name: idx_belief_adj_b; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_belief_adj_b ON public.belief_adjudications USING btree (b_id);


--
-- Name: idx_belief_adj_minted_edge; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_belief_adj_minted_edge ON public.belief_adjudications USING btree (minted_edge_id) WHERE (minted_edge_id IS NOT NULL);


--
-- Name: INDEX idx_belief_adj_minted_edge; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON INDEX public.idx_belief_adj_minted_edge IS 'Referencing side of belief_adjudications_minted_edge_id_fkey (migration 096). Postgres does not create this for you; without it every DELETE FROM links sequentially scans belief_adjudications. Partial because only the non-null pointers can ever match.';


--
-- Name: idx_belief_adj_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_belief_adj_project ON public.belief_adjudications USING btree (project_id);


--
-- Name: idx_belief_attempt_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_belief_attempt_created_at ON public.belief_adjudication_attempts USING btree (created_at);


--
-- Name: idx_belief_attempt_failed; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_belief_attempt_failed ON public.belief_adjudication_attempts USING btree (created_at) WHERE (outcome = 'failed'::text);


--
-- Name: idx_belief_attempt_project_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_belief_attempt_project_created ON public.belief_adjudication_attempts USING btree (project_id, created_at);


--
-- Name: idx_belief_cost_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_belief_cost_created_at ON public.belief_adjudication_costs USING btree (created_at);


--
-- Name: idx_belief_cost_project_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_belief_cost_project_created ON public.belief_adjudication_costs USING btree (project_id, created_at);


--
-- Name: idx_branch_membership_moves_project_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_branch_membership_moves_project_id ON public.branch_membership_moves USING btree (project_id);


--
-- Name: idx_branch_membership_moves_record; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_branch_membership_moves_record ON public.branch_membership_moves USING btree (record_id, moved_at);


--
-- Name: INDEX idx_branch_membership_moves_record; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON INDEX public.idx_branch_membership_moves_record IS 'One record''s move history in time order (P3) — the only read shape this table has.';


--
-- Name: idx_branch_memberships_spine; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_branch_memberships_spine ON public.branch_memberships USING btree (project_id, spine_id, created_at);


--
-- Name: INDEX idx_branch_memberships_spine; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON INDEX public.idx_branch_memberships_spine IS 'The branch-membership access path (SK2): members of one spine within one project, in write order. Serves branch_history''s read and treewalkerTiers.getBranches'' GROUP BY.';


--
-- Name: idx_branch_names_one_current_per_spine; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_branch_names_one_current_per_spine ON public.branch_names USING btree (project_id, spine_id) WHERE (NOT is_alias);


--
-- Name: idx_branch_names_spine; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_branch_names_spine ON public.branch_names USING btree (project_id, spine_id);


--
-- Name: idx_branch_positions_spine; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_branch_positions_spine ON public.branch_positions USING btree (project_id, spine_id);


--
-- Name: INDEX idx_branch_positions_spine; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON INDEX public.idx_branch_positions_spine IS 'Reverse lookup: which sessions are standing on this spine (SK2). branch_positions is keyed (project_id, session_key), so answering "is this branch open" had no access path but a seq scan. project_id leads because both readers are project-scoped: branch_history''s open-check and treewalkerTiers.getBranches'' DISTINCT spine_id.';


--
-- Name: idx_bug_workflow_events_workflow; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_bug_workflow_events_workflow ON public.bug_workflow_events USING btree (workflow_id);


--
-- Name: idx_bug_workflows_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_bug_workflows_created ON public.bug_workflows USING btree (created_at DESC);


--
-- Name: idx_bug_workflows_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_bug_workflows_project ON public.bug_workflows USING btree (project_path);


--
-- Name: idx_bug_workflows_state; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_bug_workflows_state ON public.bug_workflows USING btree (state);


--
-- Name: idx_code_analysis_sessions_agent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_analysis_sessions_agent ON public.code_analysis_sessions USING btree (analyzer_agent_id);


--
-- Name: idx_code_analysis_sessions_branch; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_analysis_sessions_branch ON public.code_analysis_sessions USING btree (branch_name) WHERE (branch_name IS NOT NULL);


--
-- Name: idx_code_analysis_sessions_cache_rate; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_analysis_sessions_cache_rate ON public.code_analysis_sessions USING btree (cache_hit_rate DESC) WHERE (cache_hit_rate IS NOT NULL);


--
-- Name: idx_code_analysis_sessions_commit_sha; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_analysis_sessions_commit_sha ON public.code_analysis_sessions USING btree (commit_sha) WHERE (commit_sha IS NOT NULL);


--
-- Name: idx_code_analysis_sessions_compatibility; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_analysis_sessions_compatibility ON public.code_analysis_sessions USING gin (compatibility_flags);


--
-- Name: idx_code_analysis_sessions_correlation; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_analysis_sessions_correlation ON public.code_analysis_sessions USING btree (session_correlation_confidence DESC) WHERE (session_correlation_confidence > (0)::double precision);


--
-- Name: idx_code_analysis_sessions_dev_session; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_analysis_sessions_dev_session ON public.code_analysis_sessions USING btree (development_session_id) WHERE (development_session_id IS NOT NULL);


--
-- Name: idx_code_analysis_sessions_excluded; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_analysis_sessions_excluded ON public.code_analysis_sessions USING gin (excluded_patterns) WHERE (excluded_patterns <> '{}'::text[]);


--
-- Name: idx_code_analysis_sessions_files; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_analysis_sessions_files ON public.code_analysis_sessions USING gin (files_analyzed);


--
-- Name: idx_code_analysis_sessions_git_clean; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_analysis_sessions_git_clean ON public.code_analysis_sessions USING btree (git_status_clean) WHERE (git_status_clean IS NOT NULL);


--
-- Name: idx_code_analysis_sessions_metadata; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_analysis_sessions_metadata ON public.code_analysis_sessions USING gin (metadata);


--
-- Name: idx_code_analysis_sessions_performance; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_analysis_sessions_performance ON public.code_analysis_sessions USING btree (analysis_duration_ms DESC, files_analyzed) WHERE (analysis_duration_ms IS NOT NULL);


--
-- Name: idx_code_analysis_sessions_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_analysis_sessions_project ON public.code_analysis_sessions USING btree (project_id);


--
-- Name: idx_code_analysis_sessions_project_commit; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_analysis_sessions_project_commit ON public.code_analysis_sessions USING btree (project_id, commit_sha, started_at DESC) WHERE (commit_sha IS NOT NULL);


--
-- Name: idx_code_analysis_sessions_project_session; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_analysis_sessions_project_session ON public.code_analysis_sessions USING btree (project_id, development_session_id, started_at DESC);


--
-- Name: idx_code_analysis_sessions_quality; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_analysis_sessions_quality ON public.code_analysis_sessions USING btree (quality_score DESC) WHERE (quality_score IS NOT NULL);


--
-- Name: idx_code_analysis_sessions_recent_activity; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_analysis_sessions_recent_activity ON public.code_analysis_sessions USING btree (project_id, started_at DESC, status);


--
-- Name: idx_code_analysis_sessions_scope; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_analysis_sessions_scope ON public.code_analysis_sessions USING btree (analysis_scope, project_id);


--
-- Name: idx_code_analysis_sessions_started; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_analysis_sessions_started ON public.code_analysis_sessions USING btree (started_at);


--
-- Name: idx_code_analysis_sessions_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_analysis_sessions_status ON public.code_analysis_sessions USING btree (status);


--
-- Name: idx_code_analysis_sessions_target_files; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_analysis_sessions_target_files ON public.code_analysis_sessions USING gin (target_files) WHERE (target_files <> '{}'::text[]);


--
-- Name: idx_code_analysis_sessions_trigger; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_analysis_sessions_trigger ON public.code_analysis_sessions USING btree (trigger_type, auto_triggered);


--
-- Name: idx_code_analysis_sessions_trigger_metadata; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_analysis_sessions_trigger_metadata ON public.code_analysis_sessions USING gin (trigger_metadata);


--
-- Name: idx_code_analysis_sessions_triggered_by; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_analysis_sessions_triggered_by ON public.code_analysis_sessions USING btree (triggered_by_agent) WHERE (triggered_by_agent IS NOT NULL);


--
-- Name: idx_code_components_documentation_fts; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_components_documentation_fts ON public.code_components USING gin (to_tsvector('english'::regconfig, documentation));


--
-- Name: idx_code_components_exported; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_components_exported ON public.code_components USING btree (is_exported);


--
-- Name: idx_code_components_file; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_components_file ON public.code_components USING btree (file_path);


--
-- Name: idx_code_components_last_analysis; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_components_last_analysis ON public.code_components USING btree (last_analysis_session_id) WHERE (last_analysis_session_id IS NOT NULL);


--
-- Name: idx_code_components_name; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_components_name ON public.code_components USING btree (name);


--
-- Name: idx_code_components_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_components_project ON public.code_components USING btree (project_id);


--
-- Name: idx_code_components_tags; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_components_tags ON public.code_components USING gin (tags);


--
-- Name: idx_code_components_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_components_type ON public.code_components USING btree (component_type);


--
-- Name: idx_code_components_updated; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_components_updated ON public.code_components USING btree (updated_at);


--
-- Name: idx_code_dependencies_external; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_dependencies_external ON public.code_dependencies USING btree (is_external);


--
-- Name: idx_code_dependencies_from; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_dependencies_from ON public.code_dependencies USING btree (from_component_id);


--
-- Name: idx_code_dependencies_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_dependencies_project ON public.code_dependencies USING btree (project_id);


--
-- Name: idx_code_dependencies_to; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_dependencies_to ON public.code_dependencies USING btree (to_component_id);


--
-- Name: idx_code_dependencies_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_code_dependencies_type ON public.code_dependencies USING btree (dependency_type);


--
-- Name: idx_commit_session_links_commit; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_commit_session_links_commit ON public.commit_session_links USING btree (commit_id);


--
-- Name: idx_commit_session_links_context_ids; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_commit_session_links_context_ids ON public.commit_session_links USING gin (context_ids);


--
-- Name: idx_commit_session_links_created_by; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_commit_session_links_created_by ON public.commit_session_links USING btree (created_by) WHERE (created_by IS NOT NULL);


--
-- Name: idx_commit_session_links_decision_ids; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_commit_session_links_decision_ids ON public.commit_session_links USING gin (decision_ids);


--
-- Name: idx_commit_session_links_project_confidence; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_commit_session_links_project_confidence ON public.commit_session_links USING btree (project_id, confidence_score DESC);


--
-- Name: idx_commit_session_links_relevant_contexts; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_commit_session_links_relevant_contexts ON public.commit_session_links USING gin (relevant_context_ids) WHERE (relevant_context_ids <> '{}'::uuid[]);


--
-- Name: idx_commit_session_links_session; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_commit_session_links_session ON public.commit_session_links USING btree (session_id, confidence_score DESC);


--
-- Name: idx_complexity_overall; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_complexity_overall ON public.complexity_metrics USING btree (overall_complexity_score DESC);


--
-- Name: idx_complexity_structural; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_complexity_structural ON public.complexity_metrics USING btree (structural_complexity_score DESC);


--
-- Name: idx_complexity_version; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_complexity_version ON public.complexity_metrics USING btree (analyzer_version);


--
-- Name: idx_contexts_commit_sha; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_contexts_commit_sha ON public.contexts USING btree (related_commit_sha) WHERE (related_commit_sha IS NOT NULL);


--
-- Name: idx_contexts_commit_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_contexts_commit_type ON public.contexts USING btree (commit_context_type) WHERE (commit_context_type IS NOT NULL);


--
-- Name: idx_contexts_coordinates; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_contexts_coordinates ON public.contexts USING btree (vector_x, vector_y, vector_z) WHERE (vector_x IS NOT NULL);


--
-- Name: idx_contexts_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_contexts_created_at ON public.contexts USING btree (created_at);


--
-- Name: idx_contexts_embedding_gemma_cosine; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_contexts_embedding_gemma_cosine ON public.contexts USING ivfflat (embedding_gemma public.vector_cosine_ops) WITH (lists='100');


--
-- Name: idx_contexts_embedding_stale; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_contexts_embedding_stale ON public.contexts USING btree (id) WHERE (content_hash IS DISTINCT FROM embedded_hash);


--
-- Name: idx_contexts_id8; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_contexts_id8 ON public.contexts USING btree ("left"((id)::text, 8));


--
-- Name: idx_contexts_live; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_contexts_live ON public.contexts USING btree (project_id) WHERE (archived_at IS NULL);


--
-- Name: idx_contexts_metadata_gin; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_contexts_metadata_gin ON public.contexts USING gin (metadata);


--
-- Name: idx_contexts_pattern_session; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_contexts_pattern_session ON public.contexts USING btree (pattern_session_id) WHERE (pattern_session_id IS NOT NULL);


--
-- Name: idx_contexts_project_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_contexts_project_id ON public.contexts USING btree (project_id);


--
-- Name: idx_contexts_project_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_contexts_project_type ON public.contexts USING btree (project_id, context_type);


--
-- Name: idx_contexts_relevance; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_contexts_relevance ON public.contexts USING btree (relevance_score DESC);


--
-- Name: idx_contexts_search_idents; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_contexts_search_idents ON public.contexts USING gin (search_idents);


--
-- Name: idx_contexts_search_tsv; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_contexts_search_tsv ON public.contexts USING gin (search_tsv);


--
-- Name: idx_contexts_session_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_contexts_session_id ON public.contexts USING btree (session_id);


--
-- Name: idx_contexts_tags_gin; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_contexts_tags_gin ON public.contexts USING gin (tags);


--
-- Name: idx_contexts_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_contexts_type ON public.contexts USING btree (context_type);


--
-- Name: idx_decision_confidence; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decision_confidence ON public.decision_metrics USING btree (confidence_level);


--
-- Name: idx_decision_impact_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decision_impact_project ON public.decision_impact_analysis USING btree (project_id, discovered_at DESC);


--
-- Name: idx_decision_impact_source; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decision_impact_source ON public.decision_impact_analysis USING btree (source_decision_id);


--
-- Name: idx_decision_impact_target; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decision_impact_target ON public.decision_impact_analysis USING btree (impacted_decision_id);


--
-- Name: idx_decision_impact_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decision_impact_type ON public.decision_impact_analysis USING btree (impact_type, impact_strength);


--
-- Name: idx_decision_impact_validated; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decision_impact_validated ON public.decision_impact_analysis USING btree (validated, confidence_score DESC);


--
-- Name: idx_decision_learning_components_gin; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decision_learning_components_gin ON public.decision_learning_insights USING gin (applicable_components);


--
-- Name: idx_decision_learning_confidence; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decision_learning_confidence ON public.decision_learning_insights USING btree (confidence_score DESC, supporting_evidence_count DESC);


--
-- Name: idx_decision_learning_insights_fts; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decision_learning_insights_fts ON public.decision_learning_insights USING gin (to_tsvector('english'::regconfig, (((((pattern_name)::text || ' '::text) || pattern_description) || ' '::text) || COALESCE(recommendation, ''::text))));


--
-- Name: idx_decision_learning_patterns_gin; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decision_learning_patterns_gin ON public.decision_learning_insights USING gin (pattern_conditions);


--
-- Name: idx_decision_learning_project_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decision_learning_project_type ON public.decision_learning_insights USING btree (project_id, insight_type);


--
-- Name: idx_decision_learning_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decision_learning_status ON public.decision_learning_insights USING btree (status, last_confirmed DESC);


--
-- Name: idx_decision_learning_types_gin; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decision_learning_types_gin ON public.decision_learning_insights USING gin (decision_types);


--
-- Name: idx_decision_outcomes_decision_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decision_outcomes_decision_id ON public.decision_outcomes USING btree (decision_id);


--
-- Name: idx_decision_outcomes_evidence_gin; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decision_outcomes_evidence_gin ON public.decision_outcomes USING gin (evidence_data);


--
-- Name: idx_decision_outcomes_project_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decision_outcomes_project_type ON public.decision_outcomes USING btree (project_id, outcome_type);


--
-- Name: idx_decision_outcomes_score; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decision_outcomes_score ON public.decision_outcomes USING btree (outcome_score DESC);


--
-- Name: idx_decision_outcomes_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decision_outcomes_status ON public.decision_outcomes USING btree (outcome_status, measured_at DESC);


--
-- Name: idx_decision_outcomes_timeline; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decision_outcomes_timeline ON public.decision_outcomes USING btree (measured_at DESC, measurement_period_days);


--
-- Name: idx_decision_quality; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decision_quality ON public.decision_metrics USING btree (decision_quality_score DESC);


--
-- Name: idx_decision_retrospectives_decision; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decision_retrospectives_decision ON public.decision_retrospectives USING btree (decision_id, retrospective_date DESC);


--
-- Name: idx_decision_retrospectives_followup; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decision_retrospectives_followup ON public.decision_retrospectives USING btree (follow_up_required, follow_up_date);


--
-- Name: idx_decision_retrospectives_fts; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decision_retrospectives_fts ON public.decision_retrospectives USING gin (to_tsvector('english'::regconfig, ((((((what_went_well || ' '::text) || what_went_poorly) || ' '::text) || what_we_learned) || ' '::text) || recommendations_for_similar_decisions)));


--
-- Name: idx_decision_retrospectives_project_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decision_retrospectives_project_type ON public.decision_retrospectives USING btree (project_id, retrospective_type);


--
-- Name: idx_decision_retrospectives_satisfaction; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decision_retrospectives_satisfaction ON public.decision_retrospectives USING btree (overall_satisfaction DESC);


--
-- Name: idx_decision_version; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decision_version ON public.decision_metrics USING btree (analyzer_version);


--
-- Name: idx_decisions_search_idents; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decisions_search_idents ON public.technical_decisions USING gin (search_idents);


--
-- Name: idx_decisions_search_tsv; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_decisions_search_tsv ON public.technical_decisions USING gin (search_tsv);


--
-- Name: idx_event_log_project_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_event_log_project_id ON public.event_log USING btree (project_id) WHERE (project_id IS NOT NULL);


--
-- Name: idx_event_log_session_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_event_log_session_id ON public.event_log USING btree (session_id) WHERE (session_id IS NOT NULL);


--
-- Name: idx_feedback_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_feedback_created_at ON public.feedback USING btree (created_at DESC);


--
-- Name: idx_feedback_user_id_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_feedback_user_id_created_at ON public.feedback USING btree (user_id, created_at DESC);


--
-- Name: idx_file_analysis_cache_analyzed; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_file_analysis_cache_analyzed ON public.file_analysis_cache USING btree (analyzed_at);


--
-- Name: idx_file_analysis_cache_file; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_file_analysis_cache_file ON public.file_analysis_cache USING btree (file_path);


--
-- Name: idx_file_analysis_cache_hash; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_file_analysis_cache_hash ON public.file_analysis_cache USING btree (file_hash);


--
-- Name: idx_file_analysis_cache_language; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_file_analysis_cache_language ON public.file_analysis_cache USING btree (language);


--
-- Name: idx_file_analysis_cache_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_file_analysis_cache_project ON public.file_analysis_cache USING btree (project_id);


--
-- Name: idx_git_branches_active_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_branches_active_status ON public.git_branches USING btree (is_active, project_id);


--
-- Name: idx_git_branches_associated_sessions; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_branches_associated_sessions ON public.git_branches USING gin (associated_sessions) WHERE (associated_sessions <> '{}'::uuid[]);


--
-- Name: idx_git_branches_current_commit_sha; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_branches_current_commit_sha ON public.git_branches USING btree (current_commit_sha) WHERE (current_commit_sha IS NOT NULL);


--
-- Name: idx_git_branches_default; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_branches_default ON public.git_branches USING btree (project_id) WHERE (is_default = true);


--
-- Name: idx_git_branches_default_branch; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_branches_default_branch ON public.git_branches USING btree (is_default_branch, project_id) WHERE (is_default_branch = true);


--
-- Name: idx_git_branches_description_fts; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_branches_description_fts ON public.git_branches USING gin (to_tsvector('english'::regconfig, description)) WHERE (description IS NOT NULL);


--
-- Name: idx_git_branches_full_ref; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_branches_full_ref ON public.git_branches USING btree (full_ref_name) WHERE (full_ref_name IS NOT NULL);


--
-- Name: idx_git_branches_project_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_branches_project_active ON public.git_branches USING btree (project_id, last_commit_date DESC) WHERE (current_sha IS NOT NULL);


--
-- Name: idx_git_branches_project_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_branches_project_type ON public.git_branches USING btree (project_id, branch_type);


--
-- Name: idx_git_branches_protected; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_branches_protected ON public.git_branches USING btree (project_id) WHERE (is_protected = true);


--
-- Name: idx_git_branches_session; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_branches_session ON public.git_branches USING btree (session_id) WHERE (session_id IS NOT NULL);


--
-- Name: idx_git_branches_stats; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_branches_stats ON public.git_branches USING btree (total_commits DESC, commits_ahead DESC);


--
-- Name: idx_git_commits_analysis_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_commits_analysis_status ON public.git_commits USING btree (is_analyzed, analysis_version);


--
-- Name: idx_git_commits_discovered_by; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_commits_discovered_by ON public.git_commits USING btree (discovered_by) WHERE (discovered_by IS NOT NULL);


--
-- Name: idx_git_commits_first_seen; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_commits_first_seen ON public.git_commits USING btree (first_seen);


--
-- Name: idx_git_commits_merge_commits; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_commits_merge_commits ON public.git_commits USING btree (project_id, author_date DESC) WHERE (is_merge_commit = true);


--
-- Name: idx_git_commits_message_fts; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_commits_message_fts ON public.git_commits USING gin (to_tsvector('english'::regconfig, message));


--
-- Name: idx_git_commits_metadata; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_commits_metadata ON public.git_commits USING gin (metadata);


--
-- Name: idx_git_commits_parent_shas; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_commits_parent_shas ON public.git_commits USING gin (parent_shas);


--
-- Name: idx_git_commits_project_author; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_commits_project_author ON public.git_commits USING btree (project_id, author_email, author_date DESC);


--
-- Name: idx_git_commits_project_branch; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_commits_project_branch ON public.git_commits USING btree (project_id, branch_name, author_date DESC);


--
-- Name: idx_git_commits_project_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_commits_project_date ON public.git_commits USING btree (project_id, author_date DESC);


--
-- Name: idx_git_commits_repository_url; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_commits_repository_url ON public.git_commits USING btree (repository_url) WHERE (repository_url IS NOT NULL);


--
-- Name: idx_git_commits_sha_lookup; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_commits_sha_lookup ON public.git_commits USING btree (commit_sha);


--
-- Name: idx_git_commits_short_sha; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_commits_short_sha ON public.git_commits USING btree (short_sha);


--
-- Name: idx_git_commits_tags; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_commits_tags ON public.git_commits USING gin (tags);


--
-- Name: idx_git_commits_tree_sha; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_commits_tree_sha ON public.git_commits USING btree (tree_sha) WHERE (tree_sha IS NOT NULL);


--
-- Name: idx_git_file_changes_affects_exports; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_file_changes_affects_exports ON public.git_file_changes USING btree (affects_exports, project_id) WHERE (affects_exports = true);


--
-- Name: idx_git_file_changes_commit; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_file_changes_commit ON public.git_file_changes USING btree (commit_id);


--
-- Name: idx_git_file_changes_complexity; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_file_changes_complexity ON public.git_file_changes USING btree (complexity_delta) WHERE (complexity_delta <> 0);


--
-- Name: idx_git_file_changes_file_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_file_changes_file_type ON public.git_file_changes USING btree (file_type, project_id) WHERE (file_type IS NOT NULL);


--
-- Name: idx_git_file_changes_path_pattern; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_file_changes_path_pattern ON public.git_file_changes USING gin (to_tsvector('english'::regconfig, file_path));


--
-- Name: idx_git_file_changes_project_path; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_git_file_changes_project_path ON public.git_file_changes USING btree (project_id, file_path, created_at DESC);


--
-- Name: idx_links_from; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_links_from ON public.links USING btree (from_id, edge_type);


--
-- Name: idx_links_mint_via; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_links_mint_via ON public.links USING btree (mint_via);


--
-- Name: idx_links_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_links_project ON public.links USING btree (project_id);


--
-- Name: idx_links_provenance_class; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_links_provenance_class ON public.links USING btree (provenance_class);


--
-- Name: idx_links_to; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_links_to ON public.links USING btree (to_id, edge_type);


--
-- Name: idx_migrations_number; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_migrations_number ON public._aidis_migrations USING btree (migration_number);


--
-- Name: idx_op_events_project_seq; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_op_events_project_seq ON public.op_events USING btree (project_id, seq);


--
-- Name: idx_op_events_target_seq; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_op_events_target_seq ON public.op_events USING btree (target_type, target_id, seq);


--
-- Name: idx_patterns_metadata; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_patterns_metadata ON public.reasoning_patterns USING gin (metadata);


--
-- Name: idx_patterns_spindle; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_patterns_spindle ON public.reasoning_patterns USING btree (spindle_id);


--
-- Name: idx_patterns_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_patterns_type ON public.reasoning_patterns USING btree (pattern_type);


--
-- Name: idx_patterns_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_patterns_unique ON public.reasoning_patterns USING btree (spindle_id, pattern_type, start_pos);


--
-- Name: idx_patterns_version; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_patterns_version ON public.reasoning_patterns USING btree (analyzer_version);


--
-- Name: idx_principal_project_state_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_principal_project_state_project ON public.principal_project_state USING btree (project_id);


--
-- Name: idx_projects_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_projects_created_at ON public.projects USING btree (created_at);


--
-- Name: idx_projects_metadata_gin; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_projects_metadata_gin ON public.projects USING gin (metadata);


--
-- Name: idx_projects_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_projects_status ON public.projects USING btree (status);


--
-- Name: idx_session_activities_occurred; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_session_activities_occurred ON public.session_activities USING btree (occurred_at);


--
-- Name: idx_session_activities_session_occurred; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_session_activities_session_occurred ON public.session_activities USING btree (session_id, occurred_at DESC);


--
-- Name: idx_session_activities_to_session; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_session_activities_to_session ON public.session_activities USING btree (to_session_id) WHERE (to_session_id IS NOT NULL);


--
-- Name: idx_session_activities_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_session_activities_type ON public.session_activities USING btree (activity_type);


--
-- Name: idx_session_files_session; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_session_files_session ON public.session_files USING btree (session_id);


--
-- Name: idx_session_files_source; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_session_files_source ON public.session_files USING btree (source);


--
-- Name: idx_session_mappings_project_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_session_mappings_project_id ON public.session_project_mappings USING btree (project_id);


--
-- Name: idx_session_mappings_updated_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_session_mappings_updated_at ON public.session_project_mappings USING btree (updated_at DESC);


--
-- Name: idx_session_pins_session; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_session_pins_session ON public.session_pins USING btree (session_id);


--
-- Name: idx_sessions_actor_open; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sessions_actor_open ON public.sessions USING btree (actor, last_activity_at DESC) WHERE ((actor IS NOT NULL) AND (ended_at IS NULL));


--
-- Name: idx_sessions_agent_display_name; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sessions_agent_display_name ON public.sessions USING btree (agent_display_name) WHERE (agent_display_name IS NOT NULL);


--
-- Name: idx_sessions_agent_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sessions_agent_type ON public.sessions USING btree (agent_type);


--
-- Name: idx_sessions_ai_model; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sessions_ai_model ON public.sessions USING btree (ai_model) WHERE (ai_model IS NOT NULL);


--
-- Name: idx_sessions_connection_reattach; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sessions_connection_reattach ON public.sessions USING btree (connection_id, last_activity_at DESC) WHERE ((connection_id IS NOT NULL) AND (ended_at IS NULL) AND ((status)::text = ANY (ARRAY['active'::text, 'interrupted'::text, 'dormant'::text])));


--
-- Name: idx_sessions_display_id_search; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sessions_display_id_search ON public.sessions USING btree (display_id text_pattern_ops);


--
-- Name: idx_sessions_input_tokens; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sessions_input_tokens ON public.sessions USING btree (input_tokens);


--
-- Name: idx_sessions_project_agent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sessions_project_agent ON public.sessions USING btree (project_id, agent_type);


--
-- Name: idx_sessions_project_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sessions_project_id ON public.sessions USING btree (project_id);


--
-- Name: idx_sessions_started_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sessions_started_at ON public.sessions USING btree (started_at);


--
-- Name: idx_sessions_tags; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sessions_tags ON public.sessions USING gin (tags);


--
-- Name: idx_sessions_timeout_check; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sessions_timeout_check ON public.sessions USING btree (status, last_activity_at) WHERE ((status)::text = 'active'::text);


--
-- Name: idx_sessions_title; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sessions_title ON public.sessions USING btree (title);


--
-- Name: idx_sessions_total_tokens; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sessions_total_tokens ON public.sessions USING btree (total_tokens);


--
-- Name: idx_sessions_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_sessions_user_id ON public.sessions USING btree (user_id) WHERE (user_id IS NOT NULL);


--
-- Name: idx_spindles_fts; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_spindles_fts ON public.spindles USING gin (fts);


--
-- Name: idx_spindles_hash; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_spindles_hash ON public.spindles USING btree (content_hash);


--
-- Name: idx_spindles_model; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_spindles_model ON public.spindles USING btree (model);


--
-- Name: idx_spindles_pending; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_spindles_pending ON public.spindles USING btree (processing_status) WHERE (processing_status = ANY (ARRAY['pending'::text, 'error'::text]));


--
-- Name: idx_spindles_session_captured; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_spindles_session_captured ON public.spindles USING btree (session_id, captured_at DESC);


--
-- Name: idx_task_attachments_project_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_task_attachments_project_id ON public.task_attachments USING btree (project_id);


--
-- Name: idx_task_attachments_task_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_task_attachments_task_created ON public.task_attachments USING btree (task_id, created_at);


--
-- Name: idx_task_claim_events_occurred_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_task_claim_events_occurred_at ON public.task_claim_events USING btree (occurred_at);


--
-- Name: idx_task_claim_events_task; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_task_claim_events_task ON public.task_claim_events USING btree (task_id, occurred_at DESC);


--
-- Name: idx_tasks_active; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_active ON public.tasks USING btree (project_id, status) WHERE ((status)::text <> ALL (ARRAY[('completed'::character varying)::text, ('cancelled'::character varying)::text]));


--
-- Name: idx_tasks_assigned_to; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_assigned_to ON public.tasks USING btree (assigned_to);


--
-- Name: idx_tasks_claim_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_claim_id ON public.tasks USING btree (claim_id) WHERE (claim_id IS NOT NULL);


--
-- Name: idx_tasks_claim_live; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_claim_live ON public.tasks USING btree (claim_expires_at) WHERE (claim_id IS NOT NULL);


--
-- Name: idx_tasks_compound_filter; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_compound_filter ON public.tasks USING btree (project_id, status, priority, type) WHERE ((status)::text <> 'cancelled'::text);


--
-- Name: idx_tasks_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_created_at ON public.tasks USING btree (created_at);


--
-- Name: idx_tasks_declared_limbs; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_declared_limbs ON public.tasks USING gin (declared_limbs) WHERE (declared_limbs IS NOT NULL);


--
-- Name: idx_tasks_id8; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_id8 ON public.tasks USING btree ("left"((id)::text, 8));


--
-- Name: idx_tasks_live; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_live ON public.tasks USING btree (project_id) WHERE (archived_at IS NULL);


--
-- Name: idx_tasks_priority; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_priority ON public.tasks USING btree (priority);


--
-- Name: idx_tasks_project_blocked_on; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_project_blocked_on ON public.tasks USING btree (project_id, blocked_on) WHERE ((blocked_on IS NOT NULL) AND (archived_at IS NULL));


--
-- Name: idx_tasks_project_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_project_id ON public.tasks USING btree (project_id);


--
-- Name: idx_tasks_project_stage; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_project_stage ON public.tasks USING btree (project_id, stage);


--
-- Name: idx_tasks_search_idents; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_search_idents ON public.tasks USING gin (search_idents);


--
-- Name: idx_tasks_search_tsv; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_search_tsv ON public.tasks USING gin (search_tsv);


--
-- Name: idx_tasks_session_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_session_id ON public.tasks USING btree (session_id) WHERE (session_id IS NOT NULL);


--
-- Name: idx_tasks_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_status ON public.tasks USING btree (status);


--
-- Name: idx_tasks_tags; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_tags ON public.tasks USING gin (tags);


--
-- Name: idx_tasks_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_type ON public.tasks USING btree (type);


--
-- Name: idx_tasks_updated_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_updated_at ON public.tasks USING btree (updated_at);


--
-- Name: idx_tasks_urgent; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tasks_urgent ON public.tasks USING btree (project_id, priority) WHERE ((priority)::text = 'urgent'::text);


--
-- Name: idx_technical_decisions_answer_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_technical_decisions_answer_status ON public.technical_decisions USING btree (project_id, answer_status) WHERE ((answer_status)::text <> 'decided'::text);


--
-- Name: idx_technical_decisions_components_gin; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_technical_decisions_components_gin ON public.technical_decisions USING gin (affected_components);


--
-- Name: idx_technical_decisions_date; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_technical_decisions_date ON public.technical_decisions USING btree (decision_date DESC);


--
-- Name: idx_technical_decisions_declared_limbs; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_technical_decisions_declared_limbs ON public.technical_decisions USING gin (declared_limbs) WHERE (declared_limbs IS NOT NULL);


--
-- Name: idx_technical_decisions_embedding_cosine; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_technical_decisions_embedding_cosine ON public.technical_decisions USING ivfflat (embedding public.vector_cosine_ops) WITH (lists='100');


--
-- Name: idx_technical_decisions_embedding_gemma_cosine; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_technical_decisions_embedding_gemma_cosine ON public.technical_decisions USING ivfflat (embedding_gemma public.vector_cosine_ops) WITH (lists='100');


--
-- Name: idx_technical_decisions_id8; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_technical_decisions_id8 ON public.technical_decisions USING btree ("left"((id)::text, 8));


--
-- Name: idx_technical_decisions_impact; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_technical_decisions_impact ON public.technical_decisions USING btree (impact_level, project_id);


--
-- Name: idx_technical_decisions_impl_commits; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_technical_decisions_impl_commits ON public.technical_decisions USING gin (implementing_commits);


--
-- Name: idx_technical_decisions_live; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_technical_decisions_live ON public.technical_decisions USING btree (project_id) WHERE (archived_at IS NULL);


--
-- Name: idx_technical_decisions_project_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_technical_decisions_project_type ON public.technical_decisions USING btree (project_id, decision_type);


--
-- Name: idx_technical_decisions_session_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_technical_decisions_session_id ON public.technical_decisions USING btree (session_id) WHERE (session_id IS NOT NULL);


--
-- Name: INDEX idx_technical_decisions_session_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON INDEX public.idx_technical_decisions_session_id IS 'Supports per-session decision counts derived from the child table instead of the permanently-zero sessions.decisions_created column.';


--
-- Name: idx_technical_decisions_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_technical_decisions_status ON public.technical_decisions USING btree (status, project_id);


--
-- Name: idx_technical_decisions_superseded_by; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_technical_decisions_superseded_by ON public.technical_decisions USING btree (superseded_by) WHERE (superseded_by IS NOT NULL);


--
-- Name: idx_technical_decisions_tags_gin; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_technical_decisions_tags_gin ON public.technical_decisions USING gin (tags);


--
-- Name: idx_technical_decisions_updated_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_technical_decisions_updated_at ON public.technical_decisions USING btree (updated_at DESC);


--
-- Name: idx_user_branch_pins_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_branch_pins_project ON public.user_branch_pins USING btree (project_id);


--
-- Name: idx_user_project_access_granted_by; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_project_access_granted_by ON public.user_project_access USING btree (granted_by) WHERE (granted_by IS NOT NULL);


--
-- Name: idx_user_project_access_project; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_user_project_access_project ON public.user_project_access USING btree (project_id);


--
-- Name: oauthAccessToken_clientId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "oauthAccessToken_clientId_idx" ON public."oauthAccessToken" USING btree ("clientId");


--
-- Name: oauthAccessToken_refreshId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "oauthAccessToken_refreshId_idx" ON public."oauthAccessToken" USING btree ("refreshId");


--
-- Name: oauthAccessToken_sessionId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "oauthAccessToken_sessionId_idx" ON public."oauthAccessToken" USING btree ("sessionId");


--
-- Name: oauthAccessToken_userId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "oauthAccessToken_userId_idx" ON public."oauthAccessToken" USING btree ("userId");


--
-- Name: oauthClient_userId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "oauthClient_userId_idx" ON public."oauthClient" USING btree ("userId");


--
-- Name: oauthConsent_clientId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "oauthConsent_clientId_idx" ON public."oauthConsent" USING btree ("clientId");


--
-- Name: oauthConsent_userId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "oauthConsent_userId_idx" ON public."oauthConsent" USING btree ("userId");


--
-- Name: oauthRefreshToken_clientId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "oauthRefreshToken_clientId_idx" ON public."oauthRefreshToken" USING btree ("clientId");


--
-- Name: oauthRefreshToken_sessionId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "oauthRefreshToken_sessionId_idx" ON public."oauthRefreshToken" USING btree ("sessionId");


--
-- Name: oauthRefreshToken_userId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "oauthRefreshToken_userId_idx" ON public."oauthRefreshToken" USING btree ("userId");


--
-- Name: session_userId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "session_userId_idx" ON public.session USING btree ("userId");


--
-- Name: uq_sessions_open_per_connection; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX uq_sessions_open_per_connection ON public.sessions USING btree (connection_id) WHERE ((connection_id IS NOT NULL) AND (ended_at IS NULL) AND ((status)::text = ANY (ARRAY['active'::text, 'interrupted'::text, 'dormant'::text])));


--
-- Name: verification_identifier_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX verification_identifier_idx ON public.verification USING btree (identifier);


--
-- Name: bug_workflows bug_workflow_updated; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER bug_workflow_updated BEFORE UPDATE ON public.bug_workflows FOR EACH ROW EXECUTE FUNCTION public.update_bug_workflow_timestamp();


--
-- Name: git_commits git_commits_auto_classify; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER git_commits_auto_classify BEFORE INSERT OR UPDATE ON public.git_commits FOR EACH ROW EXECUTE FUNCTION public.git_commits_trigger_fn();


--
-- Name: git_commits git_commits_update_branch_stats; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER git_commits_update_branch_stats AFTER INSERT ON public.git_commits FOR EACH ROW EXECUTE FUNCTION public.git_branches_update_stats_fn();


--
-- Name: tasks tasks_stage_status_sync; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER tasks_stage_status_sync BEFORE INSERT OR UPDATE ON public.tasks FOR EACH ROW EXECUTE FUNCTION public.tasks_sync_stage_status();


--
-- Name: contexts trg_contexts_notify; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_contexts_notify AFTER INSERT OR DELETE OR UPDATE ON public.contexts FOR EACH ROW EXECUTE FUNCTION public.notify_aidis_change();


--
-- Name: TRIGGER trg_contexts_notify ON contexts; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TRIGGER trg_contexts_notify ON public.contexts IS 'SSE real-time update trigger - emits NOTIFY on aidis_changes channel';


--
-- Name: projects trg_projects_notify; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_projects_notify AFTER INSERT OR DELETE OR UPDATE ON public.projects FOR EACH ROW EXECUTE FUNCTION public.notify_aidis_change();


--
-- Name: TRIGGER trg_projects_notify ON projects; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TRIGGER trg_projects_notify ON public.projects IS 'SSE real-time update trigger - emits NOTIFY on aidis_changes channel';


--
-- Name: sessions trg_sessions_notify; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_sessions_notify AFTER INSERT OR DELETE OR UPDATE ON public.sessions FOR EACH ROW EXECUTE FUNCTION public.notify_sessions_change();


--
-- Name: tasks trg_tasks_closed_at_stamp; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tasks_closed_at_stamp BEFORE INSERT OR UPDATE ON public.tasks FOR EACH ROW EXECUTE FUNCTION public.tasks_stamp_closed_at();


--
-- Name: tasks trg_tasks_completed_at_stamp; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tasks_completed_at_stamp BEFORE INSERT OR UPDATE ON public.tasks FOR EACH ROW EXECUTE FUNCTION public.tasks_stamp_completed_at();


--
-- Name: tasks trg_tasks_notify; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_tasks_notify AFTER INSERT OR DELETE OR UPDATE ON public.tasks FOR EACH ROW EXECUTE FUNCTION public.notify_aidis_change();


--
-- Name: TRIGGER trg_tasks_notify ON tasks; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TRIGGER trg_tasks_notify ON public.tasks IS 'SSE real-time update trigger - emits NOTIFY on aidis_changes channel';


--
-- Name: technical_decisions trg_technical_decisions_notify; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trg_technical_decisions_notify AFTER INSERT OR DELETE OR UPDATE ON public.technical_decisions FOR EACH ROW EXECUTE FUNCTION public.notify_aidis_change();


--
-- Name: TRIGGER trg_technical_decisions_notify ON technical_decisions; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TRIGGER trg_technical_decisions_notify ON public.technical_decisions IS 'SSE real-time update trigger - emits NOTIFY on aidis_changes channel';


--
-- Name: sessions trigger_auto_generate_session_display_id; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trigger_auto_generate_session_display_id BEFORE INSERT ON public.sessions FOR EACH ROW EXECUTE FUNCTION public.auto_generate_session_display_id();


--
-- Name: tasks trigger_bump_tasks_version; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trigger_bump_tasks_version BEFORE UPDATE ON public.tasks FOR EACH ROW EXECUTE FUNCTION public.bump_tasks_version();


--
-- Name: sessions trigger_ensure_session_title; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trigger_ensure_session_title BEFORE INSERT OR UPDATE ON public.sessions FOR EACH ROW EXECUTE FUNCTION public.ensure_session_title();


--
-- Name: decision_outcomes trigger_generate_learning_insights; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trigger_generate_learning_insights AFTER INSERT OR UPDATE ON public.decision_outcomes FOR EACH ROW EXECUTE FUNCTION public.generate_learning_insights();


--
-- Name: task_claim_events trigger_task_claim_events_immutable; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trigger_task_claim_events_immutable BEFORE UPDATE ON public.task_claim_events FOR EACH ROW EXECUTE FUNCTION public.task_claim_events_immutable();


--
-- Name: decision_outcomes trigger_update_decision_outcome_status; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trigger_update_decision_outcome_status AFTER INSERT OR UPDATE ON public.decision_outcomes FOR EACH ROW EXECUTE FUNCTION public.update_decision_outcome_status();


--
-- Name: sessions trigger_update_session_activity; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trigger_update_session_activity BEFORE UPDATE ON public.sessions FOR EACH ROW WHEN (((old.metadata IS DISTINCT FROM new.metadata) OR ((old.title)::text IS DISTINCT FROM (new.title)::text))) EXECUTE FUNCTION public.update_session_activity();


--
-- Name: tasks trigger_update_tasks_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trigger_update_tasks_updated_at BEFORE UPDATE ON public.tasks FOR EACH ROW EXECUTE FUNCTION public.update_tasks_updated_at();


--
-- Name: code_analysis_sessions update_code_analysis_sessions_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_code_analysis_sessions_updated_at BEFORE UPDATE ON public.code_analysis_sessions FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: git_commits update_git_branches_comprehensive_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_git_branches_comprehensive_trigger AFTER INSERT OR UPDATE ON public.git_commits FOR EACH ROW EXECUTE FUNCTION public.update_git_branches_comprehensive();


--
-- Name: productivity_config update_productivity_config_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_productivity_config_updated_at BEFORE UPDATE ON public.productivity_config FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: projects update_projects_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_projects_updated_at BEFORE UPDATE ON public.projects FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: session_project_mappings update_session_mappings_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_session_mappings_updated_at BEFORE UPDATE ON public.session_project_mappings FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: sessions update_sessions_updated_at; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_sessions_updated_at BEFORE UPDATE ON public.sessions FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();


--
-- Name: sessions update_sessions_updated_at_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER update_sessions_updated_at_trigger BEFORE UPDATE ON public.sessions FOR EACH ROW EXECUTE FUNCTION public.update_sessions_updated_at();


--
-- Name: code_analysis_sessions validate_code_analysis_session_data; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER validate_code_analysis_session_data BEFORE INSERT OR UPDATE ON public.code_analysis_sessions FOR EACH ROW EXECUTE FUNCTION public.validate_code_analysis_session();


--
-- Name: git_commits validate_git_commits_normalized_trigger; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER validate_git_commits_normalized_trigger BEFORE INSERT OR UPDATE ON public.git_commits FOR EACH ROW EXECUTE FUNCTION public.validate_git_commits_normalized();


--
-- Name: account account_userId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.account
    ADD CONSTRAINT "account_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."user"(id) ON DELETE CASCADE;


--
-- Name: active_thread_anchors active_thread_anchors_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.active_thread_anchors
    ADD CONSTRAINT active_thread_anchors_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: actor_project_defaults actor_project_defaults_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.actor_project_defaults
    ADD CONSTRAINT actor_project_defaults_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: admin_users admin_users_auth_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_users
    ADD CONSTRAINT admin_users_auth_user_id_fkey FOREIGN KEY (auth_user_id) REFERENCES public."user"(id) ON DELETE SET NULL;


--
-- Name: admin_users admin_users_default_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_users
    ADD CONSTRAINT admin_users_default_project_id_fkey FOREIGN KEY (default_project_id) REFERENCES public.projects(id) ON DELETE SET NULL;


--
-- Name: admin_users admin_users_owner_principal_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_users
    ADD CONSTRAINT admin_users_owner_principal_id_fkey FOREIGN KEY (owner_principal_id) REFERENCES public.admin_users(id) ON DELETE SET NULL;


--
-- Name: analysis_session_links analysis_session_links_analysis_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.analysis_session_links
    ADD CONSTRAINT analysis_session_links_analysis_session_id_fkey FOREIGN KEY (analysis_session_id) REFERENCES public.code_analysis_sessions(id) ON DELETE CASCADE;


--
-- Name: analysis_session_links analysis_session_links_context_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.analysis_session_links
    ADD CONSTRAINT analysis_session_links_context_id_fkey FOREIGN KEY (context_id) REFERENCES public.contexts(id) ON DELETE SET NULL;


--
-- Name: analysis_session_links analysis_session_links_decision_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.analysis_session_links
    ADD CONSTRAINT analysis_session_links_decision_id_fkey FOREIGN KEY (decision_id) REFERENCES public.technical_decisions(id) ON DELETE SET NULL;


--
-- Name: analysis_session_links analysis_session_links_development_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.analysis_session_links
    ADD CONSTRAINT analysis_session_links_development_session_id_fkey FOREIGN KEY (development_session_id) REFERENCES public.sessions(id) ON DELETE CASCADE;


--
-- Name: analysis_session_links analysis_session_links_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.analysis_session_links
    ADD CONSTRAINT analysis_session_links_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: analytics_events analytics_events_context_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.analytics_events
    ADD CONSTRAINT analytics_events_context_id_fkey FOREIGN KEY (context_id) REFERENCES public.contexts(id) ON DELETE SET NULL;


--
-- Name: analytics_events analytics_events_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.analytics_events
    ADD CONSTRAINT analytics_events_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: api_tokens api_tokens_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.api_tokens
    ADD CONSTRAINT api_tokens_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.admin_users(id) ON DELETE CASCADE;


--
-- Name: auth_tokens auth_tokens_auth_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_tokens
    ADD CONSTRAINT auth_tokens_auth_session_id_fkey FOREIGN KEY (auth_session_id) REFERENCES public.session(id) ON DELETE CASCADE;


--
-- Name: auth_tokens auth_tokens_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_tokens
    ADD CONSTRAINT auth_tokens_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.admin_users(id);


--
-- Name: belief_adjudication_attempts belief_adjudication_attempts_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.belief_adjudication_attempts
    ADD CONSTRAINT belief_adjudication_attempts_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE SET NULL;


--
-- Name: belief_adjudication_costs belief_adjudication_costs_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.belief_adjudication_costs
    ADD CONSTRAINT belief_adjudication_costs_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE SET NULL;


--
-- Name: belief_adjudications belief_adjudications_minted_edge_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.belief_adjudications
    ADD CONSTRAINT belief_adjudications_minted_edge_id_fkey FOREIGN KEY (minted_edge_id) REFERENCES public.links(id) ON DELETE SET NULL;


--
-- Name: belief_adjudications belief_adjudications_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.belief_adjudications
    ADD CONSTRAINT belief_adjudications_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: branch_membership_moves branch_membership_moves_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.branch_membership_moves
    ADD CONSTRAINT branch_membership_moves_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: branch_memberships branch_memberships_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.branch_memberships
    ADD CONSTRAINT branch_memberships_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: branch_names branch_names_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.branch_names
    ADD CONSTRAINT branch_names_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: branch_positions branch_positions_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.branch_positions
    ADD CONSTRAINT branch_positions_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: bug_workflow_events bug_workflow_events_workflow_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bug_workflow_events
    ADD CONSTRAINT bug_workflow_events_workflow_id_fkey FOREIGN KEY (workflow_id) REFERENCES public.bug_workflows(id) ON DELETE CASCADE;


--
-- Name: code_analysis_sessions code_analysis_sessions_development_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.code_analysis_sessions
    ADD CONSTRAINT code_analysis_sessions_development_session_id_fkey FOREIGN KEY (development_session_id) REFERENCES public.sessions(id) ON DELETE SET NULL;


--
-- Name: code_analysis_sessions code_analysis_sessions_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.code_analysis_sessions
    ADD CONSTRAINT code_analysis_sessions_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: code_components code_components_last_analysis_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.code_components
    ADD CONSTRAINT code_components_last_analysis_session_id_fkey FOREIGN KEY (last_analysis_session_id) REFERENCES public.code_analysis_sessions(id) ON DELETE SET NULL;


--
-- Name: code_components code_components_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.code_components
    ADD CONSTRAINT code_components_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: code_dependencies code_dependencies_from_component_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.code_dependencies
    ADD CONSTRAINT code_dependencies_from_component_id_fkey FOREIGN KEY (from_component_id) REFERENCES public.code_components(id) ON DELETE CASCADE;


--
-- Name: code_dependencies code_dependencies_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.code_dependencies
    ADD CONSTRAINT code_dependencies_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: code_dependencies code_dependencies_to_component_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.code_dependencies
    ADD CONSTRAINT code_dependencies_to_component_id_fkey FOREIGN KEY (to_component_id) REFERENCES public.code_components(id) ON DELETE CASCADE;


--
-- Name: commit_session_links commit_session_links_commit_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.commit_session_links
    ADD CONSTRAINT commit_session_links_commit_id_fkey FOREIGN KEY (commit_id) REFERENCES public.git_commits(id) ON DELETE CASCADE;


--
-- Name: commit_session_links commit_session_links_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.commit_session_links
    ADD CONSTRAINT commit_session_links_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: complexity_metrics complexity_metrics_spindle_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.complexity_metrics
    ADD CONSTRAINT complexity_metrics_spindle_id_fkey FOREIGN KEY (spindle_id) REFERENCES public.spindles(id) ON DELETE CASCADE;


--
-- Name: contexts contexts_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.contexts
    ADD CONSTRAINT contexts_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: contexts contexts_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.contexts
    ADD CONSTRAINT contexts_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.sessions(id) ON DELETE SET NULL;


--
-- Name: decision_impact_analysis decision_impact_analysis_impacted_decision_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.decision_impact_analysis
    ADD CONSTRAINT decision_impact_analysis_impacted_decision_id_fkey FOREIGN KEY (impacted_decision_id) REFERENCES public.technical_decisions(id) ON DELETE CASCADE;


--
-- Name: decision_impact_analysis decision_impact_analysis_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.decision_impact_analysis
    ADD CONSTRAINT decision_impact_analysis_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: decision_impact_analysis decision_impact_analysis_source_decision_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.decision_impact_analysis
    ADD CONSTRAINT decision_impact_analysis_source_decision_id_fkey FOREIGN KEY (source_decision_id) REFERENCES public.technical_decisions(id) ON DELETE CASCADE;


--
-- Name: decision_learning_insights decision_learning_insights_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.decision_learning_insights
    ADD CONSTRAINT decision_learning_insights_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: decision_metrics decision_metrics_spindle_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.decision_metrics
    ADD CONSTRAINT decision_metrics_spindle_id_fkey FOREIGN KEY (spindle_id) REFERENCES public.spindles(id) ON DELETE CASCADE;


--
-- Name: decision_outcomes decision_outcomes_decision_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.decision_outcomes
    ADD CONSTRAINT decision_outcomes_decision_id_fkey FOREIGN KEY (decision_id) REFERENCES public.technical_decisions(id) ON DELETE CASCADE;


--
-- Name: decision_outcomes decision_outcomes_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.decision_outcomes
    ADD CONSTRAINT decision_outcomes_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: decision_retrospectives decision_retrospectives_decision_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.decision_retrospectives
    ADD CONSTRAINT decision_retrospectives_decision_id_fkey FOREIGN KEY (decision_id) REFERENCES public.technical_decisions(id) ON DELETE CASCADE;


--
-- Name: decision_retrospectives decision_retrospectives_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.decision_retrospectives
    ADD CONSTRAINT decision_retrospectives_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: event_log event_log_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_log
    ADD CONSTRAINT event_log_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: event_log event_log_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_log
    ADD CONSTRAINT event_log_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.sessions(id);


--
-- Name: feedback feedback_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.feedback
    ADD CONSTRAINT feedback_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.admin_users(id) ON DELETE SET NULL;


--
-- Name: file_analysis_cache file_analysis_cache_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.file_analysis_cache
    ADD CONSTRAINT file_analysis_cache_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: code_analysis_sessions fk_code_analysis_sessions_commit; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.code_analysis_sessions
    ADD CONSTRAINT fk_code_analysis_sessions_commit FOREIGN KEY (project_id, commit_sha) REFERENCES public.git_commits(project_id, commit_sha) ON DELETE SET NULL;


--
-- Name: session_activities fk_session_activities_session; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_activities
    ADD CONSTRAINT fk_session_activities_session FOREIGN KEY (session_id) REFERENCES public.sessions(id) ON DELETE CASCADE;


--
-- Name: session_files fk_session_files_session; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_files
    ADD CONSTRAINT fk_session_files_session FOREIGN KEY (session_id) REFERENCES public.sessions(id) ON DELETE CASCADE;


--
-- Name: tasks fk_tasks_project; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT fk_tasks_project FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: tasks fk_tasks_session_id; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tasks
    ADD CONSTRAINT fk_tasks_session_id FOREIGN KEY (session_id) REFERENCES public.sessions(id) ON DELETE SET NULL;


--
-- Name: git_branches git_branches_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.git_branches
    ADD CONSTRAINT git_branches_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: git_commits git_commits_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.git_commits
    ADD CONSTRAINT git_commits_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: git_file_changes git_file_changes_commit_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.git_file_changes
    ADD CONSTRAINT git_file_changes_commit_id_fkey FOREIGN KEY (commit_id) REFERENCES public.git_commits(id) ON DELETE CASCADE;


--
-- Name: git_file_changes git_file_changes_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.git_file_changes
    ADD CONSTRAINT git_file_changes_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: links links_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.links
    ADD CONSTRAINT links_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: oauthAccessToken oauthAccessToken_clientId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."oauthAccessToken"
    ADD CONSTRAINT "oauthAccessToken_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES public."oauthClient"("clientId") ON DELETE CASCADE;


--
-- Name: oauthAccessToken oauthAccessToken_refreshId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."oauthAccessToken"
    ADD CONSTRAINT "oauthAccessToken_refreshId_fkey" FOREIGN KEY ("refreshId") REFERENCES public."oauthRefreshToken"(id) ON DELETE CASCADE;


--
-- Name: oauthAccessToken oauthAccessToken_sessionId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."oauthAccessToken"
    ADD CONSTRAINT "oauthAccessToken_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES public.session(id) ON DELETE SET NULL;


--
-- Name: oauthAccessToken oauthAccessToken_userId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."oauthAccessToken"
    ADD CONSTRAINT "oauthAccessToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."user"(id) ON DELETE CASCADE;


--
-- Name: oauthClient oauthClient_userId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."oauthClient"
    ADD CONSTRAINT "oauthClient_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."user"(id) ON DELETE CASCADE;


--
-- Name: oauthConsent oauthConsent_clientId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."oauthConsent"
    ADD CONSTRAINT "oauthConsent_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES public."oauthClient"("clientId") ON DELETE CASCADE;


--
-- Name: oauthConsent oauthConsent_userId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."oauthConsent"
    ADD CONSTRAINT "oauthConsent_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."user"(id) ON DELETE CASCADE;


--
-- Name: oauthRefreshToken oauthRefreshToken_clientId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."oauthRefreshToken"
    ADD CONSTRAINT "oauthRefreshToken_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES public."oauthClient"("clientId") ON DELETE CASCADE;


--
-- Name: oauthRefreshToken oauthRefreshToken_sessionId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."oauthRefreshToken"
    ADD CONSTRAINT "oauthRefreshToken_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES public.session(id) ON DELETE SET NULL;


--
-- Name: oauthRefreshToken oauthRefreshToken_userId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."oauthRefreshToken"
    ADD CONSTRAINT "oauthRefreshToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."user"(id) ON DELETE CASCADE;


--
-- Name: principal_project_state principal_project_state_principal_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.principal_project_state
    ADD CONSTRAINT principal_project_state_principal_id_fkey FOREIGN KEY (principal_id) REFERENCES public.admin_users(id) ON DELETE CASCADE;


--
-- Name: principal_project_state principal_project_state_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.principal_project_state
    ADD CONSTRAINT principal_project_state_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: reasoning_patterns reasoning_patterns_spindle_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.reasoning_patterns
    ADD CONSTRAINT reasoning_patterns_spindle_id_fkey FOREIGN KEY (spindle_id) REFERENCES public.spindles(id) ON DELETE CASCADE;


--
-- Name: session_activities session_activities_to_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_activities
    ADD CONSTRAINT session_activities_to_session_id_fkey FOREIGN KEY (to_session_id) REFERENCES public.sessions(id) ON DELETE SET NULL;


--
-- Name: session_pins session_pins_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_pins
    ADD CONSTRAINT session_pins_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.sessions(id) ON DELETE CASCADE;


--
-- Name: session_project_mappings session_project_mappings_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session_project_mappings
    ADD CONSTRAINT session_project_mappings_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: session session_userId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.session
    ADD CONSTRAINT "session_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."user"(id) ON DELETE CASCADE;


--
-- Name: sessions sessions_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: sessions sessions_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.admin_users(id) ON DELETE SET NULL;


--
-- Name: spindles spindles_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.spindles
    ADD CONSTRAINT spindles_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.sessions(id);


--
-- Name: task_attachments task_attachments_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.task_attachments
    ADD CONSTRAINT task_attachments_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id);


--
-- Name: task_attachments task_attachments_task_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.task_attachments
    ADD CONSTRAINT task_attachments_task_id_fkey FOREIGN KEY (task_id) REFERENCES public.tasks(id) ON DELETE CASCADE;


--
-- Name: task_claim_events task_claim_events_task_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.task_claim_events
    ADD CONSTRAINT task_claim_events_task_id_fkey FOREIGN KEY (task_id) REFERENCES public.tasks(id) ON DELETE CASCADE;


--
-- Name: technical_decisions technical_decisions_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.technical_decisions
    ADD CONSTRAINT technical_decisions_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: technical_decisions technical_decisions_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.technical_decisions
    ADD CONSTRAINT technical_decisions_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.sessions(id) ON DELETE SET NULL;


--
-- Name: technical_decisions technical_decisions_superseded_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.technical_decisions
    ADD CONSTRAINT technical_decisions_superseded_by_fkey FOREIGN KEY (superseded_by) REFERENCES public.technical_decisions(id);


--
-- Name: user_branch_pins user_branch_pins_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_branch_pins
    ADD CONSTRAINT user_branch_pins_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: user_branch_pins user_branch_pins_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_branch_pins
    ADD CONSTRAINT user_branch_pins_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.admin_users(id) ON DELETE CASCADE;


--
-- Name: user_project_access user_project_access_granted_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_project_access
    ADD CONSTRAINT user_project_access_granted_by_fkey FOREIGN KEY (granted_by) REFERENCES public.admin_users(id) ON DELETE SET NULL;


--
-- Name: user_project_access user_project_access_project_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_project_access
    ADD CONSTRAINT user_project_access_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;


--
-- Name: user_project_access user_project_access_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_project_access
    ADD CONSTRAINT user_project_access_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.admin_users(id) ON DELETE CASCADE;


--
-- PostgreSQL database dump complete
--


--
-- Seed: the instance principal (migration 131), inserted only when no service row exists.
--

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.admin_users WHERE kind = 'service') THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM public.admin_users
              WHERE username = 'instance' OR email = 'instance@principal.invalid') THEN
    RAISE EXCEPTION
      'baseline refused: an admin_users row already uses the username ''instance'' or the email ''instance@principal.invalid'', which the instance principal needs.';
  END IF;
  INSERT INTO public.admin_users (username, email, role, is_active, kind, password_hash, auth_user_id)
  VALUES ('instance', 'instance@principal.invalid', 'service', true, 'service', NULL, NULL);
END
$$;

RESET check_function_bodies;
