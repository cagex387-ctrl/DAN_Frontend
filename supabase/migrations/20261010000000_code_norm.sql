-- Normalised ticket code (upper-case, Code39 start/stop asterisks removed) for prefix grouping and "starts with" search.
-- Some older imports stored codes as "*AB123*"; scanning already treats those as "AB123", and so should filters.
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS code_norm TEXT GENERATED ALWAYS AS (upper(btrim(ticket_code, '*'))) STORED;
CREATE INDEX IF NOT EXISTS tickets_event_code_norm_idx ON public.tickets (event_id, code_norm text_pattern_ops);

CREATE OR REPLACE FUNCTION public.ticket_prefixes(p_event UUID, p_len INT DEFAULT 2) RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('prefix', pfx, 'total', total, 'used', used, 'voided', voided) ORDER BY total DESC, pfx), '[]'::jsonb)
  FROM (
    SELECT left(code_norm, GREATEST(1, LEAST(p_len, 12))) AS pfx,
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
