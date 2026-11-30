import { assertEquals, assertThrows } from "@std/assert";
import {
  candleHistoryPoints,
  historyCatalog,
  historySamples,
  repairRequestWeight,
} from "../market-history-data.ts";
Deno.test("mark history respects full universe indices across delisted assets and DEXes", () => {
  const catalog = historyCatalog([null, { name: "xyz" }], [{
    universe: [{ name: "BTC" }, { name: "OLD", isDelisted: true }, {
      name: "ETH",
    }],
  }, { universe: [{ name: "xyz:BTC" }] }]);
  assertEquals(
    historySamples({
      ctxs: [["", [{ markPx: "10" }, { markPx: "999" }, { markPx: "20" }]], [
        "xyz",
        [{ markPx: "30" }],
      ]],
    }, catalog),
    [{ asset: "BTC", price: "10" }, { asset: "ETH", price: "20" }, {
      asset: "xyz:BTC",
      price: "30",
    }],
  );
  assertThrows(() => historyCatalog([null], []));
});
Deno.test("mark history never persists an absent or invalid market quote", () => {
  const catalog = [{ asset: "BTC", dex: "", index: 0 }];
  for (const markPx of [null, undefined, "NaN", "0", "-1", "9".repeat(400)]) {
    assertEquals(historySamples({ ctxs: { "": [{ markPx }] } }, catalog), []);
  }
  assertEquals(historySamples({}, catalog), []);
});
Deno.test("historical candle repairs exclude future bars and do not invent a future close timestamp", () => {
  assertEquals(
    candleHistoryPoints([
      { t: 100, T: 199, c: "10" },
      { t: 200, T: 299, c: "11" },
      { t: 300, T: 399, c: "12" },
      { t: 150, T: 149, c: "9" },
      { t: 1, T: 2, c: "NaN" },
    ], 250),
    [{ time: 199, price: 10 }, { time: 250, price: 11 }],
  );
  assertEquals(
    repairRequestWeight({
      type: "candleSnapshot",
      req: { startTime: 0, endTime: 18000000 },
    }),
    22,
  );
});

Deno.test("the combined feed discovers appended markets and new DEXes without confusing delisted slots", async () => {
  const { historyFrameExtendsCatalog } = await import(
    "../market-history-data.ts"
  );
  const catalog = historyCatalog([null], [{
    universe: [{ name: "BTC" }, { name: "OLD", isDelisted: true }],
  }]);
  assertEquals(
    historyFrameExtendsCatalog({ ctxs: { "": [{}, {}] } }, catalog),
    false,
  );
  assertEquals(
    historyFrameExtendsCatalog({ ctxs: { "": [{}, {}, {}] } }, catalog),
    true,
  );
  assertEquals(
    historyFrameExtendsCatalog({ ctxs: [["xyz", [{}]]] }, catalog),
    true,
  );
});
Deno.test("TradFi filtering preserves original context indices and full universe discovery sizes", async () => {
  const { isTradFiMarket } = await import("../../public/lib/asset-universe.js");
  const { historyFrameExtendsCatalog } = await import(
    "../market-history-data.ts"
  );
  const full = historyCatalog([null, { name: "para" }], [{
    universe: [{ name: "BTC" }],
  }, {
    universe: [
      { name: "para:TOTAL2" },
      { name: "para:OLD", isDelisted: true },
      { name: "para:AVGO" },
    ],
  }]);
  const approved = full.filter((a) =>
    isTradFiMarket({
      id: a.asset,
      dexId: a.dex,
      category: a.asset === "para:AVGO" ? "stocks" : "crypto",
    })
  );
  assertEquals(approved.map((a) => a.index), [2]);
  const frame = {
    ctxs: [["", [{ markPx: "100" }]], ["para", [{ markPx: "200" }, {
      markPx: "999",
    }, { markPx: "300" }]]],
  };
  assertEquals(historySamples(frame, approved), [{
    asset: "para:AVGO",
    price: "300",
  }]);
  assertEquals(historyFrameExtendsCatalog(frame, full), false);
});
Deno.test("delisted-only venues remain represented in the feed shape without reactivating their markets", async () => {
  const { historyFrameExtendsCatalog } = await import(
    "../market-history-data.ts"
  );
  const dexes = [{ name: "retired" }, { name: "xyz" }],
    metas = [{ universe: [{ name: "retired:OLD", isDelisted: true }] }, {
      universe: [{ name: "xyz:NVDA" }],
    }];
  assertEquals(historyCatalog(dexes, metas).map((a) => a.asset), ["xyz:NVDA"]);
  const shape = historyCatalog(dexes, metas, true);
  assertEquals(
    historyFrameExtendsCatalog(
      { ctxs: [["retired", [{}]], ["xyz", [{}]]] },
      shape,
    ),
    false,
  );
  assertEquals(
    historyFrameExtendsCatalog(
      { ctxs: [["retired", [{}, {}]], ["xyz", [{}]]] },
      shape,
    ),
    true,
  );
});

Deno.test("newly arriving market quotes persist immediately without repeatedly writing unchanged incomplete coverage", async () => {
  const { historyPersistenceDue } = await import("../market-history-data.ts");
  const now = Date.now(),
    state = {
      lastPersisted: new Date(now - 1000).toISOString(),
      sampled: 170,
      expected: 171,
      fresh: 170,
      catalogChanged: false,
    };
  assertEquals(historyPersistenceDue(state, now), false);
  assertEquals(historyPersistenceDue({ ...state, fresh: 171 }, now), true);
  assertEquals(
    historyPersistenceDue({ ...state, sampled: 171, fresh: 171 }, now),
    false,
  );
  assertEquals(
    historyPersistenceDue({ ...state, catalogChanged: true }, now),
    true,
  );
  assertEquals(historyPersistenceDue(state, now + 60000), true);
});
