import test from "node:test";
import assert from "node:assert/strict";
import { acceptRsiTrade } from "../runtime/rsi-trades.js";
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
