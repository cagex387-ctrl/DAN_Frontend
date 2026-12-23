-- Per-source breakdown of an event's tickets (Integrations page cards).
CREATE OR REPLACE FUNCTION public.event_sources(p_event UUID) RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'source', k, 'total', total, 'checkedIn', used, 'voided', voided, 'people', people, 'peopleIn', people_in) ORDER BY total DESC), '[]'::jsonb)
  FROM (
    SELECT t.source k,
           count(*) FILTER (WHERE t.status = 'active') total,
           count(*) FILTER (WHERE t.status = 'active' AND t.checked_in) used,
           count(*) FILTER (WHERE t.status = 'void') voided,
           COALESCE(sum(COALESCE(t.people_override, tt.people, 1)) FILTER (WHERE t.status = 'active'), 0) people,
           COALESCE(sum(COALESCE(t.people_override, tt.people, 1)) FILTER (WHERE t.status = 'active' AND t.checked_in), 0) people_in
    FROM public.tickets t
    LEFT JOIN public.ticket_types tt ON tt.event_id = t.event_id AND lower(tt.name) = lower(t.ticket_type)
    WHERE t.event_id = p_event
    GROUP BY t.source
  ) x;
$$;
REVOKE ALL ON FUNCTION public.event_sources(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.event_sources(UUID) TO service_role;
