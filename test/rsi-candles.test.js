import test from "node:test";
import assert from "node:assert/strict";
import { fillRsiCandles, rsiQuietCloses } from "../runtime/rsi-candles.js";
test("verified no-trade intervals retain the last close and REST corrections propagate through flat candles", () => {
  const step = 300000,
    bar = (i, close) => ({ time: i * step, end: (i + 1) * step, close });
  const prior = [bar(0, 100), { ...bar(1, 100), carried: true }, bar(2, 110)];
  const result = fillRsiCandles(
    prior,
    [bar(0, 101), bar(2, 111)],
    step,
    0,
    4 * step,
    100,
  );
  assert.deepEqual(result.map((p) => p.close), [101, 101, 111, 111]);
  assert.equal(result[1].carried, true);
  assert.deepEqual(fillRsiCandles([], [], step, 0, 4 * step, 100), []);
  assert.deepEqual(
    fillRsiCandles([], [bar(2, 111)], step, 0, 4 * step, 100).map((p) =>
      p.time
    ),
    [2 * step, 3 * step],
  );
  assert.deepEqual(
    fillRsiCandles([bar(0, 100), bar(4, 120)], [], step, step, 4 * step, 100)
      .map((p) => p.close),
    [100, 100, 100, 100, 120],
  );
});
test("quiet market closes require full stream coverage and wait for the close grace period", () => {
  const step = 300000,
    end = Date.UTC(2026, 10, 23, 18),
    last = { time: end - 2 * step, end: end - step, close: 100 };
  const state = { seeded: true, five: [last] };
  assert.equal(rsiQuietCloses(state, end - step + 1, end + 11000), null);
  assert.deepEqual(rsiQuietCloses(state, end - 2 * step, end + 9000), []);
  assert.deepEqual(rsiQuietCloses(state, end - 2 * step, end + 11000), [{
    time: end - step,
    end,
    close: 100,
    carried: true,
  }]);
  assert.deepEqual(
    rsiQuietCloses({ ...state, recovering: true }, end - 2 * step, end + 11000),
    [],
  );
});
