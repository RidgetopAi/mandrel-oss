-- =============================================================================
-- 133_tasks_sync_stage_status_comment.sql
-- =============================================================================
-- Rewrites one comment line in the body of tasks_sync_stage_status() so it names only
-- "migration 103". The code is unchanged: every other byte of the body is as before, so
-- the function behaves identically. The function body is part of the schema fingerprint
-- (scripts/schema-reference.sql.txt), so the reference line for this function moves with
-- this migration.
--
-- It also repairs the ledger row of the consolidated baseline on an existing database.
-- The baseline file was edited in the same release (its copy of this function carries the
-- same comment), so its sha256 changed; a database that stamped the earlier bytes would
-- otherwise print a checksum mismatch warning on every boot. The UPDATE matches only the
-- earlier hash, so a database that installed the current baseline is not touched.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.tasks_sync_stage_status() RETURNS trigger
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

UPDATE _aidis_migrations
   SET checksum = '21f6dcfa8332dc38c769db65d40e6d48e18d4c9cd72fc2b1908e112e9c977488'
 WHERE filename = '000_baseline_through_132.sql'
   AND checksum = '3e186624a202c96288494d2301e539eaba9559868af6793cdc94b66bf0a6880f';
