-- Event logo, stored inline as a small (<=80KB) data URL so no storage bucket is needed.
ALTER TABLE public.events ADD COLUMN IF NOT EXISTS logo_url TEXT;
