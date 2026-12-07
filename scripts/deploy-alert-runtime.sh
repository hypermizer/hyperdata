#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mountpoint -q /srv/hyperdata
# Alert workers receive only their ntfy credentials; SMTP is no longer loaded.
sudo python3 - <<'PY'
from pathlib import Path
source=Path('/etc/hyperdata/providers.env')
target=Path('/etc/hyperdata/ntfy.env')
lines=[line for line in source.read_text().splitlines() if line.split('=',1)[0] in {'NTFY_BASE_URL','NTFY_TOPIC','NTFY_TOKEN'}]
temporary=target.with_suffix('.tmp')
temporary.touch(mode=0o600)
temporary.write_text('\n'.join(lines)+'\n')
temporary.chmod(0o600)
temporary.replace(target)
PY
sudo -u postgres /usr/lib/postgresql/16/bin/psql -X -h /run/postgresql-hyperdata -p5545 -d hyperdata -vON_ERROR_STOP=1 < runtime/migrations/003_ntfy_only.sql
if sudo test -s /etc/hyperdata/core.env; then bash scripts/apply-core-migrations.sh; bash scripts/install-rsi.sh; bash scripts/install-pair-scan.sh; bash scripts/install-screener.sh; fi
release="$(git rev-parse --short HEAD)-$(date -u +%Y%m%dT%H%M%S)"
release_path="/opt/hyperdata-runtime/releases/$release"
sudo install -d -m 0755 "$release_path" /opt/hyperdata-runtime/cache
sudo rsync -a --exclude=tests --exclude=__pycache__ runtime public "$release_path/"
sudo install -d "$release_path/supabase/functions"
sudo cp supabase/functions/deno.{json,lock} "$release_path/supabase/functions/"
sudo rsync -a --exclude=tests supabase/functions/ "$release_path/supabase/functions/"
# Preserve the import paths used by the stream engine and shared detector modules.
sudo install -d "$release_path/scripts/price-stream"
sudo cp scripts/price-stream/*.ts "$release_path/scripts/price-stream/"
sudo install -d "$release_path/scripts/lib"
sudo cp scripts/refresh-asset-analytics.mjs "$release_path/scripts/"
sudo cp scripts/lib/{asset-analytics-refresh,local-data}.js "$release_path/scripts/lib/"
sudo env DENO_DIR=/opt/hyperdata-runtime/cache /usr/local/bin/deno cache --frozen --config "$release_path/supabase/functions/deno.json" "$release_path/runtime/api.ts" "$release_path/runtime/monitor.ts" "$release_path/runtime/watchdog.ts" "$release_path/runtime/owner-backend.ts" "$release_path/runtime/core-worker.ts" "$release_path/runtime/core-maintenance.ts" "$release_path/runtime/market-history.ts" "$release_path/runtime/archive-mark-history.ts" "$release_path/runtime/pair-worker.ts" "$release_path/runtime/rsi-collector.js"
sudo chown -R root:root "$release_path" /opt/hyperdata-runtime/cache
sudo chmod -R a+rX "$release_path" /opt/hyperdata-runtime/cache
sudo ln -sfn "$release_path" /opt/hyperdata-runtime/current.next
sudo mv -Tf /opt/hyperdata-runtime/current.next /opt/hyperdata-runtime/current
sudo install -m 0644 scripts/systemd/hyperdata-{api,stream,monitor,watchdog,backup}.service /etc/systemd/system/
sudo install -m 0644 scripts/systemd/hyperdata-{watchdog,backup}.timer /etc/systemd/system/
sudo install -m 0755 scripts/backup-alert-runtime.sh /usr/local/sbin/backup-hyperdata
sudo install -m 0755 scripts/prune-hyperdata-backups.py /usr/local/sbin/prune-hyperdata-backups
sudo install -m 0644 scripts/systemd/hyperdata-storage.service scripts/systemd/hyperdata-storage.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now hyperdata-storage.timer
if sudo test -s /etc/hyperdata/core.env; then
 sudo install -m 0644 scripts/systemd/hyperdata-pairs.service scripts/systemd/hyperdata-data.service scripts/systemd/hyperdata-market-history.service scripts/systemd/hyperdata-archive-marks.service scripts/systemd/hyperdata-core@.service scripts/systemd/hyperdata-core-maintenance.{service,timer} scripts/systemd/hyperdata-analytics.{service,timer} /etc/systemd/system/
fi
sudo systemctl daemon-reload
sudo systemctl enable hyperdata-hl-budget
sudo systemctl restart hyperdata-hl-budget
if sudo test -s /etc/hyperdata/owner-backend.env; then
 sudo install -m 0644 scripts/systemd/hyperdata-owner.service /etc/systemd/system/
 sudo systemctl daemon-reload
 sudo systemctl enable hyperdata-owner
 sudo systemctl restart hyperdata-owner
fi
sudo systemctl enable hyperdata-api hyperdata-stream hyperdata-monitor hyperdata-watchdog.timer hyperdata-backup.timer
sudo systemctl restart hyperdata-api hyperdata-stream hyperdata-monitor
sudo systemctl start hyperdata-watchdog.timer hyperdata-backup.timer
sudo systemctl is-active hyperdata-api hyperdata-stream hyperdata-monitor
bash scripts/retire-liquidation-map.sh
if sudo test -s /etc/hyperdata/tailnet.env; then
 sudo install -m 0644 scripts/systemd/hyperdata-tailnet.service /etc/systemd/system/
 sudo systemctl daemon-reload
 sudo systemctl enable hyperdata-tailnet hyperdata-tailnet-identity.timer
 sudo systemctl restart hyperdata-tailnet
 sudo systemctl start hyperdata-tailnet-identity.timer
fi
if sudo test -s /etc/hyperdata/core.env; then
 sudo systemctl enable hyperdata-pairs hyperdata-market-history hyperdata-data hyperdata-core@paper hyperdata-core@account-sync hyperdata-core-maintenance.timer hyperdata-analytics.timer
 sudo systemctl restart hyperdata-pairs hyperdata-market-history hyperdata-core@paper hyperdata-core@account-sync
 sudo systemctl start hyperdata-core-maintenance.timer hyperdata-analytics.timer
fi
if sudo test -s /etc/hyperdata/archive-marks.env; then
 sudo systemctl enable hyperdata-archive-marks
 sudo systemctl restart hyperdata-archive-marks
fi
if sudo test -s /etc/hyperdata/rsi.env; then
 sudo install -m 0644 scripts/systemd/hyperdata-rsi.service /etc/systemd/system/
 sudo systemctl daemon-reload
 sudo systemctl enable hyperdata-rsi
 sudo systemctl restart hyperdata-rsi
fi
printf 'Deployed Hyperdata runtime release %s\n' "$release"
if sudo test -s /etc/hyperdata/core.env; then
 sudo systemctl enable hyperdata-pair-scan
 sudo systemctl restart hyperdata-pair-scan
fi

sudo systemctl enable --now hyperdata-screener@discover hyperdata-screener@analyze hyperdata-screener@screen
sudo systemctl restart hyperdata-screener@discover hyperdata-screener@analyze hyperdata-screener@screen
