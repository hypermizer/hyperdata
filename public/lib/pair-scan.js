export const scanEscape = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[c]),
  );
export const scanNumber = (value, digits = 2) =>
  typeof value === "number" && Number.isFinite(value)
    ? value.toFixed(digits)
    : "—";
export function scanConfig(value = {}) {
  const number = (key, fallback, min, max, integer = false) => {
    const x = Number(value[key] ?? fallback);
    if (
      !Number.isFinite(x) || x < min || x > max ||
      integer && !Number.isInteger(x)
    ) throw Error(`Invalid ${key.replaceAll("_", " ")}`);
    return x;
  };
  const config = {
    days: number("days", 180, 30, 365, true),
    fee_bps: number("fee_bps", 4, 0, 100),
    slippage_bps: number("slippage_bps", 5, 0, 500),
    min_coverage: number("min_coverage", .9, .5, 1),
    min_volume: number("min_volume", 100000, 0, 1e10),
    research_limit: number("research_limit", 100, 1, 200, true),
  };
  if (Array.isArray(value.assets)) {
    config.assets = [...new Set(value.assets.map(String))].sort();
  }
  return config;
}
export function csvCell(value) {
  let s = String(value ?? "");
  if (/^[\s]*[=+@-]/.test(s) && typeof value !== "number") s = "'" + s;
  return '"' + s.replaceAll('"', '""') + '"';
}
export function resultCsv(rows) {
  const fields = [
    "asset_a",
    "asset_b",
    "classification",
    "status",
    "formation_score",
    "formation_beta_a_on_b",
    "formation_up_beta",
    "formation_down_beta",
    "formation_correlation",
    "formation_return_coverage",
    "formation_p",
    "formation_family_adjusted_p",
    "frozen_rank",
    "final_pnl_per_100_gross",
    "final_trades",
    "funding_complete",
    "exclusions",
  ];
  return [
    fields,
    ...rows.map((r) => {
      const m = r.metrics ?? {}, f = m.formation ?? {};
      return [
        r.asset_a,
        r.asset_b,
        r.classification,
        r.status,
        r.score,
        f.a_on_b?.overall?.beta,
        f.a_on_b?.up?.beta,
        f.a_on_b?.down?.beta,
        f.a_on_b?.overall?.correlation,
        f.return_coverage,
        m.model?.raw_p,
        m.model?.family_adjusted_p,
        m.frozen_rank,
        m.final_holdout?.net_pnl_per_100_gross,
        m.final_holdout?.trades,
        m.final_holdout?.funding_complete,
        [...(m.exclusions ?? []), ...(m.confirmation_failures ?? [])].join(
          "; ",
        ),
      ];
    }),
  ].map((row) => row.map(csvCell).join(",")).join("\r\n");
}
