import sys,unittest
from pathlib import Path
from decimal import Decimal as D
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'runtime'))
from screener_tradfi import build_profiles,replay,week_start
from screener_engine import DAY
NOW=1796428800000
M={'xyz:NVDA':{'tradfi':True,'collateral_token':0},'xyz:BTC':{'tradfi':False,'collateral_token':0},'cash:TEST':{'tradfi':True,'collateral_token':268}}
def fill(at,start,size,side,pnl='0',fee='1',coin='xyz:NVDA'):
 return {'time':at,'startPosition':str(start),'sz':str(size),'side':side,'closedPnl':str(pnl),'fee':str(fee),'feeToken':'USDC','coin':coin,'px':'100'}
def metric(**kw):
 d={'computed_ms':NOW,'snapshot_start_ms':NOW,'snapshot_end_ms':NOW,'actual_gross_deposits':1000,'actual_peak_net_deposits':1000,'positions':[]};d.update(kw)
 return {'address':'0x'+'a'*40,'verified':True,'is_market_maker':False,'detail':d}
def profile(fs,fu=(),m=None,**cov):
 c={'fills_complete':True,'fills_from_ms':0,'funding_complete':True,'funding_start_ms':0,'funding_end_ms':NOW};c.update(cov)
 return next(p for p in build_profiles(m or metric(),fs,list(fu),M,c) if p['days']==90)
class Tradfi(unittest.TestCase):
 def test_crypto_excluded_and_fees_funding_included(self):
  fs=[fill(NOW-2*DAY,0,1,'B'),fill(NOW-DAY,1,1,'A',100),fill(NOW-1,0,1,'B',9999,coin='xyz:BTC')]
  fu=[{'time':NOW-DAY,'delta':{'coin':'xyz:NVDA','usdc':'-3'}},{'time':NOW-DAY,'delta':{'coin':'xyz:BTC','usdc':'999'}}]
  p=profile(fs,fu);self.assertEqual(p['net_pnl'],95);self.assertEqual(p['return_on_cash'],.095);self.assertEqual(p['closed_trades'],1);self.assertEqual(p['funding'],-3)
 def test_deposit_floor_not_invented(self):
  p=profile([fill(NOW-1,0,1,'B')],m=metric(actual_gross_deposits=0));self.assertIsNone(p['return_on_cash']);self.assertEqual(p['gross_deposits'],0)
 def test_partial_closes_one_episode(self):
  fs=[fill(1,0,10,'B',fee=10),fill(2,10,4,'A',40,4),fill(3,6,6,'A',60,6)]
  ts,inc=replay(fs);self.assertEqual(len(ts),1);self.assertEqual(ts[0]['net_fees_pnl'],80);self.assertFalse(inc)
 def test_reversal_fee_allocation(self):
  ts,inc=replay([fill(1,0,10,'B',fee=10),fill(2,10,15,'A',100,15),fill(3,-5,5,'B',50,5)])
  self.assertEqual([t['net_fees_pnl'] for t in ts],[80,40]);self.assertEqual(sum(t['fees'] for t in ts),30);self.assertFalse(inc)
 def test_same_ms_chain_with_known_start(self):
  ts,inc=replay([fill(1,0,10,'B'),fill(2,6,6,'A',60),fill(2,10,4,'A',40)])
  self.assertEqual(len(ts),1);self.assertEqual(ts[0]['net_fees_pnl'],97);self.assertFalse(inc)
 def test_ambiguous_same_ms_never_invented(self):
  ts,inc=replay([fill(1,0,1,'B'),fill(1,1,1,'A',100)])
  self.assertEqual(ts,[]);self.assertTrue(inc)
 def test_unknown_start_not_completed_trade(self):
  p=profile([fill(NOW-1,10,10,'A',100)]);self.assertEqual(p['closed_trades'],0);self.assertFalse(p['trade_history_complete']);self.assertEqual(p['net_pnl'],99)
 def test_recent_window_can_be_complete_despite_missing_lifetime(self):
  p=profile([fill(NOW-DAY,0,1,'B')],fills_from_ms=NOW-100*DAY)
  self.assertTrue(p['history_complete']);self.assertEqual(p['net_pnl'],-1)
 def test_incomplete_selected_window_withholds_net_return(self):
  p=profile([fill(NOW-DAY,0,1,'B')],fills_from_ms=NOW-60*DAY)
  self.assertFalse(p['history_complete']);self.assertIsNone(p['net_pnl']);self.assertIsNone(p['return_on_cash']);self.assertEqual(p['observed_pnl'],-1)
 def test_missing_funding_withholds_net(self):
  p=profile([fill(NOW-DAY,0,1,'B')],funding_complete=False)
  self.assertIsNone(p['net_pnl']);self.assertIsNone(p['funding']);self.assertIn('funding_backfill_pending',p['reasons'])
 def test_non_usdc_costs_withheld(self):
  p=profile([fill(NOW-DAY,0,1,'B',coin='cash:TEST')]);self.assertIsNone(p['net_pnl']);self.assertIn('historical_cost_conversion_unavailable',p['reasons'])
 def test_week_boundary_and_partial_week(self):
  current=week_start(NOW);previous=current-7*DAY
  fs=[fill(previous+DAY,0,1,'B'),fill(previous+2*DAY,1,1,'A',100),fill(current+1,0,1,'B')]
  p=profile(fs);self.assertEqual(p['active_weeks'],1);self.assertEqual(p['profitable_weeks'],1);self.assertEqual(p['positive_week_rate'],1);self.assertEqual(p['observed_active_weeks'],2)
 def test_drawdown_and_biggest_winner(self):
  fs=[fill(NOW-6*DAY,0,1,'B'),fill(NOW-5*DAY,1,1,'A',100),fill(NOW-4*DAY,0,1,'B'),fill(NOW-3*DAY,1,1,'A',-50)]
  p=profile(fs);self.assertEqual(p['net_pnl'],46);self.assertEqual(p['realized_drawdown'],52);self.assertEqual(p['biggest_win'],98);self.assertEqual(p['profit_without_biggest'],-52);self.assertEqual(p['profit_factor'],98/52)
 def test_open_losses_not_hidden_by_other_gains(self):
  ps=[{'coin':'xyz:NVDA','unrealizedPnl':'-100','szi':'1'},{'coin':'xyz:NVDA','unrealizedPnl':'200','szi':'-2'}]
  p=profile([],m=metric(positions=ps));self.assertEqual(p['open_pnl'],100);self.assertEqual(p['open_losses'],-100);self.assertTrue(p['has_tradfi'])
 def test_entry_fee_before_window_not_double_counted(self):
  fs=[fill(NOW-100*DAY,0,1,'B',fee=10),fill(NOW-DAY,1,1,'A',100,5)]
  p=profile(fs);self.assertEqual(p['net_pnl'],95);self.assertEqual(p['trades'][0]['net_fees_pnl'],85)
 def test_unfinished_winner_counts_in_concentration(self):
  fs=[fill(NOW-6*DAY,0,10,'B'),fill(NOW-5*DAY,10,5,'A',1000),fill(NOW-4*DAY,5,5,'A',10),fill(NOW-3*DAY,0,10,'B'),fill(NOW-2*DAY,10,5,'A',2000)]
  p=profile(fs);self.assertEqual(p['closed_trades'],1);self.assertEqual(p['biggest_win'],1998);self.assertGreater(p['biggest_win_share'],.6)
 def test_no_loss_pf_not_infinity(self):
  p=profile([fill(NOW-2*DAY,0,1,'B'),fill(NOW-DAY,1,1,'A',100)]);self.assertIsNone(p['profit_factor']);self.assertTrue(p['no_losing_closes'])
 def test_profile_asof_history_cutoff_not_later_snapshot(self):
  p=profile([fill(NOW+1,0,1,'B')],m=metric(computed_ms=NOW+10000));self.assertEqual(p['net_pnl'],0);self.assertFalse(p['has_tradfi']);self.assertEqual(p['end_ms'],NOW)
 def test_unknown_market_blocks_attribution(self):
  p=profile([fill(NOW-1,0,1,'B',coin='new:UNKNOWN')]);self.assertFalse(p['history_complete'])
if __name__=='__main__':unittest.main()
