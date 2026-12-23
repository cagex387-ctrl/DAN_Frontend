-- Event days, ticket types (people + entry rule + perks) and per-day entries.
--
--   people : how many people ONE scan admits (Single 1, Couple 2, Family 4)
--   mode   : 'once'  = a single entry on any event day, then the ticket is used up
--            'daily' = one entry per event day (Complimentary / VIP pass)
--   perks  : free-text description shown to staff

ALTER TABLE public.events ADD COLUMN IF NOT EXISTS days DATE[] NOT NULL DEFAULT '{}';
ALTER TABLE public.events ADD COLUMN IF NOT EXISTS timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata';

CREATE TABLE IF NOT EXISTS public.ticket_types (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id UUID NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  people INT NOT NULL DEFAULT 1 CHECK (people BETWEEN 1 AND 50),
  mode TEXT NOT NULL DEFAULT 'once' CHECK (mode IN ('once', 'daily')),
  perks TEXT,
  sort INT NOT NULL DEFAULT 0,
  UNIQUE (event_id, name)
);

CREATE TABLE IF NOT EXISTS public.ticket_entries (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ticket_id UUID NOT NULL REFERENCES public.tickets(id) ON DELETE CASCADE,
  event_id UUID NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  entered_at TIMESTAMPTZ NOT NULL,
  gate TEXT,
  people INT NOT NULL DEFAULT 1,
  scan_id UUID,
  UNIQUE (ticket_id, day)
);
CREATE INDEX IF NOT EXISTS ticket_entries_event_time_idx ON public.ticket_entries (event_id, entered_at DESC);
CREATE INDEX IF NOT EXISTS ticket_entries_event_day_idx ON public.ticket_entries (event_id, day);

ALTER TABLE public.ticket_types   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ticket_entries ENABLE ROW LEVEL SECURITY;

-- Every entry, including tickets checked in before this migration (which have no ticket_entries row).
CREATE OR REPLACE VIEW public.entry_log AS
  SELECT e.ticket_id, e.event_id, e.day, e.entered_at, e.gate, e.people FROM public.ticket_entries e
  UNION ALL
  SELECT t.id, t.event_id, (t.checked_in_at AT TIME ZONE ev.timezone)::date, t.checked_in_at, t.checked_in_by, COALESCE(tt.people, 1)
  FROM public.tickets t
  JOIN public.events ev ON ev.id = t.event_id
  LEFT JOIN public.ticket_types tt ON tt.event_id = t.event_id AND lower(tt.name) = lower(t.ticket_type)
  WHERE t.checked_in AND t.checked_in_at IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.ticket_entries x WHERE x.ticket_id = t.id);
REVOKE ALL ON public.entry_log FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.entry_log TO service_role;

-- ── Atomic check-in ───────────────────────────────────────────────────────
-- The ticket row is locked (FOR UPDATE) so simultaneous scans of one ticket are serialised:
-- exactly one wins. p_force skips the event-day check (admin manual override).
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
  v_day := (p_at AT TIME ZONE ev.timezone)::date;

  base := jsonb_build_object(
    'ticketCode', t.ticket_code, 'attendeeName', t.attendee_name, 'ticketType', t.ticket_type,
    'people', v_people, 'mode', v_mode, 'perks', v_perks, 'day', v_day);

  -- Retry of a scan we already applied (lost response / offline re-sync): report success again.
  IF p_scan_id IS NOT NULL AND t.last_scan_id = p_scan_id THEN
    RETURN base || jsonb_build_object('outcome', 'ok', 'retry', true, 'checkedInAt', t.checked_in_at, 'checkedInBy', t.checked_in_by);
  END IF;

  -- Event-day check
  IF NOT p_force AND cardinality(ev.days) > 0 AND NOT (v_day = ANY (ev.days)) THEN
    RETURN base || jsonb_build_object('outcome', 'wrong_day', 'validDays', to_jsonb(ev.days));
  END IF;

  SELECT * INTO v_first FROM public.ticket_entries WHERE ticket_id = t.id ORDER BY entered_at LIMIT 1;
  v_has_first := FOUND;
  v_legacy := t.checked_in AND NOT v_has_first;      -- checked in before ticket_entries existed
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

-- ── Dashboard numbers in one round trip ───────────────────────────────────
CREATE OR REPLACE FUNCTION public.event_stats(p_event UUID) RETURNS JSONB LANGUAGE sql STABLE AS $$
  WITH ev AS (SELECT timezone FROM public.events WHERE id = p_event),
  tk AS (
    SELECT t.checked_in, COALESCE(tt.people, 1) AS people
    FROM public.tickets t LEFT JOIN public.ticket_types tt ON tt.event_id = t.event_id AND lower(tt.name) = lower(t.ticket_type)
    WHERE t.event_id = p_event)
  SELECT jsonb_build_object(
    'total',       (SELECT count(*) FROM tk),
    'checkedIn',   (SELECT count(*) FROM tk WHERE checked_in),
    'peopleTotal', (SELECT COALESCE(sum(people), 0) FROM tk),
    'peopleIn',    (SELECT COALESCE(sum(people), 0) FROM tk WHERE checked_in),
    'peopleToday', (SELECT COALESCE(sum(l.people), 0) FROM public.entry_log l, ev
                    WHERE l.event_id = p_event AND l.day = (now() AT TIME ZONE ev.timezone)::date),
    'today',       (SELECT (now() AT TIME ZONE ev.timezone)::date FROM ev)
  );
$$;
REVOKE ALL ON FUNCTION public.event_stats(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.event_stats(UUID) TO service_role;

-- ── Offline manifest page (tickets + the days each was used), keyset-paged ──
CREATE OR REPLACE FUNCTION public.event_manifest(p_event UUID, p_since TIMESTAMPTZ, p_after UUID, p_limit INT)
RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT COALESCE(jsonb_agg(r ORDER BY (r->>'u')::timestamptz, r->>'id'), '[]'::jsonb) FROM (
    SELECT jsonb_build_object(
      'id', t.id, 'c', t.ticket_code, 'n', t.attendee_name, 't', t.ticket_type, 'i', t.checked_in,
      'a', t.checked_in_at, 'b', t.checked_in_by, 'u', t.updated_at,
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

-- ── Report v3: people, per-day, gates/hours from the entry log ─────────────
CREATE OR REPLACE FUNCTION public.event_report(p_event UUID)
RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'total',       (SELECT count(*) FROM public.tickets WHERE event_id = p_event),
    'checkedIn',   (SELECT count(*) FROM public.tickets WHERE event_id = p_event AND checked_in),
    'peopleTotal', (SELECT COALESCE(sum(COALESCE(tt.people, 1)), 0) FROM public.tickets t
                    LEFT JOIN public.ticket_types tt ON tt.event_id = t.event_id AND lower(tt.name) = lower(t.ticket_type)
                    WHERE t.event_id = p_event),
    'peopleIn',    (SELECT COALESCE(sum(COALESCE(tt.people, 1)), 0) FROM public.tickets t
                    LEFT JOIN public.ticket_types tt ON tt.event_id = t.event_id AND lower(tt.name) = lower(t.ticket_type)
                    WHERE t.event_id = p_event AND t.checked_in),
    'firstScan',   (SELECT min(entered_at) FROM public.entry_log WHERE event_id = p_event),
    'lastScan',    (SELECT max(entered_at) FROM public.entry_log WHERE event_id = p_event),
    'duplicates',  (SELECT count(*) FROM public.audit_logs WHERE event_id = p_event AND action = 'SCAN_DUPLICATE'),
    'notFound',    (SELECT count(*) FROM public.audit_logs WHERE event_id = p_event AND action = 'SCAN_NOT_FOUND'),
    'wrongDay',    (SELECT count(*) FROM public.audit_logs WHERE event_id = p_event AND action = 'SCAN_WRONG_DAY'),
    'byType', COALESCE((SELECT jsonb_agg(jsonb_build_object('type', k, 'total', t, 'checkedIn', c, 'people', p) ORDER BY t DESC)
      FROM (SELECT COALESCE(ticket_type, 'General') k, count(*) t, count(*) FILTER (WHERE checked_in) c,
                   sum(COALESCE(tt.people, 1)) FILTER (WHERE checked_in) p
            FROM public.tickets tk LEFT JOIN public.ticket_types tt ON tt.event_id = tk.event_id AND lower(tt.name) = lower(tk.ticket_type)
            WHERE tk.event_id = p_event GROUP BY 1) x), '[]'::jsonb),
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
                   count(*) FILTER (WHERE action IN ('SCAN_NOT_FOUND', 'SCAN_DENIED', 'SCAN_WRONG_DAY')) nf
            FROM public.audit_logs
            WHERE event_id = p_event AND action IN ('SCAN_OK', 'SCAN_DUPLICATE', 'SCAN_NOT_FOUND', 'SCAN_DENIED', 'SCAN_WRONG_DAY')
            GROUP BY 1) x), '[]'::jsonb)
  );
$$;
REVOKE ALL ON FUNCTION public.event_report(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.event_report(UUID) TO service_role;
