#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
id hyperdata-hl >/dev/null 2>&1 || sudo useradd --system --no-create-home --shell /usr/sbin/nologin hyperdata-hl
id hyperdata-screener >/dev/null 2>&1 || sudo useradd --system --no-create-home --shell /usr/sbin/nologin hyperdata-screener
sudo usermod -a -G hyperdata-db,hyperdata-hl hyperdata-screener
sudo /opt/hyperdata-scan-venv/bin/pip install --disable-pip-version-check -r runtime/screener-requirements.txt
sudo chown -R root:root /opt/hyperdata-scan-venv
sudo chmod -R a+rX /opt/hyperdata-scan-venv
sudo python3 - <<'PY'
from pathlib import Path
p=Path('/etc/postgresql/16/hyperdata/pg_hba.conf');s=p.read_text();rule='local hyperdata_core hyperdata-screener peer\n'
if rule not in s:
 assert 'local all all reject' in s
 p.write_text(s.replace('local all all reject',rule+'local all all reject'))
PY
sudo -u postgres /usr/lib/postgresql/16/bin/psql -XqAt -h /run/postgresql-hyperdata -p5545 -d hyperdata_core -c 'select pg_reload_conf()' >/dev/null
sudo install -m0644 scripts/systemd/hyperdata-hl-budget.service scripts/systemd/hyperdata-screener@.service /etc/systemd/system/
# Read-only relay access for existing supervised collectors. No credential access is added.
for unit in hyperdata-stream hyperdata-monitor hyperdata-market-history hyperdata-rsi hyperdata-pairs hyperdata-core@paper hyperdata-core@account-sync hyperdata-owner hyperdata-pair-scan hyperdata-analytics; do
 sudo install -d -m0755 "/etc/systemd/system/$unit.service.d"
 lane=normal
 if [[ "$unit" == hyperdata-stream || "$unit" == hyperdata-monitor || "$unit" == hyperdata-pairs || "$unit" == hyperdata-owner || "$unit" == hyperdata-core@paper || "$unit" == hyperdata-core@account-sync ]]; then lane=urgent; fi
 sudo tee "/etc/systemd/system/$unit.service.d/hl-budget.conf" >/dev/null <<EOF
[Unit]
Wants=hyperdata-hl-budget.service
After=hyperdata-hl-budget.service
[Service]
SupplementaryGroups=hyperdata-hl
Environment=HYPERDATA_HL_SOCKET=/run/hyperdata-hl/budget.sock HYPERDATA_HL_PRIORITY=$lane
EOF
 if [[ "$unit" == hyperdata-owner ]]; then printf "Environment=HYPERDATA_HL_RESPECT_ABORT=true\n" | sudo tee -a "/etc/systemd/system/$unit.service.d/hl-budget.conf" >/dev/null; fi
 # Deno's explicit Unix network/filesystem permissions are configured in the base unit.
done
sudo systemctl daemon-reload
