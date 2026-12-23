-- The `auctioneer` club role: everything in the auction, nothing else.
--
-- It solves two things at once, which is why there is no second mechanism beside it.
--
--   1. Running the auction without being a club admin. An auctioneer builds the queue, opens and
--      closes lots, retracts a bid, reads the auction's figures and takes the hammer price.
--
--   2. The projector. The screen in the room has to be signed in as somebody, and signing in as an
--      admin means leaving a session on a laptop in a public room. Every FLOOR role - the
--      read-only `viewer` included - can read the whole floor, and a viewer can open the guest
--      list with names and PHONE NUMBERS. An auctioneer cannot reach any of that.
--
-- The role is deliberately NOT part of the floor's view permission. See FLOOR_ROLES in
-- backend/src/lib/access.js: CLUB_ROLES says which roles exist, FLOOR_ROLES says which ones are a
-- job on the floor, and keeping them apart is what stops a role being handed the bar by accident
-- just because somebody appended it to the first list. The database only records that the role
-- exists and is spellable; what it may do lives in the app, the same as every other club role.

ALTER TABLE public.club_members DROP CONSTRAINT IF EXISTS club_members_role_check;
ALTER TABLE public.club_members ADD CONSTRAINT club_members_role_check
  CHECK (role IN ('admin', 'till', 'waiter', 'biller', 'viewer', 'auctioneer'));

-- app_users.roles / .role span BOTH worlds and grant nothing on their own (see 20261020); they are
-- widened only so an auctioneer-only account reads "Auctioneer" instead of nothing in a list.
ALTER TABLE public.app_users DROP CONSTRAINT IF EXISTS app_users_roles_check;
ALTER TABLE public.app_users ADD CONSTRAINT app_users_roles_check
  CHECK (roles <@ ARRAY['admin', 'scanner', 'distributor', 'till', 'waiter', 'biller', 'viewer', 'auctioneer']::TEXT[]);
ALTER TABLE public.app_users DROP CONSTRAINT IF EXISTS app_users_role_check;
ALTER TABLE public.app_users ADD CONSTRAINT app_users_role_check
  CHECK (role IN ('admin', 'scanner', 'distributor', 'till', 'waiter', 'biller', 'viewer', 'auctioneer'));
