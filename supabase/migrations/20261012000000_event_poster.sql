-- Event poster (the big artwork on the ticket image), stored like the logo as a small data URL.
ALTER TABLE public.events ADD COLUMN IF NOT EXISTS poster_url TEXT;
