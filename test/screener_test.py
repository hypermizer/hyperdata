import sys,unittest
from decimal import Decimal as D
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'runtime'))
from screener_engine import classify,capital,compute,fill_metrics,equity,spot_prices,tradfi,drawdown
from hl_budget import Budget,weight
A='0x'+'a'*40;B='0x'+'b'*40

def event(t,kind,**kw):return {'time':t,'hash':str(t),'delta':{'type':kind,**kw}}
def flow(t,kind,n):return classify(event(t,kind,usdc=str(n)),A)
def fill(t,start,size,side,pnl='0',coin='xyz:NVDA',fee='0'):
 return dict(time=t,startPosition=str(start),sz=str(size),side=side,closedPnl=str(pnl),coin=coin,fee=str(fee),px='100',tid=t,oid=t)
M={'xyz:NVDA':{'tradfi':True},'BTC':{'tradfi':False},'para:TOTAL2':{'tradfi':False}}
class Accounting(unittest.TestCase):
 def test_compounder_withdrawal(self):
  c=capital([flow(1,'deposit',1000),flow(2,'withdraw',50000)])
  self.assertEqual(c['peak_net_deposits'],1000);self.assertEqual(D(50000)-c['net_deposits'],99000);self.assertEqual((D(50000)-c['net_deposits'])/c['peak_net_deposits'],99)
 def test_hidden_reload(self):
  c=capital([flow(1,'deposit',10000),flow(2,'withdraw',1000),flow(3,'deposit',10000)])
  self.assertEqual(c['peak_net_deposits'],19000);self.assertEqual(c['gross_deposits'],20000);self.assertEqual(D(20000)-c['net_deposits'],1000)
 def test_internal_shuffle(self):
  es=[flow(0,'deposit',5000)]+[classify(event(i,'usdClassTransfer',usdc='5000',toPerp=bool(i%2)),A) for i in range(1,21)]
  self.assertEqual(capital(es)['gross_deposits'],5000);self.assertEqual(capital(es)['peak_net_deposits'],5000)
 def test_send(self):
  e=event(1,'send',user=A,destination=A,sourceDex='',destinationDex='xyz',amount='10000',token='USDC')
  self.assertFalse(classify(e,A)['is_external'])
  e['delta']['destination']=B
  self.assertEqual(classify(e,A)['usdc_delta'],-10000);self.assertEqual(classify(e,B)['usdc_delta'],10000)
 def test_priced_non_usdc(self):
  e=event(1,'send',user=B,destination=A,amount='10',token='HYPE:0x1',usdcValue='220')
  self.assertEqual(classify(e,A)['usdc_delta'],220)
  del e['delta']['usdcValue'];self.assertIsNone(classify(e,A)['usdc_delta'])
 def test_subaccount(self):
  e=event(1,'subAccountTransfer',user=A,subAccountUser=B,isDeposit=True,usdc='200')
  self.assertEqual(classify(e,A)['usdc_delta'],-200);self.assertEqual(classify(e,B)['usdc_delta'],200)
 def test_legacy_class_transfer(self):
  self.assertEqual(classify(event(1,'accountClassTransfer',usdc='2037.54',toPerp=False),A)['classification'],'internal_rebalance')
 def test_unknown_not_zero(self):
  self.assertEqual(classify(event(1,'futureEvent'),A)['classification'],'unknown')
  self.assertIsNone(classify(event(1,'futureEvent'),A)['usdc_delta'])
 def test_same_time_identity(self):
  a=event(1,'deposit',usdc='100');b=event(1,'deposit',usdc='200')
  self.assertNotEqual(classify(a,A)['event_key'],classify(b,A)['event_key'])
 def test_tied_peak_conservative(self):
  self.assertEqual(capital([flow(1,'withdraw',500),flow(1,'deposit',500)])['peak_net_deposits'],500)
 def test_floors_do_not_invent_cash(self):
  c=capital([]);self.assertEqual(c['net_deposits'],0);self.assertEqual(c['actual_gross_deposits'],0);self.assertEqual(c['gross_deposits'],100)
 def test_vault(self):self.assertEqual(classify(event(1,'vaultDeposit',usdc='100'),A)['classification'],'vault_activity')
 def test_standard_and_unified(self):
  spot={'balances':[{'token':0,'total':'1000'}]};states={'xyz':{'marginSummary':{'accountValue':'500'},'assetPositions':[{'position':{'unrealizedPnl':'50'}}]}}
  self.assertEqual(equity('disabled',spot,states,{'xyz':0},{0:D(1)})[0],1500)
  self.assertEqual(equity('unifiedAccount',spot,states,{'xyz':0},{0:D(1)})[0],1000)
 def test_no_unpriced_equity(self):
  with self.assertRaises(ValueError):equity('disabled',{'balances':[{'token':8,'total':'100'}]}, {},{}, {0:D(1)})
 def test_spot_conversion(self):
  meta={'tokens':[{'index':0,'name':'USDC'},{'index':1,'name':'USDT'},{'index':2,'name':'HYPE'}],'universe':[{'index':1,'name':'@1','tokens':[1,0]},{'index':2,'name':'@2','tokens':[2,1]}]}
  self.assertEqual(spot_prices(meta,{'@1':'.99','@2':'20'})[2],D('19.8'))
 def test_hip3_not_tradfi(self):
  self.assertFalse(tradfi('para:TOTAL2',{'category':'index'}));self.assertFalse(tradfi('xyz:BTC',{'category':'crypto'}));self.assertTrue(tradfi('para:NET',{'category':'stock'}))
 def test_position_episodes(self):
  fs=[fill(1,0,10,'B'),fill(2,10,4,'A',40),fill(3,6,6,'A',60),fill(4,0,1,'B'),fill(5,1,1,'A',0)]
  r=fill_metrics(fs,M,1000);self.assertEqual(r['closed_trades'],2);self.assertEqual(r['win_rate'],.5);self.assertEqual(r['max_single_profit'],100)
 def test_same_ms_chain(self):
  fs=[fill(1,5,5,'A',10),fill(1,0,10,'B'),fill(1,10,5,'A',10)]
  r=fill_metrics(fs,M,1000);self.assertEqual(r['closed_trades'],1);self.assertFalse(r['episode_history_incomplete'])
 def test_partial_open_episode_is_incomplete(self):
  r=fill_metrics([fill(1,10,2,'B')],M,1000);self.assertTrue(r['episode_history_incomplete']);self.assertEqual(r['closed_trades'],0)
 def test_partial_history_not_fake_trade(self):
  r=fill_metrics([fill(1,10,10,'A',100)],M,1000);self.assertEqual(r['closed_trades'],0);self.assertTrue(r['episode_history_incomplete'])
 def test_crypto_share_and_spot(self):
  r=fill_metrics([fill(1,0,1,'B',coin='BTC'),fill(2,0,1,'B'),fill(3,0,1,'B',coin='para:TOTAL2'),fill(4,0,10,'B',coin='@5')],M,1000)
  self.assertEqual(r['hip3_vol_share'],D(2)/3);self.assertEqual(r['tradfi_vol_share'],D(1)/3)
 def test_no_losers_not_infinite(self):
  r=fill_metrics([fill(1,0,1,'B'),fill(2,1,1,'A',100)],M,1000);self.assertIsNone(r['profit_factor']);self.assertTrue(r['no_losing_closes'])
 def test_withdrawal_not_drawdown(self):
  p={'accountValueHistory':[[1,'1000'],[3,'500']],'pnlHistory':[[1,'0'],[3,'0']]}
  self.assertEqual(drawdown(p,[flow(2,'withdraw',500)])['max_drawdown'],0)
 def test_compute_reconcile(self):
  es=[flow(1,'deposit',1000),flow(2,'withdraw',50000)];p=[['allTime',{'accountValueHistory':[[1,'1000'],[100,'50000']],'pnlHistory':[[1,'0'],[100,'99000']]}]]
  r=compute(A,es,[],{}, {'balances':[{'token':0,'total':'50000'}]},p,'unifiedAccount',{'role':'user'},{},{0:D(1)},M,100,True,False)
  self.assertEqual(r['ropc'],99);self.assertTrue(r['verified']);self.assertEqual(r['detail']['pnl_reconcile_diff'],0)
  r=compute(A,es,[],{}, {'balances':[{'token':0,'total':'60000'}]},p,'unifiedAccount',{'role':'user'},{},{0:D(1)},M,100,True,False)
  self.assertFalse(r['verified'])
class Coverage(unittest.TestCase):
 def test_unknown_capital_withheld(self):
  es=[flow(1,'deposit',1000),classify(event(2,'futureEvent',usdc='9999'),A)]
  r=compute(A,es,[],{}, {'balances':[{'token':0,'total':'1000'}]},[],'unifiedAccount',{'role':'user'},{},{0:D(1)},M,100,True,False)
  self.assertIsNone(r['ropc']);self.assertIsNone(r['pnl_all']);self.assertFalse(r['verified'])
 def test_reported_volume_detects_missing_fills(self):
  es=[flow(1,'deposit',1000)];p=[['allTime',{'accountValueHistory':[[1,'1000'],[100,'1100']],'pnlHistory':[[1,'0'],[100,'100']]}],['perpAllTime',{'vlm':'1000000'}]]
  r=compute(A,es,[fill(2,0,1,'B'),fill(3,1,1,'A',100)],{}, {'balances':[{'token':0,'total':'1100'}]},p,'unifiedAccount',{'role':'user'},{},{0:D(1)},M,100,True,False)
  self.assertTrue(r['detail']['fills_truncated']);self.assertFalse(r['detail']['quality_history_complete']);self.assertFalse(r['compounder'])
 def test_non_usdc_fills_not_added_as_dollars(self):
  markets={**M,'cash:TEST':{'collateral_token':268,'tradfi':True}}
  r=fill_metrics([fill(1,0,1,'B',coin='cash:TEST')],markets,100)
  self.assertIsNone(r['hip3_realized_pnl']);self.assertEqual(r['non_usdc_fill_count'],1)
 def test_portfolio_margin_shared_balance(self):
  self.assertEqual(equity('portfolioMargin',{'balances':[{'token':0,'total':'1000'}]}, {},{}, {0:D(1)})[0],1000)

class Limits(unittest.TestCase):
 def test_weights(self):
  self.assertEqual(weight({'type':'clearinghouseState'}),2);self.assertEqual(weight({'type':'userFillsByTime'}),120);self.assertEqual(weight({'type':'userFillsByTime'},[{}]*21),22)
 def test_shared_capacity_and_priority(self):
  now=[0.];b=Budget(lambda:now[0]);b.acquire(600,'normal')
  b.acquire(200,'research')
  with self.assertRaises(TimeoutError):b.acquire(20,'normal',0)
  b.acquire(100,'urgent')
  with self.assertRaises(TimeoutError):b.acquire(2,'urgent',0)
  now[0]=61;self.assertIsNotNone(b.acquire(20,'research',0))
 def test_actual_response_refund(self):
  b=Budget();e=b.acquire(120,'research');b.settle(e,21,200);self.assertEqual(b.status()['weight_last_minute'],21)
 def test_cooldown(self):
  now=[0.];b=Budget(lambda:now[0]);e=b.acquire(20,'research');b.settle(e,20,429)
  with self.assertRaises(TimeoutError):b.acquire(2,'urgent',0)
 def test_100_wallet_budget_stress(self):
  now=[0.];b=Budget(lambda:now[0]);count=0
  for wallet in range(100):
   for cost in [20,120,20,60,2,2,2,20]:
    while True:
     try:e=b.acquire(cost,'research',0);b.settle(e,cost,200);count+=1;break
     except TimeoutError:now[0]+=1
    self.assertLessEqual(b.status()['weight_last_minute'],900)
  self.assertEqual(count,800);self.assertEqual(b.status()['upstream_429'],0)
if __name__=='__main__':unittest.main()
