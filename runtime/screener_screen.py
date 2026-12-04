"""Bounded first-pass hints. Never estimates deposited cash or verified returns."""
from collections import defaultdict
from decimal import Decimal
from screener_engine import DAY,number,clean
from screener_tradfi import week_start

def summarize_sample(fills,markets,end,days):
    start=end-days*DAY;tf=[];cash=defaultdict(Decimal);unpriced=unknown=0
    for f in fills:
        at=int(f['time']);coin=str(f.get('coin',''))
        if not start<=at<=end:continue
        if coin.startswith('@') or '/' in coin:continue
        if coin not in markets:unknown+=1;continue
        if not markets[coin].get('tradfi'):continue
        tf.append(f)
        if markets[coin].get('collateral_token',0)!=0 or str(f.get('feeToken','')).strip()!='USDC':unpriced+=1;continue
        cash[week_start(at)]+=number(f['closedPnl'])-number(f['fee'])
    priced=not unpriced
    pnl=sum(cash.values(),Decimal(0)) if priced else None
    closes=sum(number(f['closedPnl'])!=0 for f in tf)
    full=[w for w in cash if w>=start and w+7*DAY<=end]
    wins=sum(cash[w]>0 for w in full)
    oldest=min((int(f['time']) for f in fills),default=end)
    saturated=len(fills)>=2000
    coverage_from=oldest if saturated else 0
    # A boundary exactly at the REST cap timestamp may omit tied executions.
    period_covered=not saturated or oldest<start
    observed_days=max(1,(end-min((int(f['time']) for f in tf),default=end))/DAY)
    likely_mm=len(tf)/observed_days>500
    # Deliberately permissive triage: consistency/deposits/costs still require audit.
    eligible=bool(tf and priced and pnl is not None and pnl>0 and closes>=3 and not likely_mm)
    reasons=[]
    if not tf:reasons.append('no_tradfi_in_sample')
    if not priced:reasons.append('unpriced_sample_costs')
    if pnl is not None and pnl<=0:reasons.append('sample_not_profitable')
    if closes<3:reasons.append('too_few_closing_fills')
    if likely_mm:reasons.append('likely_market_maker_sample')
    if not period_covered:reasons.append('recent_sample_does_not_cover_period')
    if unknown:reasons.append('unknown_sample_markets')
    return clean({'has_tradfi':bool(tf),'eligible':eligible,'observed_pnl':pnl,'closing_fills':closes,'tradfi_fills':len(tf),'raw_count':len(fills),'coverage_from_ms':coverage_from,'period_covered':period_covered,'sample_end_ms':end,'days':days,'active_weeks':len(full),'positive_weeks':wins,'positive_week_rate':Decimal(wins)/len(full) if full else None,'likely_mm':likely_mm,'reasons':reasons,'coins':sorted({f['coin'] for f in tf}),'basis':'latest <=2000 fills; observed TradFi realized P&L minus USDC fees, before funding; not verified profit or a deposit return'})
