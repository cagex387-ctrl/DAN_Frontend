-- Accounts created (or reset) by an admin start with a temporary password: the person must choose their own at first sign-in.
ALTER TABLE public.app_users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE;
