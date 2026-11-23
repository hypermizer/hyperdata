import test from "node:test";
import assert from "node:assert/strict";
import { rsiYahooRefreshDue } from "../runtime/rsi-scheduling.js";
test("unused Yahoo fallback sources do not schedule work and expired sources respect a retry interval", () => {
  const now = 10 * 86400000,
    shared = new Map([["NVDA:five", { at: now - 1000000 }], ["NVDA:monthly", {
      at: now - 1000,
    }]]);
  assert.equal(
    rsiYahooRefreshDue(
      { yahooSymbol: "NVDA", yahoo: { monthly: {} } },
      shared,
      now,
    ),
    false,
  );
  const stale = { yahooSymbol: "NVDA", yahoo: { five: {} } };
  assert.equal(rsiYahooRefreshDue(stale, shared, now), true);
  assert.equal(
    rsiYahooRefreshDue({ ...stale, yahooAttemptAt: now - 1000 }, shared, now),
    false,
  );
  assert.equal(
    rsiYahooRefreshDue({ ...stale, yahooAttemptAt: now - 60000 }, shared, now),
    true,
  );
  assert.equal(
    rsiYahooRefreshDue(
      { ...stale, yahooRefresh: true, yahooAttemptAt: now },
      shared,
      now,
    ),
    true,
  );
  assert.equal(
    rsiYahooRefreshDue({ yahooSymbol: "NVDA", yahoo: {} }, shared, now),
    false,
  );
});
