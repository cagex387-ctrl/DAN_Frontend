#!/usr/bin/env bash
# One-time setup of the DAN gate scanner on a fresh Ubuntu 22.04 / 24.04 server. Run as root:   bash setup.sh
# Safe to run again: it keeps your existing settings (.env) and just rebuilds / restarts.
set -euo pipefail
cd "$(dirname "$0")"

say() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
[ "$(id -u)" -eq 0 ] || { echo "Please run as root:  sudo bash setup.sh"; exit 1; }

say "1/5  Memory safety net (a small server can run out of memory while building)"
if ! swapon --show | grep -q .; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

say "2/5  Installing Docker (about a minute)"
if ! command -v docker >/dev/null 2>&1; then curl -fsSL https://get.docker.com | sh; fi
systemctl enable --now docker >/dev/null 2>&1 || true

say "3/5  Firewall: only SSH, web (80) and secure web (443) are open"
if command -v ufw >/dev/null 2>&1; then
  ufw allow OpenSSH >/dev/null; ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; ufw --force enable >/dev/null
fi

# Oracle Cloud ships its images with an iptables INPUT chain that REJECTs everything except SSH, and
# that chain is consulted whatever ufw was told. The result is the single most common "I followed
# every step and the site never answered" on Oracle: the app is healthy, Caddy is listening, and the
# packets are dropped before either sees them. So punch 80 and 443 through directly, before the
# REJECT rule, and make it survive a reboot.
#
# Harmless anywhere else: on a DigitalOcean image there is no REJECT rule to get in front of, and
# adding an ACCEPT for a port ufw already allows changes nothing.
if command -v iptables >/dev/null 2>&1 && iptables -C INPUT -j REJECT --reject-with icmp-host-prohibited >/dev/null 2>&1; then
  echo "    Oracle-style iptables REJECT found - opening 80/443 ahead of it."
  for port in 80 443; do
    iptables -C INPUT -p tcp --dport "$port" -m state --state NEW -j ACCEPT >/dev/null 2>&1 \
      || iptables -I INPUT -p tcp --dport "$port" -m state --state NEW -j ACCEPT
  done
  if command -v netfilter-persistent >/dev/null 2>&1; then
    netfilter-persistent save >/dev/null 2>&1 || true
  else
    DEBIAN_FRONTEND=noninteractive apt-get install -y iptables-persistent >/dev/null 2>&1 \
      && netfilter-persistent save >/dev/null 2>&1 || true
  fi
fi

say "4/5  Your settings"
if [ ! -f .env ]; then
  IP=$(curl -fsS --max-time 5 http://169.254.169.254/metadata/v1/interfaces/public/0/ipv4/address 2>/dev/null || curl -fsS --max-time 5 https://api.ipify.org 2>/dev/null || true)
  DEFAULT_DOMAIN="${IP//./-}.sslip.io"

  read -rp "Supabase project URL (https://xxxx.supabase.co): " SUPABASE_URL
  read -rsp "Supabase SERVICE ROLE key (typing is hidden): " SUPABASE_SERVICE_ROLE_KEY; echo
  read -rp "Admin username [admin]: " ADMIN_USERNAME; ADMIN_USERNAME=${ADMIN_USERNAME:-admin}
  while :; do
    read -rsp "Admin password (at least 10 characters, hidden): " P1; echo
    read -rsp "Repeat the password: " P2; echo
    if [ "$P1" != "$P2" ]; then echo "  The two passwords differ."
    elif [ ${#P1} -lt 10 ]; then echo "  Too short."
    elif [[ "$P1" == *"'"* ]]; then echo "  Please avoid the ' character."
    else break; fi
  done
  read -rp "Address for the app [${DEFAULT_DOMAIN}]: " DOMAIN; DOMAIN=${DOMAIN:-$DEFAULT_DOMAIN}

  umask 077
  {
    echo "NODE_ENV=production"
    echo "PORT=3001"
    echo "SUPABASE_URL='${SUPABASE_URL}'"
    echo "SUPABASE_SERVICE_ROLE_KEY='${SUPABASE_SERVICE_ROLE_KEY}'"
    echo "JWT_SECRET='$(openssl rand -hex 32)'"
    echo "ADMIN_USERNAME='${ADMIN_USERNAME}'"
    echo "ADMIN_PASSWORD='${P1}'"
    echo "LOG_RETENTION_DAYS=90"
    echo "DOMAIN=${DOMAIN}"
  } > .env
  echo "Saved to .env (only root can read it)."
else
  echo ".env already exists - keeping your settings."
fi
DOMAIN=$(grep -E '^DOMAIN=' .env | cut -d= -f2-)

say "5/5  Building and starting the app (first time: 3-6 minutes)"
docker compose up -d --build

say "Waiting for it to come up..."
OK=0
for _ in $(seq 1 40); do
  if docker compose exec -T app wget -qO- http://127.0.0.1:3001/health >/dev/null 2>&1; then OK=1; break; fi
  sleep 3
done
[ "$OK" = 1 ] || { echo "The app did not start. Look at the log:   docker compose logs --tail 80 app"; exit 1; }
echo "App is running."

echo "Checking the secure address (the certificate can take up to a minute)..."
for _ in $(seq 1 24); do
  if curl -fsS --max-time 8 "https://${DOMAIN}/health" >/dev/null 2>&1; then
    printf '\n\033[1;32mDONE.\033[0m  Open  https://%s  and sign in as the admin you just set.\n\n' "$DOMAIN"
    exit 0
  fi
  sleep 5
done
printf '\n\033[1;33mThe app runs, but https://%s is not answering yet.\033[0m\n' "$DOMAIN"
echo "If you use your own domain: its A record must point to this server's IP, then wait a few minutes."
echo "Check the certificate log:   docker compose logs --tail 60 caddy"
