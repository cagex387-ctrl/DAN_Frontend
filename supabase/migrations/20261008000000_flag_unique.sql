-- One OPEN "two counters" flag per (event, ticket, second counter). Without this, simultaneous repeat scans at the same
-- counter could each insert a flag (found by the load test). Repeats now bump `attempts` instead.
CREATE UNIQUE INDEX IF NOT EXISTS offline_conflicts_open_two_counters_uq
  ON public.offline_conflicts (event_id, ticket_code, second_gate)
  WHERE kind = 'two_counters' AND resolved_at IS NULL;
