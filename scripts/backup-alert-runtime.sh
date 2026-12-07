#!/usr/bin/env bash
set -euo pipefail
mountpoint -q /srv/hyperdata
exec 9>/run/lock/hyperdata-backup.lock
flock -n 9
umask 077
pg_bin=/usr/lib/postgresql/16/bin
stamp=$(date -u +%Y%m%dT%H%M%SZ)
# Prune before a dump, including when a previous dump failed. Retention has both
# a byte ceiling and a free-space reserve; age alone cannot protect PostgreSQL.
/usr/local/sbin/prune-hyperdata-backups
copy_backup() {
 local backup_file="$1"
 aws s3 cp "$backup_file" "s3://server-migration-280911663188-us-east-2/hyperdata/database/$(basename "$backup_file")" --region us-east-2 --sse aws:kms --sse-kms-key-id arn:aws:kms:us-east-2:280911663188:key/70e270e0-b2cb-45dc-a177-417e92dce302 --only-show-errors
 aws s3 cp "$backup_file" "s3://server-migration-280911663188-ap-northeast-1/hyperdata/database/$(basename "$backup_file")" --region ap-northeast-1 --sse aws:kms --sse-kms-key-id arn:aws:kms:ap-northeast-1:280911663188:key/282cc65c-bd6b-4d1b-b9d4-ba769f684630 --only-show-errors
}
confirm_remote_copies() {
 python3 - "$1" <<'PY'
import json,sys,time
from pathlib import Path
p=Path(sys.argv[1]);receipt=Path(str(p)+'.remote-verified.json')
data={'name':p.name,'bytes':p.stat().st_size,'regions':['us-east-2','ap-northeast-1'],'both_copies_confirmed':True,'method':'successful SSE-KMS uploads to both regions','confirmed_at':time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime())}
tmp=Path(str(receipt)+'.tmp');tmp.write_text(json.dumps(data));tmp.chmod(0o600);tmp.replace(receipt)
PY
}
for database in hyperdata hyperdata_core; do
 if ! runuser -u postgres -- "$pg_bin/psql" -h /run/postgresql-hyperdata -p 5545 -d postgres -Atc "select 1 from pg_database where datname='$database'" | grep -qx 1; then
  if [[ "$database" == hyperdata ]] || [[ -f /etc/hyperdata/core.env ]]; then
   printf "Required Hyperdata database is unavailable: %s\n" "$database" >&2
   exit 1
  fi
  continue
 fi
 label=alerts
 [[ "$database" != hyperdata_core ]] || label=core
 target="/srv/hyperdata/backups/${label}-${stamp}.dump"
 dump_options=()
 if [[ "$database" == hyperdata_core ]]; then
  dump_options+=(--exclude-table-data=public.screener_ledger --exclude-table-data=public.screener_fills --exclude-table-data=public.screener_evidence_epoch)
 fi
 runuser -u postgres -- "$pg_bin/pg_dump" -h /run/postgresql-hyperdata -p 5545 -d "$database" -Fc "${dump_options[@]}" >"${target}.tmp"
 "$pg_bin/pg_restore" --list "${target}.tmp" >/dev/null
 mv "${target}.tmp" "$target"
 sha256sum "$target" >"${target}.sha256"
 copy_backup "$target"
 copy_backup "${target}.sha256"
 confirm_remote_copies "$target"
 /usr/local/sbin/prune-hyperdata-backups
done
# One raw evidence dump per UTC day, rather than 96 copies of the growing fill index.
if runuser -u postgres -- "$pg_bin/psql" -h /run/postgresql-hyperdata -p 5545 -d hyperdata_core -Atc "select to_regclass('public.screener_evidence_epoch') is not null" | grep -qx t; then
 evidence="/srv/hyperdata/backups/screener-evidence-$(date -u +%Y%m%d).dump"
 if [[ ! -s "${evidence}.published" ]]; then
  if [[ ! -s "$evidence" ]]; then
   runuser -u postgres -- "$pg_bin/pg_dump" -h /run/postgresql-hyperdata -p 5545 -d hyperdata_core -Fc --data-only --table=public.screener_ledger --table=public.screener_fills --table=public.screener_evidence_epoch >"${evidence}.tmp"
   "$pg_bin/pg_restore" --list "${evidence}.tmp" >/dev/null
   mv "${evidence}.tmp" "$evidence"
   sha256sum "$evidence" >"${evidence}.sha256"
  fi
  copy_backup "$evidence"
  copy_backup "${evidence}.sha256"
  confirm_remote_copies "$evidence"
  date -u +%FT%TZ >"${evidence}.published"
 fi
fi
config="/srv/hyperdata/backups/config-${stamp}.tar.gz"
tar -czf "$config" -C / etc/hyperdata etc/hyperdata-data.conf etc/postgresql/16/hyperdata
copy_backup "$config"
confirm_remote_copies "$config"
globals="/srv/hyperdata/backups/globals-${stamp}.sql"
runuser -u postgres -- "$pg_bin/pg_dumpall" -h /run/postgresql-hyperdata -p 5545 --globals-only > "$globals"
copy_backup "$globals"
confirm_remote_copies "$globals"
/usr/local/sbin/prune-hyperdata-backups
printf 'Hyperdata databases and configuration backed up to Ohio and Tokyo: %s\n' "$stamp"
