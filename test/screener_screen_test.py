import sys,unittest
from pathlib import Path
from decimal import Decimal as D
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'runtime'))
from screener_screen import summarize_sample
from hl_budget import Budget
from screener_tradfi import build_profiles
from screener_tradfi_test import metric,fill,M,NOW,DAY
class FirstPass(unittest.TestCase):
 def test_crypto_profit_not_tradfi_signal(self):
  p=summarize_sample([fill(NOW-1,1,1,'A',1000,coin='xyz:BTC')],M,NOW,90)
  self.assertFalse(p['has_tradfi']);self.assertFalse(p['eligible']);self.assertNotIn('return_on_cash',p)
 def test_positive_sample_is_hint_not_verified_return(self):
  fs=[fill(NOW-i*DAY,1,1,'A',10) for i in range(1,5)]
  p=summarize_sample(fs,M,NOW,90);self.assertTrue(p['eligible']);self.assertEqual(p['observed_pnl'],36);self.assertEqual(p['closing_fills'],4);self.assertNotIn('net_pnl',p);self.assertNotIn('gross_deposits',p)
 def test_fees_can_remove_positive_signal(self):
  p=summarize_sample([fill(NOW-i*DAY,1,1,'A',1,2) for i in range(1,5)],M,NOW,90)
  self.assertFalse(p['eligible']);self.assertEqual(p['observed_pnl'],-4)
 def test_unpriced_costs_do_not_produce_signal(self):
  fs=[fill(NOW-i*DAY,1,1,'A',100,coin='cash:TEST') for i in range(1,5)]
  p=summarize_sample(fs,M,NOW,90);self.assertFalse(p['eligible']);self.assertIsNone(p['observed_pnl'])
 def test_future_and_old_fills_excluded_from_period(self):
  p=summarize_sample([fill(NOW+1,1,1,'A',1000),fill(NOW-91*DAY,1,1,'A',1000)],M,NOW,90)
  self.assertEqual(p['observed_pnl'],0);self.assertFalse(p['has_tradfi'])
 def test_cap_boundary_never_fakes_full_period(self):
  fs=[fill(NOW-90*DAY,1,1,'A',1) for _ in range(2000)]
  self.assertFalse(summarize_sample(fs,M,NOW,90)['period_covered'])
  fs[0]['time']-=1;self.assertTrue(summarize_sample(fs,M,NOW,90)['period_covered'])
 def test_funding_windows_keep_short_window_verified(self):
  coverage={'fills_complete':True,'fills_from_ms':0,'funding_complete':False,'funding_ranges':[{'complete':True,'start_ms':NOW-91*DAY,'end_ms':NOW},{'complete':False,'start_ms':NOW-366*DAY,'end_ms':0}]}
  ps={p['days']:p for p in build_profiles(metric(),[],[],M,coverage)}
  self.assertTrue(ps[90]['funding_complete']);self.assertTrue(ps[30]['funding_complete']);self.assertFalse(ps[180]['funding_complete']);self.assertFalse(ps[365]['funding_complete'])
 def test_idle_borrow_keeps_urgent_reserve_and_yields_to_ordinary(self):
  b=Budget();b.acquire(500,'research',0);b.acquire(200,'normal',0);b.acquire(200,'urgent',0)
  self.assertEqual(b.status()['weight_last_minute'],900)
  with self.assertRaises(TimeoutError):b.acquire(1,'research',0)
  b=Budget();b.waiting['normal']=1
  with self.assertRaises(TimeoutError):b.acquire(201,'research',0)
  b.acquire(200,'research',0)
if __name__=='__main__':unittest.main()
