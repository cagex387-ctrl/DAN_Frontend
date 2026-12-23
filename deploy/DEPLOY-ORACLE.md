# Put the app online on Oracle Cloud (Always Free)

Same app, same database, same one command as the DigitalOcean guide — a different server underneath.
Worth doing because Oracle's **Always Free** tier is free *permanently*, not a trial, and the machine
never sleeps. A 4-core / 24 GB ARM instance costs nothing per month, which is more server than this
app will ever need for a door and a floor.

Two things to know before you start:

* **A card is required**, for identity verification only. Oracle places a small temporary hold
  (about ₹100 / $1) and reverses it. Always Free resources are not billed. If the card itself is the
  objection rather than the cost, use Render instead — see [DEPLOYMENT.md](../DEPLOYMENT.md).
* **The ARM instances are often "out of capacity"** in popular regions. This is the one genuinely
  annoying part of Oracle, and §1 below says what to do about it.

---

## 1. Create the instance

**Compute → Instances → Create instance.**

| Setting | Choose |
|---|---|
| Region | **Mumbai (ap-mumbai-1)** or **Hyderabad (ap-hyderabad-1)** |
| Image | **Canonical Ubuntu 24.04** |
| Shape | **VM.Standard.A1.Flex**, 2 OCPU / 12 GB (Always Free covers up to 4 / 24) |
| SSH keys | **Save the private key** — Oracle will not show it again |
| Public IPv4 | make sure **Assign a public IPv4 address** is ticked |

The login user is **`ubuntu`**, not `root`.

### If it says "Out of host capacity"

This is normal for the free ARM shape, not a mistake on your part. In order of what actually works:

1. Try again later — capacity is released constantly. Retry every few hours.
2. Try the other Indian region.
3. Use **VM.Standard.E2.1.Micro** (AMD, 1 OCPU / 1 GB) instead — also Always Free and far easier to
   get. It is tight for the build, but `setup.sh` adds a 2 GB swapfile for exactly this reason, so
   it does work; the first build is just slow.
4. Upgrade the account to **Pay As You Go**. Always Free resources stay free, and you stop being
   last in the queue for capacity.

## 2. Open the ports — *both* firewalls

**This is the step that catches everyone.** Oracle has two independent firewalls and the server is
unreachable until both are open. Skipping either gives the same symptom: the app runs perfectly,
`docker compose ps` is healthy, and the address never answers.

**a) The virtual network.** Instance → *Primary VNIC* → its **Subnet** → **Security List** →
**Add Ingress Rules**, twice:

| Source CIDR | Protocol | Destination port |
|---|---|---|
| `0.0.0.0/0` | TCP | `80` |
| `0.0.0.0/0` | TCP | `443` |

**b) The instance's own iptables.** `setup.sh` now detects Oracle's `REJECT` rule and opens 80/443
ahead of it automatically, saving the rules so they survive a reboot. You do not need to do anything
by hand — but if you ever want to check:

```bash
sudo iptables -L INPUT -n --line-numbers | head
```

The two `ACCEPT` lines for 80 and 443 must appear **above** the `REJECT` line. Order is what matters.

## 3. Upload the folder

Build the bundle on your PC:

```powershell
powershell -ExecutionPolicy Bypass -File deploy\make-upload.ps1
```

Then WinSCP → **SFTP**, host = the instance's public IP, user **`ubuntu`**, and under
*Advanced → SSH → Authentication* point it at the private key Oracle gave you. (WinSCP will offer to
convert a `.key` file to `.ppk` — accept.) Create `/home/ubuntu/dan` and drag everything from
`DAN-upload` into it.

## 4. Run the setup

```bash
ssh -i your-key.key ubuntu@YOUR_IP
cd ~/dan
sudo bash setup.sh
```

`sudo` matters here: the script installs Docker and edits the firewall, and it refuses to run as a
normal user.

It asks for the Supabase URL and service-role key, an admin username and password, and the address.
Press Enter at the address prompt to use the free `<ip>.sslip.io` name, or type your own domain —
in which case point its A record at the instance IP first.

> `setup.sh` reads the public IP from DigitalOcean's metadata service, which does not exist on
> Oracle. It falls back to `api.ipify.org` and gets the right answer, because an Oracle instance's
> public IP is NAT'd and never appears on the interface itself. Nothing to do; it just works.

## 5. Check it

```bash
cd ~/dan
docker compose ps                 # app and caddy both "Up"
curl -s localhost:3001/health     # {"status":"ok",...}
docker compose logs --tail 50 app
```

Then open the `https://…` address on a phone, sign in, and tap **Install app**. HTTPS is not
optional — the camera will not open without it.

### Sign in with your EXISTING admin account

The admin username and password you typed during setup **do nothing** on a database that already has
users. `bootstrapAdmin()` (`backend/src/lib/users.js`) only creates the first admin when the users
table is empty, and yours is not. Use the credentials you already had.

`setup.sh` also generates a fresh `JWT_SECRET`, so every phone that was signed in to the old
deployment is signed out once. That is expected.

## 6. Updating later

Drag the changed files over the old ones, then:

```bash
cd ~/dan && sudo bash update.sh
```

`.env` and the certificates are kept.

## Troubleshooting

| Problem | Cause |
|---|---|
| The address never answers, but `docker compose ps` says Up | A firewall. Check §2 — almost always the Security List ingress rule, which `setup.sh` cannot add for you |
| "Out of host capacity" when creating | See §1. Not your fault; retry, change region, or use the AMD micro shape |
| Build killed / out of memory | The 1 GB AMD shape. Re-run `sudo bash setup.sh` — the swapfile it adds is what gets it through |
| `Permission denied` running setup.sh | Use `sudo bash setup.sh`; Oracle logs you in as `ubuntu`, not `root` |
| Certificate never issued | With your own domain, the A record must resolve first: `dig +short your.domain`. Then `docker compose logs --tail 60 caddy` |
