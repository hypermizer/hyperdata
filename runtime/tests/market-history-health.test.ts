import { assertEquals } from "@std/assert";
import { marketHistoryFresh } from "../core-health.ts";
Deno.test("market history health requires every expected asset and fresh persisted observations", () => {
  const now = Date.now();
  const good = {
    connected: true,
    last_frame_at: new Date(now - 1000).toISOString(),
    last_persisted_at: new Date(now - 60000).toISOString(),
    assets_sampled: 349,
    assets_expected: 349,
  };
  assertEquals(marketHistoryFresh(good, now), true);
  assertEquals(marketHistoryFresh({ ...good, connected: false }, now), true);
  for (
    const bad of [
      { ...good, assets_sampled: 348 },
      { ...good, assets_expected: 0 },

      { ...good, last_frame_at: new Date(now - 100000).toISOString() },
      { ...good, last_persisted_at: new Date(now - 125000).toISOString() },
      undefined,
    ]
  ) assertEquals(marketHistoryFresh(bad, now), false);
});

Deno.test("reference health requires every window accounted for and a recent audit", async () => {
  const { referenceCoverageFresh } = await import("../core-health.ts");
  const now = Date.now();
  const good = {
    assets: 349,
    total: 2443,
    ready: 2443,
    missing: 0,
    oldestCheck: new Date(now - 15000).toISOString(),
  };
  assertEquals(referenceCoverageFresh(good, now), true);
  for (
    const bad of [
      { ...good, ready: 2442, missing: 1 },
      { ...good, total: 2442 },
      { ...good, assets: 0 },
      { ...good, ready: 2442, missing: 1, unavailable: 0, recovering: 1 },
      { ...good, ready: 2442, missing: 1, unavailable: 1, recovering: 1 },
      { ...good, unavailable: -1 },
      { ...good, oldestCheck: new Date(now + 10000).toISOString() },
      { ...good, oldestCheck: new Date(now - 70000).toISOString() },
      null,
    ]
  ) assertEquals(referenceCoverageFresh(bad, now), false);
  assertEquals(referenceCoverageFresh({ ...good, ready: 2442, missing: 1, unavailable: 1, recovering: 0 }, now), true);
});
