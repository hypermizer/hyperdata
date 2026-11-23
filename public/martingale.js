import { AssetPicker } from "./asset-picker.js?v=20261119-martingale2";
import {
  MARTINGALE_DEFAULTS,
  martingaleSettings,
  simulateMartingale,
} from "./lib/martingale.js?v=20261123-tradfi1";
import {
  fetchMartingaleHistory,
  martingaleMarketMetadata,
} from "./lib/martingale-history.js?v=20261119-martingale2";

const CACHE = "hyperdata.martingale.v1";
const escape = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const money = (x) =>
  Number.isFinite(x)
    ? new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      maximumFractionDigits: 2,
    }).format(x)
    : "—";
const price = (x) =>
  x > 0
    ? "$" + Number(x).toLocaleString("en-US", { maximumSignificantDigits: 8 })
    : "—";
const amount = (x) =>
  Number.isFinite(x)
    ? Number(x).toLocaleString("en-US", { maximumFractionDigits: 8 })
    : "—";
const utc = (seconds) =>
  new Date(seconds * 1000).toISOString().replace("T", " ").replace(
    /\.\d{3}Z$/,
    " UTC",
  );
const field = (label, name, type = "number", extra = "") =>
  `<label>${label}<input name="${name}" type="${type}" ${extra} /></label>`;

export function createMartingaleView({ client, getCatalog, getMarket }) {
  const root = document.getElementById("martingale-view");
  root.innerHTML =
    `<div class="section-header"><div class="section-title"><h2>MARTINGALE</h2><span class="hint">ISOLATED-MARGIN PLANNER</span></div><span id="martingale-save" class="hint" role="status"></span></div>
  <form id="martingale-form" autocomplete="off">
    <div class="martingale-setup">
      <label>ASSET <div id="martingale-picker" class="asset-picker"><input data-asset-input type="search" placeholder="SEARCH ANY ASSET" role="combobox" aria-label="Martingale asset" aria-expanded="false" aria-controls="martingale-assets" autocomplete="off"/><input data-asset-value type="hidden"/><div id="martingale-assets" class="asset-picker-list" data-asset-list role="listbox" hidden></div></div></label>
      <label>DIRECTION<select name="side"><option value="long">LONG</option><option value="short">SHORT</option></select></label>
      ${field("START · UTC", "start", "datetime-local", 'step="1" required')}
      <label>CANDLES<select name="interval"><option value="auto">AUTO</option><option value="1m">1m</option><option value="5m">5m</option><option value="15m">15m</option><option value="1h">1h</option><option value="4h">4h</option><option value="1d">1d</option></select></label>
      ${
      field(
        "INITIAL USDC MARGIN",
        "margin",
        "number",
        'min="0.01" step="any" required',
      )
    }
      ${
      field(
        "LEVERAGE · ×",
        "leverage",
        "number",
        'min="1" max="100" step="1" required',
      )
    }
      ${
      field(
        "TOTAL CASH BUDGET · USDC",
        "budget",
        "number",
        'min="0.01" step="any" required',
      )
    }
    </div>
    <p id="martingale-sizing" class="hint"></p>
    <div class="martingale-workspace"><aside class="martingale-plan">
      <h3>ADD LADDER</h3>
      <label>TRIGGER EACH ADD AT<select name="trigger"><option value="roe">POSITION LOSS / COMMITTED MARGIN · %</option><option value="price">ADVERSE PRICE MOVE FROM AVERAGE · %</option></select></label>
      <p id="martingale-trigger-note" class="hint"></p>
      <div class="martingale-generator">${
      field("ADDS", "count", "number", 'min="0" max="20" step="1"')
    }${
      field(
        "SIZE MULTIPLIER",
        "multiplier",
        "number",
        'min="0.01" max="10" step="any"',
      )
    }${
      field(
        "DRAWDOWN · %",
        "spacing",
        "number",
        'min="0.01" max="9999" step="any"',
      )
    }<button id="martingale-generate" type="button">GENERATE</button></div>
      <div class="table-scroll"><table class="martingale-edit"><thead><tr><th>ADD</th><th>DRAWDOWN %</th><th>ADD USDC</th><th></th></tr></thead><tbody id="martingale-steps"></tbody></table></div>
      <button id="martingale-add" type="button">+ ADD STEP</button>
      <details class="martingale-assumptions"><summary>COSTS, EXITS & REPLAY</summary>
        ${
      field(
        "FEE ASSUMPTION · BPS PER FILL",
        "feeBps",
        "number",
        'min="0" max="1000" step="any"',
      )
    }
        ${
      field(
        "SLIPPAGE · BPS PER FILL",
        "slippageBps",
        "number",
        'min="0" max="1000" step="any"',
      )
    }
        ${
      field(
        "FUNDING RATE · BPS / 8H",
        "fundingBps8h",
        "number",
        'min="-1000" max="1000" step="any"',
      )
    }
        <p class="hint">Positive funding: longs pay, shorts receive. Constant estimate charged between candle opens; 0 excludes funding. Fee assumptions are editable and do not include a wallet's fee tier automatically.</p>
        ${
      field(
        "TAKE NET PROFIT · % OF MARGIN (0 = OFF)",
        "takeProfit",
        "number",
        'min="0" max="10000" step="any"',
      )
    }
        ${
      field(
        "MAX NET LOSS · USDC (0 = OFF)",
        "stopLoss",
        "number",
        'min="0" step="any"',
      )
    }
        <label>CANDLE PATH<select name="path"><option value="adverse">ADVERSE EXTREME FIRST</option><option value="favorable">FAVORABLE EXTREME FIRST</option><option value="close">CLOSES ONLY · IGNORE WICKS</option></select></label>
        <label class="martingale-check"><input name="topUp" type="checkbox"/>FUND REQUIRED MARGIN REPAIR FROM BUDGET</label>
        <p class="hint">Each add buys its USDC amount × leverage. Losses may require extra collateral to satisfy initial margin; repair cash and entry fees count against your budget. Uncommitted cash does not protect this isolated position.</p>
      </details>
    </aside><div class="martingale-results">
      <div id="martingale-metrics" class="martingale-metrics"></div>
      <p id="martingale-status" class="message" role="status">Choose an asset and start date.</p>
      <div class="martingale-chart-header"><div><strong>PRICE & POSITION</strong><p id="martingale-readout" class="hint"></p></div><div class="martingale-chart-actions"><button id="martingale-zoom-out" type="button" aria-label="Zoom out">−</button><button id="martingale-zoom-in" type="button" aria-label="Zoom in">+</button><button id="martingale-fit" type="button">FIT</button><button id="martingale-use-cursor" type="button" disabled>START AT CURSOR</button><button id="martingale-refresh" type="button">REFRESH</button></div></div>
      <p class="martingale-legend"><span class="mg-average">AVERAGE ENTRY</span><span class="mg-break-even">NET BREAK-EVEN</span><span class="mg-liquidation">EST. LIQUIDATION</span><span class="mg-planned">PLANNED ADDS</span></p>
      <div id="martingale-price-chart" class="martingale-price-chart"></div>
      <div class="martingale-chart-header"><strong>STRATEGY NET P&amp;L · USD</strong><span class="hint">ESTIMATED AFTER EXIT COSTS</span></div>
      <div id="martingale-pnl-chart" class="martingale-pnl-chart"></div>
      <p id="martingale-coverage" class="hint"></p>
    </div></div>
  </form>
  <section class="martingale-stage-section"><div class="section-header"><h3>POSITION AFTER EACH ADD</h3><span class="hint">SELECT A STAGE TO INSPECT IT ON THE PRICE CHART</span></div><div class="table-scroll"><table class="martingale-stage-table"><thead><tr><th>STAGE</th><th>REPLAY</th><th>TRIGGER / FILL</th><th>NEW EXPOSURE</th><th>MARGIN REPAIR</th><th>TOTAL CASH</th><th>QUANTITY</th><th>AVERAGE ENTRY</th><th>BREAK-EVEN</th><th>EST. LIQUIDATION</th></tr></thead><tbody id="martingale-stages"></tbody></table></div></section>
  <details class="martingale-model"><summary>MODEL & DATA</summary><p>One hypothetical trade, ending at its first take-profit, loss stop, or estimated liquidation. Adds happen once, in order. Drawdown triggers exclude fees and funding; net P&amp;L includes the configured costs. No automatic restart after an exit.</p><p>Historical trade candles are replayed using the selected path, not actual tick order. Gaps fill at the next observed open. Only completed candles are simulated; missing history is never invented. Current exchange margin tiers and size precision are applied to the historical scenario. Liquidation uses an isolated-margin maintenance estimate, not historical mark prices or guaranteed exchange fills. This planner does not place orders.</p><p><a href="https://hyperliquid.gitbook.io/hyperliquid-docs/trading/margin-tiers" target="_blank" rel="noopener">Hyperliquid margin tiers</a> · <a href="https://hyperliquid.gitbook.io/hyperliquid-docs/trading/liquidations" target="_blank" rel="noopener">Liquidation model</a></p></details>`;
  const $ = (id) => document.getElementById("martingale-" + id),
    form = $("form"),
    picker = new AssetPicker($("picker"), { details: "venue" });
  let cached = {};
  try {
    cached = JSON.parse(localStorage.getItem(CACHE) ?? "{}");
  } catch {}
  let prefs = {
    ...structuredClone(MARTINGALE_DEFAULTS),
    start: Date.now() - 7 * 86400000,
    ...cached.settings,
  };
  if (!Array.isArray(prefs.steps) || prefs.steps.length > 20) {
    prefs.steps = structuredClone(MARTINGALE_DEFAULTS.steps);
  }
  let dirty = cached.dirty === true,
    revision = 0,
    restored = false,
    owner = null,
    saving = false,
    saveTimer,
    restoreTimer;
  let active = false,
    catalog = null,
    loading = false,
    controller = null,
    generation = 0,
    history = null,
    metadata = null,
    loadedKey = null,
    lastLoad = 0,
    retryAt = 0,
    failures = 0;
  let calculateTimer,
    chart = null,
    result = null,
    projection = null,
    cursor = null,
    selectedStage = null;
  retryAt = 0;
  failures = 0;

  function cache() {
    try {
      localStorage.setItem(CACHE, JSON.stringify({ settings: prefs, dirty }));
    } catch {}
  }
  function changed() {
    dirty = true;
    revision++;
    cache();
    $("save").textContent = "SAVING…";
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 500);
  }
  async function save() {
    if (!dirty || !restored || !owner || saving) return;
    saving = true;
    const version = revision, settings = structuredClone(prefs);
    try {
      const r = await client.from("martingale_view_preferences").upsert({
        user_id: owner,
        settings,
        updated_at: new Date().toISOString(),
      }, { onConflict: "user_id" });
      if (r.error) throw r.error;
      if (version === revision) {
        dirty = false;
        cache();
        $("save").textContent = "SAVED";
      }
    } catch {
      $("save").textContent = "SAVED IN BROWSER · SERVER RETRYING";
    } finally {
      saving = false;
      if (dirty) {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(save, 10000);
      }
    }
  }
  async function restore() {
    try {
      const session = await client.auth.getSession();
      owner = session.data.session?.user.id;
      if (!owner) throw Error("Owner unavailable");
      const r = await client.from("martingale_view_preferences").select(
        "settings",
      ).eq("user_id", owner).maybeSingle();
      if (r.error) throw r.error;
      if (!dirty && revision === 0 && r.data) {
        prefs = { ...structuredClone(MARTINGALE_DEFAULTS), ...r.data.settings };
        if (!Array.isArray(prefs.steps) || prefs.steps.length > 20) {
          throw Error("Invalid saved ladder");
        }
        populate();
        invalidateHistory();
      }
      restored = true;
      $("save").textContent = dirty ? "SAVING…" : "SAVED";
      void save();
      if (active) refresh();
    } catch {
      $("save").textContent = "BROWSER SETTINGS · SERVER RETRYING";
      clearTimeout(restoreTimer);
      restoreTimer = setTimeout(restore, 15000);
    }
  }
  function populate() {
    for (
      const name of [
        "side",
        "interval",
        "margin",
        "leverage",
        "budget",
        "trigger",
        "multiplier",
        "spacing",
        "feeBps",
        "slippageBps",
        "fundingBps8h",
        "takeProfit",
        "stopLoss",
        "path",
      ]
    ) if (form.elements[name]) form.elements[name].value = prefs[name];
    form.elements.topUp.checked = prefs.topUp !== false;
    form.elements.start.value = new Date(
      Number(prefs.start) || Date.now() - 7 * 86400000,
    ).toISOString().slice(0, 19);
    form.elements.count.value = prefs.steps.length;
    renderSteps();
    if (catalog) picker.select(prefs.asset);
  }
  function renderSteps() {
    $("steps").innerHTML = prefs.steps.map((row, i) =>
      `<tr><td>A${
        i + 1
      }</td><td><input type="number" min="0.01" step="any" aria-label="Add ${
        i + 1
      } drawdown percent" data-step="${i}" data-key="drawdown" value="${
        escape(row.drawdown)
      }"/></td><td><input type="number" min="0.01" step="any" aria-label="Add ${
        i + 1
      } USDC margin" data-step="${i}" data-key="margin" value="${
        escape(row.margin)
      }"/></td><td><button type="button" data-remove="${i}" aria-label="Remove add ${
        i + 1
      }">×</button></td></tr>`
    ).join("");
    $("add").disabled = prefs.steps.length >= 20;
  }
  function read() {
    const before = keyFor(prefs);
    for (const name of ["side", "interval", "trigger", "path"]) {
      prefs[name] = form.elements[name].value;
    }
    for (
      const name of [
        "margin",
        "leverage",
        "budget",
        "multiplier",
        "spacing",
        "feeBps",
        "slippageBps",
        "fundingBps8h",
        "takeProfit",
        "stopLoss",
      ]
    ) prefs[name] = Number(form.elements[name].value);
    prefs.start = Date.parse(form.elements.start.value + "Z");
    prefs.topUp = form.elements.topUp.checked;
    prefs.steps = [...$("steps").rows].map((row) => ({
      drawdown: Number(row.querySelector('[data-key="drawdown"]').value),
      margin: Number(row.querySelector('[data-key="margin"]').value),
    }));
    if (before !== keyFor(prefs)) {
      prefs.range = null;
      invalidateHistory();
    }
    changed();
    schedule();
  }
  const keyFor = (s) => JSON.stringify([s.asset, s.start, s.interval]);
  function invalidateHistory() {
    generation++;
    controller?.abort();
    controller = null;
    loading = false;
    history = null;
    metadata = null;
    loadedKey = null;
    result = null;
    projection = null;
    selectedStage = null;
    cursor = null;
    $("use-cursor").disabled = true;
    for (const id of ["metrics", "stages", "readout", "coverage"]) {
      $(id).replaceChildren();
    }
    if (chart) {
      chart.applying = true;
      try {
        for (
          const series of [
            "candles",
            "average",
            "breakEven",
            "liquidation",
            "net",
          ]
        ) chart[series].setData([]);
        chart.markers.setMarkers([]);
        chart.guides.forEach((line) => chart.candles.removePriceLine(line));
        chart.guides = [];
        chart.key = null;
      } finally {
        chart.applying = false;
      }
    }
    message("UPDATING SCENARIO…", "loading");
  }
  function catalogReady() {
    const list = getCatalog();
    if (!list.length) return false;
    if (list !== catalog) {
      catalog = list;
      picker.setCatalog(list);
      picker.select(prefs.asset);
    }
    if(!list.some(m=>m.id===prefs.asset)){prefs.asset=(list.find(m=>m.id==="xyz:NVDA")??list[0]).id;picker.select(prefs.asset);}
    return Boolean(picker.value);
  }
  function message(text, state = "ready") {
    $("status").textContent = text;
    root.dataset.state = state;
  }
  function schedule() {
    clearTimeout(calculateTimer);
    calculateTimer = setTimeout(() => {
      if (active) void refresh();
    }, 400);
  }
  async function refresh(force = false, manual = false) {
    if (!active || !catalogReady()) return;
    if (!manual && Date.now() < retryAt) return;
    let settings;
    try {
      settings = martingaleSettings(prefs);
    } catch (e) {
      message(e.message, "error");
      return;
    }
    const key = keyFor(settings);
    const market = getMarket(settings.asset) ??
      catalog.find((x) => x.id === settings.asset);
    $("sizing").textContent = `${
      money(settings.margin)
    } margin × ${settings.leverage} = ${
      money(settings.margin * settings.leverage)
    } initial exposure before size rounding · LATEST MARK ${
      price(market?.markPrice)
    } · ASSET MAX ${market?.maxLeverage ?? "—"}×`;
    $("trigger-note").textContent = settings.trigger === "roe"
      ? "20% here means a 20% unrealized loss on committed margin, not a 20% asset move. The trigger recalculates after every add and margin repair."
      : "Each percentage is measured from the current weighted average entry, not from the previous add.";
    if (history && loadedKey === key && !force) {
      calculate(settings);
      return;
    }
    if (loading) return;
    const token = ++generation;
    controller?.abort();
    controller = new AbortController();
    const signal = controller.signal;
    loading = true;
    message("LOADING VERIFIED EXCHANGE HISTORY…", "loading");
    try {
      const [data, meta] = await Promise.all([
        fetchMartingaleHistory(
          settings.asset,
          settings.start,
          settings.interval,
          { signal },
        ),
        fetch("https://api.hyperliquid.xyz/info", {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
          body: JSON.stringify({ type: "meta", dex: market.dexId ?? "" }),
        }).then(async (r) => {
          if (!r.ok) {
            throw Error(`Exchange metadata request failed (${r.status}).`);
          }
          return martingaleMarketMetadata(await r.json(), settings.asset);
        }),
      ]);
      if (token !== generation || !active) return;
      history = data;
      metadata = meta;
      loadedKey = key;
      lastLoad = Date.now();
      retryAt = 0;
      failures = 0;
      calculate(martingaleSettings(prefs));
    } catch (e) {
      if (token === generation && e.name !== "AbortError") {
        failures++;
        retryAt = Date.now() +
          Math.min(300000, 15000 * 2 ** Math.min(5, failures - 1));
        message(
          e.message + " Retrying automatically; REFRESH retries now.",
          "error",
        );
      }
    } finally {
      if (token === generation) loading = false;
    }
  }
  function calculate(settings) {
    try {
      result = simulateMartingale(settings, metadata, history.candles);
      projection = result.projection;
      root.dataset.asset = settings.asset;
      const end = result.ending,
        metric = (label, value, cls = "") =>
          `<div><span>${label}</span><strong class="${cls}">${
            escape(value)
          }</strong></div>`;
      $("metrics").innerHTML = metric(
        end.closed ? "NET AT EXIT" : "NET IF CLOSED",
        money(end.net),
        end.net >= 0 ? "positive" : "negative",
      ) + metric("TOTAL CASH USED", money(end.spent)) +
        metric(
          "UNUSED BUDGET",
          money(Math.max(0, settings.budget - end.spent)),
        ) +
        metric(
          "EFFECTIVE LEVERAGE",
          end.effectiveLeverage
            ? end.effectiveLeverage.toFixed(2) + "×"
            : "CLOSED",
        ) + metric("MAX P&L DRAWDOWN", money(result.maxDrawdown));
      const outcome = {
        open: "POSITION OPEN",
        profit: "TAKE PROFIT",
        stop: "LOSS STOP",
        liquidation: "ESTIMATED LIQUIDATION",
      }[result.outcome];
      root.dataset.outcome = result.outcome;
      const blocked = result.events.find((x) => x.type === "blocked");
      message(
        `${outcome} · ${end.adds}/${settings.steps.length} ADDS FILLED${
          blocked ? " · ADD " + blocked.leg + " BLOCKED: " + blocked.reason : ""
        }${
          projection.blocked
            ? " · LADDER LIMIT: " + projection.blocked.reason
            : ""
        }`,
      );
      const actualStart = history.candles[0].time * 1000,
        shifted = actualStart - history.request.startTime >
          history.request.milliseconds;
      $("coverage").textContent = `ENTRY ${utc(result.entryTime)} @ ${
        price(history.candles[0].open)
      } · ${history.candles.length.toLocaleString()} COMPLETED ${history.request.value} CANDLES · THROUGH ${
        utc(
          (history.candles.at(-1).time * 1000 + history.request.milliseconds) /
            1000,
        )
      }.${
        history.request.coarsened
          ? " Wider candles preserve your requested start within exchange history limits."
          : ""
      }${
        shifted
          ? " Requested history is unavailable before the displayed entry; this is the first returned candle."
          : ""
      }${
        history.gaps
          ? ` ${history.gaps} history gap(s); gaps execute at the next observed open.`
          : ""
      } Candle-path assumptions apply; this is a scenario, not a tick-accurate backtest.`;
      ensureChart();
      drawCharts();
      renderStages();
      if (selectedStage !== null) inspectStage(selectedStage);
      else renderReadout(result.timeline.at(-1));
    } catch (e) {
      result = null;
      message(e.message, "error");
    }
  }
  function ensureChart() {
    if (chart) return;
    const L = window.LightweightCharts;
    if (!L?.createChart) throw Error("Chart library unavailable.");
    const base = {
      autoSize: true,
      layout: {
        background: { type: "solid", color: "#101214" },
        textColor: "#a8afb7",
      },
      grid: {
        vertLines: { color: "#20252a" },
        horzLines: { color: "#20252a" },
      },
      timeScale: { timeVisible: true, borderColor: "#34383d", rightOffset: 5 },
      rightPriceScale: { borderColor: "#34383d", minimumWidth: 90 },
      handleScale: {
        mouseWheel: true,
        pinch: true,
        axisPressedMouseMove: true,
      },
      handleScroll: {
        mouseWheel: true,
        pressedMouseMove: true,
        horzTouchDrag: true,
        vertTouchDrag: false,
      },
    };
    const main = L.createChart($("price-chart"), { ...base, height: 430 }),
      pnl = L.createChart($("pnl-chart"), { ...base, height: 190 });
    const candles = main.addSeries(L.CandlestickSeries, {
      upColor: "#20d6a5",
      downColor: "#ff4d5d",
      wickUpColor: "#20d6a5",
      wickDownColor: "#ff4d5d",
      borderVisible: false,
    });
    const line = (color) =>
      main.addSeries(L.LineSeries, {
        color,
        lineWidth: 1,
        lineType: L.LineType.WithSteps,
        lastValueVisible: false,
        priceLineVisible: false,
      });
    chart = {
      main,
      pnl,
      candles,
      average: line("#f2cb70"),
      breakEven: line("#70b9ff"),
      liquidation: line("#ff6d80"),
      net: pnl.addSeries(L.AreaSeries, {
        lineColor: "#74b9b0",
        topColor: "rgba(116,185,176,.16)",
        bottomColor: "rgba(116,185,176,0)",
        lastValueVisible: true,
        priceLineVisible: false,
      }),
      markers: L.createSeriesMarkers(candles, []),
      guides: [],
      applying: false,
      key: null,
    };
    let syncing = false;
    for (const [source, target] of [[main, pnl], [pnl, main]]) {
      source.timeScale().subscribeVisibleLogicalRangeChange((range) => {
        if (!range || syncing) return;
        syncing = true;
        try {
          target.timeScale().setVisibleLogicalRange(range);
        } finally {
          syncing = false;
        }
      });
    }
    main.timeScale().subscribeVisibleTimeRangeChange((range) => {
      if (
        chart.applying || !range || typeof range.from !== "number" ||
        typeof range.to !== "number"
      ) return;
      prefs.range = range;
      changed();
    });
    main.subscribeCrosshairMove((param) => {
      if (typeof param.time === "number") cursor = param.time;
      $("use-cursor").disabled = !cursor;
      $("use-cursor").title = cursor
        ? "Use " + utc(cursor) + " as the start"
        : "Hover a candle to choose a start";
      const point = result?.timeline.find((x) => x.time === cursor);
      if (point) renderReadout(point);
      else if (result) renderReadout(result.timeline.at(-1));
    });
  }
  function drawCharts() {
    const L = window.LightweightCharts, reset = chart.key !== loadedKey;
    chart.applying = true;
    try {
      const last = history.candles.at(-1).close,
        precision = Math.max(2, Math.min(12, 7 - Math.ceil(Math.log10(last))));
      chart.candles.applyOptions({
        priceFormat: { type: "price", precision, minMove: 10 ** -precision },
      });
      chart.candles.setData(history.candles);
      for (const field of ["average", "breakEven", "liquidation"]) {
        chart[field].applyOptions({
          priceFormat: { type: "price", precision, minMove: 10 ** -precision },
        });
        chart[field].setData(
          result.timeline.map((p) =>
            !p.closed && p[field] > 0
              ? { time: p.time, value: p[field] }
              : { time: p.time }
          ),
        );
      }
      chart.net.setData(
        result.timeline.map((p) => ({ time: p.time, value: p.net })),
      );
      chart.markers.setMarkers(result.events.map((e, i) => ({
        time: e.time,
        position: e.type === "entry" || e.type === "add"
          ? (prefs.side === "long" ? "belowBar" : "aboveBar")
          : "aboveBar",
        color: e.type === "blocked"
          ? "#a8afb7"
          : e.type === "liquidation" || e.type === "stop"
          ? "#ff6d80"
          : e.type === "profit"
          ? "#20d6a5"
          : "#f2cb70",
        shape: e.type === "entry" || e.type === "add"
          ? (prefs.side === "long" ? "arrowUp" : "arrowDown")
          : "circle",
        text: e.type === "entry"
          ? "ENTRY"
          : e.type === "add"
          ? "A" + e.leg
          : e.type.toUpperCase(),
        id: String(i),
      })));
      chart.guides.forEach((x) => chart.candles.removePriceLine(x));
      chart.guides = [];
      const filled = new Set(result.stages.map((x) => x.leg));
      for (
        const row of projection.stages.filter((x) =>
          x.leg > 0 && !filled.has(x.leg)
        )
      ) {
        chart.guides.push(
          chart.candles.createPriceLine({
            price: row.price,
            color: "rgba(177,146,226,.5)",
            lineStyle: L.LineStyle.Dotted,
            lineWidth: 1,
            axisLabelVisible: false,
            title: "A" + row.leg,
          }),
        );
      }
      if (reset) {
        if (prefs.range?.from && prefs.range?.to > prefs.range.from) {
          try {
            chart.main.timeScale().setVisibleRange(prefs.range);
          } catch {
            fitCharts();
          }
        } else fitCharts();
        chart.key = loadedKey;
      }
    } finally {
      chart.applying = false;
    }
  }
  function fitCharts() {
    if (!chart || !history) return;
    const count = history.candles.length;
    chart.main.timeScale().setVisibleLogicalRange({
      from: -Math.max(5, count * .035),
      to: count - 1 + Math.max(3, count * .015),
    });
  }
  function renderReadout(point) {
    if (!point) return;
    $("readout").textContent = `${utc(point.time)} · PRICE ${
      price(point.price)
    } · AVG ${price(point.average)} · BREAK-EVEN ${
      price(point.breakEven)
    } · NET ${money(point.net)}`;
  }
  function renderStages() {
    const filled = new Map(result.stages.map((x) => [x.leg, x]));
    const rows = [0, ...prefs.steps.map((_, i) => i + 1)].map((leg) => {
      const actual = filled.get(leg),
        planned = projection.stages.find((x) => x.leg === leg),
        r = actual ?? planned;
      const blocked = result.events.find((x) =>
        x.type === "blocked" && x.leg === leg
      );
      const status = actual
        ? "FILLED " + utc(actual.time)
        : blocked
        ? "BLOCKED"
        : projection.blocked?.leg <= leg
        ? "UNREACHABLE"
        : "PROJECTED";
      return `<tr data-stage="${leg}" ${
        selectedStage === leg ? 'class="is-selected"' : ""
      }><td><button type="button" data-inspect="${leg}" ${
        r ? "" : "disabled"
      }>${leg ? "ADD " + leg : "ENTRY"}</button></td><td>${
        escape(status)
      }</td><td>${price(r?.fillPrice ?? r?.price)}</td><td>${
        money(r?.addNotional)
      }</td><td>${money(r?.addRepair)}</td><td>${money(r?.spent)}</td><td>${
        amount(r?.quantity)
      }</td><td>${price(r?.average)}</td><td>${price(r?.breakEven)}</td><td>${
        price(r?.liquidation)
      }</td></tr>`;
    });
    $("stages").innerHTML = rows.join("");
  }
  function inspectStage(leg) {
    if (!result || !chart) return;
    selectedStage = leg;
    const row = result.stages.find((x) => x.leg === leg) ??
      projection.stages.find((x) => x.leg === leg);
    if (!row) return;
    drawCharts();
    for (
      const [field, color] of [
        ["average", "#f2cb70"],
        ["breakEven", "#70b9ff"],
        ["liquidation", "#ff6d80"],
      ]
    ) {
      if (row[field] > 0) {
        chart.guides.push(chart.candles.createPriceLine({
          price: row[field],
          color,
          lineStyle: window.LightweightCharts.LineStyle.Dashed,
          lineWidth: 2,
          axisLabelVisible: false,
          title: (leg ? "A" + leg : "ENTRY") + " " + field.toUpperCase(),
        }));
      }
    }
    $("readout").textContent = `${leg ? "ADD " + leg : "ENTRY"} · ${
      row.time ? "REPLAY" : "PROJECTED ADVERSE PATH"
    } · TOTAL CASH ${money(row.spent)} · AVG ${
      price(row.average)
    } · BREAK-EVEN ${price(row.breakEven)} · EST. LIQ ${
      price(row.liquidation)
    }`;
    renderStages();
  }
  form.addEventListener("submit", (e) => e.preventDefault());
  form.addEventListener("input", (e) => {
    if (e.target.closest("#martingale-picker") || e.target.name === "count") {
      return;
    }
    read();
  });
  form.addEventListener("change", (e) => {
    if (e.target.tagName === "SELECT") read();
  });
  $("picker").addEventListener("assetchange", () => {
    const asset = picker.value;
    if (!asset || asset === prefs.asset) return;
    prefs.asset = asset;
    const m = catalog?.find((x) => x.id === asset);
    if (m?.maxLeverage && prefs.leverage > m.maxLeverage) {
      prefs.leverage = m.maxLeverage;
      form.elements.leverage.value = prefs.leverage;
    }
    prefs.range = null;
    invalidateHistory();
    changed();
    schedule();
  });
  $("generate").addEventListener("click", () => {
    read();
    const count = Number(form.elements.count.value);
    if (
      !Number.isInteger(count) || count < 0 || count > 20 ||
      !(prefs.multiplier > 0) || !(prefs.spacing > 0)
    ) {
      message("Choose 0–20 adds and positive spacing and multiplier.", "error");
      return;
    }
    prefs.steps = Array.from(
      { length: count },
      (_, i) => ({
        drawdown: prefs.spacing,
        margin: Number(
          (prefs.margin * prefs.multiplier ** (i + 1)).toPrecision(12),
        ),
      }),
    );
    renderSteps();
    changed();
    schedule();
  });
  $("add").addEventListener("click", () => {
    if (prefs.steps.length >= 20) return;
    prefs.steps.push({
      drawdown: prefs.spacing,
      margin: Number(
        ((prefs.steps.at(-1)?.margin ?? prefs.margin) * prefs.multiplier)
          .toPrecision(12),
      ),
    });
    form.elements.count.value = prefs.steps.length;
    renderSteps();
    changed();
    schedule();
  });
  $("steps").addEventListener("click", (e) => {
    const button = e.target.closest("[data-remove]");
    if (!button) return;
    prefs.steps.splice(Number(button.dataset.remove), 1);
    form.elements.count.value = prefs.steps.length;
    renderSteps();
    changed();
    schedule();
  });
  $("stages").addEventListener("click", (e) => {
    const button = e.target.closest("[data-inspect]");
    if (button) {
      const leg = Number(button.dataset.inspect);
      if (selectedStage === leg) {
        selectedStage = null;
        drawCharts();
        renderStages();
        renderReadout(result.timeline.at(-1));
      } else inspectStage(leg);
    }
  });
  $("refresh").addEventListener("click", () => void refresh(true, true));
  $("fit").addEventListener("click", () => {
    fitCharts();
  });
  for (const [id, factor] of [["zoom-in", .5], ["zoom-out", 2]]) {
    $(id).addEventListener("click", () => {
      if (!chart) return;
      const r = chart.main.timeScale().getVisibleLogicalRange();
      if (r) {
        const center = (r.from + r.to) / 2, span = (r.to - r.from) * factor;
        chart.main.timeScale().setVisibleLogicalRange({
          from: center - span / 2,
          to: center + span / 2,
        });
      }
    });
  }
  $("use-cursor").addEventListener("click", () => {
    if (cursor) {
      form.elements.start.value = new Date(cursor * 1000).toISOString().slice(
        0,
        19,
      );
      read();
    }
  });
  populate();
  void restore();
  setInterval(() => {
    if (active) {
      if (!catalogReady()) return;
      if (!history || Date.now() - lastLoad > 60000) {
        void refresh(Boolean(history));
      }
      const m = getMarket(prefs.asset);
      if (m && history && result) {
        $("sizing").textContent = `${
          money(prefs.margin)
        } margin × ${prefs.leverage} = ${
          money(prefs.margin * prefs.leverage)
        } initial exposure before size rounding · LATEST MARK ${
          price(m.markPrice)
        } · ASSET MAX ${m.maxLeverage ?? "—"}×`;
      }
    }
  }, 5000);
  return {
    setActive(next) {
      document.querySelector("main").classList.toggle("martingale-open", next);
      if (active === next) return;
      active = next;
      if (!active) {
        generation++;
        controller?.abort();
        loading = false;
        return;
      }
      if (catalogReady()) void refresh();
    },
  };
}
