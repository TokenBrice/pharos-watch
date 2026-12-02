// Reviewed assets whose exact-contract coins.llama.fi quote names another
// instrument. An entry stays in force until removed; reviewBy is a recheck date.
const DL_CONTRACT_QUOTE_EXCLUSIONS: ReadonlyMap<string, { reason: string; reviewedAt: string; reviewBy: string }> = new Map([
  ["alusdb-alchemix", {
    reason: "2026-12-02: base:0x877014e21c32fea108b6a1f45f367efc9a2d9b9f returns alUSD's price (0.97094, symbol alUSDb, confidence 0.99), identical to coingecko:alchemix-usd while coingecko:alchemix-alusdb reads 0.99061, after a CoinGecko mis-merge. Remove once DefiLlama coins returns the alUSDb price for the Base address.",
    reviewedAt: "2026-12-02",
    reviewBy: "2027-01-01",
  }],
]);

export function isDefiLlamaContractQuoteExcluded(assetId: string): boolean {
  return DL_CONTRACT_QUOTE_EXCLUSIONS.has(assetId);
}
