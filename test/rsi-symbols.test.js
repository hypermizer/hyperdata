import test from "node:test";
import assert from "node:assert/strict";
import { rsiProxySymbol } from "../runtime/rsi-symbols.js";
const fallback = (id) => id.split(":").at(-1);
test("Yahoo proxies preserve native crypto identity and known thousand-unit contracts", () => {
  assert.equal(rsiProxySymbol({ id: "BTC" }, fallback), "BTC-USD");
  assert.equal(rsiProxySymbol({ id: "kFLOKI" }, fallback), "FLOKI-USD");
  assert.equal(rsiProxySymbol({ id: "KAS" }, fallback), "KAS-USD");
});
test("foreign stock aliases use their verified listing and synthetic DRAM is not an unrelated stock", () => {
  assert.equal(
    rsiProxySymbol({ id: "io:XIAOMI", category: "stocks" }, fallback),
    "1810.HK",
  );
  assert.equal(
    rsiProxySymbol({ id: "io:TCNT", category: "stocks" }, fallback),
    "0700.HK",
  );
  assert.equal(
    rsiProxySymbol({ id: "xyz:SKHY", category: "stocks" }, fallback),
    "000660.KS",
  );
  assert.equal(
    rsiProxySymbol({ id: "io:DRAM", category: "stocks" }, fallback),
    null,
  );
  assert.equal(
    rsiProxySymbol({ id: "xyz:NVDA", category: "stocks" }, fallback),
    "NVDA",
  );
});
