# Local app data operations

Hyperdata has no live Supabase dependency. Both databases run in PostgreSQL 16 on the encrypted `/srv/hyperdata` volume. PostgreSQL and PostgREST listen only on Unix sockets; existing HTTPS Elastic IP origins, client certificates, Tailscale owner/session checks, CSRF, and terminal-session revocation remain in place.

| Component | Location / unit |
| --- | --- |
| Live alerts | database `hyperdata` |
| Watchlists, analytics, preferences, paper trading, account history | database `hyperdata_core` |
| Database socket | `/run/postgresql-hyperdata/.s.PGSQL.5545` |
| Local REST protocol | PostgREST 16.5, `hyperdata-data`, `/run/hyperdata-data/rest.sock` |
| Owner API and local command/news/fundamentals handlers | `hyperdata-owner`, `/run/hyperdata-owner/backend.sock` |
| Paper processor, original SQL leases and idempotency | `hyperdata-core@paper`, 10-second cadence |
| Hyperliquid history/positions synchronization, original cursors/upsert keys | `hyperdata-core@account-sync`, 60-second cadence |
| Diagnostic retention | `hyperdata-core-maintenance.timer`, daily |
| Continuous watchlist marks / reference repair | `hyperdata-market-history`, minute persistence and incremental gap recovery |
| Historical analytics | `hyperdata-analytics.timer`, hourly; rotating 24 shards |
| Both databases, identities/configuration, globals | `hyperdata-backup.timer`, every 15 minutes, Ohio + Tokyo SSE-KMS copies |

The service URL `http://local-data` is a protocol placeholder. A bounded HTTP adapter sends its requests over the local socket, never through DNS or TCP. The pinned Supabase SDK is retained only as an open-source PostgREST protocol client. There is no GoTrue/auth service, external owner JWT, service-role cloud credential, hosted SQL HTTP, or cloud scheduler in the live path.

Only the owner service and core worker OS users can access PostgREST. Its database login uses peer authentication and cannot inherit the owner/service roles without the PostgREST request selecting a verified local JWT role. Owner JWTs expire after one hour; the browser receives only its owner profile and CSRF nonce. The backend regenerates signed credentials internally, preserving fixed owner ID/email and RLS. No credentials are in source, app config, or public files. Core processing preserves the existing paper/strategy flags; automated strategy execution remains disabled.

Analytics reserves conservative Hyperliquid request weight before every request/retry, targeting no more than 200 weight/minute for background work, and spreads assets over 24 hourly shards. This leaves capacity for live data and account synchronization. The shared exchange/IP limits still apply to other applications and browser traffic. Incomplete refreshes report failure and retain previously cached rows; they do not replace them with invented values.

## Migration audit: 2026-11-09

The source project was `itheknkmuutquriojdzt` (PostgreSQL 17.6). Initial sizes were 2.51 GB database-wide, about 0.47 GB of application relations including indexes, with most remaining space in old cron logs. Storage contained zero buckets and objects.

A full compressed source archive and a final frozen application dump are root-only under `/srv/hyperdata/migration/` and copied with separate regional KMS keys to the existing Ohio and Tokyo backup buckets. The source archive includes historical scheduler/auth metadata; those provider services and old cron logs are not installed locally. The minimal local identity table preserves the existing owner's ID for foreign keys and policies.

For the final copy, the private owner backend was briefly stopped, all four hosted schedules disabled, in-flight processor work drained, and all 51 public tables fenced against API mutations. Exactly **1,237,759 rows in 51 tables** were copied. Sorted per-row MD5 content fingerprints and exact counts matched across every table, including full-precision floating-point serialization. The source Management API defaulted to `extra_float_digits=0`; the independent full-precision comparison explicitly used `3`. Native dumps retained full numeric precision throughout.

Verification covered the original 300 financial/data pgTAP assertions, local permission checks, real Unix REST/RLS/JWT tests, an actual shadow BTC order and exact idempotent replay, local news/fundamentals, both background processors, a complete native backup restore, certificate/Tailscale browser flows, and zero browser Supabase/CDN requests. Disposable shadow accounts remained in disposable databases only. Live account IDs, epochs, histories, and ledger entries were preserved.

The temporary read-only source export role was dropped. Hosted functions and both production Supabase/analytics workflows were removed. The source Data API now exposes only the empty `hyperdata_retired` schema. Supabase rejected pausing because the project is paid; the retained project is a fenced rollback archive and can still incur its existing plan charges. Changing the organization plan or deleting this archive requires a separate owner decision. Never reactivate its schedules or remove mutation guards while the local system is authoritative.

## Deploy and inspect

On a provisioned alert server, run `bash scripts/install-core-runtime.sh` to install the pinned/checksummed PostgREST binary, local OS/SQL roles, peer/socket access, local signing identity, and canonical schema if the database is new. Reinstalling preserves data, keys, and feature flags. Then run:

```bash
npm test
npm run check
npm run test:edge
npm run test:runtime
npm run test:db
bash scripts/deploy-alert-runtime.sh
sudo systemctl status hyperdata-data hyperdata-owner hyperdata-core@paper hyperdata-core@account-sync --no-pager
sudo journalctl -u hyperdata-core@paper -u hyperdata-core@account-sync --since '10 minutes ago' --no-pager
sudo -u postgres psql -h /run/postgresql-hyperdata -p5545 -d hyperdata_core \
  -c 'select * from paper_processor_health;'
```

Configuration is root-only in `/etc/hyperdata/core.env` and `data.env`; nonsecret PostgREST socket/database settings live in `/etc/hyperdata-data.conf`. `/api/health` combines alert health, recent paper completion/reconciliation, and active account-sync freshness without exposing account data. Local and external watchdogs notify on failures. Services restart automatically and recover from durable SQL cursors/leases; independent live alert units remain separate.

The canonical schema snapshot is `runtime/core/schema.sql`, followed by `localize.sql`, plus the minimal local identity definitions in `bootstrap.sql`. Historical migrations under `supabase/migrations` are retained for audit, not deployment to a provider. New local schema changes must be explicit SQL migrations against `hyperdata_core`; do not rerun the baseline over an existing database.

## Backup and recovery

`/usr/local/sbin/backup-hyperdata` creates `alerts-*.dump`, `core-*.dump`, their SHA-256 sidecars, `config-*.tar.gz`, and `globals-*.sql`, then uploads all artifacts to both existing regional KMS-encrypted buckets. A run fails if the configured core database is missing or either regional copy fails. Local replicas have an 8 GiB budget and a 72-hour age target, with the latest eight core/alert dumps, two daily evidence dumps and two configuration/global snapshots protected. Only copies confirmed in both encrypted remote destinations are pruned. An 8 GiB free-space reserve is checked before new dumps and by a database-independent minute timer. Each PostgreSQL dump is internally consistent; alerts and app data are independent databases, so their dump timestamps need not be identical. Configuration archives contain secrets and must remain root-only.

Restore into a **new disposable database first**, using the matching PostgreSQL 16 client. Keep its default `public` schema. Restore required globals/roles on a new cluster before restoring data; restore protected configuration only to root-owned paths. For a source native core backup on this server:

```bash
sudo -u postgres createdb -h /run/postgresql-hyperdata -p5545 hyperdata_restore_verify
sudo cat /srv/hyperdata/backups/core-TIMESTAMP.dump | \
  sudo -u postgres /usr/lib/postgresql/16/bin/pg_restore --exit-on-error --no-owner \
    -h /run/postgresql-hyperdata -p5545 -d hyperdata_restore_verify
sudo -u postgres psql -h /run/postgresql-hyperdata -p5545 -d hyperdata_restore_verify \
  -c 'select count(*) from paper_ledger_entries;'
```

Check financial balances, epochs, order/fill/ledger counts, ownership policies, and cursors before considering a live replacement. Never restore a stale dump over the live database or run two paper processors against independent writable copies of owner data. A controlled live restore must stop owner/core writers first and resume only after reconciliation. Alert units need not be stopped for a core-only restore. Do not point the app back at the former hosted database as a code rollback.

## Continuous watchlist history

`hyperdata-market-history` subscribes to the exchange's combined mark-context stream, persists real mark observations every minute for every active perpetual, and repairs downtime gaps with incremental exchange candle history. Repairs prioritize watched assets and reserve no more than 600 REST weight/minute (including metadata/retries); a 429 response pauses repairs before retrying. Hourly analytics remains separate and merges its candles atomically rather than replacing newer streamed observations. Historical recovery uses actual trade candle closes; subsequent continuously recorded references use mark observations. Missing history before an asset existed is never synthesized.

The browser loads histories in bounded batches, then polls server-watermarked deltas every minute. Completed repairs resend older reference points behind the cursor, and phone resume never requires one unbounded response. Failed requests retry after 15 seconds; live WebSocket quotes continue independently. The new history checks report stream/persistence freshness and pending reference repairs in `/api/health`, so live-quote health alone no longer hides a stalled history collector.

The 2026-11-09 follow-up corrected the migration's insufficient daily history refresh and its browser's one-time history load. Verification covered all 98 dot windows on the owner's 14 watched assets, live quote frames, and history updates without a page reload, plus transaction tests for concurrent backfill/sample merging, cursor replay, permission enforcement, and recovery after another outage. Newly listed assets can legitimately lack 1-day or 1-week history; these references remain unavailable until real data exists.

Local forward migrations run once through `scripts/apply-core-migrations.sh`, serialized by a PostgreSQL advisory lock and recorded in `server_schema_migrations`. Deploy/install run this automatically before switching code. Never edit an applied migration; add a subsequent migration. The disposable database suite also applies these forward migrations.

## Canonical mark references for every asset

The all-asset follow-up replaces candle-based dot references with a separate, auditable mark store. `mark_history_assets` tracks the complete live exchange universe. `mark_price_samples` stores decimal-safe prices, exact observation timestamps, and either `hyperliquid_mark` or `0xarchive_mark` as provenance. Native observations are recorded every minute; rows are retained eight days. Each dot shows its actual reference timestamp. Trade candles, oracle prices, mids, and values from other venues are not substituted. Dot intensity uses volatility computed from the same genuine mark store.

Every 15 seconds the server evaluates all seven horizons for every active market. Initial production verification covered **349 assets and 2,443 pairs**, with every percentage independently checked in the browser across the All and Crypto categories. Health requires the exact expected pair count, a recent audit, and every reference either ready or covered by recent evidence of an empty archive range. A connected quote socket alone cannot make reference coverage healthy. Coverage totals continue to report unavailable references as missing.

A second, isolated `hyperdata-archive-marks` service repairs historical marks through 0xArchive's raw price routes, without timestamp-bucketing requests. It prefetches the next reference interval before the current interval expires. Repairs apply to every asset equally and preserve opaque pagination, fixed query boundaries, lease fencing, provider timestamps, and decimal prices. The worker's SQL role can claim/complete mark recovery jobs and cannot read financial accounts or execute paper effects. The API key stays in protected server configuration. No upgrade or payment is automated.

The worker caps concurrency at two and request rate at eight per second. Background prefetch enforces 15,000 requests/day and 90,000/month. Current missing references alone may use at most 1,000 additional requests/month from already available credits; the daily limit and 5,000-credit reserve still apply. Budget denial pauses the worker for one minute, and newly missing references can bypass an older proactive cooldown at most once per minute. Long-horizon requests cover 17 minutes instead of six hours, reducing unnecessary pagination. The available key capacity was checked before warm-up. These operational ceilings are not a promise that absent upstream data or an exchange outage can be made exact; no prices are fabricated.

Completed archive pagination records the earliest actual observation across **all** pages. A completely empty range, or the verified empty prefix strictly before that earliest observation, is recorded separately from provider errors. Legacy pages whose earliest observation is unknown cannot prove an empty prefix. Only evidence covering the full required reference interval and checked within two hours can label a missing dot as “no historical data.” The affected dot explains the missing history and shows the last check and next retry in UTC; the connection indicator reports the count without calling it a runtime outage. Verified empty ranges have a cooldown bounded by their remaining coverage, capped at one hour, so short proofs are refreshed before they expire, under the existing request budgets. Unknown gaps, errors, stale evidence, and stale audits retain the recovery/unhealthy state. New observations automatically replace the unavailable state. Asset age and observations from another venue are never used to excuse or fill a gap.

Canonical references retain their horizon in the browser. Both dot calculations and column sorting require the matching horizon and the server's two-minute timestamp tolerance; a missing five-minute reference cannot borrow the ten-minute dot's price.

Run `bash scripts/install-mark-archive.sh` after core migrations if installing the recovery worker separately. The core installer invokes it automatically when the protected 0xArchive configuration already exists. Both database/configuration backups continue to go to Ohio and Tokyo; local copies follow the shared 8 GiB byte budget and protected-replica policy above. Remote retention is unchanged.

Earlier assumptions that missing trade candles proved an asset was newly listed were incorrect: the mark archive contained the needed historical observations. Observation-based first-seen metadata was corrected where the archive proved older history. Asset age is never inferred as a reason to skip a missing mark-reference recovery.


The November 30, 2026 incident exposed an actual Free-plan restriction: 0xArchive returned `403` with `reason=today_needs_build` for current-day history. Only that explicit response is labeled `provider_plan`; generic 403s remain errors. The collector pauses current-day queries until the next UTC day and keeps local mark recording active. Missing cells and the connection label explain the archive plan limit. Provider-denied references remain missing/unhealthy in the API; they are never reclassified as verified absent history. Earlier permitted archive data can still be repaired. No paid upgrade is automatic.

History writes and metadata upserts acquire shared cache rows in the same asset order. Definite transaction-abort errors (`40P01`, `40001`, `55P03`) retry at most three times with bounded backoff; uncertain transport failures are not blindly replayed. Successful persistence clears stale error state. Feed-shape discovery retains delisted slots, including wholly delisted venues, while active assets remain filtered to TradFi. Catalog changes and newly arriving quotes that improve incomplete coverage trigger immediate persistence; unchanged incomplete samples keep the normal cadence. Removed contexts are pruned. The regression suite exercises concurrent reversed-order history/metadata writes, retired venues, retry bounds, pagination evidence, provider restrictions, and spending/permission limits.

The separate host PostgreSQL export service `/usr/local/sbin/us-server-postgres-backup` now pins dump/list tools to `/usr/lib/postgresql/16/bin`, matching the main PostgreSQL 16 cluster. Debian wrappers had selected dump 17 under the postgres account and restore 16 under root, breaking archive validation. Hyperdata's own database backup service is separate.


The market-wide liquidation map was removed at the owner’s request on November 30, 2026. Its UI, API handlers, collector and cached snapshots are retired. `scripts/retire-liquidation-map.sh` runs during deployment, masks the old service, applies alert-database migration `004_remove_liquidation_map.sql`, and removes its dedicated role, peer entry, OS account and configuration. The shared 0xArchive key remains available to historical mark recovery. Historical migration `002_liquidations.sql` is retained only for migration audit. Ordinary pair risk metrics and paper-trading liquidation accounting continue to use their own Hyperliquid/account data.

## Public screener evidence backups

SCREENER results and settings remain in 15-minute core snapshots. Its growing public ledger/fill index and consistency marker use a separate daily `screener-evidence-YYYYMMDD.dump`, copied to both existing encrypted backup destinations. Core dumps retain these table schemas. After core recovery, restore the evidence with `scripts/restore-screener-evidence.sh` before starting screener workers. Epoch mismatch automatically withholds verified rankings and rebuilds histories. See [screener recovery](screener.md#evidence-recovery). Other application tables retain their existing backup cadence.

## Database interruption resilience

The market collector writes up to one genuine frame per minute to `/var/lib/hyperdata-marks`, on the separate root volume, before depending on database writes. Pending observations retain their original timestamps and prices across process restarts. After connectivity returns, an atomic, idempotent service-only RPC replays up to 16 frames at a time. Files are removed only after commit confirmation; uncertain outcomes retain them for safe retry. The spool is bounded to 1,440 files / 64 MiB (including orphan temporary bytes), and a full or invalid spool is reported instead of silently inventing coverage. It needs a functioning Hyperliquid feed and root disk; it cannot reconstruct observations missed before installation. Replay rejects future/over-age data and waits for unknown assets to be synchronized; already-delisted assets remain outside active reference coverage.

The December 7 outage was caused by local full backups accumulating to about 41 GiB on the 50 GiB data volume. Age-only pruning ran after new dumps and used `-mtime +3`, allowing nearly four days of 15-minute core dumps to accumulate before deletion. PostgreSQL could not complete WAL recovery with the disk full. Recovery preserved committed databases, confirmed both remote encrypted replicas, pruned redundant local copies, restored substantial headroom and verified a new post-recovery backup in both destinations. Local backup capacity is now enforced independently of database availability. Research has a separate 8 GiB production table budget and stops before data-volume free space falls below 12 GiB; these guards preserve headroom for database operations and backups.
