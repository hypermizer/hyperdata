import { assert, assertEquals } from "@std/assert";
import {
  localDataFetch,
  signLocalToken,
} from "../../../supabase/functions/_shared/local-data.ts";
const socket = Deno.env.get("TEST_CORE_SOCKET")!,
  secret = Deno.env.get("TEST_CORE_SECRET")!;
const owner = "00000000-0000-0000-0000-000000000777",
  email = "jasonblick@zohomail.com";
const f = localDataFetch(socket);
const service = await signLocalToken(secret, { role: "service_role" });
const rsiCollector=await signLocalToken(secret,{role:"rsi_collector"});
const token = await signLocalToken(secret, {
  role: "authenticated",
  sub: owner,
  email,
});
Deno.test("pair scans enqueue, deduplicate, filter, cancel and protect raw evidence through REST",async()=>{
  for(const asset of ["xyz:SCAN_A","xyz:SCAN_B"]){const r=await call("mark_history_assets",service,"POST",{asset,dex:"xyz",active:true});assertEquals(r.status,201);await r.body?.cancel();}
  let r=await call("rpc/start_pair_scan",token,"POST",{p_config:{assets:["xyz:SCAN_A","xyz:SCAN_B"],days:90}});assertEquals(r.status,200);const id=await r.json();
  r=await call("rpc/start_pair_scan",token,"POST",{p_config:{}});assertEquals(await r.json(),id);
  r=await call("pair_scan_runs?id=eq."+id,token);const runs=await r.json();assertEquals(runs.length,1);assertEquals(runs[0].config.days,90);
  const stranger=await signLocalToken(secret,{role:"authenticated",sub:"00000000-0000-0000-0000-000000000778",email:"stranger@example.com"});
  r=await call("pair_scan_runs",stranger);assertEquals(await r.json(),[]);
  r=await call("pair_scan_candles",token);assertEquals(r.status,403);await r.body?.cancel();
  r=await call("pair_scan_runs?id=eq."+id,token,"PATCH",{state:"completed"});assertEquals(r.status,403);await r.body?.cancel();
  r=await call("pair_scan_results?metrics-%3E%3Efrozen_rank=not.is.null&order=score.desc.nullslast",token);assertEquals(r.status,200);assertEquals(await r.json(),[]);
  r=await call("rpc/cancel_pair_scan",token,"POST",{p_run:id});assertEquals(await r.json(),true);
  r=await call("pair_scan_runs?id=eq."+id,token);assertEquals((await r.json())[0].state,"cancelled");
});
async function call(
  path: string,
  identity: string,
  method = "GET",
  body?: unknown,
) {
  return await f("http://local-data/rest/v1/" + path, {
    method,
    headers: {
      authorization: "Bearer " + identity,
      "content-type": "application/json",
      prefer: "return=representation",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
Deno.test("RSI snapshots expose computed values but protect raw history and collector privileges",async()=>{
  const setup=await call("mark_history_assets",service,"POST",{asset:"xyz:RSI_REST",dex:"xyz",active:true});assertEquals(setup.status,201);await setup.body?.cancel();
  let r=await call("rsi_asset_cache",rsiCollector,"POST",{asset:"xyz:RSI_REST",readings:[{frame:"5m",value:61.5,source:"hyperliquid",samples:250}],state:{five:[{time:1,end:2,close:100}]}});
  assertEquals(r.status,201);await r.body?.cancel();
  r=await call("rpc/asset_rsi_snapshot",token,"POST",{});const d=await r.json();
  assertEquals(d.rows.find((x:{asset:string})=>x.asset==="xyz:RSI_REST").readings[0].value,61.5);
  assertEquals(Object.hasOwn(d.rows[0],"state"),false);
  r=await call("rsi_asset_cache?select=state",token);assertEquals(r.status,403);await r.body?.cancel();
  r=await call("paper_accounts",rsiCollector);assertEquals(r.status,403);await r.body?.cancel();
});
Deno.test("local REST preserves RLS, financial RPCs, empty DELETE, and forged-token denial", async () => {
  let r = await call("watchlist_items", "invalid");
  assertEquals(r.status, 401);
  await r.body?.cancel();
  r = await call("watchlist_items", token, "POST", {
    user_id: owner,
    asset: "BTC",
  });
  assertEquals(r.status, 201);
  await r.body?.cancel();
  r = await call("watchlist_items?asset=eq.BTC", token);
  assertEquals((await r.json()).length, 1);
  r = await call("watchlist_items", token, "POST", {
    user_id: "00000000-0000-0000-0000-000000000778",
    asset: "ETH",
  });
  assertEquals(r.status, 403);
  await r.body?.cancel();
  r = await call("watchlist_items?asset=eq.BTC", token, "DELETE");
  assertEquals(r.status, 200);
  await r.body?.cancel();
  r = await call("rpc/create_paper_account", token, "POST", {
    p_name: "REST validation",
    p_starting_capital: 12345,
  });
  assertEquals(r.status, 200);
  const id = await r.json();
  assert(typeof id === "string");
  r = await call("paper_accounts?id=eq." + id, token);
  assertEquals((await r.json()).length, 1);
  const stranger = await signLocalToken(secret, {
    role: "authenticated",
    sub: "00000000-0000-0000-0000-000000000778",
    email: "stranger@example.com",
  });
  r = await call("paper_accounts", stranger);
  assertEquals((await r.json()).length, 0);
  r = await call("rpc/apply_paper_effects", token, "POST", {
    p_account_id: id,
    p_epoch_number: 1,
    p_expected_version: 0,
    p_idempotency_key: "forbidden",
    p_effects: {},
  });
  assertEquals(r.status, 403);
  await r.body?.cancel();
  r = await call("paper_accounts", service);
  assertEquals((await r.json()).length, 1);
});

Deno.test("martingale plans persist privately with custom adds and historical start", async () => {
  const settings={asset:"xyz:NVDA",margin:100,leverage:10,start:Date.UTC(2026,8,1),steps:[{drawdown:20,margin:250}],range:{from:1790000000,to:1790100000}};
  let r=await call("martingale_view_preferences",token,"POST",{user_id:owner,settings});
  assertEquals(r.status,201);await r.body?.cancel();
  r=await call("martingale_view_preferences?user_id=eq."+owner,token);
  assertEquals((await r.json())[0].settings,settings);
  const stranger=await signLocalToken(secret,{role:"authenticated",sub:"00000000-0000-0000-0000-000000000778",email:"someone-else@example.com"});
  r=await call("martingale_view_preferences",stranger);assertEquals(await r.json(),[]);
  r=await call("martingale_view_preferences",stranger,"POST",{user_id:owner,settings});
  assertEquals(r.status,403);await r.body?.cancel();
});

Deno.test("chart preferences persist through REST and are isolated to the owner", async () => {
  const settings = {
    interval: "5m",
    window: 86400,
    columns: 4,
    rows: 2,
    height: 350,
    order: ["ETH", "BTC"],
    ranges: {},
  };
  let response = await call("chart_grid_preferences", token, "POST", {
    user_id: owner,
    settings,
  });
  assertEquals(response.status, 201);
  await response.body?.cancel();
  response = await call("chart_grid_preferences", token);
  assertEquals((await response.json())[0].settings, settings);
  const stranger = await signLocalToken(secret, {
    role: "authenticated",
    sub: "00000000-0000-0000-0000-000000000778",
    email: "stranger@example.com",
  });
  response = await call("chart_grid_preferences", stranger);
  assertEquals(await response.json(), []);
  response = await call("chart_grid_preferences", stranger, "POST", {
    user_id: owner,
    settings,
  });
  assertEquals(response.status, 403);
  await response.body?.cancel();
  response = await call(
    "chart_grid_preferences?user_id=eq." + owner,
    token,
    "PATCH",
    { settings: { ...settings, columns: 2 } },
  );
  assertEquals(response.status, 200);
  assertEquals((await response.json())[0].settings.columns, 2);
  response = await call(
    "chart_grid_preferences?user_id=eq." + owner,
    token,
    "DELETE",
  );
  assertEquals(response.status, 200);
  await response.body?.cancel();
});

Deno.test("comparison preferences persist privately and cannot be forged by another user", async () => {
  const settings = {
    assetA: "BTC",
    assetB: "xyz:GOLD",
    interval: "1h",
    window: 604800,
    mode: "percent",
    range: null,
  };
  let response = await call("comparison_preferences", token, "POST", {
    user_id: owner,
    settings,
  });
  assertEquals(response.status, 201);
  await response.body?.cancel();
  response = await call("comparison_preferences", token);
  assertEquals((await response.json())[0].settings, settings);
  const stranger = await signLocalToken(secret, {
    role: "authenticated",
    sub: "00000000-0000-0000-0000-000000000778",
    email: "stranger@example.com",
  });
  response = await call("comparison_preferences", stranger);
  assertEquals(await response.json(), []);
  response = await call("comparison_preferences", stranger, "POST", {
    user_id: owner,
    settings,
  });
  assertEquals(response.status, 403);
  await response.body?.cancel();
  response = await call(
    "comparison_preferences?user_id=eq." + owner,
    token,
    "PATCH",
    { settings: { ...settings, mode: "price" } },
  );
  assertEquals(response.status, 200);
  assertEquals((await response.json())[0].settings.mode, "price");
  response = await call(
    "comparison_preferences?user_id=eq." + owner,
    token,
    "DELETE",
  );
  assertEquals(response.status, 200);
  await response.body?.cancel();
});

Deno.test('pair monitor persistence, private snapshots, history bounds and notification privileges',async()=>{
 const config={name:'REST pair',source:'manual',assetA:'BTC',assetB:'ETH',openedAt:Date.now()-10000,legs:[{side:'long',quantity:'1',entry:'100',leverage:2,marginMode:'isolated'},{side:'short',quantity:'2',entry:'50',leverage:2,marginMode:'isolated'}],costs:{fees:'0',funding:null,realized:'0'},alerts:{}};
 let r=await call('pair_trades',token,'POST',{user_id:owner,config});assertEquals(r.status,201);const id=(await r.json())[0].id;
 r=await call('pair_trades?id=eq.'+id,token);assertEquals((await r.json())[0].config,config);
 const stranger=await signLocalToken(secret,{role:'authenticated',sub:'00000000-0000-0000-0000-000000000778',email:'stranger@example.com'});
 r=await call('pair_trades',stranger);assertEquals(await r.json(),[]);
 r=await call('pair_trades',stranger,'POST',{user_id:owner,config});assertEquals(r.status,403);await r.body?.cancel();
 r=await call('rpc/pair_account_snapshot',token,'POST',{p_assets:['BTC','ETH']});assertEquals(r.status,200);const snapshot=await r.json();assert(Array.isArray(snapshot.fills));assert(Array.isArray(snapshot.live));
 r=await call('rpc/pair_account_snapshot',token,'POST',{p_assets:['BTC','ETH'],p_user:'00000000-0000-0000-0000-000000000778'});assertEquals(r.status,400);await r.body?.cancel();
 r=await call('rpc/pair_mark_history',token,'POST',{p_assets:['BTC','ETH'],p_start:new Date(Date.now()-3600000).toISOString(),p_end:new Date().toISOString(),p_interval:60});assertEquals(r.status,200);assertEquals((await r.json()).basis,'mark');
 r=await call('rpc/request_comparison_history',token,'POST',{p_asset:'xyz:NVDA',p_interval:'1m',p_start:1788286500000,p_end:1788286620000});assertEquals(r.status,200);const job=await r.json();assertEquals(job.state,'pending');
 r=await call('comparison_history_cache?key=eq.'+job.key,service,'PATCH',{state:'error',error:'Temporary failure',updated_at:new Date(Date.now()-60000).toISOString()});assertEquals(r.status,200);await r.body?.cancel();
 r=await call('rpc/request_comparison_history',token,'POST',{p_asset:'xyz:NVDA',p_interval:'1m',p_start:1788286500000,p_end:1788286620000});assertEquals((await r.json()).state,'error');
 r=await call('rpc/request_comparison_history',token,'POST',{p_asset:'xyz:NVDA',p_interval:'1m',p_start:1788286500000,p_end:1788286620000,p_retry:true});assertEquals((await r.json()).state,'pending');
 r=await call('comparison_history_cache?key=eq.'+job.key,token);assertEquals((await r.json()).length,1);
 r=await call('comparison_history_cache',stranger);assertEquals(await r.json(),[]);
 r=await call('rpc/request_comparison_history',token,'POST',{p_asset:'BTC',p_interval:'1m',p_start:null,p_end:1});assertEquals(r.status,400);await r.body?.cancel();
 r=await call('rpc/observe_pair_alert',token,'POST',{p_pair:id,p_metric:'profit',p_breached:true,p_message:'forbidden'});assertEquals(r.status,403);await r.body?.cancel();
 r=await call('rpc/claim_comparison_history',service,'POST',{});assertEquals(r.status,200);assertEquals((await r.json())[0].key,job.key);
 r=await call('pair_trades?id=eq.'+id,token,'PATCH',{config:{...config,name:'Updated REST pair'}});assertEquals(r.status,200);assertEquals((await r.json())[0].config.name,'Updated REST pair');
 r=await call('pair_trades?id=eq.'+id,token,'PATCH',{archived:true});assertEquals(r.status,200);assertEquals((await r.json())[0].archived,true);
});

Deno.test('PAIR view selection, viewport and controls persist privately across requests',async()=>{
 const settings={assetA:'xyz:NVDA',assetB:'xyz:AMD',selectedPairId:null,selectionSet:true,period:'6h',sampling:15,follow:false,ranges:{'00000000-0000-0000-0000-000000000123':{from:1794613000,to:1794616600}}};
 let r=await call('pair_view_preferences',token,'POST',{user_id:owner,settings});assertEquals(r.status,201);await r.body?.cancel();r=await call('pair_view_preferences',token);assertEquals((await r.json())[0].settings,settings);
 const stranger=await signLocalToken(secret,{role:'authenticated',sub:'00000000-0000-0000-0000-000000000778',email:'stranger@example.com'});r=await call('pair_view_preferences',stranger);assertEquals(await r.json(),[]);r=await call('pair_view_preferences',stranger,'POST',{user_id:owner,settings});assertEquals(r.status,403);await r.body?.cancel();
 r=await call('pair_view_preferences?user_id=eq.'+owner,token,'PATCH',{settings:{...settings,sampling:60}});assertEquals(r.status,200);assertEquals((await r.json())[0].settings.sampling,60);
});

Deno.test("live history and metadata writes use consistent row ordering under contention",async()=>{
 const assets=["CONCURRENT:A","CONCURRENT:B"];
 let r=await call("asset_analytics_cache",service,"POST",assets.map(asset=>({asset})));
 assertEquals(r.status,201);await r.body?.cancel();
 for(let round=0;round<3;round++){
  const responses=await Promise.all([
   call("rpc/record_asset_price_samples",service,"POST",{p_bucket:new Date().toISOString(),p_samples:[...assets].reverse().map(asset=>({asset,price:"100"}))}),
   f("http://local-data/rest/v1/asset_analytics_cache?on_conflict=asset",{method:"POST",headers:{authorization:"Bearer "+service,"content-type":"application/json",prefer:"resolution=merge-duplicates,return=representation"},body:JSON.stringify(assets.map(asset=>({asset,average_daily_volume:123})))})
  ]);
  for(const response of responses){const body=await response.text();assertEquals(response.status,200,body);}
 }
 r=await call("asset_analytics_cache?asset=in.(CONCURRENT:A,CONCURRENT:B)",service);
 const rows=await r.json();assertEquals(rows.length,2);
 for(const row of rows){assertEquals(row.average_daily_volume,123);assertEquals(row.price_history.at(-1).price,100);}
});

Deno.test('BETA settings preserve custom UTC ranges, candle sizes and chart views privately',async()=>{
 const settings={assetA:'xyz:NVDA',assetB:'xyz:AMD',interval:'custom',customMinutes:7,start:Date.UTC(2026,8,1),end:Date.UTC(2026,9,1),live:false,chart:'scatter',range:{from:1788220800,to:1790812800}};
 let r=await call('beta_view_preferences',token,'POST',{user_id:owner,settings});assertEquals(r.status,201);await r.body?.cancel();
 r=await call('beta_view_preferences',token);assertEquals((await r.json())[0].settings,settings);
 const stranger=await signLocalToken(secret,{role:'authenticated',sub:'00000000-0000-0000-0000-000000000778',email:'someone-else@example.com'});
 r=await call('beta_view_preferences',stranger);assertEquals(await r.json(),[]);
 r=await call('beta_view_preferences',stranger,'POST',{user_id:owner,settings});assertEquals(r.status,403);await r.body?.cancel();
 r=await call('beta_view_preferences?user_id=eq.'+owner,token,'PATCH',{settings:{...settings,chart:'prices'}});assertEquals(r.status,200);assertEquals((await r.json())[0].settings.chart,'prices');
});

Deno.test("SCREENER private queue, preferences, exports and evidence access through REST", async()=>{
 let r=await call('rpc/screener_status',token,'POST',{});assertEquals(r.status,200);assertEquals((await r.json()).discovered,0);
 const address='0xabababababababababababababababababababab';
 r=await call('rpc/request_screener_wallet',token,'POST',{p_address:address.toUpperCase().replace('0X','0x')});assertEquals(r.status,200);assertEquals(await r.json(),address);
 r=await call('rpc/screener_wallet_detail',token,'POST',{p_address:address});assertEquals(r.status,200);const d=await r.json();assertEquals(d.wallet.address,address);assertEquals(d.metrics,null);assertEquals(d.ledger,[]);
 r=await call('rpc/screener_results',token,'POST',{p_filters:{preset:'all',min_pnl:-1000000000000,min_trades:0,min_rogd:-1000000},p_sort:'ropc',p_page:0});assertEquals(r.status,200);assertEquals((await r.json()).rows,[]);
 r=await call('screener_preferences',token,'POST',{user_id:owner,settings:{filters:{preset:'all'},sort:'pnl_all'}});assertEquals(r.status,201);await r.body?.cancel();
 r=await call('screener_preferences',token);assertEquals((await r.json())[0].settings.sort,'pnl_all');
 for(const table of ['screener_ledger','screener_wallets','screener_fills']){r=await call(table,token);assertEquals(r.status,403);await r.body?.cancel();}
 r=await call('screener_metrics',token,'POST',{address,pnl_all:1000000,detail:{}});assertEquals(r.status,403);await r.body?.cancel();
 const stranger=await signLocalToken(secret,{role:'authenticated',sub:'00000000-0000-0000-0000-000000000778',email:'stranger@example.com'});
 r=await call('rpc/screener_status',stranger,'POST',{});assertEquals(r.status,400);await r.body?.cancel();
 r=await call('screener_preferences',stranger);assertEquals(await r.json(),[]);
});

Deno.test("TradFi screener period filters, evidence and preferences are owner-only",async()=>{
 let r=await call('rpc/screener_tradfi_results',token,'POST',{p_filters:{days:90,scope:'all'},p_sort:'return_on_cash'});assertEquals(r.status,200);const results=await r.json();assertEquals(results.rows,[]);assertEquals(results.counts.established,0);
 r=await call('rpc/screener_tradfi_detail',token,'POST',{p_address:'0xabababababababababababababababababababab',p_days:90});assertEquals(r.status,200);assertEquals(await r.json(),null);
 r=await call('rpc/screener_tradfi_results',token,'POST',{p_filters:{days:30}});assertEquals(r.status,200);await r.body?.cancel();
 r=await call('rpc/screener_tradfi_results',token,'POST',{p_filters:{days:12}});assertEquals(r.status,400);await r.body?.cancel();
 r=await call('screener_tradfi_profiles',token);assertEquals(r.status,403);await r.body?.cancel();
 r=await call('screener_preferences?user_id=eq.'+owner,token,'PATCH',{settings:{version:2,filters:{days:180,scope:'emerging',min_trades:40},sort:'return_on_cash'}});assertEquals(r.status,200);assertEquals((await r.json())[0].settings.version,2);
 const stranger=await signLocalToken(secret,{role:'authenticated',sub:'00000000-0000-0000-0000-000000000778',email:'stranger@example.com'});
 r=await call('rpc/screener_tradfi_results',stranger,'POST',{});assertEquals(r.status,400);await r.body?.cancel();
 r=await call('rpc/screener_tradfi_detail',stranger,'POST',{p_address:'0xabababababababababababababababababababab'});assertEquals(r.status,400);await r.body?.cancel();
});

Deno.test("Screening stages and selected-period priority stay private",async()=>{
 let r=await call('rpc/screener_pipeline_status',token,'POST',{p_days:90});assertEquals(r.status,200);const s=await r.json();assertEquals(s.screened,0);assertEquals(s.screens_hour,0);
 r=await call('rpc/screener_first_pass',token,'POST',{p_days:90,p_page:0});assertEquals(r.status,200);assertEquals((await r.json()).rows,[]);
 r=await call('rpc/set_screener_period',token,'POST',{p_days:30});assertEquals(r.status,204);await r.body?.cancel();
 r=await call('screener_state?key=eq.selected_period',token);assertEquals((await r.json())[0].value.days,30);
 r=await call('rpc/set_screener_period',token,'POST',{p_days:90});assertEquals(r.status,204);await r.body?.cancel();
 for(const table of ['screener_screenings','screener_funding_coverage','screener_stage_events']){r=await call(table,token);assertEquals(r.status,403);await r.body?.cancel();}
 const stranger=await signLocalToken(secret,{role:'authenticated',sub:'00000000-0000-0000-0000-000000000778',email:'stranger@example.com'});
 for(const fn of ['screener_pipeline_status','screener_first_pass']){r=await call('rpc/'+fn,stranger,'POST',{});assertEquals(r.status,400);await r.body?.cancel();}
 r=await call('rpc/set_screener_period',stranger,'POST',{p_days:180});assertEquals(r.status,400);await r.body?.cancel();
});
