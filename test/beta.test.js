import test from "node:test";
import assert from "node:assert/strict";
import {
  alignBetaPrices,
  betaAnalysis,
  betaInterval,
  betaPreferences,
  betaRequest,
  conditionalBeta,
  fetchBetaHistory,
  indexedBetaPrices,
  parseBetaCandles,
} from "../public/lib/beta.js";
const near = (a, b, tolerance = 1e-10) =>
  assert.ok(Math.abs(a - b) < tolerance, `${a} differs from ${b}`);
const asset = "xyz:NVDA", hour = 3600000, base = Date.UTC(2026, 10, 1);
const raw = (t, close = 100, i = "1h", s = asset) => ({
  t,
  T: t + hour - 1,
  c: String(close),
  o: String(close),
  h: String(close),
  l: String(close),
  n: 3,
  v: "10",
  i,
  s,
});
const request = {
  value: "1h",
  source: "1h",
  step: hour,
  baseStep: hour,
  start: base,
  end: base + 10 * hour,
  startTime: base - hour,
  endTime: base + 10 * hour,
};

test("conditional regressions split by B, include separate intercepts, and distinguish beta from correlation", () => {
  const rows = [];
  for (let i = 1; i <= 20; i++) {
    const b = i / 1000;
    rows.push({ a: .003 + 1.5 * b, b }, { a: -.002 - .7 * b, b: -b });
  }
  rows.push({ a: .5, b: 0 });
  const s = betaAnalysis(rows);
  near(s.upside.beta, 1.5);
  near(s.downside.beta, .7);
  near(s.upside.intercept, .003);
  near(s.downside.intercept, -.002);
  near(s.upside.correlation, 1);
  near(s.downside.correlation, 1);
  near(s.deltaBeta, .8);
  near(s.deltaCorrelation, 0);
  assert.equal(s.flat, 1);
  assert.equal(s.all.n, 41);
  assert.equal(s.upside.n, 20);
  assert.equal(s.downside.n, 20);
});
test("negative conditional relationships retain their sign and negative downside capture", () => {
  const rows = Array.from({ length: 40 }, (_, i) => {
    const b = -(i + 1) / 1000;
    return { b, a: -.5 * b };
  });
  const fit = betaAnalysis(rows).downside;
  near(fit.beta, -.5);
  near(fit.correlation, -1);
  assert.ok(fit.capture < 0);
});
test("covariance fit is centered rather than forced through the origin", () => {
  const fit = conditionalBeta([{ a: .01, b: .01 }, { a: .01, b: .02 }, {
    a: .04,
    b: .03,
  }], 3);
  near(fit.beta, 1.5);
  near(fit.intercept, -.01);
  near(fit.r2, .75);
});
test("small samples and constant reference or measured returns have explicit undefined metrics", () => {
  const insufficient = conditionalBeta(
    Array.from({ length: 9 }, (_, i) => ({ a: i / 100, b: i / 200 })),
  );
  assert.equal(insufficient.beta, null);
  assert.equal(insufficient.capture, null);
  assert.equal(insufficient.reason, "insufficient");
  const constantB = conditionalBeta(
    Array.from({ length: 12 }, (_, i) => ({ a: i / 100, b: .01 })),
  );
  assert.equal(constantB.beta, null);
  assert.equal(constantB.correlation, null);
  assert.equal(constantB.reason, "constant_reference");
  const constantA = conditionalBeta(
    Array.from({ length: 12 }, (_, i) => ({ a: .01, b: i / 100 })),
  );
  near(constantA.beta, 0);
  assert.equal(constantA.correlation, null);
  assert.throws(() => conditionalBeta([{ a: NaN, b: 1 }]));
  assert.throws(() => conditionalBeta([{ a: -1, b: .01 }]));
});
test("capture uses the ratio of conditional geometric means, without annualization", () => {
  const fit = conditionalBeta([{ a: .1, b: .05 }, { a: .2, b: .1 }], 2);
  near(
    fit.capture,
    100 * Math.expm1((Math.log1p(.1) + Math.log1p(.2)) / 2) /
      Math.expm1((Math.log1p(.05) + Math.log1p(.1)) / 2),
  );
  assert.notEqual(fit.capture, 200);
});
test("alignment uses common endpoints and excludes returns spanning unknown candles", () => {
  const a = [{ time: base, close: 100 }, { time: base + hour, close: 110 }, {
    time: base + 2 * hour,
    close: 120,
  }, { time: base + 3 * hour, close: 130 }];
  const b = [{ time: base, close: 200 }, { time: base + hour, close: 210 }, {
    time: base + 3 * hour,
    close: 230,
  }];
  const aligned = alignBetaPrices(a, b, { step: hour });
  assert.equal(aligned.prices.length, 3);
  assert.equal(aligned.returns.length, 1);
  near(aligned.returns[0].a, .1);
  near(aligned.returns[0].b, .05);
  assert.equal(aligned.gaps, 1);
  assert.equal(aligned.unmatchedA, 1);
  const indexed = indexedBetaPrices(aligned.prices, { step: hour });
  assert.deepEqual(indexed.a[0], { time: base / 1000, value: 100 });
  near(indexed.a[1].value, 110);
  assert.deepEqual(indexed.a[2], { time: (base + 2 * hour) / 1000 });
  assert.equal(indexed.b[0].value, 100);
  near(indexed.b.at(-1).value, 115);
});
test("completed candle parsing preserves the shared starting close, excludes forming and zero-trade candles", () => {
  const rows = [raw(base - hour, 99), raw(base, 100), raw(base + hour, 101), {
    ...raw(base + 2 * hour),
    n: 0,
  }, raw(base + 10 * hour, 103)];
  const parsed = parseBetaCandles(rows, asset, request);
  assert.deepEqual(parsed.map((x) => x.close), [99, 100, 101]);
  assert.equal(parsed[0].time, base);
  assert.throws(
    () => parseBetaCandles([{ ...raw(base), s: "xyz:AMD" }], asset, request),
    /different asset/,
  );
  assert.throws(
    () => parseBetaCandles([{ ...raw(base), i: "5m" }], asset, request),
    /interval/,
  );
  assert.throws(
    () => parseBetaCandles([raw(base, 100), raw(base, 101)], asset, request),
    /Conflicting/,
  );
  assert.throws(
    () => parseBetaCandles([{ ...raw(base), c: "0" }], asset, request),
    /prices/,
  );
  assert.throws(
    () =>
      parseBetaCandles([{ ...raw(base), T: base + hour * 2 }], asset, request),
    /timestamps/,
  );
});
test("custom candles require every source candle and retain the actual final close", () => {
  const interval = betaInterval("6h");
  assert.equal(interval.source, "2h");
  const req = {
    ...interval,
    start: base,
    end: base + 12 * hour,
    startTime: base,
  };
  const rows = Array.from(
    { length: 6 },
    (_, i) => ({
      ...raw(base + i * 2 * hour, 100 + i, "2h"),
      T: base + (i + 1) * 2 * hour - 1,
    }),
  );
  assert.deepEqual(parseBetaCandles(rows, asset, req).map((x) => x.close), [
    102,
    105,
  ]);
  assert.deepEqual(
    parseBetaCandles(rows.filter((_, i) => i !== 1), asset, req).map((x) =>
      x.close
    ),
    [105],
  );
  assert.equal(betaInterval("custom", 7).source, "1m");
  assert.equal(betaInterval("10m").source, "5m");
  assert.throws(() => betaInterval("custom", 1.5));
  assert.throws(() => betaInterval("bad"));
});
test("calendar-month endpoints and adjacency handle February and leap years", () => {
  const jan = Date.UTC(2024, 0, 1),
    feb = Date.UTC(2024, 1, 1),
    mar = Date.UTC(2024, 2, 1),
    apr = Date.UTC(2024, 3, 1);
  const req = { ...betaInterval("1M"), start: jan, end: apr, startTime: jan };
  const rows = [[jan, feb, 100], [feb, mar, 110], [mar, apr, 120]].map((
    [t, end, c],
  ) => ({ ...raw(t, c, "1M"), T: end - 1 }));
  const parsed = parseBetaCandles(rows, asset, req);
  assert.deepEqual(parsed.map((x) => x.time), [feb, mar, apr]);
  assert.equal(alignBetaPrices(parsed, parsed, req).returns.length, 2);
});
test("custom UTC ranges are honored without silently changing the selected interval or fixed end", async () => {
  const now = Date.UTC(2026, 11, 2),
    prefs = betaPreferences({
      assetA: asset,
      assetB: "xyz:AMD",
      start: Date.UTC(2026, 8, 1),
      end: Date.UTC(2026, 9, 1),
      live: false,
      interval: "5m",
    }, now),
    req = betaRequest(prefs, now);
  assert.equal(req.start, prefs.start);
  assert.equal(req.end, prefs.end);
  assert.equal(req.source, "5m");
  let sent;
  const data = await fetchBetaHistory(asset, request, {
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://api.hyperliquid.xyz/info");
      sent = JSON.parse(init.body);
      return Response.json([raw(base)]);
    },
  });
  assert.equal(data.length, 1);
  assert.equal(sent.req.coin, asset);
  assert.equal(sent.req.endTime, request.end);
  await assert.rejects(
    () =>
      fetchBetaHistory(asset, request, {
        fetchImpl: () => Promise.resolve(new Response("", { status: 503 })),
      }),
    /503/,
  );
  assert.throws(() => betaRequest({ ...prefs, assetB: asset }, now));
  assert.throws(() => betaRequest({ ...prefs, end: now + 1 }, now));
  assert.throws(() => betaRequest({ ...prefs, start: prefs.end }, now));
});
