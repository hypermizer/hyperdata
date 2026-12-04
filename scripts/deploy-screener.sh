#!/usr/bin/env bash
# Targeted research/UI release; keep live collectors running with their current in-memory state.
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/apply-core-migrations.sh
release="$(git rev-parse --short HEAD)-screener-$(date -u +%Y%m%dT%H%M%S)"
release_path="/opt/hyperdata-runtime/releases/$release"
sudo install -d -m0755 "$release_path"
sudo rsync -a /opt/hyperdata-runtime/current/ "$release_path/"
sudo rsync -a --exclude=tests --exclude=__pycache__ runtime public "$release_path/"
sudo env DENO_DIR=/opt/hyperdata-runtime/cache /usr/local/bin/deno cache --frozen --config "$release_path/supabase/functions/deno.json" "$release_path/runtime/owner-backend.ts"
sudo chown -R root:root "$release_path"
sudo chmod -R a+rX "$release_path"
sudo ln -sfn "$release_path" /opt/hyperdata-runtime/current.next
sudo mv -Tf /opt/hyperdata-runtime/current.next /opt/hyperdata-runtime/current
sudo install -m0644 scripts/systemd/hyperdata-hl-budget.service /etc/systemd/system/
sudo systemctl daemon-reload
# Relay restarts use a conservative first-minute reservation; WebSocket collectors stay up.
if ! sudo python3 - <<'PYCODE'
import hashlib,http.client,json,socket
from pathlib import Path
try:
 c=http.client.HTTPConnection('local',timeout=3);c.sock=socket.socket(socket.AF_UNIX);c.sock.settimeout(3);c.sock.connect('/run/hyperdata-hl/budget.sock');c.request('GET','/health');data=json.loads(c.getresponse().read());c.close()
 assert data.get('code_sha')==hashlib.sha256(Path('runtime/hl_budget.py').read_bytes()).hexdigest()
 assert data.get('source_ip')=='10.140.10.12'
except Exception:raise SystemExit(1)
PYCODE
then sudo systemctl restart hyperdata-hl-budget; fi
sudo systemctl restart hyperdata-screener@analyze hyperdata-screener@discover
printf 'Deployed private screener release %s\n' "$release"
