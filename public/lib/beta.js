const minute = 60000;
export const BETA_INTERVALS = [
  ["1m", 1],
  ["3m", 3],
  ["5m", 5],
  ["10m", 10],
  ["15m", 15],
  ["30m", 30],
  ["1h", 60],
  ["2h", 120],
  ["4h", 240],
  ["6h", 360],
  ["8h", 480],
  ["12h", 720],
  ["1d", 1440],
  ["3d", 4320],
  ["1w", 10080],
  ["1M", null],
].map(([value, minutes]) => ({ value, minutes }));
const native = [
  ["1m", 1],
  ["3m", 3],
  ["5m", 5],
  ["15m", 15],
  ["30m", 30],
  ["1h", 60],
  ["2h", 120],
  ["4h", 240],
  ["8h", 480],
  ["12h", 720],
  ["1d", 1440],
  ["3d", 4320],
  ["1w", 10080],
];
export const BETA_MIN_SAMPLES = 10;
const validAsset = (x) =>
  typeof x === "string" && /^[a-zA-Z0-9_.:-]{1,100}$/.test(x);
export function betaPreferences(input = {}, now = Date.now()) {
  if (!input || typeof input !== "object") input = {};
  const interval = input.interval === "custom" ||
      BETA_INTERVALS.some((x) => x.value === input.interval)
    ? input.interval
    : "1h";
  return {
    assetA: validAsset(input.assetA) ? input.assetA : "xyz:NVDA",
    assetB: validAsset(input.assetB) ? input.assetB : "xyz:AMD",
    interval,
    customMinutes:
      Number.isInteger(input.customMinutes) && input.customMinutes >= 1 &&
        input.customMinutes <= 43200
        ? input.customMinutes
        : 60,
    start: Number.isFinite(input.start) && input.start >= Date.UTC(2020, 0, 1)
      ? input.start
      : now - 30 * 86400000,
    end: Number.isFinite(input.end) ? input.end : now,
    live: input.live !== false,
    chart: input.chart === "scatter" ? "scatter" : "prices",
    range: input.range && Number.isFinite(input.range.from) &&
        Number.isFinite(input.range.to) && input.range.to > input.range.from
      ? { from: input.range.from, to: input.range.to }
      : null,
  };
}
export function betaInterval(interval, customMinutes = 60) {
  if (interval === "1M") {
    return { value: interval, source: interval, step: null, baseStep: null };
  }
  const minutes = interval === "custom"
    ? Number(customMinutes)
    : BETA_INTERVALS.find((x) => x.value === interval)?.minutes;
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 43200) {
    throw Error("Choose a candle size between 1 and 43,200 minutes.");
  }
  const same = native.find((x) => x[0] === interval);
  const source = same ??
    [...native].reverse().find(([, n]) => n <= minutes && minutes % n === 0);
  return {
    value: interval,
    source: source[0],
    step: minutes * minute,
    baseStep: source[1] * minute,
  };
}
export function nextBetaTime(time, interval) {
  if (interval.step) return time + interval.step;
  const d = new Date(time);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}
export function betaRequest(settings, now = Date.now()) {
  const interval = betaInterval(settings.interval, settings.customMinutes),
    start = Number(settings.start),
    end = settings.live ? now : Number(settings.end);
  if (
    !validAsset(settings.assetA) || !validAsset(settings.assetB) ||
    settings.assetA === settings.assetB
  ) {
    throw Error(
      "Choose two different active assets. B is the reference asset.",
    );
  }
  if (
    !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
    start < Date.UTC(2020, 0, 1) || start >= end || end > now
  ) throw Error("Choose a valid UTC range in the past, with start before end.");
  const back = interval.step ?? 32 * 86400000;
  return {
    ...interval,
    start,
    end,
    startTime: Math.max(0, start - back),
    endTime: end,
  };
}
export function parseBetaCandles(raw, asset, request) {
  if (!Array.isArray(raw) || raw.length > 6000) {
    throw Error("Exchange candle history is unavailable.");
  }
  const rows = new Map();
  for (const b of raw) {
    if (b.s !== asset || b.i !== request.source) {
      throw Error(
        "The exchange returned a different asset or candle interval.",
      );
    }
    const time = Number(b.t),
      end = Number(b.T),
      close = Number(b.c),
      open = Number(b.o),
      high = Number(b.h),
      low = Number(b.l),
      trades = Number(b.n);
    const endExclusive = request.source === "1M"
      ? nextBetaTime(time, { step: null })
      : time + request.baseStep;
    if (
      !Number.isSafeInteger(time) || !Number.isSafeInteger(end) || time < 0 ||
      end < time || Math.abs(endExclusive - 1 - end) > 1
    ) throw Error("Invalid candle timestamps.");
    if (
      request.source === "1M" &&
      (new Date(time).getUTCDate() !== 1 || time % 86400000 !== 0)
    ) throw Error("Invalid calendar-month candle.");
    if (endExclusive > request.end || time < request.startTime) continue;
    if (
      ![close, open, high, low].every((x) => Number.isFinite(x) && x > 0) ||
      high < Math.max(close, open, low) || low > Math.min(close, open, high) ||
      !Number.isInteger(trades) || trades < 0
    ) throw Error("Invalid candle prices or trade count.");
    if (trades === 0) continue;
    const row = { openTime: time, time: endExclusive, close };
    if (rows.has(time) && rows.get(time).close !== close) {
      throw Error("Conflicting duplicate candle closes.");
    }
    rows.set(time, row);
  }
  const sorted = [...rows.values()].sort((a, b) => a.openTime - b.openTime);
  if (request.source === request.value || request.step === request.baseStep) {
    return sorted.filter((x) => x.time >= request.start);
  }
  const groups = new Map();
  for (const row of sorted) {
    const bucket = Math.floor(row.openTime / request.step) * request.step;
    const group = groups.get(bucket) ?? [];
    group.push(row);
    groups.set(bucket, group);
  }
  return [...groups].flatMap(([bucket, group]) => {
    if (
      group.length !== request.step / request.baseStep || group.some((r, i) =>
        r.openTime !== bucket + i * request.baseStep
      ) || bucket + request.step > request.end ||
      bucket + request.step < request.start
    ) return [];
    return [{
      openTime: bucket,
      time: bucket + request.step,
      close: group.at(-1).close,
    }];
  }).sort((a, b) => a.time - b.time);
}
export function alignBetaPrices(a, b, interval) {
  const right = new Map(b.map((x) => [x.time, x.close]));
  const prices = a.filter((x) => right.has(x.time)).map((x) => ({
    time: x.time,
    a: x.close,
    b: right.get(x.time),
  }));
  const returns = [];
  let gaps = 0;
  for (let i = 1; i < prices.length; i++) {
    const previous = prices[i - 1], current = prices[i];
    if (nextBetaTime(previous.time, interval) !== current.time) {
      gaps++;
      continue;
    }
    const row = {
      time: current.time,
      a: (current.a - previous.a) / previous.a,
      b: (current.b - previous.b) / previous.b,
    };
    if (
      !Number.isFinite(row.a) || !Number.isFinite(row.b) || row.a <= -1 ||
      row.b <= -1
    ) throw Error("Unusable return observation.");
    returns.push(row);
  }
  return {
    prices,
    returns,
    gaps,
    unmatchedA: a.length - prices.length,
    unmatchedB: b.length - prices.length,
  };
}
export function conditionalBeta(rows, minSamples = BETA_MIN_SAMPLES) {
  const n = rows.length;
  let meanA = 0, meanB = 0, saa = 0, sbb = 0, sab = 0, logA = 0, logB = 0;
  rows.forEach((r, i) => {
    if (
      !Number.isFinite(r.a) || !Number.isFinite(r.b) || r.a <= -1 || r.b <= -1
    ) throw Error("Invalid percentage returns.");
    const da = r.a - meanA, db = r.b - meanB;
    meanA += da / (i + 1);
    meanB += db / (i + 1);
    saa += da * (r.a - meanA);
    sbb += db * (r.b - meanB);
    sab += db * (r.a - meanA);
    logA += Math.log1p(r.a);
    logB += Math.log1p(r.b);
  });
  const enough = n >= minSamples, hasB = sbb > 1e-24, hasA = saa > 1e-24;
  const beta = enough && hasB ? sab / sbb : null,
    correlation = enough && hasB && hasA
      ? Math.max(-1, Math.min(1, sab / Math.sqrt(saa * sbb)))
      : null;
  const geometricA = n ? Math.expm1(logA / n) : null,
    geometricB = n ? Math.expm1(logB / n) : null;
  const capture = enough && Math.abs(geometricB) > 1e-14
    ? 100 * geometricA / geometricB
    : null;
  return {
    n,
    beta,
    correlation,
    r2: correlation === null ? null : correlation ** 2,
    intercept: beta === null ? null : meanA - beta * meanB,
    capture: Number.isFinite(capture) ? capture : null,
    meanA: n ? meanA : null,
    meanB: n ? meanB : null,
    limited: n < 30,
    reason: !enough ? "insufficient" : !hasB ? "constant_reference" : null,
  };
}
export function betaAnalysis(rows) {
  const up = rows.filter((r) => r.b > 0),
    down = rows.filter((r) => r.b < 0),
    flat = rows.filter((r) => r.b === 0);
  const all = conditionalBeta(rows),
    upside = conditionalBeta(up),
    downside = conditionalBeta(down);
  return {
    all,
    upside,
    downside,
    flat: flat.length,
    deltaBeta: upside.beta !== null && downside.beta !== null
      ? upside.beta - downside.beta
      : null,
    deltaCorrelation:
      upside.correlation !== null && downside.correlation !== null
        ? upside.correlation - downside.correlation
        : null,
  };
}
export function indexedBetaPrices(prices, interval) {
  if (!prices.length) return { a: [], b: [] };
  const a = [], b = [], first = prices[0];
  prices.forEach((p, i) => {
    if (i && nextBetaTime(prices[i - 1].time, interval) !== p.time) {
      const time = nextBetaTime(prices[i - 1].time, interval) / 1000;
      a.push({ time });
      b.push({ time });
    }
    a.push({ time: p.time / 1000, value: p.a / first.a * 100 });
    b.push({ time: p.time / 1000, value: p.b / first.b * 100 });
  });
  return { a, b };
}
export async function fetchBetaHistory(
  asset,
  request,
  { fetchImpl = fetch, signal } = {},
) {
  const response = await fetchImpl("https://api.hyperliquid.xyz/info", {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(20000)])
      : AbortSignal.timeout(20000),
    body: JSON.stringify({
      type: "candleSnapshot",
      req: {
        coin: asset,
        interval: request.source,
        startTime: request.startTime,
        endTime: request.endTime,
      },
    }),
  });
  if (!response.ok) {
    throw Error(
      `Exchange history request failed (${response.status}). Retry shortly.`,
    );
  }
  return parseBetaCandles(await response.json(), asset, request);
}
