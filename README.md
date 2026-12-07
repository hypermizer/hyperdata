# Hyperdata

Personal Hyperliquid utility for a live watchlist and unattended alerts. Hyperdata is hosted only on the Ohio server, with [Tailscale access](https://dev-mini-ohio.tail628a67.ts.net:8446/) and [browser-certificate access](https://3.131.225.164/), both linked from the Webapp gateway. There is no separate Hyperdata sign-in. Price alerts run continuously on the server without GitHub, Supabase, or an open browser. Paper trading, watchlists, analytics, preferences, and account history also run in local PostgreSQL; Supabase is no longer a live dependency. See [server access](docs/server-access.md).

## Alerts

- Fixed price: inclusive above/below mark-price threshold, then automatically disables after the first occurrence.
- Large move: recurring one-minute evaluation of an endpoint log return against a pre-move robust EWMA volatility forecast and an empirical calibration for that asset and horizon.
- Every price alert sends an iPhone notification through the existing Hyprgarden ntfy topic. Email delivery is disabled.
- Independent delivery records, rapid retries, and live-stream health are visible in Alerts.
- Historical notification records are preserved; new alerts use ntfy only.

Detection, occurrences, and notification attempts are persisted separately. Provider failure cannot erase a detected occurrence. An empirical percentile is not a Gaussian probability or a trade recommendation.

## Runtime

Dot references cover every active asset, independent of favourites or open browsers. A dedicated mark store, raw historical mark recovery, 15-second coverage audits, and automatic browser updates keep all seven windows supplied. Prices and reference timestamps are verified; trade candles are not used as mark substitutes. See [all-asset mark operations](docs/local-data.md#canonical-mark-references-for-every-asset).

The supervised server runtime evaluates Hyperliquid mark-price WebSocket updates, syncs qualifying touches to disk, and atomically records occurrences and independent delivery jobs in local PostgreSQL. A separate HTTP monitor checks every 15 seconds. Ntfy sends directly from the server with leases, retries, health checks, and an independent external watchdog.

The root volume is 240 GiB; a separate 50 GiB encrypted volume holds both databases and backups. Backups run every 15 minutes to Ohio and Tokyo. Confirmed remote replicas permit local pruning under an 8 GiB byte ceiling, with an 8 GiB free-space reserve checked before dumps and by an independent minute timer. The API uses a separate HTTPS Elastic IP, mutual TLS, CSRF protection, a restricted database role, and a Unix socket. Provider secrets stay outside the API and source tree.

The CHARTS tab displays live candle charts for watched assets. Shared candle/history sliders, grid columns/rows, chart height, drag order, and individual pan/zoom views persist in local PostgreSQL with a browser cache.

The PAIR tab monitors saved trades with one main USD P&L chart, current exposure and liquidation risk. Import linked Hyperliquid position episodes or enter a manual monitor. Historical and live account points use the same fill replay, full-precision weighted cost basis, partial-close realization, fees and signed funding. P&L is signed execution cash flow plus the marked value of the remaining quantity, less fees, plus funding. Leverage is not multiplied into P&L. Rounded `entryPx` and `closedPnl` convenience fields do not drive profit calculations; see [Hyperliquid's accounting explanation](https://hyperliquid.gitbook.io/hyperliquid-docs/trading/entry-price-and-pnl).

Lines, OHLC bars and candles are available, with 1m, 5m, 1h and other UTC bucket sizes. OHLC uses simultaneous observed pair P&L values, never sums of independently chosen leg extrema. Highs/lows reflect recorded mark snapshots (and incoming live observations), with sampling resolution and partial bars identified. Only the combined pair has right-axis labels; individual leg P&L and mark prices appear above the chart. Pinch/wheel zoom uses a stronger multiplicative time-window scale, and +/− buttons halve/double the view.

Chart type, history range, candle interval, selected pair and each pair's time viewport persist privately in `pair_view_preferences`, with a browser cache. History refreshes update the existing chart and preserve its viewport. New funding or fills recalculate previous observations at their actual event times. Incomplete fills, conflicting same-time fill chains, missing marks and stale quotes cannot fabricate zero P&L or live endpoints. Each mark retains its observation timestamp; paired prices more than 15 seconds apart are withheld. Closed legs retain realized P&L even if quotes stop. Manual history is explicitly a fixed-quantity gross scenario because manual execution/cost timing is unknown. Chart ranges never rebase trade accounting. The retired `#/compare` route redirects to `#/pair`.

Saved pairs retain observed marks separately from the rolling eight-day all-asset store, starting with available observations at setup. Sources may have earlier minute samples; the sample selector and coverage timestamps show actual availability. Current marks stream live, clearinghouse positions refresh every ten seconds, fills/funding use the existing minute account sync, and history refreshes every 30 seconds. No orders are submitted by the monitor.

`hyperdata-pairs.service` monitors saved pairs without an open browser, with WebSocket reconnects and HTTP mark recovery. Optional profit/loss, exposure and liquidation alerts send ntfy only and default off. SQL latches crossings, requires three clear samples to rearm, imposes a 30-minute cooldown and caps each pair/metric at four notices per 24 hours. Delivery uses persistent leases and at most six attempts with increasing delays. Stale or unreconciled data withholds alerts. Overlapping account pair allocations are rejected to avoid double attribution. The pair worker no longer loads historical candle-provider credentials or makes archived comparison-baseline requests.

The feed normally updates about once per second. Exchange outages and provider/iPhone conditions prevent a hard real-time guarantee. See [price alert operations](docs/price-alerts.md) for semantics, deployment, verification, backups, and recovery.

## Pair research scans

`#/pair-scan` runs private, on-demand all-active-TradFi studies (or explicit subsets). The default 180-day hourly study screens every unordered pair in both regression directions, ranks on the first 60%, selects one of six declared strategy templates on the next 20%, and freezes up to 15 diversified candidates before inspecting the final 20%. Formation correlation clusters use complete linkage at a 0.8 minimum within-cluster correlation, with three candidates per cluster pair and at most two uses of an asset. Cross-venue copies, known daily-reset products, and pre-IPO contracts are distinguished. Sector/underlying mappings remain conservative and incomplete.

The engine calculates asymmetric beta/correlation/capture, rolling beta drift, gross residual tail risk, log-price Engle–Granger tests with I(1) checks, full-family Benjamini–Yekutieli adjusted formation p-values, actual fixed-unit next-hour-close strategy P&L, assumed fees/slippage, available funding, doubled-cost stress, chronological walk-forward robustness, and descriptive daily block-bootstrap intervals. Only completed candles with trades enter returns; gaps are never filled. Current books/volume and snapshot entry quantities are separate from historical evidence. News, corporate actions, historical L2 execution, exact oracle prices, liquidation and collateral constraints require further review. Passing the declared research gates is not verified future profitability; no qualifying candidates is a normal outcome. Template returns and repeated scans are explicitly exploratory, not covered by the formation cointegration correction.

`hyperdata-pair-scan.service` uses a dedicated peer-authenticated PostgreSQL role and has no account, trading, notification or provider credentials. It opens no listening port, paces requests toward a 300-weight/minute Hyperliquid budget, uses one BLAS thread, low CPU/IO scheduling priority and a 1.5 GiB memory ceiling. Cold history can take an hour or more. Fetches are per asset, never per pair. A durable lease, periodic heartbeat, immutable per-run inputs and hashes allow restart recovery; explicit cancellation is fenced. A scan stops before fetching if the data volume has less than 3 GiB free. Hourly cache retention is 400 days; saved research evidence is retained. Existing encrypted database backups include the scan tables.

Funding records preserve exchange event timestamps. Settlements within 60 seconds after an hour are mapped to their nominal hour, using hourly trade close as an estimated oracle basis. The hourly execution-versus-settlement ordering is approximate; missing funding while a simulated position is open prevents confirmation. Reports expose candle/evidence manifests and source/coverage limits. BETA opens the study range; PREPARE PAIR changes only the unsubmitted monitor selection.

Operator/assistant commands use the same mTLS owner API as the application, without JWT secrets or direct account access:

```sh
bash scripts/pair-scan.sh start                         # all active, 180 days
bash scripts/pair-scan.sh start --days 90 --assets xyz:NVDA xyz:XYZ100
bash scripts/pair-scan.sh status                        # latest run, or append UUID
bash scripts/pair-scan.sh report RUN_UUID               # frozen candidates + manifest
bash scripts/pair-scan.sh report RUN_UUID --all         # every pair
bash scripts/pair-scan.sh cancel RUN_UUID
OPENBLAS_NUM_THREADS=1 /opt/hyperdata-scan-venv/bin/python -m unittest discover -s test -p pair_scan_test.py
```

An active run is returned by duplicate starts; inspect its saved configuration before assuming a different configuration was queued. Installation uses `scripts/install-pair-scan.sh`, core migration 032, pinned dependencies in `runtime/pair-scan-lock.txt`, and the regular runtime release symlink. Deploys restart this worker safely and resume saved input snapshots. Scans do not place orders, schedule recurring work, send notifications or call 0xArchive/Yahoo/Supabase.

## Wallet screener

`#/screener` compares TradFi-only realized profit after period fees and verified funding against lifetime external deposits, over 30/90/180/365-day windows. Evidence tiers distinguish Established, Emerging, Needs verification and other traders. Weekly consistency, completed position episodes, profit concentration, deposit history and open losses support inspection without mixing crypto/spot profits into TradFi results. Filters, sorting, details, charts and CSV/JSON exports stay private. Continuous HIP-3 discovery supplements the leaderboard; a bounded daily first pass finds candidate samples before deep audits verify capital, costs and consistency. The view shows both stages, their queues and measured throughput. Research starts at 03:00 UTC and prioritizes observed TradFi activity. Incomplete history/costs never become verified returns. No orders or notifications are submitted. See [screener accounting, coverage and operations](docs/screener.md).

A shared read-only Unix-socket gate now schedules automated Hyperliquid REST requests across collectors, reserving priority for alerts/account monitoring and bounding new research traffic. The screener has its own restricted database identity and resource ceilings.

## Paper trading

The Paper tab is a personal, ledger-backed Hyperliquid perpetual simulator. Each account starts with the capital selected when it is created and resets to that same amount. Immediate orders use visible public book depth; resting fills use conservative public-trade queue replay. The server processor handles mark revaluation, hourly funding, and cross/isolated liquidation without requiring an open browser.

Order amounts can be entered as exchange-sized shares or USDC notional; USDC inputs are rounded down to the asset's published size precision. Market orders follow Hyperliquid's SDK convention of an aggressive IOC limit protected at 5% from book mid. The engine applies published tiered margin, 14 completed UTC-day fee volume, HIP-3 deployer/growth fee scaling, funding, reduce-only rules, and partial-liquidation cooldown mechanics.

Fidelity boundaries are explicit: public L2 snapshots cannot expose another trader's exact queue priority, public trade replay occurs on the 10-second processor cadence, and simulated orders never enter Hyperliquid's matching engine or affect its book. Resting fills therefore use a conservative queue estimate and fail closed across trade-data gaps. Staking/referral fee discounts and validator-specific matching-engine behavior are not simulated. Treat results as high-fidelity paper estimates, not exact counterfactual fills.

`PAPER_TRADING_ENABLED` is independent of alert delivery and gates owner trade commands. The migrated production settings preserve `PAPER_TRADING_ENABLED=true` and `PAPER_PROCESSOR_ENABLED=true`. `PAPER_PROCESSOR_ENABLED` separately gates the 10-second server processor, allowing a processor-only shadow while the UI and commands remain read-only. Diagnostic pruning remains scheduled in either state. Activation requires a separate `PAPER_SCHEDULER_SECRET` and a successful shadow run. Raw paper market inputs are retained for 7 days and processor runs for 30 days. Fills, orders, ledger entries, funding, liquidations, and account epochs are never pruned by the diagnostic retention job.

Health is available in `paper_processor_health` and the private `/api/health` response. Disable processing by setting `PAPER_PROCESSOR_ENABLED=false` in root-only `/etc/hyperdata/core.env` and restarting `hyperdata-core@paper`; this preserves all account history.

For the activation shadow, keep `PAPER_TRADING_ENABLED=false`, set `PAPER_PROCESSOR_ENABLED=true`, run `select public.ensure_paper_shadow_account()` with the service role, and collect 24 hours of `paper_processor_health`. Activation requires zero reconciliation failures or duplicate economic effects, acceptable scheduler lag/API weight, and an explicit reviewed change enabling commands and the UI.

## Production setup

Deploy the direct alert runtime with `bash scripts/deploy-alert-runtime.sh` and inspect it with `bash scripts/verify-direct-alert-runtime.sh`. Root-only configuration lives in `/etc/hyperdata/`; production data lives in `/srv/hyperdata`. See the [operations guide](docs/price-alerts.md) for initial provisioning and recovery.

The application backend uses a private Unix-socket PostgREST service and local function handlers. Hosted functions and production Supabase workflows are removed, all hosted schedules are disabled, and the former Data API exposes only an empty retirement schema. The former database remains fenced as a rollback archive because its paid plan does not permit pausing. Public GitHub Pages serves only a retirement notice. See [local data operations](docs/local-data.md) for the migration audit, deployment, backups, and recovery.

The **MARTINGALE** view plans a leveraged position with configurable drawdown adds, a cash budget, and historical price/P&L charts. It shows weighted entry, net break-even, margin repair, and liquidation estimates at each stage. Plans save privately on the server. See the [planner model and validation](docs/martingale.md).

The **RSI** view compares all assets across the seven dot intervals plus monthly and yearly RSI(14), with Yahoo Finance fallback where Hyperliquid history is insufficient. A shared collector maintains completed-candle calculations; every cell identifies its source and timing. See [RSI data and operations](docs/rsi.md).

The **BETA** view compares two TradFi perpetuals using upside/downside beta, correlation, R² and geometric per-candle capture. Choose custom UTC start/end times and candle sizes, including custom minute intervals. The main chart rebases both assets to 100 at their first shared close; the return scatter plots B on the horizontal axis and separate conditional fits. Only consecutive matching completed candles with trades contribute returns. Actual coverage, gaps and sample counts remain explicit; the exchange's recent-candle limits can require wider sampling. Settings and chart range save privately in the local database, with pending browser persistence. THROUGH NOW refreshes completed history about once per minute while visible. The view uses free Hyperliquid candles and makes no 0xArchive requests.

## Local development

```bash
npm install
bash scripts/install-postgrest.sh # pinned local data API
npm test
npm run test:edge
npm run test:runtime # requires PostgreSQL binaries; uses a disposable cluster
npm run test:db # requires PostgreSQL 16 + pgTAP; disposable cluster and Unix REST API
npm run check
npm run serve
```

The browser loads locally bundled application code and holds only a private CSRF nonce and owner profile. SMTP, ntfy, local signing/service tokens, and scheduler credentials stay in protected server configuration. The pinned Supabase protocol SDK remains as an open-source client for local PostgREST; it never contacts Supabase.
