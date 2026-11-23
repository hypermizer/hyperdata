import {
  livePairObservation,
  pairChartModel,
  pairCurveEvaluator,
  pairHistoryRequest,
  pairPlotData,
  pairWheelZoomFactor,
  zoomPairRange,
} from "./lib/pair-chart.js?v=20261123-tradfi1";
const dollars = (v) =>
  Number.isFinite(v)
    ? new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      maximumFractionDigits: 2,
    }).format(v)
    : "—";
const markPrice = (value) =>
  value == null || !Number.isFinite(Number(value))
    ? "—"
    : new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      maximumSignificantDigits: 8,
    }).format(Number(value));
const intervalLabel = (seconds) =>
  seconds % 86400 === 0
    ? `${seconds / 86400}d`
    : seconds % 3600 === 0
    ? `${seconds / 3600}h`
    : seconds % 60 === 0
    ? `${seconds / 60}m`
    : `${seconds}s`;
const utc = (time) =>
  new Date(time * 1000).toISOString().replace("T", " ").replace(
    /\.\d+Z$/,
    " UTC",
  );
export function createPairPnlChart({ client, getSettings, updateSettings }) {
  const $ = (id) => document.getElementById("pair-" + id);
  let active = false,
    pair = null,
    id = null,
    account = null,
    valuation = null,
    quotes = {},
    history = [],
    live = new Map(),
    model = null,
    rawRevision = 0,
    modelKey = null,
    evaluate = null,
    ledgerKey = null,
    ledgerVersion = 0,
    lastVerifiedAt = null,
    fillsRef = null,
    fundingRef = null,
    lastQuoteKey = null,
    chart = null,
    lines = [],
    seriesType = null,
    zoomFrame = null,
    pinch = null,
    pinchBlocked = false,
    generation = 0,
    requestController = null,
    lastAttempt = 0,
    lastSuccess = 0,
    error = null,
    loading = false,
    paintTimer = null,
    rangeApplying = false,
    cursor = null,
    gestureUntil = 0,
    rangeCapture = null,
    loadedStart = null,
    rangeLoaded = false,
    accountingError = null;
  const showStatus = () => {
    if (!pair) return;
    const latest = model?.last;
    $("pnl-status").textContent = `${
      pair.source === "account"
        ? "NET P&L · ACTUAL FILLS, FEES & FUNDING"
        : "MANUAL SCENARIO · FIXED QUANTITIES · GROSS P&L"
    }${loading ? " · refreshing history" : ""}${
      error ? " · HISTORY REFRESH FAILED: " + error : ""
    }${lastSuccess ? " · history checked " + utc(lastSuccess / 1000) : ""}${
      (!valuation?.fresh || pair.source === "account" && valuation.net == null)
        ? " · LIVE UPDATE WITHHELD: STALE DATA OR INCOMPLETE ACCOUNTING"
        : ""
    }`;
    $("pnl-coverage").textContent = model?.first
      ? `${
        model.chartType === "line"
          ? "Recorded observations"
          : "Observed P&L OHLC"
      } (${intervalLabel(model.interval)} buckets, ${
        intervalLabel(model.observationInterval)
      } history grouping): ${
        utc(model.first.firstAsOf ?? model.first.asOf)
      } → ${utc(latest.asOf)}. ${
        (model.first.firstAsOf ?? model.first.asOf) - model.requestedStart >
            Math.max(30, model.interval * 2)
          ? "First available observation is " +
            Math.round(
              (model.first.firstAsOf ?? model.first.asOf) -
                model.requestedStart,
            ) +
            "s after the selected range start. "
          : ""
      }${
        model.missing
          ? model.missing +
            " observations have incomplete marks or accounting. "
          : ""
      }${
        model.gaps ? model.gaps + " gaps in recorded history. " : ""
      }Live bars include incoming marks; restored history uses recorded snapshots. Intrabar moves between those snapshots are unavailable. The chart uses original trade cost basis; changing the visible range does not rebase P&L.`
      : "Waiting for verified observations. Missing prices and costs are never assumed to be zero.";
  };
  function readout() {
    const row = cursor == null
      ? model?.last
      : model?.rows.find((r) => r.time === cursor);
    $("pnl-readout").replaceChildren();
    const fields = pair?.source === "account"
      ? [[pair.assetA, "valueA"], [pair.assetB, "valueB"], [
        "NET PAIR",
        "value",
      ]]
      : [["GROSS PAIR", "value"]];
    for (const [name, key] of fields ?? []) {
      const cell = document.createElement("span");
      const mark = key === "valueA"
        ? row?.priceA
        : key === "valueB"
        ? row?.priceB
        : null;
      cell.textContent = `${name} ${dollars(row?.[key])}${
        key !== "value" ? ` P&L · MARK ${markPrice(mark)}` : ""
      }`;
      const ohlc = row?.ohlc?.[key];
      if (ohlc && getSettings().chartType !== "line") {
        cell.title = `Observed O ${dollars(ohlc.open)} · H ${
          dollars(ohlc.high)
        } · L ${dollars(ohlc.low)} · C ${dollars(ohlc.close)}`;
      }
      $("pnl-readout").append(cell);
    }
    $("pnl-time").textContent = row
      ? `${cursor == null ? "LATEST" : "SELECTED"} OBSERVATION · ${
        utc(row.asOf ?? row.time)
      }`
      : "No verified P&L observation";
    if (row && getSettings().chartType !== "line") {
      const candle = row.ohlc?.value;
      $("pnl-time").textContent += ` · ${utc(row.bucketStart)} → ${
        utc(row.bucketEnd)
      }${row.partial ? " · PARTIAL / FORMING" : ""}${
        candle
          ? ` · PAIR O ${dollars(candle.open)} H ${dollars(candle.high)} L ${
            dollars(candle.low)
          } C ${dollars(candle.close)}`
          : ""
      }`;
    }
  }
  function saveRange(range) {
    if (!id || !range) return;
    const s = getSettings();
    const ranges = { ...s.ranges };
    delete ranges[id];
    ranges[id] = range;
    updateSettings({ follow: false, ranges });
    $("pnl-follow").checked = false;
  }
  function makeChart() {
    if (chart || !active || !pair) return;
    const lib = window.LightweightCharts;
    if (!lib?.LineSeries) {
      throw Error("Chart library unavailable; reload to retry.");
    }
    chart = lib.createChart($("pnl-chart"), {
      autoSize: true,
      height: 520,
      layout: {
        background: { type: "solid", color: "#101214" },
        textColor: "#a8afb7",
      },
      grid: {
        vertLines: { color: "#ffffff0a" },
        horzLines: { color: "#ffffff0a" },
      },
      timeScale: {
        timeVisible: true,
        secondsVisible: true,
        minBarSpacing: 0.01,
        lockVisibleTimeRangeOnResize: true,
        shiftVisibleRangeOnNewBar: false,
      },
      crosshair: { mode: lib.CrosshairMode.Normal },
      handleScale: { mouseWheel: false, pinch: false },
    });
    makeSeries();
    const createdChart = chart;
    chart.subscribeCrosshairMove(({ time }) => {
      if (chart !== createdChart) return;
      cursor = typeof time === "number" ? time : null;
      readout();
    });
    chart.timeScale().subscribeVisibleTimeRangeChange((range) => {
      if (chart !== createdChart) return;
      if (range) {
        $("pnl-chart").dataset.visibleFrom = String(range.from);
        $("pnl-chart").dataset.visibleTo = String(range.to);
      }
      if (
        rangeApplying || Date.now() > gestureUntil || !range ||
        typeof range.from !== "number" || typeof range.to !== "number"
      ) return;
      saveRange({ from: range.from, to: range.to });
    });
  }
  function makeSeries() {
    if (!chart || !pair) return;
    const lib = window.LightweightCharts, type = getSettings().chartType;
    if (seriesType === type && lines.length) return;
    for (const line of lines) chart.removeSeries(line);
    const fields = pair.source === "account"
      ? [[pair.assetA, "#20d6a5"], [pair.assetB, "#b799ff"], [
        "NET PAIR",
        "#e7edf3",
      ]]
      : [["GROSS PAIR", "#e7edf3"]];
    lines = fields.map(([title, color], i) => {
      const total = i === fields.length - 1;
      const common = {
        title: total ? title : "",
        priceFormat: { type: "custom", minMove: 0.01, formatter: dollars },
        lastValueVisible: total,
        priceLineVisible: total,
      };
      if (type === "bars") {
        return chart.addSeries(lib.BarSeries, {
          ...common,
          upColor: color,
          downColor: color,
          thinBars: !total,
          openVisible: true,
        });
      }
      if (type === "candles") {
        return chart.addSeries(lib.CandlestickSeries, {
          ...common,
          upColor: color + "15",
          downColor: color + (total ? "99" : "55"),
          borderUpColor: color,
          borderDownColor: color,
          wickUpColor: color,
          wickDownColor: color,
        });
      }
      return chart.addSeries(lib.LineSeries, {
        ...common,
        color,
        lineWidth: total ? 3 : 1,
        pointMarkersVisible: true,
        pointMarkersRadius: 1,
      });
    });
    lines.at(-1).createPriceLine({
      price: 0,
      color: "#69717b",
      lineStyle: 2,
      lineWidth: 1,
      axisLabelVisible: false,
    });
    seriesType = type;
  }
  function paint() {
    paintTimer = null;
    if (!active || !pair || !account) return;
    try {
      const request = pairHistoryRequest(pair, getSettings(), Date.now(), id);
      const ready = valuation?.fresh &&
        (pair.source !== "account" || valuation.net != null);
      const verifiedEnd = ready ? request.end : Math.min(
        request.end,
        lastVerifiedAt ?? account.asOf ?? request.start,
      );
      const key = JSON.stringify([
        generation,
        rawRevision,
        ledgerVersion,
        getSettings().chartType,
        request.interval,
        Math.floor(request.start),
        ready ? "live" : verifiedEnd,
        Math.floor(request.end),
      ]);
      if (key !== modelKey) {
        model = pairChartModel(pair, history, [...live.values()], evaluate, {
          ...request,
          chartType: getSettings().chartType,
          end: verifiedEnd,
        });
        modelKey = key;
      }
      if (!model.rows.length) {
        lines.forEach((line) => line.setData([]));
        $("pnl-chart").dataset.points = "0";
        $("pnl-chart").dataset.latest = "";
        showStatus();
        readout();
        return;
      }
      makeChart();
      makeSeries();
      const s = getSettings(),
        currentRange = chart.timeScale().getVisibleRange();
      rangeApplying = true;
      const savedViewport = s.ranges?.[id];
      const desired = s.follow
        ? {
          from: s.chartType === "line"
            ? request.start
            : Math.floor(request.start / request.interval) * request.interval,
          to: s.chartType === "line"
            ? request.end
            : (Math.floor(request.end / request.interval) + 1) *
              request.interval,
        }
        : !rangeLoaded && savedViewport
        ? savedViewport
        : currentRange ?? savedViewport;
      model.series.forEach((data, i) =>
        lines[i].setData(pairPlotData(data, request.interval, desired))
      );
      const valid = model.rows.filter((row) => Number.isFinite(row.value));
      if (valid.length) {
        const saved = s.ranges?.[id];
        if (s.follow) {
          chart.timeScale().setVisibleRange({
            from: desired.from,
            to: Math.max(desired.from + 1, desired.to),
          });
        } else if (!rangeLoaded && saved) {
          chart.timeScale().setVisibleRange(saved);
        } else if (currentRange) {
          chart.timeScale().setVisibleRange(currentRange);
        } else chart.timeScale().fitContent();
        rangeLoaded = true;
      }
      const range = chart.timeScale().getVisibleRange();
      Object.assign($("pnl-chart").dataset, {
        points: String(valid.length),
        latest: String(model.last?.value ?? ""),
        latestA: String(model.last?.valueA ?? ""),
        latestB: String(model.last?.valueB ?? ""),
        latestTime: String(model.last ? Math.floor(model.last.asOf) : ""),
        latestAsOf: String(model.last?.asOf ?? ""),
        latestMarkA: String(model.last?.priceA ?? ""),
        latestMarkB: String(model.last?.priceB ?? ""),
        visibleFrom: String(range?.from ?? ""),
        visibleTo: String(range?.to ?? ""),
        sampling: String(request.interval),
        chartType: s.chartType,
        historyResolution: String(request.observationInterval),
      });
      const paintedChart = chart;
      requestAnimationFrame(() => {
        if (chart !== paintedChart) return;
        rangeApplying = false;
        const actual = chart?.timeScale().getVisibleRange();
        if (actual) {
          $("pnl-chart").dataset.visibleFrom = String(actual.from);
          $("pnl-chart").dataset.visibleTo = String(actual.to);
        }
      });
      showStatus();
      readout();
    } catch (e) {
      error = e.message;
      showStatus();
    }
  }
  function queuePaint() {
    if (!paintTimer) paintTimer = setTimeout(paint, 200);
  }
  async function loadHistory(force = false) {
    if (
      !active || !pair || !account || accountingError || loading ||
      !force && Date.now() - lastAttempt < 30000
    ) return;
    const token = generation, config = pair;
    let request;
    try {
      request = pairHistoryRequest(config, getSettings(), Date.now(), id);
    } catch (e) {
      error = e.message;
      lastAttempt = Date.now();
      showStatus();
      return;
    }
    lastAttempt = Date.now();
    loading = true;
    showStatus();
    const controller = new AbortController();
    requestController = controller;
    try {
      const result = await client.rpc("pair_mark_history", {
        p_assets: [config.assetA, config.assetB],
        p_start: new Date(request.start * 1000).toISOString(),
        p_end: new Date(request.end * 1000).toISOString(),
        p_interval: request.observationInterval,
      }).abortSignal(controller.signal);
      if (token !== generation || controller.signal.aborted) return;
      if (result.error) throw Error(result.error.message);
      if (
        result.data?.basis !== "mark" ||
        result.data.interval !== request.observationInterval ||
        !Array.isArray(result.data.rows)
      ) throw Error("Historical mark response could not be verified");
      history = result.data.rows;
      rawRevision++;
      loadedStart = request.start;
      error = null;
      lastSuccess = Date.now();
      queuePaint();
    } catch (e) {
      if (token === generation && !controller.signal.aborted) {
        error = e.message;
        queuePaint();
      }
    } finally {
      if (token === generation) {
        loading = false;
        requestController = null;
        showStatus();
      }
    }
  }
  function resetRequest() {
    generation++;
    clearTimeout(rangeCapture);
    gestureUntil = 0;
    requestController?.abort();
    requestController = null;
    loading = false;
    lastAttempt = 0;
    rangeLoaded = false;
    history = [];
    rawRevision++;
    error = null;
    queuePaint();
    void loadHistory(true);
  }
  function controls() {
    const s = getSettings();
    $("pnl-period").value = s.period;
    $("pnl-sampling").value = String(s.sampling);
    $("pnl-type").value = s.chartType;
    $("pnl-start-field").hidden = s.period !== "custom";
    $("pnl-start").value = s.customStart
      ? new Date(s.customStart * 1000).toISOString().slice(0, 19)
      : "";
    $("pnl-follow").checked = s.follow;
  }
  $("pnl-period").onchange = () => {
    const period = $("pnl-period").value;
    updateSettings({
      period,
      ...(period === "custom" && !getSettings().customStart
        ? { customStart: pair?.openedAt / 1000 }
        : {}),
      follow: true,
    });
    controls();
    resetRequest();
  };
  $("pnl-start").onchange = () => {
    const raw = $("pnl-start").value;
    const time = Date.parse(raw + "Z") / 1000;
    if (
      !Number.isFinite(time) ||
      new Date(time * 1000).toISOString().slice(0, raw.length) !== raw ||
      time >= Date.now() / 1000
    ) {
      $("pnl-status").textContent = "Choose a valid UTC start before now.";
      return;
    }
    updateSettings({ customStart: time, follow: true });
    resetRequest();
  };
  $("pnl-type").onchange = () => {
    updateSettings({ chartType: $("pnl-type").value });
    cursor = null;
    rangeLoaded = false;
    pinch = null;
    queuePaint();
  };
  $("pnl-sampling").onchange = () => {
    const sampling = Number($("pnl-sampling").value);
    updateSettings({ sampling });
    cursor = null;
    rangeLoaded = false;
    const range = chart?.timeScale().getVisibleRange();
    if (
      range && !getSettings().follow && getSettings().chartType !== "line" &&
      sampling && range.to - range.from < sampling * 2
    ) saveRange(zoomPairRange(range, sampling * 2 / (range.to - range.from)));
    queuePaint();
  };
  $("pnl-follow").onchange = () => {
    if (!$("pnl-follow").checked && chart) {
      const range = chart.timeScale().getVisibleRange();
      if (range) saveRange(range);
      else updateSettings({ follow: false });
    } else updateSettings({ follow: $("pnl-follow").checked });
    queuePaint();
  };
  $("pnl-reset").onclick = () => {
    const s = getSettings(), ranges = { ...s.ranges };
    delete ranges[id];
    updateSettings({ ranges, follow: true });
    rangeLoaded = false;
    lines.forEach((line) =>
      line.priceScale().applyOptions({ autoScale: true })
    );
    queuePaint();
  };
  $("pnl-retry").onclick = () => {
    void loadHistory(true);
  };
  function captureRange() {
    clearTimeout(rangeCapture);
    const current = chart;
    rangeCapture = setTimeout(() => {
      if (!active || chart !== current) return;
      const range = chart?.timeScale().getVisibleRange();
      if (range && !getSettings().follow) saveRange(range);
      if (Date.now() < gestureUntil) captureRange();
      else if (range && loadedStart != null && range.from < loadedStart - 1) {
        void loadHistory(true);
      }
    }, 50);
  }
  for (const event of ["pointerdown", "wheel", "touchstart"]) {
    $("pnl-chart").addEventListener(event, () => {
      gestureUntil = Date.now() + 1000;
      const range = chart?.timeScale().getVisibleRange();
      if (range) saveRange(range);
      else updateSettings({ follow: false });
      $("pnl-follow").checked = false;
      captureRange();
    }, { passive: true });
  }
  $("pnl-chart").addEventListener("pointermove", (event) => {
    if (event.buttons) {
      gestureUntil = Date.now() + 1000;
      captureRange();
    }
  }, { passive: true });
  function zoomTo(range) {
    if (!range || !chart || !model?.last) return;
    gestureUntil = Date.now() + 1000;
    saveRange(range);
    rangeLoaded = false;
    captureRange();
    if (!zoomFrame) {
      zoomFrame = requestAnimationFrame(() => {
        zoomFrame = null;
        clearTimeout(paintTimer);
        paintTimer = null;
        paint();
      });
    }
  }
  function zoomBy(factor, anchor = 0.5) {
    const range = chart?.timeScale().getVisibleRange();
    if (
      !range || typeof range.from !== "number" || typeof range.to !== "number"
    ) return;
    zoomTo(
      zoomPairRange(
        range,
        factor,
        anchor,
        anchor,
        Math.max(
          5,
          (model?.interval ?? 60) *
            (getSettings().chartType === "line" ? 0.25 : 2),
        ),
      ),
    );
  }
  $("pnl-zoom-in").onclick = () => zoomBy(0.5);
  $("pnl-zoom-out").onclick = () => zoomBy(2);
  const plot = $("pnl-chart");
  function plotPosition(x, y) {
    if (!chart) return null;
    const rect = plot.getBoundingClientRect(),
      width = chart.timeScale().width(),
      height = rect.height - chart.timeScale().height();
    if (
      x < rect.left || x > rect.left + width || y < rect.top ||
      y > rect.top + height
    ) return null;
    return {
      ratio: Math.max(0, Math.min(1, (x - rect.left) / width)),
      width,
      rect,
    };
  }
  plot.addEventListener("wheel", (event) => {
    if (
      !event.deltaY ||
      !event.ctrlKey && Math.abs(event.deltaX) > Math.abs(event.deltaY)
    ) return;
    const position = plotPosition(event.clientX, event.clientY);
    if (!position) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    zoomBy(
      pairWheelZoomFactor(event.deltaY, event.deltaMode, event.ctrlKey),
      position.ratio,
    );
  }, { capture: true, passive: false });
  plot.addEventListener("touchstart", (event) => {
    if (event.touches.length !== 2) return;
    const [a, b] = event.touches,
      position = plotPosition(
        (a.clientX + b.clientX) / 2,
        (a.clientY + b.clientY) / 2,
      ),
      range = chart?.timeScale().getVisibleRange();
    if (!position || !range) return;
    const distance = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    if (distance < 10) return;
    pinch = {
      distance,
      range: { from: range.from, to: range.to },
      anchor: position.ratio,
    };
    pinchBlocked = true;
    event.preventDefault();
  }, { capture: true, passive: false });
  plot.addEventListener("touchmove", (event) => {
    if (pinch && event.touches.length === 2) {
      const [a, b] = event.touches,
        position = plotPosition(
          (a.clientX + b.clientX) / 2,
          (a.clientY + b.clientY) / 2,
        );
      if (!position) return;
      event.preventDefault();
      const distance = Math.max(
        10,
        Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY),
      );
      zoomTo(
        zoomPairRange(
          pinch.range,
          (pinch.distance / distance) ** 3,
          pinch.anchor,
          position.ratio,
          Math.max(
            5,
            (model?.interval ?? 60) *
              (getSettings().chartType === "line" ? 0.25 : 2),
          ),
        ),
      );
    } else if (pinchBlocked) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, { capture: true, passive: false });
  const endPinch = (event) => {
    if (event.touches.length < 2) pinch = null;
    if (!event.touches.length) pinchBlocked = false;
  };
  plot.addEventListener("touchend", endPinch, { capture: true, passive: true });
  plot.addEventListener("touchcancel", () => {
    pinch = null;
    pinchBlocked = false;
  }, { capture: true, passive: true });
  setInterval(() => {
    if (!active || document.hidden) return;
    void loadHistory();
    showStatus();
  }, 1000);
  return {
    setActive(next) {
      active = next;
      if (next) {
        queuePaint();
        void loadHistory();
      } else {
        clearTimeout(rangeCapture);
        cancelAnimationFrame(zoomFrame);
        zoomFrame = null;
        pinch = null;
        pinchBlocked = false;
        requestController?.abort();
        generation++;
        loading = false;
        clearTimeout(paintTimer);
        paintTimer = null;
      }
    },
    setPair(record) {
      generation++;
      clearTimeout(rangeCapture);
      gestureUntil = 0;
      loadedStart = null;
      requestController?.abort();
      loading = false;
      pair = record?.config ?? null;
      id = record?.id ?? null;
      account = null;
      evaluate = null;
      ledgerKey = null;
      fillsRef = null;
      fundingRef = null;
      lastQuoteKey = null;
      lastVerifiedAt = null;
      history = [];
      live = new Map();
      model = null;
      modelKey = null;
      rawRevision++;
      lastAttempt = 0;
      lastSuccess = 0;
      error = null;
      accountingError = null;
      rangeLoaded = false;
      rangeApplying = false;
      cursor = null;
      chart?.remove();
      chart = null;
      lines = [];
      seriesType = null;
      pinch = null;
      pinchBlocked = false;
      cancelAnimationFrame(zoomFrame);
      zoomFrame = null;
      controls();
      $("pnl-readout").replaceChildren();
      $("pnl-time").textContent = "";
      $("pnl-chart").replaceChildren();
      for (const key of Object.keys($("pnl-chart").dataset)) {
        delete $("pnl-chart").dataset[key];
      }
      if (pair) showStatus();
    },
    update(nextAccount, nextValue, nextQuotes) {
      if (!pair) return;
      accountingError = null;
      account = nextAccount;
      valuation = nextValue;
      quotes = nextQuotes;
      let changed = false;
      if (fillsRef !== account.fills || fundingRef !== account.funding) {
        fillsRef = account.fills;
        fundingRef = account.funding;
        const key = JSON.stringify([fillsRef, fundingRef]);
        changed = key !== ledgerKey;
        if (changed) {
          ledgerKey = key;
          ledgerVersion++;
          evaluate = pairCurveEvaluator(pair, account);
          lastAttempt = 0;
        }
      }
      const observation = livePairObservation(pair, valuation, quotes),
        qkey = JSON.stringify([
          quotes[pair.assetA],
          quotes[pair.assetB],
          ledgerVersion,
        ]);
      if (observation && qkey !== lastQuoteKey) {
        lastVerifiedAt = observation.time;
        lastQuoteKey = qkey;
        live.set(Math.floor(observation.time), observation);
        rawRevision++;
        while (live.size > 10000) live.delete(live.keys().next().value);
      }
      queuePaint();
      if (changed || !lastAttempt) void loadHistory();
    },
    invalidate(reason) {
      accountingError = reason;
      valuation = null;
      error = "Accounting data unavailable: " + reason;
      showStatus();
    },
    settingsChanged() {
      controls();
    },
  };
}
