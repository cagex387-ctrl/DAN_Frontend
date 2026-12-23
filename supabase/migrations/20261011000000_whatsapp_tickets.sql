-- Tickets issued by an admin and sent to the buyer on WhatsApp: buyer phone, price and when it was last sent.
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS buyer_phone TEXT;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS price NUMERIC(10, 2) CHECK (price IS NULL OR price >= 0);
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS last_sent_at TIMESTAMPTZ;

-- 'whatsapp' becomes an allowed source (the inline CHECK from the integrations migration is named tickets_source_check)
ALTER TABLE public.tickets DROP CONSTRAINT IF EXISTS tickets_source_check;
ALTER TABLE public.tickets ADD CONSTRAINT tickets_source_check
  CHECK (source IN ('manual', 'bookmyshow', 'district', 'swiggy', 'other', 'whatsapp'));
