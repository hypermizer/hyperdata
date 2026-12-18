#!/usr/bin/env python3
"""Validate provider receipts and import genuine, bounded historical mark gaps."""
import argparse
import hashlib
import json
import math
from decimal import Decimal, InvalidOperation
from pathlib import Path
import re
import subprocess
import time

def parse_receipt(body, allowed, now_ms):
    start,end=body['start'],body['end']
    if type(start) is not int or type(end) is not int or not now_ms-8*86400000<=start<end<=now_ms:
        raise ValueError('Invalid requested historical range')
    response=body['response']
    if response.get('truncated') is not False or [c.get('name') for c in response.get('columns',[])]!=['market','samples']:
        raise ValueError('Require complete, named mark-price query results')
    rows=response.get('rows')
    if not isinstance(rows,list) or not 0<len(rows)<=1000:
        raise ValueError('Invalid provider row count')
    series={}
    for row in rows:
        if not isinstance(row,list) or len(row)!=2 or not isinstance(row[0],str) or not row[0].endswith('-PERP'):
            raise ValueError('Invalid market identity')
        asset=row[0][:-5]
        if asset not in allowed or not re.fullmatch(r'[A-Za-z0-9:._-]{1,100}',asset) or asset in series:
            raise ValueError('Unknown, duplicate, or incorrectly qualified market')
        points=row[1]
        if not isinstance(points,list) or not 0<len(points)<=1000:
            raise ValueError('Invalid mark sample count')
        samples={}
        for point in points:
            if not isinstance(point,list) or len(point)!=2:
                raise ValueError('Invalid mark sample')
            stamp,price=point
            if type(stamp) is not int or not start<=stamp<=end or type(price) not in(int,float) or not math.isfinite(price) or price<=0:
                raise ValueError('Invalid mark timestamp or price')
            if stamp in samples and samples[stamp]!=price:
                raise ValueError('Conflicting mark observations')
            samples[stamp]=price
        series[asset]=[{'time':stamp,'price':str(price)} for stamp,price in sorted(samples.items())]
    return series

def parse_tick_receipt(body, allowed, now_ms):
    start,end=body['start'],body['end']
    if type(start) is not int or type(end) is not int or not now_ms-8*86400000<=start<end<=now_ms:
        raise ValueError('Invalid requested tick range')
    files=body.get('files')
    if not isinstance(files,list) or not files or len(files)>100:
        raise ValueError('Missing tick file provenance')
    valid_files=[]
    for f in files:
        if 'error' in f:continue
        if f.get('asset') not in allowed or not re.fullmatch(r'[a-f0-9]{64}',f.get('sha256','')):
            raise ValueError('Invalid tick file identity or hash')
        if not start<=f['start']<f['end']<=end or not f['key'].endswith('/'+f['asset'].upper()+'_mark_price.parquet'):
            raise ValueError('Invalid tick file range or type')
        valid_files.append(f)
    series={}
    for asset,points in body['rows']:
        if asset not in allowed or asset in series or not 0<len(points)<=10000:
            raise ValueError('Invalid exact-venue tick series')
        samples={}
        for stamp,price in points:
            try:value=Decimal(price)
            except (InvalidOperation,TypeError):raise ValueError('Invalid tick price')
            if type(stamp) is not int or not start<=stamp<=end or not value.is_finite() or value<=0:
                raise ValueError('Invalid tick timestamp or mark')
            if not any(f['asset']==asset and f['start']<=stamp<=f['end'] for f in valid_files):
                raise ValueError('Tick outside verified file')
            if stamp in samples and samples[stamp]!=price:raise ValueError('Conflicting ticks')
            samples[stamp]=price
        series[asset]=[{'time':stamp,'price':str(price)} for stamp,price in sorted(samples.items())]
    return series

def psql(sql):
    return subprocess.run(['sudo','-u','postgres','/usr/lib/postgresql/16/bin/psql','-X','-h','/run/postgresql-hyperdata','-p','5545','-d','hyperdata_core','-At','-v','ON_ERROR_STOP=1'],input=sql,text=True,capture_output=True,check=True).stdout

def quote(value):
    return "'"+value.replace("'","''")+"'"

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('receipts',nargs='+',type=Path)
    parser.add_argument('--apply',action='store_true')
    args=parser.parse_args()
    allowed=set(json.loads(psql('SELECT json_agg(asset) FROM mark_history_assets WHERE active;')))
    operations=[];totals=[]
    now=int(time.time()*1000)
    for path in args.receipts:
        raw=path.read_bytes()
        if len(raw)>8000000:raise ValueError('Receipt too large')
        body=json.loads(raw);provider=body.get('provider','ironflow')
        if provider not in ('ironflow','cryptohftdata'):raise ValueError('Unknown mark provider')
        series=(parse_receipt if provider=='ironflow' else parse_tick_receipt)(body,allowed,now)
        receipt={'sha256':hashlib.sha256(raw).hexdigest(),'assets':len(series),'samples':sum(map(len,series.values())),'credits':body.get('response',{}).get('credits'),'stats':body.get('response',{}).get('stats')}
        receipt['provider']=provider
        if provider=='cryptohftdata':receipt['files']=body['files']
        totals.append(receipt)
        for asset,points in series.items():
            for offset in range(0,len(points),1000):
                operations.append('SELECT import_'+provider+'_mark_observations('+quote(asset)+','+quote(json.dumps(points[offset:offset+1000],allow_nan=False))+"::jsonb);")
        operations.append('INSERT INTO mark_recovery_imports(response_sha256,provider,requested_start,requested_end,assets,samples,receipt) VALUES('+quote(receipt['sha256'])+','+quote(provider)+',to_timestamp('+str(body['start'])+'/1000.0),to_timestamp('+str(body['end'])+'/1000.0),'+str(receipt['assets'])+','+str(receipt['samples'])+','+quote(json.dumps(receipt))+"::jsonb) ON CONFLICT DO NOTHING;")
    if args.apply:
        psql('BEGIN; SET LOCAL lock_timeout=\'5s\';\n'+'\n'.join(operations)+'\nSELECT refresh_mark_reference_coverage(); COMMIT;')
    print(json.dumps({'applied':args.apply,'receipts':totals},indent=2))

if __name__=='__main__':main()
