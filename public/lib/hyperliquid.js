import {isTradFiMarket} from "./asset-universe.js?v=20261123-tradfi1";
export const INFO_ENDPOINT = "https://api.hyperliquid.xyz/info";

const FIVE_MINUTES_MS = 5 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;
export const MAX_CANDLE_BARS = 5_000;
export const CANDLE_INTERVALS = [
  { value: "1m", label: "1M", milliseconds: 60_000 },
  { value: "3m", label: "3M", milliseconds: 3 * 60_000 },
  { value: "5m", label: "5M", milliseconds: FIVE_MINUTES_MS },
  { value: "15m", label: "15M", milliseconds: 15 * 60_000 },
  { value: "30m", label: "30M", milliseconds: 30 * 60_000 },
  { value: "1h", label: "1H", milliseconds: ONE_HOUR_MS },
  { value: "2h", label: "2H", milliseconds: 2 * ONE_HOUR_MS },
  { value: "4h", label: "4H", milliseconds: 4 * ONE_HOUR_MS },
  { value: "8h", label: "8H", milliseconds: 8 * ONE_HOUR_MS },
  { value: "12h", label: "12H", milliseconds: 12 * ONE_HOUR_MS },
  { value: "1d", label: "1D", milliseconds: 24 * ONE_HOUR_MS },
  { value: "3d", label: "3D", milliseconds: 3 * 24 * ONE_HOUR_MS },
  { value: "1w", label: "1W", milliseconds: 7 * 24 * ONE_HOUR_MS },
  { value: "1M", label: "1MO", milliseconds: 30 * 24 * ONE_HOUR_MS },
];
const CANDLE_INTERVAL_MS = new Map(CANDLE_INTERVALS.map(({ value, milliseconds }) => [value, milliseconds]));
const PRICE_CHANGE_WINDOWS = [
  { label: "1w", milliseconds: 7 * 24 * ONE_HOUR_MS },
  { label: "1d", milliseconds: 24 * ONE_HOUR_MS },
  { label: "6h", milliseconds: 6 * 60 * 60 * 1000 },
  { label: "1h", milliseconds: ONE_HOUR_MS },
  { label: "30m", milliseconds: 30 * 60 * 1000 },
  { label: "10m", milliseconds: 10 * 60 * 1000 },
  { label: "5m", milliseconds: FIVE_MINUTES_MS },
];
const VOLATILITY_HISTORY_MS = 30 * 24 * ONE_HOUR_MS;
const RECENT_REFERENCE_TOLERANCE_MS = FIVE_MINUTES_MS + 60_000;
const HOURLY_REFERENCE_TOLERANCE_MS = ONE_HOUR_MS + 60_000;

export async function postInfo(payload, fetchImpl = fetch, timeoutMs = 15_000) {
  const controller = new AbortController();
  const timeoutError = new Error(`Hyperliquid API request timed out after ${timeoutMs}ms`);
  const timeout = setTimeout(() => controller.abort(timeoutError), timeoutMs);
  let response;
  try {
    response = await fetchImpl(INFO_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (error) {
    if (controller.signal.aborted) throw timeoutError;
    throw error;
  } finally {
    clearTimeout(timeout);
  }

  if (!response.ok) {
    throw new Error(`Hyperliquid API returned ${response.status}`);
  }

  return response.json();
}

export async function fetchDexNames(fetchImpl = fetch) {
  const dexes = await postInfo({ type: "perpDexs" }, fetchImpl);
  return [
    "",
    ...dexes
      .filter(Boolean)
      .map((dex) => dex.name)
      .filter(Boolean),
  ];
}

export async function fetchPerpAnnotations(fetchImpl = fetch) {
  const payload = await postInfo({ type: "perpConciseAnnotations" }, fetchImpl);
  if (!Array.isArray(payload)) return new Map();
  return new Map(payload.flatMap((entry) => {
    if (!Array.isArray(entry) || typeof entry[0] !== "string" || !entry[1] || typeof entry[1] !== "object") return [];
    const [id, annotation] = entry;
    return [[id, {
      category: String(annotation.category ?? "").toLowerCase(),
      displayName: String(annotation.displayName ?? ""),
      keywords: Array.isArray(annotation.keywords)
        ? annotation.keywords.map((keyword) => String(keyword).toLowerCase()).filter(Boolean)
        : [],
    }]];
  }));
}

export async function fetchMarketsForDex(dex, fetchImpl = fetch, dexMetadata = null) {
  const [meta, contexts] = await postInfo(
    { type: "metaAndAssetCtxs", dex },
    fetchImpl,
  );
  const marginTables = new Map(meta.marginTables ?? []);

  return meta.universe.map((asset, index) => {
    const context = contexts[index] ?? {};
    const markPrice = toNumber(context.markPx);
    const previousPrice = toNumber(context.prevDayPx);
    const marginTableId = asset.marginTableId ?? asset.maxLeverage;
    let priorMaintenanceRate = 0;
    let priorMaintenanceDeduction = 0;
    const marginTiers = [...(marginTables.get(marginTableId)?.marginTiers ?? [
      { lowerBound: "0", maxLeverage: asset.maxLeverage },
    ])].sort((left, right) => Number(left.lowerBound) - Number(right.lowerBound)).map((tier, tierIndex) => {
      const lowerBound = Number(tier.lowerBound);
      const maintenanceRate = 1 / (tier.maxLeverage * 2);
      const maintenanceDeduction = tierIndex === 0 ? 0
        : priorMaintenanceDeduction + lowerBound * (maintenanceRate - priorMaintenanceRate);
      priorMaintenanceRate = maintenanceRate;
      priorMaintenanceDeduction = maintenanceDeduction;
      return { lowerBound, maxLeverage: tier.maxLeverage, maintenanceRate, maintenanceDeduction };
    });

    return {
      id: asset.name,
      symbol: asset.name.includes(":")
        ? asset.name.split(":").at(-1)
        : asset.name,
      dex: dex || "Hyperliquid",
      dexId: dex,
      markPrice,
      markPriceRaw: context.markPx ?? null,
      previousPrice,
      changePercent:
        markPrice !== null && previousPrice
          ? ((markPrice - previousPrice) / previousPrice) * 100
          : null,
      volume24h: toNumber(context.dayNtlVlm),
      openInterest: toNumber(context.openInterest),
      openInterestNotional: notionalOpenInterest(context.openInterest, context.markPx),
      funding: toNumber(context.funding),
      maxLeverage: asset.maxLeverage ?? null,
      sizeDecimals: asset.szDecimals ?? null,
      onlyIsolated: asset.onlyIsolated === true,
      marginMode: asset.marginMode ?? null,
      growthMode: asset.growthMode ?? null,
      deployerFeeScale: dexMetadata?.deployerFeeScale ?? null,
      marginTiers,
      isDelisted: Boolean(asset.isDelisted),
      contextIndex: index,
    };
  });
}

export async function fetchAllMarkets(fetchImpl = fetch, { requireAnnotations = false, requireComplete = false } = {}) {
  const annotationsRequest = fetchPerpAnnotations(fetchImpl);
  const [dexes, annotations] = await Promise.all([
    postInfo({ type: "perpDexs" }, fetchImpl),
    requireAnnotations ? annotationsRequest : annotationsRequest.catch(() => new Map()),
  ]);
  const dexConfigs = [
    { name: "", deployerFeeScale: null },
    ...dexes.filter(Boolean).filter(({ name }) => name),
  ];
  const results = await Promise.allSettled(
    dexConfigs.map((dex) => retry(() => fetchMarketsForDex(dex.name, fetchImpl, dex), 2)),
  );

  const markets = results.flatMap((result) =>
    result.status === "fulfilled" ? result.value : [],
  );

  if (!markets.length) {
    const firstError = results.find((result) => result.status === "rejected");
    throw firstError?.reason ?? new Error("No Hyperliquid markets were returned");
  }

  const failures = results.flatMap((result, index) => result.status === "rejected"
    ? [dexConfigs[index]?.name || "native"]
    : []);
  if (requireComplete && failures.length) {
    throw new Error(`Hyperliquid catalog incomplete (${failures.join(", ")}); retrying.`);
  }

  return markets
    .filter((market) => !market.isDelisted)
    .map((market) => ({ ...market, ...(annotations.get(market.id) ?? {}) }))
    .filter(isTradFiMarket);
}

export function applyLiveMarketContext(market, context) {
  const markPrice = toNumber(context.markPx) ?? market.markPrice;
  const previousPrice = toNumber(context.prevDayPx) ?? market.previousPrice;

  return {
    ...market,
    markPrice,
    markPriceRaw: context.markPx ?? market.markPriceRaw,
    previousPrice,
    changePercent:
      markPrice !== null && previousPrice
        ? ((markPrice - previousPrice) / previousPrice) * 100
        : null,
    volume24h: toNumber(context.dayNtlVlm) ?? market.volume24h,
    openInterest: toNumber(context.openInterest) ?? market.openInterest,
    openInterestNotional: notionalOpenInterest(
      toNumber(context.openInterest) ?? market.openInterest,
      markPrice,
    ),
    funding: toNumber(context.funding) ?? market.funding,
  };
}

export function mapAllDexsAssetContexts(payload, markets) {
  const contexts = payload?.ctxs;
  if (!contexts || typeof contexts !== "object") return new Map();
  const byDex = new Map();
  for (const [key, value] of Object.entries(contexts)) {
    if (Array.isArray(value) && typeof value[0] === "string" && Array.isArray(value[1])) {
      byDex.set(value[0], value[1]);
    } else if (Array.isArray(value)) {
      byDex.set(key, value);
    }
  }
  const result = new Map();
  for (const market of Array.isArray(markets) ? markets : []) {
    const dexContexts = byDex.get(market.dexId ?? "");
    const context = Array.isArray(dexContexts) ? dexContexts[market.contextIndex] : null;
    if (context && typeof context === "object") result.set(market.id, context);
  }
  return result;
}

export function notionalOpenInterest(openInterest, markPrice) {
  const units = toNumber(openInterest);
  const price = toNumber(markPrice);
  return units !== null && price !== null ? units * price : null;
}

async function retry(operation, retries) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try { return await operation(); }
    catch (error) { lastError = error; }
  }
  throw lastError;
}

export async function fetchAverageDailyVolume(asset, fetchImpl = fetch, now = Date.now()) {
  const endTime = Number(now);
  const startTime = endTime - (30 * 24 * 60 * 60 * 1000);
  const candles = await postInfo({
    type: "candleSnapshot",
    req: { coin: asset, interval: "1d", startTime, endTime },
  }, fetchImpl);
  const dailyVolumes = candles
    .map((candle) => ({ close: toNumber(candle.c), volume: toNumber(candle.v) }))
    .filter(({ close, volume }) => close !== null && volume !== null)
    .map(({ close, volume }) => close * volume);

  if (!dailyVolumes.length) return null;
  return dailyVolumes.reduce((total, volume) => total + volume, 0) / dailyVolumes.length;
}

export async function fetchPriceHistory(asset, fetchImpl = fetch, now = Date.now()) {
  const endTime = Number(now);
  const [hourlyCandles, fiveMinuteCandles] = await Promise.all([
    postInfo({
      type: "candleSnapshot",
      req: {
        coin: asset,
        interval: "1h",
        startTime: endTime - VOLATILITY_HISTORY_MS - ONE_HOUR_MS,
        endTime,
      },
    }, fetchImpl),
    postInfo({
      type: "candleSnapshot",
      req: {
        coin: asset,
        interval: "5m",
        startTime: endTime - (24 * ONE_HOUR_MS) - FIVE_MINUTES_MS,
        endTime,
      },
    }, fetchImpl),
  ]);

  const pointsByTime = new Map();
  [...hourlyCandles, ...fiveMinuteCandles]
    .map((candle) => ({ time: toNumber(candle.T ?? candle.t), price: toNumber(candle.c) }))
    .filter(({ time, price }) => time !== null && price !== null)
    .forEach((point) => pointsByTime.set(point.time, point));
  return [...pointsByTime.values()].sort((left, right) => left.time - right.time);
}

export async function fetchCandles(asset, interval = "1h", count = MAX_CANDLE_BARS, fetchImpl = fetch, now = Date.now()) {
  if (!CANDLE_INTERVAL_MS.has(interval)) throw new Error(`Unsupported candle interval: ${interval}`);
  const endTime = Number(now);
  const requestedCount = Math.min(MAX_CANDLE_BARS, Math.max(1, Math.floor(Number(count)) || 1));
  const candles = await postInfo({
    type: "candleSnapshot",
    req: {
      coin: asset,
      interval,
      startTime: 0,
      endTime,
    },
  }, fetchImpl);

  return candles
    .map(normalizeCandle)
    .filter(Boolean)
    .sort((left, right) => left.time - right.time)
    .slice(-requestedCount);
}

export function normalizeCandle(candle) {
  const normalized = {
    time: toNumber(candle?.t ?? candle?.T),
    open: toNumber(candle?.o),
    high: toNumber(candle?.h),
    low: toNumber(candle?.l),
    close: toNumber(candle?.c),
    volume: toNumber(candle?.v),
    trades: toNumber(candle?.n),
  };
  if (Object.values(normalized).some((value) => value === null)) return null;
  return { ...normalized, time: Math.floor(normalized.time / 1000) };
}

export function mergeLiveCandle(candles, candle, limit = MAX_CANDLE_BARS) {
  if (!candle) return candles;
  const latest = candles.at(-1);
  if (latest?.time === candle.time) return [...candles.slice(0, -1), candle];
  if (latest && candle.time < latest.time) return candles;
  return [...candles, candle].slice(-limit);
}

export function buildPriceChangeSignals(markPrice, points, now = Date.now(), volatilityPoints = points, volatilityOverride = null) {
  if (!Number.isFinite(markPrice) || markPrice <= 0) {
    return PRICE_CHANGE_WINDOWS.map(({ label }) => ({
      label,
      direction: "neutral",
      intensity: "light",
      changePercent: null,
      referencePrice: null,
    }));
  }

  const volatility = Number.isFinite(volatilityOverride) && volatilityOverride >= 0
    ? volatilityOverride : estimateFiveMinuteVolatility(volatilityPoints);
  return PRICE_CHANGE_WINDOWS.map(({ label, milliseconds }) => {
    const change = priceChangeForWindow(markPrice, points, milliseconds, now);
    if (!change) {
      return {
        label,
        direction: "neutral",
        intensity: "light",
        changePercent: null,
        referencePrice: null,
      };
    }

    const { changePercent, referencePrice, referenceTime } = change;
    const normalizedMove = Math.abs(changePercent) / Math.max(
      volatility * Math.sqrt(milliseconds / FIVE_MINUTES_MS),
      0.05 * Math.sqrt(milliseconds / (60 * 60 * 1000)),
    );
    return {
      label,
      changePercent,
      referencePrice,
      referenceTime,
      direction: changePercent >= 0 ? "up" : "down",
      intensity: normalizedMove >= 3
        ? "strong"
        : normalizedMove >= 1.5 ? "medium" : "light",
    };
  });
}

export function priceChangeForWindow(markPrice, points, milliseconds, now = Date.now()) {
  if (!Number.isFinite(markPrice) || markPrice <= 0 || !Number.isFinite(milliseconds) || milliseconds <= 0) return null;
  const targetTime = Number(now) - milliseconds;
  const canonical = points.some(point => point.horizon !== undefined);
  const references = canonical ? points.filter(point => point.horizon === milliseconds / 60_000) : points;
  const tolerance = canonical ? 120_000 : milliseconds > 24 * ONE_HOUR_MS
    ? HOURLY_REFERENCE_TOLERANCE_MS
    : RECENT_REFERENCE_TOLERANCE_MS;
  const previous = latestPointAtOrBefore(references, targetTime, tolerance);
  if (!previous) return null;
  return {
    changePercent: ((markPrice - previous.price) / previous.price) * 100,
    referencePrice: previous.price,
    referenceTime: previous.time,
  };
}

function latestPointAtOrBefore(points, targetTime, tolerance) {
  for (let index = points.length - 1; index >= 0; index -= 1) {
    if (points[index].time <= targetTime) {
      return targetTime - points[index].time <= tolerance ? points[index] : null;
    }
  }
  return null;
}

function estimateFiveMinuteVolatility(points) {
  const returns = [];
  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1];
    const current = points[index];
    const elapsed = current.time - previous.time;
    if (elapsed <= 0 || elapsed > FIVE_MINUTES_MS * 2) continue;
    returns.push(Math.abs(((current.price - previous.price) / previous.price) * 100)
      * Math.sqrt(FIVE_MINUTES_MS / elapsed));
  }
  if (!returns.length) return 0;
  returns.sort((left, right) => left - right);
  return returns[Math.floor(returns.length / 2)];
}

function toNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}
