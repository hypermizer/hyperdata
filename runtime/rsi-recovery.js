export function rsiNeedsRecovery(state, now = Date.now()) {
  if (!state?.seeded) return false;
  if (state.recovering || state.continuityVersion !== 3) return true;
  // A recent close alone does not prove continuity. Every elapsed bucket
  // since the last HTTP verification must have a genuine persisted close.
  // Sparse markets conservatively require another history request.
  const verified = state.confirmedThrough ?? state.fiveAt ?? 0;
  const end = Math.floor(now / 300000) * 300000;
  if (verified >= end) return false;
  if (!verified) return true;
  const closes = new Set(
    (state.five ?? []).filter((p) => p.end === p.time + 300000).map((p) =>
      p.time
    ),
  );
  for (
    let time = Math.floor(verified / 300000) * 300000;
    time < end;
    time += 300000
  ) {
    if (!closes.has(time)) return true;
  }
  return false;
}
export function rsiShouldRestoreClose(state, point) {
  // HTTP repairs are authoritative for closes completed before that request.
  // An older journal entry must never overwrite a corrected history seed.
  return point.time + 300000 > (state.confirmedThrough ?? state.fiveAt ?? 0);
}
