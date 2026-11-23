export function rsiNeedsRecovery(state, now = Date.now()) {
  if (!state?.seeded) return false;
  if (state.recovering || state.continuityVersion !== 1) return true;
  // A recent streamed close does not prove that earlier closes were received.
  // Only a successful history request establishes continuity after downtime.
  const verified = state.confirmedThrough ?? state.fiveAt ?? 0;
  return verified < Math.floor(now / 300000) * 300000;
}
