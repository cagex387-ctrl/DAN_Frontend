#!/usr/bin/env bash
# After uploading new files (drag and drop over the old ones), run:   bash update.sh
set -euo pipefail
cd "$(dirname "$0")"
docker compose up -d --build
docker image prune -f >/dev/null
docker compose ps
echo
echo "Updated. Phones pick up the new version the next time the app is opened."
