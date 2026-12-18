import importlib.util
from pathlib import Path
import unittest

spec=importlib.util.spec_from_file_location('independent_import',Path(__file__).parents[2]/'scripts/import-independent-marks.py')
module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)

class IndependentMarkTests(unittest.TestCase):
    def good(self):return {'start':1000,'end':3000,'response':{'truncated':False,'columns':[{'name':'market'},{'name':'samples'}],'rows':[['xyz:AAPL-PERP',[[2000,352.42]]]]}}
    def test_preserves_exact_venue_time_and_mark(self):
        self.assertEqual(module.parse_receipt(self.good(),{'xyz:AAPL'},4000),{'xyz:AAPL':[{'time':2000,'price':'352.42'}]})
        with self.assertRaises(ValueError):module.parse_receipt(self.good(),{'io:AAPL'},4000)
    def test_rejects_truncation_unknown_schema_and_oracle_values(self):
        for change in ({'truncated':True},{'columns':[{'name':'market'},{'name':'oracle_price'}]}):
            data=self.good();data['response'].update(change)
            with self.assertRaises(ValueError):module.parse_receipt(data,{'xyz:AAPL'},4000)
    def test_rejects_future_out_of_range_and_nonfinite_prices(self):
        for point in ([4000,1],[999,1],[2000,0],[2000,-1],[2000,float('nan')],[2000,float('inf')]):
            data=self.good();data['response']['rows'][0][1]=[point]
            with self.assertRaises(ValueError):module.parse_receipt(data,{'xyz:AAPL'},4000)
    def test_rejects_conflicting_or_unknown_markets(self):
        data=self.good();data['response']['rows'][0][1].append([2000,123])
        with self.assertRaises(ValueError):module.parse_receipt(data,{'xyz:AAPL'},4000)
        data=self.good();data['response']['rows'][0][0]='AAPL'
        with self.assertRaises(ValueError):module.parse_receipt(data,{'xyz:AAPL'},4000)

class TickArchiveTests(unittest.TestCase):
    def good(self):
        return {'start':1000,'end':3000,'files':[{'asset':'xyz:AAPL','start':1000,'end':3000,'sha256':'a'*64,'key':'hyperliquid_futures/2026-12-09/11/XYZ:AAPL_mark_price.parquet'}],
                'rows':[['xyz:AAPL',[[2000,'352.420001']]]]}
    def test_exact_decimal_and_venue_preserved(self):
        self.assertEqual(module.parse_tick_receipt(self.good(),{'xyz:AAPL'},4000),{'xyz:AAPL':[{'time':2000,'price':'352.420001'}]})
        with self.assertRaises(ValueError):module.parse_tick_receipt(self.good(),{'para:AAPL'},4000)
    def test_tick_requires_matching_mark_file_provenance(self):
        for update in ({'sha256':'not-a-hash'},{'key':'AAPL_ticker.parquet'},{'asset':'para:AAPL'}):
            x=self.good();x['files'][0].update(update)
            with self.assertRaises(ValueError):module.parse_tick_receipt(x,{'xyz:AAPL'},4000)
    def test_tick_rejects_nonfinite_and_out_of_bounds_data(self):
        for point in ([2000,'NaN'],[2000,'Infinity'],[2000,'0'],[4001,'12'],[999,'12']):
            x=self.good();x['rows'][0][1]=[point]
            with self.assertRaises(ValueError):module.parse_tick_receipt(x,{'xyz:AAPL'},4000)

if __name__=='__main__':unittest.main()
