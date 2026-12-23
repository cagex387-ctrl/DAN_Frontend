-- Offline sync support + richer reports.

-- 1) Incremental manifest sync + idempotent offline scans
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS last_scan_id UUID;

CREATE OR REPLACE FUNCTION public.touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS tickets_touch_updated_at ON public.tickets;
CREATE TRIGGER tickets_touch_updated_at BEFORE UPDATE ON public.tickets
  FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

CREATE INDEX IF NOT EXISTS tickets_event_updated_idx ON public.tickets (event_id, updated_at, id);

-- 2) Report v2: per-scanner performance + peak hour
CREATE OR REPLACE FUNCTION public.event_report(p_event UUID)
RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'total',     (SELECT count(*) FROM public.tickets WHERE event_id = p_event),
    'checkedIn', (SELECT count(*) FROM public.tickets WHERE event_id = p_event AND checked_in),
    'firstScan', (SELECT min(checked_in_at) FROM public.tickets WHERE event_id = p_event AND checked_in),
    'lastScan',  (SELECT max(checked_in_at) FROM public.tickets WHERE event_id = p_event AND checked_in),
    'duplicates',(SELECT count(*) FROM public.audit_logs WHERE event_id = p_event AND action = 'SCAN_DUPLICATE'),
    'notFound',  (SELECT count(*) FROM public.audit_logs WHERE event_id = p_event AND action = 'SCAN_NOT_FOUND'),
    'byType', COALESCE((SELECT jsonb_agg(jsonb_build_object('type', k, 'total', t, 'checkedIn', c) ORDER BY t DESC)
      FROM (SELECT COALESCE(ticket_type, 'General') k, count(*) t, count(*) FILTER (WHERE checked_in) c
            FROM public.tickets WHERE event_id = p_event GROUP BY 1) x), '[]'::jsonb),
    'byGate', COALESCE((SELECT jsonb_agg(jsonb_build_object('gate', k, 'count', n) ORDER BY n DESC)
      FROM (SELECT COALESCE(checked_in_by, 'Unknown') k, count(*) n
            FROM public.tickets WHERE event_id = p_event AND checked_in GROUP BY 1) x), '[]'::jsonb),
    'hourly', COALESCE((SELECT jsonb_agg(jsonb_build_object('hour', h, 'count', n) ORDER BY h)
      FROM (SELECT date_trunc('hour', checked_in_at) h, count(*) n
            FROM public.tickets WHERE event_id = p_event AND checked_in GROUP BY 1) x), '[]'::jsonb),
    'peakHour', (SELECT jsonb_build_object('hour', h, 'count', n)
      FROM (SELECT date_trunc('hour', checked_in_at) h, count(*) n
            FROM public.tickets WHERE event_id = p_event AND checked_in GROUP BY 1 ORDER BY n DESC LIMIT 1) x),
    'byScanner', COALESCE((SELECT jsonb_agg(jsonb_build_object('scanner', k, 'admitted', ok, 'duplicates', dup, 'rejected', nf) ORDER BY ok DESC)
      FROM (SELECT COALESCE(actor_name, 'Unknown') k,
                   count(*) FILTER (WHERE action = 'SCAN_OK') ok,
                   count(*) FILTER (WHERE action = 'SCAN_DUPLICATE') dup,
                   count(*) FILTER (WHERE action IN ('SCAN_NOT_FOUND', 'SCAN_DENIED')) nf
            FROM public.audit_logs
            WHERE event_id = p_event AND action IN ('SCAN_OK', 'SCAN_DUPLICATE', 'SCAN_NOT_FOUND', 'SCAN_DENIED')
            GROUP BY 1) x), '[]'::jsonb)
  );
$$;
REVOKE ALL ON FUNCTION public.event_report(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.event_report(UUID) TO service_role;
