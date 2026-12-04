"""Private, durable pair research queue. Peer-auth DB; public Hyperliquid only."""
from __future__ import annotations

import json
import logging
import math
import os
import signal
import threading
import time
import uuid
from datetime import datetime, timezone

# Set before numpy/BLAS import. Keep this workload from consuming every core.
for name in ("OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS"):
    os.environ[name] = "1"
import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
import requests
from hl_budget import request as budget_request

from pair_scan_engine import HOUR, DAY, VERSION, clean, confirm, digest, parse_candles, parse_funding, screen

log = logging.getLogger("pair-scan")
STOP = threading.Event()


class Interrupted(Exception):
    pass


def connect():
    return psycopg.connect(host=os.getenv("PGHOST", "/run/postgresql-hyperdata"),
        port=int(os.getenv("PGPORT", "5545")), dbname=os.getenv("PGDATABASE", "hyperdata_core"),
        user=os.getenv("PGUSER", "hyperdata-scan"), application_name="hyperdata-pair-scan", row_factory=dict_row,
        options="-c statement_timeout=30000 -c lock_timeout=5000")


class Job:
    def __init__(self, run):
        self.run, self.id, self.lease = run, run["id"], run["lease_id"]
        self.cancel = threading.Event()
        self.done = threading.Event()
        self.progress = {"phase": "starting"}
        self.thread = threading.Thread(target=self.heartbeat, daemon=True)
        self.db = connect()
        self.session = requests.Session()
        self.next_request = time.monotonic()
        self.rate = min(300, max(60, int(os.getenv("PAIR_SCAN_WEIGHT_PER_MINUTE", "300"))))

    def check(self):
        if STOP.is_set() or self.cancel.is_set():
            raise Interrupted()

    def wait(self, seconds):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            self.check()
            STOP.wait(min(1, max(0, end - time.monotonic())))

    def heartbeat(self):
        try:
            with connect() as db:
                while not self.done.is_set():
                    with db.transaction():
                        row = db.execute("""update pair_scan_runs set heartbeat_at=now(),lease_until=now()+interval '90 seconds',progress=%s
                            where id=%s and lease_id=%s and state='running' returning cancel_requested""",
                            (Jsonb(clean(self.progress)), self.id, self.lease)).fetchone()
                    if not row or row["cancel_requested"]:
                        self.cancel.set()
                    if self.done.wait(10):
                        return
        except Exception:
            log.exception("Heartbeat failed for %s", self.id)
            self.cancel.set()

    def fenced(self):
        self.check()
        row = self.db.execute("select lease_id,state,cancel_requested,lease_until>now() as live from pair_scan_runs where id=%s for update", (self.id,)).fetchone()
        if not row or row["lease_id"] != self.lease or row["state"] != "running" or row["cancel_requested"] or not row["live"]:
            raise Interrupted()

    def update(self, phase, data):
        self.check()
        self.progress = {**self.progress, **data, "phase": phase}

    def request(self, payload):
        for attempt in range(4):
            self.wait(max(0, self.next_request - time.monotonic()))
            self.check()
            try:
                if os.getenv("HYPERDATA_HL_SOCKET"):
                    status, data = budget_request(payload, path=os.environ["HYPERDATA_HL_SOCKET"])
                    response = requests.Response()
                    response.status_code = status
                    response._content = json.dumps(data).encode()
                else:
                    response = self.session.post("https://api.hyperliquid.xyz/info", json=payload, timeout=(5, 25))
                if response.status_code == 429:
                    try:
                        delay = min(600, max(60, float(response.headers.get("Retry-After", "60"))))
                    except ValueError:
                        delay = 60
                    self.update(self.progress["phase"], {"rate_limit_backoff_seconds": delay, "last_network_error": "Hyperliquid rate limit; backing off"})
                    self.next_request = time.monotonic() + delay * (attempt + 1)
                    continue
                response.raise_for_status()
                data = response.json()
                kind = payload["type"]
                if not isinstance(data, dict if kind == "l2Book" else list):
                    raise ValueError("Unexpected Hyperliquid response")
                weight = 2 if kind == "l2Book" else 20
                if kind == "candleSnapshot":
                    weight += math.ceil(len(data) / 60)
                elif kind == "fundingHistory":
                    weight += math.ceil(len(data) / 20)
                self.next_request = time.monotonic() + 60 * weight / self.rate
                return data
            except (requests.RequestException, ValueError) as error:
                if attempt == 3:
                    raise
                self.next_request = time.monotonic() + min(120, 15 * 2 ** attempt)
                self.update(self.progress["phase"], {"last_network_error": str(error)[:200]})
        raise RuntimeError("Hyperliquid rate limit persisted after four attempts")

    def evidence(self, asset, kind, fetch):
        with self.db.transaction():
            row = self.db.execute("select data from pair_scan_evidence where run_id=%s and asset=%s and kind=%s", (self.id, asset, kind)).fetchone()
        if row:
            return row["data"]
        try:
            value = clean(fetch())
        except Interrupted:
            raise
        except Exception as error:
            value = {"error": str(error)[:300]}
        with self.db.transaction():
            self.fenced()
            self.db.execute("insert into pair_scan_evidence(run_id,asset,kind,data,sha256) values(%s,%s,%s,%s,%s)",
                (self.id, asset, kind, Jsonb(value), digest(value)))
        return value

    def history(self, asset, start, end):
        with self.db.transaction():
            frozen = self.db.execute("select data from pair_scan_inputs where run_id=%s and asset=%s", (self.id, asset)).fetchone()
            state = self.db.execute("select * from pair_scan_cache_state where asset=%s", (asset,)).fetchone()
        if frozen:
            return frozen["data"]
        error = None
        # Cache old completed candles permanently within retention. Query the
        # missing right edge only after a prior successful overlapping window.
        covered = state and not state["last_error"] and state["start_ms"] <= start and state["end_ms"] >= start
        fetch_start = max(start, state["end_ms"] - HOUR) if covered else start
        if not covered or state["end_ms"] < end:
            try:
                data = self.request({"type": "candleSnapshot", "req": {"coin": asset, "interval": "1h", "startTime": fetch_start, "endTime": end - 1}})
                rows = parse_candles(data, asset, fetch_start, end)
                with self.db.transaction():
                    self.fenced()
                    if rows:
                        with self.db.cursor() as cur:
                            cur.executemany("""insert into pair_scan_candles(asset,open_ms,close_ms,o,h,l,c,volume,trades)
                                values(%s,%s,%s,%s,%s,%s,%s,%s,%s) on conflict(asset,open_ms) do update
                                set close_ms=excluded.close_ms,o=excluded.o,h=excluded.h,l=excluded.l,c=excluded.c,volume=excluded.volume,trades=excluded.trades,fetched_at=now()""",
                                [(asset, *r) for r in rows])
                    self.db.execute("""insert into pair_scan_cache_state(asset,start_ms,end_ms) values(%s,%s,%s)
                        on conflict(asset) do update set
                        start_ms=case when pair_scan_cache_state.end_ms>=excluded.start_ms and pair_scan_cache_state.start_ms<=excluded.end_ms then least(pair_scan_cache_state.start_ms,excluded.start_ms) else excluded.start_ms end,
                        end_ms=case when pair_scan_cache_state.end_ms>=excluded.start_ms and pair_scan_cache_state.start_ms<=excluded.end_ms then greatest(pair_scan_cache_state.end_ms,excluded.end_ms) else excluded.end_ms end,
                        checked_at=now(),last_error=null""",
                        (asset, start, end))
            except Interrupted:
                raise
            except Exception as exc:
                error = str(exc)[:300]
                with self.db.transaction():
                    self.fenced()
                    self.db.execute("""insert into pair_scan_cache_state(asset,last_error) values(%s,%s)
                        on conflict(asset) do update set checked_at=now(),last_error=excluded.last_error""", (asset, error))
        with self.db.transaction():
            self.fenced()
            candles = self.db.execute("select open_ms,close_ms,o,h,l,c,volume,trades from pair_scan_candles where asset=%s and open_ms>=%s and open_ms<%s order by open_ms", (asset, start, end)).fetchall()
            rows = [[r[k] for k in ("open_ms", "close_ms", "o", "h", "l", "c", "volume", "trades")] for r in candles]
            coverage = {"count": len(rows), "expected": (end - start) // HOUR, "fraction": len(rows) / ((end - start) // HOUR),
                "first_ms": rows[0][0] if rows else None, "last_ms": rows[-1][1] + 1 if rows else None, "error": error,
                "source": "hyperliquid_perpetual_trade_candles", "missing": "No fabrication; empty response does not prove listing date"}
            self.db.execute("insert into pair_scan_inputs(run_id,asset,data,sha256,coverage) values(%s,%s,%s,%s,%s)",
                (self.id, asset, Jsonb(rows), digest(rows), Jsonb(coverage)))
        return rows

    def funding(self, asset, start, end):
        def fetch():
            rates, events, cursor = {}, [], start
            for _ in range(16):
                rows = self.request({"type": "fundingHistory", "coin": asset, "startTime": cursor, "endTime": end + 60_000})
                if not rows:
                    break
                parsed = parse_funding(rows, asset, start, end)
                for event in parsed:
                    rates[str(event["nominal_time"])] = event["rate"]
                events.extend(parsed)
                latest = max(int(r["time"]) for r in rows)
                if latest < cursor or latest >= end:
                    break
                cursor = latest + 1
            return {"rates": rates, "events": events, "start_ms": start, "end_ms": end,
                "oracle_basis": "Estimated using hourly trade close; historical oracle unavailable",
                "settlement_basis": "Actual settlement within 60 seconds after hour mapped to nominal hour; execution-versus-settlement millisecond ordering is not reconstructed"}
        result = self.evidence(asset, "funding", fetch)
        return {int(k): v for k, v in result.get("rates", {}).items()}

    def book(self, asset):
        def actual():
            data = self.request({"type": "l2Book", "coin": asset})
            levels = data.get("levels", [])
            if data.get("coin") != asset or len(levels) != 2 or not levels[0] or not levels[1]:
                raise ValueError("Empty or mismatched order book")
            bid, ask = float(levels[0][0]["px"]), float(levels[1][0]["px"])
            mid = (bid + ask) / 2
            if not 0 < bid <= ask or not math.isfinite(mid):
                raise ValueError("Invalid order book")
            depth = [sum(float(x["px"]) * float(x["sz"]) for x in side if abs(float(x["px"]) / mid - 1) <= .005) for side in levels]
            return {"bid": bid, "ask": ask, "spread_bps": (ask - bid) / mid * 10000,
                "depth_50bps_usd": depth, "observed_ms": int(data["time"]), "levels_available": [len(x) for x in levels]}
        return self.evidence(asset, "book", actual)

    def execute(self):
        self.thread.start()
        # Preserve room for collectors, financial state, and database WAL.
        if os.statvfs('/srv/hyperdata').f_bavail * os.statvfs('/srv/hyperdata').f_frsize < 3 * 1024 ** 3:
            raise RuntimeError("Less than 3 GiB free on the market-data volume; scan stopped before loading new history")
        cfg, universe = self.run["config"], self.run["universe"]
        end = int(self.run["as_of"].timestamp() * 1000)
        start = end - cfg["days"] * DAY
        annotation_data = self.evidence("*", "annotations", lambda: self.request({"type": "perpConciseAnnotations"}))
        annotations = dict(annotation_data) if isinstance(annotation_data, list) else {}
        inputs = {}
        for i, asset in enumerate(universe):
            self.update("fetching_history", {"assets_done": i, "assets_total": len(universe), "current_asset": asset})
            inputs[asset] = self.history(asset, start, end)
        self.update("screening", {"assets_done": len(universe)})
        rows, frozen, arrays, split = screen(universe, inputs, cfg, start, end, annotations, self.update)
        # Persist the frozen selection BEFORE examining final-period P&L.
        with self.db.transaction():
            self.fenced()
            self.db.execute("update pair_scan_runs set summary=%s where id=%s", (Jsonb({"split": split, "frozen_candidates": [[r["asset_a"], r["asset_b"]] for r in frozen]}), self.id))
        assets = sorted({r[k] for r in frozen for k in ("asset_a", "asset_b")})
        funding, books, contexts = {}, {}, {}
        # Current volume/context is a preflight snapshot, not historical evidence.
        for i, asset in enumerate(assets):
            self.update("funding", {"evidence_assets_done": i, "evidence_assets_total": len(assets), "current_asset": asset})
            funding[asset] = self.funding(asset, start + int(split["n"] * .4) * HOUR, end)
        for dex in sorted({a.split(":")[0] for a in assets}):
            data = self.evidence(dex, "contexts", lambda dex=dex: self.request({"type": "metaAndAssetCtxs", "dex": dex}))
            if isinstance(data, list) and len(data) == 2 and isinstance(data[0], dict):
                for market, ctx in zip(data[0].get("universe", []), data[1]):
                    contexts[market["name"]] = ctx
        for i, asset in enumerate(assets):
            self.update("liquidity", {"evidence_assets_done": i, "evidence_assets_total": len(assets), "current_asset": asset})
            books[asset] = self.book(asset)
        for i, row in enumerate(frozen):
            self.update("final_confirmation", {"confirmations_done": i, "confirmations_total": len(frozen)})
            aa, bb = row["asset_a"], row["asset_b"]
            legs = []
            for asset in (aa, bb):
                book = books[asset]
                try:
                    volume = float(contexts.get(asset, {}).get("dayNtlVlm", "nan"))
                except (TypeError, ValueError):
                    volume = float("nan")
                book_age = int(time.time() * 1000) - book.get("observed_ms", 0)
                liquid = math.isfinite(volume) and volume >= cfg["min_volume"] and 0 <= book_age <= 10 * 60_000 and book.get("spread_bps", math.inf) <= max(2, cfg["slippage_bps"] * 2) and min(book.get("depth_50bps_usd", [0])) >= 1000
                legs.append({"asset": asset, "volume_24h_usd": volume, "book": book, "book_age_ms": book_age, "liquid": liquid})
            execution = {"legs": clean(legs), "liquid": all(x["liquid"] for x in legs), "historical_fills": "Estimated next-hour close plus configured costs; no historical L2 replay", "funding": "Actual historical rates × fixed units × hourly trade close as estimated oracle", "news_review": "required"}
            confirm(row, arrays[aa], arrays[bb], cfg, start, end, split, {"a": funding[aa], "b": funding[bb]}, execution)
        with self.db.transaction():
            self.fenced()
            coverage = self.db.execute("select asset,coverage,sha256 from pair_scan_inputs where run_id=%s order by asset", (self.id,)).fetchall()
            evidence_manifest = self.db.execute("select asset,kind,sha256,fetched_at::text from pair_scan_evidence where run_id=%s order by kind,asset", (self.id,)).fetchall()
            # Atomic publication. Partial computations never appear as completed.
            self.db.execute("delete from pair_scan_results where run_id=%s", (self.id,))
            with self.db.cursor() as cur:
                cur.executemany("insert into pair_scan_results(run_id,asset_a,asset_b,classification,status,score,metrics,detail) values(%s,%s,%s,%s,%s,%s,%s,%s)",
                    [(self.id, r["asset_a"], r["asset_b"], r["classification"], r["status"], r["score"], Jsonb(clean(r["metrics"])), Jsonb(clean(r["detail"]))) for r in rows])
            summary = {"engine_version": VERSION, "pairs": len(rows), "directions": 2 * len(rows), "assets": len(universe),
                "formation_models_tested": split["models_tested"], "frozen_candidates": [[r["asset_a"], r["asset_b"]] for r in frozen],
                "research_shortlist": sum(r["status"] == "research_shortlist" for r in rows),
                "excluded_pairs": sum(r["status"] == "excluded" for r in rows), "basis_pairs": sum(r["status"] == "basis" for r in rows),
                "split": split, "coverage": coverage, "input_manifest_sha256": digest(coverage), "evidence_manifest": evidence_manifest,
                "settlement_model": "Funding timestamps up to 60 seconds after the hour map to nominal hourly settlement; millisecond ordering against execution is approximated",
                "source": "Free Hyperliquid completed perpetual trade candles; n>0; no Yahoo, mark, or 0xArchive blend",
                "limitations": ["Exploratory research, not verified profitability or an order recommendation", "BY controls formation cointegration family only, conditional on valid model assumptions; repeated scans and template P&L are not adjusted", "Hourly next-close execution, assumed fees/slippage, historical oracle approximation for funding", "Liquidation, financing, dividends/corporate actions, market impact and collateral constraints are not simulated", "Current books and volume are timestamped preflight evidence, not historical liquidity", "Manual catalyst/instrument review required; cross-venue aliases and sector dictionary are incomplete"]}
            self.db.execute("update pair_scan_runs set state='completed',finished_at=now(),lease_until=null,progress=%s,summary=%s,last_error=null where id=%s", (Jsonb({"phase": "completed", "pairs_done": len(rows), "pairs_total": len(rows), "assets_done":len(universe),"assets_total":len(universe)}), Jsonb(clean(summary)), self.id))
            # Preserve manifests/results for every saved run, bounded cache only.
            self.db.execute("delete from pair_scan_candles where open_ms<%s", (end - 400 * DAY,))

    def close(self):
        self.done.set()
        self.thread.join(timeout=15)
        self.session.close()
        self.db.close()


def claim():
    with connect() as db:
        row = db.execute("""select id from pair_scan_runs where state='queued' or (state='running' and lease_until<now())
            order by created_at for update skip locked limit 1""").fetchone()
        if not row:
            return None
        return db.execute("""update pair_scan_runs set state='running',lease_id=%s,engine_version=%s,lease_until=now()+interval '90 seconds',
            heartbeat_at=now(),started_at=coalesce(started_at,now()),last_error=null where id=%s returning *""", (uuid.uuid4(), VERSION, row["id"])).fetchone()


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    signal.signal(signal.SIGTERM, lambda *_: STOP.set())
    signal.signal(signal.SIGINT, lambda *_: STOP.set())
    while not STOP.is_set():
        try:
            run = claim()
            if not run:
                STOP.wait(3)
                continue
            job = Job(run)
            log.info("Run %s: %s assets", run["id"], len(run["universe"]))
            try:
                job.execute()
                log.info("Completed %s", job.id)
            except Interrupted:
                with connect() as db:
                    # A service restart releases the lease for immediate resume;
                    # an explicit user cancel terminates the run instead.
                    db.execute("""update pair_scan_runs set state=case when cancel_requested then 'cancelled' else 'running' end,
                        finished_at=case when cancel_requested then now() else null end,lease_until=now()-interval '1 second'
                        where id=%s and lease_id=%s and state='running'""", (job.id, job.lease))
            except Exception as error:
                log.exception("Run %s failed", job.id)
                with connect() as db:
                    db.execute("update pair_scan_runs set state='failed',finished_at=now(),last_error=%s,lease_until=null where id=%s and lease_id=%s and state='running'", (str(error)[:1000], job.id, job.lease))
            finally:
                job.close()
        except Exception:
            log.exception("Queue unavailable")
            STOP.wait(15)


if __name__ == "__main__":
    main()
