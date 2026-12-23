-- Master admin + per-event roles.
--   is_master     : works across every event; the only one who creates/deletes events and grants master
--   global_roles  : scanner/distributor roles that apply to EVERY event (the old "no assigned event" behaviour)
--   event_members : roles a user holds on one specific event (admin / scanner / distributor)
-- The older columns (role, roles, assigned_event_id) are left untouched so a rollback or the previous app version keeps working;
-- the new app keeps `role` / `roles` in sync as a derived summary.

ALTER TABLE public.app_users ADD COLUMN IF NOT EXISTS is_master BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.app_users ADD COLUMN IF NOT EXISTS global_roles TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE public.app_users DROP CONSTRAINT IF EXISTS app_users_global_roles_check;
ALTER TABLE public.app_users ADD CONSTRAINT app_users_global_roles_check CHECK (global_roles <@ ARRAY['scanner', 'distributor']::TEXT[]);

-- a user may now be purely event-scoped, so `roles` (the derived summary) may be empty
ALTER TABLE public.app_users DROP CONSTRAINT IF EXISTS app_users_roles_check;
ALTER TABLE public.app_users ADD CONSTRAINT app_users_roles_check CHECK (roles <@ ARRAY['admin', 'scanner', 'distributor']::TEXT[]);

CREATE TABLE IF NOT EXISTS public.event_members (
  user_id    UUID NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE,
  event_id   UUID NOT NULL REFERENCES public.events(id)    ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('admin', 'scanner', 'distributor')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, event_id, role)
);
CREATE INDEX IF NOT EXISTS event_members_event_idx ON public.event_members (event_id);
ALTER TABLE public.event_members ENABLE ROW LEVEL SECURITY;

-- backfill (idempotent): every existing admin becomes a master; unassigned scanners/distributors keep working everywhere;
-- assigned ones become members of their event
UPDATE public.app_users SET is_master = TRUE WHERE 'admin' = ANY(roles) AND NOT is_master;
UPDATE public.app_users SET global_roles = ARRAY(SELECT r FROM unnest(roles) r WHERE r IN ('scanner', 'distributor'))
  WHERE assigned_event_id IS NULL AND cardinality(global_roles) = 0;
INSERT INTO public.event_members (user_id, event_id, role)
  SELECT u.id, u.assigned_event_id, r FROM public.app_users u, unnest(u.roles) r
  WHERE u.assigned_event_id IS NOT NULL AND r IN ('scanner', 'distributor')
  ON CONFLICT DO NOTHING;
