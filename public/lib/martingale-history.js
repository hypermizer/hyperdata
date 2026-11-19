export const MARTINGALE_INTERVALS = [
  ["1m", 60000],
  ["3m", 180000],
  ["5m", 300000],
  ["15m", 900000],
  ["30m", 1800000],
  ["1h", 3600000],
  ["2h", 7200000],
  ["4h", 14400000],
  ["8h", 28800000],
  ["12h", 43200000],
  ["1d", 86400000],
].map(([value, milliseconds]) => ({ value, milliseconds }));

export function martingaleHistoryRequest(
  start,
  requested = "auto",
  now = Date.now(),
) {
  if (!Number.isFinite(start) || start >= now || start < Date.UTC(2020, 0, 1)) {
    throw Error("Choose a start in the past, in UTC.");
  }
  const minimum = requested === "auto"
    ? 60000
    : MARTINGALE_INTERVALS.find((x) => x.value === requested)?.milliseconds;
  if (!minimum) throw Error("Invalid candle interval.");
  const interval = MARTINGALE_INTERVALS.find((x) =>
    x.milliseconds >= minimum && (now - start) / x.milliseconds <= 4500
  );
  if (!interval) throw Error("The requested history is too long.");
  return {
    ...interval,
    startTime: Math.ceil(start / interval.milliseconds) * interval.milliseconds,
    endTime: now,
    coarsened: requested !== "auto" && interval.milliseconds > minimum,
  };
}

export function parseMartingaleCandles(raw, request, asset) {
  if (!Array.isArray(raw)) throw Error("Candle history is unavailable.");
  const rows = new Map();
  for (const b of raw) {
    if (b.s !== asset || b.i !== request.value) {
      throw Error("Unverified asset or candle interval.");
    }
    const time = Number(b.t), end = Number(b.T);
    if (
      !Number.isSafeInteger(time) || !Number.isSafeInteger(end) || end < time
    ) throw Error("Invalid candle timestamps.");
    if (
      time < request.startTime || time + request.milliseconds > request.endTime
    ) continue;
    const row = {
      time: time / 1000,
      open: Number(b.o),
      high: Number(b.h),
      low: Number(b.l),
      close: Number(b.c),
      volume: Number(b.v),
    };
    if (
      ![row.open, row.high, row.low, row.close].every((x) =>
        Number.isFinite(x) && x > 0
      ) || row.high < Math.max(row.open, row.close, row.low) ||
      row.low > Math.min(row.open, row.close, row.high)
    ) throw Error("Invalid candle prices.");
    const old = rows.get(time);
    if (old && JSON.stringify(old) !== JSON.stringify(row)) {
      throw Error("Conflicting candle history.");
    }
    rows.set(time, row);
  }
  const candles = [...rows.values()].sort((a, b) => a.time - b.time);
  if (!candles.length) {
    throw Error(
      "No completed candles exist for this start and interval. Choose an earlier start or a smaller interval.",
    );
  }
  if (candles.length > 4501) {
    throw Error("Candle history exceeded the requested bounds.");
  }
  return candles;
}

export function martingaleMarketMetadata(meta, asset) {
  if ((meta?.collateralToken ?? 0) !== 0) {
    throw Error(
      "This market uses non-USDC collateral; a USDC conversion model is required.",
    );
  }
  const raw = meta?.universe?.find((x) => x.name === asset && !x.isDelisted);
  if (!raw) {
    throw Error("Asset metadata is unavailable or the market is delisted.");
  }
  const id = raw.marginTableId ?? raw.maxLeverage;
  const rawTiers = new Map(meta.marginTables ?? []).get(id)?.marginTiers ??
    (id < 50 ? [{ lowerBound: "0", maxLeverage: id }] : null);
  if (!rawTiers?.length) {
    throw Error("The exchange did not return this asset's margin table.");
  }
  let priorRate = 0, priorDeduction = 0;
  const marginTiers = [...rawTiers].sort((a, b) =>
    Number(a.lowerBound) - Number(b.lowerBound)
  ).map((t, i) => {
    const lowerBound = Number(t.lowerBound),
      maxLeverage = Number(t.maxLeverage),
      maintenanceRate = 1 / (2 * maxLeverage);
    const maintenanceDeduction = i
      ? priorDeduction + lowerBound * (maintenanceRate - priorRate)
      : 0;
    priorRate = maintenanceRate;
    priorDeduction = maintenanceDeduction;
    return { lowerBound, maxLeverage, maintenanceRate, maintenanceDeduction };
  });
  return {
    id: asset,
    sizeDecimals: raw.szDecimals,
    maxLeverage: raw.maxLeverage,
    marginTiers,
  };
}

export async function fetchMartingaleHistory(
  asset,
  start,
  interval,
  { signal, fetchImpl = fetch, now = Date.now() } = {},
) {
  const request = martingaleHistoryRequest(start, interval, now);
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
        interval: request.value,
        startTime: request.startTime,
        endTime: request.endTime,
      },
    }),
  });
  if (!response.ok) {
    throw Error(`Exchange history request failed (${response.status}).`);
  }
  const candles = parseMartingaleCandles(await response.json(), request, asset);
  return {
    candles,
    request,
    gaps:
      candles.slice(1).filter((b, i) =>
        b.time - candles[i].time > request.milliseconds / 1000 * 1.5
      ).length,
  };
}
