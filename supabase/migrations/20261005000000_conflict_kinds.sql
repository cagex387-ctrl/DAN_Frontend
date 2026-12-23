-- Flagged tickets come in two kinds:
--   offline_conflict : two offline phones admitted the same ticket (the later upload was refused)
--   two_counters     : a ticket already used at one counter was scanned at a different counter
ALTER TABLE public.offline_conflicts ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'offline_conflict'
  CHECK (kind IN ('offline_conflict', 'two_counters'));
ALTER TABLE public.offline_conflicts ADD COLUMN IF NOT EXISTS attempts INT NOT NULL DEFAULT 1;   -- repeat scans at the second counter
ALTER TABLE public.offline_conflicts ADD COLUMN IF NOT EXISTS last_at TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS offline_conflicts_lookup_idx ON public.offline_conflicts (event_id, ticket_code, kind, second_gate) WHERE resolved_at IS NULL;
