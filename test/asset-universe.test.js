import test from "node:test";
import assert from "node:assert/strict";
import {
  isCryptoAssetId,
  isTradFiMarket,
} from "../public/lib/asset-universe.js";
test("TradFi policy rejects crypto on every venue and keeps equities, funds, FX, rates and indices", () => {
  for (
    const market of [
      { id: "BTC" },
      { id: "ETH", dexId: "" },
      { id: "io:PRL", dexId: "io", category: "crypto" },
      { id: "para:TOTAL2", dexId: "para", category: "crypto" },
      { id: "mkts:BVIV", dexId: "mkts" },
      { id: "para:UNKNOWN", dexId: "para" },
      { id: "xyz:OLD", isDelisted: true },
    ]
  ) assert.equal(isTradFiMarket(market), false, market.id);
  for (
    const market of [
      { id: "xyz:NVDA" },
      { id: "io:EWY", category: "stocks" },
      { id: "para:AVGO", category: "stocks" },
      { id: "para:30Y" },
      { id: "new:GOLD", category: "commodities" },
      { id: "new:EUR", category: "fx" },
      { id: "new:SP500", category: "indices" },
      { id: "xyz:COIN", category: "stocks" },
    ]
  ) assert.equal(isTradFiMarket(market), true, market.id);
});

test("historical TradFi remains distinguishable from retired crypto without deleting ledger data", () => {
  assert.equal(isCryptoAssetId("BTC"), true);
  assert.equal(isCryptoAssetId("para:TOTAL2"), true);
  assert.equal(isCryptoAssetId("mkts:BVIV"), true);
  assert.equal(isCryptoAssetId("xyz:DELISTED_STOCK"), false);
});
