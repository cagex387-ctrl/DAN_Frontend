-- Multi-platform ticket integrations: every ticket knows where it was sold (source) and its booking id on that
-- platform, can be voided (cancelled/refunded), and a booking row can admit a custom number of people.

ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'manual'
  CHECK (source IN ('manual', 'bookmyshow', 'district', 'swiggy', 'other'));
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS external_id TEXT;            -- booking / order id on the platform
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'void'));
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS void_reason TEXT;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS people_override INT CHECK (people_override BETWEEN 1 AND 500);

-- Re-importing the same platform export is idempotent: one row per (event, platform, booking id)
CREATE UNIQUE INDEX IF NOT EXISTS tickets_source_external_idx ON public.tickets (event_id, source, external_id) WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS tickets_event_source_idx ON public.tickets (event_id, source);

CREATE TABLE IF NOT EXISTS public.integrations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id UUID NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('bookmyshow', 'district', 'swiggy', 'other')),
  label TEXT,
  api_key_hash TEXT,            -- sha256 of the secret part; the secret is shown once
  key_prefix TEXT UNIQUE,       -- public part used to look the key up
  webhook_url TEXT,
  webhook_secret TEXT,
  mapping JSONB,                -- last used column / category mapping (pre-fills the next import)
  last_import_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (event_id, platform)
);

CREATE TABLE IF NOT EXISTS public.import_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id UUID NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  filename TEXT,
  uploaded_by TEXT,
  counts JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS import_batches_event_idx ON public.import_batches (event_id, created_at DESC);
ALTER TABLE public.integrations   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_batches ENABLE ROW LEVEL SECURITY;

-- Entry log: legacy rows now respect people_override too
CREATE OR REPLACE VIEW public.entry_log AS
  SELECT e.ticket_id, e.event_id, e.day, e.entered_at, e.gate, e.people FROM public.ticket_entries e
  UNION ALL
  SELECT t.id, t.event_id, (t.checked_in_at AT TIME ZONE ev.timezone)::date, t.checked_in_at, t.checked_in_by, COALESCE(t.people_override, tt.people, 1)
  FROM public.tickets t
  JOIN public.events ev ON ev.id = t.event_id
  LEFT JOIN public.ticket_types tt ON tt.event_id = t.event_id AND lower(tt.name) = lower(t.ticket_type)
  WHERE t.checked_in AND t.checked_in_at IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.ticket_entries x WHERE x.ticket_id = t.id);

-- ── Atomic check-in: + void tickets, + people_override, + source ───────────
CREATE OR REPLACE FUNCTION public.checkin_ticket(
  p_event UUID, p_codes TEXT[], p_gate TEXT, p_at TIMESTAMPTZ, p_scan_id UUID DEFAULT NULL, p_force BOOLEAN DEFAULT false
) RETURNS JSONB LANGUAGE plpgsql AS $$
DECLARE
  t public.tickets%ROWTYPE;
  ev public.events%ROWTYPE;
  tt public.ticket_types%ROWTYPE;
  v_people INT := 1;
  v_mode TEXT := 'once';
  v_perks TEXT;
  v_day DATE;
  v_first public.ticket_entries%ROWTYPE;
  v_has_first BOOLEAN;
  v_today public.ticket_entries%ROWTYPE;
  v_has_today BOOLEAN;
  v_legacy BOOLEAN;
  v_legacy_day DATE;
  v_total INT;
  base JSONB;
BEGIN
  SELECT * INTO t FROM public.tickets WHERE event_id = p_event AND ticket_code = ANY(p_codes)
    ORDER BY ticket_code LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_found'); END IF;

  SELECT * INTO ev FROM public.events WHERE id = p_event;
  SELECT * INTO tt FROM public.ticket_types WHERE event_id = p_event AND lower(name) = lower(t.ticket_type);
  IF FOUND THEN v_people := tt.people; v_mode := tt.mode; v_perks := tt.perks; END IF;
  IF t.people_override IS NOT NULL THEN v_people := t.people_override; END IF;
  v_day := (p_at AT TIME ZONE ev.timezone)::date;

  base := jsonb_build_object(
    'ticketCode', t.ticket_code, 'attendeeName', t.attendee_name, 'ticketType', t.ticket_type,
    'people', v_people, 'mode', v_mode, 'perks', v_perks, 'day', v_day, 'source', t.source);

  -- Cancelled / refunded on the platform: never admit (not even an admin override)
  IF t.status = 'void' THEN
    RETURN base || jsonb_build_object('outcome', 'void', 'voidReason', t.void_reason);
  END IF;

  IF p_scan_id IS NOT NULL AND t.last_scan_id = p_scan_id THEN
    RETURN base || jsonb_build_object('outcome', 'ok', 'retry', true, 'checkedInAt', t.checked_in_at, 'checkedInBy', t.checked_in_by);
  END IF;

  IF NOT p_force AND cardinality(ev.days) > 0 AND NOT (v_day = ANY (ev.days)) THEN
    RETURN base || jsonb_build_object('outcome', 'wrong_day', 'validDays', to_jsonb(ev.days));
  END IF;

  SELECT * INTO v_first FROM public.ticket_entries WHERE ticket_id = t.id ORDER BY entered_at LIMIT 1;
  v_has_first := FOUND;
  v_legacy := t.checked_in AND NOT v_has_first;
  v_legacy_day := (t.checked_in_at AT TIME ZONE ev.timezone)::date;

  IF v_mode = 'once' THEN
    IF v_has_first OR v_legacy THEN
      RETURN base || jsonb_build_object('outcome', 'duplicate', 'scope', 'ever',
        'checkedInAt', COALESCE(v_first.entered_at, t.checked_in_at), 'checkedInBy', COALESCE(v_first.gate, t.checked_in_by));
    END IF;
  ELSE
    SELECT * INTO v_today FROM public.ticket_entries WHERE ticket_id = t.id AND day = v_day;
    v_has_today := FOUND;
    IF v_has_today OR (v_legacy AND v_legacy_day = v_day) THEN
      RETURN base || jsonb_build_object('outcome', 'duplicate', 'scope', 'today',
        'checkedInAt', COALESCE(v_today.entered_at, t.checked_in_at), 'checkedInBy', COALESCE(v_today.gate, t.checked_in_by));
    END IF;
  END IF;

  INSERT INTO public.ticket_entries (ticket_id, event_id, day, entered_at, gate, people, scan_id)
    VALUES (t.id, p_event, v_day, p_at, p_gate, v_people, p_scan_id);
  UPDATE public.tickets SET checked_in = true, checked_in_at = p_at, checked_in_by = p_gate,
    last_scan_id = COALESCE(p_scan_id, last_scan_id) WHERE id = t.id;
  SELECT count(*) INTO v_total FROM public.ticket_entries WHERE ticket_id = t.id;

  RETURN base || jsonb_build_object('outcome', 'ok', 'checkedInAt', p_at, 'checkedInBy', p_gate, 'entriesTotal', v_total);
END $$;
REVOKE ALL ON FUNCTION public.checkin_ticket(UUID, TEXT[], TEXT, TIMESTAMPTZ, UUID, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.checkin_ticket(UUID, TEXT[], TEXT, TIMESTAMPTZ, UUID, BOOLEAN) TO service_role;

-- ── Dashboard numbers: void tickets are excluded ──────────────────────────
CREATE OR REPLACE FUNCTION public.event_stats(p_event UUID) RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH ev AS (SELECT timezone FROM public.events WHERE id = p_event),
  tk AS (
    SELECT t.checked_in, COALESCE(t.people_override, tt.people, 1) AS people
    FROM public.tickets t LEFT JOIN public.ticket_types tt ON tt.event_id = t.event_id AND lower(tt.name) = lower(t.ticket_type)
    WHERE t.event_id = p_event AND t.status = 'active')
  SELECT jsonb_build_object(
    'total',       (SELECT count(*) FROM tk),
    'checkedIn',   (SELECT count(*) FROM tk WHERE checked_in),
    'peopleTotal', (SELECT COALESCE(sum(people), 0) FROM tk),
    'peopleIn',    (SELECT COALESCE(sum(people), 0) FROM tk WHERE checked_in),
    'peopleToday', (SELECT COALESCE(sum(l.people), 0) FROM public.entry_log l, ev
                    WHERE l.event_id = p_event AND l.day = (now() AT TIME ZONE ev.timezone)::date),
    'today',       (SELECT (now() AT TIME ZONE ev.timezone)::date FROM ev),
    'voided',      (SELECT count(*) FROM public.tickets WHERE event_id = p_event AND status = 'void')
  );
$$;
REVOKE ALL ON FUNCTION public.event_stats(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.event_stats(UUID) TO service_role;

-- ── Offline manifest: + status, people override, source ───────────────────
CREATE OR REPLACE FUNCTION public.event_manifest(p_event UUID, p_since TIMESTAMPTZ, p_after UUID, p_limit INT)
RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT COALESCE(jsonb_agg(r ORDER BY (r->>'u')::timestamptz, r->>'id'), '[]'::jsonb) FROM (
    SELECT jsonb_build_object(
      'id', t.id, 'c', t.ticket_code, 'n', t.attendee_name, 't', t.ticket_type, 'i', t.checked_in,
      'a', t.checked_in_at, 'b', t.checked_in_by, 'u', t.updated_at,
      'st', t.status, 'p', t.people_override, 'src', t.source,
      'd', COALESCE((SELECT jsonb_agg(x.day ORDER BY x.day) FROM public.ticket_entries x WHERE x.ticket_id = t.id), '[]'::jsonb)
    ) AS r
    FROM public.tickets t
    WHERE t.event_id = p_event
      AND (p_since IS NULL
           OR (p_after IS NULL AND t.updated_at >= p_since)
           OR (p_after IS NOT NULL AND (t.updated_at, t.id) > (p_since, p_after)))
    ORDER BY t.updated_at, t.id
    LIMIT p_limit
  ) q;
$$;
REVOKE ALL ON FUNCTION public.event_manifest(UUID, TIMESTAMPTZ, UUID, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.event_manifest(UUID, TIMESTAMPTZ, UUID, INT) TO service_role;

-- ── Report v4: void excluded, split by source ─────────────────────────────
CREATE OR REPLACE FUNCTION public.event_report(p_event UUID)
RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH tk AS (
    SELECT t.*, COALESCE(t.people_override, tt.people, 1) AS ppl
    FROM public.tickets t LEFT JOIN public.ticket_types tt ON tt.event_id = t.event_id AND lower(tt.name) = lower(t.ticket_type)
    WHERE t.event_id = p_event AND t.status = 'active')
  SELECT jsonb_build_object(
    'total',       (SELECT count(*) FROM tk),
    'checkedIn',   (SELECT count(*) FROM tk WHERE checked_in),
    'peopleTotal', (SELECT COALESCE(sum(ppl), 0) FROM tk),
    'peopleIn',    (SELECT COALESCE(sum(ppl), 0) FROM tk WHERE checked_in),
    'voided',      (SELECT count(*) FROM public.tickets WHERE event_id = p_event AND status = 'void'),
    'firstScan',   (SELECT min(entered_at) FROM public.entry_log WHERE event_id = p_event),
    'lastScan',    (SELECT max(entered_at) FROM public.entry_log WHERE event_id = p_event),
    'duplicates',  (SELECT count(*) FROM public.audit_logs WHERE event_id = p_event AND action = 'SCAN_DUPLICATE'),
    'notFound',    (SELECT count(*) FROM public.audit_logs WHERE event_id = p_event AND action = 'SCAN_NOT_FOUND'),
    'wrongDay',    (SELECT count(*) FROM public.audit_logs WHERE event_id = p_event AND action = 'SCAN_WRONG_DAY'),
    'bySource', COALESCE((SELECT jsonb_agg(jsonb_build_object('source', k, 'total', t, 'checkedIn', c, 'people', p, 'peopleIn', pi) ORDER BY t DESC)
      FROM (SELECT source k, count(*) t, count(*) FILTER (WHERE checked_in) c, sum(ppl) p, COALESCE(sum(ppl) FILTER (WHERE checked_in), 0) pi
            FROM tk GROUP BY 1) x), '[]'::jsonb),
    'byType', COALESCE((SELECT jsonb_agg(jsonb_build_object('type', k, 'total', t, 'checkedIn', c, 'people', p) ORDER BY t DESC)
      FROM (SELECT COALESCE(ticket_type, 'General') k, count(*) t, count(*) FILTER (WHERE checked_in) c,
                   sum(ppl) FILTER (WHERE checked_in) p
            FROM tk GROUP BY 1) x), '[]'::jsonb),
    'byGate', COALESCE((SELECT jsonb_agg(jsonb_build_object('gate', k, 'count', n) ORDER BY n DESC)
      FROM (SELECT COALESCE(gate, 'Unknown') k, sum(people) n FROM public.entry_log WHERE event_id = p_event GROUP BY 1) x), '[]'::jsonb),
    'byDay', COALESCE((SELECT jsonb_agg(jsonb_build_object('day', d, 'people', n, 'tickets', c) ORDER BY d)
      FROM (SELECT day d, sum(people) n, count(*) c FROM public.entry_log WHERE event_id = p_event GROUP BY 1) x), '[]'::jsonb),
    'hourly', COALESCE((SELECT jsonb_agg(jsonb_build_object('hour', h, 'count', n) ORDER BY h)
      FROM (SELECT date_trunc('hour', entered_at) h, sum(people) n FROM public.entry_log WHERE event_id = p_event GROUP BY 1) x), '[]'::jsonb),
    'peakHour', (SELECT jsonb_build_object('hour', h, 'count', n)
      FROM (SELECT date_trunc('hour', entered_at) h, sum(people) n FROM public.entry_log WHERE event_id = p_event GROUP BY 1 ORDER BY n DESC LIMIT 1) x),
    'byScanner', COALESCE((SELECT jsonb_agg(jsonb_build_object('scanner', k, 'admitted', ok, 'duplicates', dup, 'rejected', nf) ORDER BY ok DESC)
      FROM (SELECT COALESCE(actor_name, 'Unknown') k,
                   count(*) FILTER (WHERE action = 'SCAN_OK') ok,
                   count(*) FILTER (WHERE action = 'SCAN_DUPLICATE') dup,
                   count(*) FILTER (WHERE action IN ('SCAN_NOT_FOUND', 'SCAN_DENIED', 'SCAN_WRONG_DAY', 'SCAN_VOID')) nf
            FROM public.audit_logs
            WHERE event_id = p_event AND action IN ('SCAN_OK', 'SCAN_DUPLICATE', 'SCAN_NOT_FOUND', 'SCAN_DENIED', 'SCAN_WRONG_DAY', 'SCAN_VOID')
            GROUP BY 1) x), '[]'::jsonb)
  );
$$;
REVOKE ALL ON FUNCTION public.event_report(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.event_report(UUID) TO service_role;
