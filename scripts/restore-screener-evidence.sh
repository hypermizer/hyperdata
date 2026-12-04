#!/usr/bin/env bash
# Run after restoring a core backup, before starting the screener workers.
set -euo pipefail
if [[ $# != 1 ]]; then printf 'Usage: sudo bash scripts/restore-screener-evidence.sh /path/to/screener-evidence-YYYYMMDD.dump\n' >&2; exit 2; fi
if systemctl is-active --quiet hyperdata-screener@analyze || systemctl is-active --quiet hyperdata-screener@discover || systemctl is-active --quiet hyperdata-screener@screen; then
 printf 'Stop all screener workers before restoring public research evidence.\n' >&2; exit 1
fi
pg_bin=/usr/lib/postgresql/16/bin
"$pg_bin/pg_restore" --list "$1" >/dev/null
rows=$(runuser -u postgres -- "$pg_bin/psql" -X -h /run/postgresql-hyperdata -p5545 -d hyperdata_core -Atc 'select (select count(*) from screener_ledger)+(select count(*) from screener_fills)+(select count(*) from screener_evidence_epoch)')
if [[ "$rows" != 0 ]]; then printf 'Evidence tables must be empty after the core restore; existing research will not be overwritten.\n' >&2; exit 1; fi
# A raw snapshot can be slightly newer than the core snapshot. Recreate only public wallet stubs.
runuser -u postgres -- "$pg_bin/pg_restore" -h /run/postgresql-hyperdata -p5545 -d hyperdata_core --data-only --disable-triggers --single-transaction --exit-on-error "$1"
runuser -u postgres -- "$pg_bin/psql" -X -h /run/postgresql-hyperdata -p5545 -d hyperdata_core -vON_ERROR_STOP=1 -c 'insert into screener_wallets(address) select address from screener_ledger union select address from screener_fills on conflict(address) do nothing;'
printf 'Evidence restored. Start the screener; mismatched epochs automatically withhold rankings and rebuild wallet histories.\n'
