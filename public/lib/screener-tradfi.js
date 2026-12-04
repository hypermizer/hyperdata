export const tradfiDefaults=()=>({days:90,scope:'all',search:'',min_trades:30,min_weeks:6,min_positive_weeks:.75,max_biggest_share:.5,min_deposits:100,min_profit:0});
export const tierLabel=t=>({established:'ESTABLISHED',emerging:'EMERGING',needs_review:'NEEDS VERIFICATION',not_qualified:'OTHER / NOT QUALIFIED'}[t]??'PENDING');
export function tradfiReasons(r,f=tradfiDefaults()){
 const reasons=[];
 if(r.evidence_ok===false)reasons.push('Accounting evidence is being reconstructed');
 if(r.profile_matches_snapshot===false)reasons.push('Period profile is awaiting a rebuild for the new account snapshot');
 if(r.stale)reasons.push('Account snapshot is older than 48 hours');
 if(!r.account_verified)reasons.push('Lifetime deposits / account equity have not reconciled');
 if(!r.history_complete)reasons.push('The selected period is not fully covered by fill history');
 if(!r.funding_complete)reasons.push('Funding history is still being collected');
 if(r.reasons?.includes('historical_cost_conversion_unavailable'))reasons.push('Some fees or collateral cannot be valued historically in USDC');
 if(r.gross_deposits===null||r.gross_deposits<=0)reasons.push('External deposits are unpriced or unavailable');
 if(r.open_losses===null)reasons.push('Open-position losses cannot be fully valued');
 if(r.is_market_maker)reasons.push('Likely market maker');
 if(r.net_pnl!==null&&r.net_pnl<=f.min_profit)reasons.push('Period profit does not exceed the selected minimum');
 if(r.gross_deposits!==null&&r.gross_deposits<f.min_deposits)reasons.push('Deposited cash is below the selected minimum');
 if(r.recent_pnl!==null&&r.recent_pnl<=0)reasons.push('Recent 30-day TradFi P&L is not positive');
 if(r.open_losses!==null&&r.net_pnl>0&&Math.abs(r.open_losses)>r.net_pnl*.5)reasons.push('Current open TradFi losses exceed half the realized period profit');
 if(r.closed_trades<Math.min(3,f.min_trades))reasons.push('Fewer than the minimum reconstructed trades needed for a candidate');
 if(r.closed_trades<f.min_trades)reasons.push(`${r.closed_trades} / ${f.min_trades} completed TradFi trades`);
 if(r.active_weeks<f.min_weeks)reasons.push(`${r.active_weeks} / ${f.min_weeks} complete active UTC weeks`);
 if(r.positive_week_rate!==null&&r.positive_week_rate<f.min_positive_weeks)reasons.push('Profitable-week rate is below the selected threshold');
 if(r.biggest_win_share!==null&&r.biggest_win_share>f.max_biggest_share)reasons.push('Too much profit comes from the largest winning trade');
 if(r.profit_without_biggest!==null&&r.profit_without_biggest<=0)reasons.push('Removing the biggest winning trade removes the period profit');
 if(!r.trade_history_complete)reasons.push('Some position episodes started before the available history or cannot be ordered');
 return [...new Set(reasons)];
}
export function sparkline(points){
 const values=(points??[]).map(p=>Number(p[1])).filter(Number.isFinite);if(values.length<2)return '';
 const lo=Math.min(...values),span=Math.max(...values)-lo||1;
 return `<svg viewBox="0 0 100 28" class="screener-spark" aria-label="Realized TradFi profit trend" role="img"><polyline fill="none" stroke="currentColor" stroke-width="1.6" points="${values.map((v,i)=>`${i*100/(values.length-1)},${26-(v-lo)/span*24}`).join(' ')}"/></svg>`;
}
export function tradfiCsv(rows){
 const keys=['address','tier','computed_at','days','net_pnl','observed_pnl','gross_deposits','return_on_cash','profitable_weeks','active_weeks','profit_factor','closed_trades','realized_drawdown','open_losses','history_complete','funding_complete','account_verified','trade_history_complete','reasons'];
 return [keys.join(','),...rows.map(r=>keys.map(k=>'"'+String(Array.isArray(r[k])?r[k].join(';'):r[k]??'').replaceAll('"','""')+'"').join(','))].join('\r\n');
}
