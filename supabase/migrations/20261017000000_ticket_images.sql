-- The drawn ticket image behind a public, unguessable link (/t/<token>), so a WhatsApp message to the buyer can carry
-- the link and WhatsApp shows the ticket as a link preview. Kept apart from `tickets` so list queries never carry the image.
CREATE TABLE IF NOT EXISTS public.ticket_images (
  ticket_id  UUID PRIMARY KEY REFERENCES public.tickets(id) ON DELETE CASCADE,
  token      TEXT NOT NULL UNIQUE,
  png_b64    TEXT NOT NULL,
  title      TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.ticket_images ENABLE ROW LEVEL SECURITY;
