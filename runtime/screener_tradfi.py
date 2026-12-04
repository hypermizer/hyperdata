"""TradFi-only, fee-adjusted cash-flow performance and fully closed position evidence.
All periods are trailing UTC windows. Deposit denominators are lifetime external cash.
"""
from collections import defaultdict
from decimal import Decimal
from screener_engine import DAY, number, clean

WINDOWS=(30,90,180,365)
VERSION='20261204.tradfi3'
ZERO=Decimal(0)

def week_start(t):
    return ((t+3*DAY)//(7*DAY))*(7*DAY)-3*DAY


def replay(rows,include_cash=False):
    """Reconstruct episodes, allocating a reversal fee between closing and opening legs.
Ambiguous same-ms loops are not ordered by arbitrary IDs. Their trade metrics are withheld.
"""
    buckets=defaultdict(list)
    for f in rows:buckets[int(f['time'])].append(f)
    position=None;episode=None;completed=[];incomplete=[];cash_groups=[]
    for at,bucket in sorted(buckets.items()):
        while bucket:
            if position is None:
                ends={number(f['startPosition'])+number(f['sz'])*(1 if f['side']=='B' else -1) for f in bucket}
                choices=[f for f in bucket if number(f['startPosition']) not in ends]
                if len(bucket)==1:choices=bucket[:]
            else:choices=[f for f in bucket if number(f['startPosition'])==position]
            if len(choices)!=1:
                if episode:cash_groups.append(episode['cash'])
                incomplete.append(at);position=None;episode=None;break
            f=choices[0];bucket.remove(f)
            start=number(f['startPosition']);step=number(f['sz'])*(1 if f['side']=='B' else -1);after=start+step
            fee=number(f['fee']);pnl=number(f['closedPnl'])
            if episode is None:episode={'coin':f['coin'],'opened_ms':at,'gross_pnl':ZERO,'fees':ZERO,'known':start==0,'entry_px':number(f['px']),'entry_side':'LONG' if step>0 else 'SHORT','cash':[]}
            reversal=bool(start and start*after<0)
            closing_fee=fee*abs(start)/abs(step) if reversal else fee
            episode['gross_pnl']+=pnl;episode['fees']+=closing_fee
            episode['cash'].append((at,pnl-closing_fee))
            if start and (after==0 or reversal):
                if episode['known']:
                    completed.append({**{k:v for k,v in episode.items() if k!='cash'},'closed_ms':at,'net_fees_pnl':episode['gross_pnl']-episode['fees'],'exit_px':number(f['px'])})
                else:incomplete.append(at)
                cash_groups.append(episode['cash'])
                episode=None
                if reversal:episode={'coin':f['coin'],'opened_ms':at,'gross_pnl':ZERO,'fees':fee-closing_fee,'known':True,'entry_px':number(f['px']),'entry_side':'LONG' if after>0 else 'SHORT','cash':[(at,closing_fee-fee)]}
            position=after
    if episode:cash_groups.append(episode['cash'])
    return (completed,incomplete,cash_groups) if include_cash else (completed,incomplete)


def build_profiles(metrics,fills,funding,markets,coverage):
    """No HTTP/DB. Unknown costs or incomplete coverage never become verified profit."""
    detail=metrics['detail'];now=int(detail.get('snapshot_start_ms',detail['computed_ms']))
    gross=detail.get('actual_gross_deposits');peak=detail.get('actual_peak_net_deposits')
    if gross is not None:gross=number(gross)
    if peak is not None:peak=number(peak)
    tf=[];by_coin=defaultdict(list);unknown=[];unpriced=[]
    for f in fills:
        coin=f.get('coin','');at=int(f['time'])
        if coin.startswith('@') or '/' in coin:continue
        if coin not in markets:unknown.append(at);continue
        if not markets[coin].get('tradfi'):continue
        tf.append(f)
        if markets[coin].get('collateral_token',0)!=0 or str(f.get('feeToken','')).strip()!='USDC':unpriced.append(at)
        else:by_coin[coin].append(f)
    episodes=[];incomplete=[];cash_groups=[]
    for rows in by_coin.values():
        es,inc,groups=replay(rows,include_cash=True);episodes+=es;incomplete+=inc;cash_groups+=groups
    positions=[];open_net=ZERO;open_losses=ZERO;open_priced=True
    for p in detail.get('positions',[]):
        coin=p.get('coin','')
        if not markets.get(coin,{}).get('tradfi'):continue
        priced=markets[coin].get('collateral_token',0)==0
        upnl=number(p['unrealizedPnl']) if priced and p.get('unrealizedPnl') is not None else None
        if upnl is None:open_priced=False
        else:open_net+=upnl;open_losses+=min(ZERO,upnl)
        positions.append({'coin':coin,'size':p.get('szi'),'entry_price':p.get('entryPx'),'unrealized_pnl':upnl,'leverage':p.get('leverage'),'liquidation_price':p.get('liquidationPx')})
    profiles=[]
    for days in WINDOWS:
        start=now-days*DAY
        selected=[f for f in tf if start<=int(f['time'])<=now]
        trades=sorted((e for e in episodes if start<=e['closed_ms']<=now),key=lambda e:(e['closed_ms'],e['coin']))
        cash=[];active=set();coins=defaultdict(lambda:{'gross_pnl':ZERO,'fees':ZERO,'funding':ZERO,'fills':0,'priced':True})
        raw_pnl=fees=ZERO
        for f in selected:
            at=int(f['time']);coin=f['coin'];active.add(week_start(at));coins[coin]['fills']+=1
            if markets[coin].get('collateral_token',0)!=0 or str(f.get('feeToken','')).strip()!='USDC':
                coins[coin]['priced']=False;continue
            p=number(f['closedPnl']);fee=number(f['fee']);raw_pnl+=p;fees+=fee
            coins[coin]['gross_pnl']+=p;coins[coin]['fees']+=fee;cash.append((at,p-fee))
        funding_sum=ZERO;funding_unpriced=False
        for e in funding:
            at=int(e['time']);d=e['delta'];coin=d.get('coin','')
            if not start<=at<=now:continue
            if coin not in markets:funding_unpriced=True;continue
            if not markets[coin].get('tradfi'):continue
            if markets[coin].get('collateral_token',0)!=0 or d.get('usdc') is None:
                funding_unpriced=True;coins[coin]['priced']=False;continue
            n=number(d['usdc']);funding_sum+=n;coins[coin]['funding']+=n;cash.append((at,n))
        ranges=list(coverage.get('funding_ranges',[]))
        if coverage.get('funding_complete'):
            ranges.append({'complete':True,'start_ms':coverage.get('funding_start_ms'),'end_ms':coverage.get('funding_end_ms')})
        funding_complete=any(r.get('complete') and r.get('start_ms') is not None and r['start_ms']<=start and (r.get('end_ms') or 0)>=now for r in ranges)
        fills_from=coverage.get('fills_from_ms')
        history_complete=bool(coverage.get('fills_complete') and fills_from is not None and fills_from<=start and not any(start<=t<=now for t in unknown))
        costs_priced=not any(start<=t<=now for t in unpriced) and not funding_unpriced
        cash_complete=history_complete and costs_priced and funding_complete
        observed=raw_pnl-fees+funding_sum
        net=observed if cash_complete else None
        positive=sum((t['net_fees_pnl'] for t in trades if t['net_fees_pnl']>0),ZERO)
        negative=-sum((t['net_fees_pnl'] for t in trades if t['net_fees_pnl']<0),ZERO)
        # Include realized partial closes of still-open episodes; otherwise a large
        # unfinished winner can masquerade as many independent small successes.
        biggest=max([ZERO,*[sum((v for at,v in group if start<=at<=now),ZERO) for group in cash_groups]])
        weekly=defaultdict(Decimal);daily=defaultdict(Decimal)
        level=peak_level=drawdown=ZERO
        for at,v in sorted(cash):
            level+=v;peak_level=max(peak_level,level);drawdown=max(drawdown,peak_level-level)
            weekly[week_start(at)]+=v;daily[(at//DAY)*DAY]+=v
        full_weeks=sorted(w for w in active if w>=start and w+7*DAY<=now)
        profitable=sum(weekly[w]>0 for w in full_weeks)
        positive_weeks=Decimal(profitable)/len(full_weeks) if full_weeks else None
        trend=[];running=ZERO
        for day in range(start//DAY,now//DAY+1):
            at=day*DAY;running+=daily[at];trend.append([max(start,at),running])
        recent=sum((v for at,v in cash if at>=now-30*DAY),ZERO)
        reasons=[]
        if not metrics.get('verified'):reasons.append('accounting_unreconciled')
        if not history_complete:reasons.append('selected_window_fill_history_incomplete')
        if not funding_complete:reasons.append('funding_backfill_pending')
        if not costs_priced:reasons.append('historical_cost_conversion_unavailable')
        if gross is None or gross<=0:reasons.append('deposit_denominator_unavailable')
        if not open_priced:reasons.append('open_position_valuation_unavailable')
        partial=any(start<=t<=now for t in incomplete)
        if partial:reasons.append('partial_trade_episodes')
        profiles.append(clean({'version':VERSION,'days':days,'start_ms':start,'end_ms':now,'has_tradfi':bool(selected or positions or any(c['funding'] for c in coins.values())),
          'net_pnl':net,'observed_pnl':observed if costs_priced else None,'gross_pnl':raw_pnl if costs_priced else None,'fees':fees if costs_priced else None,'funding':funding_sum if funding_complete and not funding_unpriced else None,
          'gross_deposits':gross,'peak_deposits':peak,'return_on_cash':net/gross if net is not None and gross is not None and gross>0 else None,
          'return_on_peak':net/peak if net is not None and peak is not None and peak>0 else None,
          'recent_pnl':recent if cash_complete else None,'closed_trades':len(trades),'win_rate':Decimal(sum(t['net_fees_pnl']>0 for t in trades))/len(trades) if trades else None,
          'profit_factor':positive/negative if negative else None,'no_losing_closes':bool(positive and not negative),
          'biggest_win':biggest,'profit_without_biggest':net-biggest if net is not None else None,
          'completed_trade_profit':positive-negative,'biggest_win_basis':'largest position-episode cash contribution inside period, including partial closes, after period fees and before funding',
          'biggest_win_share':biggest/net if net is not None and net>0 else None,'worst_trade':min([ZERO,*[t['net_fees_pnl'] for t in trades]]),
          'active_weeks':len(full_weeks),'profitable_weeks':profitable,'positive_week_rate':positive_weeks,
          'observed_active_weeks':len(active),'history_days':max(0,min(days,(now-(fills_from or start))/DAY)),
          'history_complete':history_complete,'funding_complete':funding_complete,'cash_complete':cash_complete,'trade_history_complete':not partial,
          'account_verified':bool(metrics.get('verified')),'is_market_maker':metrics.get('is_market_maker',False),
          'realized_drawdown':drawdown if cash_complete else None,'open_pnl':open_net if open_priced else None,'open_losses':open_losses if open_priced else None,
          'positions':positions,'reasons':reasons,'trend':trend,'weeks':[{'start_ms':w,'pnl':weekly[w],'active':w in active,'complete_week':w>=start and w+7*DAY<=now} for w in sorted(set(weekly)|active)],
          'coins':[{'coin':c,**{k:(n if v['priced'] or k in {'fills','priced'} else None) for k,n in v.items()},'observed_net_pnl':v['gross_pnl']-v['fees']+v['funding'] if v['priced'] else None} for c,v in sorted(coins.items(),key=lambda p:p[1]['gross_pnl']-p[1]['fees']+p[1]['funding'],reverse=True)],
          'trades':trades[-200:],'total_completed_trades':len(trades),'trade_stats_basis':'completed position episodes after entry/exit fees, before funding; period cash P&L includes TradFi funding and fees paid inside the window',
          'return_basis':'selected-period TradFi realized cash P&L / lifetime gross external deposits; not a period investment ROI',
          'drawdown_basis':'realized TradFi cash-flow drawdown in USDC; excludes unrealized swings','snapshot_ms':detail.get('snapshot_end_ms',now)}))
    return profiles
