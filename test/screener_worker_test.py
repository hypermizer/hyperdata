import contextlib,sys,unittest
from pathlib import Path
from unittest.mock import patch,Mock
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'runtime'))
import screener_worker as w

class Result:
 def __init__(self,value=None):self.value=value
 def fetchone(self):return self.value
class DB:
 def __init__(self):self.keys=set();self.cursor=0
 def transaction(self):return contextlib.nullcontext()
 def execute(self,sql,p=()):
  if sql.startswith('insert into screener_evidence_epoch'):return Result({'token':'00000000-0000-0000-0000-000000000001'})
  if sql.startswith('insert into screener_ledger') or sql.startswith('insert into screener_fills'):
   key=p[1];new=key not in self.keys;self.keys.add(key);return Result({'key':key} if new else None)
  if sql.startswith('update screener_wallets'):self.cursor=max(self.cursor,p[0])
  return Result()

def e(t,i):return {'time':t,'hash':str(i),'delta':{'type':'deposit','usdc':'100'}}
class Worker(unittest.TestCase):
 def test_funding_pagination_preserves_boundary_events_and_progress(self):
  db=DB();first=[e(i,i) for i in range(1,501)];second=[e(500,500),e(500,501),e(501,502)]
  for row in first+second:row['delta']={'type':'funding','coin':'xyz:NVDA','usdc':'-1'}
  calls=[]
  def api(body):calls.append(body.copy());return first if len(calls)==1 else second
  capture={}
  with patch.object(w,'api',api):done,n,flags=w.pages(db,'0x'+'a'*40,'userFunding',0,1000,capture=capture)
  self.assertTrue(done);self.assertEqual(n,502);self.assertEqual(len(db.keys),502);self.assertEqual(calls[1]['startTime'],500);self.assertEqual(capture['first_ms'],1);self.assertEqual(flags,[])
 def test_ledger_overlap_preserves_all_boundary_events(self):
  db=DB();first=[e(i,i) for i in range(1,500)]+[e(500,500)]
  second=[e(500,500),e(500,501),e(501,502)]
  calls=[]
  def api(body):calls.append(body.copy());return first if len(calls)==1 else second
  with patch.object(w,'api',api):done,n,flags=w.pages(db,'0x'+'a'*40,'userNonFundingLedgerUpdates',0,1000)
  self.assertTrue(done);self.assertEqual(n,502);self.assertEqual(len(db.keys),502);self.assertEqual(calls[1]['startTime'],500);self.assertEqual(flags,[])
 def test_saturated_timestamp_never_skipped(self):
  db=DB();rows=[e(500,i) for i in range(500)];calls=[]
  def api(body):calls.append(body.copy());return rows
  with patch.object(w,'api',api):done,n,flags=w.pages(db,'0x'+'a'*40,'userNonFundingLedgerUpdates',0,1000)
  self.assertFalse(done);self.assertIn('saturated_history_timestamp',flags);self.assertEqual([c['startTime'] for c in calls],[0,500]);self.assertEqual(len(db.keys),500)
 def test_storage_settings_remain_bounded_with_primary_data_headroom(self):
  with patch.dict(w.os.environ,{'SCREENER_STORAGE_GIB':'8','SCREENER_MIN_FREE_GIB':'12'}):self.assertEqual(w.storage_limits(),(8*1024**3,12*1024**3))
  with patch.dict(w.os.environ,{'SCREENER_STORAGE_GIB':'999','SCREENER_MIN_FREE_GIB':'0'}):self.assertEqual(w.storage_limits(),(16*1024**3,5*1024**3))
 def test_parallel_account_reads_are_bounded(self):
  import threading,time
  lock=threading.Lock();active=0;peak=0
  def api(body):
   nonlocal active,peak
   with lock:active+=1;peak=max(peak,active)
   time.sleep(.01)
   with lock:active-=1
   return body['dex']
  with patch.object(w,'api',api):r=w.parallel_info({str(i):{'type':'clearinghouseState','dex':str(i)} for i in range(12)})
  self.assertEqual(r,{str(i):str(i) for i in range(12)});self.assertGreater(peak,1);self.assertLessEqual(peak,4)
 def test_retry_429_and_5xx_then_success(self):
  stop=Mock();stop.is_set.return_value=False;stop.wait.return_value=False
  with patch.object(w,'public_request',side_effect=[(429,{}),(503,{}),(200,{'ok':True})]) as request,patch.object(w,'STOP',stop),patch.object(w.random,'uniform',return_value=0):
   self.assertEqual(w.api({'type':'portfolio'}),{'ok':True});self.assertEqual(request.call_count,3);self.assertEqual([c.args[0] for c in stop.wait.call_args_list],[10,20])
 def test_bad_requests_not_retried(self):
  with patch.object(w,'public_request',return_value=(422,{})) as request:
   with self.assertRaises(ValueError):w.api({'type':'portfolio'})
   self.assertEqual(request.call_count,1)
 def test_persistent_outage_is_bounded(self):
  stop=Mock();stop.is_set.return_value=False;stop.wait.return_value=False
  with patch.object(w,'public_request',return_value=(503,{})) as request,patch.object(w,'STOP',stop),patch.object(w.random,'uniform',return_value=0):
   with self.assertRaises(RuntimeError):w.api({'type':'portfolio'})
   self.assertEqual(request.call_count,6)
if __name__=='__main__':unittest.main()
