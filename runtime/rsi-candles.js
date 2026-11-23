// Within a verified request window, intervals without executions retain the
// last known trade price. Never extrapolate before the first known close.
export function fillRsiCandles(previous, incoming, step, from, through, limit) {
  const start = Math.ceil(from / step) * step,
    end = Math.floor(through / step) * step;
  const before = new Map(
    previous.filter((p) => p.time < start).map((p) => [p.time, p]),
  );
  for (const p of incoming) if (p.time < start) before.set(p.time, p);
  const out = [...before.values()].sort((a, b) => a.time - b.time),
    observed = new Map(
      incoming.filter((p) => p.time >= start && p.end <= end).map(
        (p) => [p.time, p],
      ),
    );
  let close = out.at(-1)?.close;
  const first = close === undefined
    ? Math.max(start, Math.min(end, ...observed.keys()))
    : start;
  for (let time = first; time < end; time += step) {
    const point = observed.get(time);
    if (point) {
      out.push(point);
      close = point.close;
    } else if (close !== undefined) {
      out.push({ time, end: time + step, close, carried: true });
    }
  }
  const after = new Map(
    previous.filter((p) => p.time >= end).map((p) => [p.time, p]),
  );
  for (const p of incoming) if (p.time >= end) after.set(p.time, p);
  return [...out, ...after.values()].sort((a, b) => a.time - b.time).slice(
    -limit,
  );
}
export function rsiQuietCloses(state, subscribedAt, now = Date.now()) {
  if (!state?.seeded || state.recovering || !subscribedAt) return [];
  const end = Math.floor((now - 10000) / 300000) * 300000,
    last = state.five?.at(-1);
  if (!last || last.end >= end) return [];
  // A partial subscription interval cannot prove absence of earlier trades.
  if (last.end < subscribedAt) return null;
  const rows = [];
  for (let time = last.end; time < end; time += 300000) {
    rows.push({ time, end: time + 300000, close: last.close, carried: true });
  }
  return rows;
}
