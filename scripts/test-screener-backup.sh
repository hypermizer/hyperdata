#!/usr/bin/env bash
# End-to-end restore exercise, restricted to the existing disposable database harness.
set -euo pipefail
case "${PGHOST:-}" in /tmp/hyperdata-core-test.*) ;; *) printf 'Disposable core test cluster required\n' >&2; exit 1;; esac
cd "$(dirname "$0")/.."
pg_bin=/usr/lib/postgresql/16/bin
psql -X -vON_ERROR_STOP=1 >/dev/null <<'SQL'
insert into screener_wallets(address,last_ledger_ms,last_fill_ms,ledger_complete,fills_backfilled,last_enriched_at) values('0x9999999999999999999999999999999999999999',2,2,true,true,now());
insert into screener_ledger(address,event_key,time_ms,event_type,usdc_delta,is_external,classification,raw) values('0x9999999999999999999999999999999999999999','first',1,'deposit',1000,true,'external','{"time":1,"hash":"first","delta":{"type":"deposit","usdc":"1000"}}');
insert into screener_ledger(address,event_key,time_ms,event_type,usdc_delta,is_external,classification,raw) values('0x9999999999999999999999999999999999999999','funding',2,'funding',0,false,'trading_or_fee','{"time":2,"hash":"funding","delta":{"type":"funding","coin":"xyz:NVDA","usdc":"-1"}}');
update screener_wallets set funding_start_ms=0,last_funding_ms=2,funding_end_ms=2,funding_complete=true where address='0x9999999999999999999999999999999999999999';
insert into screener_metrics(address,verified,detail) values('0x9999999999999999999999999999999999999999',true,'{}');
insert into screener_tradfi_profiles(address,days,data) values('0x9999999999999999999999999999999999999999',90,'{"has_tradfi":true,"cash_complete":true}');
update screener_evidence_epoch set token='00000000-0000-0000-0000-000000000001';
update screener_state set value='{"token":"00000000-0000-0000-0000-000000000001"}' where key='evidence_epoch';
SQL
"$pg_bin/pg_dump" -Fc --data-only --table=public.screener_ledger --table=public.screener_fills --table=public.screener_evidence_epoch >"$PGHOST/screener-evidence.dump"
psql -X -vON_ERROR_STOP=1 >/dev/null <<'SQL'
update screener_evidence_epoch set token='00000000-0000-0000-0000-000000000002';
update screener_state set value='{"token":"00000000-0000-0000-0000-000000000002"}' where key='evidence_epoch';
SQL
"$pg_bin/pg_dump" -Fc --exclude-table-data=public.screener_ledger --exclude-table-data=public.screener_fills --exclude-table-data=public.screener_evidence_epoch >"$PGHOST/core-without-public-evidence.dump"
"$pg_bin/createdb" screener_restore_test
"$pg_bin/pg_restore" -d screener_restore_test --exit-on-error "$PGHOST/core-without-public-evidence.dump"
[[ $(PGDATABASE=screener_restore_test psql -XAtc 'select screener_evidence_ok()') == f ]]
"$pg_bin/pg_restore" -d screener_restore_test --data-only --disable-triggers --single-transaction --exit-on-error "$PGHOST/screener-evidence.dump"
[[ $(PGDATABASE=screener_restore_test psql -XAtc 'select screener_evidence_ok()') == f ]]
PGDATABASE=screener_restore_test PGUSER=hyperdata-screener PYTHONPATH="$PWD/runtime" /opt/hyperdata-scan-venv/bin/python - <<'PY'
from screener_worker import connect,recover_evidence
with connect() as db:
 recover_evidence(db)
 with db.transaction():
  assert db.execute('select screener_evidence_ok() as ok').fetchone()['ok']
  m=db.execute("select verified,flags from screener_metrics where address='0x9999999999999999999999999999999999999999'").fetchone()
  assert not m['verified'] and 'evidence_restore_pending' in m['flags']
  w=db.execute("select last_ledger_ms,last_fill_ms,ledger_complete,fills_backfilled,last_enriched_at,refresh_requested_at,last_funding_ms,funding_complete,funding_start_ms from screener_wallets where address='0x9999999999999999999999999999999999999999'").fetchone()
  assert w['last_ledger_ms']==w['last_fill_ms']==0
  assert not w['ledger_complete'] and not w['fills_backfilled']
  assert w['last_enriched_at'] is None and w['refresh_requested_at'] is not None
  assert db.execute('select count(*) as n from screener_ledger').fetchone()['n']==2
  assert not w['funding_complete'] and w['last_funding_ms']==0 and w['funding_start_ms'] is None
  assert db.execute('select count(*) as n from screener_tradfi_profiles').fetchone()['n']==0
  assert db.execute("select raw->'delta'->>'usdc' amount from screener_ledger where event_type='funding'").fetchone()['amount']=='-1'
print('Screener raw/core backup restore, epoch mismatch, quarantine and rebuild queue: PASS')

# A completed daily budget must close even when a separate manual request is pending.
import screener_worker as worker
from unittest.mock import patch
with connect() as db:
 with db.transaction():
  run=db.execute("insert into screener_runs(target,done) values(1,1) returning id").fetchone()['id']
worker.STOP.clear();calls=[]
def manual(db,wallet,markets):
 calls.append(wallet['address']);worker.STOP.set();return {'verified':False,'hip3_realized_pnl':0}
with patch.object(worker,'market_registry',return_value={}),patch.object(worker,'enrich',side_effect=manual):
 worker.analysis()
with connect() as db:
 with db.transaction():
  row=db.execute('select state,done from screener_runs where id=%s',(run,)).fetchone()
  assert row['state']=='completed' and row['done']==1
assert len(calls)==1
print('Daily scan budget closes independently of manual refresh queue: PASS')

PY
