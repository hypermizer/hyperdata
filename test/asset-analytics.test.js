import assert from "node:assert/strict";
import test from "node:test";
import { applyAssetAnalyticsRows, applyMarkReferenceSnapshot, earliestIsoTimestamp, markReferenceNotice, missingMarkReferenceDetail, recordLivePricePoint } from "../public/lib/asset-analytics.js";

test("a bulk analytics response hydrates every asset without replacing newer live points", () => {
  const averageVolumes = new Map();
  const firstSeenAt = new Map();
  const priceHistories = new Map([
    ["xyz:ORCL", [{ time: 200, price: 102 }]],
  ]);

  const count = applyAssetAnalyticsRows([
    { asset: "xyz:ORCL", average_daily_volume: 50_000, first_seen_at: "2026-08-01T12:00:00Z", price_history: [{ time: 100, price: 100 }] },
    { asset: "xyz:XYZ100", average_daily_volume: 75_000, price_history: [{ time: 100, price: 200 }] },
  ], { averageVolumes, firstSeenAt, priceHistories });

  assert.equal(count, 2);
  assert.equal(averageVolumes.get("xyz:ORCL"), 50_000);
  assert.equal(firstSeenAt.get("xyz:ORCL"), "2026-08-01T12:00:00.000Z");
  assert.deepEqual(priceHistories.get("xyz:ORCL"), [
    { time: 100, price: 100 },
    { time: 200, price: 102 },
  ]);
  assert.deepEqual(priceHistories.get("xyz:XYZ100"), [{ time: 100, price: 200 }]);
});

test("bulk analytics ignores malformed values", () => {
  const averageVolumes = new Map();
  const priceHistories = new Map();

  assert.equal(applyAssetAnalyticsRows([
    { asset: "", average_daily_volume: 1, price_history: [] },
    { asset: "xyz:ORCL", average_daily_volume: -1, price_history: [{ time: "bad", price: 100 }] },
  ], { averageVolumes, priceHistories }), 1);
  assert.equal(averageVolumes.has("xyz:ORCL"), false);
  assert.deepEqual(priceHistories.get("xyz:ORCL"), []);
});

test("a live price tick retains enough history for 20-session volatility", () => {
  const now = Date.UTC(2026, 7, 5, 21, 23);
  const points = Array.from({ length: 31 }, (_, day) => ({
    time: now - ((30 - day) * 24 * 60 * 60 * 1000),
    price: 100 + day,
  }));

  const updated = recordLivePricePoint(points, 131, now);

  assert.equal(updated.length, 31);
  assert.equal(updated[0].time, points[0].time);
  assert.deepEqual(updated.at(-1), {
    time: now,
    price: 131,
  });
});

test("historical discovery repairs a newer cached first-seen timestamp", () => {
  assert.equal(
    earliestIsoTimestamp("2026-08-28T00:00:00Z", "2026-06-01T00:00:00Z"),
    "2026-06-01T00:00:00.000Z",
  );
  assert.equal(earliestIsoTimestamp(undefined, "invalid"), null);
});

test("an open page merges repaired references with its newer streamed prices", async () => {
  const {buildPriceChangeSignals}=await import("../public/lib/hyperliquid.js");
  const now=Date.now(),averageVolumes=new Map(),priceHistories=new Map();
  priceHistories.set("BTC",recordLivePricePoint([],105,now));
  assert.equal(buildPriceChangeSignals(105,priceHistories.get("BTC"),now).filter(s=>s.referencePrice===null).length,7);
  const windows=[7*86400000,86400000,6*3600000,3600000,1800000,600000,300000];
  applyAssetAnalyticsRows([{asset:"BTC",price_history:windows.map(time=>({time:now-time,price:100})).sort((a,b)=>a.time-b.time)}],{averageVolumes,priceHistories});
  assert.equal(buildPriceChangeSignals(105,priceHistories.get("BTC"),now).filter(s=>s.referencePrice===null).length,0);
  assert.equal(priceHistories.get("BTC").at(-1).price,105);
});


test("live ticks retain actual timestamps and chronological server samples", () => {
  const now=Date.UTC(2026,10,9,23,13,42);
  const server=[{time:now-115000,price:100},{time:now-55000,price:101}];
  const updated=recordLivePricePoint(server,102,now);
  assert.deepEqual(updated,[...server,{time:now,price:102}]);
  const next=recordLivePricePoint(updated,103,now+1000);
  assert.deepEqual(next,[...server,{time:now+1000,price:103}]);
  assert.ok(next.every((point,i)=>i===0||point.time>next[i-1].time));
});

test("canonical mark references replace old snapshots and reject trade/oracle substitutes", async()=>{
 const {applyMarkReferenceSnapshot}=await import('../public/lib/asset-analytics.js');
 const histories=new Map(),now=Date.now();const snapshot={asOf:new Date(now).toISOString(),rows:[{asset:'BTC',mark_history:[{time:now-300000,price:'100.1234',source:'0xarchive_mark'}]}]};
 applyMarkReferenceSnapshot(snapshot,histories);assert.equal(histories.get('BTC')[0].price,100.1234);
 assert.throws(()=>applyMarkReferenceSnapshot({...snapshot,rows:[{asset:'BTC',mark_history:[{time:now-300000,price:999,source:'trade_candle'}]}]},histories),/Unverified/);
 applyMarkReferenceSnapshot({asOf:snapshot.asOf,rows:[{asset:'BTC',mark_history:[{time:now-299000,price:'101',source:'hyperliquid_mark'}]}]},histories);
 assert.equal(histories.get('BTC').length,1);assert.equal(histories.get('BTC')[0].price,101);
});

test("verified missing history stays explicit without inventing a reference or a runtime warning", () => {
  const now=Date.now(),histories=new Map(),horizons=[5,10,30,60,360,1440];
  const snapshot={asOf:new Date(now).toISOString(),rows:[{asset:"io:INTC",mark_history:horizons.map(horizon=>({horizon,time:now-horizon*60000,price:"53.8",source:"hyperliquid_mark"})),missing_references:[{horizon:10080,status:"unavailable",checkedAt:new Date(now-60000).toISOString(),retryAt:new Date(now+3540000).toISOString()}]}]};
  const applied=applyMarkReferenceSnapshot(snapshot,histories);
  assert.equal(histories.get("io:INTC").length,6);
  assert.equal(histories.get("io:INTC").at(-1).horizon,5);
  assert.equal(applied.missing,1);
  assert.equal(applied.unavailable,1);
  assert.equal(applied.recovering,0);
  assert.deepEqual(markReferenceNotice(applied,now),{detail:" · 1 DOT: NO HISTORICAL DATA",warning:false});
  const detail=missingMarkReferenceDetail("1w",applied.missingReferences.get("io:INTC").get(10080),now);
  assert.match(detail,/No historical mark data/);
  assert.match(detail,/Next retry .* UTC/);
  const newerEvidence=structuredClone(snapshot);
  newerEvidence.rows[0].missing_references[0].checkedAt=new Date(now+15000).toISOString();
  assert.equal(applyMarkReferenceSnapshot(newerEvidence,new Map()).unavailable,1);
  assert.equal(markReferenceNotice(applied,now+61000).warning,true);
  const broken=structuredClone(snapshot);
  broken.rows[0].missing_references[0].checkedAt=null;
  assert.throws(()=>applyMarkReferenceSnapshot(broken,histories),/Unverified/);
  broken.rows[0].missing_references[0].status="recovering";
  const retrying=applyMarkReferenceSnapshot(broken,histories);
  assert.equal(markReferenceNotice(retrying,now).warning,true);
  assert.equal(retrying.unavailable,0);
  assert.match(missingMarkReferenceDetail("1w",retrying.missingReferences.get("io:INTC").get(10080)),/Recovery retries/);
  const repaired=structuredClone(snapshot);
  repaired.rows[0].mark_history.push({horizon:10080,time:now-604800000,price:"50",source:"0xarchive_mark"});
  repaired.rows[0].missing_references=[];
  const ready=applyMarkReferenceSnapshot(repaired,histories);
  assert.equal(ready.missing,0);
  assert.equal(ready.missingReferences.get("io:INTC").size,0);
  assert.deepEqual(markReferenceNotice(ready,now),{detail:"",warning:false});
});

test("archive plan limits explain missing dots while preserving genuine marks",()=>{
 const now=Date.now(),horizons=[5,10,30,60,360,1440],histories=new Map();
 const applied=applyMarkReferenceSnapshot({asOf:new Date(now).toISOString(),rows:[{asset:"io:NVDL",mark_history:horizons.map(horizon=>({horizon,time:now-horizon*60000,price:"100",source:"hyperliquid_mark"})),missing_references:[{horizon:10080,status:"recovering",reason:"provider_plan",checkedAt:null,retryAt:new Date(now+3600000).toISOString()}]}]},histories);
 assert.equal(applied.blocked,1);assert.equal(applied.recovering,0);assert.equal(applied.unavailable,0);
 assert.equal(histories.get("io:NVDL").length,6);
 assert.deepEqual(markReferenceNotice(applied,now),{detail:" · 1 DOT: ARCHIVE PLAN LIMIT",warning:true});
 assert.match(missingMarkReferenceDetail("1w",applied.missingReferences.get("io:NVDL").get(10080)),/Free plan excludes today's historical marks/);
});
