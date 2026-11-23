// Verified aliases for listed underlyings. Never reuse an unrelated same-name stock for a synthetic market.
export function rsiProxySymbol(market, mapUnderlying) {
  const raw = market.id.split(":").at(-1), bare = raw.toUpperCase();
  if (!market.id.includes(":") || market.category === "crypto") {
    return (/^k[A-Z0-9]+$/.test(raw) ? raw.slice(1) : bare) + "-USD";
  }
  if (["DRAM", "JIO", "SHEIN"].includes(bare)) return null;
  const foreign = {
    XIAOMI: "1810.HK",
    TCNT: "0700.HK",
    TENCENT: "0700.HK",
    SKHY: "000660.KS",
    CAMBRICON: "688256.SS",
    RELIANCE: "RELIANCE.NS",
    NIFTY: "^NSEI",
    HO: "HO=F",
    TLT: "TLT",
  };
  if (Object.hasOwn(foreign, bare)) return foreign[bare];
  const mapped = mapUnderlying(market.id, market);
  return mapped === "BRK.B" ? "BRK-B" : mapped;
}
