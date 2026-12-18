#!/usr/bin/env python3
"""Download exact-venue CryptoHFTData marks into an auditable import receipt.

Recovery-only tool; requires pyarrow. Does not write to the database. Import the
receipt with import-independent-marks.py (dry run first). Public downloads are
bounded below the documented 60 requests/minute; HTTP errors are preserved.
"""
import argparse
from datetime import datetime, timezone
from decimal import Decimal
import hashlib
import io
import json
import os
from pathlib import Path
import re
import time
import urllib.error
import urllib.parse
import urllib.request


def main():
    import pyarrow.parquet as parquet

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--asset', action='append', required=True)
    parser.add_argument('--start', required=True, help='UTC ISO timestamp')
    parser.add_argument('--end', required=True, help='UTC ISO timestamp, exclusive')
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    start, end = [int(datetime.fromisoformat(v.replace('Z', '+00:00')).timestamp() * 1000)
                  for v in (args.start, args.end)]
    now = int(time.time() * 1000)
    if not now - 8 * 86400000 <= start < end <= now:
        parser.error('Require a historical window within the last eight days')
    assets = sorted(set(args.asset))
    if any(not re.fullmatch(r'[a-z0-9]+:[A-Za-z0-9._-]{1,60}', a) for a in assets):
        parser.error('Use exact qualified HIP-3 market names')
    hours = range(start // 3600000, (end + 3599999) // 3600000)
    if len(hours) * len(assets) > 48:
        parser.error('At most 48 hourly files per invocation')
    os.umask(0o077)
    directory = args.output.with_suffix('.files')
    directory.mkdir(parents=True, exist_ok=True)
    files, series = [], {}
    for asset in assets:
        points = []
        for hour in hours:
            stamp = hour * 3600000
            at = datetime.fromtimestamp(stamp / 1000, timezone.utc)
            key = f'hyperliquid_futures/{at:%Y-%m-%d/%H}/{asset.upper()}_mark_price.parquet'
            url = 'https://api.cryptohftdata.com/v1/download?' + urllib.parse.urlencode({'file': key})
            try:
                with urllib.request.urlopen(url, timeout=25) as response:
                    raw = response.read(2000000)
                if len(raw) >= 2000000:
                    raise ValueError('Oversized mark file')
                records = parquet.read_table(io.BytesIO(raw)).to_pylist()
                for row in records:
                    if (row['symbol'] != asset or type(row['event_time']) is not int
                            or not stamp <= row['event_time'] < stamp + 3600000
                            or row['received_time'] // 1000000 != row['event_time']):
                        raise ValueError('Unexpected symbol or timestamp semantics')
                    if row['mark_price'] is None:
                        continue
                    price = Decimal(row['mark_price'])
                    if not price.is_finite() or price <= 0:
                        raise ValueError('Invalid actual mark price')
                    if start <= row['event_time'] < end:
                        points.append([row['event_time'], row['mark_price']])
                (directory / key.replace('/', '_')).write_bytes(raw)
                files.append({'key': key, 'asset': asset,
                              'sha256': hashlib.sha256(raw).hexdigest(),
                              'start': max(start, stamp), 'end': min(end - 1, stamp + 3599999)})
            except urllib.error.HTTPError as error:
                files.append({'key': key, 'error': error.code,
                              'body': error.read(500).decode(errors='replace')})
                if error.code != 404:
                    raise RuntimeError(f'Provider rejected download: HTTP {error.code}; stop and inspect') from error
            time.sleep(1.1)
        if points:
            series[asset] = points
    if not series:
        raise RuntimeError('No verified marks found; no import receipt created')
    receipt = {'provider': 'cryptohftdata', 'start': start, 'end': end - 1,
               'files': files, 'rows': list(series.items())}
    args.output.write_text(json.dumps(receipt, allow_nan=False))
    print(json.dumps({'receipt': str(args.output), 'assets': len(series),
                      'samples': sum(map(len, series.values())),
                      'unavailableFiles': sum('error' in file for file in files)}))


if __name__ == '__main__':
    main()
