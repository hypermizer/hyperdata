const ttl = { five: 900000, daily: 21600000, monthly: 86400000 };
export function rsiYahooRefreshDue(state, shared, now = Date.now()) {
  if (state.yahooRefresh) return true;
  if (now - (state.yahooAttemptAt ?? 0) < 60000) return false;
  return Object.keys(state.yahoo ?? {}).some((kind) =>
    now - (shared.get(state.yahooSymbol + ":" + kind)?.at ?? 0) > ttl[kind]
  );
}
