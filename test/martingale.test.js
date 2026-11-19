import assert from "node:assert/strict";
import test from "node:test";
import {
  martingaleSettings,
  projectMartingale,
  simulateMartingale,
} from "../public/lib/martingale.js";
import {
  martingaleHistoryRequest,
  martingaleMarketMetadata,
  parseMartingaleCandles,
} from "../public/lib/martingale-history.js";
const market = {
  sizeDecimals: 8,
  maxLeverage: 20,
  marginTiers: [{
    lowerBound: 0,
    maxLeverage: 20,
    maintenanceRate: .025,
    maintenanceDeduction: 0,
  }],
};
const config = {
  asset: "BTC",
  margin: 100,
  leverage: 10,
  budget: 100000,
  feeBps: 0,
  slippageBps: 0,
  fundingBps8h: 0,
  steps: [{ drawdown: 20, margin: 200 }],
  topUp: true,
};
const bar = (time, open, low = open, high = open, close = open) => ({
  time,
  open,
  low,
  high,
  close,
});
const near = (a, b, tolerance = 1e-6) =>
  assert.ok(Math.abs(a - b) < tolerance, `${a} != ${b}`);

test("margin times leverage sizes quantity; P&L is never multiplied by leverage twice", () => {
  const r = simulateMartingale({ ...config, steps: [] }, market, [
    bar(1, 100, 100, 105, 105),
  ]);
  assert.equal(r.stages[0].quantity, 10);
  assert.equal(r.stages[0].addNotional, 1000);
  near(r.ending.net, 50);
  near(r.ending.unrealized, 50);
  near(r.ending.margin, 100);
});
test("ROE adds reweight cost and account explicitly for margin repair", () => {
  const p = projectMartingale(config, market, 100), a = p.stages[1];
  near(a.price, 98);
  near(a.fillQuantity, 2000 / 98);
  near(a.addRepair, 18);
  near(a.margin, 318);
  near(a.spent, 318);
  near(a.average, 3000 / (10 + 2000 / 98));
  near(a.quantity * (a.price - a.average), -20);
  const r = simulateMartingale(config, market, [bar(1, 100, 97, 100, 99)]);
  assert.equal(r.stages.length, 2);
  near(r.ending.net, (99 - a.average) * a.quantity);
  assert.equal(r.events.filter((x) => x.type === "add").length, 1);
});
test("short ladders are symmetric in price direction and initial-margin repair", () => {
  const p = projectMartingale({ ...config, side: "short" }, market, 100),
    a = p.stages[1];
  near(a.price, 102);
  near(a.fillQuantity, 2000 / 102);
  near(a.addRepair, 22);
  near(a.margin, 322);
  near(a.average, 3000 / (10 + 2000 / 102));
  const r = simulateMartingale({ ...config, side: "short" }, market, [
    bar(1, 100, 99, 103, 101),
  ]);
  assert.equal(r.stages.length, 2);
  near(r.ending.net, (a.average - 101) * a.quantity);
});
test("cash budgets and disabled repair block the add without inventing a fill", () => {
  for (const extra of [{ budget: 310 }, { topUp: false }]) {
    const r = simulateMartingale({ ...config, ...extra }, market, [
      bar(1, 100, 97, 100, 99),
    ]);
    assert.equal(r.stages.length, 1);
    assert.equal(r.ending.blocked, true);
    assert.equal(r.events.find((x) => x.type === "blocked").leg, 1);
    near(r.ending.spent, 100);
  }
});
test("liquidation and loss stops prevent unreachable adds; gaps execute at observed opens", () => {
  const s = { ...config, steps: [{ drawdown: 90, margin: 200 }] };
  const p = projectMartingale(s, market, 100);
  assert.equal(p.stages.length, 1);
  assert.match(p.blocked.reason, /liquidation/);
  const r = simulateMartingale(s, market, [
    bar(1, 100),
    bar(2, 90, 89, 91, 90),
  ]);
  assert.equal(r.outcome, "liquidation");
  assert.equal(r.stages.length, 1);
  assert.equal(r.events.at(-1).price, 90);
  near(r.ending.net, -100);
  near(r.ending.equity, 0);
  assert.equal(r.ending.quantity, 0);
  const stopped = projectMartingale({ ...config, stopLoss: 10 }, market, 100);
  assert.match(stopped.blocked.reason, /loss stop/);
  const actual = simulateMartingale({ ...config, stopLoss: 10 }, market, [
    bar(1, 100, 98, 101, 100),
  ]);
  assert.equal(actual.outcome, "stop");
  near(actual.ending.net, -10);
  assert.equal(actual.stages.length, 1);
});
test("maintenance tiers are selected at liquidation notional and order size respects leverage tiers", () => {
  const tiers = {
    ...market,
    marginTiers: [{
      lowerBound: 0,
      maxLeverage: 20,
      maintenanceRate: .025,
      maintenanceDeduction: 0,
    }, {
      lowerBound: 950,
      maxLeverage: 10,
      maintenanceRate: .05,
      maintenanceDeduction: 23.75,
    }],
  };
  const r = projectMartingale({ ...config, steps: [] }, tiers, 100);
  // At liquidation the notional is below 950, so the first tier applies.
  near(r.stages[0].liquidation, 900 / 9.75);
  assert.throws(
    () => projectMartingale({ ...config, leverage: 20 }, tiers, 100),
    /at most 10/,
  );
  assert.throws(
    () => projectMartingale(config, { ...market, maxLeverage: 5 }, 100),
    /at most 5/,
  );
});
test("fees, slippage, size precision and net break-even reconcile", () => {
  const r = simulateMartingale(
    { ...config, steps: [], feeBps: 10, slippageBps: 10 },
    market,
    [bar(1, 100)],
  );
  const a = r.stages[0];
  near(a.fillPrice, 100.1);
  near(a.fillQuantity, 1000 / 100.1);
  near(a.addFee, a.addNotional * .001);
  near(a.spent, 100 + a.addFee + a.addRepair);
  const exit = 100 * .999,
    expected = a.quantity * (exit - a.average) - a.addFee -
      a.quantity * exit * .001;
  near(r.ending.net, expected);
  const b = a.breakEven;
  near(
    a.quantity * (b * .999 - a.average) - a.addFee -
      a.quantity * b * .999 * .001,
    0,
  );
  const rounded = projectMartingale(
    { ...config, steps: [] },
    { ...market, sizeDecimals: 0 },
    67,
  ).stages[0];
  assert.equal(rounded.quantity, 14);
  assert.equal(rounded.addNotional, 938);
  assert.throws(
    () =>
      projectMartingale(
        { ...config, margin: .1, leverage: 1, steps: [] },
        market,
        100,
      ),
    /minimum/,
  );
});
test("intrabar ordering is explicit and can change which adds preceded an exit", () => {
  const candle = bar(1, 100, 97, 102, 100), s = { ...config, takeProfit: 5 };
  const adverse = simulateMartingale({ ...s, path: "adverse" }, market, [
    candle,
  ]);
  const favorable = simulateMartingale({ ...s, path: "favorable" }, market, [
    candle,
  ]);
  assert.equal(adverse.outcome, "profit");
  assert.equal(adverse.stages.length, 2);
  assert.equal(favorable.outcome, "profit");
  assert.equal(favorable.stages.length, 1);
  const close = simulateMartingale({ ...s, path: "close" }, market, [candle]);
  assert.equal(close.outcome, "open");
  assert.equal(close.stages.length, 1);
});
test("future projections continue from actual gap fills instead of a different hypothetical cost basis", () => {
  const s = {
    ...config,
    steps: [{ drawdown: 20, margin: 200 }, { drawdown: 20, margin: 400 }],
  };
  const r = simulateMartingale(s, market, [
    bar(1, 100),
    bar(2, 97, 97, 99, 99),
  ]);
  assert.equal(r.stages.length, 2);
  near(r.stages[1].fillPrice, 97);
  const pending = r.projection.stages.find((x) => x.leg === 2),
    actual = r.stages[1];
  near(pending.price, actual.average - actual.margin * .2 / actual.quantity);
  assert.equal(r.events.filter((x) => x.type === "add").length, 1);
});
test("constant funding has signed long/short cash flow and a closed trade stops accruing", () => {
  const candles = [bar(100, 100), bar(28900, 100)];
  const long = simulateMartingale(
    { ...config, steps: [], fundingBps8h: 10 },
    market,
    candles,
  );
  const short = simulateMartingale(
    { ...config, side: "short", steps: [], fundingBps8h: 10 },
    market,
    candles,
  );
  near(long.ending.funding, 1);
  near(long.ending.net, -1);
  near(short.ending.funding, -1);
  near(short.ending.net, 1);
});
test("invalid configuration and candle data fail instead of displaying plausible numbers", () => {
  assert.throws(
    () => martingaleSettings({ ...config, leverage: 1.5 }),
    /whole number/,
  );
  assert.throws(
    () =>
      martingaleSettings({ ...config, steps: [{ drawdown: 0, margin: 100 }] }),
    /drawdown/,
  );
  assert.throws(
    () => simulateMartingale(config, market, [bar(2, 100), bar(1, 100)]),
    /unordered/,
  );
  assert.throws(
    () => projectMartingale(config, { ...market, marginTiers: [] }, 100),
    /margin tiers/,
  );
});
test("history preserves a September start by widening candles rather than truncating to recent data", () => {
  const start = Date.UTC(2026, 8, 1),
    now = Date.UTC(2026, 10, 19),
    r = martingaleHistoryRequest(start, "1m", now);
  assert.equal(r.startTime, start);
  assert.equal(r.value, "30m");
  assert.equal(r.coarsened, true);
  assert.ok((now - start) / r.milliseconds <= 4500);
});
test("historical candles reject wrong assets, conflicts and incomplete bars", () => {
  const now = Date.UTC(2026, 10, 19, 1, 30),
    r = martingaleHistoryRequest(now - 7200000, "1h", now);
  const t = r.startTime,
    b = {
      t,
      T: t + 3599999,
      s: "BTC",
      i: "1h",
      o: "100",
      h: "101",
      l: "99",
      c: "100",
      v: "10",
    };
  assert.equal(
    parseMartingaleCandles(
      [b, { ...b, t: t + 3600000, T: t + 7199999 }],
      r,
      "BTC",
    ).length,
    1,
  );
  assert.throws(
    () => parseMartingaleCandles([{ ...b, s: "ETH" }], r, "BTC"),
    /Unverified/,
  );
  assert.throws(
    () => parseMartingaleCandles([b, { ...b, c: "100.5" }], r, "BTC"),
    /Conflicting/,
  );
});
test("exchange metadata keeps venue identity, margin deductions and USDC accounting explicit", () => {
  const m = martingaleMarketMetadata({
    collateralToken: 0,
    universe: [{
      name: "xyz:NVDA",
      szDecimals: 3,
      maxLeverage: 20,
      marginTableId: 51,
    }],
    marginTables: [[51, {
      marginTiers: [{ lowerBound: "0", maxLeverage: 20 }, {
        lowerBound: "100000",
        maxLeverage: 10,
      }],
    }]],
  }, "xyz:NVDA");
  assert.equal(m.sizeDecimals, 3);
  assert.equal(m.marginTiers[1].maintenanceDeduction, 2500);
  assert.throws(
    () => martingaleMarketMetadata({ collateralToken: 1 }, "BTC"),
    /non-USDC/,
  );
  assert.throws(
    () =>
      martingaleMarketMetadata({
        universe: [{
          name: "BTC",
          szDecimals: 5,
          maxLeverage: 20,
          marginTableId: 51,
        }],
      }, "BTC"),
    /margin table/,
  );
});
