import test from "node:test";
import assert from "node:assert/strict";
import { acceptRsiTrade, rsiTradeFrame } from "../runtime/rsi-trades.js";
test("trade-derived closes preserve wire execution order and ignore duplicate hash IDs", () => {
  const book = new Map(),
    now = Date.UTC(2026, 10, 23, 17, 30),
    base = { coin: "BTC", time: now - 1, px: "100", tid: 900 };
  assert.equal(acceptRsiTrade(book, base, now).point.close, 100);
  assert.equal(
    acceptRsiTrade(book, { ...base, px: "101", tid: 2 }, now).point.close,
    101,
  );
  assert.equal(acceptRsiTrade(book, base, now), null);
  assert.equal(
    acceptRsiTrade(book, { ...base, time: now - 2, px: "99", tid: 3 }, now),
    null,
  );
  assert.equal(
    acceptRsiTrade(book, { ...base, time: now, px: "102", tid: 4 }, now).point
      .time,
    now,
  );
  const correction = acceptRsiTrade(book, { ...base, px: "103", tid: 5 }, now);
  assert.equal(correction.point.end, now);
  assert.equal(correction.point.close, 103);
});
test("a late final trade removes the stale pending value before the next candle can replay it", () => {
  const book = new Map(),
    pending = new Map(),
    end = Date.UTC(2026, 10, 23, 17, 40),
    base = { coin: "BTC", time: end - 1, px: "61736", tid: 9 };
  assert.deepEqual(rsiTradeFrame(book, pending, [base], end - 1), []);
  const final = rsiTradeFrame(
    book,
    pending,
    [{ ...base, px: "61742", tid: 1 }],
    end + 1,
  );
  assert.equal(final.at(-1).point.close, 61742);
  assert.equal(pending.size, 0);
  assert.deepEqual(
    rsiTradeFrame(book, pending, [{
      ...base,
      time: end + 2,
      px: "61743",
      tid: 7,
    }], end + 3),
    [],
  );
  assert.equal(pending.get("BTC").close, 61743);
  const late = rsiTradeFrame(
    book,
    pending,
    [{ ...base, px: "61744", tid: 8 }],
    end + 4,
  );
  assert.equal(late.at(-1).point.close, 61744);
  assert.equal(pending.get("BTC").time, end);
});
test("trade buckets retain bounded late-correction history and reject invalid prices or timestamps", () => {
  const book = new Map(),
    now = Date.UTC(2026, 10, 23, 17, 30),
    base = { coin: "xyz:NVDA", time: now, px: "100", tid: 1 };
  for (let i = 0; i < 10; i++) {
    acceptRsiTrade(
      book,
      { ...base, time: now + i * 300000, tid: i },
      now + 10 * 300000,
    );
  }
  assert.equal(book.get(base.coin).size, 3);
  assert.equal(acceptRsiTrade(book, base, now + 10 * 300000), null);
  for (
    const change of [{ px: "NaN" }, { px: "0" }, { time: now + 6000 }, {
      time: 1.2,
    }, { tid: NaN }]
  ) assert.equal(acceptRsiTrade(new Map(), { ...base, ...change }, now), null);
});
