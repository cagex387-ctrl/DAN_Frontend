-- Offline conflicts: a phone uploaded an offline scan for a ticket that had already been admitted elsewhere
-- (two gates offline at the same time admitted the same ticket). Both people were let in; the admin reviews it.
CREATE TABLE IF NOT EXISTS public.offline_conflicts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id UUID NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
  ticket_code TEXT NOT NULL,
  attendee_name TEXT,
  ticket_type TEXT,
  people INT NOT NULL DEFAULT 1,
  day DATE,
  first_gate TEXT,          -- who admitted the ticket first (the upload that won)
  first_at TIMESTAMPTZ,
  second_gate TEXT,         -- the offline scan that arrived later and was refused
  second_at TIMESTAMPTZ,
  second_user TEXT,
  scan_id UUID UNIQUE,      -- makes a re-sent batch idempotent: one row per offline scan
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ,
  resolved_by TEXT,
  note TEXT
);
CREATE INDEX IF NOT EXISTS offline_conflicts_open_idx ON public.offline_conflicts (created_at DESC) WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS offline_conflicts_event_idx ON public.offline_conflicts (event_id, created_at DESC);
ALTER TABLE public.offline_conflicts ENABLE ROW LEVEL SECURITY;
