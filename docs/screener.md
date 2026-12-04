# Wallet screener

`#/screener` is owner-only research over canonical crypto and every registered HIP-3 DEX. It does not modify the TradFi asset catalog used elsewhere in the app. No wallet signature, private key, paid indexer, notification or order endpoint is used.

Discovery runs continuously through public HIP-3 trade subscriptions and six-hourly leaderboard/catalog refreshes. Public trade subscriptions provide recent execution snapshots at startup; REST recent-trade backfills cover markets without a received snapshot after 30 seconds; snapshots/reconnects are deduplicated by `(coin, time, tid)`. Discovery is prospective, not an exhaustive historical index. Connection/subscription counts, start time and gaps remain visible. A market registry retains delisted markets for fill attribution, while subscriptions use active markets only. All DEXs, including inactive DEXs that could retain collateral, are queried for account balances. TradFi exposure is distinct from HIP-3 exposure, with explicit crypto exclusions and conservative categories.

## Schedule and bounds

`hyperdata-screener@discover` and `hyperdata-screener@analyze` run under a dedicated peer-authenticated PostgreSQL role. They cannot read linked owner accounts, place paper orders, read provider secrets or write notifications. Each has a 512 MiB memory ceiling, a 75% CPU ceiling and low CPU/IO priority. They open no listening port.

The daily pass begins at 03:00 UTC, analyzing at most 1,000 wallets. A pass continues after browser closure and resumes after restart. Duplicate workers are excluded with session advisory locks. Long backfills may span more than one day; passes never overlap. Manual refreshes run between daily wallets with a ten-minute cooldown. Previously qualifying accounts, promising HIP-3 accounts and never/least recently analyzed candidates are prioritized. This is a bounded evolving index, not a promise that every discovered wallet gets analyzed every day. Each result has its own timestamp. The first production verification pass is bounded to 100 wallets.

Analysis pauses below 5 GiB free on the data volume or at a 3 GiB screener-table budget. It retains financial evidence instead of deleting it to create misleading completeness. Discovery retains the latest 200 trade identities per market (including old, illiquid-market snapshots) for bounded reconnect deduplication; wallet identities and ledger/fill evidence persist. Results, preferences and wallet metadata stay in the existing 15-minute core backups. Raw ledger/fill evidence has one compressed backup per UTC day in both existing KMS-encrypted Ohio/Tokyo destinations, with local retention of three full days plus the current day. This avoids multiplying a growing public index into hundreds of full raw copies. Capacity should be reviewed as the discovered universe grows.

## Capital accounting

Ledger pages overlap inclusively. Raw content hashes preserve distinct same-millisecond events even if transaction hash/type match. Progress commits page by page. Saturated single-timestamp pages and page-budget exhaustion are flagged, not skipped. Fills use nonaggregated execution data with content identities including time, coin and tid. The API only exposes the latest 10,000 fills; saturation/gaps remain labeled even after future incremental collection.

External capital is a deposit/withdrawal or a transfer to/from another address, using event-time `usdcValue` when available. Same-address DEX/spot sends and `usdClassTransfer` are internal. Historical token transfers without a USDC valuation, unknown ledger types and ambiguous participants block reconciliation. Same-millisecond inflows are processed before outflows to give a conservative peak. Subaccounts are separate wallet scopes: transfers to/from their master are external and that scope is stated in details. Vault activity excludes the wallet from reconciled rankings; vault equity is not silently omitted from an otherwise verified total.

Peak net external deposits and gross external deposits have $100 floors; actual unfloored values are also retained. All-time wallet P&L is marked equity minus cumulative net external deposits. It can include spot appreciation and non-trading income. ROPC and ROGD are cumulative ratios, not annualized or margin returns. The monthly numerator is the difference between the month-window P&L endpoints; monthly ROPC divides it by all-time peak capital, not a separately invented portfolio ROI.

Standard account equity adds separate DEX pools and spot balances once, converting collateral through actual spot price paths to USDC. Unified and portfolio-margin equity use the complete marked balances reported by spot state; neither per-DEX collateral nor per-DEX unrealized P&L is added again. Live cross/isolated-position audits confirmed spot.total matches portfolio equity directly. Shared HIP-3 collateral cannot be allocated to an individual DEX, so equity_hip3 is left undefined in shared modes. Lending state is retained for audit, and unresolved valuations still withhold ranking. Unknown prices are never assumed to equal one. Non-USDC collateral fill statistics are withheld unless historical conversion is available; fee amounts retain their own token units. P&L and equity are independently compared with the reported portfolio series, with tolerance `max($5, abs(equity)*0.0001)` to allow asynchronous observations. Difference, tolerance, account mode, snapshot times and raw series are saved. Missing/stale series and mismatches prevent default verified ranking.

Trade-quality metrics group executions into completed position episodes using `startPosition` chains, including breakeven closes. Ambiguous same-time chains and episodes that began before available history are incomplete. Win rate, profit factor and concentration use gross closed P&L; per-episode funding attribution is not invented. No-loss profit factor is undefined, shown explicitly. Likely market maker is a heuristic (>500 fills/day, or >=1,000 fills and abs(realized P&L)/volume <0.0001), not an identity claim. Drawdown is sampled Modified Dietz using P&L changes and flow timing; dollar P&L drawdown and sample count are retained. It cannot observe intraday extremes absent from the portfolio series.

## Shared API scheduling

`hyperdata-hl-budget` is a read-only Unix-socket relay at `/run/hyperdata-hl/budget.sock`, accessible only to approved service identities. It forwards allowlisted `/info` request types to the fixed HTTPS Hyperliquid endpoint; it cannot send exchange actions or arbitrary URLs. The relay binds outbound HTTPS to the already-assigned private address `10.140.10.12`, which maps to Hyperdata’s existing Elastic IP `3.131.225.164`. This separates Hyperdata REST quotas from other applications using the server’s default egress. No address, security-group rule, inbound port or public route is added. Hyprgarden remains independent. Automated alerts, paper/account monitoring, RSI, market-history, owner handlers, Hyperdata analytics and pair scans use this same gate. Browser-origin direct requests use the browser's own network path.

The rolling ceiling is 900 weight/minute including actual item counts. Requests reserve worst-case response cost before dispatch and refund unused reservation afterward. Research is capped at 200 weight/minute while ordinary requests are waiting, with spare-capacity borrowing up to 300 and shares an 800-weight ordinary/research envelope with ordinary collectors capped at 600; urgent alert/account reads may use the remaining allowance up to 900. Waiting urgent reads take precedence, while separate lane ceilings prevent a continuously busy recovery collector from starving research. HTTP 429 creates a global cooldown. On relay restart a conservative first-minute reservation protects against requests issued before restart. The screener retries 429/5xx with capped exponential backoff and jitter; persistent failures retain old metrics and expose an error. Free APIs can still fail; tests are not a future uptime guarantee.

## Operations

Install with `scripts/install-screener.sh`, apply migrations 033–038 and deploy with `scripts/deploy-alert-runtime.sh`. The pinned existing research environment adds websockets 17.4. No new public origin or sign-in is introduced.

```sh
bash scripts/screener.sh status
bash scripts/screener.sh refresh 0x0123456789012345678901234567890123456789
bash scripts/screener.sh wallet 0x0123456789012345678901234567890123456789
bash scripts/screener.sh export --preset hip3_tradfi_alpha --format csv
bash scripts/screener.sh export --preset all --include-flagged --include-market-makers --format json
bash scripts/screener.sh export --preset compounders_all --min-pnl 100000 --min-rogd 2 --format csv
/opt/hyperdata-scan-venv/bin/python -m unittest discover -s test -p 'screener*test.py'
sudo systemctl status hyperdata-screener@discover hyperdata-screener@analyze hyperdata-hl-budget
```

UI filters/sort persist in owner PostgreSQL with a browser cache. Strategy presets require complete trade-quality history, no vault activity, active trading and the specified capital/quality thresholds. The TradFi preset uses TradFi share or realized P&L, not all builder markets. EXPLORE permits inspection of incomplete accounts, with reconciliation and market-maker toggles. Exports use current filtered computed results and retain per-wallet timestamps; they are not an atomic historical universe snapshot.

## Evidence recovery

Core dumps preserve raw table schemas but exclude their contents and the raw epoch marker. Restore the normal core snapshot, then run `sudo bash scripts/restore-screener-evidence.sh /path/to/screener-evidence-YYYYMMDD.dump` while both screener workers are stopped. The helper refuses to overwrite existing evidence. A raw backup can be older/newer than the 15-minute result snapshot: differing epoch markers immediately withhold verified rankings, even before the worker starts. The analysis worker resets affected cursors, quarantines old verification and requeues public histories. Existing owner trading/alert data remains on its normal backup schedule. Without a raw backup, reconstruction still proceeds, but fill history lost beyond the exchange's REST window remains explicitly truncated. Daily evidence backups can lose up to one day of newly indexed public executions during a disaster; that gap cannot remain silently verified.

The disposable PostgreSQL suite restores a core dump without raw data, restores an older evidence dump, confirms the mismatch, then executes the real worker recovery and verifies both retained evidence and reset cursors/verification.
