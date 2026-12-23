-- Free-text timing shown on the ticket image, e.g. "5:00 PM onwards till 10:00 PM".
ALTER TABLE public.events ADD COLUMN IF NOT EXISTS time_label TEXT;
