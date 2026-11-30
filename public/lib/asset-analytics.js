const LIVE_PRICE_BUCKET_MS = 60 * 1000;
const PRICE_HISTORY_RETENTION_MS = 31 * 24 * 60 * 60 * 1000;

export function applyAssetAnalyticsRows(rows, { averageVolumes, firstSeenAt, priceHistories }) {
  let applied = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    const asset = typeof row?.asset === "string" ? row.asset.trim() : "";
    if (!asset) continue;
    const average = row.average_daily_volume === null ? null : Number(row.average_daily_volume);
    if (Number.isFinite(average) && average >= 0) averageVolumes.set(asset, average);
    const firstSeen = Date.parse(row.first_seen_at);
    if (firstSeenAt && Number.isFinite(firstSeen)) firstSeenAt.set(asset, new Date(firstSeen).toISOString());
    const cached = normalizePoints(row.price_history);
    const live = normalizePoints(priceHistories.get(asset));
    priceHistories.set(asset, mergePoints(cached, live));
    applied += 1;
  }
  return applied;
}

export function recordLivePricePoint(points, price, now = Date.now()) {
  const recent = normalizePoints(points)
    .filter((point) => point.time >= now - PRICE_HISTORY_RETENTION_MS && point.time <= now);
  if (!Number.isFinite(price) || price <= 0) return recent;

  const bucket = Math.floor(now / LIVE_PRICE_BUCKET_MS) * LIVE_PRICE_BUCKET_MS;
  if (recent.at(-1)?.time >= bucket) recent[recent.length - 1] = { time: now, price };
  else recent.push({ time: now, price });
  return recent;
}

export function earliestIsoTimestamp(...values) {
  const timestamps = values.map((value) => Date.parse(value)).filter(Number.isFinite);
  return timestamps.length ? new Date(Math.min(...timestamps)).toISOString() : null;
}

function normalizePoints(points) {
  return (Array.isArray(points) ? points : [])
    .map((point) => ({ time: Number(point?.time), price: Number(point?.price) }))
    .filter(({ time, price }) => Number.isFinite(time) && Number.isFinite(price) && price > 0);
}

function mergePoints(cached, live) {
  const byTime = new Map(cached.map((point) => [point.time, point]));
  live.forEach((point) => byTime.set(point.time, point));
  return [...byTime.values()].sort((left, right) => left.time - right.time);
}

export function applyMarkReferenceSnapshot(snapshot, histories) {
  const asOf=Date.parse(snapshot?.asOf);
  if(!Number.isFinite(asOf)||!Array.isArray(snapshot?.rows))throw new Error("Invalid mark reference snapshot");
  let count=0, missing=0, unavailable=0, blocked=0;
  const staged=new Map();
  const missingReferences=new Map();
  const horizons=[5,10,30,60,360,1440,10080];
  for(const row of snapshot.rows){
    if(typeof row.asset!=="string"||!Array.isArray(row.mark_history))throw new Error("Invalid mark reference asset");
    if(row.five_minute_volatility!==undefined&&(!Number.isFinite(Number(row.five_minute_volatility))||Number(row.five_minute_volatility)<0))throw new Error("Invalid mark volatility");
    const points=row.mark_history.map(point=>({time:Number(point.time),price:Number(point.price),source:point.source,...(point.horizon===undefined?{}:{horizon:Number(point.horizon)})}));
    if(points.some(p=>!Number.isFinite(p.time)||p.time>asOf||!Number.isFinite(p.price)||p.price<=0||!["hyperliquid_mark","0xarchive_mark"].includes(p.source)))throw new Error("Unverified mark reference");
    if(staged.has(row.asset))throw new Error("Duplicate mark reference asset");
    const gaps=new Map();
    if(row.missing_references!==undefined){
      if(!Array.isArray(row.missing_references))throw new Error("Invalid mark availability");
      const ready=new Set(row.mark_history.map(point=>Number(point.horizon)));
      if(ready.size!==points.length||[...ready].some(h=>!horizons.includes(h)))throw new Error("Invalid mark horizons");
      for(const gap of row.missing_references){
        const horizon=Number(gap.horizon),checkedAt=Date.parse(gap.checkedAt),retryAt=Date.parse(gap.retryAt);
        if(!horizons.includes(horizon)||ready.has(horizon)||gaps.has(horizon)||!["unavailable","recovering"].includes(gap.status))throw new Error("Invalid missing mark reference");
        // A completed archive request can be newer than the last 15-second audit.
        if(gap.status==="unavailable"&&(!Number.isFinite(checkedAt)||checkedAt>asOf+60000||asOf-checkedAt>7200000))throw new Error("Unverified mark availability");
        gaps.set(horizon,{reason:gap.reason==="provider_plan"?"provider_plan":null,status:gap.status,checkedAt:Number.isFinite(checkedAt)?checkedAt:null,retryAt:Number.isFinite(retryAt)?retryAt:null});
      }
      if(ready.size+gaps.size!==7)throw new Error("Incomplete mark availability");
    }
    missing+=Math.max(0,7-points.length);
    unavailable+=[...gaps.values()].filter(gap=>gap.status==="unavailable").length;
    blocked+=[...gaps.values()].filter(gap=>gap.status==="recovering"&&gap.reason==="provider_plan").length;
    missingReferences.set(row.asset,gaps);
    staged.set(row.asset,points.sort((a,b)=>a.time-b.time));count++;
  }
  for(const [asset,points]of staged)histories.set(asset,points);
  return {asOf,count,missingReferences,missing,unavailable,blocked,recovering:missing-unavailable-blocked};
}

export function markReferenceNotice({asOf,missing=0,unavailable=0,blocked=0},now=Date.now()) {
  if(!asOf)return {detail:" · LOADING REFERENCES",warning:true};
  if(now-asOf>60000)return {detail:" · REFERENCES STALE — RETRYING",warning:true};
  const recovering=Math.max(0,missing-unavailable-blocked),parts=[];
  if(recovering)parts.push(`${recovering} ${recovering===1?"REFERENCE":"REFERENCES"} RECOVERING`);
  if(blocked)parts.push(`${blocked} ${blocked===1?"DOT":"DOTS"}: ARCHIVE PLAN LIMIT`);
  if(unavailable)parts.push(`${unavailable} ${unavailable===1?"DOT":"DOTS"}: NO HISTORICAL DATA`);
  return {detail:parts.length?" · "+parts.join(" · "):"",warning:recovering>0||blocked>0};
}

export function missingMarkReferenceDetail(label,gap,now=Date.now()) {
  const prefix=label.toUpperCase();
  if(gap?.status==="recovering"&&gap.reason==="provider_plan")return `${prefix} · The archive's Free plan excludes today's historical marks. Live prices and local recording continue. This dot becomes available when the server has recorded enough history, or archive access is upgraded.`;
  if(gap?.status!=="unavailable")return `${prefix} · Waiting for a verified historical mark. Recovery retries automatically.`;
  const stamp=time=>new Date(time).toISOString().replace("T"," ").replace(/\.\d{3}Z$/," UTC");
  return `${prefix} · No historical mark data was returned for this period. Retrying automatically.${gap.checkedAt?` Last checked ${stamp(gap.checkedAt)}.`:""}${gap.retryAt>now?` Next retry ${stamp(gap.retryAt)}.`:""}`;
}
