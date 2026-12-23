-- A user can hold several roles (admin / scanner / distributor). `roles` is the source of truth;
-- `role` stays as the "primary" role (admin > scanner > distributor) for older code.
ALTER TABLE public.app_users ADD COLUMN IF NOT EXISTS roles TEXT[];
UPDATE public.app_users SET roles = ARRAY[role] WHERE roles IS NULL;
ALTER TABLE public.app_users ALTER COLUMN roles SET NOT NULL;
ALTER TABLE public.app_users ALTER COLUMN roles SET DEFAULT ARRAY['scanner']::TEXT[];
ALTER TABLE public.app_users DROP CONSTRAINT IF EXISTS app_users_roles_check;
ALTER TABLE public.app_users ADD CONSTRAINT app_users_roles_check
  CHECK (cardinality(roles) >= 1 AND roles <@ ARRAY['admin', 'scanner', 'distributor']::TEXT[]);
ALTER TABLE public.app_users DROP CONSTRAINT IF EXISTS app_users_role_check;
ALTER TABLE public.app_users ADD CONSTRAINT app_users_role_check CHECK (role IN ('admin', 'scanner', 'distributor'));

-- Who issued a WhatsApp ticket (distributors only see their own)
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS issued_by UUID REFERENCES public.app_users(id) ON DELETE SET NULL;
ALTER TABLE public.tickets ADD COLUMN IF NOT EXISTS issued_by_name TEXT;
CREATE INDEX IF NOT EXISTS tickets_issued_by_idx ON public.tickets (event_id, issued_by) WHERE issued_by IS NOT NULL;
