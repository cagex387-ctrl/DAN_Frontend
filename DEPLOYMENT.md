# Deploying DAN (free / open-source options)

The app is one Node service that serves the API **and** the built React app, backed by Supabase (open-source Postgres).
**Phones need HTTPS to use the camera** — every option below provides it.

## 0. Prerequisites
1. Follow [SUPABASE_SETUP.md](SUPABASE_SETUP.md) (run `supabase/migrations/20260930000000_init.sql`).
2. Generate a secret: `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"` → `JWT_SECRET`.

## Option A — Any VPS with Docker (fully open-source, recommended for events)
```bash
git clone <your repo> && cd DAN
cp backend/.env.example backend/.env   # fill in Supabase keys, JWT_SECRET, ADMIN_PASSWORD
DOMAIN=scan.example.com docker compose --profile https up -d --build
```
Caddy obtains a Let's Encrypt certificate automatically. Point your domain's A record at the server first.
Without a domain: `docker compose up -d --build` → http://SERVER:3001 (camera works only on localhost without HTTPS).

## Option B — Self-hosted PaaS (open-source): Coolify / Dokploy / CapRover
Create an app from your Git repo, choose **Dockerfile** build, set the env vars from `backend/.env.example`, expose port `3001`,
health check `/health`. They handle HTTPS and redeploys on `git push`.

## Option C — Render.com free tier (one service)
New → Blueprint → select the repo (uses [render.yaml](render.yaml)). Enter `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `ADMIN_PASSWORD`.
Free instances sleep after inactivity — open the site a few minutes before doors open, or ping `/health` with a free uptime monitor.

## Option D — Split hosting (frontend on a static host, backend elsewhere)
* **Backend**: deploy `backend/` on Render/Railway/Fly (start: `npm start`). Set `FRONTEND_ORIGIN=https://your-frontend-domain`.
* **Frontend**: Vercel / Netlify / Cloudflare Pages, root `frontend/`, build `npm run build`, output `dist`,
  env `VITE_API_URL=https://your-backend-domain`. SPA rewrites are pre-configured (`vercel.json`, `public/_redirects`).

## Local development
```bash
cd backend  && cp .env.example .env && npm install && npm run dev     # :3001
cd frontend && cp .env.example .env && npm install && npm run dev     # :5173
```

## Operations
* **Logs**: every scan, login, admin action and error is stored in `audit_logs` (Admin → Logs, filterable) and printed as JSON lines to stdout (`docker logs`). Retention: `LOG_RETENTION_DAYS` (default 90).
* **Health**: `GET /health`.
* **Backups**: Supabase daily backups (paid) or `pg_dump` on a schedule. Export a ticket list any time from Admin → Barcodes → Export CSV. **This is still advice, not a script** — there is no scheduled dump and no rehearsed restore, and it is the one thing that recovers from *bad data* (a wrong `DELETE`, a bad migration). The club mirror below does not.
* **The club's off-site copy**: with `GOOGLE_SERVICE_ACCOUNT_*` and `CLUB_MIRROR_SHEET_ID` set (see `backend/.env.example`), every movement of club money is appended to a Google Sheet, so the night stays readable when the app or the database is unreachable. It never sits on the request path: the database queues the row and a worker ships it, so an outage at Google shows up as a backlog, not as a failed top-up. Health is under Set-up → Settings → **Off-site copy**. Phone numbers are never mirrored. See `CLUB_TABLES.md` → *Surviving the loss of the app* for what it does and does not cover.
* **Scaling**: check-ins are atomic in the database, so any number of gates can scan at once and a ticket can never be admitted twice. Run multiple backend instances if needed (user cache is 30 s; revocations are instant on the instance that handled them).
* **Security checklist**: strong `JWT_SECRET` (≥32 chars) and `ADMIN_PASSWORD`; never expose the service-role key; keep `.env` out of git (already ignored).

---
## Step-by-step: Netlify (frontend) + Render (backend)
1. **Push to GitHub** (`git push`). Never commit `.env` files (already ignored).
2. **Backend on Render**: New → Blueprint → pick the repo → it reads `render.yaml`. Fill `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`,
   `ADMIN_PASSWORD`; leave `FRONTEND_ORIGIN` blank for now. After deploy, note the URL (e.g. `https://dan-backend.onrender.com`) and check `/health`.
3. **Frontend on Netlify**: Add new site → Import from Git → pick the repo. `netlify.toml` sets base/build/publish.
   Add env var `VITE_API_URL=https://dan-backend.onrender.com` (no trailing slash) → Deploy.
4. **Connect them**: in Render set `FRONTEND_ORIGIN=https://<your-site>.netlify.app` (comma-separate extra domains) → the service redeploys.
5. Open the Netlify URL on a phone and log in. Change `VITE_API_URL` later ⇒ trigger a Netlify redeploy (it's baked in at build time).

Render's free tier sleeps after ~15 min idle (first request takes ~50 s). Before an event, open the site a few minutes early, or add a free
UptimeRobot monitor on `/health` every 5 min. For always-on, use a $7 Render instance, Fly.io, or a VPS (Option A).


---
## Performance notes (from the load test, see `loadtest/REPORT.md`)
* **Put the database and the backend in the same region, close to the venue.** Every scan needs one database round trip; from India to a Seoul project that alone is ~200 ms. A Mumbai (`ap-south-1`) project plus a backend in Mumbai/Singapore brings it to tens of milliseconds.
* Measured on one backend instance: 10 gates at 1,500 scans/min, 30 dashboards and 15 live streams with correct results (no double admissions) and ~150 MB memory.
* One backend instance only: live streams, flag alerts and short caches are in-process. For several instances, move them to Postgres LISTEN/NOTIFY or Redis first.
* Run `LOADTEST_ALLOW=1 node loadtest/run.mjs` against a staging project before a big event (it cleans up after itself).
