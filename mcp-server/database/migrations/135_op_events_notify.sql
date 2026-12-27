-- =============================================================================
-- 135_op_events_notify.sql
-- =============================================================================
-- Each committed op_events row announces its seq on the notify channel
-- OP_EVENTS_NOTIFY_CHANNEL (packages/contracts/src/sseEvents.ts), which the Command
-- backend's event feed LISTENs on. The payload is the seq alone: a reader fetches the
-- row itself, so a lost or coalesced notification costs only a delay (the feed also
-- reads on every (re)connect). NOTIFY is delivered at commit, so a rolled-back insert
-- announces nothing.
-- Touches only op_events: no foreign key, no column, no other table.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.op_events_notify() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    PERFORM pg_notify('mandrel_op_events', NEW.seq::text);
    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_op_events_notify ON public.op_events;
CREATE TRIGGER trg_op_events_notify
    AFTER INSERT ON public.op_events
    FOR EACH ROW EXECUTE FUNCTION public.op_events_notify();
