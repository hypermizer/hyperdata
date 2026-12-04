export const screenerEscape=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export const screenerNumber=(v,d=2)=>typeof v==='number'&&Number.isFinite(v)?v.toLocaleString('en-US',{maximumFractionDigits:d}):'—';
export function screenerPreset(preset='all') {
  return {preset,min_pnl:preset==='all'?-1e12:50000,max_peak:preset==='all'?1e12:25000,min_ropc:preset==='all'?-1e6:3,min_rogd:preset==='all'?-1e6:1.5,min_trades:preset==='all'?0:30,max_concentration:preset==='all'?1e6:.6,verified_only:preset!=='all',active_only:preset!=='all',exclude_mm:preset!=='all',search:''};
}
export function screenerCsv(rows){
  const keys=['address','computed_at','verified','pnl_all','peak_net_deposits','gross_deposits','ropc','rogd','pnl_30d','ropc_30d','equity_total','hip3_vol_share','hip3_realized_pnl','tradfi_vol_share','tradfi_realized_pnl','closed_trades','win_rate','profit_factor','max_drawdown','single_trade_conc','is_market_maker','flags'];
  const cell=v=>'"'+String(v??'').replaceAll('"','""')+'"';
  return [keys.join(','),...rows.map(r=>keys.map(k=>cell(Array.isArray(r[k])?r[k].join(';'):r[k])).join(','))].join('\r\n');
}
export function screenerLinks(address){
  if(!/^0x[0-9a-f]{40}$/.test(address))throw Error('Invalid wallet address');
  return {Hyperdash:'https://hyperdash.com/trader/'+address,Hypurrscan:'https://hypurrscan.io/address/'+address,CoinLobster:'https://coinlobster.com/whale-wallet/'+address};
}
