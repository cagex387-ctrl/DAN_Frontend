-- DAN App schema. Safe to re-run (idempotent).
-- Supabase: paste into SQL Editor. Any Postgres: psql "$DATABASE_URL" -f supabase/schema.sql
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE IF NOT EXISTS public.events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  date TIMESTAMPTZ,
  venue TEXT,
  capacity INT,
  created_by TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.tickets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id UUID NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  ticket_code TEXT NOT NULL,
  attendee_name TEXT,
  ticket_type TEXT DEFAULT 'General',
  checked_in BOOLEAN DEFAULT false,
  checked_in_at TIMESTAMPTZ,
  checked_in_by TEXT,
  created_at TIMESTAMPTZ DEFAULT now(),
  UNIQUE(event_id, ticket_code)
);

CREATE TABLE IF NOT EXISTS public.app_users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'scanner')),
  display_name TEXT NOT NULL,
  assigned_event_id UUID REFERENCES public.events(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS app_users_username_key ON public.app_users (lower(username));

-- Audit / event log: every scan, login, admin action and server error.
CREATE TABLE IF NOT EXISTS public.audit_logs (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ts TIMESTAMPTZ NOT NULL DEFAULT now(),
  level TEXT NOT NULL DEFAULT 'info' CHECK (level IN ('info', 'warn', 'error')),
  action TEXT NOT NULL,
  actor_id UUID,
  actor_name TEXT,
  event_id UUID,
  ticket_code TEXT,
  message TEXT,
  meta JSONB,
  ip TEXT
);
CREATE INDEX IF NOT EXISTS audit_logs_ts_idx     ON public.audit_logs (ts DESC);
CREATE INDEX IF NOT EXISTS audit_logs_action_idx ON public.audit_logs (action, ts DESC);
CREATE INDEX IF NOT EXISTS audit_logs_event_idx  ON public.audit_logs (event_id, ts DESC);

-- Performance indexes
CREATE INDEX IF NOT EXISTS tickets_event_checked_idx ON public.tickets (event_id, checked_in);
CREATE INDEX IF NOT EXISTS tickets_event_recent_idx  ON public.tickets (event_id, checked_in_at DESC) WHERE checked_in;
CREATE INDEX IF NOT EXISTS tickets_name_trgm_idx     ON public.tickets USING gin (attendee_name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS tickets_code_trgm_idx     ON public.tickets USING gin (ticket_code gin_trgm_ops);

-- Security: the backend uses the service-role key (bypasses RLS). RLS enabled with NO
-- policies means the public anon key can read nothing.
ALTER TABLE public.events     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tickets    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_users  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Enable read access for all users" ON public.tickets;
DROP POLICY IF EXISTS "Enable read access for all users" ON public.events;

-- Admin report: one round trip, aggregated in the database.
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
            FROM public.tickets WHERE event_id = p_event AND checked_in GROUP BY 1) x), '[]'::jsonb)
  );
$$;
REVOKE ALL ON FUNCTION public.event_report(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.event_report(UUID) TO service_role;
