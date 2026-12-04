"""One read-only Hyperliquid REST admission queue for this server. Unix socket only."""
from collections import deque, Counter
import http.client
import ipaddress
import hashlib
from pathlib import Path
import http.server
import json
import logging
import math
import os
import socket
import socketserver
import threading
import time
import requests

CODE_SHA=hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
SOCKET='/run/hyperdata-hl/budget.sock'
SMALL={'l2Book','allMids','clearinghouseState','orderStatus','spotClearinghouseState','exchangeStatus'}
ITEMS={'recentTrades':2000,'historicalOrders':2000,'userFills':2000,'userFillsByTime':2000,'fundingHistory':500,'userFunding':500,'userNonFundingLedgerUpdates':500,'nonUserFundingUpdates':500,'twapHistory':500,'userTwapSliceFills':2000,'userTwapSliceFillsByTime':2000,'delegatorHistory':500,'delegatorRewards':500,'validatorStats':500}
ALLOWED=SMALL | set(ITEMS) | {'perpDexs','meta','allPerpMetas','metaAndAssetCtxs','spotMeta','spotMetaAndAssetCtxs','perpConciseAnnotations','portfolio','userRole','userAbstraction','borrowLendUserState','allBorrowLendReserveStates','userVaultEquities','subAccounts','candleSnapshot','webData3','userDexAbstraction'}

def weight(body, result=None):
    kind=body.get('type')
    base=2 if kind in SMALL else 60 if kind=='userRole' else 20
    if kind=='candleSnapshot':
        base+=math.ceil((len(result) if isinstance(result,list) else 5000)/60)
    elif kind in ITEMS:
        base+=math.ceil((len(result) if isinstance(result,list) else ITEMS[kind])/20)
    return base


class Budget:
    def __init__(self,clock=time.monotonic):
        self.clock=clock;self.events=deque();self.cv=threading.Condition();self.waiting={'urgent':0,'normal':0,'research':0};self.pause=0
        self.count=0;self.limited=0;self.errors=0;self.by_kind=Counter();self.by_lane=Counter()
    def research_ceiling(self,urgent,normal):
        # Borrow idle capacity while retaining 200 ordinary weight and the urgent reserve.
        return 200 if self.waiting['normal'] else max(200,min(500,800-urgent-max(200,normal)))
    def acquire(self,amount,lane,timeout=170):
        deadline=self.clock()+timeout
        with self.cv:
            self.waiting[lane]+=1
            try:
                while True:
                    now=self.clock()
                    while self.events and self.events[0][0]<=now-60:self.events.popleft()
                    used=sum(e[1] for e in self.events)
                    research=sum(e[1] for e in self.events if e[2]=='research')
                    normal=sum(e[1] for e in self.events if e[2]=='normal')
                    urgent=sum(e[1] for e in self.events if e[2]=='urgent')
                    limit=900 if lane=='urgent' else 800
                    priority=lane=='urgent' or not self.waiting['urgent']
                    if now>=self.pause and priority and used+amount<=limit and (lane!='research' or research+amount<=self.research_ceiling(urgent,normal)) and (lane!='normal' or normal+amount<=600):
                        event=[now,amount,lane];self.events.append(event);self.count+=1;return event
                    if now>=deadline:raise TimeoutError('Shared Hyperliquid budget busy')
                    self.cv.wait(min(1,deadline-now))
            finally:self.waiting[lane]-=1
    def settle(self,event,amount,status):
        with self.cv:
            event[1]=amount
            if status==429:
                self.limited+=1;self.pause=max(self.pause,self.clock()+65)
            if status>=500:self.errors+=1
            self.cv.notify_all()
    def status(self):
        with self.cv:
            now=self.clock()
            lanes={lane:sum(e[1] for e in self.events if e[0]>now-60 and e[2]==lane) for lane in self.waiting}
            return {'code_sha':CODE_SHA,'requests':self.count,'upstream_429':self.limited,'upstream_5xx':self.errors,'weight_last_minute':sum(lanes.values()),'waiting':dict(self.waiting),'research_limit':500,'research_current_ceiling':self.research_ceiling(lanes['urgent'],lanes['normal']),'research_guaranteed_ceiling':200,'global_limit':900,'source_ip':os.getenv('HYPERDATA_HL_SOURCE_IP'),'weight_by_lane':lanes,'requests_by_kind':dict(self.by_kind),'requests_by_lane':dict(self.by_lane)}

BUDGET=Budget()
class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version='HTTP/1.0'
    def log_message(self,*args):pass
    def output(self,status,value):
        data=json.dumps(value,separators=(',',':')).encode()
        try:
            self.send_response(status);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(data)));self.end_headers();self.wfile.write(data)
        except (BrokenPipeError,ConnectionResetError):pass
    def do_GET(self):
        self.output(200,BUDGET.status()) if self.path=='/health' else self.output(404,{'error':'Unavailable'})
    def do_POST(self):
        event=None
        try:
            length=int(self.headers.get('Content-Length','0'))
            if self.path!='/info' or not 0<length<=65536:
                return self.output(400,{'error':'Invalid request'})
            body=json.loads(self.rfile.read(length))
            if not isinstance(body,dict) or body.get('type') not in ALLOWED or body.get('dex')=='*':
                return self.output(400,{'error':'Read-only documented info requests only'})
            lane=self.headers.get('X-Hyperdata-Priority','normal')
            if lane not in BUDGET.waiting:lane='normal'
            event=BUDGET.acquire(weight(body),lane)
            with BUDGET.cv:BUDGET.by_kind[body['type']]+=1;BUDGET.by_lane[lane]+=1
            source=os.environ.get('HYPERDATA_HL_SOURCE_IP')
            with requests.Session() as session:
                session.trust_env=False
                if source:
                    ipaddress.IPv4Address(source)
                    class SourceAdapter(requests.adapters.HTTPAdapter):
                        def init_poolmanager(self,*args,**kwargs):
                            kwargs['source_address']=(source,0)
                            return super().init_poolmanager(*args,**kwargs)
                    session.mount('https://',SourceAdapter())
                response=session.post('https://api.hyperliquid.xyz/info',json=body,timeout=(5,25))
            try:data=response.json()
            except ValueError:data={'error':'Hyperliquid returned non-JSON response'}
            BUDGET.settle(event,weight(body,data),response.status_code);event=None
            if response.status_code!=200:logging.warning('Public info HTTP %s kind=%s lane=%s',response.status_code,body['type'],lane)
            self.output(response.status_code,data)
        except TimeoutError:self.output(503,{'error':'Shared budget busy; retry later'})
        except Exception as exc:
            logging.warning('Read-only relay failed: %s',type(exc).__name__);self.output(502,{'error':'Public info request failed'})
        finally:
            if event is not None:BUDGET.settle(event,event[1],502)

class Server(socketserver.ThreadingMixIn,socketserver.UnixStreamServer):
    daemon_threads=True;request_queue_size=64

class UnixConnection(http.client.HTTPConnection):
    def __init__(self,path=SOCKET,timeout=185):super().__init__('local-hl',timeout=timeout);self.path=path
    def connect(self):
        self.sock=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM);self.sock.settimeout(self.timeout);self.sock.connect(self.path)

def request(body,lane='research',path=SOCKET):
    conn=UnixConnection(path)
    try:
        conn.request('POST','/info',json.dumps(body),{'Content-Type':'application/json','X-Hyperdata-Priority':lane})
        response=conn.getresponse();return response.status,json.loads(response.read())
    finally:conn.close()

if __name__=='__main__':
    logging.basicConfig(level=logging.INFO)
    # Preserve headroom for requests issued before a relay restart. Urgent reads retain 100 weight.
    BUDGET.events.append([time.monotonic(),800,'normal'])
    try:os.unlink(SOCKET)
    except FileNotFoundError:pass
    with Server(SOCKET,Handler) as server:
        os.chmod(SOCKET,0o660)
        server.serve_forever()
