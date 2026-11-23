import assert from "node:assert/strict";
import test from "node:test";
import {
  computeRsiReadings,
  mergeRsiPoints,
  parseHyperliquidRsi,
  parseYahooRsi,
  rsiBars,
  rsiBucket,
  rsiCalendarTime,
  rsiUtcTime,
  wilderRsi,
} from "../public/lib/rsi.js";
import { sortRsiRows } from "../public/rsi.js";
const near = (a, b, tol = 1e-6) =>
  assert.ok(Math.abs(a - b) < tol, `${a} != ${b}`);
test("Wilder RSI agrees with the published Wilder seed example and keeps 0/50/100 edge cases", () => {
  const closes = [
    44.34,
    44.09,
    44.15,
    43.61,
    44.33,
    44.83,
    45.1,
    45.42,
    45.84,
    46.08,
    45.89,
    46.03,
    45.61,
    46.28,
    46.28,
  ];
  near(wilderRsi(closes), 70.46413502109705);
  assert.equal(wilderRsi(Array(30).fill(10)), 50);
  assert.equal(wilderRsi(Array.from({ length: 30 }, (_, i) => i + 1)), 100);
  assert.equal(wilderRsi(Array.from({ length: 30 }, (_, i) => 50 - i)), 0);
  assert.equal(wilderRsi(closes.slice(0, 14)), null);
  assert.throws(() => wilderRsi([1, NaN]), /Invalid/);
});
test("UTC candle aggregation uses real calendar months, leap years and Monday weeks", () => {
  const feb = rsiBucket(Date.UTC(2024, 1, 15), "1mo");
  assert.equal(feb.end - feb.start, 29 * 86400000);
  assert.equal(
    rsiBucket(Date.UTC(2026, 10, 22, 12), "1w").start,
    Date.UTC(2026, 10, 16),
  );
  assert.equal(
    rsiBucket(Date.UTC(2026, 10, 23), "1w").start,
    Date.UTC(2026, 10, 23),
  );
  assert.equal(rsiBucket(Date.UTC(2024, 5, 1), "1y").end, Date.UTC(2025, 0, 1));
  const start = Date.UTC(2026, 10, 20),
    points = Array.from(
      { length: 72 },
      (_, i) => ({
        time: start + i * 300000,
        end: start + (i + 1) * 300000,
        close: i + 1,
      }),
    );
  assert.equal(rsiBars(points, "6h", start + 21600000, start)[0].close, 72);
  assert.equal(rsiBars(points, "6h", start + 21600000 - 1, start).length, 0);
  assert.equal(
    rsiBars(points, "6h", start + 21600000, start + 300000).length,
    0,
  );
});
test("Hyperliquid input rejects foreign identities, conflicts and forming candles", () => {
  const start = Date.UTC(2026, 10, 20),
    row = { t: start, c: "100", s: "BTC", i: "5m" };
  assert.equal(
    parseHyperliquidRsi([row], "BTC", "5m", start + 299999).length,
    0,
  );
  assert.equal(
    parseHyperliquidRsi([row], "BTC", "5m", start + 300000).length,
    1,
  );
  assert.throws(
    () =>
      parseHyperliquidRsi([{ ...row, s: "ETH" }], "BTC", "5m", start + 300000),
    /identity/,
  );
  assert.throws(
    () =>
      parseHyperliquidRsi(
        [row, { ...row, c: "101" }],
        "BTC",
        "5m",
        start + 300000,
      ),
    /Conflicting/,
  );
});
test("Yahoo dates use exchange timezone and annual aggregation excludes the current year", () => {
  const monthly = Array.from(
    { length: 20 * 12 },
    (_, i) => ({
      time: Date.UTC(2005 + Math.floor(i / 12), i % 12, 1),
      end: Date.UTC(2005 + Math.floor(i / 12), i % 12 + 1, 1),
      close: 100 + i,
    }),
  );
  const state = {
    asset: "xyz:NVDA",
    seeded: true,
    yahoo: {
      monthly: { points: monthly, symbol: "NVDA", priceBasis: "adjusted" },
    },
  };
  const annual = computeRsiReadings(state, Date.UTC(2024, 6, 1)).find((r) =>
    r.frame === "1y"
  );
  assert.equal(annual.source, "yahoo");
  assert.equal(annual.samples, 19);
  assert.equal(annual.value, 100);
  assert.equal(annual.closedAt, Date.UTC(2024, 0, 1));
  const payload = {
    chart: {
      result: [{
        meta: {
          symbol: "NVDA",
          exchangeTimezoneName: "America/New_York",
          dataGranularity: "1d",
        },
        timestamp: [Date.UTC(2026, 10, 20, 14, 30) / 1000],
        indicators: {
          quote: [{ close: [100] }],
          adjclose: [{ adjclose: [99] }],
        },
      }],
    },
  };
  const parsed = parseYahooRsi(
    payload,
    "NVDA",
    "1d",
    Date.UTC(2026, 10, 21, 6),
  );
  assert.equal(parsed.points[0].time, Date.UTC(2026, 10, 20));
  assert.equal(parsed.points[0].close, 99);
  payload.chart.result[0].meta.currentTradingPeriod = {
    regular: {
      start: Date.UTC(2026, 10, 20, 14, 30) / 1000,
      end: Date.UTC(2026, 10, 20, 21) / 1000,
    },
  };
  const completed = parseYahooRsi(
    payload,
    "NVDA",
    "1d",
    Date.UTC(2026, 10, 20, 21, 1),
  );
  assert.equal(
    rsiBars(completed.points, "1d", Date.UTC(2026, 10, 20, 21, 1)).length,
    1,
  );
  assert.equal(
    parseYahooRsi(payload, "NVDA", "1d", Date.UTC(2026, 10, 20, 20)).points
      .length,
    0,
  );
  assert.throws(() => parseYahooRsi(payload, "BTC-USD", "1d"), /identity/);
  payload.chart.result[0].meta.dataGranularity = "1wk";
  assert.throws(
    () => parseYahooRsi(payload, "NVDA", "1mo"),
    /different candle interval/,
  );
});
test("a Yahoo fallback replaces the entire series and never patches a Hyperliquid RSI seed", () => {
  const start = Date.UTC(2026, 10, 20), now = start + 100 * 300000;
  const five = Array.from(
    { length: 15 },
    (_, i) => ({
      time: start + i * 300000,
      end: start + (i + 1) * 300000,
      close: 100 + i,
    }),
  );
  const backup = {
    points: Array.from(
      { length: 50 },
      (_, i) => ({
        time: start + i * 300000,
        end: start + (i + 1) * 300000,
        close: 200 - i,
      }),
    ),
    symbol: "BTC-USD",
    priceBasis: "Yahoo closes",
  };
  const state = { asset: "BTC", five, seeded: true, yahoo: { five: backup } };
  let r = computeRsiReadings(state, now).find((r) => r.frame === "5m");
  assert.equal(r.source, "hyperliquid");
  assert.equal(r.value, 100);
  r = computeRsiReadings({ ...state, five: five.slice(0, 14) }, now).find((r) =>
    r.frame === "5m"
  );
  assert.equal(r.source, "yahoo");
  assert.equal(r.value, 0);
  assert.equal(r.samples, 50);
  const absent = computeRsiReadings({ ...state, yahoo: {} }, now).find((r) =>
    r.frame === "1y"
  );
  assert.equal(absent.value, null);
  assert.equal(absent.status, "unavailable");
});

test("a first listing year contributes its genuine completed year-end close", () => {
  const points = [];
  for (let y = 2011; y <= 2025; y++) {
    for (let month = y === 2011 ? 6 : 0; month < 12; month++) {
      points.push({
        time: Date.UTC(y, month, 1),
        end: Date.UTC(y, month + 1, 1),
        close: 100 + (y - 2011) * 12 + month,
      });
    }
  }
  const reading = computeRsiReadings({
    asset: "TEST",
    seeded: true,
    yahoo: { monthly: { points, symbol: "TEST", priceBasis: "adjusted" } },
  }, Date.UTC(2026, 10, 23)).find((r) => r.frame === "1y");
  assert.equal(reading.samples, 15);
  assert.equal(reading.value, 100);
  assert.equal(reading.source, "yahoo");
});

test("Yahoo Asian calendar completion and New York DST boundaries use the exchange clock", () => {
  const now = Date.UTC(2026, 10, 23, 17), points = [];
  for (let day = 1; day <= 23; day++) {
    points.push({
      time: Date.UTC(2026, 10, day),
      end: Date.UTC(2026, 10, day + 1),
      close: 100 + day,
    });
  }
  const reading = computeRsiReadings({
    asset: "io:XIAOMI",
    seeded: true,
    yahoo: {
      daily: {
        points,
        symbol: "1810.HK",
        timezone: "Asia/Hong_Kong",
        priceBasis: "adjusted",
      },
    },
  }, now).find((r) => r.frame === "1d");
  assert.equal(reading.samples, 23);
  assert.equal(reading.closedAt, Date.UTC(2026, 10, 23, 16));
  assert.equal(
    rsiUtcTime(Date.UTC(2024, 3, 1), "America/New_York"),
    Date.UTC(2024, 3, 1, 4),
  );
  assert.equal(
    rsiUtcTime(Date.UTC(2024, 0, 1), "America/New_York"),
    Date.UTC(2024, 0, 1, 5),
  );
  assert.equal(
    rsiCalendarTime(Date.UTC(2026, 10, 23, 17), "Asia/Hong_Kong"),
    Date.UTC(2026, 10, 24, 1),
  );
});
test("late close corrections replace the old point and stable sorting keeps missing readings last", () => {
  assert.deepEqual(
    mergeRsiPoints([{ time: 1, close: 1 }], [{ time: 1, close: 2 }, {
      time: 2,
      close: 3,
    }], 2),
    [{ time: 1, close: 2 }, { time: 2, close: 3 }],
  );
  const rows = [
    { asset: "MISSING", readings: [{ frame: "5m", value: null }] },
    { asset: "HIGH", readings: [{ frame: "5m", value: 90 }] },
    { asset: "ZERO", readings: [{ frame: "5m", value: 0 }] },
  ];
  assert.deepEqual(sortRsiRows(rows, "5m:asc").map((r) => r.asset), [
    "ZERO",
    "HIGH",
    "MISSING",
  ]);
  assert.deepEqual(sortRsiRows(rows, "5m:desc").map((r) => r.asset), [
    "HIGH",
    "ZERO",
    "MISSING",
  ]);
});
