"""Continuous public trader discovery; daily resumable wallet research. No trading keys."""
from __future__ import annotations
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor,as_completed
from datetime import datetime,timezone,timedelta
from decimal import Decimal
import json
import logging
import os
import random
import shutil
import signal
import threading
import time
import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
import requests
from hl_budget import request as public_request
from screener_engine import ADDRESS, DAY, capital, classify, clean, compute, digest, spot_prices, tradfi
from screener_tradfi import build_profiles, VERSION as TRADFI_VERSION
from screener_screen import summarize_sample

log=logging.getLogger('screener');STOP=threading.Event()
INFO_POOL=ThreadPoolExecutor(max_workers=4,thread_name_prefix='screener-info')
for sig in (signal.SIGTERM,signal.SIGINT):signal.signal(sig,lambda *_:STOP.set())


def connect():
    return psycopg.connect(host=os.getenv('PGHOST','/run/postgresql-hyperdata'),port=int(os.getenv('PGPORT','5545')),dbname=os.getenv('PGDATABASE','hyperdata_core'),user=os.getenv('PGUSER','hyperdata-screener'),application_name='hyperdata-screener',row_factory=dict_row,options='-c statement_timeout=30000 -c lock_timeout=5000')


def state(db,key,value):
    with db.transaction():
        db.execute('insert into screener_state(key,value) values(%s,%s) on conflict(key) do update set value=excluded.value,updated_at=now()',(key,Jsonb(clean(value))))


def touch_evidence(db):
    # Must be called in the same transaction as raw evidence/cursor or computed results.
    row=db.execute("insert into screener_evidence_epoch(token) values(gen_random_uuid()) on conflict(singleton) do update set token=excluded.token,changed_at=now() returning token").fetchone()
    db.execute("insert into screener_state(key,value) values('evidence_epoch',%s) on conflict(key) do update set value=excluded.value,updated_at=now()",(Jsonb({'token':str(row['token'])}),))


def recover_evidence(db):
    with db.transaction():
        db.execute('select pg_advisory_xact_lock(71673305)')
        if db.execute('select screener_evidence_ok() as ok').fetchone()['ok']:return
        db.execute("update screener_metrics set verified=false,compounder=false,tradfi_alpha=false,flags=flags || '[\"evidence_restore_pending\"]'::jsonb")
        db.execute('delete from screener_tradfi_profiles')
        db.execute('delete from screener_funding_coverage')
        db.execute('delete from screener_screenings')
        db.execute('update screener_wallets set last_funding_ms=0,funding_start_ms=null,funding_end_ms=null,funding_complete=false,fills_from_ms=null,screen_claimed_until=null')
        db.execute("update screener_wallets set last_ledger_ms=0,last_fill_ms=0,ledger_complete=false,fills_backfilled=false,analysis_in_progress=false,last_attempt_at=null,last_enriched_at=null,refresh_requested_at=now() where last_enriched_at is not null or last_ledger_ms>0 or last_fill_ms>0")
        touch_evidence(db)
    state(db,'evidence_recovery',{'at':datetime.now(timezone.utc).isoformat(),'message':'Raw evidence backup differs from results snapshot; wallet histories queued for independent reconstruction.'})


def getstate(db,key):
    with db.transaction():row=db.execute('select value,updated_at from screener_state where key=%s',(key,)).fetchone()
    return row


def api(body):
    failure=None
    for attempt in range(6):
        if STOP.is_set():raise InterruptedError('Stopping')
        try:
            status,data=public_request(body)
            if status==200:
                return data
            if status not in (429,500,502,503,504):raise ValueError('Info HTTP '+str(status)+' for '+body['type'])
            failure=RuntimeError('Info HTTP '+str(status)+' for '+body['type'])
        except (OSError,TimeoutError) as exc:failure=exc
        delay=min(180,10*2**attempt)+random.uniform(0,3)
        log.warning('Public request retry %s %s',body['type'],attempt+1)
        if STOP.wait(delay):raise InterruptedError('Stopping')
    raise failure or RuntimeError('Public info unavailable')


def parallel_info(bodies):
    jobs={INFO_POOL.submit(api,body):key for key,body in bodies.items()}
    try:return {jobs[f]:f.result() for f in as_completed(jobs)}
    except BaseException:
        for f in jobs:f.cancel()
        raise


def storage_limits():
    # Operator settings remain bounded; the free-space reserve always takes precedence.
    gib=1024**3
    return max(1,min(16,int(os.getenv('SCREENER_STORAGE_GIB','3'))))*gib,max(5,min(32,int(os.getenv('SCREENER_MIN_FREE_GIB','5'))))*gib


def selected_days(db):
    row=getstate(db,'selected_period');days=int(row['value'].get('days',90)) if row else 90
    return days if days in (30,90,180,365) else 90


def stage_event(db,address,stage,start,outcome='completed',source=None,detail=None):
    with db.transaction():
        db.execute('insert into screener_stage_events(address,stage,outcome,elapsed_ms,source,detail) values(%s,%s,%s,%s,%s,%s)',(address,stage,outcome,min(2147483647,int((time.monotonic()-start)*1000)),source,detail))


def market_registry(db,force=False):
    old=getstate(db,'markets')
    if not force and old and (datetime.now(timezone.utc)-old['updated_at']).total_seconds()<21600:
        with db.transaction():return {r['coin']:r for r in db.execute('select * from screener_markets')}
    dexes=api({'type':'perpDexs'});metas=api({'type':'allPerpMetas'})
    if not isinstance(dexes,list) or len(dexes)!=len(metas):raise ValueError('Incomplete DEX registry')
    annotations=dict(api({'type':'perpConciseAnnotations'}))
    names=['' if d is None else d['name'] for d in dexes]
    rows=[];collateral={}
    for dex,meta in zip(names,metas):
        collateral[dex]=int(meta.get('collateralToken',0))
        for m in meta['universe']:
            coin=m['name'];a=annotations.get(coin,{})
            rows.append((coin,dex,not m.get('isDelisted',False),tradfi(coin,a),a.get('category'),collateral[dex],Jsonb(m)))
    with db.transaction():
        db.execute('update screener_markets set active=false')
        with db.cursor() as cur:cur.executemany('insert into screener_markets(coin,dex_name,active,tradfi,category,collateral_token,raw) values(%s,%s,%s,%s,%s,%s,%s) on conflict(coin) do update set active=excluded.active,tradfi=excluded.tradfi,category=excluded.category,collateral_token=excluded.collateral_token,raw=excluded.raw,last_updated=now()',rows)
    state(db,'markets',{'dexes':names,'collateral':collateral,'active_hip3':sum(active and bool(dex) for _,dex,active,*_ in rows),'active_canonical':sum(active and not dex for _,dex,active,*_ in rows)})
    with db.transaction():return {r['coin']:r for r in db.execute('select * from screener_markets')}


def seed_leaderboard(db):
    last=getstate(db,'leaderboard')
    if last and (datetime.now(timezone.utc)-last['updated_at']).total_seconds()<21600:return
    response=requests.get('https://stats-data.hyperliquid.xyz/Mainnet/leaderboard',timeout=(5,30));response.raise_for_status()
    data=response.json();rows=data.get('leaderboardRows',[]) if isinstance(data,dict) else data
    values=[]
    for r in rows:
        a=str(r.get('ethAddress','')).lower()
        if not ADDRESS.fullmatch(a):continue
        alltime=dict(r.get('windowPerformances',[])).get('allTime',{})
        try:pnl=float(alltime.get('pnl',0));roi=float(alltime.get('roi',0))
        except (TypeError,ValueError):pnl=roi=0
        values.append((a,pnl,roi))
    if not values:raise ValueError('Empty leaderboard')
    with db.transaction():
        with db.cursor() as cur:cur.executemany('insert into screener_wallets(address,seen_on_leaderboard,leaderboard_pnl,leaderboard_roi) values(%s,true,%s,%s) on conflict(address) do update set seen_on_leaderboard=true,leaderboard_pnl=excluded.leaderboard_pnl,leaderboard_roi=excluded.leaderboard_roi',values)
    state(db,'leaderboard',{'wallets':len(values)})


def observe(db,trades,allowed,tradfi_coins=frozenset()):
    """Wire/snapshot/backfill overlap is deduplicated by the documented global trade identity."""
    counts=Counter();tf_counts=Counter();last={}
    with db.transaction():
        for t in trades:
            if t.get('coin') not in allowed or not isinstance(t.get('users'),list) or len(t['users'])!=2:continue
            at=int(t['time'])
            if at<0 or at>int(time.time()*1000)+60000:continue
            found=db.execute('insert into screener_discovery_trades(coin,time_ms,tid) values(%s,%s,%s) on conflict do nothing returning tid',(t['coin'],at,str(t['tid']))).fetchone()
            if not found:continue
            for a in set(str(x).lower() for x in t['users']):
                if ADDRESS.fullmatch(a) and a!='0x'+'0'*40:
                    counts[a]+=1;last[a]=max(last.get(a,0),at)
                    if t['coin'] in tradfi_coins:tf_counts[a]+=1
        for a,n in counts.items():
            db.execute('insert into screener_wallets(address,seen_on_hip3,observed_trades,last_seen) values(%s,true,%s,to_timestamp(%s/1000.0)) on conflict(address) do update set seen_on_hip3=true,observed_trades=screener_wallets.observed_trades+excluded.observed_trades,last_seen=greatest(screener_wallets.last_seen,excluded.last_seen)',(a,n,last[a]))
            if tf_counts[a]:db.execute('update screener_wallets set seen_on_tradfi=true,observed_tradfi_trades=observed_tradfi_trades+%s where address=%s',(tf_counts[a],a))
    return sum(counts.values())


def discovery():
    from websockets.sync.client import connect as wsconnect
    with connect() as db:
        if not db.execute('select pg_try_advisory_lock(71673302) as locked').fetchone()['locked']:raise RuntimeError('Discovery already running')
        db.commit()
        started=datetime.now(timezone.utc).isoformat()
        previous=getstate(db,'discovery')
        if previous:
            prior=getstate(db,'discovery_gaps');gaps=prior['value'].get('recent',[]) if prior else []
            gaps.append({'from':previous['updated_at'].isoformat(),'to':started,'reason':'collector restart; bounded recent snapshots cannot prove complete replay'})
            state(db,'discovery_gaps',{'count':(prior['value'].get('count',0) if prior else 0)+1,'recent':gaps[-50:]})
        if not getstate(db,'discovery_started'):state(db,'discovery_started',{'at':started,'historical_coverage':'leaderboard + recent trades + continuous trades since collector start'})
        failures=0;backfilled=set()
        while not STOP.is_set():
            try:
                markets=market_registry(db);seed_leaderboard(db)
                coins={c for c,m in markets.items() if m['active'] and m['dex_name']}
                tradfi_coins={c for c in coins if markets[c]['tradfi']}
                if len(coins)>400:raise RuntimeError('HIP-3 subscription safety cap exceeded; capacity review needed')
                # Public market subscriptions only; never subscribe to every wallet's user stream.
                with wsconnect('wss://api.hyperliquid.xyz/ws',open_timeout=15,ping_interval=20,ping_timeout=20,max_size=8000000) as ws:
                    for coin in sorted(coins):
                        ws.send(json.dumps({'method':'subscribe','subscription':{'type':'trades','coin':coin}}))
                        STOP.wait(.04)
                    acknowledged=set();snapshots=set();last_health=0;last_frame=0;connected=time.monotonic();failures=0
                    # Backfills use their own paced thread so the live socket never waits on REST.
                    backfill_stop=threading.Event()
                    def backfill():
                        try:
                            with connect() as bdb:
                                # Public trades start with recent execution snapshots. Drain them first.
                                if backfill_stop.wait(30):return
                                for coin in sorted(coins-backfilled):
                                    if STOP.is_set() or backfill_stop.is_set():return
                                    if coin in snapshots:
                                        backfilled.add(coin);continue
                                    observe(bdb,api({'type':'recentTrades','coin':coin}),coins,tradfi_coins);backfilled.add(coin)
                        except Exception:log.exception('Recent-trade backfill paused')
                    thread=threading.Thread(target=backfill,daemon=True);thread.start()
                    try:
                        while not STOP.is_set() and time.monotonic()-connected<21600:
                            try:frame=json.loads(ws.recv(timeout=2))
                            except TimeoutError:frame={}
                            if frame.get('channel')=='trades':
                                observe(db,frame['data'],coins,tradfi_coins)
                                snapshots.update(t.get('coin') for t in frame['data'])
                                last_frame=int(time.time()*1000)
                            if frame.get('channel')=='subscriptionResponse':
                                sub=frame.get('data',{}).get('subscription',{})
                                if sub.get('type')=='trades':acknowledged.add(sub.get('coin'))
                            if frame.get('channel')=='error':raise RuntimeError('Trade subscription rejected')
                            if time.monotonic()-last_health>15:
                                with db.transaction():db.execute('delete from screener_discovery_trades t using (select coin,time_ms,tid,row_number() over(partition by coin order by time_ms desc,tid desc) n from screener_discovery_trades) old where old.n>200 and t.coin=old.coin and t.time_ms=old.time_ms and t.tid=old.tid')
                                state(db,'discovery',{'connected':True,'subscriptions':len(acknowledged),'expected_subscriptions':len(coins),'last_trade_ms':last_frame,'backfilled_markets':len(backfilled),'snapshot_markets':len(snapshots),'started_at':started})
                                last_health=time.monotonic()
                            if time.monotonic()-connected>60 and len(acknowledged)<len(coins):raise RuntimeError('Incomplete trade subscriptions')
                    finally:backfill_stop.set();thread.join(timeout=1)
            except Exception as exc:
                db.rollback();log.exception('Discovery reconnect')
                state(db,'discovery',{'connected':False,'error':str(exc)[:240],'started_at':started,'gap_detected_at':datetime.now(timezone.utc).isoformat()})
                previous=getstate(db,'discovery_gaps');gaps=(previous['value'].get('recent',[]) if previous else [])
                gaps.append({'at':datetime.now(timezone.utc).isoformat(),'error':str(exc)[:160]})
                state(db,'discovery_gaps',{'count':(previous['value'].get('count',0) if previous else 0)+1,'recent':gaps[-50:]})
                failures+=1;STOP.wait(min(120,2**min(failures,7))+random.random()*3)


def pages(db,address,kind,start,end,limit=30,capture=None):
    """Inclusive overlap. A saturated single timestamp is flagged, never skipped."""
    cursor=start;total=0;flags=[];complete=False;seen_boundary=set()
    for _ in range(limit):
        body={'type':kind,'user':address,'startTime':cursor,'endTime':end}
        if kind=='userFillsByTime':body['aggregateByTime']=False
        rows=api(body)
        if not isinstance(rows,list):raise ValueError('Invalid history response')
        if not rows:complete=True;break
        if capture is not None:
            capture['first_ms']=min(capture.get('first_ms',end),min(int(r['time']) for r in rows))
            capture['last_ms']=max(capture.get('last_ms',start),max(int(r['time']) for r in rows))
            capture['count']=capture.get('count',0)+len(rows)
        if any(not cursor<=int(r['time'])<=end for r in rows):raise ValueError('History outside requested bounds')
        latest=max(int(r['time']) for r in rows);added=0
        with db.transaction():
            for raw in rows:
                if kind in {'userNonFundingLedgerUpdates','userFunding'}:
                    try:e=classify(raw,address)
                    except (ValueError,KeyError,TypeError):
                        e={'event_key':digest(raw),'time_ms':int(raw['time']),'event_type':raw.get('delta',{}).get('type','unknown'),'usdc_delta':None,'is_external':False,'classification':'unknown','raw':raw}
                    r=db.execute('insert into screener_ledger(address,event_key,time_ms,event_type,usdc_delta,is_external,classification,raw) values(%s,%s,%s,%s,%s,%s,%s,%s) on conflict do nothing returning event_key',(address,e['event_key'],e['time_ms'],e['event_type'],e['usdc_delta'],e['is_external'],e['classification'],Jsonb(raw))).fetchone()
                else:
                    key=digest({k:raw.get(k) for k in ['time','coin','tid','oid','side','hash']})
                    r=db.execute('insert into screener_fills(address,fill_key,time_ms,coin,raw) values(%s,%s,%s,%s,%s) on conflict do nothing returning fill_key',(address,key,int(raw['time']),raw['coin'],Jsonb(raw))).fetchone()
                if r:added+=1
            col={'userNonFundingLedgerUpdates':'last_ledger_ms','userFunding':'last_funding_ms','userFillsByTime':'last_fill_ms'}[kind]
            db.execute('update screener_wallets set '+col+'=greatest('+col+',%s) where address=%s',(latest,address))
            touch_evidence(db)
        total+=added
        if len(rows)<500:
            complete=True;break
        boundary={digest(r) for r in rows if int(r['time'])==latest}
        if latest==cursor:
            cap=2000 if kind=='userFillsByTime' else 500
            if len(rows)>=cap:
                flags.append('saturated_history_timestamp');break
            # The response has returned the entire boundary. All same-ms rows have been stored.
            cursor=latest+1
        else:cursor=latest
        seen_boundary=boundary
        if cursor>end:complete=True;break
    else:flags.append('history_page_budget')
    return complete,total,flags


def funding_backfill(db,wallet,end,days=None):
    """Collect the selected period first, retaining independent coverage for other windows."""
    days=days or selected_days(db);a=wallet['address'];needed=max(0,end-days*DAY)
    with db.transaction():
        cached=db.execute('select * from screener_funding_coverage where address=%s and complete and start_ms<=%s and end_ms>=%s limit 1',(a,needed,end)).fetchone()
        if cached:return True,[]
        row=db.execute('select * from screener_funding_coverage where address=%s and days=%s',(a,days)).fetchone()
        if not row:
            # Reuse a broader completed range; otherwise begin just before the selected window.
            wider=db.execute('select * from screener_funding_coverage where address=%s and complete and start_ms<=%s order by end_ms desc limit 1',(a,needed)).fetchone()
            start=wider['start_ms'] if wider else max(0,(needed//DAY-1)*DAY)
            cursor=max(start,wider['end_ms']-60000) if wider else start
            row=db.execute('insert into screener_funding_coverage(address,days,start_ms,cursor_ms) values(%s,%s,%s,%s) returning *',(a,days,start,cursor)).fetchone()
    start=row['start_ms'];cursor=max(start,(row['end_ms'] if row['complete'] else row['cursor_ms'])-60000);capture={}
    # Four pages per turn bound latency and let other wallet jobs progress.
    done,_,flags=pages(db,a,'userFunding',cursor,end,limit=4,capture=capture)
    advanced=end if done else capture.get('last_ms',cursor)
    with db.transaction():
        db.execute('update screener_funding_coverage set cursor_ms=%s,end_ms=case when %s then %s else end_ms end,complete=%s,updated_at=now() where address=%s and days=%s',(advanced,done,end,done,a,days))
        db.execute('update screener_wallets set funding_start_ms=%s,funding_complete=%s,funding_end_ms=case when %s then %s else funding_end_ms end where address=%s',(start,done,done,end,a))
        touch_evidence(db)
    return done,flags


def save_tradfi_profiles(db,metrics,markets,fills=None):
    a=metrics['address']
    with db.transaction():
        wallet=db.execute('select * from screener_wallets where address=%s',(a,)).fetchone()
        if fills is None:fills=[r['raw'] for r in db.execute('select raw from screener_fills where address=%s order by time_ms,fill_key',(a,))]
        funding=[r['raw'] for r in db.execute("select raw from screener_ledger where address=%s and event_type='funding' order by time_ms,event_key",(a,))]
        ranges=list(db.execute('select * from screener_funding_coverage where address=%s',(a,)))
    first=min((int(f['time']) for f in fills),default=0)
    truncated_start=first if fills else int(metrics['detail'].get('snapshot_start_ms',metrics['detail']['computed_ms']))
    fills_from=wallet['fills_from_ms']
    if fills_from is None:
        fills_from=truncated_start if metrics['detail'].get('fills_truncated') else 0
    # Portfolio-volume reconciliation may discover truncation after adopting a
    # below-cap sample. That discovery must revoke its all-history assumption.
    if metrics['detail'].get('fills_truncated') and fills_from==0:fills_from=truncated_start
    coverage={'fills_complete':wallet['fills_backfilled'],'fills_from_ms':fills_from,'funding_complete':wallet['funding_complete'],'funding_start_ms':wallet['funding_start_ms'],'funding_end_ms':wallet['funding_end_ms'],'funding_ranges':ranges}
    profiles=build_profiles(metrics,fills,funding,markets,coverage)
    with db.transaction():
        if metrics['detail'].get('fills_truncated'):
            db.execute('update screener_wallets set fills_from_ms=%s,fills_truncated=true where address=%s',(fills_from,a))
        for data in profiles:
            db.execute('insert into screener_tradfi_profiles(address,days,data) values(%s,%s,%s) on conflict(address,days) do update set data=excluded.data,computed_at=now()',(a,data['days'],Jsonb(data)))
        touch_evidence(db)


def upgrade_tradfi(db,markets):
    """Local recomputation first; then bounded cost-only backfill of existing TradFi candidates.
    Does not repeat account/DEX calls or put research into the alert priority lane.
    """
    days=selected_days(db)
    with db.transaction():
        missing=list(db.execute("select m.* from screener_metrics m where m.detail ? 'computed_ms' and not exists(select 1 from screener_tradfi_profiles p where p.address=m.address and p.days=90 and p.data->>'version'=%s) order by m.verified desc",(TRADFI_VERSION,)))
    for metrics in missing:
        if STOP.is_set():raise InterruptedError('Stopping')
        save_tradfi_profiles(db,metrics,markets)
    with db.transaction():
        row=db.execute("""select w.*,m.detail from screener_wallets w join screener_metrics m using(address)
          join screener_tradfi_profiles p on p.address=w.address and p.days=%s
          where (p.data->>'has_tradfi')::boolean
          and not coalesce((p.data->>'funding_complete')::boolean,false)
          order by m.verified desc,coalesce((p.data->>'history_complete')::boolean,false) desc,
          (coalesce((p.data->>'observed_pnl')::numeric,0)>0 and coalesce((p.data->>'gross_deposits')::numeric,0)>=100) desc,
          coalesce((p.data->>'observed_pnl')::numeric,0)/greatest(100,coalesce((p.data->>'gross_deposits')::numeric,0)) desc,
          w.last_enriched_at desc limit 1""",(days,)).fetchone()
    if not row:return False
    end=int(row['detail'].get('snapshot_start_ms',row['detail']['computed_ms']))
    state(db,'analysis_progress',{'address':row['address'],'phase':'tradfi_cost_backfill','started_ms':int(time.time()*1000)})
    started=time.monotonic();funding_backfill(db,row,end,days)
    with db.transaction():metrics=db.execute('select * from screener_metrics where address=%s',(row['address'],)).fetchone()
    save_tradfi_profiles(db,metrics,markets)
    stage_event(db,row['address'],'costs',started)
    return True


def adopt_screen_sample(db,wallet,days,end):
    """Reuse a recent, durably stored sample only when it covers the full requested period.
    Screening never advances audit cursors itself. The audit resumes just before its cutoff.
    """
    if wallet['last_fill_ms'] or wallet['fills_backfilled']:return wallet
    with db.transaction():
        sample=db.execute("select * from screener_screenings where address=%s and days=%s and sample_retained and checked_at>now()-interval '24 hours' and sample_end_ms<=%s",(wallet['address'],days,end)).fetchone()
        if not sample or (sample['raw_count']>=2000 and sample['coverage_from_ms']>=end-days*DAY):return wallet
        # The evidence epoch recovery deletes screenings before this path can run.
        wallet=db.execute('update screener_wallets set last_fill_ms=%s,fills_backfilled=true,fills_from_ms=%s,fills_truncated=%s where address=%s returning *',(max(0,sample['sample_end_ms']-60000),sample['coverage_from_ms'],sample['raw_count']>=2000,wallet['address'])).fetchone()
        touch_evidence(db)
    return wallet


def screen_job(wallet,days,markets,run_id=None):
    started=time.monotonic();a=wallet['address'];source='api'
    with connect() as db:
        try:
            with db.transaction():
                prior=db.execute("select detail from screener_metrics where address=%s and computed_at>now()-interval '24 hours' and detail ? 'computed_ms'",(a,)).fetchone()
                if prior and wallet['fills_backfilled']:
                    end=int(prior['detail'].get('snapshot_start_ms',prior['detail']['computed_ms']))
                    fills=[r['raw'] for r in db.execute('select raw from screener_fills where address=%s and time_ms<=%s order by time_ms desc,fill_key limit 2000',(a,end))];source='cached audit'
            if source=='api':
                end=int(time.time()*1000);fills=api({'type':'userFills','user':a,'aggregateByTime':False})
                if not isinstance(fills,list) or len(fills)>2000:raise ValueError('Invalid first-pass fills response')
            summary=summarize_sample(fills,markets,end,days)
            retained=summary['eligible'] or source=='cached audit'
            with db.transaction():
                for raw in fills if retained else []:
                    if not 0<=int(raw['time'])<=int(time.time()*1000)+5000:raise ValueError('Invalid first-pass fill timestamp')
                    key=digest({k:raw.get(k) for k in ['time','coin','tid','oid','side','hash']})
                    db.execute('insert into screener_fills(address,fill_key,time_ms,coin,raw) values(%s,%s,%s,%s,%s) on conflict do nothing',(a,key,int(raw['time']),raw['coin'],Jsonb(raw)))
                db.execute('insert into screener_screenings(address,days,sample_end_ms,raw_count,coverage_from_ms,eligible,has_tradfi,data,source,sample_retained) values(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) on conflict(address,days) do update set checked_at=now(),sample_end_ms=excluded.sample_end_ms,raw_count=excluded.raw_count,coverage_from_ms=excluded.coverage_from_ms,eligible=excluded.eligible,has_tradfi=excluded.has_tradfi,data=excluded.data,source=excluded.source,sample_retained=excluded.sample_retained',(a,days,end,len(fills),summary['coverage_from_ms'],summary['eligible'],summary['has_tradfi'],Jsonb(summary),source,retained))
                db.execute('update screener_wallets set screen_claimed_until=null where address=%s',(a,))
                touch_evidence(db)
                if run_id:db.execute('update screener_screen_runs set done=done+1 where id=%s',(run_id,))
                stage_event(db,a,'screen',started,source=source)
            return True
        except InterruptedError:raise
        except Exception as exc:
            db.rollback();log.exception('First-pass screen failed %s',a)
            with db.transaction():
                db.execute("update screener_wallets set screen_claimed_until=now()+interval '15 minutes' where address=%s",(a,))
                if run_id:db.execute('update screener_screen_runs set failed=failed+1 where id=%s',(run_id,))
                stage_event(db,a,'screen',started,'failed',source,str(exc)[:250])
            return False


def screening():
    workers=max(1,min(3,int(os.getenv('SCREENER_SCREEN_WORKERS','3'))))
    with connect() as db,ThreadPoolExecutor(max_workers=workers,thread_name_prefix='first-pass') as pool:
        if not db.execute('select pg_try_advisory_lock(71673304) as locked').fetchone()['locked']:raise RuntimeError('First-pass screening already running')
        db.commit();recover_evidence(db)
        # This lock proves any leases from the previous instance are abandoned.
        with db.transaction():db.execute('update screener_wallets set screen_claimed_until=null')
        markets={};catalog_at=0
        while not STOP.is_set():
            try:
                storage_limit,free_reserve=storage_limits()
                if shutil.disk_usage('/srv/hyperdata').free<free_reserve:raise RuntimeError(f'Screening paused: data volume below {free_reserve//1024**3} GiB free')
                with db.transaction():size=db.execute("select sum(pg_total_relation_size(oid)) as size from pg_class where relname like 'screener_%' and relkind='r'").fetchone()['size'] or 0
                if size>storage_limit:raise RuntimeError(f'Screening paused: {storage_limit//1024**3} GiB storage budget reached')
                if time.monotonic()-catalog_at>1800:markets=market_registry(db);catalog_at=time.monotonic()
                days=selected_days(db)
                due=datetime.now(timezone.utc).replace(hour=3,minute=0,second=0,microsecond=0)
                with db.transaction():
                    run=db.execute("select * from screener_screen_runs where days=%s and state='running' order by id limit 1",(days,)).fetchone()
                    if run and run['done']+run['failed']>=run['target']:
                        db.execute("update screener_screen_runs set state='completed',finished_at=now() where id=%s",(run['id'],));run=None
                    last=db.execute('select * from screener_screen_runs where days=%s order by id desc limit 1',(days,)).fetchone()
                    if not run and (not last or (datetime.now(timezone.utc)>=due and last['started_at']<due)):
                        run=db.execute('insert into screener_screen_runs(days,target) values(%s,%s) returning *',(days,int(os.getenv('SCREENER_DAILY_SCREENS','5000')))).fetchone()
                state(db,'screening',{'heartbeat':datetime.now(timezone.utc).isoformat(),'days':days,'workers':workers,'run_id':run['id'] if run else None,'state':'running' if run else 'daily_complete','storage_bytes':size})
                if not run:STOP.wait(15);continue
                with db.transaction():pending=db.execute("select count(*) n from screener_screenings s join screener_wallets w using(address) where s.days=%s and s.eligible and (w.last_enriched_at is null or w.last_enriched_at<to_timestamp(s.sample_end_ms/1000.0)-interval '24 hours')",(days,)).fetchone()['n']
                if pending>=64:
                    state(db,'screening',{'heartbeat':datetime.now(timezone.utc).isoformat(),'days':days,'workers':workers,'run_id':run['id'],'state':'prioritizing_audit_backlog','awaiting_audit':pending})
                    STOP.wait(15);continue
                jobs=[]
                for _ in range(min(workers,run['target']-run['done']-run['failed'])):
                    with db.transaction():
                        wallet=db.execute("""with next as(select w.address from screener_wallets w left join screener_screenings s on s.address=w.address and s.days=%s
                           where (s.checked_at is null or s.checked_at<%s) and (w.screen_claimed_until is null or w.screen_claimed_until<now())
                           order by w.seen_on_tradfi desc,(w.seen_on_hip3 and coalesce(w.leaderboard_pnl,0)>0) desc,
                           w.leaderboard_roi desc nulls last,w.last_seen desc,w.address for update of w skip locked limit 1)
                           update screener_wallets w set screen_claimed_until=now()+interval '30 minutes' from next where w.address=next.address returning w.*""",(days,run['started_at'])).fetchone()
                    if not wallet:break
                    jobs.append(pool.submit(screen_job,wallet,days,markets,run['id']))
                if not jobs:STOP.wait(10);continue
                for job in as_completed(jobs):job.result()
                with db.transaction():db.execute("delete from screener_stage_events where finished_at<now()-interval '30 days'")
            except InterruptedError:break
            except Exception as exc:
                db.rollback();log.exception('First-pass cycle paused');state(db,'screening',{'state':'paused','error':str(exc)[:250],'heartbeat':datetime.now(timezone.utc).isoformat()});STOP.wait(30)


def enrich(db,wallet,markets):
    a=wallet['address'];begin=int(time.time()*1000);started=time.monotonic();days=selected_days(db)
    wallet=adopt_screen_sample(db,wallet,days,begin)
    state(db,'analysis_progress',{'address':a,'phase':'ledger','started_ms':begin})
    with db.transaction():db.execute('update screener_wallets set last_attempt_at=now(),analysis_in_progress=true,attempts=attempts+1 where address=%s',(a,))
    ledger_done,_,flags=pages(db,a,'userNonFundingLedgerUpdates',wallet['last_ledger_ms'],begin)
    with db.transaction():db.execute('update screener_wallets set ledger_complete=%s where address=%s',(ledger_done,a))
    state(db,'analysis_progress',{'address':a,'phase':'fills','started_ms':begin})
    capture={}
    fills_done,_,fflags=pages(db,a,'userFillsByTime',max(0,wallet['last_fill_ms']-60000),begin,limit=12,capture=capture)
    flags+=fflags
    if not fills_done:flags.append('fill_backfill_pending')
    # A full initial 10k boundary is necessarily a lower bound on account history.
    with db.transaction():
        fills=[r['raw'] for r in db.execute('select raw from screener_fills where address=%s order by time_ms,fill_key',(a,))]
        stored_events=list(db.execute('select * from screener_ledger where address=%s order by time_ms,event_key',(a,)))
    events=[];reclassified=False
    with db.transaction():
        for stored in stored_events:
            try:e=classify(stored['raw'],a)
            except (ValueError,KeyError,TypeError):e=stored
            events.append(e)
            if e['classification']!=stored['classification'] or e['usdc_delta']!=stored['usdc_delta']:
                reclassified=True
                db.execute('update screener_ledger set classification=%s,usdc_delta=%s,is_external=%s where address=%s and event_key=%s',(e['classification'],e['usdc_delta'],e['is_external'],a,stored['event_key']))
        if reclassified:touch_evidence(db)
    truncated=wallet['fills_truncated'] or (not wallet['fills_backfilled'] and len(fills)>=9500)
    if wallet['last_fill_ms'] and fills and len([f for f in fills if f['time']>=wallet['last_fill_ms']])>=10000:truncated=True
    first=min((int(f['time']) for f in fills),default=0)
    fills_from=wallet.get('fills_from_ms')
    if fills_from is None:fills_from=first if truncated else 0
    if capture.get('count',0)>=9500 and capture.get('first_ms',0)>wallet['last_fill_ms']>0:fills_from=max(fills_from,capture['first_ms'])
    with db.transaction():db.execute('update screener_wallets set fills_from_ms=%s where address=%s',(fills_from,a))
    if any(markets.get(f.get('coin'),{}).get('tradfi') for f in fills) or wallet.get('seen_on_tradfi'):
        state(db,'analysis_progress',{'address':a,'phase':'funding','started_ms':begin})
        funding_backfill(db,wallet,begin)
    state(db,'analysis_progress',{'address':a,'phase':'account_snapshots','started_ms':begin})
    with db.transaction():prior=db.execute('select detail from screener_metrics where address=%s',(a,)).fetchone()
    prior=prior['detail'] if prior else {}
    role_cached=bool(prior.get('role') and begin-prior.get('role_checked_ms',0)<7*DAY)
    bodies={'mode':{'type':'userAbstraction','user':a},'spot':{'type':'spotClearinghouseState','user':a}}
    if not role_cached:bodies['role']={'type':'userRole','user':a}
    snapshots=parallel_info(bodies);mode=snapshots['mode'];spot=snapshots['spot'];role=prior['role'] if role_cached else snapshots['role']
    borrow=api({'type':'borrowLendUserState','user':a}) if mode=='portfolioMargin' or any(e['classification']=='lending_rebalance' for e in events) else None
    info=getstate(db,'markets')['value'];collateral={k:int(v) for k,v in info['collateral'].items()}
    states=parallel_info({dex:{'type':'clearinghouseState','user':a,'dex':dex} for dex in info['dexes']})
    # Take portfolio last, closest to all account snapshots. Drift is exposed by reconciliation.
    portfolio=api({'type':'portfolio','user':a})
    now=int(time.time()*1000)
    pricing=getstate(db,'pricing')
    if not pricing or (datetime.now(timezone.utc)-pricing['updated_at']).total_seconds()>120:
        price_data=parallel_info({'meta':{'type':'spotMeta'},'mids':{'type':'allMids'}});smeta=price_data['meta'];mids=price_data['mids']
        state(db,'pricing',{'meta':smeta,'mids':mids})
    else:smeta=pricing['value']['meta'];mids=pricing['value']['mids']
    prices=spot_prices(smeta,mids)
    result=compute(a,events,fills,states,spot,portfolio,mode,role,collateral,prices,markets,now,ledger_done,truncated,flags)
    result['detail']['borrow_lend_state']=borrow
    result['detail']['collateral_tokens']=collateral
    result['detail']['spot_state']=spot
    result['detail']['dex_states']=states
    result['detail']['token_prices_usdc']={str(k):str(v) for k,v in prices.items() if k in {int(b['token']) for b in spot.get('balances',[])}|set(collateral.values())}
    result['detail']['role_checked_ms']=prior['role_checked_ms'] if role_cached else begin
    result['detail']['snapshot_start_ms']=begin;result['detail']['snapshot_end_ms']=now
    cols=list(result);values=[Jsonb(result[c]) if c in {'flags','detail'} else result[c] for c in cols]
    with db.transaction():
        db.execute('insert into screener_metrics('+','.join(cols)+') values('+','.join(['%s']*len(cols))+') on conflict(address) do update set '+','.join(c+'=excluded.'+c for c in cols if c!='address')+',computed_at=now()',values)
        # Only consume refresh requests present at the beginning of this analysis.
        db.execute('update screener_wallets set last_enriched_at=now(),last_error=null,analysis_in_progress=false,fills_backfilled=%s,refresh_requested_at=case when refresh_requested_at<=to_timestamp(%s/1000.0) then null else refresh_requested_at end,fills_truncated=%s where address=%s',(fills_done,begin,truncated,a))
        touch_evidence(db)
    save_tradfi_profiles(db,result,markets,fills)
    stage_event(db,a,'audit',started)
    return result


def analysis():
    with connect() as db:
        if not db.execute('select pg_try_advisory_lock(71673303) as locked').fetchone()['locked']:raise RuntimeError('Analysis already running')
        db.commit();recover_evidence(db);markets={};catalog_at=0;upgrade_turn=True;manual_turn=1
        while not STOP.is_set():
            try:
                storage_limit,free_reserve=storage_limits()
                if shutil.disk_usage('/srv/hyperdata').free<free_reserve:raise RuntimeError(f'Research paused: data volume below {free_reserve//1024**3} GiB free')
                with db.transaction():size=db.execute("select sum(pg_total_relation_size(oid)) as size from pg_class where relname like 'screener_%' and relkind='r'").fetchone()['size'] or 0
                if size>storage_limit:raise RuntimeError(f'Research paused: {storage_limit//1024**3} GiB storage budget reached; history retained')
                if time.monotonic()-catalog_at>1800:
                    markets=market_registry(db);catalog_at=time.monotonic()
                # Alternate upgrades with regular wallet work so neither queue starves.
                if upgrade_turn:
                    upgrade_turn=False
                    if upgrade_tradfi(db,markets):continue
                else:upgrade_turn=True
                with db.transaction():
                    run=db.execute("select * from screener_runs where state='running' order by id limit 1").fetchone()
                    if run and run['done']+run['failed']>=run['target']:
                        db.execute("update screener_runs set state=case when failed>0 then 'completed_with_errors' else 'completed' end,finished_at=now() where id=%s",(run['id'],));run=None
                    last=db.execute('select * from screener_runs order by id desc limit 1').fetchone()
                    due=datetime.now(timezone.utc).replace(hour=3,minute=0,second=0,microsecond=0)
                    if (not last or (datetime.now(timezone.utc)>=due and last['started_at']<due)) and getstate(db,'leaderboard'):
                        if not run:
                            run=db.execute('insert into screener_runs(target) values(%s) returning *',(int(os.getenv('SCREENER_DAILY_WALLETS','1000')),)).fetchone()
                    days=selected_days(db)
                    manual=db.execute("select * from screener_wallets where refresh_requested_at is not null and (analysis_in_progress or last_attempt_at is null or last_attempt_at<now()-interval '10 minutes') order by analysis_in_progress desc,seen_on_tradfi desc,refresh_requested_at limit 1").fetchone()
                    candidate=None
                    if run:
                        candidate=db.execute("""select w.* from screener_wallets w
                          left join screener_screenings s on s.address=w.address and s.days=%s
                          left join screener_tradfi_profiles p on p.address=w.address and p.days=%s
                          where w.analysis_in_progress or (
                           (coalesce(s.eligible,false) and s.checked_at>now()-interval '48 hours' or
                            coalesce((p.data->>'account_verified')::boolean,false) and coalesce((p.data->>'net_pnl')::numeric,0)>0)
                           and (w.last_attempt_at is null or w.last_attempt_at<%s)
                           and (w.last_enriched_at is null or w.last_enriched_at<%s))
                          order by w.analysis_in_progress desc,
                           coalesce((p.data->>'account_verified')::boolean,false) desc,
                           (coalesce((s.data->>'active_weeks')::integer,0)>=4) desc,
                           (s.data->>'positive_week_rate')::numeric desc nulls last,
                           least(30,coalesce((s.data->>'closing_fills')::integer,0)) desc,
                           w.leaderboard_roi desc nulls last,(s.data->>'observed_pnl')::numeric desc nulls last,w.address limit 1""",(days,days,run['started_at'],run['started_at'])).fetchone()
                    wallet=manual if manual and (manual_turn==0 or not candidate) else candidate or manual
                    manual_turn=(manual_turn+1)%4
                    # An empty candidate queue waits for the fast stage; it is not a completed universe scan.
                state(db,'analysis',{'heartbeat':datetime.now(timezone.utc).isoformat(),'current_wallet':wallet['address'] if wallet else None,'daily_limit':int(os.getenv('SCREENER_DAILY_WALLETS','1000')),'schedule':'03:00 UTC daily','storage_bytes':size})
                if not wallet:
                    STOP.wait(15);continue
                try:
                    result=enrich(db,wallet,markets)
                    log.info('Analyzed %s verified=%s hip3_pnl=%s',wallet['address'],result['verified'],result['hip3_realized_pnl'])
                    if run:
                        with db.transaction():db.execute('update screener_runs set done=done+1 where id=%s',(run['id'],))
                except InterruptedError:break
                except Exception as exc:
                    db.rollback();log.exception('Wallet analysis failed %s',wallet['address'])
                    with db.transaction():
                        db.execute('update screener_wallets set last_error=%s,last_attempt_at=now(),analysis_in_progress=false where address=%s',(str(exc)[:300],wallet['address']))
                        if run:db.execute('update screener_runs set failed=failed+1,last_error=%s where id=%s',(str(exc)[:300],run['id']))
                # Durable diagnostic trade IDs are needed for reconnect overlap only, not forever.
                with db.transaction():db.execute('delete from screener_discovery_trades t using (select coin,time_ms,tid,row_number() over(partition by coin order by time_ms desc,tid desc) n from screener_discovery_trades) old where old.n>200 and t.coin=old.coin and t.time_ms=old.time_ms and t.tid=old.tid')
            except InterruptedError:break
            except Exception as exc:
                db.rollback();log.exception('Research cycle paused');state(db,'analysis',{'error':str(exc)[:300]});STOP.wait(60)

if __name__=='__main__':
    logging.basicConfig(level=logging.INFO,format='%(asctime)s %(levelname)s %(message)s')
    parser=argparse.ArgumentParser();parser.add_argument('mode',choices=['discover','analyze','screen']);args=parser.parse_args()
    {'discover':discovery,'analyze':analysis,'screen':screening}[args.mode]()
