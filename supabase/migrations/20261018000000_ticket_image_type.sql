-- Ticket pictures are now stored as JPEG (a few hundred KB instead of ~1 MB as PNG); remember each image's type.
ALTER TABLE public.ticket_images ADD COLUMN IF NOT EXISTS content_type TEXT NOT NULL DEFAULT 'image/png';
