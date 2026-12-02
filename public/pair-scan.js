import {
  resultCsv,
  scanConfig,
  scanEscape as esc,
  scanNumber as num,
} from "./lib/pair-scan.js?v=20261202-scan1";
const UTC = (value) =>
  value
    ? new Date(value).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC")
    : "—";
const percent = (v) => typeof v === "number" ? num(v * 100, 1) + "%" : "—";
const pvalue = (v) =>
  typeof v !== "number" || !Number.isFinite(v)
    ? "—"
    : v === 0
    ? "≈0"
    : v < .0001
    ? v.toExponential(2)
    : v.toFixed(4);
export function createPairScanView({ client, onOpenBeta, onOpenPair }) {
  const root = document.getElementById("pair-scan-view");
  root.innerHTML =
    `<div class="section-header"><div class="section-title"><h2>PAIR SCAN</h2><span class="hint">ALL-ASSET PAIR RESEARCH</span></div><button id="scan-start">RUN SCAN</button></div>
  <div class="beta-controls"><label>STUDY · DAYS<input id="scan-days" type="number" min="30" max="365" value="180"/></label><label>FEE · BPS / LEG<input id="scan-fee" type="number" min="0" max="100" step=".1" value="4"/></label><label>SLIPPAGE · BPS / LEG<input id="scan-slip" type="number" min="0" max="500" step=".1" value="5"/></label><label>MIN COVERAGE · %<input id="scan-coverage" type="number" min="50" max="100" value="90"/></label></div>
  <details><summary>ADVANCED SETTINGS</summary><div class="beta-controls"><label>MIN 24H VOLUME · USD<input id="scan-volume" type="number" min="0" max="10000000000" value="100000"/></label><label>FORMATION MODELS · MAX<input id="scan-limit" type="number" min="1" max="200" value="100"/></label><label>OPTIONAL ASSET IDS<input id="scan-assets" placeholder="ALL ACTIVE · or xyz:NVDA, xyz:AMD"/></label></div><p class="hint">Hourly completed trade candles. Default: every active TradFi asset. Custom subsets are labeled. Each asset is fetched once; cold history can take an hour or longer. Scans run privately on the server and continue after you close this page. Costs are assumptions, per leg at entry and exit. No orders are placed.</p></details>
  <div class="scan-run-bar"><label>SAVED RUN<select id="scan-runs"><option>No saved runs</option></select></label><button id="scan-refresh">REFRESH</button><button id="scan-cancel" hidden>CANCEL RUN</button><button id="scan-json" disabled>REPORT JSON</button><button id="scan-csv" disabled>ALL PAIRS CSV</button></div>
  <p id="scan-status" class="message" role="status">Loading saved scans…</p><p id="scan-progress" class="hint"></p><div id="scan-summary" class="beta-metrics"></div>
  <details id="scan-coverage-panel" hidden><summary>ASSET COVERAGE & EXCLUSIONS</summary><div id="scan-asset-coverage" class="beta-table-scroll"></div></details>
  <div id="scan-results" hidden><div class="scan-run-bar"><label>SHOW<select id="scan-filter"><option value="frozen">FROZEN RESEARCH CANDIDATES</option><option value="shortlist">PASSED RESEARCH GATES</option><option value="all">ALL PAIRS · FORMATION ORDER</option><option value="basis">CROSS-VENUE BASIS</option><option value="excluded">EXCLUDED</option></select></label><button id="scan-prev">PREVIOUS</button><span id="scan-page" class="hint"></span><button id="scan-next">NEXT</button></div>
  <div class="beta-table-scroll"><table class="market-table scan-table"><thead><tr><th>PAIR · A / B</th><th>TYPE</th><th>β · UP / DOWN</th><th>CORRELATION</th><th>COVERAGE</th><th>ADJUSTED p</th><th>FINAL P&L / $100</th><th>EVIDENCE</th></tr></thead><tbody id="scan-rows"></tbody></table></div></div>
  <section id="scan-detail" hidden><div class="section-header"><h3 id="scan-detail-title"></h3><div><button id="scan-beta">OPEN BETA</button> <button id="scan-pair">PREPARE PAIR</button></div></div><p id="scan-detail-status" class="hint"></p><div id="scan-detail-metrics" class="beta-metrics"></div><p id="scan-setup" class="beta-insight"></p><div class="scan-run-bar"><label>CHART<select id="scan-chart-mode"><option value="normalized_prices">OVERLAID PRICES · START 100</option><option value="spread_z">FROZEN SPREAD · Z SCORE</option><option value="final_equity">FINAL HOLDOUT · NET P&L / $100 GROSS</option><option value="validation_equity">VALIDATION · NET P&L / $100 GROSS</option></select></label><button id="scan-fit">FIT CHART</button></div><p id="scan-chart-note" class="hint"></p><div id="scan-chart" class="beta-price-chart"></div><div id="scan-evidence"></div><details><summary>COMPLETE PAIR EVIDENCE</summary><pre id="scan-raw"></pre></details></section>
  <details class="beta-method"><summary>METHOD & LIMITS</summary><p>Every unordered pair is screened in both directions using matching consecutive hourly percentage returns. Upside/downside split by the reference asset’s sign. Missing or quiet candles are not filled. Beta is a centered regression slope with intercept; correlation and beta are descriptive, not profit predictions. Formation ranking uses positive correlation, coverage and beta stability. 60% formation / 20% validation / 20% final holdout, fixed in UTC before fetching data. Only the formation shortlist gets heavy tests; untested pairs count in the full statistical family.</p><p>Engle–Granger tests use log prices in the longest contiguous formation block, a fixed 8-hour lag, and I(1) checks. BY adjustment covers all unordered formation cointegration hypotheses, including untested p=1. It does not correct the strategy template search, repeated scans, or guarantee profitability. Same-underlying basis pairs, known leveraged daily-reset products and synthetic pre-IPO contracts are separated or excluded from the strategy shortlist. Sector labels and symbol aliases require manual verification.</p><p>Six fixed templates: mean reversion or relative strength, at |z| 1.5 / 2 / 2.5. Validation selects the template before final-period performance is examined. The frozen shortlist keeps its formation order and a diversity cap. Historical funding does not influence template selection; validation and final performance are then recalculated with available funding. Two additional walk-forward checks use a predeclared mean-reversion z=2 template and prefix-only models. They are exploratory robustness checks. Descriptive 3-day-block bootstrap intervals are unadjusted.</p><p>Fixed units per trade, $100 initial gross notional across both legs, 1× exposure. A close signal executes at the next hourly close plus fees/slippage. Exit on mean crossing/reversal, a $5 trade loss, |z|≥4.5, or 168 hours; exits can overshoot at the next close. Each study segment starts flat and liquidates at its final available boundary; missing final prices invalidate that check. Funding uses actual hourly rates with hourly trade close as an estimated oracle price. Settlement timestamps up to 60 seconds after the hour map to the nominal hour; execution versus settlement ordering within that minute is approximated. Historical execution, oracle basis, market impact, liquidation, collateral, dividends and corporate actions are not fully reconstructed.</p><p>Research gates require adjusted formation p≤.05, at least 90 requested days, sufficient validation/final coverage, five final trades, complete in-position funding, no position gaps, positive validation/final/double-cost final P&L and current liquidity checks. Passing means a research shortlist, not independently verified profitability. No qualifying pairs is a valid result. No automated orders, recurring scans or notifications. Data snapshots, hashes, configuration and results are saved privately for reproducibility.</p></details>`;
  const $ = (id) => document.getElementById("scan-" + id);
  let active = false,
    busy = false,
    exporting = false,
    runs = [],
    run = null,
    rows = [],
    selected = null,
    page = 0,
    total = 0,
    chart = null,
    chartSeries = [],
    detailGeneration = 0,
    fetchVersion = 0;
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem("hyperdata.pair-scan.v1") ?? "{}");
  } catch {}
  const cachedConfig = saved.config;
  if (cachedConfig) applyConfig(cachedConfig);
  function applyConfig(c) {
    $("days").value = c.days;
    $("fee").value = c.fee_bps;
    $("slip").value = c.slippage_bps;
    $("coverage").value = c.min_coverage * 100;
    $("volume").value = c.min_volume;
    $("limit").value = c.research_limit;
    $("assets").value = (c.assets ?? []).join(", ");
  }
  function cache() {
    try {
      localStorage.setItem("hyperdata.pair-scan.v1", JSON.stringify(saved));
    } catch {}
  }
  function config() {
    const assets = $("assets").value.split(/[\s,]+/).filter(Boolean);
    return scanConfig({
      days: $("days").value,
      fee_bps: $("fee").value,
      slippage_bps: $("slip").value,
      min_coverage: Number($("coverage").value) / 100,
      min_volume: $("volume").value,
      research_limit: $("limit").value,
      ...(assets.length ? { assets } : {}),
    });
  }
  function status(text, error = false) {
    $("status").textContent = text;
    $("status").dataset.error = String(error);
  }
  function check(r) {
    if (r.error) throw Error(r.error.message ?? "Private scan request failed");
    return r.data;
  }
  async function refresh(force = false) {
    if (busy || !client || !active && !force) return;
    busy = true;
    try {
      runs = check(
        await client.from("pair_scan_runs").select("*").order("created_at", {
          ascending: false,
        }).limit(40),
      );
      const old = run, chosen = $("runs").value || saved.run;
      run = runs.find((r) => r.id === chosen) ?? runs[0] ?? null;
      $("runs").innerHTML = runs.map((r) =>
        `<option value="${esc(r.id)}">${esc(UTC(r.created_at))} · ${
          esc(r.state)
        } · ${r.universe.length} ASSETS</option>`
      ).join("") || "<option>No saved runs</option>";
      if (run) {
        $("runs").value = run.id;
      }
      const changed = old?.id !== run?.id || old?.state !== run?.state;
      if (run && !cachedConfig && !saved.config) {
        applyConfig({
          ...run.config,
          ...(run.config.scope === "custom" ? { assets: run.universe } : {}),
        });
      }
      renderRun();
      if (changed) {
        detailGeneration++;
        page = 0;
        selected = null;
        $("detail").hidden = true;
        await loadRows();
      }
    } catch (e) {
      status(e.message, true);
    } finally {
      busy = false;
    }
  }
  function renderRun() {
    const running = runs.some((r) => ["running", "queued"].includes(r.state));
    $("start").disabled = running;
    $("cancel").hidden = !run || !["queued", "running"].includes(run.state);
    $("json").disabled = exporting || !run || run.state !== "completed";
    $("csv").disabled = $("json").disabled;
    if (!run) {
      status("Ready. Run an all-active-assets study.");
      return;
    }
    saved.run = run.id;
    cache();
    const p = run.progress ?? {}, s = run.summary ?? {};
    const stale = run.state === "running" &&
      Date.now() - new Date(run.heartbeat_at).getTime() > 120000;
    status(
      `${run.state.toUpperCase()} · ${
        p.phase?.replaceAll("_", " ") ?? "queued"
      }${stale ? " · WORKER HEARTBEAT DELAYED; CHECK SERVER" : ""}${
        run.last_error ? " · " + run.last_error : ""
      }`,
      run.state === "failed" || stale,
    );
    $("progress").textContent = `AS OF ${
      UTC(run.as_of)
    } · ${run.config.days} DAYS · 1h · ${run.universe.length} ASSETS · ${
      run.config.scope === "custom" ? "CUSTOM SUBSET" : "ALL ACTIVE TRADFI"
    } · ${p.assets_done ?? 0}/${
      p.assets_total ?? run.universe.length
    } histories · ${p.pairs_done ?? 0}/${
      p.pairs_total ?? run.universe.length * (run.universe.length - 1) / 2
    } pairs${p.current_asset ? " · " + p.current_asset : ""}${
      p.models_total ? ` · models ${p.models_done ?? 0}/${p.models_total}` : ""
    }${
      p.evidence_assets_total
        ? ` · evidence ${
          p.evidence_assets_done ?? 0
        }/${p.evidence_assets_total}`
        : ""
    }${run.cancel_requested ? " · CANCELLATION REQUESTED" : ""}`;
    $("summary").innerHTML = run.state === "completed"
      ? [
        ["PAIRS / DIRECTIONS", `${s.pairs} / ${s.directions}`],
        ["FORMATION TESTS", s.formation_models_tested],
        ["FROZEN CANDIDATES", s.frozen_candidates?.length ?? 0],
        ["PASSED RESEARCH GATES", s.research_shortlist],
        ["EXCLUDED / BASIS", `${s.excluded_pairs} / ${s.basis_pairs}`],
      ].map(([k, v]) =>
        `<div><small>${esc(k)}</small><strong>${esc(v)}</strong></div>`
      ).join("")
      : "";
    if (run.state === "completed" && s.research_shortlist === 0) {
      status(
        "COMPLETED · NO PAIRS PASSED ALL RESEARCH GATES. Exploratory relationships and exclusions are available below.",
      );
    }
    $("coverage-panel").hidden = run.state !== "completed";
    if (run.state === "completed") {
      $("asset-coverage").innerHTML =
        `<table class="market-table"><thead><tr><th>ASSET</th><th>HOURLY COVERAGE</th><th>ACTUAL FIRST / LAST · UTC</th><th>FETCH ERROR</th></tr></thead><tbody>${
          (s.coverage ?? []).map((x) =>
            `<tr><td>${esc(x.asset)}</td><td>${
              percent(x.coverage.fraction)
            } · ${x.coverage.count}/${x.coverage.expected}</td><td>${
              esc(UTC(x.coverage.first_ms))
            } / ${esc(UTC(x.coverage.last_ms))}</td><td>${
              esc(x.coverage.error ?? "—")
            }</td></tr>`
          ).join("")
        }</tbody></table>`;
    }
    $("results").hidden = run.state !== "completed";
  }
  async function loadRows() {
    const version = ++fetchVersion;
    if (!run || run.state !== "completed") return;
    const id = run.id;
    let query = client.from("pair_scan_results").select(
      "asset_a,asset_b,classification,status,score,metrics",
      { count: "exact" },
    ).eq("run_id", id);
    const filter = $("filter").value;
    if (filter === "frozen") {
      query = query.not("metrics->>frozen_rank", "is", null);
    }
    if (filter === "shortlist") {
      query = query.eq("status", "research_shortlist");
    }
    if (filter === "basis") query = query.eq("status", "basis");
    if (filter === "excluded") query = query.eq("status", "excluded");
    const response = await query.order("score", {
      ascending: false,
      nullsFirst: false,
    }).order("asset_a").order("asset_b").range(page * 50, page * 50 + 49);
    if (version !== fetchVersion || run.id !== id) return;
    rows = check(response);
    total = response.count ?? rows.length;
    $("page").textContent = `${total ? Math.min(page * 50 + 1, total) : 0}–${
      Math.min((page + 1) * 50, total)
    } OF ${total}`;
    $("prev").disabled = page === 0;
    $("next").disabled = (page + 1) * 50 >= total;
    $("rows").innerHTML = rows.length
      ? rows.map((r, i) => {
        const m = r.metrics, f = m.formation.a_on_b;
        return `<tr><td><button data-scan-row="${i}">${esc(r.asset_a)} / ${
          esc(r.asset_b)
        }</button></td><td>${
          esc(r.classification.replaceAll("_", " "))
        }</td><td>${num(f.up.beta)} / ${num(f.down.beta)}</td><td>${
          num(f.overall.correlation, 3)
        }</td><td>${percent(m.formation.return_coverage)}</td><td>${
          pvalue(m.model?.family_adjusted_p)
        }</td><td>${num(m.final_holdout?.net_pnl_per_100_gross)}</td><td>${
          esc(r.status.replaceAll("_", " "))
        }</td></tr>`;
      }).join("")
      : '<tr><td colspan="8">No pairs in this category.</td></tr>';
  }
  function metric(k, v) {
    return `<div><small>${esc(k)}</small><strong>${esc(v)}</strong></div>`;
  }
  async function detail(row) {
    const generation = ++detailGeneration;
    const id = run.id;
    const data = check(
      await client.from("pair_scan_results").select("*").eq("run_id", id).eq(
        "asset_a",
        row.asset_a,
      ).eq("asset_b", row.asset_b).single(),
    );
    if (run.id !== id || generation !== detailGeneration) return;
    selected = data;
    const m = data.metrics,
      model = m.model ?? {},
      test = m.final_holdout ?? {},
      setup = m.setup;
    $("detail").hidden = false;
    $("detail-title").textContent = data.asset_a + " / " + data.asset_b;
    $("detail-status").textContent = [
      ...(m.exclusions ?? []),
      ...(m.confirmation_failures ?? []),
      ...(!model.eligible && model.reason ? [model.reason] : []),
    ].join(" · ") ||
      "Formation research candidate. See statistical and execution limits below.";
    $("detail-metrics").innerHTML =
      metric("FORMATION β A / B", num(m.formation.a_on_b.overall.beta)) +
      metric("LOG NOTIONAL HEDGE B / A", num(model.hedge, 3)) +
      metric(
        "RAW / FAMILY p",
        pvalue(model.raw_p) + " / " + pvalue(model.family_adjusted_p),
      ) + metric("FINAL NET / $100 GROSS", num(test.net_pnl_per_100_gross)) +
      metric(
        "FINAL TRADES / DRAWDOWN",
        (test.trades ?? "—") + " / " + percent(test.max_drawdown),
      ) + metric("FINAL FEES + SLIPPAGE", num(test.costs)) +
      metric("ESTIMATED FUNDING P&L", num(test.funding_pnl)) +
      metric(
        "A / B · SNAPSHOT PRICES",
        num(setup?.price_a, 4) + " / " + num(setup?.price_b, 4),
      );
    $("setup").textContent = setup
      ? `Snapshot ${UTC(setup.as_of_ms)} · z ${num(setup.z)} · ${
        setup.signal
          ? "ENTRY BAND REACHED AT SNAPSHOT"
          : "OUTSIDE DECLARED ENTRY BAND"
      } · illustrative $100 gross: ${setup.side_a} ${
        num(Math.abs(setup.units_a_per_100_gross), 6)
      } ${data.asset_a}, ${setup.side_b} ${
        num(Math.abs(setup.units_b_per_100_gross), 6)
      } ${data.asset_b}. These are research quantities, with 1× exposure. Refresh current market data and review catalysts before acting.`
      : "No frozen strategy or entry quantities for this pair.";
    const sections = [];
    const windows = Object.entries(m.windows ?? {});
    if (windows.length) {
      sections.push(
        `<h4>RELATIONSHIP WINDOWS · DESCRIPTIVE</h4><table class="market-table"><thead><tr><th>DAYS</th><th>β A / B</th><th>UP / DOWN β</th><th>CORRELATION</th><th>COVERAGE</th></tr></thead><tbody>${
          windows.map(([d, w]) =>
            `<tr><td>${d}</td><td>${num(w.a_on_b.overall.beta)}</td><td>${
              num(w.a_on_b.up.beta)
            } / ${num(w.a_on_b.down.beta)}</td><td>${
              num(w.a_on_b.overall.correlation, 3)
            }</td><td>${percent(w.return_coverage)}</td></tr>`
          ).join("")
        }</tbody></table>`,
      );
    }
    if (m.frozen_template) {
      sections.push(
        `<p class="hint">FROZEN TEMPLATE: ${
          esc(m.frozen_template.style)
        } · ENTRY |z| ${m.frozen_template.entry_z} · formation rank ${m.frozen_rank}. Validation net incl. estimated funding: ${
          num(m.validation_with_funding?.net_pnl_per_100_gross)
        } per $100 gross. Double-cost final: ${
          num(m.double_execution_costs?.net_pnl_per_100_gross)
        }. Missing funding position-hours: ${
          test.funding_missing_position_hours ?? "—"
        }. Current liquidity: ${
          m.execution?.liquid
            ? "PASSED AT CAPTURE"
            : "UNAVAILABLE / BELOW MINIMUM"
        }. News / corporate actions: MANUAL REVIEW REQUIRED.</p>`,
      );
    }
    if (m.walk_forward_robustness?.length) {
      sections.push(
        `<details><summary>WALK-FORWARD & EXECUTION EVIDENCE</summary><p class="hint">Formation ends ${
          esc(UTC(run.summary.split?.formation_end_ms))
        }; validation ends ${
          esc(UTC(run.summary.split?.validation_end_ms))
        }; final ends ${
          esc(UTC(run.as_of))
        }. Complete-linkage formation return clusters (minimum within-cluster correlation 0.8): ${
          esc((m.formation_factor_clusters ?? []).join(" / "))
        }. Up to three candidates per cluster pair, two uses per asset.</p><table class="market-table"><thead><tr><th>PREFIX TRAIN ENDS</th><th>NEXT WINDOW ENDS</th><th>NET / $100</th><th>TRADES</th><th>FUNDING COMPLETE</th></tr></thead><tbody>${
          m.walk_forward_robustness.map((f) =>
            `<tr><td>${esc(UTC(f.train_end_ms))}</td><td>${
              esc(UTC(f.test_end_ms))
            }</td><td>${num(f.net_pnl_per_100_gross)}</td><td>${
              esc(f.trades ?? f.reason ?? "—")
            }</td><td>${
              f.funding_complete === true
                ? "YES"
                : f.funding_complete === false
                ? "NO"
                : "—"
            }</td></tr>`
          ).join("")
        }</tbody></table><p class="hint">${
          m.bootstrap
            ? `Descriptive daily-mean P&L 95% interval: ${
              m.bootstrap.daily_mean_95_interval.map((v) => num(v, 4)).join(
                " to ",
              )
            } USD per $100 initial gross. ${esc(m.bootstrap.note)}`
            : "Too few complete final-period days for a bootstrap interval."
        }</p>${
          (m.execution?.legs ?? []).map((l) =>
            `<p class="hint">${esc(l.asset)} · 24h volume $${
              num(l.volume_24h_usd, 0)
            } · captured ${esc(UTC(l.book?.observed_ms))} · spread ${
              num(l.book?.spread_bps)
            } bps · displayed depth within 50 bps: $${
              (l.book?.depth_50bps_usd ?? []).map((v) => num(v, 0)).join(
                " / ",
              ) || "—"
            }. ${esc(l.book?.error ?? "")}</p>`
          ).join("")
        }</details>`,
      );
    }
    $("evidence").innerHTML = sections.join("");
    $("raw").textContent = JSON.stringify(
      {
        ...data,
        detail: data.detail
          ? {
            ...data.detail,
            normalized_prices: "See report JSON",
            spread_z: "See report JSON",
            final_equity: "See report JSON",
            validation_equity: "See report JSON",
          }
          : null,
      },
      null,
      2,
    );
    renderChart();
    $("detail").scrollIntoView({ behavior: "smooth", block: "start" });
  }
  function renderChart() {
    chart?.remove();
    chart = null;
    chartSeries = [];
    const mode = $("chart-mode").value, data = selected?.detail?.[mode] ?? [];
    $("chart-note").textContent = mode === "normalized_prices"
      ? "A green · B purple · completed hourly trade closes. Some long series are sampled for display only; calculations use every valid hourly candle."
      : mode === "spread_z"
      ? "Log residual under frozen formation coefficients, in formation standard deviations. Actual missing time remains a gap."
      : "Estimated fixed-unit net P&L per $100 initial gross exposure, including configured execution costs and available funding. Independent segment starts flat; final boundary closes positions.";
    $("chart").hidden = !data.length;
    if (!data.length) return;
    const lib = window.LightweightCharts;
    if (!lib?.LineSeries) {
      $("chart-note").textContent =
        "Chart library unavailable; reload to retry.";
      return;
    }
    chart = lib.createChart($("chart"), {
      autoSize: true,
      height: 400,
      layout: {
        background: { type: "solid", color: "#101214" },
        textColor: "#a8afb7",
      },
      grid: {
        vertLines: { color: "#ffffff0a" },
        horzLines: { color: "#ffffff0a" },
      },
      timeScale: { timeVisible: true, minBarSpacing: .02 },
      crosshair: { mode: lib.CrosshairMode.Normal },
    });
    const columns = mode === "normalized_prices" ? [1, 2] : [1];
    for (const col of columns) {
      const s = chart.addSeries(lib.LineSeries, {
        color: col === 1 ? "#20d6a5" : "#ae91ff",
        lineWidth: 2,
        lastValueVisible: false,
        priceLineVisible: false,
      });
      s.setData(
        data.map((
          r,
        ) => (r[col] === null
          ? { time: r[0] / 1000 }
          : { time: r[0] / 1000, value: r[col] })
        ),
      );
      chartSeries.push(s);
    }
    chart.timeScale().fitContent();
  }
  async function exported(all) {
    if (exporting) return;
    exporting = true;
    renderRun();
    try {
      const id = run.id, snapshot = structuredClone(run);
      let data = [], offset = 0;
      do {
        let query = client.from("pair_scan_results").select(
          all ? "asset_a,asset_b,classification,status,score,metrics" : "*",
        ).eq("run_id", id);
        if (!all) query = query.not("metrics->>frozen_rank", "is", null);
        const r = check(
          await query.order("asset_a").order("asset_b").range(
            offset,
            offset + 199,
          ),
        );
        data.push(...(all ? r : r.filter((x) => x.metrics.frozen_rank)));
        if (r.length < 200) break;
        offset += 200;
      } while (offset < 125000);
      const body = all
          ? resultCsv(data)
          : JSON.stringify({ run: snapshot, candidates: data }, null, 2),
        url = URL.createObjectURL(
          new Blob([body], { type: all ? "text/csv" : "application/json" }),
        );
      const a = document.createElement("a");
      a.href = url;
      a.download = `pair-scan-${id}.${all ? "csv" : "json"}`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } finally {
      exporting = false;
      renderRun();
    }
  }
  function action(fn) {
    return async () => {
      try {
        await fn();
      } catch (e) {
        status(e.message, true);
      }
    };
  }
  $("start").onclick = action(async () => {
    const c = config();
    $("start").disabled = true;
    try {
      const id = check(await client.rpc("start_pair_scan", { p_config: c }));
      saved = { ...saved, config: c, run: id };
      cache();
      $("runs").value = "";
      run = null;
      await refresh(true);
    } finally {
      $("start").disabled = runs.some((r) =>
        ["queued", "running"].includes(r.state)
      );
    }
  });
  $("cancel").onclick = action(async () => {
    check(await client.rpc("cancel_pair_scan", { p_run: run.id }));
    await refresh(true);
  });
  $("runs").onchange = action(async () => {
    saved.run = $("runs").value;
    cache();
    await refresh(true);
  });
  $("filter").onchange = action(async () => {
    page = 0;
    await loadRows();
  });
  $("prev").onclick = action(async () => {
    page = Math.max(0, page - 1);
    await loadRows();
  });
  $("next").onclick = action(async () => {
    page++;
    await loadRows();
  });
  $("rows").addEventListener("click", (e) => {
    const b = e.target.closest("[data-scan-row]");
    if (b) void action(() => detail(rows[Number(b.dataset.scanRow)]))();
  });
  $("refresh").onclick = action(() => refresh(true));
  $("json").onclick = action(() => exported(false));
  $("csv").onclick = action(() => exported(true));
  $("chart-mode").onchange = renderChart;
  $("fit").onclick = () => chart?.timeScale().fitContent();
  $("beta").onclick = () => {
    if (selected) {
      onOpenBeta({
        assetA: selected.asset_a,
        assetB: selected.asset_b,
        interval: "1h",
        start: new Date(run.as_of).getTime() - run.config.days * 86400000,
        end: new Date(run.as_of).getTime(),
        live: false,
        range: null,
      });
    }
  };
  $("pair").onclick = () => {
    if (selected) {
      onOpenPair({ assetA: selected.asset_a, assetB: selected.asset_b });
    }
  };
  for (
    const id of ["days", "fee", "slip", "coverage", "volume", "limit", "assets"]
  ) {
    $(id).addEventListener("change", () => {
      try {
        saved.config = config();
        cache();
      } catch (e) {
        status(e.message, true);
      }
    });
  }
  setInterval(() => {
    if (active && !document.hidden) void refresh();
  }, 5000);
  return {
    setActive(next) {
      active = next;
      if (next) {
        void refresh();
        requestAnimationFrame(() => chart?.timeScale().fitContent());
      }
    },
  };
}
