import "./hl-budget-fetch.js";
import { rsiYahooRefreshDue } from "./rsi-scheduling.js";
import { createServiceClient } from "../supabase/functions/_shared/database.ts";
import { fetchAllMarkets } from "../public/lib/hyperliquid.js";
import { yahooSymbolForAsset } from "../supabase/functions/_shared/asset-identity.ts";
import { rsiProxySymbol } from "./rsi-symbols.js";
import { rsiTradeFrame } from "./rsi-trades.js";
import { fillRsiCandles, rsiQuietCloses } from "./rsi-candles.js";
import { rsiNeedsRecovery, rsiShouldRestoreClose } from "./rsi-recovery.js";
import {
  computeRsiReadings,
  mergeRsiPoints,
  parseHyperliquidRsi,
  parseYahooRsi,
  rsiBars,
} from "../public/lib/rsi.js";

const client = createServiceClient(
  Deno.env.get("LOCAL_DATA_URL"),
  Deno.env.get("LOCAL_SERVICE_TOKEN"),
);
const cache = new Map(),
  yahoo = new Map(),
  pending = new Map(),
  dirty = new Set();
const closeWrites = new Map();
const acknowledged = new Set(), tradeBook = new Map(), subscribedAt = new Map();
let assets = [],
  stopping = false,
  socket = null,
  lastFrame = 0,
  nextHL = 0,
  nextYahoo = 0,
  hlPause = 0,
  yahooPause = 0,
  reconnectAt = 0,
  failures = 0;
let lastMarketFrame = 0, wsError = null, lastWsWarning = 0, socketAt = 0;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const check = (result) => {
  if (result.error) throw Error(result.error.message);
  return result.data;
};
for (const signal of ["SIGINT", "SIGTERM"]) {
  Deno.addSignalListener(signal, () => {
    stopping = true;
    socket?.close();
  });
}

async function hlFetch(url, init = {}) {
  const start = Math.max(Date.now(), nextHL, hlPause);
  nextHL = start + 20 * 85; // <=706 weight/min; preserve capacity for existing services.
  if (start > Date.now()) await wait(start - Date.now());
  if (stopping) throw Error("Collector stopping");
  const response = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(20000),
  });
  if (response.status === 429) {
    hlPause = Date.now() +
      Math.max(60000, Number(response.headers.get("retry-after")) * 1000 || 0);
    throw Error("Hyperliquid rate limited; recovery paused");
  }
  // Additional candle weights are based on the actual number returned, not a guessed full window.
  if (response.ok && JSON.parse(init.body ?? "{}").type === "candleSnapshot") {
    const payload = await response.clone().json();
    nextHL = Math.max(nextHL, Date.now()) +
      Math.ceil((payload?.length ?? 0) / 60) * 85;
  }
  return response;
}
async function hlCandles(asset, interval, count) {
  const now = Date.now(),
    step = { "5m": 300000, "1h": 3600000, "1d": 86400000 }[interval],
    from = interval === "1d" ? 0 : now - count * step;
  const response = await hlFetch("https://api.hyperliquid.xyz/info", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "candleSnapshot",
      req: {
        coin: asset,
        interval,
        startTime: from,
        endTime: now,
      },
    }),
  });
  if (!response.ok) throw Error("Hyperliquid history HTTP " + response.status);
  return Object.assign(
    fillRsiCandles(
      [],
      parseHyperliquidRsi(await response.json(), asset, interval, now),
      step,
      from,
      now,
      5000,
    ),
    { verifiedThrough: now, verifiedFrom: from },
  );
}
async function repairShort(asset, state, cold = false) {
  const gap = Date.now() -
    (state.confirmedThrough ?? state.fiveAt ?? Date.now());
  const rows = await hlCandles(
    asset,
    "5m",
    cold ? 1800 : gap > 19 * 3600000 ? 5000 : 300,
  );
  state.five = fillRsiCandles(
    gap > 16 * 86400000 && !cold ? [] : state.five ?? [],
    rows,
    300000,
    rows.verifiedFrom,
    rows.verifiedThrough,
    5000,
  );
  if (state.hourly?.length) {
    state.hourly = gap > 16 * 86400000 || (state.continuityVersion ?? 0) < 3
      ? await hlCandles(asset, "1h", 1600)
      : mergeRsiPoints(
        state.hourly,
        rsiBars(state.five, "1h", Date.now(), state.five[0]?.time).filter((p) =>
          p.end > (state.hourlyAt ?? 0)
        ),
        2000,
      );
    if (state.hourly.verifiedThrough) {
      state.hourlyAt = state.hourly.verifiedThrough;
    }
  }
  state.daily = mergeRsiPoints(
    state.daily ?? [],
    rsiBars(state.five, "1d", Date.now(), state.five[0]?.time).filter((p) =>
      p.end > (state.dailyAt ?? 0)
    ),
    5000,
  );
  if (state.dailyRecovering) {
    const daily = await hlCandles(asset, "1d", 5000);
    state.daily = daily;
    state.dailyAt = daily.verifiedThrough;
    state.dailyRecovering = false;
  }
  state.fiveAt = rows.verifiedThrough;
  state.confirmedThrough = rows.verifiedThrough;
  state.continuityVersion = 5;
  state.recovering =
    Math.max(state.five.at(-1)?.end ?? 0, state.confirmedThrough) <
      Math.floor(Date.now() / 300000) * 300000;
}
function proxySymbol(market) {
  return rsiProxySymbol(market, yahooSymbolForAsset);
}
async function yahooData(symbol, kind) {
  const key = symbol + ":" + kind,
    old = yahoo.get(key),
    ttl = { five: 900000, daily: 21600000, monthly: 86400000 }[kind],
    interval = { five: "5m", daily: "1d", monthly: "1mo" }[kind];
  if (
    old && old.data.interval === interval && old.data.calendarVersion === 1 &&
    Date.now() - old.at < ttl
  ) {
    return old.data;
  }
  if (Date.now() < yahooPause) {
    if (old?.data.interval === interval && old.data.calendarVersion === 1) {
      return old.data;
    }
    throw Error("Yahoo retry cooldown");
  }
  const start = Math.max(Date.now(), nextYahoo);
  nextYahoo = start + 550;
  if (start > Date.now()) await wait(start - Date.now());
  const range = { five: "60d", daily: "5y" }[kind];
  const url = new URL(
    "https://query1.finance.yahoo.com/v8/finance/chart/" +
      encodeURIComponent(symbol),
  );
  url.searchParams.set("interval", interval);
  if (kind === "monthly") {
    url.searchParams.set("period1", "0");
    url.searchParams.set("period2", String(Math.floor(Date.now() / 1000)));
  } else url.searchParams.set("range", range);
  const response = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0", "Accept": "application/json" },
    signal: AbortSignal.timeout(12000),
  });
  if (response.status === 429) {
    yahooPause = Date.now() + 300000;
    throw Error("Yahoo rate limited; retry scheduled");
  }
  if (!response.ok) throw Error("Yahoo history HTTP " + response.status);
  const data = parseYahooRsi(await response.json(), symbol, interval);
  data.fetchedAt = Date.now();
  yahoo.set(key, { at: Date.now(), data });
  check(
    await client.from("rsi_yahoo_cache").upsert({
      symbol,
      kind,
      data,
      updated_at: new Date().toISOString(),
    }),
  );
  return data;
}
async function fallbacks(state) {
  state.yahooAttemptAt = Date.now();
  if (!state.yahooSymbol) {
    state.yahoo = {};
    return;
  }
  const readings = computeRsiReadings({ ...state, yahoo: {} }, Date.now()),
    groups = new Set();
  for (const r of readings.filter((x) => x.value === null)) {
    groups.add(
      ["1y", "1mo"].includes(r.frame)
        ? "monthly"
        : ["1w", "1d"].includes(r.frame)
        ? "daily"
        : "five",
    );
  }
  state.yahoo ??= {};
  for (const kind of Object.keys(state.yahoo)) {
    if (!groups.has(kind)) delete state.yahoo[kind];
  }
  state.yahooError = null;
  for (const kind of groups) {
    try {
      state.yahoo[kind] = await yahooData(state.yahooSymbol, kind);
    } catch (e) {
      state.yahooError = e.message;
    }
  }
}
async function persist(asset, includeState = false) {
  const state = cache.get(asset);
  if (!state) return;
  const now = Date.now(), readings = computeRsiReadings(state, now);
  const stored = { ...state };
  delete stored.yahoo;
  if (includeState) {
    check(
      await client.from("rsi_asset_cache").upsert({
        asset,
        state: stored,
        readings,
        updated_at: new Date(now).toISOString(),
      }),
    );
  } else {check(
      await client.from("rsi_asset_cache").update({
        readings,
        updated_at: new Date(now).toISOString(),
      }).eq("asset", asset),
    );}
}
function acceptTrades(trades) {
  if (!Array.isArray(trades)) throw Error("Invalid trade frame");
  for (
    const { asset, point } of rsiTradeFrame(
      tradeBook,
      pending,
      trades.filter((t) => cache.has(t?.coin)),
    )
  ) commit(asset, point);
}
function commit(asset, point, restoring = false) {
  if (point.end > Date.now()) return;
  const state = cache.get(asset);
  if (
    !state ||
    !restoring && point.end <= (state.confirmedThrough ?? state.fiveAt ?? 0)
  ) return;
  state.five = mergeRsiPoints(state.five ?? [], [point], 5000);
  state.streamAt = restoring
    ? Math.max(state.streamAt ?? 0, point.end)
    : Date.now();
  if (!restoring) {
    closeWrites.set(asset + ":" + point.time, {
      asset,
      time_ms: point.time,
      close: point.close,
    });
  }
  if (state.hourly?.length) {
    state.hourly = mergeRsiPoints(
      state.hourly,
      rsiBars(state.five, "1h", Date.now(), state.five[0]?.time).filter((p) =>
        p.end > (state.hourlyAt ?? 0)
      ),
      2000,
    );
  }
  state.daily = mergeRsiPoints(
    state.daily ?? [],
    rsiBars(state.five, "1d", Date.now(), state.five[0]?.time).filter((p) =>
      p.end > (state.dailyAt ?? 0)
    ),
    5000,
  );
  dirty.add(asset);
}
function connect() {
  if (stopping || socket || Date.now() < reconnectAt) return;
  const ws = new WebSocket("wss://api.hyperliquid.xyz/ws");
  socket = ws;
  lastFrame = Date.now();
  socketAt = Date.now();
  lastMarketFrame = 0;
  acknowledged.clear();
  subscribedAt.clear();
  wsError = null;
  ws.onopen = async () => {
    failures = 0;
    for (const m of assets) {
      const s = cache.get(m.id);
      if (
        s?.seeded &&
        (s.dailyAt ?? 0) < Math.floor(Date.now() / 86400000) * 86400000
      ) s.dailyRecovering = true;
      if (rsiNeedsRecovery(s) || s?.dailyRecovering) {
        s.recovering = true;
        dirty.add(m.id);
      }
    }
    for (const m of assets) {
      if (socket !== ws || stopping) return;
      ws.send(
        JSON.stringify({
          method: "subscribe",
          subscription: { type: "trades", coin: m.id },
        }),
      );
      await wait(110);
    }
  };
  ws.onmessage = (event) => {
    if (socket !== ws) return;
    lastFrame = Date.now();
    try {
      const data = JSON.parse(event.data);
      if (data.channel === "trades") {
        acceptTrades(data.data);
        lastMarketFrame = Date.now();
      } else if (data.channel === "subscriptionResponse") {
        const coin = data.data?.subscription?.coin;
        if (coin) {
          if (data.data.method === "unsubscribe") {
            acknowledged.delete(coin);
            subscribedAt.delete(coin);
          } else {
            acknowledged.add(coin);
            subscribedAt.set(coin, Date.now());
          }
        }
      } else if (data.channel === "error") throw Error(String(data.data));
    } catch (e) {
      wsError = e.message;
      if (Date.now() - lastWsWarning > 30000) {
        console.error("RSI stream:", wsError);
        lastWsWarning = Date.now();
      }
    }
  };
  ws.onerror = () => ws.close();
  ws.onclose = () => {
    if (socket !== ws) return;
    socket = null;
    pending.clear();
    tradeBook.clear();
    reconnectAt = Date.now() +
      Math.min(60000, 2000 * 2 ** Math.min(5, failures++));
  };
}
async function heartbeat(error = null) {
  check(
    await client.from("rsi_collector_state").upsert({
      id: true,
      heartbeat_at: new Date().toISOString(),
      connected: socket?.readyState === WebSocket.OPEN &&
        Date.now() - lastMarketFrame < 65000 &&
        acknowledged.size >= assets.length && !wsError,
      assets: assets.length,
      seeded: [...cache.values()].filter((s) =>
        s.seeded && assets.some((m) =>
          m.id === s.asset
        )
      ).length,
      last_error: error ?? wsError,
    }),
  );
}
async function restore() {
  // Seed state is intentionally private and can exceed one REST response.
  // Five rows stay below the response cap even at the database's per-row limit.
  for (let from = 0;; from += 5) {
    const rows = check(
      await client.from("rsi_asset_cache").select("asset,state").order("asset")
        .range(from, from + 4),
    );
    for (const row of rows ?? []) cache.set(row.asset, row.state);
    if ((rows ?? []).length < 5) break;
  }
  const minimum = Math.min(
    Date.now(),
    ...[...cache.values()].map((s) => s.fiveAt ?? Date.now()),
  );
  for (let from = 0;; from += 1000) {
    const saved = check(
      await client.from("rsi_candle_closes").select("*").gte(
        "time_ms",
        minimum - 300000,
      ).order("time_ms").order("asset").range(from, from + 999),
    );
    for (const p of saved ?? []) {
      if (
        cache.has(p.asset) &&
        rsiShouldRestoreClose(cache.get(p.asset), { time: Number(p.time_ms) })
      ) {
        commit(p.asset, {
          time: Number(p.time_ms),
          end: Number(p.time_ms) + 300000,
          close: Number(p.close),
        }, true);
      }
    }
    if ((saved ?? []).length < 1000) break;
  }
  closeWrites.clear();
  dirty.clear();
  for (let from = 0;; from += 5) {
    const rows = check(
      await client.from("rsi_yahoo_cache").select("*").order("symbol").order(
        "kind",
      ).range(from, from + 4),
    );
    for (const row of rows ?? []) {
      yahoo.set(row.symbol + ":" + row.kind, {
        at: Date.parse(row.updated_at),
        data: row.data,
      });
    }
    if ((rows ?? []).length < 5) break;
  }
  console.log(
    JSON.stringify({
      restoredAssets: cache.size,
      restoredYahooSeries: yahoo.size,
    }),
  );
}
await restore();
assets = await fetchAllMarkets(hlFetch, {
  requireAnnotations: true,
  requireComplete: true,
});
const supported = new Set(assets.map((m) => m.id));
for (const id of cache.keys()) if (!supported.has(id)) cache.delete(id);
// Warm common examples first, then every remaining asset without a watchlist restriction.
const first = ["xyz:NVDA", "xyz:AMD", "xyz:XYZ100"];
assets.sort((a, b) =>
  (first.includes(a.id) ? first.indexOf(a.id) : -1) < 0
    ? (first.includes(b.id) ? 1 : a.id.localeCompare(b.id))
    : (first.includes(b.id) ? first.indexOf(a.id) - first.indexOf(b.id) : -1)
);
for (const m of assets) {
  const old = cache.get(m.id), symbol = proxySymbol(m), saved = {};
  for (const kind of ["five", "daily", "monthly"]) {
    const entry = yahoo.get(symbol + ":" + kind);
    if (
      entry?.data.calendarVersion === 1 &&
      entry?.data.interval === { five: "5m", daily: "1d", monthly: "1mo" }[kind]
    ) saved[kind] = { ...entry.data, fetchedAt: entry.at };
  }
  cache.set(m.id, {
    asset: m.id,
    five: [],
    daily: [],
    seeded: false,
    ...old,
    yahooSymbol: symbol,
    yahoo: saved,
    yahooRefresh: true,
  });
  const initialized = cache.get(m.id);
  for (
    const [key, step, through] of [
      ["five", 300000, initialized.confirmedThrough ?? initialized.fiveAt],
      ["daily", 86400000, initialized.dailyAt],
      ["hourly", 3600000, initialized.hourlyAt],
    ]
  ) {
    if (through && initialized[key]?.length) {
      initialized[key] = fillRsiCandles(
        [],
        initialized[key],
        step,
        initialized[key][0].time,
        through,
        5000,
      );
    }
  }
  initialized.dailyRecovering = initialized.seeded &&
    (initialized.dailyAt ?? 0) < Math.floor(Date.now() / 86400000) * 86400000;
  if (rsiNeedsRecovery(initialized) || initialized.dailyRecovering) {
    initialized.recovering = true;
  }
  dirty.add(m.id);
}
connect();
await heartbeat();
let maintenanceBusy = false,
  lastPing = 0,
  lastPublish = 0,
  lastPrune = 0,
  catalogAt = Date.now(),
  catalogBusy = false;
async function refreshUniverse() {
  const next = await fetchAllMarkets(hlFetch, {
    requireAnnotations: true,
    requireComplete: true,
  });
  const previous = new Set(assets.map((m) => m.id)),
    current = new Set(next.map((m) => m.id));
  for (const m of next) {
    if (!cache.has(m.id)) {
      cache.set(m.id, {
        asset: m.id,
        five: [],
        daily: [],
        seeded: false,
        yahooSymbol: proxySymbol(m),
      });
    }
  }
  if (socket?.readyState === WebSocket.OPEN) {
    for (const m of assets.filter((m) => !current.has(m.id))) {
      socket.send(
        JSON.stringify({
          method: "unsubscribe",
          subscription: { type: "trades", coin: m.id },
        }),
      );
    }
    for (const m of next.filter((m) => !previous.has(m.id))) {
      if (socket?.readyState !== WebSocket.OPEN) break;
      socket.send(
        JSON.stringify({
          method: "subscribe",
          subscription: { type: "trades", coin: m.id },
        }),
      );
      await wait(110);
    }
  }
  assets = next;
  catalogAt = Date.now();
}
const timer = setInterval(async () => {
  if (stopping || maintenanceBusy) return;
  maintenanceBusy = true;
  try {
    if (!catalogBusy && Date.now() - catalogAt > 600000) {
      catalogBusy = true;
      void refreshUniverse().catch((e) => {
        catalogAt = Date.now() - 540000;
        console.error("RSI catalog retry:", e.message);
      }).finally(() => catalogBusy = false);
    }
    connect();
    if (
      socket?.readyState === WebSocket.OPEN && Date.now() - lastPing > 25000
    ) {
      socket.send(JSON.stringify({ method: "ping" }));
      lastPing = Date.now();
    }
    if (
      socket &&
      (Date.now() - lastFrame > 65000 ||
        Date.now() - (lastMarketFrame || socketAt) > 65000)
    ) socket.close();
    for (const [asset, point] of pending) {
      if (
        point.end < Date.now() - 10000 && socket?.readyState === WebSocket.OPEN
      ) {
        commit(asset, point);
        pending.delete(asset);
      }
    }
    if (
      socket?.readyState === WebSocket.OPEN &&
      Date.now() - lastMarketFrame < 65000
    ) {
      for (const m of assets) {
        const state = cache.get(m.id),
          quiet = rsiQuietCloses(state, subscribedAt.get(m.id));
        if (quiet === null) {
          state.recovering = true;
          dirty.add(m.id);
        } else for (const point of quiet) commit(m.id, point);
      }
    }
    for (const asset of [...dirty].slice(0, 30)) {
      dirty.delete(asset);
      await persist(asset);
    }
    if (closeWrites.size) {
      const batch = [...closeWrites.values()].slice(0, 500);
      check(await client.from("rsi_candle_closes").upsert(batch));
      for (const row of batch) {
        closeWrites.delete(row.asset + ":" + row.time_ms);
      }
    }
    if (Date.now() - lastPrune > 3600000) {
      check(
        await client.from("rsi_candle_closes").delete().lt(
          "time_ms",
          Date.now() - 20 * 86400000,
        ),
      );
      lastPrune = Date.now();
    }
    if (Date.now() - lastPublish > 15000) {
      await heartbeat();
      lastPublish = Date.now();
    }
  } catch (e) {
    console.error("RSI persistence:", e.message);
  } finally {
    maintenanceBusy = false;
  }
}, 1000);
try {
  while (!stopping) {
    let didWork = false;
    for (const m of assets) {
      if (stopping) break;
      const urgent = assets.find((m) =>
        cache.get(m.id)?.recovering &&
        (cache.get(m.id).retryAt ?? 0) <= Date.now()
      );
      if (urgent && urgent.id !== m.id) {
        const recovery = cache.get(urgent.id);
        didWork = true;
        try {
          await repairShort(urgent.id, recovery);
          recovery.retryAt = 0;
          await persist(urgent.id, true);
        } catch (e) {
          recovery.retryAt = Date.now() + 60000;
          console.error("RSI gap recovery:", urgent.id, e.message);
        }
      }
      const state = cache.get(m.id), now = Date.now();
      if (state.retryAt > now) continue;
      const cold = !state.seeded,
        shortDue = cold || state.recovering ||
          now - (state.fiveAt ?? 0) > 2700000,
        dailyDue = cold || now - (state.dailyAt ?? 0) > 21600000;
      const yahooDue = rsiYahooRefreshDue(state, yahoo, now);
      const hourlyDue = !state.hourlyAt &&
        assets.every((m) =>
          cache.get(m.id)?.seeded && !cache.get(m.id)?.recovering &&
          !cache.get(m.id)?.yahooRefresh
        );
      if (!shortDue && !dailyDue && !yahooDue && !hourlyDue) continue;
      didWork = true;
      try {
        if (shortDue) {
          await repairShort(m.id, state, cold);
        }
        if (dailyDue && (cold || now - (state.dailyAt ?? 0) > 21600000)) {
          const rows = await hlCandles(m.id, "1d", 5000);
          state.daily = mergeRsiPoints(state.daily ?? [], rows, 5000);
          state.dailyAt = rows.verifiedThrough;
          state.dailyRecovering = false;
        }
        // A full hourly warm-up is deferred until every asset has had its first pass.
        if (!cold && hourlyDue) {
          state.hourly = await hlCandles(m.id, "1h", 1600);
          state.hourlyAt = state.hourly.verifiedThrough;
        }
        state.seeded = true;
        state.retryAt = 0;
        state.error = null;
        state.errors = {};
        await fallbacks(state);
        state.yahooRefresh = false;
        await persist(m.id, true);
        console.log(
          JSON.stringify({
            asset: m.id,
            ready: computeRsiReadings(state).filter((x) =>
              x.value !== null
            ).length,
            seeded: state.seeded,
          }),
        );
      } catch (e) {
        state.error = e.message;
        state.retryAt = Date.now() + 60000;
        state.errors = Object.fromEntries(
          computeRsiReadings(state).filter((x) => x.value === null).map(
            (x) => [x.frame, e.message],
          ),
        );
        await persist(m.id, true);
        console.error("RSI asset recovery:", m.id, e.message);
      }
    }
    if (!didWork) await wait(3000);
  }
} finally {
  clearInterval(timer);
  socket?.close();
  for (const asset of dirty) await persist(asset, true);
  if (closeWrites.size) {
    check(
      await client.from("rsi_candle_closes").upsert([...closeWrites.values()]),
    );
  }
  await heartbeat("Collector stopped");
}
