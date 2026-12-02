"""Assistant/operator entry point through the same private owner API as the UI."""
import argparse
import http.cookiejar
import json
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid

ORIGIN = 'https://3.131.225.164'


def main():
    parser=argparse.ArgumentParser(description='Private Hyperdata on-demand pair research. Never places orders.')
    sub=parser.add_subparsers(dest='command',required=True)
    start=sub.add_parser('start')
    start.add_argument('--days',type=int,default=180)
    start.add_argument('--fee-bps',type=float,default=4)
    start.add_argument('--slippage-bps',type=float,default=5)
    start.add_argument('--min-coverage',type=float,default=.9)
    start.add_argument('--min-volume',type=float,default=100000)
    start.add_argument('--research-limit',type=int,default=100)
    start.add_argument('--assets',nargs='+')
    for command in ('status','report','cancel'):
        p=sub.add_parser(command)
        p.add_argument('run',nargs='?')
        if command=='report':
            p.add_argument('--all',action='store_true',help='Include every pair (default: frozen candidates only)')
    args=parser.parse_args()
    if getattr(args,'run',None):
        args.run=str(uuid.UUID(args.run))
    ctx=ssl.create_default_context()
    ctx.load_cert_chain('/etc/hyperdata/tailnet-client.crt','/etc/hyperdata/tailnet-client.key')
    opener=urllib.request.build_opener(urllib.request.HTTPSHandler(context=ctx),urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
    def request(path,body=None,csrf=None):
        headers={'Origin':ORIGIN,'Accept':'application/json'}
        if csrf:headers['x-csrf-token']=csrf
        if body is not None:headers['Content-Type']='application/json'
        req=urllib.request.Request(ORIGIN+path,headers=headers,data=json.dumps(body).encode() if body is not None else None)
        with opener.open(req,timeout=30) as response:
            return json.load(response)
    def api(path,body=None,csrf=None):
        return request('/api/owner/rest/v1/'+path,body,csrf)
    if args.command=='start':
        config={k:v for k,v in vars(args).items() if k!='command' and v is not None}
        session=request('/api/owner/session')
        result=api('rpc/start_pair_scan',{'p_config':config},session['csrf'])
        print(json.dumps({'run_id':result,'message':'Queued or existing active run returned; inspect saved config with status.'}));return
    runs=api('pair_scan_runs?'+urllib.parse.urlencode({'select':'*','order':'created_at.desc','limit':'1',**({'id':'eq.'+args.run} if args.run else {})}))
    if not runs:raise ValueError('No saved run found')
    run=runs[0]
    if args.command=='cancel':
        session=request('/api/owner/session')
        result=api('rpc/cancel_pair_scan',{'p_run':run['id']},session['csrf'])
        print(json.dumps({'run_id':run['id'],'cancel_requested':result}));return
    if args.command=='status':
        print(json.dumps(run,indent=2));return
    results=[]
    for offset in range(0,125000,200):
        query={'run_id':'eq.'+run['id'],'select':'*','order':'asset_a,asset_b','offset':offset,'limit':200}
        if not args.all:query['metrics->>frozen_rank']='not.is.null'
        batch=api('pair_scan_results?'+urllib.parse.urlencode(query))
        results.extend(batch)
        if len(batch)<200:break
    print(json.dumps({'run':run,'results':results},indent=2))


if __name__=='__main__':
    try:main()
    except (ValueError,urllib.error.URLError) as error:
        print(str(error),file=sys.stderr);sys.exit(1)
