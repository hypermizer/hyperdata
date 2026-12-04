"""Owner CLI: same certificate/CSRF API as SCREENER; no direct DB privileges."""
import argparse,csv,http.cookiejar,io,json,ssl,sys,urllib.error,urllib.parse,urllib.request
ORIGIN='https://3.131.225.164'

def main():
 p=argparse.ArgumentParser(description='Private Hyperdata wallet screener. Public research only.')
 sub=p.add_subparsers(dest='command',required=True)
 sub.add_parser('status')
 c=sub.add_parser('pipeline');c.add_argument('--days',type=int,choices=[30,90,180,365],default=90)
 c=sub.add_parser('first-pass');c.add_argument('--days',type=int,choices=[30,90,180,365],default=90);c.add_argument('--search',default='');c.add_argument('--format',choices=['json','csv'],default='json')
 for name in ('wallet','refresh'):
  c=sub.add_parser(name);c.add_argument('address');c.add_argument('--days',type=int,choices=[30,90,180,365],default=90);c.add_argument('--legacy',action='store_true')
 c=sub.add_parser('export');c.add_argument('--preset',choices=['hip3_tradfi_alpha','compounders_all','all'],default='hip3_tradfi_alpha');c.add_argument('--format',choices=['json','csv'],default='json');c.add_argument('--include-flagged',action='store_true');c.add_argument('--include-inactive',action='store_true');c.add_argument('--include-market-makers',action='store_true')
 c.add_argument('--legacy',action='store_true',help='Export the previous whole-account screener instead of TradFi cash performance')
 c.add_argument('--days',type=int,choices=[30,90,180,365],default=90);c.add_argument('--scope',choices=['all','candidates','established','emerging','needs_review','not_qualified'],default='all')
 c.add_argument('--min-weeks',type=int);c.add_argument('--min-positive-weeks',type=float);c.add_argument('--max-biggest-share',type=float);c.add_argument('--min-deposits',type=float);c.add_argument('--min-profit',type=float)
 for flag,kind in [('min-pnl',float),('max-peak',float),('min-ropc',float),('min-rogd',float),('min-trades',int),('max-concentration',float)]:c.add_argument('--'+flag,type=kind,help='Ratio values use 1.0 = 100%%' if 'rop' in flag or 'rogd' in flag or 'concentration' in flag else None)
 args=p.parse_args();ctx=ssl.create_default_context();ctx.load_cert_chain('/etc/hyperdata/tailnet-client.crt','/etc/hyperdata/tailnet-client.key')
 opener=urllib.request.build_opener(urllib.request.HTTPSHandler(context=ctx),urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
 def request(path,body=None,csrf=None):
  headers={'Origin':ORIGIN,'Content-Type':'application/json'}
  if csrf:headers['x-csrf-token']=csrf
  with opener.open(urllib.request.Request(ORIGIN+path,data=json.dumps(body).encode() if body is not None else None,headers=headers),timeout=30) as r:return json.load(r)
 session=request('/api/owner/session')
 def rpc(name,body={}):return request('/api/owner/rest/v1/rpc/'+name,body,session['csrf'])
 if args.command=='status':print(json.dumps(rpc('screener_status'),indent=2));return
 if args.command=='pipeline':print(json.dumps(rpc('screener_pipeline_status',{'p_days':args.days}),indent=2));return
 if args.command=='first-pass':
  rows=[]
  for page in range(1000):
   result=rpc('screener_first_pass',{'p_days':args.days,'p_search':args.search,'p_page':page});rows.extend(result['rows'])
   if not result['rows'] or len(rows)>=result['total']:break
  else:raise ValueError('Export exceeds 50,000 wallets')
  if args.format=='json':print(json.dumps({'days':args.days,'basis':'PRELIMINARY SAMPLE, BEFORE FUNDING; NOT VERIFIED ROI','rows':rows},indent=2));return
  keys=list(rows[0]) if rows else ['address','observed_pnl','closing_fills'];writer=csv.DictWriter(sys.stdout,fieldnames=keys);writer.writeheader()
  for row in rows:writer.writerow({k:json.dumps(v) if isinstance(v,(list,dict)) else v for k,v in row.items()})
  return
 if args.command in ('wallet','refresh'):
  name='request_screener_wallet' if args.command=='refresh' else 'screener_wallet_detail' if args.legacy else 'screener_tradfi_detail'
  body={'p_address':args.address}
  if name=='screener_tradfi_detail':body['p_days']=args.days
  value=rpc(name,body);print(json.dumps(value,indent=2));return
 f={'preset':args.preset,'verified_only':not args.include_flagged,'active_only':not args.include_inactive,'exclude_mm':not args.include_market_makers}
 if args.preset=='all':f.update(min_pnl=-1e12,max_peak=1e12,min_ropc=-1e6,min_rogd=-1e6,min_trades=0,max_concentration=1e6)
 for key in ['min_pnl','max_peak','min_ropc','min_rogd','min_trades','max_concentration']:
  if getattr(args,key,None) is not None:f[key]=getattr(args,key)
 if not args.legacy:
  f={'days':args.days,'scope':args.scope}
  for key in ['min_trades','min_weeks','min_positive_weeks','max_biggest_share','min_deposits','min_profit']:
   if getattr(args,key,None) is not None:f[key]=getattr(args,key)
  if any(getattr(args,k) is not None for k in ['min_pnl','max_peak','min_ropc','min_rogd','max_concentration']) or args.include_flagged or args.include_inactive or args.include_market_makers:p.error('Whole-account filters require --legacy; TradFi uses --scope and consistency requirements')
 rows=[]
 for page in range(1000):
  result=rpc('screener_results' if args.legacy else 'screener_tradfi_results',{'p_filters':f,'p_sort':'ropc' if args.legacy else 'return_on_cash','p_ascending':False,'p_page':page});rows.extend(result['rows'])
  if len(rows)>=result['total'] or not result['rows']:break
 else:raise ValueError('Export exceeds 50,000 wallets; narrow filters')
 if args.format=='json':print(json.dumps({'filters':f,'rows':rows},indent=2));return
 fields=list(rows[0]) if rows else ['address','computed_at','pnl_all','ropc','rogd']
 writer=csv.DictWriter(sys.stdout,fieldnames=fields);writer.writeheader()
 for row in rows:writer.writerow({k:json.dumps(v) if isinstance(v,(dict,list)) else v for k,v in row.items()})

if __name__=='__main__':
 try:main()
 except (ValueError,urllib.error.URLError) as e:print(str(e),file=sys.stderr);sys.exit(1)
