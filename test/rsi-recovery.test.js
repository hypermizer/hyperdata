import assert from "node:assert/strict";
import test from "node:test";
import {
  rsiNeedsRecovery,
  rsiShouldRestoreClose,
} from "../runtime/rsi-recovery.js";
import { computeRsiReadings } from "../public/lib/rsi.js";
test("restart journal replay cannot overwrite an HTTP-corrected close", () => {
  const end = Date.UTC(2026, 10, 23, 17),
    state = { confirmedThrough: end + 240000 };
  assert.equal(rsiShouldRestoreClose(state, { time: end - 300000 }), false);
  assert.equal(rsiShouldRestoreClose(state, { time: end }), true);
  assert.equal(
    rsiShouldRestoreClose({ fiveAt: end }, { time: end - 300000 }),
    false,
  );
  assert.equal(rsiShouldRestoreClose({}, { time: end }), true);
});
test("reconnect recovery requires proof through the last completed candle", () => {
  const now = Date.UTC(2026, 10, 23, 17, 2), end = Date.UTC(2026, 10, 23, 17);
  assert.equal(rsiNeedsRecovery({ seeded: false }, now), false);
  assert.equal(rsiNeedsRecovery({ seeded: true, five: [{ end }] }, now), true);
  assert.equal(
    rsiNeedsRecovery(
      {
        seeded: true,
        continuityVersion: 2,
        five: [{ end }],
        confirmedThrough: now - 1000,
      },
      now,
    ),
    false,
  );
  assert.equal(
    rsiNeedsRecovery({
      seeded: true,
      continuityVersion: 2,
      five: [{ end: end - 300000 }],
    }, now),
    true,
  );
  assert.equal(
    rsiNeedsRecovery({
      seeded: true,
      continuityVersion: 2,
      five: [{ end }],
      confirmedThrough: end - 300000,
    }, now),
    true,
  );
  assert.equal(
    rsiNeedsRecovery({
      seeded: true,
      continuityVersion: 2,
      five: [],
      confirmedThrough: now - 1000,
    }, now),
    false,
  );
});
test("persisted streaming closes prove continuity only when every elapsed bucket is present", () => {
  const end = Date.UTC(2026, 10, 23, 17), now = end + 1000;
  const first = { time: end - 600000, end: end - 300000, close: 100 },
    last = { time: end - 300000, end, close: 101 };
  const state = {
    seeded: true,
    continuityVersion: 2,
    confirmedThrough: end - 600000 + 1000,
  };
  assert.equal(rsiNeedsRecovery({ ...state, five: [first, last] }, now), false);
  assert.equal(rsiNeedsRecovery({ ...state, five: [last] }, now), true);
  assert.equal(rsiNeedsRecovery({ ...state, five: [first] }, now), true);
});
test("RSI withholds discontinuous Hyperliquid history while an independent Yahoo series remains usable", () => {
  const start = Date.UTC(2026, 10, 20), now = start + 100 * 300000;
  const five = Array.from(
    { length: 20 },
    (_, i) => ({
      time: start + i * 300000,
      end: start + (i + 1) * 300000,
      close: 100 + i,
    }),
  );
  const state = { asset: "BTC", five, seeded: true, recovering: true };
  const blocked = computeRsiReadings(state, now).find((r) => r.frame === "5m");
  assert.equal(blocked.value, null);
  assert.equal(blocked.status, "warming");
  assert.match(blocked.reason, /gap/);
  const valid = computeRsiReadings({
    ...state,
    yahoo: {
      five: { points: five, symbol: "BTC-USD", priceBasis: "Yahoo closes" },
    },
  }, now).find((r) => r.frame === "5m");
  assert.equal(valid.value, 100);
  assert.equal(valid.source, "yahoo");
});
