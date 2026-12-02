import sys
import unittest
from unittest.mock import Mock
import threading
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'runtime'))
from pair_scan_engine import (HOUR, by_adjust, classify, confirm, digest, fit_model, grid_prices,
    parse_candles, parse_funding, regression, returns, screen, simulate)
from pair_scan_worker import Job, Interrupted


class PairScanTest(unittest.TestCase):
    def test_rate_limit_backoff_and_book_response_share_request_budget(self):
        job=Job.__new__(Job)
        job.cancel=threading.Event();job.progress={'phase':'test'};job.rate=300;job.next_request=time.monotonic()
        job.wait=Mock();job.session=Mock()
        limited=Mock(status_code=429,headers={'Retry-After':'0'})
        success=Mock(status_code=200);success.json.return_value={'coin':'xyz:A','levels':[]}
        job.session.post.side_effect=[limited,success]
        data=job.request({'type':'l2Book','coin':'xyz:A'})
        self.assertEqual(data['coin'],'xyz:A')
        self.assertEqual(job.session.post.call_count,2)
        self.assertGreater(job.wait.call_args_list[1].args[0],59)
        self.assertGreater(job.next_request-time.monotonic(),.3)

    def test_cancel_prevents_another_public_request(self):
        job=Job.__new__(Job);job.cancel=threading.Event();job.cancel.set();job.next_request=time.monotonic();job.wait=Mock();job.session=Mock()
        with self.assertRaises(Interrupted):job.request({'type':'perpConciseAnnotations'})
        job.session.post.assert_not_called()

    def test_exact_regression_both_directions_and_constant_series(self):
        b = np.arange(-20, 21) / 1000
        a = 2 * b + .001
        fit = regression(a, b)
        self.assertAlmostEqual(fit['beta'], 2)
        self.assertAlmostEqual(fit['intercept'], .001)
        self.assertAlmostEqual(fit['correlation'], 1)
        self.assertAlmostEqual(regression(b, a)['beta'], .5)
        self.assertIsNone(regression(a, np.ones(len(a)))['beta'])
        self.assertIsNone(regression(a[:9], b[:9])['beta'])

    def test_gaps_never_become_hourly_returns(self):
        a = np.array([100, 110, np.nan, 150, 165.])
        b = np.array([200, 220, 242, 300, 330.])
        ra, rb = returns(a, b)
        np.testing.assert_allclose(ra, [.1, .1])
        np.testing.assert_allclose(rb, [.1, .1])

    def test_candles_require_real_completed_matching_positive_trades(self):
        row = dict(t=0, T=HOUR-1, o='100', h='110', l='90', c='105', v='1', n=2, s='xyz:A', i='1h')
        for delta in ({'n': 0}, {'s': 'xyz:B'}, {'i': '5m'}, {'T': HOUR}, {'c': 'NaN'}, {'h': '99'}):
            self.assertEqual(parse_candles([{**row, **delta}], 'xyz:A', 0, HOUR), [])
        self.assertEqual(len(parse_candles([row], 'xyz:A', 0, HOUR)), 1)
        self.assertEqual(parse_candles([row], 'xyz:A', 0, HOUR-1), [])
        self.assertTrue(np.isnan(grid_prices([], 0, HOUR)[0]))

    def test_family_adjustment_accounts_for_untested_pairs(self):
        self.assertGreater(by_adjust([.001], 14535)[0], .99)
        vals = by_adjust([.02, .00001, .3], 100)
        self.assertLess(vals[1], vals[0])
        self.assertTrue(all(0 <= x <= 1 for x in vals))

    def test_same_underlying_and_special_instruments_are_distinct(self):
        self.assertEqual(classify('io:NVDA', 'xyz:NVDA', {})['kind'], 'cross_venue_basis')
        self.assertEqual(classify('xyz:NVDA', 'xyz:AMD', {})['kind'], 'same_sector')
        self.assertIn('daily_reset_or_leveraged_product', classify('xyz:SOXL', 'xyz:NVDA', {})['flags'])

    def test_actual_fixed_quantity_pnl_next_close_and_costs(self):
        # Signal z=2.1 at t0, short A/long B at t1. Each leg $50.
        model = dict(hedge=1., intercept=0., mean=0., sigma=.1)
        a = np.array([np.exp(.21)*100, 120., 108., 108.])
        b = np.ones(4)*100
        t = np.arange(1, 5)*HOUR
        r = simulate(a,b,t,model,'mean_reversion',2.,0,0)
        self.assertEqual(r['trades'], 1)
        self.assertEqual(r['trade_log'][0]['entry_ms'], 2*HOUR)
        self.assertAlmostEqual(r['net_pnl_per_100_gross'], 5.)
        charged = simulate(a,b,t,model,'mean_reversion',2.,4,6)
        self.assertAlmostEqual(charged['costs'], .1+.095)
        self.assertAlmostEqual(charged['net_pnl_per_100_gross'], 5-.195)

    def test_funding_missing_is_not_assumed_zero(self):
        model = dict(hedge=1., intercept=0., mean=0., sigma=.1)
        a=np.array([np.exp(.21)*100,120.,108.,108.]); b=np.ones(4)*100; t=np.arange(1,5)*HOUR
        missing=simulate(a,b,t,model,'mean_reversion',2,0,0)
        self.assertFalse(missing['funding_complete'])
        funding={'a':{3*HOUR:.001,4*HOUR:.001},'b':{3*HOUR:0,4*HOUR:0}}
        r=simulate(a,b,t,model,'mean_reversion',2,0,0,funding)
        self.assertTrue(r['funding_complete'])
        self.assertAlmostEqual(r['funding_pnl'], .09)
        self.assertAlmostEqual(r['net_pnl_per_100_gross'],5.09)

    def test_funding_millisecond_settlements_preserve_actual_time(self):
        data=[{'coin':'xyz:A','time':HOUR+55,'fundingRate':'.001'},
              {'coin':'xyz:A','time':2*HOUR,'fundingRate':'-.001'},
              {'coin':'xyz:B','time':3*HOUR+20,'fundingRate':'.001'},
              {'coin':'xyz:A','time':3*HOUR+120000,'fundingRate':'.001'}]
        parsed=parse_funding(data,'xyz:A',HOUR,3*HOUR)
        self.assertEqual(len(parsed),2)
        self.assertEqual(parsed[0]['time'],HOUR+55)
        self.assertEqual(parsed[0]['nominal_time'],HOUR)

    def test_missing_final_close_does_not_fake_liquidation(self):
        model=dict(hedge=1.,intercept=0.,mean=0.,sigma=.1)
        r=simulate(np.array([124.,120.,119.,np.nan]),np.ones(4)*100,np.arange(4)*HOUR,model,'mean_reversion',2,0,0)
        self.assertTrue(r['open_position_at_end'])

    def test_cointegrated_synthetic_series_and_frozen_selection(self):
        rng=np.random.default_rng(12)
        n=30*24
        b=100*np.exp(np.cumsum(rng.normal(0,.003,n)))
        a=2*b*np.exp(rng.normal(0,.002,n))
        model=fit_model(a,b)
        self.assertTrue(model['eligible'])
        self.assertLess(model['raw_p'], .01)
        config={'days':30,'min_coverage':.9,'research_limit':2,'fee_bps':4,'slippage_bps':5,'min_volume':0}
        def candles(x):
            return [[i*HOUR,(i+1)*HOUR-1,float(p),float(p),float(p),float(p),1,1] for i,p in enumerate(x)]
        inp={'xyz:A':candles(a),'xyz:B':candles(b),'xyz:C':candles(b[::-1])}
        original=screen(list(inp),inp,config,0,n*HOUR,{})
        changed={k:[r[:] for r in v] for k,v in inp.items()}
        for r in changed['xyz:A'][int(n*.8):]:
            r[5]*=100
        altered=screen(list(inp),changed,config,0,n*HOUR,{})
        self.assertEqual([(r['asset_a'],r['asset_b'],r['score']) for r in original[1]],[(r['asset_a'],r['asset_b'],r['score']) for r in altered[1]])
        self.assertEqual([r['metrics'].get('frozen_template') for r in original[1]],[r['metrics'].get('frozen_template') for r in altered[1]])
        self.assertEqual(digest({'a':1,'b':2}),digest({'b':2,'a':1}))


if __name__=='__main__':
    unittest.main()
