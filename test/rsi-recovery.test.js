import assert from "node:assert/strict";
import test from "node:test";
import { rsiNeedsRecovery } from "../runtime/rsi-recovery.js";
import { computeRsiReadings } from "../public/lib/rsi.js";
test("reconnect recovery requires proof through the last completed candle", () => {
  const now = Date.UTC(2026, 10, 23, 17, 2), end = Date.UTC(2026, 10, 23, 17);
  assert.equal(rsiNeedsRecovery({ seeded: false }, now), false);
  assert.equal(rsiNeedsRecovery({ seeded: true, five: [{ end }] }, now), true);
  assert.equal(
    rsiNeedsRecovery(
      {
        seeded: true,
        continuityVersion: 1,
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
      continuityVersion: 1,
      five: [{ end: end - 300000 }],
    }, now),
    true,
  );
  assert.equal(
    rsiNeedsRecovery({
      seeded: true,
      continuityVersion: 1,
      five: [{ end }],
      confirmedThrough: end - 300000,
    }, now),
    true,
  );
  assert.equal(
    rsiNeedsRecovery({
      seeded: true,
      continuityVersion: 1,
      five: [],
      confirmedThrough: now - 1000,
    }, now),
    false,
  );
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
