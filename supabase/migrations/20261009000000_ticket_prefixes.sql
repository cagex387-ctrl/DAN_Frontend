-- Ticket-code prefix groups (e.g. the first two letters) with counts, for the Barcodes "Starts with" chips.
CREATE OR REPLACE FUNCTION public.ticket_prefixes(p_event UUID, p_len INT DEFAULT 2) RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('prefix', pfx, 'total', total, 'used', used, 'voided', voided) ORDER BY total DESC, pfx), '[]'::jsonb)
  FROM (
    SELECT upper(left(ticket_code, GREATEST(1, LEAST(p_len, 12)))) AS pfx,
           count(*) AS total,
           count(*) FILTER (WHERE checked_in) AS used,
           count(*) FILTER (WHERE status = 'void') AS voided
    FROM public.tickets
    WHERE event_id = p_event
    GROUP BY 1
    ORDER BY 2 DESC
    LIMIT 200
  ) x;
$$;
REVOKE ALL ON FUNCTION public.ticket_prefixes(UUID, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ticket_prefixes(UUID, INT) TO service_role;
