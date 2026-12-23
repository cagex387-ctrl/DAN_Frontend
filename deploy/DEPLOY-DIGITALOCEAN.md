# Put the app online on DigitalOcean (no Git, no coding)

You will: **create a small server → drag this folder onto it → run one command**. About 20 minutes.
Result: `https://…` address that works on phones (HTTPS is needed for the camera), always on, restarts by itself if it crashes.

---

## 1. Create the server ("Droplet")
In DigitalOcean: **Create → Droplets**

| Setting | Choose |
|---|---|
| Region | **Bangalore (BLR1)** (closest to India) |
| Image | **Ubuntu 24.04 (LTS) x64** |
| Droplet type | **Basic** → CPU options **Regular (SSD)** |
| Size | **$6/mo — 1 GB / 1 CPU / 25 GB** (enough for 5–10 gates; take the $12 / 2 GB one if you want more headroom) |
| Authentication | **Password** (simplest) — write it down; or an SSH key if you have one |
| Monitoring | tick it (free) |
| Backups | optional (about +20 %) — worth it for the event week |
| Hostname | `dan-gate` |
| Project | **DAN** (set the project's environment to *Production*) |

Click **Create Droplet**. After a minute you will see its **IP address** (e.g. `139.59.10.20`). Copy it.

## 2. Copy the folder to the server (drag and drop)
1. Install **WinSCP** (free, winscp.net). Open it → **New session**:
   File protocol **SFTP** · Host name **your IP** · Port **22** · User name **root** · Password **the one you set** → **Login** (accept the host-key question).
2. On the right (server) side open `/root`, create a folder **`dan`**, and open it.
3. On the left (your PC) open the folder **`DAN-upload`** and **drag everything inside it** into `/root/dan`. It is small (a few MB) and takes under a minute.

## 3. Run the setup (one command)
In DigitalOcean open your Droplet → **Access** (left menu) → **Launch Droplet Console** (a terminal opens in the browser; log in as `root`).

```bash
cd /root/dan
bash setup.sh
```

It asks for:
* **Supabase project URL** and **service role key** — Supabase dashboard → *Project Settings → API* (the key is hidden while you paste it).
* **Admin username / password** — choose a strong password (at least 10 characters).
* **Address for the app** — just press **Enter** to use the free `…sslip.io` address, **or** type your own domain (see below).

Then it installs everything and starts the app. The first build takes 3–6 minutes. At the end it prints:

> **DONE. Open https://139-59-10-20.sslip.io and sign in…**

Open that address on your phone → log in → tap **Install app**.

## 4. Using your own domain (recommended for the event)
The free `sslip.io` address works, but it is shared by many people and can hit certificate limits. A domain costs a few hundred rupees a year.
1. At your domain registrar add an **A record**: `scan` → your droplet IP (e.g. `scan.yourdomain.com`).
2. On the server: `nano /root/dan/.env`, change the line `DOMAIN=…` to `DOMAIN=scan.yourdomain.com`, save (Ctrl+O, Enter, Ctrl+X).
3. `cd /root/dan && docker compose up -d` — the certificate is fetched automatically within a minute.

## 5. Updating later
Drag the changed files over the old ones in WinSCP, then in the console:
```bash
cd /root/dan && bash update.sh
```
Your settings (`.env`) and certificates are kept.

## 6. Keep it healthy
* **Uptime alert:** add a free monitor (UptimeRobot / Better Stack) on `https://YOUR-ADDRESS/health`, alert to your phone.
* **Look at the logs:** `docker compose logs --tail 100 app`   (live: `docker compose logs -f app`)
* **Is it running?** `docker compose ps`   (both `app` and `caddy` should say *Up*)
* **Restart:** `docker compose restart`
* The server restarts the app automatically after a crash or a reboot.

## Troubleshooting
| Problem | Fix |
|---|---|
| Setup says the address is not answering | Your own domain's A record isn't pointing at the IP yet — wait a few minutes. With `sslip.io`: `docker compose logs --tail 60 caddy` |
| Can log in but camera won't open | The address must start with `https://` |
| "Missing required env var" in the app log | `nano .env` and fill the missing value, then `docker compose up -d` |
| Build killed / out of memory | Run `bash setup.sh` again (it adds swap), or pick the 2 GB size |
| Forgot admin password | Admin → Users → reset it from another admin, or `docker compose exec app node -e "…"` (ask for help) |

## Speed tip (important)
Your Supabase project is currently in **Seoul**, ~200 ms from India, so every scan waits for it. Create the production project in **Mumbai** — see `MOVE-SUPABASE-TO-MUMBAI.md`.
