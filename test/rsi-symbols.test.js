import test from "node:test";
import assert from "node:assert/strict";
import { rsiProxySymbol } from "../runtime/rsi-symbols.js";
const fallback = (id) => id.split(":").at(-1);
test("crypto ticker collisions cannot borrow Metronome, Skycoin, PocMon or stablecoin history", () => {
  assert.equal(rsiProxySymbol({ id: "MET" }, fallback), "MET38353-USD");
  assert.equal(rsiProxySymbol({ id: "SKY" }, fallback), "SKY33038-USD");
  assert.equal(rsiProxySymbol({ id: "MON" }, fallback), null);
  assert.equal(rsiProxySymbol({ id: "FRAX" }, fallback), null);
});
test("Yahoo proxies preserve native crypto identity and known thousand-unit contracts", () => {
  assert.equal(rsiProxySymbol({ id: "BTC" }, fallback), "BTC-USD");
  assert.equal(rsiProxySymbol({ id: "kFLOKI" }, fallback), "FLOKI-USD");
  assert.equal(rsiProxySymbol({ id: "KAS" }, fallback), "KAS-USD");
});
test("listed funds, Indian listings, Shanghai shares and heating oil use the correct Yahoo instruments", () => {
  for (
    const [id, symbol] of Object.entries({
      "xyz:CAMBRICON": "688256.SS",
      "xyz:RELIANCE": "RELIANCE.NS",
      "xyz:NIFTY": "^NSEI",
      "xyz:HO": "HO=F",
      "xyz:TLT": "TLT",
    })
  ) assert.equal(rsiProxySymbol({ id, category: "stocks" }, fallback), symbol);
  for (const id of ["xyz:JIO", "xyz:SHEIN"]) {
    assert.equal(rsiProxySymbol({ id, category: "stocks" }, fallback), null);
  }
  assert.equal(
    rsiProxySymbol({ id: "xyz:ANT", category: "stocks" }, fallback),
    "ANT",
  );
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
