// Trades arrive in execution order. `tid` is a hash, not a sequence number.
// Retain IDs only for the last timestamp to reject repeated frames without
// changing the execution order of multiple fills in the same block.
export function acceptRsiTrade(book, trade, now = Date.now()) {
  if (
    typeof trade?.coin !== "string" || !Number.isSafeInteger(trade.time) ||
    trade.time < 0 || trade.time > now + 5000 ||
    !Number.isSafeInteger(trade.tid)
  ) return null;
  const close = Number(trade.px);
  if (!(close > 0) || !Number.isFinite(close)) return null;
  const time = Math.floor(trade.time / 300000) * 300000;
  let buckets = book.get(trade.coin);
  if (!buckets) {
    buckets = new Map();
    book.set(trade.coin, buckets);
  }
  const latest = Math.max(time, ...buckets.keys());
  if (time < latest - 600000) return null;
  let row = buckets.get(time);
  if (
    row &&
    (trade.time < row.lastTradeTime ||
      trade.time === row.lastTradeTime && row.ids.has(trade.tid))
  ) return null;
  if (!row || trade.time > row.lastTradeTime) {
    row = {
      time,
      end: time + 300000,
      close,
      lastTradeTime: trade.time,
      ids: new Set(),
    };
  }
  row.close = close;
  row.ids.add(trade.tid);
  buckets.set(time, row);
  for (const key of buckets.keys()) {
    if (key < latest - 600000) buckets.delete(key);
  }
  return {
    asset: trade.coin,
    point: { time: row.time, end: row.end, close: row.close },
  };
}
export function rsiTradeFrame(book, pending, trades, now = Date.now()) {
  const updates = new Map(), closed = [];
  for (const trade of trades) {
    const update = acceptRsiTrade(book, trade, now);
    if (update) updates.set(update.asset + ":" + update.point.time, update);
  }
  for (const { asset, point } of updates.values()) {
    const old = pending.get(asset);
    if (old && old.time < point.time) {
      if (old.end <= now) closed.push({ asset, point: old });
      pending.delete(asset);
    }
    if (point.end <= now) {
      // A late final trade supersedes the forming value. Remove that value
      // so the timer or the next bucket cannot replay it over this close.
      if (old?.time === point.time) pending.delete(asset);
      closed.push({ asset, point });
    } else if (!old || point.time >= old.time) pending.set(asset, point);
  }
  return closed;
}
