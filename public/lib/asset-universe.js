const TRADFI_DEXES = new Set(["xyz", "mkts", "io"]);
const TRADFI_CATEGORIES = new Set([
  "stock",
  "stocks",
  "equity",
  "equities",
  "etf",
  "etfs",
  "commodity",
  "commodities",
  "fx",
  "forex",
  "currency",
  "index",
  "indices",
  "preipo",
  "pre-ipo",
  "rate",
  "rates",
  "bond",
  "bonds",
  "fixed-income",
  "fixed income",
]);
const CRYPTO_CATEGORIES = new Set([
  "crypto",
  "cryptocurrency",
  "cryptocurrencies",
  "meme",
  "memes",
  "gaming",
]);
const RATE_SYMBOLS = new Set(["2Y", "5Y", "10Y", "30Y", "USBOND"]);
const CRYPTO_INSTRUMENTS = new Set([
  "para:TOTAL2",
  "para:OTHERS",
  "para:BTCD",
  "para:ANSEM",
  "para:TREAD",
  "para:DRV",
  "mkts:BVIV",
  "io:PRL",
]);
export function isCryptoAssetId(value) {
  const id = String(value ?? "");
  return !id.includes(":") || CRYPTO_INSTRUMENTS.has(id);
}
export function isTradFiMarket(market) {
  const id = String(market?.id ?? ""),
    dex = market?.dexId ?? id.split(":").slice(0, -1).join(":"),
    category = String(market?.category ?? "").toLowerCase(),
    symbol = String(market?.symbol ?? id.split(":").at(-1) ?? "").toUpperCase();
  return !isCryptoAssetId(id) && Boolean(dex) && !market?.isDelisted &&
    !CRYPTO_CATEGORIES.has(category) && symbol !== "BVIV" &&
    (TRADFI_DEXES.has(dex) || TRADFI_CATEGORIES.has(category) ||
      RATE_SYMBOLS.has(symbol));
}
