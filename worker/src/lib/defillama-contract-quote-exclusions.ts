// Reviewed assets whose exact-contract coins.llama.fi quote names another
// instrument. An entry stays in force until removed; reviewBy is a recheck date.
export const DL_CONTRACT_QUOTE_EXCLUSIONS: ReadonlyMap<string, { reason: string; reviewedAt: string; reviewBy: string }> = new Map([
  ["iusd-initia", {
    reason: "2026-12-24: the quote for the Initia iUSD contract kept moving after Initia halted at 2026-12-16T12:56:45Z (0.99876 on Dec 18, 0.99932 on Dec 21, 0.99907 on Dec 24). No iUSD trade could settle on Initia in that time, so the quote is not an iUSD trade price and hides the vault loss. Remove once Initia runs again and the quote reflects iUSD trades.",
    reviewedAt: "2026-12-24",
    reviewBy: "2027-01-08",
  }],
]);

export function isDefiLlamaContractQuoteExcluded(assetId: string): boolean {
  return DL_CONTRACT_QUOTE_EXCLUSIONS.has(assetId);
}
