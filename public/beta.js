import { AssetPicker } from "./asset-picker.js?v=20261114-pair3";
import { displayAssetSymbol } from "./lib/assets.js?v=20261123-tradfi1";
import {
  alignBetaPrices,
  BETA_INTERVALS,
  betaAnalysis,
  betaPreferences,
  betaRequest,
  fetchBetaHistory,
} from "./lib/beta.js?v=20261202-beta1";
import { createBetaCharts } from "./beta-chart.js?v=20261202-beta1";
const CACHE = "hyperdata.beta.view.v1";
const escape = (x) =>
  String(x).replace(
    /[&<>"']/g,
    (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[c]),
  );
const num = (x, d = 2) =>
  x === null || !Number.isFinite(x) ? "—" : x.toFixed(d);
const pct = (x) => x === null ? "—" : num(x * 100) + "%";
const utc = (x) =>
  new Date(x).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
const inputDate = (x) => new Date(x).toISOString().slice(0, 16);
const picker = (id, label) =>
  `<label>${label}<div id="beta-picker-${id}" class="asset-picker"><input data-asset-input aria-label="${label}" placeholder="SEARCH ASSET" autocomplete="off" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="beta-options-${id}"/><input data-asset-value type="hidden"/><div id="beta-options-${id}" data-asset-list class="asset-picker-list" role="listbox" hidden></div></div></label>`;
export function createBetaView({ client, getCatalog }) {
  const root = document.getElementById("beta-view");
  root.innerHTML =
    `<div class="section-header"><div class="section-title"><h2>BETA</h2><span class="hint">UPSIDE & DOWNSIDE SENSITIVITY</span></div><span id="beta-save-status" class="hint" role="status"></span></div>
 <div class="beta-assets">${
      picker("a", "ASSET A · MEASURED")
    }<button id="beta-swap" type="button" aria-label="Swap measured and reference assets">⇄</button>${
      picker("b", "ASSET B · REFERENCE")
    }</div>
 <div class="beta-controls"><label>CANDLE SIZE<select id="beta-interval">${
      BETA_INTERVALS.map((x) =>
        `<option value="${x.value}">${
          x.value === "1M" ? "1 MONTH" : x.value
        }</option>`
      ).join("")
    }<option value="custom">CUSTOM MINUTES</option></select></label><label id="beta-custom-label" hidden>MINUTES<input id="beta-custom" type="number" min="1" max="43200" step="1"/></label><label>START · UTC<input id="beta-start" type="datetime-local" step="60"/></label><label>END · UTC<input id="beta-end" type="datetime-local" step="60"/></label><label class="beta-live"><input id="beta-live" type="checkbox"/>THROUGH NOW</label><button id="beta-run" type="button">ANALYZE</button></div>
 <div class="beta-presets" aria-label="Analysis lookback presets">${
      [7, 30, 90, 180, 365].map((d) =>
        `<button type="button" data-beta-days="${d}">${
          d === 365 ? "1 YEAR" : d + " DAYS"
        }</button>`
      ).join("")
    }</div>
 <p id="beta-status" class="message" role="status">Loading your saved comparison…</p><p id="beta-coverage" class="hint"></p>
 <div id="beta-results" hidden><div id="beta-metrics" class="beta-metrics"></div><p id="beta-insight" class="beta-insight"></p>
 <div class="beta-chart-heading"><div class="beta-chart-tabs" role="tablist" aria-label="Comparison chart"><button id="beta-prices-tab" type="button" role="tab" aria-controls="beta-prices">OVERLAID PRICES</button><button id="beta-scatter-tab" type="button" role="tab" aria-controls="beta-scatter">RETURN SCATTER</button></div><div class="beta-chart-actions"><button id="beta-visible" type="button">ANALYZE VISIBLE RANGE</button><button id="beta-fit" type="button">FIT</button></div></div>
 <p id="beta-chart-note" class="hint"></p><p id="beta-legend" class="beta-legend"></p><p id="beta-readout" class="hint beta-readout"></p>
 <div id="beta-prices" role="tabpanel" aria-labelledby="beta-prices-tab" class="beta-price-chart"></div><div id="beta-scatter" role="tabpanel" aria-labelledby="beta-scatter-tab" class="beta-scatter" hidden></div>
 <div class="beta-table-scroll"><table class="market-table beta-table"><thead><tr><th>REFERENCE B</th><th>PERIODS</th><th>BETA</th><th>CORRELATION</th><th>R²</th><th>CAPTURE %</th><th>AVG A RETURN</th><th>AVG B RETURN</th></tr></thead><tbody id="beta-rows"></tbody></table></div></div>
 <details class="beta-method"><summary>METHOD & DATA COVERAGE</summary><p>A is regressed on B using simple percentage changes between consecutive, matching completed candle closes. Upside uses B &gt; 0; downside uses B &lt; 0. Flat B periods appear only in the overall fit. Beta = covariance(A, B) / variance(B), with a separate fitted intercept in each subset. Correlation measures how closely returns move together; beta measures sensitivity. A higher beta does not necessarily mean higher correlation.</p><p>Capture is 100 × the geometric mean return of A / the geometric mean return of B within the same up/down subset. These per-candle capture ratios are not annualized. Negative downside capture means A gained geometrically while B fell. Overall capture is omitted. Regression and capture need at least 10 observations per subset; fewer than 30 are labeled limited. Zero benchmark variance makes beta undefined; zero variance in either series makes correlation undefined. These are descriptive estimates, with no claim of statistical significance or future performance.</p><p>Source: free Hyperliquid perpetual trade candles, including overnight/weekend trading. These are perp-price returns, not underlying-stock total returns or mark-price history. Only completed candles with trades are used. Missing candles are not carried forward; returns spanning a gap are excluded. Custom candles require every constituent source candle and use fixed UTC boundaries; calendar months retain their actual month boundaries. The exchange retains only about 5,000 recent source candles; older or newly listed markets may have partial coverage. The actual shared date range is shown. Larger candles may be needed for older dates. Leverage, funding, fees and dividends are excluded.</p><p>Both price lines start at 100 at the first shared close. Chart zoom changes the display only; use ANALYZE VISIBLE RANGE to recalculate. THROUGH NOW refreshes completed-candle history approximately every minute while this tab is visible. No 0xArchive requests are made.</p></details>`;
  const $ = (id) => document.getElementById("beta-" + id),
    pickers = [
      new AssetPicker($("picker-a"), { details: "venue" }),
      new AssetPicker($("picker-b"), { details: "venue" }),
    ];
  let cached = {};
  try {
    cached = JSON.parse(localStorage.getItem(CACHE) ?? "{}");
  } catch { /* server restore */ }
  let prefs = betaPreferences(cached.settings),
    dirty = cached.dirty === true,
    revision = 0,
    owner = null,
    restored = false,
    active = false,
    initialized = false,
    applying = false,
    catalog = null,
    saving = false,
    saveTimer = null,
    controller = null,
    generation = 0,
    loading = false,
    lastLoad = 0,
    nextFetchAt = 0,
    result = null,
    needsRun = true,
    retryRestore = null,
    inputsValid = true;
  const charts = createBetaCharts({
    container: $("prices"),
    scatter: $("scatter"),
    readout: $("readout"),
    onRange: (range) => update({ range }, false),
  });
  function cache() {
    try {
      localStorage.setItem(CACHE, JSON.stringify({ settings: prefs, dirty }));
    } catch { /* server still saves */ }
  }
  function update(delta, invalidate = true) {
    const next = betaPreferences({ ...prefs, ...delta });
    if (JSON.stringify(next) === JSON.stringify(prefs)) return;
    prefs = next;
    dirty = true;
    revision++;
    cache();
    $("save-status").textContent = "SAVING…";
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 500);
    if (invalidate) {
      generation++;
      controller?.abort();
      loading = false;
      needsRun = true;
      result = null;
      charts.clear();
      $("results").hidden = true;
      $("coverage").textContent = "";
      $("status").dataset.error = "false";
      $("status").textContent = "Inputs changed. Select ANALYZE.";
    }
  }
  async function save() {
    if (!dirty || saving || !restored || !owner || !client) return;
    saving = true;
    const version = revision;
    try {
      const r = await client.from("beta_view_preferences").upsert({
        user_id: owner,
        settings: structuredClone(prefs),
        updated_at: new Date().toISOString(),
      }, { onConflict: "user_id" });
      if (r.error) throw r.error;
      if (version === revision) {
        dirty = false;
        cache();
        $("save-status").textContent = "SAVED";
      }
    } catch {
      $("save-status").textContent = "SAVED IN BROWSER · SERVER RETRYING";
    } finally {
      saving = false;
      if (dirty) {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(save, 10000);
      }
    }
  }
  function controls() {
    applying = true;
    try {
      $("interval").value = prefs.interval;
      $("custom").value = prefs.customMinutes;
      $("custom-label").hidden = prefs.interval !== "custom";
      $("start").value = inputDate(prefs.start);
      $("end").value = inputDate(prefs.live ? Date.now() : prefs.end);
      $("live").checked = prefs.live;
      $("end").disabled = prefs.live;
      if (catalog) {
        pickers[0].select(prefs.assetA);
        pickers[1].select(prefs.assetB);
      }
    } finally {
      applying = false;
    }
    chartMode();
  }
  function catalogReady() {
    const list = getCatalog();
    if (list.length && list !== catalog) {
      catalog = list;
      applying = true;
      try {
        pickers.forEach((p) => p.setCatalog(list));
        pickers[0].select(prefs.assetA);
        pickers[1].select(prefs.assetB);
      } finally {
        applying = false;
      }
    }
    const valid = inputsValid && initialized &&
      catalog?.some((x) => x.id === pickers[0].value) &&
      catalog.some((x) => x.id === pickers[1].value) &&
      pickers[0].value !== pickers[1].value;
    pickers.forEach((p) => p.setDisabled(!initialized || !catalog?.length));
    $("run").disabled = !valid || loading;
    $("swap").disabled = !valid;
    if (
      inputsValid && initialized && pickers[0].value &&
      pickers[0].value === pickers[1].value
    ) {
      $("status").dataset.error = "true";
      $("status").textContent =
        "Choose two different assets. B is the reference asset.";
    }
    return valid;
  }
  async function restore() {
    try {
      const s = await client.auth.getSession();
      owner = s.data.session?.user.id;
      if (!owner) throw Error("Owner session unavailable");
      const r = await client.from("beta_view_preferences").select("settings")
        .eq("user_id", owner).maybeSingle();
      if (r.error) throw r.error;
      if (!dirty && r.data) {
        const next = betaPreferences(r.data.settings);
        if (JSON.stringify(next) !== JSON.stringify(prefs)) {
          generation++;
          controller?.abort();
          loading = false;
          result = null;
          charts.clear();
          $("results").hidden = true;
          lastLoad = 0;
          needsRun = true;
        }
        prefs = next;
      }
      restored = true;
      initialized = true;
      cache();
      controls();
      catalogReady();
      $("save-status").textContent = dirty ? "SAVING…" : "SAVED";
      void save();
      if (active) void analyze();
    } catch {
      initialized = true;
      controls();
      catalogReady();
      $("save-status").textContent = "BROWSER SETTINGS · SERVER RETRYING";
      clearTimeout(retryRestore);
      retryRestore = setTimeout(restore, 15000);
      if (active && !result && !loading) void analyze();
    }
  }
  const assetName = (id) => {
    const asset = catalog?.find((x) => x.id === id);
    return asset
      ? displayAssetSymbol(asset) + " · " + (asset.dexId || "native")
      : id;
  };
  function chartMode() {
    const scatter = prefs.chart === "scatter";
    $("prices").hidden = scatter;
    $("scatter").hidden = !scatter;
    $("prices-tab").setAttribute("aria-selected", String(!scatter));
    $("scatter-tab").setAttribute("aria-selected", String(scatter));
    $("visible").hidden = scatter;
    $("fit").hidden = scatter;
    $("chart-note").textContent = scatter
      ? "B return on the horizontal axis; A return on the vertical axis. Green = B up; orange = B down. Lines are separate regression fits."
      : "INDEXED CANDLE CLOSE · FIRST SHARED CLOSE = 100 · Zoom preserves the statistics until you analyze the visible range.";
    if (!scatter && result) requestAnimationFrame(() => charts.resize());
  }
  function render() {
    if (!result) return;
    const { data, stats, request, a, b, loaded } = result,
      names = { a: assetName(prefs.assetA), b: assetName(prefs.assetB) };
    $("results").hidden = false;
    chartMode();
    const card = (label, metric, cls) =>
      `<article class="${cls}"><small>${label}</small><strong>${
        num(metric.beta)
      }<span> β</span></strong><p>CORRELATION ${
        num(metric.correlation, 3)
      } · ${metric.n} PERIODS${
        metric.limited ? " · LIMITED SAMPLE" : ""
      }</p></article>`;
    $("metrics").innerHTML = card("WHEN B RISES", stats.upside, "beta-up") +
      card("WHEN B FALLS", stats.downside, "beta-down") +
      `<article><small>UPSIDE − DOWNSIDE</small><strong>${
        num(stats.deltaBeta)
      }<span> β</span></strong><p>CORRELATION DIFFERENCE ${
        num(stats.deltaCorrelation, 3)
      }</p></article>`;
    $("insight").textContent = stats.deltaCorrelation === null
      ? "More shared up/down observations, or variation in both assets, are needed to compare correlations."
      : Math.abs(stats.deltaCorrelation) < 0.05
      ? "Up/down correlations are close in this sample. Beta and capture show how move sizes differ."
      : `A’s correlation with B is more positive on B-${
        stats.deltaCorrelation > 0 ? "up" : "down"
      } periods in this sample. This comparison is descriptive, not a significance test.`;
    $("rows").innerHTML = [["ALL", stats.all], ["B UP", stats.upside], [
      "B DOWN",
      stats.downside,
    ]].map(([label, s]) =>
      `<tr><th>${label}${s.limited ? "<small>LIMITED SAMPLE</small>" : ""}${
        s.reason
          ? `<small>${
            s.reason === "insufficient"
              ? "NEEDS 10 PERIODS"
              : "B HAS NO RETURN VARIATION"
          }</small>`
          : ""
      }</th><td>${s.n}</td><td>${num(s.beta)}</td><td>${
        num(s.correlation, 3)
      }</td><td>${pct(s.r2)}</td><td>${
        label === "ALL"
          ? "—"
          : (s.capture === null ? "—" : num(s.capture) + "%")
      }</td><td>${pct(s.meanA)}</td><td>${pct(s.meanB)}</td></tr>`
    ).join("");
    const first = data.prices[0], last = data.prices.at(-1);
    $("coverage").textContent = `SHARED CLOSES ${utc(first.time)} → ${
      utc(last.time)
    } · ${data.prices.length.toLocaleString()} MATCHED CLOSES · ${data.returns.length.toLocaleString()} CONSECUTIVE RETURN PAIRS · ${data.gaps} GAPS EXCLUDED · ${stats.flat} FLAT-B PERIODS · ${data.unmatchedA}/${data.unmatchedB} UNMATCHED A/B CLOSES · SOURCE ${request.source}${
      request.source !== request.value
        ? " → " +
          (request.value === "custom"
            ? prefs.customMinutes + "m"
            : request.value)
        : ""
    }`;
    $("status").dataset.error = "false";
    const truncated =
      first.time - request.start > (request.step ?? 32 * 86400000) ||
      request.end - last.time > (request.step ?? 32 * 86400000);
    $("status").textContent = `${
      truncated
        ? "PARTIAL HISTORY — selected start/end are not fully covered. Choose wider candles for older dates. "
        : ""
    }REQUESTED ${utc(request.start)} → ${utc(request.end)} · CHECKED ${
      utc(loaded)
    }${prefs.live ? " · AUTO REFRESH ~1 MINUTE" : ""}`;
    $("legend").innerHTML = `<span class="beta-a">A · ${escape(names.a)} · ${
      last.a.toLocaleString("en-US", { maximumSignificantDigits: 8 })
    } · ${pct(last.a / first.a - 1)}</span><span class="beta-b">B · ${
      escape(names.b)
    } · ${last.b.toLocaleString("en-US", { maximumSignificantDigits: 8 })} · ${
      pct(last.b / first.b - 1)
    }</span>`;
    charts.showPrices(data.prices, request, prefs.range);
    charts.showScatter(data.returns, stats, names);
    $("readout").textContent = "LATEST COMPLETED SHARED CLOSE · " +
      utc(last.time);
  }
  async function pacedFetch(asset, request, signal) {
    const start = Math.max(Date.now(), nextFetchAt),
      count = Math.min(
        5000,
        Math.ceil(
          (request.end - request.startTime) / (request.baseStep ?? 2592000000),
        ),
      );
    nextFetchAt = start + (20 + Math.ceil(count / 60)) * 150;
    if (start > Date.now()) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(done, start - Date.now());
        function done() {
          signal.removeEventListener("abort", abort);
          resolve();
        }
        function abort() {
          clearTimeout(timer);
          reject(new DOMException("Cancelled", "AbortError"));
        }
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      });
    }
    return fetchBetaHistory(asset, request, { signal });
  }
  async function analyze() {
    if (!active || document.hidden || loading || !catalogReady()) return;
    const token = ++generation;
    controller?.abort();
    controller = new AbortController();
    const signal = controller.signal;
    let request;
    try {
      request = betaRequest(prefs);
    } catch (e) {
      $("status").dataset.error = "true";
      $("status").textContent = e.message;
      return;
    }
    loading = true;
    catalogReady();
    $("status").dataset.error = "false";
    $("status").textContent = "LOADING MATCHED COMPLETED CANDLES…";
    try {
      const a = await pacedFetch(prefs.assetA, request, signal),
        b = await pacedFetch(prefs.assetB, request, signal);
      if (token !== generation || !active) return;
      const data = alignBetaPrices(a, b, request);
      if (data.prices.length < 2) {
        throw Error(
          "Fewer than two shared completed candles in this range. The free exchange API retains only its latest ~5,000 source candles; choose wider candles or a more recent range.",
        );
      }
      result = {
        data,
        stats: betaAnalysis(data.returns),
        request,
        a,
        b,
        loaded: Date.now(),
      };
      lastLoad = Date.now();
      needsRun = false;
      render();
    } catch (e) {
      if (token !== generation || signal.aborted) return;
      lastLoad = Date.now();
      $("status").dataset.error = "true";
      $("status").textContent = e.message ??
        "History unavailable; retry shortly.";
      if (result) {
        $("status").textContent +=
          " Showing the previous completed snapshot; automatic retry in one minute.";
      }
    } finally {
      if (token === generation) {
        loading = false;
        catalogReady();
      }
    }
  }
  function read() {
    if (applying) return;
    const start = Date.parse($("start").value + "Z"),
      end = Date.parse($("end").value + "Z"),
      custom = Number($("custom").value),
      effectiveEnd = $("live").checked ? Date.now() : end;
    inputsValid = Number.isFinite(start) && Number.isFinite(end) &&
      start >= Date.UTC(2020, 0, 1) && start < effectiveEnd &&
      effectiveEnd <= Date.now() &&
      ($("interval").value !== "custom" ||
        Number.isInteger(custom) && custom >= 1 && custom <= 43200);
    if (!inputsValid) {
      generation++;
      controller?.abort();
      loading = false;
      result = null;
      needsRun = true;
      charts.clear();
      $("results").hidden = true;
      $("status").dataset.error = "true";
      $("status").textContent =
        "Choose valid UTC dates (start before end, no future dates) and a whole-number candle size of 1–43,200 minutes.";
      catalogReady();
      return;
    }
    update({
      start,
      end,
      interval: $("interval").value,
      customMinutes: Number($("custom").value),
      live: $("live").checked,
      range: null,
    });
    $("end").disabled = prefs.live;
    $("custom-label").hidden = prefs.interval !== "custom";
    catalogReady();
  }
  for (const id of ["start", "end", "interval", "custom", "live"]) {
    $(id).addEventListener("change", read);
  }
  pickers.forEach((p, i) =>
    p.root.addEventListener("assetchange", ({ detail }) => {
      if (applying) return;
      if (detail.assetId) {
        update({ [i ? "assetB" : "assetA"]: detail.assetId, range: null });
      } else {
        generation++;
        controller?.abort();
        loading = false;
        result = null;
        charts.clear();
        $("results").hidden = true;
        needsRun = true;
        $("status").dataset.error = "false";
        $("status").textContent = "Choose two different active assets.";
      }
      catalogReady();
    })
  );
  $("swap").addEventListener("click", () => {
    update({ assetA: prefs.assetB, assetB: prefs.assetA, range: null });
    controls();
    catalogReady();
    void analyze();
  });
  root.querySelectorAll("[data-beta-days]").forEach((button) =>
    button.addEventListener("click", () => {
      const end = prefs.live ? Date.now() : prefs.end;
      update({
        start: end - Number(button.dataset.betaDays) * 86400000,
        range: null,
      });
      controls();
      read();
    })
  );
  $("run").addEventListener("click", () => void analyze());
  $("prices-tab").addEventListener("click", () => {
    update({ chart: "prices" }, false);
    chartMode();
  });
  $("scatter-tab").addEventListener("click", () => {
    update({ chart: "scatter" }, false);
    chartMode();
  });
  $("fit").addEventListener("click", () => {
    update({ range: null }, false);
    charts.fit();
  });
  $("visible").addEventListener("click", () => {
    const range = charts.visibleRange();
    if (!range || !result) return;
    const start = Math.max(
        result.data.prices[0].time,
        Math.round(range.from * 1000),
      ),
      end = Math.min(
        result.data.prices.at(-1).time,
        Math.round(range.to * 1000),
      );
    if (start >= end) return;
    update({ start, end, live: false, range: null });
    controls();
    void analyze();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      generation++;
      controller?.abort();
      loading = false;
      void save();
    } else if (active && prefs.live && !needsRun) void analyze();
  });
  controls();
  void restore();
  setInterval(() => {
    if (!active) return;
    if (!catalogReady()) return;
    if (needsRun && !result && lastLoad === 0) void analyze();
    else if (prefs.live && !needsRun && Date.now() - lastLoad >= 60000) {
      void analyze();
    }
  }, 1000);
  return {
    setComparison(settings) {
      update(settings);
      lastLoad = 0;
      controls();
      catalogReady();
    },
    setActive(next) {
      if (active === next) return;
      active = next;
      if (!next) {
        generation++;
        controller?.abort();
        loading = false;
        void save();
      } else {
        catalogReady();
        if (result) requestAnimationFrame(() => charts.resize());
        if (
          initialized &&
          (lastLoad === 0 ||
            !needsRun && prefs.live && Date.now() - lastLoad >= 60000)
        ) void analyze();
      }
    },
  };
}
