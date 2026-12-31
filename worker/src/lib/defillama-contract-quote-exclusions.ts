// Reviewed assets whose exact-contract coins.llama.fi quote does not price the
// token. An entry stays in force until removed; reviewBy is a recheck date.
export const DL_CONTRACT_QUOTE_EXCLUSIONS: ReadonlyMap<string, { reason: string; reviewedAt: string; reviewBy: string }> = new Map([
  ["iusd-initia", {
    reason: "Re-reviewed 2026-12-31: Initia produced blocks 2026-12-29 12:58-14:14 UTC up to height 24693849, after which official RPC reports 0 peers/catching_up and the vault remains drained (589.999349 USDC.inj vs 1,449,615.04 iUSD). DefiLlama still quotes $0.99894 (16:22:44 UTC), which hides the vault loss. Remove once Initia runs steadily and the quote reflects iUSD trades.",
    reviewedAt: "2026-12-31",
    reviewBy: "2027-01-14",
  }],
  ["usdr-rise", {
    reason: "2026-12-24: the quote for the RISE USDR contract, 1.012435477767022, equals the M held by the token divided by USDR supply at RISE block 30532837 (4,159,077.143922 / 4,107,992.297045). The surplus, 51,084.846877 M, is yield() owed to the RISE operational Safe, not to holders, so the quote is not a USDR price. USDR follows M instead. Remove if RISE starts paying that yield to holders.",
    reviewedAt: "2026-12-24",
    reviewBy: "2027-03-24",
  }],
]);

export function isDefiLlamaContractQuoteExcluded(assetId: string): boolean {
  return DL_CONTRACT_QUOTE_EXCLUSIONS.has(assetId);
}
