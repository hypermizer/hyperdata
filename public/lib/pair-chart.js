import { createAccountPairCurve, manualPairCurve } from "./pair-trade.js";
export const PAIR_PERIODS = {
  trade: null,
  "1h": 3600,
  "6h": 21600,
  "24h": 86400,
  "7d": 604800,
  custom: null,
};
const asset = (v) =>
  typeof v === "string" && /^[A-Za-z0-9_.:-]{1,100}$/.test(v);
const uuid = (v) => typeof v === "string" && /^[a-f0-9-]{36}$/i.test(v);
export function pairViewPreferences(input = {}) {
  if (!input || typeof input !== "object") input = {};
  const ranges = {};
  for (const [id, r] of Object.entries(input.ranges ?? {}).slice(-40)) {
    if (
      uuid(id) && r && Number.isFinite(r.from) && Number.isFinite(r.to) &&
      r.from > 0 && r.to > r.from
    ) ranges[id] = { from: r.from, to: r.to };
  }
  return {
    assetA: asset(input.assetA) ? input.assetA : "xyz:NVDA",
    assetB: asset(input.assetB) ? input.assetB : "xyz:AMD",
    selectedPairId: uuid(input.selectedPairId) ? input.selectedPairId : null,
    selectionSet: input.selectionSet === true,
    period: Object.hasOwn(PAIR_PERIODS, input.period) &&
        (input.period !== "custom" ||
          Number.isFinite(input.customStart) && input.customStart > 0)
      ? input.period
      : "trade",
    customStart: Number.isFinite(input.customStart) && input.customStart > 0
      ? input.customStart
      : null,
    sampling: [0, 15, 60, 300, 900, 3600, 86400].includes(input.sampling)
      ? input.sampling
      : 0,
    chartType: ["line", "bars", "candles"].includes(input.chartType)
      ? input.chartType
      : "line",
    follow: input.follow !== false,
    ranges,
  };
}
export function pairHistoryRequest(
  pair,
  settings,
  now = Date.now(),
  pairId = pair.id,
) {
  const p = pairViewPreferences(settings), end = now / 1000;
  let start = pair.openedAt / 1000;
  if (p.period === "custom") {
    if (!p.customStart || p.customStart >= end) {
      throw Error("Choose a valid UTC start before now.");
    }
    start = Math.max(start, p.customStart);
  } else if (PAIR_PERIODS[p.period]) {
    start = Math.max(start, end - PAIR_PERIODS[p.period]);
  }
  if (!p.follow && p.ranges[pairId]) {
    start = Math.max(
      pair.openedAt / 1000,
      Math.min(start, p.ranges[pairId].from),
    );
  }
  if (start >= end) throw Error("The trade has not started yet.");
  if (end - start > 400 * 86400) {
    throw Error("Choose a range within the last 400 days.");
  }
  const observationInterval = Math.max(
    15,
    Math.ceil((end - start) / 5800 / 15) * 15,
  );
  const minimum = Math.max(
    p.sampling || (end - start <= 1800 ? 15 : 60),
    observationInterval,
  );
  const interval =
    [15, 60, 300, 900, 3600, 14400, 86400].find((value) => value >= minimum) ??
      86400;
  return { start, end, interval, observationInterval };
}
// Do not apply later fills to a price stamped before they occurred. Quotes at
// each point are the last actual observations as of that point, at most 15s old.
export function verifiedPairRows(rows, { start, end, maxAge = 15 }) {
  const byTime = new Map();
  for (const row of rows) {
    const time = Number(row.time);
    if (!Number.isFinite(time) || time < start || time > end) continue;
    const point = { ...row, time };
    for (const side of ["A", "B"]) {
      const amount = Number(row["price" + side]),
        observed = Number(
          Object.hasOwn(row, "observed" + side) ? row["observed" + side] : time,
        );
      if (
        row["price" + side] == null || !Number.isFinite(amount) ||
        amount <= 0 || !Number.isFinite(observed) || observed > time ||
        time - observed > maxAge
      ) point["price" + side] = null;
    }
    byTime.set(time, point);
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}
export function pairCurveEvaluator(pair, account) {
  const base = pair.source === "account"
    ? createAccountPairCurve(pair, account.fills, account.funding)
    : (rows) => manualPairCurve(pair, rows);
  let cache = new Map();
  const key = (row) => `${row.time}|${row.priceA}|${row.priceB}`;
  return (rows) => {
    const missing = rows.filter((row) => !cache.has(key(row)));
    const calculated = new Map(base(missing).map((row) => [row.time, row]));
    const next = new Map(), result = [];
    for (const row of rows) {
      const k = key(row), value = cache.get(k) ?? calculated.get(row.time);
      if (value) {
        next.set(k, value);
        result.push({ ...value, slot: row.slot });
      }
    }
    cache = next;
    return result;
  };
}
export function pairChartModel(pair, history, live, evaluate, request) {
  const raw = verifiedPairRows([...history, ...live], request),
    evaluated = evaluate(raw);
  const keys = pair.source === "account"
    ? ["valueA", "valueB", "value"]
    : ["value"];
  const sourceRows = new Map(raw.map((row) => [row.time, row])),
    buckets = new Map();
  for (const point of evaluated) {
    const slot = Math.floor(point.time / request.interval),
      source = sourceRows.get(point.time);
    if (!buckets.has(slot)) {
      buckets.set(slot, { slot, observations: [], partial: false });
    }
    const bucket = buckets.get(slot);
    bucket.observations.push({
      ...point,
      priceA: source?.priceA,
      priceB: source?.priceB,
    });
  }
  const chartType = request.chartType ?? "line", points = new Map();
  for (const bucket of buckets.values()) {
    const last = bucket.observations.at(-1), ohlc = {};
    for (const key of keys) {
      const all = bucket.observations.map((row) => row[key]),
        values = all.filter(Number.isFinite);
      if (values.length && Number.isFinite(all.at(-1))) {
        ohlc[key] = {
          open: values[0],
          high: Math.max(...values),
          low: Math.min(...values),
          close: values.at(-1),
        };
      }
    }
    const row = {
      ...last,
      slot: bucket.slot,
      asOf: last.time,
      time: chartType === "line"
        ? Math.floor(last.time)
        : bucket.slot * request.interval,
      ohlc,
      bucketStart: bucket.slot * request.interval,
      bucketEnd: (bucket.slot + 1) * request.interval,
      firstAsOf: bucket.observations[0].time,
      observations: bucket.observations.length,
      partial: bucket.observations.length < 2 ||
        last.time - bucket.observations[0].time <
          Math.max(
            0,
            request.interval - 2 * (request.observationInterval ?? 15),
          ) ||
        bucket.slot * request.interval < request.start ||
        (bucket.slot + 1) * request.interval > request.end ||
        bucket.observations.some((row, i) =>
          keys.some((key) => !Number.isFinite(row[key])) ||
          i > 0 &&
            row.time - bucket.observations[i - 1].time >
              Math.max(90, (request.observationInterval ?? 15) * 1.5)
        ),
    };
    for (const key of keys) if (!ohlc[key]) row[key] = undefined;
    points.set(row.time, row);
  }
  const rows = [...points.values()];
  const series = keys.map((key) =>
    rows.map((row, index) => {
      const point = {
          time: row.time,
          ...(chartType === "line"
            ? Number.isFinite(row[key]) ? { value: row[key] } : {}
            : row.ohlc[key] ?? {}),
        },
        next = rows[index + 1];
      if (
        chartType === "line" &&
        next &&
        (!Number.isFinite(next[key]) ||
          next.time - row.time > Math.max(90, request.interval * 1.5))
      ) point.color = "transparent";
      return point;
    })
  );
  for (const data of series) {
    if (data.length) {
      const start = chartType === "line"
          ? Math.floor(request.start)
          : Math.floor(request.start / request.interval) * request.interval,
        end = chartType === "line"
          ? Math.floor(request.end)
          : Math.floor(request.end / request.interval) * request.interval;
      if (data[0].time > start) data.unshift({ time: start });
      if (data.at(-1).time < end) data.push({ time: end });
    }
  }
  return {
    rows,
    interval: request.interval,
    observationInterval: request.observationInterval ?? request.interval,
    chartType,
    requestedStart: request.start,
    series,
    first: rows.find((r) => Number.isFinite(r.value)),
    last: rows.findLast((r) => Number.isFinite(r.value)),
    missing: rows.filter((r) => !Number.isFinite(r.value)).length,
    gaps: rows.filter((row, i) =>
      i > 0 &&
      row.time - rows[i - 1].time > Math.max(90, request.interval * 1.5)
    ).length,
  };
}
export function livePairObservation(pair, valuation, quotes, now = Date.now()) {
  if (
    !valuation?.fresh || pair.source === "account" && valuation.net == null ||
    pair.source === "manual" && valuation.unrealized == null
  ) return null;
  const assets = [pair.assetA, pair.assetB],
    points = assets.map((asset) => quotes[asset]),
    required = assets.map((asset, i) =>
      valuation.legs ? Number(valuation.legs[i].quantity) !== 0 : true
    );
  if (
    points.some((q, i) =>
      required[i] &&
      (!q || !Number.isFinite(q.time) || q.time > now || now - q.time > 15000 ||
        !Number.isFinite(Number(q.price)) || Number(q.price) <= 0)
    )
  ) return null;
  const requiredTimes = points.filter((q, i) => required[i]).map((q) => q.time);
  if (
    requiredTimes.length === 2 &&
    Math.abs(requiredTimes[0] - requiredTimes[1]) > 15000
  ) return null;
  return {
    time: now / 1000,
    priceA: points[0]?.price ?? null,
    priceB: points[1]?.price ?? null,
    observedA: points[0] ? points[0].time / 1000 : null,
    observedB: points[1] ? points[1].time / 1000 : null,
    live: true,
  };
}

// Zoom by a ratio of the visible time window, rather than tiny additive bar
// spacing changes. The point beneath the cursor/pinch midpoint stays anchored.
export function zoomPairRange(
  range,
  factor,
  anchor = 0.5,
  targetAnchor = anchor,
  minSpan = 15,
) {
  if (
    !range ||
    ![range.from, range.to, factor, anchor, targetAnchor, minSpan].every(
      Number.isFinite,
    ) || range.to <= range.from || factor <= 0
  ) return null;
  const oldSpan = range.to - range.from,
    span = Math.max(
      Math.min(minSpan, oldSpan),
      Math.min(400 * 86400, oldSpan * factor),
    );
  const pivot = range.from + oldSpan * Math.max(0, Math.min(1, anchor));
  const from = Math.max(
    1,
    pivot - span * Math.max(0, Math.min(1, targetAnchor)),
  );
  return { from, to: from + span };
}
export function pairWheelZoomFactor(deltaY, deltaMode = 0, ctrlKey = false) {
  const pixels = deltaY * (deltaMode === 1 ? 16 : deltaMode === 2 ? 800 : 1);
  return Math.exp(
    Math.max(-1.2, Math.min(1.2, pixels * (ctrlKey ? 0.01 : 0.004))),
  );
}

// Empty time buckets keep horizontal zoom proportional, including outside the
// recorded range. They carry no P&L values and never fill a price/data gap.
export function pairPlotData(data, interval, range) {
  const points = new Map(data.map((point) => [point.time, point]));
  if (range) {
    const step = interval *
      Math.max(1, Math.ceil((range.to - range.from) / interval / 12000));
    const occupied = new Set(
      data.map((point) => Math.floor(point.time / step)),
    );
    for (
      let time = Math.floor(range.from / step) * step;
      time <= range.to;
      time += step
    ) {
      if (!occupied.has(Math.floor(time / step)) && !points.has(time)) {
        points.set(time, { time });
      }
    }
    for (const boundary of [range.from, range.to]) {
      const time = Math.floor(boundary);
      if (!points.has(time)) points.set(time, { time });
    }
  }
  return [...points.values()].sort((a, b) => a.time - b.time);
}
