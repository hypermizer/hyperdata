# Mark reference recovery, 9 December 2026

At 17:13 UTC, the live Hype Terminal reference endpoint serves 1,256 of 1,260
references for 180 collected instruments. The owner's 31 exact-venue exclusions
remain in force, leaving 149 visible rows. This is **not** complete coverage.

## Data recovered

- Ironflow's public, read-only `hl.mark_prices` SQL API supplied 51,803 minute
  observations across two overlapping receipts for 176 exact-venue instruments.
  After overlap and existing local observations, 50,923 new minute buckets were
  inserted. This restored those instruments' six-hour references throughout the
  outage window. The receipts cover approximately 10:49–15:46 UTC today.
- CryptoHFTData's public hourly Parquet downloads supplied 1,793 actual mark
  updates for `xyz:ACN`, `xyz:APP`, `xyz:COHR`, and `xyz:STX`. After minute
  aggregation and preserving local observations, 833 new buckets were inserted.
  This restored APP and COHR's six-hour references. The files also extend future
  recovery of STX and ACN back to their earliest available readings today.
- Independent overlap checks against locally recorded Hyperliquid marks found
  528 Ironflow comparisons with a median difference of 0.0138%, and 68
  CryptoHFTData comparisons with a median difference of zero. Differences arise
  from independently timed observations; original timestamps are retained.

No trade candles, oracle prices, underlying stock prices, other venues, invented
timestamps or zero changes were substituted. Existing recorded minute buckets
are never overwritten by independent imports. All operations were data repair;
no trading service or production database was restarted.

## Remaining gaps

| Instrument | Window | Evidence and limitation |
| --- | --- | --- |
| `xyz:ACN` | 6H | Ironflow has no series; CryptoHFTData has no earlier hourly files and starts at 15:25:55 UTC. Blockmetric starts at 15:25. Hyperliquid funding history has no settlements earlier today. A public listing monitor reports trading resumed this afternoon. |
| `xyz:STX` | 6H | Ironflow has no series; CryptoHFTData starts at 12:58:49 UTC and Blockmetric at 13:00. Hyperliquid's first funding settlement today is 13:00. Public monitors report the market became available again around 12:56–13:01. |
| `xyz:APP` | 1W | The existing archive returned an empty historical range. CryptoHFTData's checked 2 December hour is absent. No verified weekly mark was found. |
| `xyz:COHR` | 1W | The existing archive returned an empty historical range. CryptoHFTData's checked 2 December hour is absent. No verified weekly mark was found. |

These observations do not prove that another provider cannot have a record. Do
not relabel unrecorded or inactive periods as verified prices. The current
0xArchive key rejects today's history with `today_needs_build`; Build costs
$49/month and requires the owner's approval before a recurring subscription.
Approval was requested, and no subscription or charge was created. Paid access
does not guarantee a price exists during a market halt.

Without another source, the imported STX samples start satisfying 6H around
18:59 UTC, and ACN around 21:26 UTC. Continuous local recording independently
reaches six hours around 21:44 UTC. These are observation ages, not promises of
uninterrupted service.

## Provenance and repeatable recovery

Migrations 044 and 045 add restricted independent-import functions and a hashed
receipt audit table. Raw database sources distinguish `ironflow_mark` and
`cryptohftdata_mark`. The existing browser contract retains the canonical
`hyperliquid_mark` price kind and adds the actual recorder in `provider`.
This preserves existing clients while retaining raw provenance.

Root-only receipts are stored at
`/var/lib/hyperdata-mark-recovery/2026-12-09/`. Imports default to validation
without database writes:

```sh
sudo python3 scripts/import-independent-marks.py RECEIPT.json
sudo python3 scripts/import-independent-marks.py --apply RECEIPT.json
```

For additional public tick downloads, install `pyarrow` in a recovery-only
virtual environment, then run `scripts/fetch-public-mark-ticks.py --help`.
It downloads at most 48 hourly files per invocation, preserves hashes and
original symbols/times, respects public request limits, and stops on non-404
HTTP failures. Never infer a mark from a missing file.

## Preventing another recording gap

The original maintenance incident stopped dependent read-data services. The
Gateway-side recovery installer now includes the owner API, history collector,
RSI collector and archive worker. Its 30-second functional check reports
operational services separately from incomplete historical coverage.

The market-history service now **Wants**, rather than **Requires**, the data API.
Database maintenance therefore leaves the exchange connection and durable disk
spool running. Existing replay preserves original observations after recovery.
The live collector PID stayed unchanged while applying this unit change.

Validation passed: 7 import validation tests; transactional SQL tests for both
providers, precision, idempotency and authority; 6 durable-spool tests; 8 recovery
health tests; and disposable systemd tests for database restart and separate
stop/start while the collector stays alive. Live browser tests passed on both
Gateway certificate access and Tailscale, desktop and phone, preserving owner
exclusions and recovering from simulated API failures without financial writes.

Sources: [Ironflow SQL](https://ironflow.sh/guides/hyperliquid-sql),
[CryptoHFTData downloads](https://www.cryptohftdata.com/docs/rest-mark-price),
[Blockmetric history semantics](https://blockmetric.io/docs/api/markets-coin-history),
[listing monitor](https://blockmetric.io/news?all=1&c=listings),
[0xArchive plans](https://0xarchive.io/pricing).
