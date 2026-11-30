import { assertEquals, assertMatch } from "@std/assert";
import { alertApi } from "../api.ts";
const fingerprint = "A".repeat(40),
  owner = "00000000-0000-0000-0000-000000000001",
  origin = "https://192.0.2.10";
const store = {
  revoked: () => Promise.resolve(false),
  active: () => Promise.resolve(true),
  list: () => Promise.resolve({ rules: [], backend: "server" }),
  create: () => Promise.resolve({ id: "new" }),
  change: () => Promise.resolve({ id: "changed" }),
};
const base = {
  "x-hyperdata-verified": "SUCCESS",
  "x-hyperdata-certificate": fingerprint,
};
Deno.test("owner data is certificate-protected and write access requires CSRF for each configured private origin", async () => {
  let called = 0;
  const alternate = "https://dev-mini-ohio.tail628a67.ts.net:8446";
  const api = alertApi(store, {
    origin,
    additionalOrigins: [alternate],
    owner,
    ownerEmail: "owner@example.test",
    ownerBackend: () => {
      called++;
      return Promise.resolve(Response.json({ ok: true }));
    },
  });
  const path = origin + "/api/owner/rest/v1/watchlist_items";
  assertEquals((await api(new Request(path))).status, 403);
  const session = await (await api(
    new Request(origin + "/api/owner/session", { headers: base }),
  )).json();
  assertEquals(session.user.id, owner);
  assertEquals(session.user.email, "owner@example.test");
  const headers = {
    ...base,
    "content-type": "application/json",
    cookie: `__Host-hyperdata-csrf=${session.csrf}`,
    "x-csrf-token": session.csrf,
    origin: alternate,
  };
  assertEquals(
    (await api(
      new Request(path, { method: "POST", headers, body: '[{"asset":"BTC"}]' }),
    )).status,
    200,
  );
  assertEquals(
    (await api(
      new Request(path, {
        method: "POST",
        headers: { ...headers, origin: "https://hypermizer.github.io" },
        body: "[]",
      }),
    )).status,
    403,
  );
  assertEquals(called, 1);
  assertEquals(
    (await api(
      new Request(path + "?asset=eq.BTC", { method: "DELETE", headers }),
    )).status,
    200,
  );
  assertEquals(called, 2);
});
Deno.test("private API requires the verified client identity and rejects revoked certificates", async () => {
  const api = alertApi(store, { origin, owner });
  assertEquals((await api(new Request(origin + "/api/alerts"))).status, 403);
  assertEquals(
    (await alertApi({ ...store, revoked: () => Promise.resolve(true) }, {
      origin,
      owner,
    })(new Request(origin + "/api/alerts", { headers: base }))).status,
    403,
  );
});
Deno.test("CSRF cookie is host-only, secure, HTTP-only, and required with exact Origin", async () => {
  const api = alertApi(store, { origin, owner });
  const response = await api(
    new Request(origin + "/api/alerts/session", { headers: base }),
  );
  const { csrf } = await response.json();
  assertEquals(csrf.length, 72);
  assertMatch(
    response.headers.get("set-cookie")!,
    /Secure; HttpOnly; SameSite=Strict; Path=\//,
  );
  const body = JSON.stringify({
    asset: "BTC",
    detector: "fixed_price",
    configuration: { direction: "above", target: 100 },
  });
  const good = {
    ...base,
    origin,
    "content-type": "application/json",
    "x-csrf-token": csrf,
    cookie: `__Host-hyperdata-csrf=${csrf}`,
  };
  assertEquals(
    (await api(
      new Request(origin + "/api/alerts", {
        method: "POST",
        headers: { ...good, origin: "https://evil.example" },
        body,
      }),
    )).status,
    403,
  );
  assertEquals(
    (await api(
      new Request(origin + "/api/alerts", {
        method: "POST",
        headers: { ...good, "x-csrf-token": "" },
        body,
      }),
    )).status,
    403,
  );
  assertEquals(
    (await api(
      new Request(origin + "/api/alerts", {
        method: "POST",
        headers: good,
        body,
      }),
    )).status,
    201,
  );
  assertEquals(
    (await api(
      new Request(origin + "/api/alerts", {
        method: "POST",
        headers: good,
        body:
          '{"asset":"BTC","configuration":{"direction":"above","target":null}}',
      }),
    )).status,
    400,
  );
});
Deno.test("API does not fall back to Supabase or expose provider settings on a database failure", async () => {
  const api = alertApi({
    ...store,
    list: () => Promise.reject(new Error("private database detail")),
  }, { origin, owner });
  const r = await api(new Request(origin + "/api/alerts", { headers: base }));
  assertEquals(r.status, 503);
  assertEquals(await r.json(), { error: "Runtime temporarily unavailable." });
});
Deno.test("independent watchdog certificate can read health but cannot read or create alerts", async () => {
  const api = alertApi({
    ...store,
    health: () => Promise.resolve({ healthy: true }),
  }, {
    origin,
    owner,
    fingerprints: ["B".repeat(40)],
    healthFingerprints: [fingerprint],
  });
  assertEquals(
    (await api(new Request(origin + "/api/health", { headers: base }))).status,
    200,
  );
  assertEquals(
    (await api(new Request(origin + "/api/alerts", { headers: base }))).status,
    403,
  );
  assertEquals(
    (await api(new Request(origin + "/api/alerts/session", { headers: base })))
      .status,
    403,
  );
});

Deno.test("private health reports a local core failure without exposing account data", async () => {
  const api = alertApi({
    ...store,
    health: () => Promise.resolve({ healthy: true, backend: "local" }),
  }, {
    origin,
    owner,
    coreHealth: () =>
      Promise.resolve({
        healthy: false,
        historyFresh: false,
        markReferencesFresh: false,
        dotCoverage: null,
        referenceRepairsPending: null,
        watchedReferenceRepairsPending: null,
        paperFresh: true,
        accountSyncFresh: false,
        backend: "local",
      }),
  });
  const response = await api(
    new Request(origin + "/api/health", { headers: base }),
  );
  const data = await response.json();
  assertEquals(data.healthy, false);
  assertEquals(data.priceAlerts, { healthy: true, backend: "local" });
  assertEquals(data.core.accountSyncFresh, false);
  assertEquals(Object.hasOwn(data.core, "accounts"), false);
});
Deno.test("TradFi catalog gates new alerts without changing account data", async () => {
  let created = 0;
  const guarded = {
    ...store,
    create: () => {
      created++;
      return Promise.resolve({ id: "new" });
    },
  };
  const options = {
    origin,
    owner,
    supportsAsset: (asset: string) => Promise.resolve(asset === "xyz:NVDA"),
  };
  const api = alertApi(guarded, options),
    session = await (await api(
      new Request(origin + "/api/alerts/session", { headers: base }),
    )).json();
  const headers = {
    ...base,
    origin,
    "content-type": "application/json",
    "x-csrf-token": session.csrf,
    cookie: "__Host-hyperdata-csrf=" + session.csrf,
  };
  const rule = (asset: string) =>
    new Request(origin + "/api/alerts", {
      method: "POST",
      headers,
      body: JSON.stringify({
        asset,
        detector: "fixed_price",
        configuration: { direction: "above", target: 100 },
      }),
    });
  assertEquals((await api(rule("BTC"))).status, 400);
  assertEquals(created, 0);
  assertEquals((await api(rule("para:TOTAL2"))).status, 400);
  assertEquals(created, 0);
  const oldId = "00000000-0000-0000-0000-000000000099";
  const oldCrypto = alertApi({
    ...guarded,
    list: () => Promise.resolve({ rules: [{ id: oldId, asset: "BTC" }] }),
  }, options);
  assertEquals(
    (await oldCrypto(
      new Request(origin + "/api/alerts/" + oldId, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ enabled: true }),
      }),
    )).status,
    400,
  );
  assertEquals((await api(rule("xyz:NVDA"))).status, 201);
  assertEquals(created, 1);
  const unavailable = alertApi(guarded, {
    ...options,
    supportsAsset: () => Promise.reject(Error("offline")),
  });
  assertEquals((await unavailable(rule("xyz:NVDA"))).status, 503);
  assertEquals(created, 1);
});

Deno.test("retired map routes cannot serve snapshots or enqueue collection", async () => {
  let calls = 0;
  const api = alertApi({
    ...store,
    create: () => {
      calls++;
      return Promise.resolve({});
    },
  }, {
    origin,
    owner,
    ownerBackend: () => {
      calls++;
      return Promise.resolve(Response.json({}));
    },
  });
  const response = await api(
      new Request(origin + "/api/alerts/session", { headers: base }),
    ),
    session = await response.json();
  const headers = {
    ...base,
    origin,
    "content-type": "application/json",
    "x-csrf-token": session.csrf,
    cookie: "__Host-hyperdata-csrf=" + session.csrf,
  };
  assertEquals(
    (await api(
      new Request(origin + "/api/liquidations?asset=xyz:NVDA", { headers }),
    )).status,
    404,
  );
  assertEquals(
    (await api(
      new Request(origin + "/api/liquidations/watch", {
        method: "POST",
        headers,
        body: JSON.stringify({ asset: "xyz:NVDA" }),
      }),
    )).status,
    404,
  );
  assertEquals(calls, 0);
  assertEquals(
    (await api(new Request(origin + "/api/liquidations?asset=xyz:NVDA")))
      .status,
    403,
  );
});
