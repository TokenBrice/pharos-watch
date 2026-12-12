// Reviewed assets whose exact-contract coins.llama.fi quote names another
// instrument. An entry stays in force until removed; reviewBy is a recheck date.
const DL_CONTRACT_QUOTE_EXCLUSIONS: ReadonlyMap<string, { reason: string; reviewedAt: string; reviewBy: string }> = new Map();

export function isDefiLlamaContractQuoteExcluded(assetId: string): boolean {
  return DL_CONTRACT_QUOTE_EXCLUSIONS.has(assetId);
}
