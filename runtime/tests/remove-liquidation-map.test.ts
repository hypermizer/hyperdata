import { assertEquals } from "@std/assert";
import { AlertStore } from "../store.ts";

Deno.test("map retirement removes only its cache and role, preserves alerts and settings, and can run twice", async () => {
  const db = new AlertStore({
    host: Deno.env.get("TEST_PGHOST"),
    port: Number(Deno.env.get("TEST_PGPORT") ?? 5546),
    user: Deno.env.get("TEST_PGUSER"),
    database: "postgres",
  });
  try {
    await db.migrate();
    await db.migrate(
      new URL("../migrations/002_liquidations.sql", import.meta.url),
    );
    await db.sql`create role "hyperdata-liquidity" login`;
    await db.sql`grant connect on database postgres to "hyperdata-liquidity"`;
    await db.sql`grant usage on schema public to "hyperdata-liquidity"`;
    await db
      .sql`grant select,insert,update on liquidation_requests to "hyperdata-liquidity"`;
    await db.sql`insert into liquidation_requests(asset)values('xyz:NVDA')`;
    await db
      .sql`insert into liquidation_snapshots(asset,snapshot_at,payload)values('xyz:NVDA',now(),'{}')`;
    const rule = await db.create(
      {
        asset: "xyz:NVDA",
        dex: "xyz",
        detector: "fixed_price",
        configuration: { direction: "above", target: 123 },
      },
      "00000000-0000-0000-0000-000000000001",
      "test",
    );
    const settings = await db.sql`select * from runtime_settings order by key`;
    const migration = new URL(
      "../migrations/004_remove_liquidation_map.sql",
      import.meta.url,
    );
    await db.migrate(migration);
    await db.migrate(migration);
    const [result] = await db
      .sql`select to_regclass('liquidation_requests')as requests,to_regclass('liquidation_snapshots')as snapshots,to_regclass('liquidation_fetch_log')as logs,to_regclass('liquidation_provider_state')as provider,exists(select 1 from pg_roles where rolname='hyperdata-liquidity')as collector_role`;
    assertEquals(result, {
      requests: null,
      snapshots: null,
      logs: null,
      provider: null,
      collector_role: false,
    });
    assertEquals(
      await db.sql`select * from runtime_settings order by key`,
      settings,
    );
    const [preserved] = await db
      .sql`select asset,configuration from alert_rules where id=${rule.id}`;
    assertEquals(preserved, {
      asset: "xyz:NVDA",
      configuration: { direction: "above", target: 123 },
    });
  } finally {
    await db.close();
  }
});
