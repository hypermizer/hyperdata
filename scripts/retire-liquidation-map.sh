#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mountpoint -q /srv/hyperdata
# Run after switching the API to a release without map handlers.
if systemctl cat hyperdata-liquidations.service >/dev/null 2>&1; then
 sudo systemctl disable --now hyperdata-liquidations.service
fi
sudo rm -f /etc/systemd/system/hyperdata-liquidations.service
sudo systemctl mask hyperdata-liquidations.service
sudo systemctl daemon-reload
sudo -u postgres /usr/lib/postgresql/16/bin/psql -X -h /run/postgresql-hyperdata -p5545 -d hyperdata -vON_ERROR_STOP=1 < runtime/migrations/004_remove_liquidation_map.sql
sudo python3 - <<'PY'
from pathlib import Path
p=Path('/etc/postgresql/16/hyperdata/pg_hba.conf')
lines=p.read_text().splitlines(keepends=True)
updated=''.join(line for line in lines if line.split()!=['local','hyperdata','hyperdata-liquidity','peer'])
if updated!= ''.join(lines):p.write_text(updated)
# The 0xArchive key is shared with mark recovery and must be retained.
Path('/etc/hyperdata/liquidations.env').unlink(missing_ok=True)
PY
sudo -u postgres /usr/lib/postgresql/16/bin/psql -X -h /run/postgresql-hyperdata -p5545 -d hyperdata -vON_ERROR_STOP=1 -c 'select pg_reload_conf();'
if id hyperdata-liquidity >/dev/null 2>&1; then
 sudo userdel hyperdata-liquidity
fi
