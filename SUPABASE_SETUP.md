# Supabase setup

1. Create a project at https://database.new.
2. **SQL Editor → run every file in [`supabase/migrations/`](supabase/migrations/) in filename order.** Start with
   `20260930000000_init.sql` (events, tickets, users, audit logs, indexes, the reporting function, and RLS on with no
   public access), then apply the rest in order — the later ones add ticket types, WhatsApp tickets, per-event roles and
   the club floor. Every file is idempotent, so re-running one is safe. The CLI route below does this for you.
3. **Project Settings → API**: copy the *Project URL* and the *service_role* key into `backend/.env` (see `backend/.env.example`).
   The service-role key is server-only. The frontend no longer needs any Supabase keys.
4. Set `ADMIN_USERNAME` / `ADMIN_PASSWORD` in `backend/.env`. On first start the backend creates that admin automatically
   (only when the users table is empty). Log in, then add every other user from **Admin → Users**.

> Upgrading from the old version? The old `users.json` accounts and the public-read policies are gone; users now live in the database with bcrypt-hashed passwords.

## Or with the Supabase CLI (no copy/paste)
```bash
npx supabase login
npx supabase link --project-ref <your-project-ref>     # asks for the database password
npx supabase db push                                   # applies supabase/migrations/*
```
(`supabase init` is not needed — `supabase/config.toml` is already in the repo.)
