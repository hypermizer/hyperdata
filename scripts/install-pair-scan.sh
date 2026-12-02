#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
id hyperdata-scan >/dev/null 2>&1 || sudo useradd --system --no-create-home --shell /usr/sbin/nologin hyperdata-scan
sudo usermod -a -G hyperdata-db hyperdata-scan
if [[ ! -x /opt/hyperdata-scan-venv/bin/python ]]; then sudo python3 -m venv /opt/hyperdata-scan-venv; fi
sudo /opt/hyperdata-scan-venv/bin/pip install --disable-pip-version-check -r runtime/pair-scan-lock.txt
sudo chown -R root:root /opt/hyperdata-scan-venv
sudo chmod -R a+rX /opt/hyperdata-scan-venv
sudo python3 - <<'PY'
from pathlib import Path
p=Path('/etc/postgresql/16/hyperdata/pg_hba.conf')
s=p.read_text(); rule='local hyperdata_core hyperdata-scan peer\n'
if rule not in s:
 assert 'local all all reject' in s
 p.write_text(s.replace('local all all reject',rule+'local all all reject'))
PY
sudo -u postgres /usr/lib/postgresql/16/bin/psql -XqAt -h /run/postgresql-hyperdata -p5545 -d hyperdata_core -c 'select pg_reload_conf()' >/dev/null
sudo install -o root -g root -m644 scripts/systemd/hyperdata-pair-scan.service /etc/systemd/system/
sudo systemctl daemon-reload
echo 'Worker installed. Apply core migrations and deploy the source before enabling it.'
