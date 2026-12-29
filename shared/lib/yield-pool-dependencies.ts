/** Historical rankings can still carry either DefiLlama pool source label. */
export function isDefiLlamaDataSource(dataSource?: string): boolean {
  return dataSource === "defillama" || dataSource === "defillama-auto";
}
