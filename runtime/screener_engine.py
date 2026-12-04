"""Deterministic public-wallet accounting. Unknown inputs never become zero capital."""
from __future__ import annotations
from collections import defaultdict
from decimal import Decimal, InvalidOperation
import hashlib
import json
import math
import re

DAY = 86400000
ADDRESS = re.compile(r'^0x[0-9a-f]{40}$')
TRADFI = {'stock','stocks','equity','equities','etf','etfs','commodity','commodities','fx','forex','currency','index','indices','preipo','pre-ipo','rate','rates','bond','bonds','fixed-income','fixed income'}
KNOWN_CRYPTO = {'para:TOTAL2','para:OTHERS','para:BTCD','para:ANSEM','para:TREAD','para:DRV','mkts:BVIV','io:PRL'}

def number(v):
    if v is None or isinstance(v, bool):
        raise ValueError('Missing numeric value')
    try:
        d = Decimal(str(v))
    except InvalidOperation as exc:
        raise ValueError('Invalid numeric value') from exc
    if not d.is_finite():
        raise ValueError('Nonfinite numeric value')
    return d


def digest(v):
    return hashlib.sha256(json.dumps(v,sort_keys=True,separators=(',',':')).encode()).hexdigest()


def clean(v):
    if isinstance(v, Decimal):
        return float(v) if v.is_finite() else None
    if isinstance(v,float):
        return v if math.isfinite(v) else None
    if isinstance(v,dict):
        return {k:clean(x) for k,x in v.items()}
    if isinstance(v,(list,tuple)):
        return [clean(x) for x in v]
    return v


def tradfi(coin, annotation):
    category = str((annotation or {}).get('category','')).lower()
    return ':' in coin and coin not in KNOWN_CRYPTO and (category in TRADFI or (coin.split(':')[0] in {'xyz','io','mkts'} and category not in {'crypto','cryptocurrencies','meme','memes','gaming','cryptocurrency'}))


def classify(event, address):
    """Positive means capital received. Sends within one address are never capital."""
    d = event.get('delta') or {}
    kind = str(d.get('type','unknown'))
    result = {'event_key':digest(event),'time_ms':int(event['time']), 'event_type':kind,
              'usdc_delta':None,'is_external':False,'classification':'unknown','raw':event}
    def internal(reason):
        return {**result,'usdc_delta':Decimal(0),'classification':reason}
    def flow(value):
        return {**result,'usdc_delta':value,'is_external':True,'classification':'external'}
    if kind in {'usdClassTransfer','accountClassTransfer','perpDexClassTransfer','perpDexTransfer'}:
        # For dex transfer types explicit different participants must still be classified.
        if kind in {'usdClassTransfer','accountClassTransfer'} or not d.get('destination') or d.get('user','').lower() == d.get('destination','').lower():
            return internal('internal_rebalance')
    if kind == 'borrowLend':
        return internal('lending_rebalance')
    if kind in {'cStakingTransfer','stakingTransfer','stakingRewards'}:
        return internal('staking_activity')
    if kind in {'vaultDeposit','vaultWithdraw','vaultCreate','vaultDistribution','vaultLeaderCommission'}:
        return internal('vault_activity')
    if kind in {'liquidation','funding','accountActivationGas','accountCreation'}:
        return internal('trading_or_fee')
    if kind in {'deposit','withdraw'}:
        return flow(abs(number(d['usdc'])) * (1 if kind == 'deposit' else -1))
    if kind in {'send','internalTransfer','spotTransfer','subAccountTransfer','perpDexClassTransfer','perpDexTransfer'}:
        src = str(d.get('user') or d.get('source') or d.get('sender') or '').lower()
        dst = str(d.get('destination') or d.get('recipient') or '').lower()
        if kind == 'subAccountTransfer' and d.get('subAccountUser') and isinstance(d.get('isDeposit'),bool):
            sub = str(d['subAccountUser']).lower()
            # The queried account is either the subaccount or its master.
            if address == sub:
                direction = 1 if d['isDeposit'] else -1
            elif src == address:
                direction = -1 if d['isDeposit'] else 1
            else:
                return result
        else:
            if src == dst == address:
                return internal('internal_rebalance')
            if dst == address and src != address and ADDRESS.fullmatch(src):
                direction = 1
            elif src == address and dst != address and ADDRESS.fullmatch(dst):
                direction = -1
            else:
                return result
        token = str(d.get('token') or d.get('coin') or 'USDC').split(':')[0].upper()
        if d.get('usdcValue') is not None:
            value = abs(number(d['usdcValue']))
        elif token == 'USDC':
            value = abs(number(d.get('usdc',d.get('amount'))))
        else:
            return {**result,'classification':'unpriced_external_token','is_external':True}
        return flow(value * direction)
    return result


def capital(events):
    """Same-ms inflows precede outflows, giving a conservative peak for tied events."""
    net = gross = peak = Decimal(0)
    for e in sorted(events,key=lambda e:(e['time_ms'], -(e['usdc_delta'] or 0),e['event_key'])):
        if not e['is_external']:
            continue
        if e['usdc_delta'] is None:
            raise ValueError('External flow has no historical USDC valuation')
        amount = number(e['usdc_delta'])
        net += amount
        gross += max(Decimal(0),amount)
        peak = max(peak,net)
    return {'net_deposits':net,'peak_net_deposits':max(Decimal(100),peak),
            'gross_deposits':max(Decimal(100),gross),'actual_gross_deposits':gross,'actual_peak_net_deposits':peak}


def spot_prices(meta, mids):
    tokens = {int(t['index']):t for t in meta['tokens']}
    prices = {i:Decimal(1) for i,t in tokens.items() if t['name']=='USDC'}
    # Quote currencies are converted through actual spot mid paths; no USDT=1 assumption.
    for _ in range(4):
        for pair in meta['universe']:
            b,q = pair['tokens']
            key = pair['name'] if pair['name']=='PURR/USDC' else '@'+str(pair['index'])
            raw = mids.get(key)
            if raw is None:
                continue
            px = number(raw)
            if px <= 0:
                continue
            if q in prices and b not in prices:
                prices[b] = px*prices[q]
            if b in prices and q not in prices:
                prices[q] = prices[b]/px
    return prices


def equity(mode, spot, states, collateral, prices, borrow=None):
    """Standard: separate pools. Unified/PM: complete marked trading balance is already in spot state."""
    total = Decimal(0)
    for b in spot.get('balances',[]):
        amount = number(b['total'])
        if amount and int(b['token']) not in prices:
            raise ValueError('Unpriced spot token '+str(b['token']))
        total += amount*prices.get(int(b['token']),Decimal(0))
    hip_equity = Decimal(0)
    positions = []
    for dex,state in states.items():
        token = collateral.get(dex,0)
        positions.extend(p['position'] for p in state.get('assetPositions',[]))
        if mode in {'disabled','default','standard'}:
            value = number(state['marginSummary']['accountValue'])
        elif mode in {'unifiedAccount','portfolioMargin'}:
            # Live audit: spot.total exactly matches reported portfolio equity even with open cross/isolated positions.
            # Adding unrealizedPnl here double-counts it.
            value = Decimal(0)
        else:
            raise ValueError('Unsupported account mode '+str(mode))
        if value and token not in prices:
            raise ValueError('Unpriced DEX collateral '+str(token))
        value *= prices.get(token,Decimal(0))
        total += value
        if dex:
            hip_equity += value
    return total,hip_equity if mode in {'disabled','default','standard'} else None,positions


def fill_metrics(fills, markets, now):
    """Perp metrics only; completed position episodes prevent partial-fill lottery counts."""
    volume = hip_volume = tf_volume = realized = hip_pnl = tf_pnl = fees = Decimal(0)
    per_coin = defaultdict(lambda:{'volume':Decimal(0),'closed_pnl':Decimal(0)})
    grouped = defaultdict(list)
    fee_tokens = defaultdict(Decimal)
    non_usdc = 0
    for f in fills:
        coin = str(f.get('coin',''))
        if coin.startswith('@') or '/' in coin:
            continue
        if coin not in markets:
            # Retired markets stay in the registry; unknown symbols invalidate attribution.
            continue
        if markets[coin].get('collateral_token',0) != 0:
            non_usdc += 1;continue
        grouped[coin].append(f)
        value = abs(number(f['px'])*number(f['sz']))
        pnl = number(f['closedPnl'])
        volume += value; realized += pnl; fees += number(f['fee'])
        fee_tokens[str(f.get('feeToken') or 'UNKNOWN')] += number(f['fee'])
        per_coin[coin]['volume'] += value; per_coin[coin]['closed_pnl'] += pnl
        if ':' in coin:
            hip_volume += value; hip_pnl += pnl
        if markets[coin].get('tradfi'):
            tf_volume += value; tf_pnl += pnl
    episodes = []
    incomplete = False
    first = now
    last = 0
    count = 0
    for coin, rows in grouped.items():
        # Replay same-ms fills through their actual before/after position, not hashed tid order.
        buckets = defaultdict(list)
        for f in rows:
            buckets[int(f['time'])].append(f)
        position = None; episode = Decimal(0); known = False
        for at,bucket in sorted(buckets.items()):
            first = min(first,at);last = max(last,at)
            while bucket:
                if position is None:
                    starts={number(f['startPosition']) for f in bucket}
                    before=[f for f in bucket if number(f['startPosition'])==0]
                    if len(before)==1:
                        f=before[0]
                    elif len(bucket)==1:
                        f=bucket[0]
                    else:
                        # Find a unique chain head whose starting position is not an after-position.
                        ends={number(f['startPosition'])+number(f['sz'])*(1 if f['side']=='B' else -1) for f in bucket}
                        heads=[f for f in bucket if number(f['startPosition']) not in ends]
                        if len(heads)!=1:
                            incomplete=True;break
                        f=heads[0]
                    position=number(f['startPosition']);known=position==0
                    if not known:incomplete=True
                else:
                    choices=[f for f in bucket if number(f['startPosition'])==position]
                    if len(choices)!=1:
                        incomplete=True;position=None;break
                    f=choices[0]
                bucket.remove(f);count+=1
                start=number(f['startPosition']);step=number(f['sz'])*(1 if f['side']=='B' else -1)
                after=start+step
                episode+=number(f['closedPnl'])
                if start and (after==0 or start*after<0):
                    if known:
                        episodes.append(episode)
                    else:
                        incomplete=True
                    episode=Decimal(0);known=True
                elif start==0:
                    known=True
                position=after
        # Open position is not a completed trade, but its fills still contribute volume.
    positive = sum((p for p in episodes if p>0),Decimal(0))
    negative = -sum((p for p in episodes if p<0),Decimal(0))
    result = {'total_volume':volume,'realized_pnl':realized,'hip3_vol_share':hip_volume/volume if volume else None,
            'hip3_realized_pnl':hip_pnl,'tradfi_vol_share':tf_volume/volume if volume else None,'tradfi_realized_pnl':tf_pnl,
            'closed_trades':len(episodes),'win_rate':sum(p>0 for p in episodes)/len(episodes) if episodes else None,
            'profit_factor':positive/negative if negative else None,'no_losing_closes':bool(positive and not negative),
            'max_single_profit':max([Decimal(0),*episodes]),'fee_amounts_by_token':dict(fee_tokens),'fill_count':count,'non_usdc_fill_count':non_usdc,
            'episode_history_incomplete':incomplete,'first_fill_ms':first if count else None,'last_fill_ms':last if count else None,
            'is_market_maker':count/max(1,(now-first)/DAY)>500 or (count>=1000 and volume>0 and abs(realized)/volume<Decimal('0.0001')),
            'top_hip3_coins':[{'coin':coin,**v} for coin,v in sorted(per_coin.items(),key=lambda x:x[1]['volume'],reverse=True) if ':' in coin][:10]}
    if non_usdc:
        for k in ['total_volume','realized_pnl','hip3_vol_share','hip3_realized_pnl','tradfi_vol_share','tradfi_realized_pnl','max_single_profit']:
            result[k]=None
    return result


def drawdown(window, events):
    """Flow-adjusted, sampled Modified Dietz. Not an intraday equity drawdown."""
    pnl = dict(window.get('pnlHistory',[]));hist = window.get('accountValueHistory',[])
    points=[(int(t),number(v),number(pnl[t])) for t,v in hist if t in pnl]
    level=peak=Decimal(1);worst=Decimal(0);dollar_peak=None;dollar_dd=Decimal(0)
    valid=True
    for i,(t,eq,p) in enumerate(points):
        dollar_peak=p if dollar_peak is None else max(dollar_peak,p)
        dollar_dd=max(dollar_dd,dollar_peak-p)
        if i==0:continue
        prev,capital_start,p0=points[i-1]
        if t<=prev:continue
        denominator=capital_start
        for e in events:
            if e['is_external'] and e['usdc_delta'] is not None and prev<e['time_ms']<=t:
                denominator+=number(e['usdc_delta'])*Decimal(t-e['time_ms'])/Decimal(t-prev)
        change=p-p0
        if denominator<=0:
            if change:valid=False
            continue
        r=change/denominator
        if r < -1:
            valid=False;continue
        level*=1+r;peak=max(peak,level)
        if peak>0:worst=max(worst,(peak-level)/peak)
    return {'max_drawdown':worst if valid and len(points)>1 else None,'max_pnl_drawdown_usdc':dollar_dd,
            'drawdown_method':'sampled_modified_dietz','drawdown_samples':len(points)}


def compute(address, events, fills, states, spot, portfolio, mode, role, collateral, prices, markets, now, ledger_complete, fills_truncated, coverage_flags=()):
    flags=set(coverage_flags)
    if not ledger_complete:flags.add('ledger_incomplete')
    for e in events:
        if e['classification'] in {'unknown','unpriced_external_token'}:flags.add('unclassified_ledger')
    vault=any(e['classification']=='vault_activity' for e in events)
    if vault:flags.add('vault_activity')
    staking=any(e['classification']=='staking_activity' for e in events)
    if staking:flags.add('staking_activity')
    if role.get('role') in {'vault','agent','missing'}:flags.add('account_role_'+role['role'])
    if role.get('role')=='subAccount':flags.add('subaccount_wallet_scope')
    try:c=capital(events)
    except ValueError:
        c={k:None for k in ['net_deposits','peak_net_deposits','gross_deposits','actual_gross_deposits','actual_peak_net_deposits']}
        flags.add('unpriced_capital')
    if 'unclassified_ledger' in flags:
        c={k:None for k in c}
    windows=dict(portfolio)
    alltime=windows.get('allTime',{})
    def last(window,key):
        rows=window.get(key,[])
        return number(rows[-1][1]) if rows else None
    reported_equity=last(alltime,'accountValueHistory')
    reported_pnl=last(alltime,'pnlHistory')
    equity_value=hip_equity=None;positions=[]
    try:equity_value,hip_equity,positions=equity(mode,spot,states,collateral,prices)
    except (ValueError,KeyError) as exc:flags.add('equity_unresolved');flags.add(str(exc))
    if reported_equity is None or reported_pnl is None:flags.add('portfolio_unavailable')
    pnl=equity_value-c['net_deposits'] if equity_value is not None and c['net_deposits'] is not None and not vault and not staking else None
    diff=pnl-reported_pnl if pnl is not None and reported_pnl is not None else None
    eqdiff=equity_value-reported_equity if equity_value is not None and reported_equity is not None else None
    tolerance=max(Decimal(5),abs(equity_value or 0)*Decimal('0.0001'))
    if diff is None or abs(diff)>tolerance:flags.add('pnl_not_reconciled')
    if eqdiff is None or abs(eqdiff)>tolerance:flags.add('equity_not_reconciled')
    if alltime.get('accountValueHistory') and now-int(alltime['accountValueHistory'][-1][0])>180000:flags.add('stale_portfolio')
    if c['actual_gross_deposits'] is not None and c['actual_gross_deposits']<100:flags.add('micro_account')
    fm=fill_metrics(fills,markets,now)
    reported_volume=windows.get('perpAllTime',{}).get('vlm')
    if reported_volume is not None and fm['total_volume'] is not None and number(reported_volume)>fm['total_volume']*Decimal('1.01')+1:
        fills_truncated=True
    if fills_truncated:flags.add('fills_truncated')
    if fm['non_usdc_fill_count']:flags.add('non_usdc_fill_collateral')
    if fm['episode_history_incomplete']:flags.add('partial_position_episodes')
    unknown_coins={f['coin'] for f in fills if f['coin'] not in markets and not f['coin'].startswith('@') and '/' not in f['coin']}
    if unknown_coins:flags.add('unknown_fill_markets')
    pp=windows.get('month',{}).get('pnlHistory',[])
    pnl30=number(pp[-1][1])-number(pp[0][1]) if len(pp)>1 else None
    ropc=pnl/c['peak_net_deposits'] if pnl is not None and c['peak_net_deposits'] else None
    rogd=pnl/c['gross_deposits'] if pnl is not None and c['gross_deposits'] else None
    concentration=fm['max_single_profit']/max(Decimal(1),pnl) if pnl is not None and pnl>0 and fm['max_single_profit'] is not None else None
    active=bool(fm['last_fill_ms'] and fm['last_fill_ms']>=now-30*DAY)
    blocking=flags-{'subaccount_wallet_scope','partial_position_episodes','fills_truncated','micro_account','non_usdc_fill_collateral','unknown_fill_markets'}
    verified=not blocking
    quality_complete=not fills_truncated and not fm['episode_history_incomplete'] and not unknown_coins and not fm['non_usdc_fill_count']
    compounder=bool(verified and quality_complete and c['actual_gross_deposits']>=100 and pnl is not None and pnl>=50000 and (c['peak_net_deposits']<=25000 or ropc>=3) and rogd>=Decimal('1.5') and fm['closed_trades']>=30 and concentration is not None and concentration<=Decimal('.6') and active and not fm['is_market_maker'])
    tfalpha=bool(compounder and ((fm['tradfi_vol_share'] or 0)>=Decimal('.25') or fm['tradfi_realized_pnl']>=25000))
    dd=drawdown(alltime,events)
    detail={'engine_version':'20261204.2',**c,**fm,**dd,'equity_hip3':hip_equity,'equity_hip3_basis':'separate equity' if mode in {'disabled','default','standard'} else 'not separately attributable; collateral and marked equity are shared',
            'pnl_reconcile_diff':diff,'equity_reconcile_diff':eqdiff,'reconcile_tolerance_usdc':tolerance,
            'reported_equity':reported_equity,'reported_pnl':reported_pnl,'mode':mode,'role':role,'positions':positions,
            'portfolio':portfolio,'ledger_complete':ledger_complete,'fills_truncated':fills_truncated,'quality_history_complete':quality_complete,
            'capital_scope':'single address; transfers from other addresses are external','single_trade_basis':'completed position episodes, gross realized PnL',
            'ropc_30d_basis':'month-window PnL / all-time peak net deposits','computed_ms':now}
    return clean({'address':address,'equity_total':equity_value,'pnl_all':pnl,'peak_net_deposits':c['peak_net_deposits'],'gross_deposits':c['gross_deposits'],
          'ropc':ropc,'rogd':rogd,'pnl_30d':pnl30,'ropc_30d':pnl30/c['peak_net_deposits'] if pnl30 is not None and c['peak_net_deposits'] else None,
          **{k:fm[k] for k in ['hip3_vol_share','hip3_realized_pnl','tradfi_vol_share','tradfi_realized_pnl','closed_trades','win_rate','profit_factor','is_market_maker']},
          'max_drawdown':dd['max_drawdown'],'single_trade_conc':concentration,'has_vault_activity':vault,'verified':verified,
          'active_30d':active,'compounder':compounder,'tradfi_alpha':tfalpha,'flags':sorted(flags),'detail':detail})
