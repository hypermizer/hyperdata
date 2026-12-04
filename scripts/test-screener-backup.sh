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


# New first-pass evidence/cursors reuse real persisted rows without forging an audit.
import time
from screener_worker import screen_job,adopt_screen_sample,funding_backfill
worker.STOP.clear();address='0x7777777777777777777777777777777777777777';now=int(time.time()*1000)
markets={'xyz:NVDA':{'tradfi':True,'collateral_token':0}}
fills=[{'time':now-(i+1)*86400000,'coin':'xyz:NVDA','tid':i,'oid':i,'hash':str(i),'side':'A','startPosition':'1','sz':'1','px':'100','closedPnl':'10','fee':'1','feeToken':'USDC'} for i in range(4)]
with connect() as db:
 with db.transaction():
  wallet=db.execute('insert into screener_wallets(address) values(%s) returning *',(address,)).fetchone()
  run_id=db.execute("insert into screener_screen_runs(days,target) values(90,1) returning id").fetchone()['id']
with patch.object(worker,'api',return_value=fills) as public:
 assert screen_job(wallet,90,markets,run_id)
 assert public.call_count==1 and public.call_args.args[0]['type']=='userFills'
with connect() as db:
 with db.transaction():
  sample=db.execute('select * from screener_screenings where address=%s',(address,)).fetchone()
  assert sample['eligible'] and sample['sample_retained'] and sample['raw_count']==4
  assert db.execute('select count(*) n from screener_metrics where address=%s',(address,)).fetchone()['n']==0
  assert db.execute('select done from screener_screen_runs where id=%s',(run_id,)).fetchone()['done']==1
 adopted=adopt_screen_sample(db,wallet,90,now+10000)
 assert adopted['fills_backfilled'] and adopted['fills_from_ms']==0 and adopted['last_fill_ms']>0
 funding=[{'time':now-86400000,'hash':'period-funding','delta':{'type':'funding','coin':'xyz:NVDA','usdc':'-2'}}]
 with patch.object(worker,'api',return_value=funding) as public:
  assert funding_backfill(db,adopted,now,90)[0]
  assert funding_backfill(db,adopted,now,90)[0]
  assert public.call_count==1
  assert public.call_args.args[0]['startTime']>=now-92*86400000
 with db.transaction():
  ranges=list(db.execute('select * from screener_funding_coverage where address=%s',(address,)))
  assert len(ranges)==1 and ranges[0]['days']==90 and ranges[0]['complete']
  assert db.execute('select sum(usdc_delta) n from screener_ledger where address=%s and is_external',(address,)).fetchone()['n'] is None
# Later portfolio evidence can revoke an initially below-cap sample's lifetime assumption.
from screener_worker import save_tradfi_profiles
metrics={'address':address,'verified':False,'is_market_maker':False,'detail':{'computed_ms':now,'snapshot_start_ms':now,'actual_gross_deposits':1000,'actual_peak_net_deposits':1000,'positions':[],'fills_truncated':True}}
with connect() as db:
 save_tradfi_profiles(db,metrics,markets)
 with db.transaction():
  p=db.execute('select data from screener_tradfi_profiles where address=%s and days=90',(address,)).fetchone()['data']
  assert not p['history_complete'] and p['net_pnl'] is None and p['return_on_cash'] is None
  assert db.execute('select fills_from_ms from screener_wallets where address=%s',(address,)).fetchone()['fills_from_ms']>=now-4*86400000
with connect() as db:
 with db.transaction():db.execute('update screener_wallets set fills_from_ms=0 where address=%s',(address,))
 save_tradfi_profiles(db,metrics,markets,fills=[])
 with db.transaction():
  p=db.execute('select data from screener_tradfi_profiles where address=%s and days=90',(address,)).fetchone()['data']
  assert not p['history_complete'] and p['return_on_cash'] is None
print('First pass: one API call, durable raw cache, no forged audit, selected-period funding reuse: PASS')

PY
