"""Reproducible, cost-aware research. No orders, secrets or external requests.

All timestamps are UTC epoch milliseconds at the completed candle boundary.
Selections use formation only; template selection uses validation only. The final
holdout never changes either selection. Price gaps never become hourly returns.
"""
from __future__ import annotations

import hashlib
import itertools
import json
import math
import warnings

import numpy as np
from scipy.cluster.hierarchy import fcluster, linkage
from statsmodels.tsa.stattools import adfuller, coint

HOUR = 3_600_000
DAY = 24 * HOUR
VERSION = "1.1.0"


def clean(value):
    if isinstance(value, dict):
        return {str(k): clean(v) for k, v in value.items()}
    if isinstance(value, (list, tuple, np.ndarray)):
        return [clean(v) for v in value]
    if isinstance(value, (np.integer,)):
        return int(value)
    if isinstance(value, (float, np.floating)):
        return float(value) if math.isfinite(value) else None
    return value


def digest(value):
    return hashlib.sha256(json.dumps(clean(value), separators=(",", ":"), sort_keys=True, allow_nan=False).encode()).hexdigest()


def parse_candles(rows, asset, start, end):
    """Do not synthesize quiet candles or trust a mismatched market/interval."""
    out = {}
    for r in rows:
        try:
            t, last = int(r["t"]), int(r["T"])
            values = [float(r[k]) for k in ("o", "h", "l", "c", "v")]
            o, h, l, c, v = values
            n = int(r["n"])
            if (r.get("s") != asset or r.get("i") != "1h" or
                    t % HOUR or last != t + HOUR - 1 or t < start or t + HOUR > end or
                    n <= 0 or not all(math.isfinite(x) for x in values) or
                    min(o, h, l, c) <= 0 or v < 0 or h < max(o, c) or l > min(o, c)):
                continue
            out[t] = [t, last, o, h, l, c, v, n]
        except (KeyError, TypeError, ValueError, OverflowError):
            continue
    return [out[t] for t in sorted(out)]


def grid_prices(rows, start, end):
    x = np.full((end - start) // HOUR, np.nan)
    for r in rows:
        i = (int(r[0]) - start) // HOUR
        if 0 <= i < len(x) and int(r[0]) == start + i * HOUR:
            x[i] = float(r[5])
    return x


def parse_funding(rows, asset, start, end):
    """Map exchange settlement timestamps to their nominal hourly boundary.

    Hyperliquid often records settlement a few milliseconds after the hour.
    Keep actual timestamps as evidence; this is an hourly execution model,
    not a claim about ordering an execution against a millisecond settlement.
    """
    events = {}
    for row in rows:
        try:
            actual = int(row["time"])
            nominal = actual // HOUR * HOUR
            rate = float(row["fundingRate"])
            if row.get("coin") != asset or not start <= nominal <= end or not 0 <= actual - nominal <= 60_000 or not math.isfinite(rate) or abs(rate) > 1:
                continue
            events[nominal] = {"time": actual, "nominal_time": nominal, "rate": rate}
        except (KeyError, ValueError, TypeError, OverflowError):
            continue
    return [events[t] for t in sorted(events)]


def regression(a, b):
    n = len(a)
    if n < 10:
        return {"n": n, "beta": None, "correlation": None, "r2": None, "intercept": None, "capture": None, "limited": True}
    da, db = a - np.mean(a), b - np.mean(b)
    vb, va = np.dot(db, db), np.dot(da, da)
    beta = float(np.dot(da, db) / vb) if vb > 1e-22 else None
    corr = float(np.clip(np.dot(da, db) / math.sqrt(va * vb), -1, 1)) if min(va, vb) > 1e-22 else None
    ga, gb = np.expm1(np.mean(np.log1p(a))), np.expm1(np.mean(np.log1p(b)))
    return clean({"n": n, "beta": beta, "correlation": corr, "r2": corr * corr if corr is not None else None,
                  "intercept": np.mean(a) - beta * np.mean(b) if beta is not None else None,
                  "capture": float(100 * ga / gb) if abs(gb) > 1e-12 else None, "limited": n < 30})


def direction_metrics(a, b):
    return {"overall": regression(a, b), "up": regression(a[b > 0], b[b > 0]),
            "down": regression(a[b < 0], b[b < 0]), "flat": int(np.sum(b == 0))}


def returns(a, b):
    ok = np.isfinite(a[1:]) & np.isfinite(a[:-1]) & np.isfinite(b[1:]) & np.isfinite(b[:-1])
    with np.errstate(invalid="ignore", divide="ignore"):
        return (a[1:] / a[:-1] - 1)[ok], (b[1:] / b[:-1] - 1)[ok]


def window_metrics(a, b):
    ra, rb = returns(a, b)
    return {"a_on_b": direction_metrics(ra, rb), "b_on_a": direction_metrics(rb, ra),
            "shared_closes": int(np.sum(np.isfinite(a) & np.isfinite(b))),
            "expected_closes": len(a), "return_coverage": len(ra) / max(1, len(a) - 1)}


def longest_block(a, b):
    ok = np.isfinite(a) & np.isfinite(b)
    edges = np.diff(np.r_[False, ok, False].astype(int))
    starts, ends = np.where(edges == 1)[0], np.where(edges == -1)[0]
    if not len(starts):
        return slice(0, 0)
    i = int(np.argmax(ends - starts))
    return slice(int(starts[i]), int(ends[i]))


def by_adjust(pvalues, family_size):
    """Benjamini–Yekutieli: untested family hypotheses have p=1.

    Valid for dependent valid marginal p-values; cannot rescue model assumptions
    or guarantee a profitable strategy. No adaptive claim across repeated runs.
    """
    m = max(family_size, len(pvalues))
    if not m:
        return []
    harmonic = sum(1 / i for i in range(1, m + 1))
    order = np.argsort(pvalues)
    adjusted = np.ones(len(pvalues))
    bound = 1.0
    for rank in range(len(order), 0, -1):
        i = order[rank - 1]
        bound = min(bound, pvalues[i] * m * harmonic / rank)
        adjusted[i] = min(1.0, bound)
    return adjusted.tolist()


ALIASES = {"GOOG": "GOOGL", "XAU": "GOLD", "XAG": "SILVER", "ANTH": "ANTHROPIC", "ANT": "ANTHROPIC", "OAI": "OPENAI"}
LEVERAGED = {"SOXL", "SOXS", "TQQQ", "SQQQ", "UPRO", "SPXU", "NVDL", "NVD", "TSLL", "TSLQ", "SPXL", "SPXS", "LABU", "LABD", "TECL", "TECS"}
SECTORS = {**dict.fromkeys(["NVDA", "AMD", "AVGO", "INTC", "MU", "TSM", "ASML", "ARM", "SMH", "DRAM"], "semiconductors"),
           **dict.fromkeys(["GOOGL", "META", "MSFT", "AMZN", "AAPL", "ORCL", "NBIS", "CRWV"], "large_technology"),
           **dict.fromkeys(["RKLB", "ASTS", "LUNR", "RDW", "SPCE", "PL"], "space"),
           **dict.fromkeys(["GOLD", "SILVER", "COPPER", "PLATINUM", "PALLADIUM"], "metals"),
           **dict.fromkeys(["CCJ", "UEC", "UUUU", "URNM", "URA", "LEU"], "uranium")}


def identity(asset):
    symbol = asset.split(":")[-1].upper()
    return ALIASES.get(symbol, symbol)


def classify(a, b, annotations):
    ia, ib = identity(a), identity(b)
    flags = []
    if ia in LEVERAGED or ib in LEVERAGED:
        flags.append("daily_reset_or_leveraged_product")
    cats = [annotations.get(x, {}).get("category", "unknown") for x in (a, b)]
    if "preipo" in cats or ia in {"OPENAI", "ANTHROPIC", "SPACEX"} or ib in {"OPENAI", "ANTHROPIC", "SPACEX"}:
        flags.append("synthetic_preipo")
    same = ia == ib
    sector = SECTORS.get(ia)
    kind = "cross_venue_basis" if same else "same_sector" if sector and sector == SECTORS.get(ib) else "market_hedge" if "indices" in cats else "cross_sector"
    return {"kind": kind, "flags": flags, "cluster": ia if same else sector if kind == "same_sector" else " / ".join(sorted(set(cats))),
            "identity_a": ia, "identity_b": ib, "classification_note": "Conservative symbol aliases and a partial sector dictionary; verify economic exposure."}


def daily_confirmation(a, b, start):
    rows = []
    for i in range(len(a)):
        if (start + (i + 1) * HOUR) % DAY == 0 and i >= 23:
            valid = np.all(np.isfinite(a[i - 23:i + 1])) and np.all(np.isfinite(b[i - 23:i + 1]))
            rows.append([start + (i + 1) * HOUR, a[i] if valid else np.nan, b[i] if valid else np.nan])
    if not rows:
        return None
    return window_metrics(np.array([x[1] for x in rows]), np.array([x[2] for x in rows]))


def fit_model(a, b):
    block = longest_block(a, b)
    aa, bb = a[block], b[block]
    if len(aa) < 240:
        return {"eligible": False, "reason": "Fewer than 240 contiguous formation hours", "p": 1.0}
    la, lb = np.log(aa), np.log(bb)
    if min(np.std(la), np.std(lb)) < 1e-6:
        return {"eligible": False, "reason": "Insufficient price variation", "p": 1.0}
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        # Fixed lag avoids choosing the lag that happens to give a better p-value.
        level_p = [float(adfuller(x, maxlag=8, autolag=None)[1]) for x in (la, lb)]
        diff_p = [float(adfuller(np.diff(x), maxlag=8, autolag=None)[1]) for x in (la, lb)]
        stat, p, _ = coint(la, lb, trend="c", maxlag=8, autolag=None)
    h, intercept = np.polyfit(lb, la, 1)
    residual = la - intercept - h * lb
    sigma = float(np.std(residual, ddof=1))
    dr = np.diff(residual)
    lag = residual[:-1] - np.mean(residual[:-1])
    speed = float(np.dot(lag, dr - np.mean(dr)) / np.dot(lag, lag)) if np.dot(lag, lag) > 1e-20 else 0
    half = -math.log(2) / math.log1p(speed) if -1 < speed < 0 else None
    assumptions = all(p > 0.05 for p in level_p) and all(p <= 0.05 for p in diff_p)
    eligible = bool(assumptions and 0.1 <= h <= 10 and sigma > 1e-5 and math.isfinite(stat))
    return clean({"eligible": eligible, "reason": None if eligible else "I(1), positive hedge, or non-degenerate residual assumptions failed",
                  "p": float(p) if eligible else 1.0, "raw_p": float(p), "stat": stat, "hedge": h, "intercept": intercept,
                  "mean": float(np.mean(residual)), "sigma": sigma, "half_life_hours": half,
                  "formation_contiguous_hours": len(aa), "formation_block_start": block.start,
                  "level_adf_p": level_p, "difference_adf_p": diff_p})


def bootstrap_daily(pnl, seed):
    """Moving-block bootstrap on daily gross-exposure P&L, 3-day blocks.

    Descriptive interval, not a corrected significance/profitability claim.
    """
    daily = np.array([sum(pnl[i:i + 24]) for i in range(0, len(pnl) - 23, 24)])
    if len(daily) < 20:
        return None
    rng = np.random.default_rng(seed)
    samples = []
    for _ in range(300):
        starts = rng.integers(0, len(daily) - 2, size=math.ceil(len(daily) / 3))
        sample = np.concatenate([daily[i:i + 3] for i in starts])[:len(daily)]
        samples.append(float(np.mean(sample)))
    return {"daily_mean_95_interval": np.quantile(samples, [.025, .975]).tolist(), "block_days": 3, "replicates": 300,
            "note": "Descriptive, unadjusted interval; strategy selection and repeated scans remain exploratory."}


def simulate(a, b, times, model, style, entry, fee_bps, slippage_bps, funding=None, cost_multiple=1):
    """Fixed units within each trade, $100 initial gross notional, no leverage.

    A close signal executes at the NEXT observed hourly close with both costs.
    Every segment starts flat and is explicitly liquidated at its final close.
    Funding uses hourly candle closes as an oracle proxy, flagged estimated.
    """
    h = model["hedge"]
    fee = cost_multiple * (fee_bps + slippage_bps) / 10000
    equity, peak, dd = 100.0, 100.0, 0.0
    qa = qb = prev_a = prev_b = 0.0
    pos, pending, opened, trades, wins, gap_exits, funding_missing = 0, None, None, [], 0, 0, 0
    funding_total, costs = 0.0, 0.0
    increments, curve = [], []
    last_valid = None
    current_trade_pnl = 0.0
    for i, (pa, pb, stamp) in enumerate(zip(a, b, times)):
        before = equity
        if not np.isfinite(pa) or not np.isfinite(pb):
            pending = None
            increments.append(0.0)
            curve.append([int(stamp), None])
            continue
        gap = last_valid is not None and i != last_valid + 1
        if pos:
            delta = qa * (pa - prev_a) + qb * (pb - prev_b)
            equity += delta
            current_trade_pnl += delta
            # Position entered at the previous boundary pays only later events.
            first = times[last_valid] if last_valid is not None else stamp
            for k in range(int(first // HOUR + 1), int(stamp // HOUR) + 1):
                fa = funding.get("a", {}).get(k * HOUR) if funding else None
                fb = funding.get("b", {}).get(k * HOUR) if funding else None
                if fa is None or fb is None:
                    funding_missing += 1
                    continue
                payment = -(qa * pa * fa + qb * pb * fb)
                equity += payment
                current_trade_pnl += payment
                funding_total += payment
        z = (math.log(pa) - model["intercept"] - h * math.log(pb) - model["mean"]) / model["sigma"]
        # Scheduled boundary liquidation is part of the declared experiment.
        close = bool(pos and (gap or pending == 0 or i == len(a) - 1))
        if close:
            cost = (abs(qa * pa) + abs(qb * pb)) * fee
            equity -= cost
            costs += cost
            current_trade_pnl -= cost
            trades.append({"entry_ms": opened, "exit_ms": int(stamp), "pnl": current_trade_pnl, "gap_exit": gap})
            wins += current_trade_pnl > 0
            gap_exits += gap
            pos, qa, qb = 0, 0.0, 0.0
            pending = None
        elif not pos and pending in (-1, 1) and not gap and i < len(a) - 1:
            pos = pending
            qa = pos * 100 / (1 + h) / pa
            qb = -pos * 100 * h / (1 + h) / pb
            cost = (abs(qa * pa) + abs(qb * pb)) * fee
            equity -= cost
            costs += cost
            opened, opened_i = int(stamp), i
            current_trade_pnl = -cost
            pending = None
        if i < len(a) - 1:
            if pos:
                revert_exit = pos * z >= 0 if style == "mean_reversion" else pos * z <= 0.5
                stop = current_trade_pnl <= -5 or abs(z) >= 4.5 or i - opened_i >= 168
                pending = 0 if revert_exit or stop else None
            elif not close and not gap and entry <= abs(z) < 4:
                pending = (-1 if z > 0 else 1) * (1 if style == "mean_reversion" else -1)
        prev_a, prev_b, last_valid = pa, pb, i
        peak = max(peak, equity)
        dd = max(dd, (peak - equity) / peak)
        increments.append(equity - before)
        curve.append([int(stamp), equity - 100])
    return clean({"net_pnl_per_100_gross": equity - 100, "max_drawdown": dd, "trades": len(trades),
                  "win_fraction": wins / len(trades) if trades else None, "costs": costs, "funding_pnl": funding_total,
                  "funding_missing_position_hours": funding_missing, "funding_complete": funding_missing == 0,
                  "gap_exits": gap_exits, "open_position_at_end": bool(pos), "curve": curve, "trade_log": trades, "increments": increments})


def slim_sim(value):
    return {k: v for k, v in value.items() if k not in ("increments", "curve", "trade_log")}


def screen(universe, inputs, config, start, end, annotations, progress=lambda *_: None):
    arrays = {asset: grid_prices(inputs.get(asset, []), start, end) for asset in universe}
    n = (end - start) // HOUR
    train, validation = int(n * .6), int(n * .8)
    rows = []
    pairs = list(itertools.combinations(sorted(universe), 2))
    for idx, (aa, bb) in enumerate(pairs):
        if idx % 100 == 0:
            progress("screening", {"pairs_done": idx, "pairs_total": len(pairs)})
        a, b = arrays[aa], arrays[bb]
        train_metrics = window_metrics(a[:train], b[:train])
        reg = train_metrics["a_on_b"]["overall"]
        coverage = train_metrics["return_coverage"]
        classes = classify(aa, bb, annotations)
        status = "screened"
        reasons = []
        if coverage < config["min_coverage"] or reg["n"] < 240:
            reasons.append("Insufficient formation coverage")
        if reg["correlation"] is None or reg["beta"] is None:
            reasons.append("Undefined regression")
        if classes["flags"]:
            reasons += classes["flags"]
        if classes["kind"] == "cross_venue_basis":
            reasons.append("Separate basis study; not an independent underlying")
            status = "basis"
        elif reasons:
            status = "excluded"
        mid = train // 2
        rolling = [window_metrics(a[s:e], b[s:e])["a_on_b"]["overall"]["beta"] for s, e in [(0, mid), (mid, train)]]
        stability = abs(rolling[0] - rolling[1]) / max(.1, abs(reg["beta"])) if all(x is not None for x in rolling) and reg["beta"] else None
        score = (max(0, reg["correlation"] or 0) * coverage / (1 + (stability if stability is not None else 10)))
        metrics = {"formation": train_metrics, "formation_half_betas": rolling, "beta_relative_drift": stability,
                   "classification": classes, "exclusions": reasons}
        if reg["beta"] is not None and reg["n"]:
            ra, rb = returns(a[:train], b[:train])
            residual_returns = (ra - reg["beta"] * rb) / (1 + abs(reg["beta"]))
            metrics["formation_residual_risk"] = {"hourly_volatility": float(np.std(residual_returns)),
                "hourly_5pct_quantile": float(np.quantile(residual_returns, .05)), "worst_hour": float(np.min(residual_returns)),
                "note": "In-sample hourly rebalanced beta hedge, before costs; not the fixed-unit strategy P&L"}
        rows.append({"asset_a": aa, "asset_b": bb, "classification": classes["kind"], "status": status,
                     "score": float(score) if status == "screened" else None, "metrics": metrics, "detail": None})
    progress("screening", {"pairs_done": len(pairs), "pairs_total": len(pairs)})
    # Complete linkage prevents one chain of moderately related stocks from
    # collapsing the entire market into a single cluster. Formation data only.
    if len(universe) > 1:
        distances = [1 - max(0, r["metrics"]["formation"]["a_on_b"]["overall"]["correlation"] or 0)
                     if r["metrics"]["formation"]["return_coverage"] >= config["min_coverage"] else 1.0 for r in rows]
        labels = fcluster(linkage(np.array(distances), method="complete"), t=.20, criterion="distance")
        clusters = dict(zip(sorted(universe), [int(x) for x in labels]))
        for row in rows:
            pair_clusters = sorted([clusters[row["asset_a"]], clusters[row["asset_b"]]])
            row["metrics"]["formation_factor_clusters"] = pair_clusters
    ranked = sorted([r for r in rows if r["status"] == "screened"], key=lambda r: (-r["score"], r["asset_a"], r["asset_b"]))
    selected = ranked[:config["research_limit"]]
    for i, row in enumerate(selected):
        progress("formation_tests", {"models_done": i, "models_total": len(selected)})
        a, b = arrays[row["asset_a"]], arrays[row["asset_b"]]
        try:
            model = fit_model(a[:train], b[:train])
        except (ValueError, np.linalg.LinAlgError, OverflowError) as error:
            model = {"eligible": False, "p": 1.0, "reason": str(error)[:180]}
        row["metrics"]["model"] = model
        row["status"] = "exploratory"
    progress("formation_tests", {"models_done":len(selected), "models_total":len(selected)})
    adjusted = by_adjust([r["metrics"]["model"]["p"] for r in selected], len(pairs))
    candidates = []
    for row, q in zip(selected, adjusted):
        model = row["metrics"]["model"]
        model["family_adjusted_p"] = q
        model["family_size"] = len(pairs)
        if not model["eligible"]:
            continue
        a, b = arrays[row["asset_a"]], arrays[row["asset_b"]]
        va, vb = a[train:validation], b[train:validation]
        vt = np.arange(start + (train + 1) * HOUR, start + (validation + 1) * HOUR, HOUR)
        # Validation is used for settings, never the final period. No funding
        # ranking claim: templates selected before fetching historical funding.
        trials = []
        for style, entry in itertools.product(("mean_reversion", "relative_strength"), (1.5, 2.0, 2.5)):
            result = simulate(va, vb, vt, model, style, entry, config["fee_bps"], config["slippage_bps"])
            trials.append({"style": style, "entry_z": entry, **slim_sim(result)})
        winner = max(trials, key=lambda v: (v["net_pnl_per_100_gross"], -v["entry_z"]))
        row["metrics"]["validation_templates"] = trials
        row["metrics"]["frozen_template"] = {"style": winner["style"], "entry_z": winner["entry_z"],
            "validation_pnl_before_funding": winner["net_pnl_per_100_gross"], "selected_without_funding": True}
        # Candidates are frozen here; final results cannot change membership/order.
        candidates.append(row)
    # Limit heavy public funding/book requests, diversity selected on formation.
    frozen, clusters, asset_uses = [], {}, {}
    for row in candidates:
        cluster = tuple(row["metrics"].get("formation_factor_clusters", [row["metrics"]["classification"]["cluster"]]))
        if clusters.get(cluster, 0) >= 3 or any(asset_uses.get(row[k], 0) >= 2 for k in ("asset_a", "asset_b")):
            continue
        clusters[cluster] = clusters.get(cluster, 0) + 1
        for key in ("asset_a", "asset_b"):
            asset_uses[row[key]] = asset_uses.get(row[key], 0) + 1
        frozen.append(row)
        row["metrics"]["frozen_rank"] = len(frozen)
        if len(frozen) >= 15:
            break
    return rows, frozen, arrays, {"train_end": train, "validation_end": validation, "n": n,
        "formation_end_ms": start + train * HOUR, "validation_end_ms": start + validation * HOUR,
        "hypotheses": len(pairs), "models_tested": len(selected), "templates_per_model": 6,
        "candidate_selection": "Formation ranking; six fixed templates selected on validation before final holdout; no funding in template selection.",
        "adjustment": "BY over all unordered formation cointegration hypotheses, including untested p=1. Strategy returns are exploratory; no multiple-testing-adjusted profit claim."}


def confirm(row, a, b, config, start, end, split, funding, execution):
    n, cut, train = split["n"], split["validation_end"], split["train_end"]
    times = np.arange(start + HOUR, end + HOUR, HOUR)
    model, template = row["metrics"]["model"], row["metrics"]["frozen_template"]
    kwargs = (model, template["style"], template["entry_z"], config["fee_bps"], config["slippage_bps"])
    validation = simulate(a[train:cut], b[train:cut], times[train:cut], *kwargs, funding)
    test = simulate(a[cut:], b[cut:], times[cut:], *kwargs, funding)
    stress = simulate(a[cut:], b[cut:], times[cut:], *kwargs, funding, 2)
    ci = bootstrap_daily(test["increments"], int(digest([row["asset_a"], row["asset_b"], end])[:8], 16))
    metrics = row["metrics"]
    metrics["final_holdout"] = slim_sim(test)
    metrics["validation_with_funding"] = slim_sim(validation)
    metrics["double_execution_costs"] = slim_sim(stress)
    metrics["bootstrap"] = ci
    metrics["execution"] = execution
    folds = []
    for fraction in (.4, .6):
        lo = int(n * fraction)
        hi = int(n * (fraction + .2))
        try:
            fold_model = fit_model(a[:lo], b[:lo])
            if not fold_model["eligible"]:
                folds.append({"train_end_ms": int(times[lo - 1]), "reason": fold_model["reason"]})
                continue
            # Fixed beforehand: no earlier fold uses a template chosen later.
            fold_result = simulate(a[lo:hi], b[lo:hi], times[lo:hi], fold_model, "mean_reversion", 2.0,
                config["fee_bps"], config["slippage_bps"], funding)
            folds.append({"train_end_ms": int(times[lo - 1]), "test_end_ms": int(times[hi - 1]),
                "hedge": fold_model["hedge"], "template": "fixed mean_reversion z=2", **slim_sim(fold_result)})
        except (ValueError, np.linalg.LinAlgError, OverflowError) as error:
            folds.append({"reason": str(error)[:180]})
    metrics["walk_forward_robustness"] = folds
    metrics["windows"] = {str(d): window_metrics(a[-d * 24:], b[-d * 24:]) for d in (30, 90, 180) if n >= d * 24}
    metrics["daily"] = daily_confirmation(a, b, start)
    for name, lo, hi in (("validation", train, cut), ("final", cut, n)):
        metrics[name + "_relationship"] = window_metrics(a[lo:hi], b[lo:hi])
    current = None
    valid = np.where(np.isfinite(a) & np.isfinite(b))[0]
    if len(valid):
        i = int(valid[-1]); pa, pb = float(a[i]), float(b[i])
        z = (math.log(pa) - model["intercept"] - model["hedge"] * math.log(pb) - model["mean"]) / model["sigma"]
        sign = (-1 if z > 0 else 1) * (1 if template["style"] == "mean_reversion" else -1)
        current = {"as_of_ms": int(times[i]), "price_a": pa, "price_b": pb, "z": z,
            "signal": template["entry_z"] <= abs(z) < 4 and i == n - 1,
            "side_a": "long" if sign > 0 else "short", "side_b": "short" if sign > 0 else "long",
            "units_a_per_100_gross": sign * 100 / (1 + model["hedge"]) / pa,
            "units_b_per_100_gross": -sign * 100 * model["hedge"] / (1 + model["hedge"]) / pb,
            "notional_b_per_a": model["hedge"], "leverage": 1,
            "invalidation": "Residual |z| >= 4.5, $5 loss per $100 initial gross, 168-hour max hold; simulated exits occur at next hourly close."}
    metrics["setup"] = current
    reasons = []
    if model["family_adjusted_p"] > .05:
        reasons.append("Formation cointegration fails full-family BY 5% threshold")
    if config["days"] < 90:
        reasons.append("Short study; at least 90 requested days required")
    for label, lo, hi in (("validation", train, cut), ("final", cut, n)):
        if window_metrics(a[lo:hi], b[lo:hi])["return_coverage"] < config["min_coverage"]:
            reasons.append(label + " coverage below minimum")
    if test["trades"] < 5:
        reasons.append("Fewer than five final-period trades")
    if not test["funding_complete"] or not validation["funding_complete"]:
        reasons.append("Missing historical funding while positions open")
    if test["gap_exits"] or validation["gap_exits"]:
        reasons.append("Open position crossed a history gap")
    if test["open_position_at_end"] or validation["open_position_at_end"]:
        reasons.append("Missing final close prevented boundary liquidation")
    if validation["net_pnl_per_100_gross"] <= 0 or test["net_pnl_per_100_gross"] <= 0 or stress["net_pnl_per_100_gross"] <= 0:
        reasons.append("Not positive after costs in validation, holdout, and doubled-cost holdout")
    if not execution.get("liquid"):
        reasons.append("Current liquidity/book checks unavailable or below minimum")
    metrics["confirmation_failures"] = reasons
    metrics["evidence"] = "passes_declared_research_gates" if not reasons else "exploratory"
    # Statistical gates are a shortlist, not independent strategy validation.
    row["status"] = "research_shortlist" if not reasons else "exploratory"
    normalized, residual = [], []
    if len(valid):
        ia = int(valid[0])
        sampled = set(valid[::max(1, len(valid) // 1800)].tolist()) | {int(valid[-1])}
        gaps = np.where(~(np.isfinite(a) & np.isfinite(b)))[0]
        for i in gaps:
            for j in (i - 1, i, i + 1):
                if 0 <= j < n:
                    sampled.add(j)
        for i in sorted(sampled):
            if not np.isfinite(a[i]) or not np.isfinite(b[i]):
                normalized.append([int(times[i]), None, None])
                residual.append([int(times[i]), None])
                continue
            normalized.append([int(times[i]), float(a[i] / a[ia] * 100), float(b[i] / b[ia] * 100)])
            residual.append([int(times[i]), float((math.log(a[i]) - model["intercept"] - model["hedge"] * math.log(b[i]) - model["mean"]) / model["sigma"])])
    row["detail"] = clean({"normalized_prices": normalized, "spread_z": residual, "final_equity": test["curve"],
        "final_trades": test["trade_log"], "validation_equity": validation["curve"],
        "catalysts": {"status": "manual_review_required", "note": "Check company events, dividends, splits and instrument definitions before a trade; no news claim is inferred from prices."}})
    return clean(row)
