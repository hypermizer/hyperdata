export const RSI_FRAMES = [
  { key: "1y", label: "1Y" },
  { key: "1mo", label: "1MO" },
  { key: "1w", label: "1W" },
  { key: "1d", label: "1D" },
  { key: "6h", label: "6H", ms: 21600000 },
  { key: "1h", label: "1H", ms: 3600000 },
  { key: "30m", label: "30M", ms: 1800000 },
  { key: "10m", label: "10M", ms: 600000 },
  { key: "5m", label: "5M", ms: 300000 },
];
const zoneFormats = new Map();
export function rsiCalendarTime(time, timezone = "UTC") {
  if (!zoneFormats.has(timezone)) {
    zoneFormats.set(
      timezone,
      new Intl.DateTimeFormat("en-US", {
        timeZone: timezone,
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        second: "numeric",
        hourCycle: "h23",
      }),
    );
  }
  const p = Object.fromEntries(
    zoneFormats.get(timezone).formatToParts(new Date(time)).map(
      (p) => [p.type, p.value],
    ),
  );
  return Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    Number(p.hour),
    Number(p.minute),
    Number(p.second),
    new Date(time).getUTCMilliseconds(),
  );
}
export function rsiUtcTime(calendarTime, timezone = "UTC") {
  let time = calendarTime;
  for (let i = 0; i < 4; i++) {
    const difference = calendarTime - rsiCalendarTime(time, timezone);
    if (Math.abs(difference) < 1) return time;
    time += difference;
  }
  throw Error("Unverified Yahoo calendar boundary");
}
export function wilderRsi(closes, period = 14) {
  if (!Number.isInteger(period) || period < 1) {
    throw Error("Invalid RSI period");
  }
  if (closes.some((x) => !Number.isFinite(x) || x <= 0)) {
    throw Error("Invalid RSI close");
  }
  if (closes.length <= period) return null;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const change = closes[i] - closes[i - 1];
    gain += Math.max(0, change);
    loss += Math.max(0, -change);
  }
  gain /= period;
  loss /= period;
  for (let i = period + 1; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];
    gain = (gain * (period - 1) + Math.max(0, change)) / period;
    loss = (loss * (period - 1) + Math.max(0, -change)) / period;
  }
  return gain === 0 && loss === 0
    ? 50
    : loss === 0
    ? 100
    : gain === 0
    ? 0
    : 100 - 100 / (1 + gain / loss);
}
export function rsiBucket(time, key) {
  const frame = RSI_FRAMES.find((x) => x.key === key);
  if (!frame) throw Error("Unknown RSI interval");
  if (frame.ms) {
    const start = Math.floor(time / frame.ms) * frame.ms;
    return { start, end: start + frame.ms };
  }
  const date = new Date(time),
    y = date.getUTCFullYear(),
    m = date.getUTCMonth(),
    d = date.getUTCDate();
  if (key === "1y") {
    return { start: Date.UTC(y, 0, 1), end: Date.UTC(y + 1, 0, 1) };
  }
  if (key === "1mo") {
    return { start: Date.UTC(y, m, 1), end: Date.UTC(y, m + 1, 1) };
  }
  if (key === "1w") {
    const start = Date.UTC(y, m, d) - (date.getUTCDay() + 6) % 7 * 86400000;
    return { start, end: start + 604800000 };
  }
  const start = Date.UTC(y, m, d);
  return { start, end: start + 86400000 };
}
export function rsiBars(points, key, now = Date.now(), coverageStart = null) {
  const buckets = new Map();
  for (const p of points) {
    if (
      !Number.isFinite(p.time) || !Number.isFinite(p.end) || p.end <= p.time ||
      !Number.isFinite(p.close) || p.close <= 0
    ) throw Error("Invalid RSI observation");
    if (p.end > now) continue;
    const bucket = rsiBucket(p.time, key);
    if (
      (bucket.end > now && !(key === "1d" && p.sessionComplete)) ||
      p.end > bucket.end ||
      (coverageStart != null && bucket.start < coverageStart)
    ) continue;
    const old = buckets.get(bucket.start);
    if (!old || p.time > old.lastTime) {
      buckets.set(bucket.start, {
        time: bucket.start,
        end: key === "1d" && p.sessionComplete ? p.end : bucket.end,
        close: p.close,
        lastTime: p.time,
      });
    }
  }
  return [...buckets.values()].sort((a, b) => a.time - b.time).slice(-250);
}
export function mergeRsiPoints(previous, incoming, limit) {
  const byTime = new Map(previous.map((p) => [p.time, p]));
  for (const p of incoming) byTime.set(p.time, p);
  return [...byTime.values()].sort((a, b) => a.time - b.time).slice(-limit);
}
export function parseHyperliquidRsi(raw, asset, interval, now = Date.now()) {
  if (!Array.isArray(raw)) throw Error("Hyperliquid history unavailable");
  const step = { "5m": 300000, "1h": 3600000, "1d": 86400000 }[interval];
  if (!step) throw Error("Invalid base interval");
  const byTime = new Map();
  for (const b of raw) {
    if (b.s !== asset || b.i !== interval) {
      throw Error("Unverified Hyperliquid candle identity");
    }
    const time = Number(b.t), end = time + step, close = Number(b.c);
    if (!Number.isSafeInteger(time) || !Number.isFinite(close) || close <= 0) {
      throw Error("Invalid Hyperliquid close");
    }
    if (end > now) continue;
    const old = byTime.get(time);
    if (old && old.close !== close) {
      throw Error("Conflicting Hyperliquid closes");
    }
    byTime.set(time, { time, end, close });
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}
export function parseYahooRsi(payload, symbol, interval, now = Date.now()) {
  const r = payload?.chart?.result?.[0];
  if (
    payload?.chart?.error || !r ||
    String(r.meta?.symbol).toUpperCase() !== symbol.toUpperCase()
  ) throw Error("Yahoo history unavailable or identity mismatch");
  if (r.meta.dataGranularity !== interval) {
    throw Error("Yahoo returned a different candle interval");
  }
  if (symbol.endsWith("-USD") && r.meta.instrumentType !== "CRYPTOCURRENCY") {
    throw Error("Yahoo crypto identity mismatch");
  }
  const times = r.timestamp ?? [],
    quote = r.indicators?.quote?.[0]?.close ?? [];
  const adjusted = r.indicators?.adjclose?.[0]?.adjclose;
  const useAdjusted = interval !== "5m" && Array.isArray(adjusted);
  const closes = useAdjusted ? adjusted : quote, points = [];
  const timezone = r.meta.exchangeTimezoneName ?? "UTC";
  const calendarNow = interval === "5m" ? now : rsiCalendarTime(now, timezone);
  let formatter;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
    });
  } catch {
    throw Error("Yahoo timezone unavailable");
  }
  for (let i = 0; i < times.length; i++) {
    if (closes[i] == null) continue;
    const timestamp = Number(times[i]) * 1000, close = Number(closes[i]);
    if (
      !Number.isSafeInteger(timestamp) || !Number.isFinite(close) || close <= 0
    ) throw Error("Invalid Yahoo close");
    let time = timestamp, end = timestamp + 300000, sessionComplete = false;
    if (interval !== "5m") {
      const parts = Object.fromEntries(
        formatter.formatToParts(new Date(timestamp)).map(
          (p) => [p.type, p.value],
        ),
      );
      time = Date.UTC(
        Number(parts.year),
        Number(parts.month) - 1,
        interval === "1mo" ? 1 : Number(parts.day),
      );
      end = interval === "1mo" ? rsiBucket(time, "1mo").end : time + 86400000;
      // Exclude the current exchange-local session/month, including its live daily bar.
      const current = Object.fromEntries(
        formatter.formatToParts(new Date(now)).map((p) => [p.type, p.value]),
      );
      const currentDate = Date.UTC(
        Number(current.year),
        Number(current.month) - 1,
        interval === "1mo" ? 1 : Number(current.day),
      );
      if (time >= currentDate) {
        const regular = r.meta.currentTradingPeriod?.regular;
        if (
          interval === "1d" && time === currentDate &&
          regular?.start * 1000 >= timestamp &&
          regular.end * 1000 + 30000 <= now
        ) {
          end = rsiCalendarTime(regular.end * 1000, timezone);
          sessionComplete = true;
        } else continue;
      }
    }
    if (end <= calendarNow) {
      points.push({
        time,
        end,
        close,
        ...(sessionComplete ? { sessionComplete: true } : {}),
      });
    }
  }
  return {
    points: mergeRsiPoints([], points, interval === "5m" ? 18000 : 5000),
    symbol,
    priceBasis: useAdjusted ? "Yahoo adjusted closes" : "Yahoo closes",
    timezone,
    interval,
    calendarVersion: 1,
  };
}
export function computeRsiReadings(state, now = Date.now()) {
  return RSI_FRAMES.map((frame) => {
    const short = Boolean(frame.ms),
      base = short
        ? (frame.key === "6h" && state.hourly?.length
          ? state.hourly
          : state.five)
        : state.daily;
    // RSI needs a verified closing price, not the opening history of that
    // candle. In particular, a listing's first completed year still has a
    // valid year-end close even when it listed partway through the year.
    const primary = rsiBars(base ?? [], frame.key, now);
    const recovering = Boolean(
      (!short && state.dailyRecovering) || state.recovering &&
          (short ||
            Math.max(state.dailyAt ?? 0, state.daily?.at(-1)?.end ?? 0) <
              Math.floor(now / 86400000) * 86400000),
    );
    let bars = primary,
      value = recovering ? null : wilderRsi(primary.map((p) => p.close)),
      source = "hyperliquid",
      symbol = state.asset,
      priceBasis =
        "Hyperliquid trade closes; no-trade intervals retain the last close",
      fetchedAt = short
        ? Math.max(state.fiveAt ?? 0, state.streamAt ?? 0)
        : Math.max(state.dailyAt ?? 0, state.streamAt ?? 0),
      calendarZone = null;
    if (value === null) {
      const fallback = short
        ? state.yahoo?.five
        : ["1mo", "1y"].includes(frame.key)
        ? state.yahoo?.monthly
        : state.yahoo?.daily;
      if (fallback) {
        calendarZone = !short ? fallback.timezone ?? "UTC" : null;
        bars = rsiBars(
          fallback.points,
          frame.key,
          calendarZone ? rsiCalendarTime(now, calendarZone) : now,
        );
        value = wilderRsi(bars.map((p) => p.close));
        source = "yahoo";
        symbol = fallback.symbol;
        priceBasis = fallback.priceBasis;
        fetchedAt = fallback.fetchedAt ?? null;
      }
    }
    return {
      frame: frame.key,
      value,
      source: value === null ? null : source,
      symbol: value === null ? null : symbol,
      priceBasis,
      samples: bars.length,
      closedAt: bars.length
        ? (calendarZone
          ? rsiUtcTime(bars.at(-1).end, calendarZone)
          : bars.at(-1).end)
        : null,
      checkedAt: now,
      fetchedAt,
      status: value === null
        ? (recovering ? "warming" : state.seeded ? "unavailable" : "warming")
        : "ready",
      reason: value === null
        ? (recovering
          ? "Recovering a candle gap after reconnect; values are withheld until missing candles are verified."
          : state.errors?.[frame.key] ?? state.yahooError ??
            (state.yahooSymbol
              ? `Only ${bars.length} completed candles; RSI(14) needs 15.`
              : "No verified Yahoo counterpart; Hyperliquid history has fewer than 15 completed candles."))
        : null,
    };
  });
}
