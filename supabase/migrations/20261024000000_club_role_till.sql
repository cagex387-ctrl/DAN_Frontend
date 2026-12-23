-- Rename the club top-up role, and remove the one club role that never earned its place.
--
--   writer      -> till     The job is the counter: take a card, take the money, load it. "Writer"
--                           described the hardware (it wrote the card), not the person, and no one
--                           on a floor has ever been called one.
--   distributor -> gone     In clubs it held exactly one power - top up a card - which is the till's
--                           whole job, so it was a second name for the same role. Worse, the same
--                           word means something entirely different on the events side ("sends
--                           WhatsApp tickets"), so one word named two unrelated jobs across the two
--                           worlds. Anyone who held it at a club becomes a till.
--
-- `distributor` stays a real EVENT role. Only its club meaning is withdrawn, so the
-- event_members and app_users.global_roles constraints are deliberately left alone.
--
-- Safe to re-run (idempotent): after the first pass there are no 'writer' or club 'distributor'
-- rows left, so the data statements become no-ops and the constraints are simply re-stated.

-- ── Who works at a club ────────────────────────────────────────────────────
-- The constraint comes off first so the rows can be moved through a state it would reject.
ALTER TABLE public.club_members DROP CONSTRAINT IF EXISTS club_members_role_check;

UPDATE public.club_members SET role = 'till' WHERE role = 'writer';

-- A club distributor becomes a till. INSERT-then-DELETE rather than UPDATE, because the primary key
-- is (user_id, club_id, role): someone who held BOTH writer and distributor at one club would
-- collide on the second rename, and ON CONFLICT turns that collision into the merge we actually want.
INSERT INTO public.club_members (user_id, club_id, role, created_at)
SELECT user_id, club_id, 'till', created_at FROM public.club_members WHERE role = 'distributor'
ON CONFLICT (user_id, club_id, role) DO NOTHING;
DELETE FROM public.club_members WHERE role = 'distributor';

ALTER TABLE public.club_members ADD CONSTRAINT club_members_role_check
  CHECK (role IN ('admin', 'till', 'waiter', 'biller'));

-- ── The display summary on an account ──────────────────────────────────────
-- app_users.roles / .role span BOTH worlds and grant nothing on their own (see 20261020). They are
-- rewritten so a club-only account reads "Till" rather than a word the app no longer uses.
-- 'distributor' stays permitted here: it is still how an events distributor shows up.
ALTER TABLE public.app_users DROP CONSTRAINT IF EXISTS app_users_roles_check;

-- WITH ORDINALITY to rebuild the array in its original order: a plain ARRAY(SELECT DISTINCT ...)
-- would silently reshuffle it. Nothing reads the order, but a column that reorders itself for no
-- reason makes the next person doubt the migration. The WHERE inside drops the old name instead of
-- producing a duplicate, for an account that somehow already carried both - the column has no
-- uniqueness of its own to lean on.
UPDATE public.app_users u
   SET roles = ARRAY(
         SELECT CASE WHEN t.r = 'writer' THEN 'till' ELSE t.r END
           FROM unnest(u.roles) WITH ORDINALITY AS t(r, ord)
          WHERE NOT (t.r = 'writer' AND 'till' = ANY(u.roles))
          ORDER BY t.ord)
 WHERE u.roles && ARRAY['writer']::TEXT[];

ALTER TABLE public.app_users ADD CONSTRAINT app_users_roles_check
  CHECK (roles <@ ARRAY['admin', 'scanner', 'distributor', 'till', 'waiter', 'biller']::TEXT[]);

ALTER TABLE public.app_users DROP CONSTRAINT IF EXISTS app_users_role_check;
UPDATE public.app_users SET role = 'till' WHERE role = 'writer';
ALTER TABLE public.app_users ADD CONSTRAINT app_users_role_check
  CHECK (role IN ('admin', 'scanner', 'distributor', 'till', 'waiter', 'biller'));
