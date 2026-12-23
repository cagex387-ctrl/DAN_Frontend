# Move the database to Mumbai (makes every scan much faster)

Today the database is in **Seoul**. From India each query takes ~200 ms; in **Mumbai (ap-south-1)** it is ~10–30 ms. A Supabase project's region cannot be changed, so you create a new project and move the data. All tables, functions and indexes are in `supabase/migrations`, so this is quick.

## 1. Create the new project
supabase.com → **New project** → Region **South Asia (Mumbai)** → set a strong database password (save it) → wait until it is ready.
Copy from *Project Settings → API*: **Project URL**, **service_role key**, and the **project ref** (the part before `.supabase.co`).

## 2. Create the tables (on your PC, in the project folder)
```bash
npx supabase login
npx supabase link --project-ref NEW_PROJECT_REF      # asks for the new database password
npx supabase db push                                   # applies every migration
```

## 3. Move the data (only if you already have real data)
If you only have test data, skip this and re-import tickets from your CSV in the app.
```bash
npx supabase link --project-ref OLD_PROJECT_REF
npx supabase db dump --data-only -f data.sql          # exports users, events, tickets, entries
npx supabase link --project-ref NEW_PROJECT_REF
# restore (needs the NEW database connection string from Project Settings → Database):
docker run --rm -v "%cd%:/w" postgres:17 psql "NEW_CONNECTION_STRING" -f /w/data.sql
```
(If you don't have Docker, install the PostgreSQL command-line tools and run `psql "NEW_CONNECTION_STRING" -f data.sql`.)

## 4. Point the app at it
On the server: `nano /root/dan/.env` → change `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` to the new project's values → `docker compose up -d`.
Log in and check Admin → Events / Barcodes. If everything is there, pause or delete the old project.

## 5. Check the speed
Scan a ticket: it should now feel instant. (`loadtest/run.mjs` reports the database round trip in its header.)
